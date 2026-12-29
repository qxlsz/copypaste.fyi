use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use nanoid::nanoid;
use rand::rngs::SysRng;
use rand::TryRng;
use rocket::{
    http::Status,
    request::{FromRequest, Outcome},
    Request, State,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use utoipa::ToSchema;

use super::api_keys::{
    SharedApiKeyStore, SharedRateLimiter, StaticAuthTokens, MUTATION_WRITE_TOKEN_HEADER,
};
use super::time::current_timestamp;

pub const EPHEMERAL_TOKEN_PREFIX: &str = "cpt_";
pub const DEFAULT_TOKEN_TTL_SECS: u64 = 3600; // 1 hour
pub const MIN_TOKEN_TTL_SECS: u64 = 60; // 1 minute
pub const MAX_TOKEN_TTL_SECS: u64 = 86_400; // 24 hours
const MAX_ACTIVE_TOKENS: usize = 5_000;
const MAX_LABEL_BYTES: usize = 128;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TokenScope {
    Read,
    Write,
    Channel,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScopedTokenInfo {
    pub id: String,
    pub scopes: Vec<TokenScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MintTokenRequest {
    pub scopes: Vec<TokenScope>,
    #[serde(default, alias = "ttl_seconds")]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MintTokenResponse {
    pub id: String,
    /// Shown once upon creation; never persisted in plaintext.
    pub token: String,
    pub scopes: Vec<TokenScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListTokensResponse {
    pub tokens: Vec<ScopedTokenInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RevokeTokenResponse {
    pub id: String,
    pub revoked: bool,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedScopedToken {
    pub id: String,
    pub scopes: Vec<TokenScope>,
    pub label: Option<String>,
    pub expires_at: i64,
}

impl AuthenticatedScopedToken {
    pub fn has_scope(&self, scope: TokenScope) -> bool {
        self.scopes.contains(&scope)
    }
}

struct StoredToken {
    id: String,
    token_hash: [u8; 32],
    scopes: Vec<TokenScope>,
    label: Option<String>,
    created_at: i64,
    expires_at: i64,
    revoked: bool,
}

pub struct EphemeralTokenStore {
    tokens: Mutex<HashMap<String, StoredToken>>,
    max_active: usize,
}

pub type SharedEphemeralTokenStore = Arc<EphemeralTokenStore>;

impl Default for EphemeralTokenStore {
    fn default() -> Self {
        Self::new()
    }
}

impl EphemeralTokenStore {
    pub fn new() -> Self {
        Self {
            tokens: Mutex::new(HashMap::new()),
            max_active: MAX_ACTIVE_TOKENS,
        }
    }

    pub fn is_ephemeral_token(raw: &str) -> bool {
        raw.starts_with(EPHEMERAL_TOKEN_PREFIX)
    }

    fn hash_token(raw: &str) -> [u8; 32] {
        Sha256::digest(raw.as_bytes()).into()
    }

    fn generate_raw_token() -> String {
        let mut bytes = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut bytes)
            .expect("OS randomness unavailable");
        format!("{EPHEMERAL_TOKEN_PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn mint(&self, req: MintTokenRequest) -> Result<MintTokenResponse, &'static str> {
        let now = current_timestamp();
        self.mint_at(req, now)
    }

    pub fn mint_at(
        &self,
        req: MintTokenRequest,
        now: i64,
    ) -> Result<MintTokenResponse, &'static str> {
        if req.scopes.is_empty() {
            return Err("At least one scope (read, write, channel) is required");
        }
        let mut scopes = Vec::with_capacity(req.scopes.len());
        for scope in req.scopes {
            if !scopes.contains(&scope) {
                scopes.push(scope);
            }
        }
        let ttl = req.ttl_seconds.unwrap_or(DEFAULT_TOKEN_TTL_SECS);
        if !(MIN_TOKEN_TTL_SECS..=MAX_TOKEN_TTL_SECS).contains(&ttl) {
            return Err("ttl_seconds must be between 60 and 86400");
        }
        let label = match req.label {
            Some(l) => {
                let trimmed = l.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.len() > MAX_LABEL_BYTES
                    || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
                {
                    return Err("label must be at most 128 printable UTF-8 bytes");
                } else {
                    Some(trimmed.to_owned())
                }
            }
            None => None,
        };

        let expires_at = now.saturating_add(ttl as i64);
        let id = format!("tok_{}", nanoid!(16));
        let raw_token = Self::generate_raw_token();
        let token_hash = Self::hash_token(&raw_token);

        let mut map = self.tokens.lock().unwrap();
        if map.len() >= self.max_active {
            map.retain(|_, t| !t.revoked && t.expires_at > now);
            if map.len() >= self.max_active {
                if let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, t)| t.created_at)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest);
                }
            }
        }

        map.insert(
            id.clone(),
            StoredToken {
                id: id.clone(),
                token_hash,
                scopes: scopes.clone(),
                label: label.clone(),
                created_at: now,
                expires_at,
                revoked: false,
            },
        );

        Ok(MintTokenResponse {
            id,
            token: raw_token,
            scopes,
            label,
            created_at: now,
            expires_at,
        })
    }

    /// Verify a raw `cpt_...` token in constant time against all non-revoked,
    /// unexpired tokens.
    pub fn verify(&self, raw_token: &str) -> Option<AuthenticatedScopedToken> {
        self.verify_at(raw_token, current_timestamp())
    }

    pub fn verify_at(&self, raw_token: &str, now: i64) -> Option<AuthenticatedScopedToken> {
        if !Self::is_ephemeral_token(raw_token) {
            return None;
        }
        let candidate_hash = Self::hash_token(raw_token);
        let map = self.tokens.lock().unwrap();
        let mut matched: Option<AuthenticatedScopedToken> = None;
        for stored in map.values() {
            let eq: bool = stored.token_hash.ct_eq(&candidate_hash).into();
            if eq && !stored.revoked && stored.expires_at > now {
                matched = Some(AuthenticatedScopedToken {
                    id: stored.id.clone(),
                    scopes: stored.scopes.clone(),
                    label: stored.label.clone(),
                    expires_at: stored.expires_at,
                });
            }
        }
        matched
    }

    pub fn list(&self) -> Vec<ScopedTokenInfo> {
        let now = current_timestamp();
        let map = self.tokens.lock().unwrap();
        let mut out: Vec<ScopedTokenInfo> = map
            .values()
            .filter(|t| t.expires_at > now)
            .map(|t| ScopedTokenInfo {
                id: t.id.clone(),
                scopes: t.scopes.clone(),
                label: t.label.clone(),
                created_at: t.created_at,
                expires_at: t.expires_at,
                revoked: t.revoked,
            })
            .collect();
        out.sort_by_key(|t| std::cmp::Reverse(t.created_at));
        out
    }

    pub fn revoke(&self, id: &str) -> bool {
        let mut map = self.tokens.lock().unwrap();
        if let Some(tok) = map.get_mut(id) {
            if tok.revoked {
                return false;
            }
            tok.revoked = true;
            true
        } else {
            false
        }
    }
}

/// Request guard allowing only an authenticated operator/owner to mint, list,
/// or revoke scoped ephemeral agent tokens:
/// - `COPYPASTE_ADMIN_TOKEN` (Bearer)
/// - `COPYPASTE_AUTH_TOKEN` (Bearer or `X-CopyPaste-Write-Token`)
/// - SQLite `ApiScope::Admin` key (Bearer)
///
/// Ephemeral `cpt_...` tokens are NEVER allowed to mint or manage other tokens.
pub struct RequireTokenIssuer;

fn single_header(req: &Request<'_>, name: &str) -> Result<Option<String>, Status> {
    let mut values = req.headers().get(name);
    match (values.next(), values.next()) {
        (Some(v), None) if !v.trim().is_empty() => Ok(Some(v.to_owned())),
        (None, None) => Ok(None),
        _ => Err(Status::Unauthorized),
    }
}

fn bearer_header(req: &Request<'_>) -> Result<Option<String>, Status> {
    match single_header(req, "Authorization")? {
        Some(v) => v
            .strip_prefix("Bearer ")
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .ok_or(Status::Unauthorized)
            .map(Some),
        None => Ok(None),
    }
}

fn ct_eq_token(candidate: &str, expected: &str) -> bool {
    let a = Sha256::digest(candidate.as_bytes());
    let b = Sha256::digest(expected.as_bytes());
    a.ct_eq(&b).into()
}

#[rocket::async_trait]
impl<'r> FromRequest<'r> for RequireTokenIssuer {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, Self::Error> {
        let bearer = match bearer_header(req) {
            Ok(v) => v,
            Err(s) => return Outcome::Error((s, ())),
        };
        let write_hdr = match single_header(req, MUTATION_WRITE_TOKEN_HEADER) {
            Ok(v) => v,
            Err(s) => return Outcome::Error((s, ())),
        };
        let Some(candidate) = bearer.or(write_hdr) else {
            return Outcome::Error((Status::Unauthorized, ()));
        };

        // Never allow ephemeral tokens to mint/revoke tokens (no escalation).
        if EphemeralTokenStore::is_ephemeral_token(&candidate) {
            return Outcome::Error((Status::Forbidden, ()));
        }

        let client_ip = req.client_ip().map(|ip| ip.to_string()).unwrap_or_default();
        let rl = req
            .guard::<&State<SharedRateLimiter>>()
            .await
            .succeeded()
            .map(|r| r.inner().clone());
        if rl.as_ref().is_some_and(|r| r.is_limited(&client_ip)) {
            return Outcome::Error((Status::TooManyRequests, ()));
        }

        let static_tokens = match req.guard::<&State<StaticAuthTokens>>().await {
            Outcome::Success(t) => t,
            _ => return Outcome::Error((Status::InternalServerError, ())),
        };

        let is_static_issuer = static_tokens
            .admin_token_ref()
            .is_some_and(|t| ct_eq_token(&candidate, t))
            || static_tokens
                .write_token_ref()
                .is_some_and(|t| ct_eq_token(&candidate, t));
        if is_static_issuer {
            if let Some(r) = &rl {
                r.clear_ip(&client_ip);
            }
            return Outcome::Success(RequireTokenIssuer);
        }

        let api_keys = match req.guard::<&State<SharedApiKeyStore>>().await {
            Outcome::Success(s) => s.inner().clone(),
            _ => return Outcome::Error((Status::InternalServerError, ())),
        };
        let verified = tokio::task::spawn_blocking(move || api_keys.verify_key(&candidate))
            .await
            .unwrap_or(None);

        match verified {
            Some(key) if key.scope.is_admin() => {
                if let Some(r) = &rl {
                    r.clear_ip(&client_ip);
                }
                Outcome::Success(RequireTokenIssuer)
            }
            Some(_) => {
                if let Some(r) = &rl {
                    r.record_failure(&client_ip);
                }
                Outcome::Error((Status::Forbidden, ()))
            }
            None => {
                if let Some(r) = &rl {
                    r.record_failure(&client_ip);
                }
                Outcome::Error((Status::Unauthorized, ()))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_verify_scope_expiry_and_revocation() {
        let store = EphemeralTokenStore::new();
        let now = 1_700_000_000;
        let minted = store
            .mint_at(
                MintTokenRequest {
                    scopes: vec![TokenScope::Read, TokenScope::Channel, TokenScope::Read],
                    ttl_seconds: Some(900),
                    label: Some("agent-session-1".into()),
                },
                now,
            )
            .unwrap();

        assert!(minted.token.starts_with(EPHEMERAL_TOKEN_PREFIX));
        assert_eq!(minted.scopes, vec![TokenScope::Read, TokenScope::Channel]);
        assert_eq!(minted.expires_at, now + 900);

        // Valid before expiry
        let auth = store.verify_at(&minted.token, now + 100).unwrap();
        assert!(auth.has_scope(TokenScope::Read));
        assert!(auth.has_scope(TokenScope::Channel));
        assert!(!auth.has_scope(TokenScope::Write));

        // Expired after TTL
        assert!(store.verify_at(&minted.token, now + 900).is_none());
        assert!(store.verify_at(&minted.token, now + 901).is_none());

        // Revoked token immediately fails even before expiry
        assert!(store.revoke(&minted.id));
        assert!(!store.revoke(&minted.id));
        assert!(store.verify_at(&minted.token, now + 10).is_none());
    }

    #[test]
    fn rejects_invalid_mint_requests() {
        let store = EphemeralTokenStore::new();
        assert!(store
            .mint(MintTokenRequest {
                scopes: vec![],
                ttl_seconds: Some(600),
                label: None,
            })
            .is_err());
        assert!(store
            .mint(MintTokenRequest {
                scopes: vec![TokenScope::Write],
                ttl_seconds: Some(10),
                label: None,
            })
            .is_err());
        assert!(store
            .mint(MintTokenRequest {
                scopes: vec![TokenScope::Write],
                ttl_seconds: Some(100_000),
                label: None,
            })
            .is_err());
        assert!(store
            .mint(MintTokenRequest {
                scopes: vec![TokenScope::Write],
                ttl_seconds: Some(600),
                label: Some("x".repeat(200)),
            })
            .is_err());
    }
}
