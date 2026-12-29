//! Invisible, zero-PII adaptive burst defense for anonymous write paths.
//!
//! - Normal human write cadence and authenticated agents/CLI (`RequireWriteAuth`
//!   carrying a valid write token, API key, or session) pass with zero friction.
//! - Rapid anomalous bursts from unauthenticated callers trigger progressive
//!   `Retry-After` backoff (and optional single-use challenge recovery) while
//!   incrementing aggregate `burst_blocks` telemetry.
//! - Bucket keys are keyed with a random per-process ephemeral HMAC-SHA256 salt
//!   and truncated to 16 opaque bytes in memory — raw IPs are never stored,
//!   logged, or persisted.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hmac::{Hmac, KeyInit, Mac};
use rand::{rngs::SysRng, TryRng};
use sha2::Sha256;
use zeroize::Zeroizing;

use super::api_keys::WritePrincipal;

type HmacSha256 = Hmac<Sha256>;
type BucketKey = [u8; 16];

pub type SharedBurstDefense = Arc<AdaptiveBurstDefense>;

const MAX_TRACKED_BUCKETS: usize = 10_000;
const IDLE_EVICTION_WINDOW: Duration = Duration::from_secs(600);
const DEFAULT_BURST_CAPACITY: f64 = 20.0;
const DEFAULT_REFILL_PER_SEC: f64 = 2.0;
const DEFAULT_BASE_BACKOFF_SECS: u64 = 5;
const MAX_BACKOFF_SECS: u64 = 300;

#[derive(Debug, Clone, Copy)]
pub struct BurstConfig {
    pub enabled: bool,
    pub burst_capacity: f64,
    pub refill_per_sec: f64,
    pub base_backoff_secs: u64,
    pub max_tracked_buckets: usize,
}

impl Default for BurstConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            burst_capacity: DEFAULT_BURST_CAPACITY,
            refill_per_sec: DEFAULT_REFILL_PER_SEC,
            base_backoff_secs: DEFAULT_BASE_BACKOFF_SECS,
            max_tracked_buckets: MAX_TRACKED_BUCKETS,
        }
    }
}

impl BurstConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(raw) = std::env::var("COPYPASTE_BURST_ENABLED") {
            if let Some(flag) = super::config::parse_bool(&raw) {
                cfg.enabled = flag;
            }
        }
        if let Ok(raw) = std::env::var("COPYPASTE_BURST_CAPACITY") {
            if let Ok(val) = raw.trim().parse::<u32>() {
                if val > 0 {
                    cfg.burst_capacity = val as f64;
                }
            }
        }
        if let Ok(raw) = std::env::var("COPYPASTE_BURST_REFILL_PER_SEC") {
            if let Ok(val) = raw.trim().parse::<f64>() {
                if val.is_finite() && val > 0.0 {
                    cfg.refill_per_sec = val;
                }
            }
        }
        if let Ok(raw) = std::env::var("COPYPASTE_BURST_BASE_BACKOFF_SECS") {
            if let Ok(val) = raw.trim().parse::<u64>() {
                if val > 0 {
                    cfg.base_backoff_secs = val.min(MAX_BACKOFF_SECS);
                }
            }
        }
        cfg
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BurstDecision {
    Allow,
    Throttled {
        retry_after_secs: u64,
        violations: u32,
        challenge_escalation: bool,
    },
}

struct BucketState {
    tokens: f64,
    last_refill: Instant,
    last_seen: Instant,
    violations: u32,
    cooldown_until: Option<Instant>,
}

pub struct AdaptiveBurstDefense {
    config: BurstConfig,
    /// Random per-process ephemeral key; zeroized on drop, never logged or persisted.
    salt: Zeroizing<[u8; 32]>,
    buckets: Mutex<HashMap<BucketKey, BucketState>>,
}

impl Default for AdaptiveBurstDefense {
    fn default() -> Self {
        Self::with_config(BurstConfig::default())
    }
}

impl AdaptiveBurstDefense {
    pub fn from_env() -> Self {
        Self::with_config(BurstConfig::from_env())
    }

    pub fn with_config(config: BurstConfig) -> Self {
        let mut salt = Zeroizing::new([0u8; 32]);
        SysRng
            .try_fill_bytes(&mut *salt)
            .expect("OS randomness unavailable for burst defense salt");
        Self {
            config,
            salt,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Derive a 128-bit salted opaque bucket key without retaining the raw caller IP.
    fn bucket_key(&self, raw_caller: &str) -> BucketKey {
        let mut mac = HmacSha256::new_from_slice(&*self.salt).expect("HMAC accepts 32-byte key");
        mac.update(raw_caller.as_bytes());
        let digest = mac.finalize().into_bytes();
        let mut key = [0u8; 16];
        key.copy_from_slice(&digest[..16]);
        key
    }

    /// Check whether a write request should proceed.
    ///
    /// Authenticated callers (`StaticToken`, `ApiKey`, `UserSession`) bypass
    /// anonymous burst throttling completely.
    pub fn check_write(
        &self,
        principal: &WritePrincipal,
        raw_caller: &str,
        challenge_satisfied: bool,
    ) -> BurstDecision {
        self.check_write_at(principal, raw_caller, challenge_satisfied, Instant::now())
    }

    pub fn check_write_at(
        &self,
        principal: &WritePrincipal,
        raw_caller: &str,
        challenge_satisfied: bool,
        now: Instant,
    ) -> BurstDecision {
        if !self.config.enabled {
            return BurstDecision::Allow;
        }
        // Authenticated agents, CLI tokens, API keys, and sessions pass with zero friction.
        if !matches!(principal, WritePrincipal::Anonymous) {
            return BurstDecision::Allow;
        }

        let key = self.bucket_key(raw_caller);
        let Ok(mut map) = self.buckets.lock() else {
            return BurstDecision::Allow;
        };

        if !map.contains_key(&key) && map.len() >= self.config.max_tracked_buckets.max(1) {
            map.retain(|_, state| {
                now.saturating_duration_since(state.last_seen) <= IDLE_EVICTION_WINDOW
            });
            if map.len() >= self.config.max_tracked_buckets.max(1) {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, state)| state.last_seen)
                    .map(|(k, _)| *k)
                {
                    map.remove(&oldest_key);
                }
            }
        }

        let state = map.entry(key).or_insert_with(|| BucketState {
            tokens: self.config.burst_capacity,
            last_refill: now,
            last_seen: now,
            violations: 0,
            cooldown_until: None,
        });

        let elapsed = now
            .saturating_duration_since(state.last_refill)
            .as_secs_f64();
        if elapsed > 0.0 {
            state.tokens = (state.tokens + elapsed * self.config.refill_per_sec)
                .min(self.config.burst_capacity);
            state.last_refill = now;
        }

        // Decay violation streak after sustained quiet period.
        if now.saturating_duration_since(state.last_seen) >= Duration::from_secs(120) {
            state.violations = 0;
            state.cooldown_until = None;
        }
        state.last_seen = now;

        // If caller is currently in cooldown, allow recovery only via a valid single-use challenge.
        if let Some(until) = state.cooldown_until {
            if now < until {
                if challenge_satisfied {
                    state.cooldown_until = None;
                    state.tokens = 0.0;
                    return BurstDecision::Allow;
                }
                state.violations = state.violations.saturating_add(1);
                let backoff =
                    progressive_backoff_secs(self.config.base_backoff_secs, state.violations);
                state.cooldown_until = Some(now + Duration::from_secs(backoff));
                return BurstDecision::Throttled {
                    retry_after_secs: backoff,
                    violations: state.violations,
                    challenge_escalation: state.violations >= 2,
                };
            } else {
                state.cooldown_until = None;
            }
        }

        if state.tokens >= 1.0 {
            state.tokens -= 1.0;
            return BurstDecision::Allow;
        }

        // Bucket exhausted: allow single-use challenge bypass or escalate progressive backoff.
        if challenge_satisfied {
            return BurstDecision::Allow;
        }

        state.violations = state.violations.saturating_add(1);
        let backoff = progressive_backoff_secs(self.config.base_backoff_secs, state.violations);
        state.cooldown_until = Some(now + Duration::from_secs(backoff));
        BurstDecision::Throttled {
            retry_after_secs: backoff,
            violations: state.violations,
            challenge_escalation: state.violations >= 2,
        }
    }

    #[cfg(test)]
    fn tracked_bucket_count(&self) -> usize {
        self.buckets.lock().map(|m| m.len()).unwrap_or(0)
    }
}

fn progressive_backoff_secs(base_secs: u64, violations: u32) -> u64 {
    let shift = violations.saturating_sub(1).min(10);
    base_secs
        .saturating_mul(1u64 << shift)
        .clamp(1, MAX_BACKOFF_SECS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_rate_passes_and_authenticated_callers_always_bypass() {
        let defense = AdaptiveBurstDefense::with_config(BurstConfig {
            enabled: true,
            burst_capacity: 3.0,
            refill_per_sec: 1.0,
            base_backoff_secs: 5,
            max_tracked_buckets: 100,
        });
        let base = Instant::now();

        // Normal anonymous writes within burst capacity succeed
        for i in 0..3 {
            assert_eq!(
                defense.check_write_at(
                    &WritePrincipal::Anonymous,
                    "203.0.113.10",
                    false,
                    base + Duration::from_millis(i * 100),
                ),
                BurstDecision::Allow
            );
        }

        // Authenticated token callers (including scoped ephemeral cpt_ tokens) bypass completely.
        let scoped =
            WritePrincipal::EphemeralToken(crate::server::tokens::AuthenticatedScopedToken {
                id: "tok_test".to_string(),
                scopes: vec![
                    crate::server::tokens::TokenScope::Read,
                    crate::server::tokens::TokenScope::Write,
                    crate::server::tokens::TokenScope::Channel,
                ],
                label: Some("agent".to_string()),
                expires_at: 2_000_000_000,
            });
        for _ in 0..50 {
            assert_eq!(
                defense.check_write_at(&WritePrincipal::StaticToken, "203.0.113.10", false, base),
                BurstDecision::Allow
            );
            assert_eq!(
                defense.check_write_at(&scoped, "203.0.113.10", false, base),
                BurstDecision::Allow
            );
        }
    }

    #[test]
    fn unauthenticated_flood_triggers_progressive_backoff_and_challenge_recovery() {
        let defense = AdaptiveBurstDefense::with_config(BurstConfig {
            enabled: true,
            burst_capacity: 2.0,
            refill_per_sec: 0.5,
            base_backoff_secs: 5,
            max_tracked_buckets: 100,
        });
        let base = Instant::now();

        assert_eq!(
            defense.check_write_at(&WritePrincipal::Anonymous, "198.51.100.4", false, base),
            BurstDecision::Allow
        );
        assert_eq!(
            defense.check_write_at(&WritePrincipal::Anonymous, "198.51.100.4", false, base),
            BurstDecision::Allow
        );

        // Violation 1 -> 5s backoff
        assert_eq!(
            defense.check_write_at(&WritePrincipal::Anonymous, "198.51.100.4", false, base),
            BurstDecision::Throttled {
                retry_after_secs: 5,
                violations: 1,
                challenge_escalation: false,
            }
        );

        // Violation 2 while still in cooldown -> 10s backoff + challenge escalation
        assert_eq!(
            defense.check_write_at(
                &WritePrincipal::Anonymous,
                "198.51.100.4",
                false,
                base + Duration::from_secs(1),
            ),
            BurstDecision::Throttled {
                retry_after_secs: 10,
                violations: 2,
                challenge_escalation: true,
            }
        );

        // Valid single-use challenge recovers smoothly
        assert_eq!(
            defense.check_write_at(
                &WritePrincipal::Anonymous,
                "198.51.100.4",
                true,
                base + Duration::from_secs(2),
            ),
            BurstDecision::Allow
        );
    }

    #[test]
    fn bucket_keys_are_salted_and_map_respects_hard_cap() {
        let a = AdaptiveBurstDefense::with_config(BurstConfig {
            max_tracked_buckets: 2,
            ..Default::default()
        });
        let b = AdaptiveBurstDefense::with_config(BurstConfig {
            max_tracked_buckets: 2,
            ..Default::default()
        });
        // Independent random salts yield distinct opaque keys for the same IP
        assert_ne!(a.bucket_key("192.0.2.1"), b.bucket_key("192.0.2.1"));

        let base = Instant::now();
        for idx in 0..5 {
            let ip = format!("192.0.2.{idx}");
            let _ = a.check_write_at(
                &WritePrincipal::Anonymous,
                &ip,
                false,
                base + Duration::from_secs(idx as u64),
            );
        }
        assert_eq!(a.tracked_bucket_count(), 2);
    }
}
