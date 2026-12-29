pub mod sqlite;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use utoipa::ToSchema;

pub use sqlite::{SqlitePasteStore, SqliteStoreConfig, SqliteStoreError, SqliteSynchronous};

/// Coarse event types recorded in the privacy-preserving aggregate metrics table.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MetricEventKind {
    Create,
    Read,
    BurnRead,
    DeniedRequest,
}

/// Coarse client surface labels for aggregate metrics.
/// Intentionally bounded to a small static enum so IPs, paste IDs, user agents,
/// and request payloads can never enter the metrics store.
#[derive(
    Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum MetricSource {
    Web,
    Mcp,
    Cli,
    Api,
    Other,
}

impl MetricSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Mcp => "mcp",
            Self::Cli => "cli",
            Self::Api => "api",
            Self::Other => "other",
        }
    }

    pub fn from_label(raw: &str) -> Self {
        match raw {
            "web" => Self::Web,
            "mcp" => Self::Mcp,
            "cli" => Self::Cli,
            "api" => Self::Api,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AggregateMetricTotals {
    pub creates: u64,
    pub reads: u64,
    pub burn_reads: u64,
    pub denied_requests: u64,
}

impl AggregateMetricTotals {
    pub fn record(&mut self, event: MetricEventKind) {
        match event {
            MetricEventKind::Create => self.creates = self.creates.saturating_add(1),
            MetricEventKind::Read => self.reads = self.reads.saturating_add(1),
            MetricEventKind::BurnRead => self.burn_reads = self.burn_reads.saturating_add(1),
            MetricEventKind::DeniedRequest => {
                self.denied_requests = self.denied_requests.saturating_add(1)
            }
        }
    }

    pub fn add_assign(&mut self, other: &Self) {
        self.creates = self.creates.saturating_add(other.creates);
        self.reads = self.reads.saturating_add(other.reads);
        self.burn_reads = self.burn_reads.saturating_add(other.burn_reads);
        self.denied_requests = self.denied_requests.saturating_add(other.denied_requests);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AggregateMetricBucket {
    /// Start of the UTC minute bucket (Unix epoch seconds, floored to 60s).
    pub bucket_minute: i64,
    pub source: MetricSource,
    pub creates: u64,
    pub reads: u64,
    pub burn_reads: u64,
    pub denied_requests: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AggregateMetricsSummary {
    pub window_seconds: i64,
    pub totals: AggregateMetricTotals,
    pub by_source: BTreeMap<String, AggregateMetricTotals>,
    pub buckets: Vec<AggregateMetricBucket>,
}

/// Floor a Unix timestamp (seconds) to the start of its UTC minute bucket.
pub const fn floor_to_minute(timestamp_secs: i64) -> i64 {
    timestamp_secs - timestamp_secs.rem_euclid(60)
}

/// Compute the canonical lowercase hex SHA-256 hash of a sender revocation token.
/// Callers must never persist or log the plaintext revocation token.
pub fn hash_revoke_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

/// Verify a candidate revocation token against a stored SHA-256 hex digest in constant time.
pub fn verify_revoke_token_hash(expected_hash: &str, candidate_token: &str) -> bool {
    if expected_hash.len() != 64
        || !expected_hash
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    let computed = hash_revoke_token(candidate_token);
    computed.as_bytes().ct_eq(expected_hash.as_bytes()).into()
}
