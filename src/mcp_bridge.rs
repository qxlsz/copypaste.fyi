//! Local Zero-Knowledge MCP Stdio Bridge (`copypaste mcp`).
//!
//! Runs a newline-delimited JSON-RPC 2.0 MCP server over stdin/stdout that:
//! 1. Locally encrypts and decrypts `#zk=v1.<base64url>` AES-256-GCM zero-knowledge
//!    links using the unified `ZkEnvelopeV1` WebCrypto format:
//!    - Envelope: `{"v":1,"alg":"AES-256-GCM","mode":"fragment","iv":"...","ct":"..."}`
//!    - Canonical AAD: `copypaste-zk|v1|AES-256-GCM|fragment`
//!    - Encrypted UTF-8 JSON payload: `{"text":"...","format":"...","content_type?":"..."}`
//!
//!    Browser WebCrypto (`frontend/src/crypto/zk.ts`) and `copypaste mcp`
//!    interoperate bidirectionally while the server only ever sees opaque ciphertext.
//! 2. Proxies standard MCP tools (`create_paste`, `read_paste`, `claim_paste`,
//!    `mint_alias`, `create_channel`, `post_channel`, `read_channel`, `health`),
//!    resources, and prompts to the configured `copypaste` server over HTTP/MCP.

use std::io::{self, BufRead, Write};
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::rngs::SysRng;
use rand::TryRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;
use zeroize::Zeroizing;

use crate::server::typed_content::{
    extract_typed_bundle, validate_content_type, validate_typed_bundle, TypedBundle,
    TypedBundleFile, ALLOWED_CONTENT_TYPES, CONTENT_TYPE_BUNDLE, CONTENT_TYPE_JSON,
    CONTENT_TYPE_MARKDOWN, CONTENT_TYPE_PLAIN,
};

const VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_ZK_PLAINTEXT_BYTES: usize = 1024 * 1024; // 1 MiB
pub const ZK_FRAGMENT_AAD_V1: &[u8] = b"copypaste-zk|v1|AES-256-GCM|fragment";

/// Unified `ZkEnvelopeV1` opaque ciphertext envelope stored on the server.
/// Matches `frontend/src/crypto/zk.ts` (`ZkEnvelopeFragment`) byte-for-byte.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ZkEnvelopeV1 {
    pub v: u8,
    pub alg: String,
    pub mode: String,
    pub iv: String,
    pub ct: String,
}

/// Inner UTF-8 JSON payload authenticated and encrypted inside `ZkEnvelopeV1.ct`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ZkInnerPayload {
    pub text: String,
    #[serde(default = "default_zk_format")]
    pub format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
}

fn default_zk_format() -> String {
    "plain_text".to_owned()
}

fn format_for_content_type(content_type: Option<&str>) -> &'static str {
    match content_type {
        Some(CONTENT_TYPE_JSON) | Some(CONTENT_TYPE_BUNDLE) => "json",
        Some(CONTENT_TYPE_MARKDOWN) => "markdown",
        _ => "plain_text",
    }
}

fn normalize_zk_key_str(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed.strip_prefix("v1.").unwrap_or(trimmed)
}

/// Locally encrypt UTF-8 plaintext with a fresh random 256-bit key and 96-bit IV
/// using the unified `ZkEnvelopeV1` WebCrypto AES-256-GCM format with canonical AAD.
///
/// Returns `(serialized_envelope_json, base64url_key)`. The key is NEVER sent
/// to the server.
pub fn zk_encrypt(
    plaintext: &[u8],
    content_type: Option<&str>,
) -> Result<(String, Zeroizing<String>), &'static str> {
    zk_encrypt_with_format(
        plaintext,
        format_for_content_type(content_type),
        content_type,
    )
}

/// Locally encrypt UTF-8 plaintext with an explicit syntax `format` and optional
/// semantic `content_type` inside the unified `ZkEnvelopeV1` JSON payload.
pub fn zk_encrypt_with_format(
    plaintext: &[u8],
    format: &str,
    content_type: Option<&str>,
) -> Result<(String, Zeroizing<String>), &'static str> {
    if plaintext.is_empty() || plaintext.len() > MAX_ZK_PLAINTEXT_BYTES {
        return Err("Plaintext must be between 1 byte and 1 MiB");
    }
    let text = std::str::from_utf8(plaintext)
        .map_err(|_| "Plaintext must be valid UTF-8")?
        .to_owned();

    let inner = ZkInnerPayload {
        text,
        format: if format.trim().is_empty() {
            default_zk_format()
        } else {
            format.trim().to_owned()
        },
        content_type: content_type.map(str::to_owned),
    };
    let inner_json = Zeroizing::new(
        serde_json::to_vec(&inner).map_err(|_| "Failed to serialize ZK inner payload")?,
    );

    let mut raw_key = Zeroizing::new([0u8; 32]);
    let mut raw_iv = [0u8; 12];
    SysRng
        .try_fill_bytes(&mut *raw_key)
        .map_err(|_| "OS randomness unavailable")?;
    SysRng
        .try_fill_bytes(&mut raw_iv)
        .map_err(|_| "OS randomness unavailable")?;

    let key = Key::<Aes256Gcm>::from(*raw_key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::from(raw_iv);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: inner_json.as_slice(),
                aad: ZK_FRAGMENT_AAD_V1,
            },
        )
        .map_err(|_| "Local AES-256-GCM encryption failed")?;

    let envelope = ZkEnvelopeV1 {
        v: 1,
        alg: "AES-256-GCM".to_owned(),
        mode: "fragment".to_owned(),
        iv: URL_SAFE_NO_PAD.encode(raw_iv),
        ct: URL_SAFE_NO_PAD.encode(ciphertext),
    };
    let encoded =
        serde_json::to_string(&envelope).map_err(|_| "Failed to serialize ZK envelope")?;
    let key_b64 = Zeroizing::new(URL_SAFE_NO_PAD.encode(*raw_key));
    Ok((encoded, key_b64))
}

/// Locally decrypt a `ZkEnvelopeV1` JSON payload using a base64url-encoded 256-bit key
/// (accepting both bare `<key>` and `v1.<key>`).
pub fn zk_decrypt(
    envelope_json: &str,
    key_b64: &str,
) -> Result<(String, Option<String>), &'static str> {
    let payload = zk_decrypt_payload(envelope_json, key_b64)?;
    Ok((payload.text, payload.content_type))
}

/// Locally decrypt a `ZkEnvelopeV1` JSON payload and return the full structured inner payload.
pub fn zk_decrypt_payload(
    envelope_json: &str,
    key_b64: &str,
) -> Result<ZkInnerPayload, &'static str> {
    let envelope: ZkEnvelopeV1 =
        serde_json::from_str(envelope_json).map_err(|_| "Paste is not a valid ZkEnvelopeV1")?;
    if envelope.v != 1 || envelope.alg != "AES-256-GCM" || envelope.mode != "fragment" {
        return Err("Unsupported ZK envelope version, algorithm, or mode");
    }

    let normalized_key = normalize_zk_key_str(key_b64);
    let raw_key = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(normalized_key)
            .map_err(|_| "Invalid base64url key")?,
    );
    if raw_key.len() != 32 {
        return Err("ZK key must be 32 bytes (256-bit)");
    }

    let raw_iv = URL_SAFE_NO_PAD
        .decode(envelope.iv.trim())
        .map_err(|_| "Invalid base64url IV")?;
    if raw_iv.len() != 12 {
        return Err("ZK IV must be 12 bytes (96-bit)");
    }

    let ciphertext = URL_SAFE_NO_PAD
        .decode(envelope.ct.trim())
        .map_err(|_| "Invalid base64url ciphertext")?;
    if ciphertext.len() < 16 {
        return Err("ZK ciphertext is too short");
    }

    let key_arr: [u8; 32] = raw_key
        .as_slice()
        .try_into()
        .map_err(|_| "ZK key must be 32 bytes (256-bit)")?;
    let iv_arr: [u8; 12] = raw_iv
        .as_slice()
        .try_into()
        .map_err(|_| "ZK IV must be 12 bytes (96-bit)")?;

    let key = Key::<Aes256Gcm>::from(key_arr);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::from(iv_arr);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: ciphertext.as_ref(),
                    aad: ZK_FRAGMENT_AAD_V1,
                },
            )
            .map_err(|_| {
                "Local AES-256-GCM decryption failed (wrong key, AAD mismatch, or tampered ciphertext)"
            })?,
    );

    let payload: ZkInnerPayload =
        serde_json::from_slice(&plaintext).map_err(|_| "Decrypted ZK payload is not valid JSON")?;
    Ok(payload)
}

/// Parse a `#fragment` ZK share URL (`<origin>/p/<id>#zk=v1.<key>`, `#zk=<key>`,
/// `#k=<key>`, `#key=<key>`, optionally composed with `&L=2-5`), verifying that
/// it belongs to `expected_base`'s origin.
pub fn parse_zk_url(
    raw_url: &str,
    expected_base: &Url,
) -> Result<(String, Zeroizing<String>), &'static str> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid ZK paste URL")?;
    if parsed.origin() != expected_base.origin() {
        return Err("ZK URL origin does not match configured copypaste host");
    }
    let path = parsed.path();
    let id = path
        .strip_prefix("/p/")
        .or_else(|| path.strip_prefix('/'))
        .filter(|s| {
            !s.is_empty()
                && !s.contains('/')
                && s.len() <= 128
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
        .ok_or("Invalid paste id in ZK URL")?
        .to_owned();

    let frag = parsed
        .fragment()
        .filter(|f| !f.trim().is_empty())
        .ok_or("ZK URL is missing #fragment decryption key")?;

    let mut found_key: Option<&str> = None;
    for part in frag.split('&') {
        if let Some(val) = part
            .strip_prefix("zk=")
            .or_else(|| part.strip_prefix("k="))
            .or_else(|| part.strip_prefix("key="))
        {
            found_key = Some(normalize_zk_key_str(val));
            break;
        }
    }
    let key_part = found_key.unwrap_or_else(|| {
        let first = frag.split('&').next().unwrap_or("");
        if first.contains('=') {
            ""
        } else {
            normalize_zk_key_str(first)
        }
    });

    if key_part.trim().is_empty() {
        return Err("ZK URL fragment contains no decryption key");
    }
    Ok((id, Zeroizing::new(key_part.trim().to_owned())))
}

pub struct McpBridge {
    base_url: Url,
    auth_token: Option<Zeroizing<String>>,
    http: reqwest::blocking::Client,
}

impl McpBridge {
    pub fn new(base_url: Url, auth_token: Option<String>) -> io::Result<Self> {
        let http = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            base_url,
            auth_token: auth_token.map(Zeroizing::new),
            http,
        })
    }

    fn apply_auth(
        &self,
        mut req: reqwest::blocking::RequestBuilder,
    ) -> reqwest::blocking::RequestBuilder {
        if let Some(ref token) = self.auth_token {
            if token.starts_with("cpt_") {
                req = req.header("Authorization", format!("Bearer {}", token.as_str()));
            } else {
                req = req.header("X-CopyPaste-Write-Token", token.as_str());
            }
        }
        req
    }

    fn endpoint(&self, path: &str) -> Result<Url, &'static str> {
        let url = self
            .base_url
            .join(path)
            .map_err(|_| "Failed to construct endpoint URL")?;
        if url.origin() != self.base_url.origin() {
            return Err("Endpoint left configured origin");
        }
        Ok(url)
    }

    fn local_tools() -> Vec<Value> {
        let content_type = json!({
            "type": "string",
            "enum": ALLOWED_CONTENT_TYPES
        });
        let files = json!({
            "type": "array",
            "minItems": 1,
            "maxItems": 64,
            "items": {
                "type": "object",
                "additionalProperties": false,
                "required": ["path", "content"],
                "properties": {
                    "path": {"type": "string", "minLength": 1, "maxLength": 256},
                    "language": {"type": "string", "minLength": 1, "maxLength": 64},
                    "content": {"type": "string"}
                }
            }
        });
        vec![
            json!({
                "name": "create_zk_paste",
                "description": "Encrypt locally with WebCrypto-compatible AES-256-GCM (256-bit key in #zk= fragment) and store only opaque ciphertext on the server. The server never sees plaintext or the key.",
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "content": {"type": "string", "minLength": 1, "maxLength": MAX_ZK_PLAINTEXT_BYTES},
                        "files": files,
                        "content_type": content_type,
                        "burn": {"type": "boolean"},
                        "short": {"type": "boolean"},
                        "claim_code": {"type": "boolean"},
                        "retention_minutes": {"type": "integer", "minimum": 1}
                    }
                },
                "outputSchema": {
                    "type": "object",
                    "required": ["id", "url", "key", "encrypted", "zeroKnowledge"],
                    "properties": {
                        "id": {"type": "string"},
                        "url": {"type": "string"},
                        "key": {"type": "string"},
                        "encrypted": {"type": "boolean"},
                        "zeroKnowledge": {"type": "boolean"},
                        "shortUrl": {"type": "string"},
                        "claimCode": {"type": "string"},
                        "claimCodeExpiresAt": {"type": "integer"},
                        "contentType": content_type
                    }
                }
            }),
            json!({
                "name": "read_zk_paste",
                "description": "Fetch an opaque ciphertext paste (by #zk= URL, id+key, or claim code+key) and decrypt locally with AES-256-GCM. The key is never sent to the server.",
                "annotations": {"readOnlyHint": false, "destructiveHint": true},
                "inputSchema": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "url": {"type": "string", "description": "Full ZK link with #zk=<key> fragment."},
                        "id": {"type": "string"},
                        "code": {"type": "string", "description": "Short claim code (CP-XXXX-XXXX) for a ZK paste."},
                        "key": {"type": "string", "description": "Base64url 256-bit key (required if using id or code)."}
                    }
                },
                "outputSchema": {
                    "type": "object",
                    "required": ["id", "content", "zeroKnowledge", "burnAfterReading"],
                    "properties": {
                        "id": {"type": "string"},
                        "content": {"type": "string"},
                        "zeroKnowledge": {"type": "boolean"},
                        "burnAfterReading": {"type": "boolean"},
                        "contentType": content_type,
                        "bundle": {"type": "object"}
                    }
                }
            }),
        ]
    }

    fn proxy_mcp(&self, request: &Value) -> Result<Value, (i32, String)> {
        let url = self.endpoint("/mcp").map_err(|m| (-32603, m.to_string()))?;
        let req = self
            .apply_auth(
                self.http
                    .post(url)
                    .header("Content-Type", "application/json"),
            )
            .json(request);
        let resp = req
            .send()
            .map_err(|_| (-32603, "Upstream copypaste server unreachable".to_owned()))?;
        if !resp.status().is_success() {
            return Err((
                -32000,
                format!(
                    "Upstream MCP request failed with HTTP {}",
                    resp.status().as_u16()
                ),
            ));
        }
        resp.json::<Value>()
            .map_err(|_| (-32603, "Invalid JSON response from upstream MCP".to_owned()))
    }

    fn tool_error(msg: &str) -> Value {
        json!({"isError": true, "content": [{"type": "text", "text": msg}]})
    }

    fn tool_ok(data: Value, text: Option<&str>) -> Value {
        let text = text.map(str::to_owned).unwrap_or_else(|| data.to_string());
        json!({"structuredContent": data, "content": [{"type": "text", "text": text}]})
    }

    fn handle_create_zk(&self, args: &Value) -> Result<Value, (i32, String)> {
        let fields = args
            .as_object()
            .ok_or((-32602, "Invalid params".to_owned()))?;
        let allowed = [
            "content",
            "files",
            "content_type",
            "burn",
            "short",
            "claim_code",
            "retention_minutes",
        ];
        if fields.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err((-32602, "Invalid params".to_owned()));
        }

        let (plaintext, ct) = if let Some(files_val) = args.get("files") {
            if args.get("content").is_some() {
                return Err((
                    -32602,
                    "Provide either files or content, not both".to_owned(),
                ));
            }
            let files: Vec<TypedBundleFile> = serde_json::from_value(files_val.clone())
                .map_err(|_| (-32602, "Invalid files bundle schema".to_owned()))?;
            let bundle = TypedBundle { files };
            let canonical = validate_typed_bundle(&bundle, MAX_ZK_PLAINTEXT_BYTES)
                .map_err(|m| (-32602, m.to_owned()))?;
            (canonical, Some(CONTENT_TYPE_BUNDLE))
        } else {
            let content = args
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty() && s.len() <= MAX_ZK_PLAINTEXT_BYTES)
                .ok_or((-32602, "Missing or invalid content".to_owned()))?;
            let ct = match args.get("content_type") {
                None => None,
                Some(Value::String(s)) => {
                    Some(validate_content_type(s).map_err(|m| (-32602, m.to_owned()))?)
                }
                _ => return Err((-32602, "Invalid content_type".to_owned())),
            };
            (content.to_owned(), ct)
        };

        let (envelope_json, key_b64) =
            zk_encrypt(plaintext.as_bytes(), ct).map_err(|m| (-32603, m.to_owned()))?;

        let mut payload = json!({
            "content": envelope_json,
            "format": "plain_text",
            "zero_knowledge": true,
            "burn_after_reading": args.get("burn").and_then(Value::as_bool).unwrap_or(false),
            "short_link": args.get("short").and_then(Value::as_bool).unwrap_or(false),
            "claim_code": args.get("claim_code").and_then(Value::as_bool).unwrap_or(false),
        });
        if let Some(ret) = args.get("retention_minutes").and_then(Value::as_u64) {
            payload["retention_minutes"] = json!(ret);
        }

        let url = self
            .endpoint("/api/pastes")
            .map_err(|m| (-32603, m.to_owned()))?;
        let resp = self
            .apply_auth(
                self.http
                    .post(url)
                    .header("Content-Type", "application/json"),
            )
            .json(&payload)
            .send()
            .map_err(|_| (-32603, "Upstream copypaste server unreachable".to_owned()))?;

        if !resp.status().is_success() {
            return Ok(Self::tool_error(&format!(
                "Server rejected ciphertext upload (HTTP {}).",
                resp.status().as_u16()
            )));
        }
        let created: Value = resp
            .json()
            .map_err(|_| (-32603, "Invalid JSON from /api/pastes".to_owned()))?;
        let id = created["id"]
            .as_str()
            .ok_or((-32603, "Missing id in response".to_owned()))?;
        let share_path = created["shareableUrl"]
            .as_str()
            .unwrap_or(&format!("/p/{id}"))
            .to_owned();
        let origin = self.base_url.origin().ascii_serialization();
        let zk_url = format!("{origin}{share_path}#zk=v1.{}", key_b64.as_str());

        let mut data = json!({
            "id": id,
            "url": zk_url,
            "key": key_b64.as_str(),
            "encrypted": true,
            "zeroKnowledge": true
        });
        if let Some(short_url) = created.get("shortUrl").and_then(Value::as_str) {
            data["shortUrl"] = json!(format!("{origin}{short_url}#zk=v1.{}", key_b64.as_str()));
        }
        if let Some(code) = created.get("claimCode").and_then(Value::as_str) {
            data["claimCode"] = json!(code);
        }
        if let Some(exp) = created.get("claimCodeExpiresAt").and_then(Value::as_i64) {
            data["claimCodeExpiresAt"] = json!(exp);
        }
        if let Some(content_type) = ct {
            data["contentType"] = json!(content_type);
        }
        Ok(Self::tool_ok(data, None))
    }

    fn handle_read_zk(&self, args: &Value) -> Result<Value, (i32, String)> {
        let fields = args
            .as_object()
            .ok_or((-32602, "Invalid params".to_owned()))?;
        let allowed = ["url", "id", "code", "key"];
        if fields.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err((-32602, "Invalid params".to_owned()));
        }

        let (paste_json, key_b64) = if let Some(raw_url) = args.get("url").and_then(Value::as_str) {
            let (id, key) =
                parse_zk_url(raw_url, &self.base_url).map_err(|m| (-32602, m.to_owned()))?;
            let endpoint = self
                .endpoint(&format!("/api/pastes/{id}"))
                .map_err(|m| (-32603, m.to_owned()))?;
            let resp = self
                .apply_auth(self.http.get(endpoint))
                .send()
                .map_err(|_| (-32603, "Upstream copypaste server unreachable".to_owned()))?;
            if !resp.status().is_success() {
                return Ok(Self::tool_error("Paste not found or unavailable."));
            }
            let body: Value = resp
                .json()
                .map_err(|_| (-32603, "Invalid JSON from server".to_owned()))?;
            (body, key)
        } else if let Some(code) = args.get("code").and_then(Value::as_str) {
            let key = args
                .get("key")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or((
                    -32602,
                    "key is required when claiming a ZK paste".to_owned(),
                ))?;
            let endpoint = self
                .endpoint("/api/claim")
                .map_err(|m| (-32603, m.to_owned()))?;
            let resp = self
                .apply_auth(
                    self.http
                        .post(endpoint)
                        .header("Content-Type", "application/json"),
                )
                .json(&json!({"code": code}))
                .send()
                .map_err(|_| (-32603, "Upstream copypaste server unreachable".to_owned()))?;
            if !resp.status().is_success() {
                return Ok(Self::tool_error("Claim code not found or expired."));
            }
            let body: Value = resp
                .json()
                .map_err(|_| (-32603, "Invalid JSON from server".to_owned()))?;
            (body, Zeroizing::new(key.to_owned()))
        } else if let Some(id) = args.get("id").and_then(Value::as_str) {
            let key = args
                .get("key")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or((-32602, "key is required when reading by id".to_owned()))?;
            if id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                return Err((-32602, "Invalid paste id".to_owned()));
            }
            let endpoint = self
                .endpoint(&format!("/api/pastes/{id}"))
                .map_err(|m| (-32603, m.to_owned()))?;
            let resp = self
                .apply_auth(self.http.get(endpoint))
                .send()
                .map_err(|_| (-32603, "Upstream copypaste server unreachable".to_owned()))?;
            if !resp.status().is_success() {
                return Ok(Self::tool_error("Paste not found or unavailable."));
            }
            let body: Value = resp
                .json()
                .map_err(|_| (-32603, "Invalid JSON from server".to_owned()))?;
            (body, Zeroizing::new(key.to_owned()))
        } else {
            return Err((
                -32602,
                "Provide url (with #zk= fragment), id + key, or code + key".to_owned(),
            ));
        };

        let paste_id = paste_json["id"].as_str().unwrap_or_default().to_owned();
        let burn = paste_json["burnAfterReading"].as_bool().unwrap_or(false);
        let raw_envelope = paste_json["content"]
            .as_str()
            .ok_or((-32603, "Missing paste content".to_owned()))?;

        let (plaintext, content_type) = match zk_decrypt(raw_envelope, key_b64.as_str()) {
            Ok(res) => res,
            Err(msg) => return Ok(Self::tool_error(msg)),
        };

        let mut data = json!({
            "id": paste_id,
            "content": plaintext,
            "zeroKnowledge": true,
            "burnAfterReading": burn
        });
        let effective_ct = content_type.as_deref().unwrap_or(CONTENT_TYPE_PLAIN);
        data["contentType"] = json!(effective_ct);
        if let Some(bundle) = extract_typed_bundle(Some(effective_ct), &plaintext) {
            data["bundle"] = json!(bundle);
        }
        Ok(Self::tool_ok(data, Some(&plaintext)))
    }

    pub fn handle_message(&self, raw_line: &str) -> Option<Value> {
        let msg: Value = match serde_json::from_str(raw_line) {
            Ok(v) => v,
            Err(_) => {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {"code": -32700, "message": "Parse error"}
                }));
            }
        };
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            return Some(json!({
                "jsonrpc": "2.0",
                "id": msg.get("id").cloned().unwrap_or(Value::Null),
                "error": {"code": -32600, "message": "Invalid Request"}
            }));
        };
        // Notifications have no id and produce no response.
        let id = msg.get("id")?.clone();
        let empty = json!({});
        let params = msg.get("params").unwrap_or(&empty);

        let result: Result<Value, (i32, String)> = match method {
            "initialize" => {
                let version = params
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .filter(|v| VERSIONS.contains(v))
                    .unwrap_or(VERSIONS[0]);
                Ok(json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {}, "resources": {}, "prompts": {}},
                    "serverInfo": {
                        "name": "copypaste-mcp-bridge",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => {
                let mut combined = Self::local_tools();
                if let Ok(upstream) = self.proxy_mcp(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {}
                })) {
                    if let Some(remote_tools) = upstream
                        .get("result")
                        .and_then(|r| r.get("tools"))
                        .and_then(Value::as_array)
                    {
                        combined.extend(remote_tools.iter().cloned());
                    }
                }
                Ok(json!({ "tools": combined }))
            }
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").unwrap_or(&empty);
                match name {
                    "create_zk_paste" => self.handle_create_zk(args),
                    "read_zk_paste" => self.handle_read_zk(args),
                    _ => match self.proxy_mcp(&msg) {
                        Ok(mut upstream) => {
                            upstream["id"] = id;
                            return Some(upstream);
                        }
                        Err(err) => Err(err),
                    },
                }
            }
            _ => match self.proxy_mcp(&msg) {
                Ok(mut upstream) => {
                    upstream["id"] = id;
                    return Some(upstream);
                }
                Err(err) => Err(err),
            },
        };

        Some(match result {
            Ok(res) => json!({"jsonrpc": "2.0", "id": id, "result": res}),
            Err((code, message)) => {
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
            }
        })
    }

    pub fn serve_stdio<R: BufRead, W: Write>(&self, reader: R, mut writer: W) -> io::Result<()> {
        for line in reader.lines() {
            let line = line?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(response) = self.handle_message(trimmed) {
                serde_json::to_writer(&mut writer, &response).map_err(io::Error::other)?;
                writer.write_all(b"\n")?;
                writer.flush()?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zk_encrypt_decrypt_round_trip_and_wrong_key_fails() {
        let secret = "super secret local agent handoff payload";
        let (envelope_json, key_b64) = zk_encrypt(secret.as_bytes(), Some("text/plain")).unwrap();

        // Server-stored envelope never contains plaintext or key
        assert!(!envelope_json.contains(secret));
        assert!(!envelope_json.contains(key_b64.as_str()));

        let parsed: ZkEnvelopeV1 = serde_json::from_str(&envelope_json).unwrap();
        assert_eq!(parsed.v, 1);
        assert_eq!(parsed.alg, "AES-256-GCM");
        assert_eq!(parsed.mode, "fragment");
        assert_eq!(URL_SAFE_NO_PAD.decode(&parsed.iv).unwrap().len(), 12);

        let (decrypted, ct) = zk_decrypt(&envelope_json, key_b64.as_str()).unwrap();
        assert_eq!(decrypted, secret);
        assert_eq!(ct.as_deref(), Some("text/plain"));

        // v1. prefixed key also decrypts cleanly
        let prefixed = format!("v1.{}", key_b64.as_str());
        let (decrypted_v1, _) = zk_decrypt(&envelope_json, &prefixed).unwrap();
        assert_eq!(decrypted_v1, secret);

        // Wrong key rejected
        let wrong_key = URL_SAFE_NO_PAD.encode([0x42u8; 32]);
        assert!(zk_decrypt(&envelope_json, &wrong_key).is_err());
    }

    #[test]
    fn parse_zk_url_strips_fragment_supports_v1_k_and_line_anchors_and_enforces_origin() {
        let base = Url::parse("http://127.0.0.1:8000").unwrap();
        let key = URL_SAFE_NO_PAD.encode([7u8; 32]);
        let (id, extracted) = parse_zk_url(
            &format!("http://127.0.0.1:8000/p/abc_123#zk=v1.{key}&L=2-5"),
            &base,
        )
        .unwrap();
        assert_eq!(id, "abc_123");
        assert_eq!(extracted.as_str(), key);

        let (id_k, extracted_k) = parse_zk_url(
            &format!("http://127.0.0.1:8000/p/abc_123#L2-L5&k={key}"),
            &base,
        )
        .unwrap();
        assert_eq!(id_k, "abc_123");
        assert_eq!(extracted_k.as_str(), key);

        let (id_bare, extracted_bare) =
            parse_zk_url(&format!("http://127.0.0.1:8000/p/abc_123#zk={key}"), &base).unwrap();
        assert_eq!(id_bare, "abc_123");
        assert_eq!(extracted_bare.as_str(), key);

        // Off-origin URL refused
        assert!(parse_zk_url(
            &format!("https://evil.example/p/abc_123#zk=v1.{key}"),
            &base
        )
        .is_err());
        // Missing fragment refused
        assert!(parse_zk_url("http://127.0.0.1:8000/p/abc_123", &base).is_err());
    }
}
