use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hmac::{Hmac, KeyInit, Mac};
use rand::rngs::SysRng;
use rand::TryRng;
use sha2::Sha256;

use super::time::current_timestamp;

type HmacSha256 = Hmac<Sha256>;

/// Unambiguous Crockford Base32 alphabet (32 chars -> 5 bits per char).
/// 8 chars = 40 bits of entropy formatted as `CP-XXXX-XXXX`.
const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_CHAR_LEN: usize = 8;

pub const DEFAULT_CLAIM_TTL_SECS: u64 = 600; // 10 minutes
pub const MIN_CLAIM_TTL_SECS: u64 = 60;
pub const MAX_CLAIM_TTL_SECS: u64 = 3600;

const MAX_ACTIVE_CODES: usize = 10_000;
const MAX_FAILED_ATTEMPTS_PER_CODE: u32 = 5;
const MAX_IP_FAILURES_PER_WINDOW: u32 = 10;
const IP_FAILURE_WINDOW_SECS: u64 = 300;
const MAX_TRACKED_IPS: usize = 10_000;
const MAX_GLOBAL_FAILURES_PER_WINDOW: usize = 100;
const GLOBAL_FAILURE_WINDOW_SECS: u64 = 60;

#[derive(Debug, Clone)]
struct ClaimRecord {
    paste_id: String,
    expires_at: i64,
    created_order: u64,
    failed_attempts: u32,
}

struct ClaimInner {
    records: HashMap<[u8; 32], ClaimRecord>,
    ip_failures: HashMap<String, (u32, Instant)>,
    global_failures: VecDeque<Instant>,
    next_order: u64,
}

/// Thread-safe, bounded, hashed ephemeral claim-code store with per-IP,
/// per-code, and global online-guessing protection.
pub struct ClaimCodeStore {
    pepper: [u8; 32],
    inner: Mutex<ClaimInner>,
    max_active_codes: usize,
    max_ip_failures: u32,
    max_global_failures: usize,
}

pub type SharedClaimCodeStore = Arc<ClaimCodeStore>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MintedClaimCode {
    pub code: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimLookupError {
    RateLimited,
    NotFound,
}

impl Default for ClaimCodeStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaimCodeStore {
    pub fn new() -> Self {
        let mut pepper = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut pepper)
            .expect("OS randomness unavailable");
        Self {
            pepper,
            inner: Mutex::new(ClaimInner {
                records: HashMap::new(),
                ip_failures: HashMap::new(),
                global_failures: VecDeque::new(),
                next_order: 0,
            }),
            max_active_codes: MAX_ACTIVE_CODES,
            max_ip_failures: MAX_IP_FAILURES_PER_WINDOW,
            max_global_failures: MAX_GLOBAL_FAILURES_PER_WINDOW,
        }
    }

    #[cfg(test)]
    pub fn with_limits_for_test(max_ip_failures: u32, max_global_failures: usize) -> Self {
        let mut store = Self::new();
        store.max_ip_failures = max_ip_failures.max(1);
        store.max_global_failures = max_global_failures.max(1);
        store
    }

    fn hash_code(&self, canonical_code: &str) -> [u8; 32] {
        let mut mac = HmacSha256::new_from_slice(&self.pepper).expect("HMAC accepts 32-byte keys");
        mac.update(canonical_code.as_bytes());
        mac.finalize().into_bytes().into()
    }

    /// Normalize a user-supplied claim code into canonical `CP-XXXX-XXXX`.
    /// Accepts optional `CP-` prefix, case-insensitive Crockford Base32,
    /// spaces/dashes, and standard Crockford homoglyph folding (`O->0`, `I/L->1`).
    pub fn normalize_code(input: &str) -> Option<String> {
        let trimmed = input.trim();
        if trimmed.is_empty() || trimmed.len() > 32 {
            return None;
        }
        let mut stripped = String::with_capacity(12);
        for ch in trimmed.chars() {
            if ch == '-' || ch == ' ' {
                continue;
            }
            if !ch.is_ascii_alphanumeric() {
                return None;
            }
            stripped.push(ch.to_ascii_uppercase());
        }
        let body = stripped.strip_prefix("CP").unwrap_or(&stripped);
        if body.len() != CODE_CHAR_LEN {
            return None;
        }
        let mut normalized = String::with_capacity(CODE_CHAR_LEN);
        for ch in body.chars() {
            let mapped = match ch {
                'O' => '0',
                'I' | 'L' => '1',
                'U' => return None,
                other if CROCKFORD_ALPHABET.contains(&(other as u8)) => other,
                _ => return None,
            };
            normalized.push(mapped);
        }
        Some(format!("CP-{}-{}", &normalized[..4], &normalized[4..]))
    }

    fn generate_code() -> String {
        let mut raw = [0u8; CODE_CHAR_LEN];
        SysRng
            .try_fill_bytes(&mut raw)
            .expect("OS randomness unavailable");
        let chars: Vec<char> = raw
            .iter()
            .map(|b| CROCKFORD_ALPHABET[(b & 0x1f) as usize] as char)
            .collect();
        format!(
            "CP-{}{}{}{}-{}{}{}{}",
            chars[0], chars[1], chars[2], chars[3], chars[4], chars[5], chars[6], chars[7]
        )
    }

    /// Mint a fresh short-lived claim code pointing to `paste_id`.
    /// Only the keyed digest of the code is stored in memory.
    pub fn mint(
        &self,
        paste_id: &str,
        ttl_seconds: Option<u64>,
        paste_expires_at: Option<i64>,
    ) -> Result<MintedClaimCode, &'static str> {
        let ttl = ttl_seconds.unwrap_or(DEFAULT_CLAIM_TTL_SECS);
        if !(MIN_CLAIM_TTL_SECS..=MAX_CLAIM_TTL_SECS).contains(&ttl) {
            return Err("claim_code_ttl_seconds must be between 60 and 3600");
        }
        let now = current_timestamp();
        let mut expires_at = now.saturating_add(ttl as i64);
        if let Some(paste_exp) = paste_expires_at {
            expires_at = expires_at.min(paste_exp);
        }
        self.mint_with_expiry(paste_id, expires_at, now)
    }

    fn mint_with_expiry(
        &self,
        paste_id: &str,
        expires_at: i64,
        now: i64,
    ) -> Result<MintedClaimCode, &'static str> {
        let mut inner = self.inner.lock().unwrap();
        // Purge expired records lazily when nearing capacity.
        if inner.records.len() >= self.max_active_codes {
            inner.records.retain(|_, rec| rec.expires_at > now);
            if inner.records.len() >= self.max_active_codes {
                if let Some(oldest_key) = inner
                    .records
                    .iter()
                    .min_by_key(|(_, rec)| rec.created_order)
                    .map(|(k, _)| *k)
                {
                    inner.records.remove(&oldest_key);
                }
            }
        }

        for _ in 0..8 {
            let code = Self::generate_code();
            let digest = self.hash_code(&code);
            if !inner.records.contains_key(&digest) {
                inner.next_order = inner.next_order.wrapping_add(1);
                let order = inner.next_order;
                inner.records.insert(
                    digest,
                    ClaimRecord {
                        paste_id: paste_id.to_owned(),
                        expires_at,
                        created_order: order,
                        failed_attempts: 0,
                    },
                );
                return Ok(MintedClaimCode { code, expires_at });
            }
        }
        Err("Unable to allocate unique claim code")
    }

    fn is_rate_limited_locked(
        &self,
        inner: &mut ClaimInner,
        client_ip: &str,
        now: Instant,
    ) -> bool {
        let global_cutoff = Duration::from_secs(GLOBAL_FAILURE_WINDOW_SECS);
        while inner
            .global_failures
            .front()
            .is_some_and(|ts| now.saturating_duration_since(*ts) > global_cutoff)
        {
            inner.global_failures.pop_front();
        }
        if inner.global_failures.len() >= self.max_global_failures {
            return true;
        }
        if let Some((count, since)) = inner.ip_failures.get(client_ip) {
            if now.saturating_duration_since(*since).as_secs() <= IP_FAILURE_WINDOW_SECS
                && *count >= self.max_ip_failures
            {
                return true;
            }
        }
        false
    }

    fn record_failure_locked(&self, inner: &mut ClaimInner, client_ip: &str, now: Instant) {
        inner.global_failures.push_back(now);
        if !inner.ip_failures.contains_key(client_ip) && inner.ip_failures.len() >= MAX_TRACKED_IPS
        {
            inner.ip_failures.retain(|_, (_, since)| {
                now.saturating_duration_since(*since).as_secs() <= IP_FAILURE_WINDOW_SECS
            });
            if inner.ip_failures.len() >= MAX_TRACKED_IPS {
                if let Some(oldest) = inner
                    .ip_failures
                    .iter()
                    .min_by_key(|(_, (_, since))| *since)
                    .map(|(k, _)| k.clone())
                {
                    inner.ip_failures.remove(&oldest);
                }
            }
        }
        let entry = inner
            .ip_failures
            .entry(client_ip.to_owned())
            .or_insert((0, now));
        if now.saturating_duration_since(entry.1).as_secs() > IP_FAILURE_WINDOW_SECS {
            *entry = (1, now);
        } else {
            entry.0 = entry.0.saturating_add(1);
        }
    }

    /// Look up a claim code without burning it yet (so an encrypted paste can
    /// validate its decryption key before burning, while still enforcing strict
    /// per-IP, global, and per-code failure lockouts).
    pub fn peek_for_claim(
        &self,
        raw_code: &str,
        client_ip: &str,
    ) -> Result<([u8; 32], String), ClaimLookupError> {
        let now_inst = Instant::now();
        let now_ts = current_timestamp();
        let mut inner = self.inner.lock().unwrap();

        if self.is_rate_limited_locked(&mut inner, client_ip, now_inst) {
            return Err(ClaimLookupError::RateLimited);
        }

        let Some(canonical) = Self::normalize_code(raw_code) else {
            self.record_failure_locked(&mut inner, client_ip, now_inst);
            return Err(ClaimLookupError::NotFound);
        };
        let digest = self.hash_code(&canonical);

        match inner.records.get(&digest) {
            Some(rec) if rec.expires_at > now_ts => Ok((digest, rec.paste_id.clone())),
            Some(_) => {
                inner.records.remove(&digest);
                self.record_failure_locked(&mut inner, client_ip, now_inst);
                Err(ClaimLookupError::NotFound)
            }
            None => {
                self.record_failure_locked(&mut inner, client_ip, now_inst);
                Err(ClaimLookupError::NotFound)
            }
        }
    }

    /// Atomically consume/burn the claim code upon successful claim.
    /// Returns `true` if this caller won the single-claim burn race.
    pub fn consume(&self, digest: &[u8; 32], client_ip: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let removed = inner.records.remove(digest).is_some();
        if removed {
            inner.ip_failures.remove(client_ip);
        }
        removed
    }

    /// Record a failed decryption attempt against an active claim code.
    /// Burns the code once `MAX_FAILED_ATTEMPTS_PER_CODE` is reached.
    pub fn record_code_failure(&self, digest: &[u8; 32], client_ip: &str) {
        let now_inst = Instant::now();
        let mut inner = self.inner.lock().unwrap();
        self.record_failure_locked(&mut inner, client_ip, now_inst);
        let should_burn = if let Some(rec) = inner.records.get_mut(digest) {
            rec.failed_attempts = rec.failed_attempts.saturating_add(1);
            rec.failed_attempts >= MAX_FAILED_ATTEMPTS_PER_CODE
        } else {
            false
        };
        if should_burn {
            inner.records.remove(digest);
        }
    }

    /// Remove a claim code when the underlying paste no longer exists.
    pub fn discard(&self, digest: &[u8; 32]) {
        self.inner.lock().unwrap().records.remove(digest);
    }

    #[cfg(test)]
    pub fn active_count(&self) -> usize {
        self.inner.lock().unwrap().records.len()
    }

    #[cfg(test)]
    pub fn mint_expired_for_test(&self, paste_id: &str) -> String {
        let now = current_timestamp();
        self.mint_with_expiry(paste_id, now - 1, now)
            .expect("mint expired")
            .code
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_crockford_codes_and_rejects_malformed() {
        assert_eq!(
            ClaimCodeStore::normalize_code("cp-84k2-m9q7").as_deref(),
            Some("CP-84K2-M9Q7")
        );
        assert_eq!(
            ClaimCodeStore::normalize_code("84K2M9Q7").as_deref(),
            Some("CP-84K2-M9Q7")
        );
        assert_eq!(
            ClaimCodeStore::normalize_code("  cp o il 2 m 9 q 7 ").as_deref(),
            Some("CP-0112-M9Q7")
        );
        for bad in [
            "",
            "CP-123",
            "CP-UUUU-1234",
            "CP-84K2-M9Q7!",
            "CP-84K2-M9Q79",
        ] {
            assert!(ClaimCodeStore::normalize_code(bad).is_none());
        }
    }

    #[test]
    fn single_use_burn_and_expiry() {
        let store = ClaimCodeStore::new();
        let minted = store.mint("paste_123", Some(600), None).unwrap();
        assert!(minted.code.starts_with("CP-"));
        assert_eq!(minted.code.len(), 12);

        let (digest, paste_id) = store.peek_for_claim(&minted.code, "127.0.0.1").unwrap();
        assert_eq!(paste_id, "paste_123");
        assert!(store.consume(&digest, "127.0.0.1"));
        // Second consume fails (single-use race safe)
        assert!(!store.consume(&digest, "127.0.0.1"));
        // Second lookup fails
        assert_eq!(
            store.peek_for_claim(&minted.code, "127.0.0.1"),
            Err(ClaimLookupError::NotFound)
        );

        let expired = store.mint_expired_for_test("paste_old");
        assert_eq!(
            store.peek_for_claim(&expired, "127.0.0.1"),
            Err(ClaimLookupError::NotFound)
        );
        assert_eq!(store.active_count(), 0);
    }

    #[test]
    fn per_ip_global_and_per_code_lockouts_trigger() {
        let store = ClaimCodeStore::with_limits_for_test(3, 100);
        for _ in 0..3 {
            assert_eq!(
                store.peek_for_claim("CP-0000-0000", "10.0.0.1"),
                Err(ClaimLookupError::NotFound)
            );
        }
        assert_eq!(
            store.peek_for_claim("CP-0000-0000", "10.0.0.1"),
            Err(ClaimLookupError::RateLimited)
        );
        // Different IP still allowed
        assert_eq!(
            store.peek_for_claim("CP-0000-0000", "10.0.0.2"),
            Err(ClaimLookupError::NotFound)
        );

        // Global limit across distinct IPs
        let global_store = ClaimCodeStore::with_limits_for_test(10, 4);
        for i in 0..4 {
            assert_eq!(
                global_store.peek_for_claim("CP-0000-0000", &format!("10.0.1.{i}")),
                Err(ClaimLookupError::NotFound)
            );
        }
        assert_eq!(
            global_store.peek_for_claim("CP-0000-0000", "10.0.1.99"),
            Err(ClaimLookupError::RateLimited)
        );

        // Per-code failure burns code after MAX_FAILED_ATTEMPTS_PER_CODE
        let code_store = ClaimCodeStore::with_limits_for_test(100, 100);
        let minted = code_store.mint("enc_paste", Some(600), None).unwrap();
        let (digest, _) = code_store.peek_for_claim(&minted.code, "10.0.2.1").unwrap();
        for _ in 0..MAX_FAILED_ATTEMPTS_PER_CODE {
            code_store.record_code_failure(&digest, "10.0.2.1");
        }
        assert_eq!(
            code_store.peek_for_claim(&minted.code, "10.0.2.2"),
            Err(ClaimLookupError::NotFound)
        );
    }

    #[test]
    fn enforces_ttl_bounds() {
        let store = ClaimCodeStore::new();
        assert!(store.mint("p1", Some(10), None).is_err());
        assert!(store.mint("p1", Some(7200), None).is_err());
        assert!(store.mint("p1", Some(600), None).is_ok());
    }
}
