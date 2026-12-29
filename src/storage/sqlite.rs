use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use nanoid::nanoid;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use thiserror::Error;
use tokio::sync::Notify;

use crate::storage::{
    floor_to_minute, verify_revoke_token_hash, AggregateMetricBucket, AggregateMetricTotals,
    AggregateMetricsSummary, MetricEventKind, MetricSource,
};
use crate::{
    DailyCount, EncryptionAlgorithm, EncryptionUsage, FormatUsage, PasteError, PasteFormat,
    PasteMutationError, PasteStore, PersistenceError, StoreStats, StoredContent, StoredPaste,
};

pub const DEFAULT_SQLITE_PASTE_PATH: &str = "./data/copypaste-pastes.db";
const DEFAULT_BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const METRICS_RETENTION_SECONDS: i64 = 30 * 24 * 60 * 60;
const MAX_METRICS_WINDOW_SECONDS: i64 = 30 * 24 * 60 * 60;
const SCHEMA_VERSION_V1: i64 = 1;
const SCHEMA_VERSION_V2: i64 = 2;

const SHORT_ID_ALPHABET: [char; 62] = [
    '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I',
    'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'a', 'b',
    'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u',
    'v', 'w', 'x', 'y', 'z',
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SqliteSynchronous {
    #[default]
    Normal,
    Full,
}

impl SqliteSynchronous {
    fn as_pragma(self) -> &'static str {
        match self {
            Self::Normal => "NORMAL",
            Self::Full => "FULL",
        }
    }

    fn from_env() -> Result<Self, SqliteStoreError> {
        match env::var("COPYPASTE_SQLITE_SYNCHRONOUS") {
            Ok(raw) => match raw.trim().to_ascii_uppercase().as_str() {
                "" | "NORMAL" => Ok(Self::Normal),
                "FULL" => Ok(Self::Full),
                _ => Err(SqliteStoreError::InvalidConfig(
                    "COPYPASTE_SQLITE_SYNCHRONOUS must be NORMAL or FULL".to_string(),
                )),
            },
            Err(env::VarError::NotPresent) => Ok(Self::Normal),
            Err(env::VarError::NotUnicode(_)) => Err(SqliteStoreError::InvalidConfig(
                "COPYPASTE_SQLITE_SYNCHRONOUS must contain valid Unicode".to_string(),
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SqliteStoreConfig {
    pub path: PathBuf,
    pub busy_timeout: Duration,
    pub synchronous: SqliteSynchronous,
    pub sweep_interval: Duration,
}

impl SqliteStoreConfig {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            busy_timeout: DEFAULT_BUSY_TIMEOUT,
            synchronous: SqliteSynchronous::Normal,
            sweep_interval: DEFAULT_SWEEP_INTERVAL,
        }
    }

    pub fn from_env() -> Result<Self, SqliteStoreError> {
        let path = resolve_sqlite_path_from_env()?;
        let synchronous = SqliteSynchronous::from_env()?;
        let sweep_interval = resolve_sweep_interval_from_env()?;
        Ok(Self {
            path,
            busy_timeout: DEFAULT_BUSY_TIMEOUT,
            synchronous,
            sweep_interval,
        })
    }
}

#[derive(Debug, Error)]
pub enum SqliteStoreError {
    #[error("invalid SQLite configuration: {0}")]
    InvalidConfig(String),
    #[error("SQLite database path is empty or invalid")]
    InvalidPath,
    #[error("SQLite database parent is not a directory: {0}")]
    InvalidParent(PathBuf),
    #[error("SQLite database parent directory must be owned by this process and mode 0700: {0}")]
    InsecureParent(PathBuf),
    #[error("SQLite database path is not a regular owner-controlled file: {0}")]
    InsecureFile(PathBuf),
    #[error("SQLite filesystem error: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

/// Durable SQLite paste store with WAL mode, atomic burn-after-read, indexed TTL
/// expiration, forward-compatible pillar columns, and privacy-preserving minute-bucketed
/// aggregate metrics.
pub struct SqlitePasteStore {
    conn: Arc<Mutex<Connection>>,
    path: Option<PathBuf>,
    shutdown: Arc<Notify>,
}

impl Drop for SqlitePasteStore {
    fn drop(&mut self) {
        self.shutdown.notify_waiters();
    }
}

impl SqlitePasteStore {
    /// Open or create a durable SQLite paste database at `path` with safe defaults.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, SqliteStoreError> {
        Self::open_with_config(SqliteStoreConfig::new(path.as_ref()))
    }

    /// Open or create a durable SQLite paste database using an explicit config.
    pub fn open_with_config(config: SqliteStoreConfig) -> Result<Self, SqliteStoreError> {
        validate_sqlite_path(&config.path)?;
        prepare_database_path(&config.path)?;

        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&config.path, flags)?;
        configure_connection(&conn, config.busy_timeout, config.synchronous, true)?;
        run_migrations(&conn)?;
        tighten_sidecar_permissions(&config.path)?;

        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            path: Some(config.path),
            shutdown: Arc::new(Notify::new()),
        })
    }

    /// Open a configured SQLite paste store from environment variables.
    pub fn from_env() -> Result<Self, SqliteStoreError> {
        let config = SqliteStoreConfig::from_env()?;
        Self::open_with_config(config)
    }

    /// Open an in-memory SQLite database (for isolated tests).
    pub fn in_memory() -> Result<Self, SqliteStoreError> {
        let conn = Connection::open_in_memory()?;
        configure_connection(
            &conn,
            DEFAULT_BUSY_TIMEOUT,
            SqliteSynchronous::Normal,
            false,
        )?;
        run_migrations(&conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            path: None,
            shutdown: Arc::new(Notify::new()),
        })
    }

    /// Filesystem path of the backing SQLite file, if file-backed.
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Spawn a lightweight background TTL expiry sweeper tied to this store's
    /// lifetime. When all strong `Arc<SqlitePasteStore>` references are dropped,
    /// the sweeper exits immediately.
    pub fn spawn_expiry_sweeper(store: &Arc<Self>, interval: Duration) {
        if interval.is_zero() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let weak: Weak<Self> = Arc::downgrade(store);
        let shutdown = Arc::clone(&store.shutdown);
        handle.spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown.notified() => break,
                    _ = tokio::time::sleep(interval) => {
                        let Some(strong) = weak.upgrade() else {
                            break;
                        };
                        if let Err(err) = strong.purge_expired().await {
                            log::warn!("sqlite expiry sweep failed: {err}");
                        }
                    }
                }
            }
        });
    }

    /// Record a coarse metric event at an explicit Unix timestamp (useful for testing
    /// windowed 1h/24h/7d metric rollups deterministically).
    pub async fn record_metric_at(
        &self,
        event: MetricEventKind,
        source: MetricSource,
        timestamp_secs: i64,
    ) -> Result<(), PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let bucket = floor_to_minute(timestamp_secs);
        let source_label = source.as_str();
        let (creates, reads, burn_reads, denied_requests) = match event {
            MetricEventKind::Create => (1i64, 0i64, 0i64, 0i64),
            MetricEventKind::Read => (0, 1, 0, 0),
            MetricEventKind::BurnRead => (0, 0, 1, 0),
            MetricEventKind::DeniedRequest => (0, 0, 0, 1),
        };
        tokio::task::spawn_blocking(move || {
            let guard = lock_conn(&conn, "metrics")?;
            guard
                .execute(
                    "INSERT INTO aggregate_metrics
                        (bucket_minute, source, creates, reads, burn_reads, denied_requests)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(bucket_minute, source) DO UPDATE SET
                        creates = creates + excluded.creates,
                        reads = reads + excluded.reads,
                        burn_reads = burn_reads + excluded.burn_reads,
                        denied_requests = denied_requests + excluded.denied_requests",
                    params![
                        bucket,
                        source_label,
                        creates,
                        reads,
                        burn_reads,
                        denied_requests
                    ],
                )
                .map_err(|e| PersistenceError::Save("metrics".to_string(), e.to_string()))?;
            Ok(())
        })
        .await
        .map_err(|e| PersistenceError::Save("metrics".to_string(), e.to_string()))?
    }

    /// Query aggregate metrics relative to an explicit `now_secs` timestamp.
    pub async fn query_metrics_at(
        &self,
        window_seconds: i64,
        now_secs: i64,
    ) -> Result<AggregateMetricsSummary, PersistenceError> {
        let bounded_window = window_seconds.clamp(60, MAX_METRICS_WINDOW_SECONDS);
        let cutoff = floor_to_minute(now_secs.saturating_sub(bounded_window));
        let conn = Arc::clone(&self.conn);

        tokio::task::spawn_blocking(move || {
            let guard = lock_conn(&conn, "metrics")?;
            let mut stmt = guard
                .prepare(
                    "SELECT bucket_minute, source, creates, reads, burn_reads, denied_requests
                     FROM aggregate_metrics
                     WHERE bucket_minute >= ?1
                     ORDER BY bucket_minute ASC, source ASC",
                )
                .map_err(|e| PersistenceError::Load("metrics".to_string(), e.to_string()))?;

            let rows = stmt
                .query_map(params![cutoff], |row| {
                    let source_raw: String = row.get(1)?;
                    Ok(AggregateMetricBucket {
                        bucket_minute: row.get(0)?,
                        source: MetricSource::from_label(&source_raw),
                        creates: row.get::<_, i64>(2)?.max(0) as u64,
                        reads: row.get::<_, i64>(3)?.max(0) as u64,
                        burn_reads: row.get::<_, i64>(4)?.max(0) as u64,
                        denied_requests: row.get::<_, i64>(5)?.max(0) as u64,
                    })
                })
                .map_err(|e| PersistenceError::Load("metrics".to_string(), e.to_string()))?;

            let mut totals = AggregateMetricTotals::default();
            let mut by_source: BTreeMap<String, AggregateMetricTotals> = BTreeMap::new();
            let mut buckets = Vec::new();

            for row in rows {
                let bucket =
                    row.map_err(|e| PersistenceError::Load("metrics".to_string(), e.to_string()))?;
                let delta = AggregateMetricTotals {
                    creates: bucket.creates,
                    reads: bucket.reads,
                    burn_reads: bucket.burn_reads,
                    denied_requests: bucket.denied_requests,
                };
                totals.add_assign(&delta);
                by_source
                    .entry(bucket.source.as_str().to_string())
                    .or_default()
                    .add_assign(&delta);
                buckets.push(bucket);
            }

            Ok(AggregateMetricsSummary {
                window_seconds: bounded_window,
                totals,
                by_source,
                buckets,
            })
        })
        .await
        .map_err(|e| PersistenceError::Load("metrics".to_string(), e.to_string()))?
    }
}

#[async_trait]
impl PasteStore for SqlitePasteStore {
    async fn create_paste(&self, paste: StoredPaste) -> Result<String, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let serialized = serde_json::to_string(&paste)
            .map_err(|e| PersistenceError::Save("new".to_string(), e.to_string()))?;
        let format_str = paste.format.to_string();
        let algorithm_str = encryption_algorithm_label(&paste.content).to_string();
        let created_at = paste.created_at;
        let expires_at = paste.expires_at;
        let burn = i64::from(paste.burn_after_reading);
        let not_before = paste.metadata.not_before.or(paste.not_before);
        let not_after = paste.metadata.not_after.or(paste.not_after);
        let is_live = i64::from(paste.is_live);
        let owner_token_hash = paste.owner_token_hash.clone();
        let revoke_token_hash = paste.metadata.revoke_token_hash.clone();
        let is_zero_knowledge = i64::from(paste.metadata.is_zero_knowledge);
        let content_type = paste.metadata.content_type.clone();
        let client_kind = paste.metadata.client_kind.clone();

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, "new")?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Save("new".to_string(), e.to_string()))?;

            for _ in 0..8 {
                let candidate = nanoid!(43);
                let inserted = tx.execute(
                    "INSERT OR IGNORE INTO pastes (
                        id, payload_json, format, encryption_algorithm,
                        created_at, expires_at, burn_after_reading,
                        not_before, not_after, is_live, owner_token_hash,
                        revoke_token_hash, is_zero_knowledge, content_type, client_kind
                     ) VALUES (
                        ?1, ?2, ?3, ?4,
                        ?5, ?6, ?7,
                        ?8, ?9, ?10, ?11,
                        ?12, ?13, ?14, ?15
                     )",
                    params![
                        candidate,
                        serialized,
                        format_str,
                        algorithm_str,
                        created_at,
                        expires_at,
                        burn,
                        not_before,
                        not_after,
                        is_live,
                        owner_token_hash,
                        revoke_token_hash,
                        is_zero_knowledge,
                        content_type,
                        client_kind,
                    ],
                );
                match inserted {
                    Ok(1) => {
                        tx.commit().map_err(|e| {
                            PersistenceError::Save(candidate.clone(), e.to_string())
                        })?;
                        return Ok(candidate);
                    }
                    Ok(_) => continue,
                    Err(e) => {
                        return Err(PersistenceError::Save(candidate, e.to_string()));
                    }
                }
            }
            Err(PersistenceError::Save(
                "new".to_string(),
                "exhausted ID generation attempts".to_string(),
            ))
        })
        .await
        .map_err(|e| PersistenceError::Save("new".to_string(), e.to_string()))?
    }

    async fn get_paste(&self, id: &str) -> Result<StoredPaste, PasteError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();
        let now = current_epoch_secs();

        tokio::task::spawn_blocking(move || {
            let guard = lock_conn(&conn, &lookup_id).map_err(PasteError::Persistence)?;
            let canonical = resolve_canonical_id(&guard, &lookup_id).map_err(|e| {
                PasteError::Persistence(PersistenceError::Load(lookup_id.clone(), e.to_string()))
            })?;

            let row: Option<(String, Option<i64>)> = guard
                .query_row(
                    "SELECT payload_json, expires_at FROM pastes WHERE id = ?1",
                    params![canonical],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| {
                    PasteError::Persistence(PersistenceError::Load(
                        canonical.clone(),
                        e.to_string(),
                    ))
                })?;

            let Some((payload_json, expires_at)) = row else {
                return Err(PasteError::NotFound(canonical));
            };

            if expires_at.is_some_and(|exp| now >= exp) {
                let _ = guard.execute("DELETE FROM pastes WHERE id = ?1", params![canonical]);
                return Err(PasteError::Expired(canonical));
            }

            let paste: StoredPaste = serde_json::from_str(&payload_json).map_err(|e| {
                PasteError::Persistence(PersistenceError::Load(canonical.clone(), e.to_string()))
            })?;
            if paste.expires_at.is_some_and(|exp| now >= exp) {
                let _ = guard.execute("DELETE FROM pastes WHERE id = ?1", params![canonical]);
                return Err(PasteError::Expired(canonical));
            }

            Ok(paste)
        })
        .await
        .map_err(|e| {
            PasteError::Persistence(PersistenceError::Load(id.to_string(), e.to_string()))
        })?
    }

    async fn consume_paste(&self, id: &str) -> Result<Option<StoredPaste>, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();
        let now = current_epoch_secs();

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, &lookup_id)?;
            // BEGIN IMMEDIATE acquires the write lock up front, guaranteeing strict
            // serialization across concurrent threads and processes on the same DB.
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            let canonical = resolve_canonical_id(&tx, &lookup_id)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            // Atomic single-consumer delete+return; foreign key cascade cleans up aliases
            // in the same transaction.
            let deleted: Option<(String, Option<i64>)> = tx
                .query_row(
                    "DELETE FROM pastes WHERE id = ?1 RETURNING payload_json, expires_at",
                    params![canonical],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            tx.commit()
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            let Some((payload_json, expires_at)) = deleted else {
                return Ok(None);
            };

            if expires_at.is_some_and(|exp| now >= exp) {
                return Ok(None);
            }

            let paste: StoredPaste = serde_json::from_str(&payload_json)
                .map_err(|e| PersistenceError::Load(canonical.clone(), e.to_string()))?;

            if paste.expires_at.is_some_and(|exp| now >= exp) {
                return Ok(None);
            }

            Ok(Some(paste))
        })
        .await
        .map_err(|e| PersistenceError::Delete(id.to_string(), e.to_string()))?
    }

    async fn delete_paste(&self, id: &str) -> Result<bool, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, &lookup_id)?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            let canonical = resolve_canonical_id(&tx, &lookup_id)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            let affected = tx
                .execute("DELETE FROM pastes WHERE id = ?1", params![canonical])
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            tx.commit()
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            Ok(affected > 0)
        })
        .await
        .map_err(|e| PersistenceError::Delete(id.to_string(), e.to_string()))?
    }

    async fn revoke_paste(&self, id: &str, revoke_token: &str) -> Result<bool, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();
        let token = revoke_token.to_string();

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, &lookup_id)?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            let canonical = resolve_canonical_id(&tx, &lookup_id)
                .map_err(|e| PersistenceError::Delete(lookup_id.clone(), e.to_string()))?;

            let stored_hash: Option<Option<String>> = tx
                .query_row(
                    "SELECT revoke_token_hash FROM pastes WHERE id = ?1",
                    params![canonical],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| PersistenceError::Load(canonical.clone(), e.to_string()))?;

            let Some(Some(expected_hash)) = stored_hash else {
                tx.commit()
                    .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;
                return Ok(false);
            };

            if !verify_revoke_token_hash(&expected_hash, &token) {
                tx.commit()
                    .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;
                return Ok(false);
            }

            let affected = tx
                .execute("DELETE FROM pastes WHERE id = ?1", params![canonical])
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            tx.commit()
                .map_err(|e| PersistenceError::Delete(canonical.clone(), e.to_string()))?;

            Ok(affected > 0)
        })
        .await
        .map_err(|e| PersistenceError::Delete(id.to_string(), e.to_string()))?
    }

    async fn get_all_paste_ids(&self) -> Vec<String> {
        let conn = Arc::clone(&self.conn);
        let now = current_epoch_secs();
        tokio::task::spawn_blocking(move || {
            let Ok(guard) = conn.lock() else {
                return Vec::new();
            };
            let Ok(mut stmt) = guard.prepare(
                "SELECT id FROM pastes WHERE expires_at IS NULL OR expires_at > ?1 ORDER BY created_at DESC",
            ) else {
                return Vec::new();
            };
            let Ok(rows) = stmt.query_map(params![now], |row| row.get::<_, String>(0)) else {
                return Vec::new();
            };
            rows.filter_map(Result::ok).collect()
        })
        .await
        .unwrap_or_default()
    }

    async fn stats(&self) -> StoreStats {
        let conn = Arc::clone(&self.conn);
        let now = current_epoch_secs();
        tokio::task::spawn_blocking(move || {
            let Ok(guard) = conn.lock() else {
                return StoreStats::default();
            };
            let Ok(mut stmt) = guard.prepare(
                "SELECT format, encryption_algorithm, created_at, expires_at,
                        burn_after_reading, not_before, not_after
                 FROM pastes",
            ) else {
                return StoreStats::default();
            };

            let mut total = 0usize;
            let mut active = 0usize;
            let mut expired = 0usize;
            let mut burn_count = 0usize;
            let mut time_locked = 0usize;
            let mut format_counts: HashMap<PasteFormat, usize> = HashMap::new();
            let mut encryption_counts: HashMap<EncryptionAlgorithm, usize> = HashMap::new();
            let mut daily_counts: BTreeMap<String, usize> = BTreeMap::new();

            let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, Option<i64>>(6)?,
                ))
            }) else {
                return StoreStats::default();
            };

            for row in rows.flatten() {
                let (
                    format_raw,
                    algo_raw,
                    created_at,
                    expires_at,
                    burn_flag,
                    not_before,
                    not_after,
                ) = row;
                total += 1;
                if expires_at.is_some_and(|exp| now >= exp) {
                    expired += 1;
                } else {
                    active += 1;
                }
                if burn_flag != 0 {
                    burn_count += 1;
                }
                if not_before.is_some() || not_after.is_some() {
                    time_locked += 1;
                }
                if let Some(format) = parse_paste_format(&format_raw) {
                    *format_counts.entry(format).or_default() += 1;
                }
                let algorithm = parse_encryption_algorithm(&algo_raw);
                *encryption_counts.entry(algorithm).or_default() += 1;

                if let Some(dt) = DateTime::<Utc>::from_timestamp(created_at, 0) {
                    let date = dt.date_naive().format("%Y-%m-%d").to_string();
                    *daily_counts.entry(date).or_default() += 1;
                }
            }

            StoreStats {
                total_pastes: total,
                active_pastes: active,
                expired_pastes: expired,
                burn_after_reading_count: burn_count,
                time_locked_count: time_locked,
                formats: format_counts
                    .into_iter()
                    .map(|(format, count)| FormatUsage { format, count })
                    .collect(),
                encryption_usage: encryption_counts
                    .into_iter()
                    .map(|(algorithm, count)| EncryptionUsage { algorithm, count })
                    .collect(),
                created_by_day: daily_counts
                    .into_iter()
                    .map(|(date, count)| DailyCount { date, count })
                    .collect(),
            }
        })
        .await
        .unwrap_or_default()
    }

    async fn update_paste(
        &self,
        id: &str,
        content: StoredContent,
    ) -> Result<(), PasteMutationError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();
        let now = current_epoch_secs();

        tokio::task::spawn_blocking(move || {
            let mut guard =
                lock_conn(&conn, &lookup_id).map_err(PasteMutationError::Persistence)?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| {
                    PasteMutationError::Persistence(PersistenceError::Save(
                        lookup_id.clone(),
                        e.to_string(),
                    ))
                })?;

            let canonical = resolve_canonical_id(&tx, &lookup_id).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Load(
                    lookup_id.clone(),
                    e.to_string(),
                ))
            })?;

            let row: Option<(String, Option<i64>, i64)> = tx
                .query_row(
                    "SELECT payload_json, expires_at, is_live FROM pastes WHERE id = ?1",
                    params![canonical],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(|e| {
                    PasteMutationError::Persistence(PersistenceError::Load(
                        canonical.clone(),
                        e.to_string(),
                    ))
                })?;

            let Some((payload_json, expires_at, is_live)) = row else {
                return Err(PasteMutationError::NotFound(canonical));
            };

            if expires_at.is_some_and(|exp| now >= exp) {
                let _ = tx.execute("DELETE FROM pastes WHERE id = ?1", params![canonical]);
                let _ = tx.commit();
                return Err(PasteMutationError::Expired(canonical));
            }
            if is_live == 0 {
                return Err(PasteMutationError::Finalized(canonical));
            }

            let mut paste: StoredPaste = serde_json::from_str(&payload_json).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Load(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;
            if !paste.is_live {
                return Err(PasteMutationError::Finalized(canonical));
            }
            paste.content = content;
            let algorithm_str = encryption_algorithm_label(&paste.content);
            let updated_json = serde_json::to_string(&paste).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;

            tx.execute(
                "UPDATE pastes SET payload_json = ?1, encryption_algorithm = ?2 WHERE id = ?3",
                params![updated_json, algorithm_str, canonical],
            )
            .map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;

            tx.commit().map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;
            Ok(())
        })
        .await
        .map_err(|e| {
            PasteMutationError::Persistence(PersistenceError::Save(id.to_string(), e.to_string()))
        })?
    }

    async fn finalize_paste(&self, id: &str) -> Result<(), PasteMutationError> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();
        let now = current_epoch_secs();

        tokio::task::spawn_blocking(move || {
            let mut guard =
                lock_conn(&conn, &lookup_id).map_err(PasteMutationError::Persistence)?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| {
                    PasteMutationError::Persistence(PersistenceError::Save(
                        lookup_id.clone(),
                        e.to_string(),
                    ))
                })?;

            let canonical = resolve_canonical_id(&tx, &lookup_id).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Load(
                    lookup_id.clone(),
                    e.to_string(),
                ))
            })?;

            let row: Option<(String, Option<i64>)> = tx
                .query_row(
                    "SELECT payload_json, expires_at FROM pastes WHERE id = ?1",
                    params![canonical],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| {
                    PasteMutationError::Persistence(PersistenceError::Load(
                        canonical.clone(),
                        e.to_string(),
                    ))
                })?;

            let Some((payload_json, expires_at)) = row else {
                return Err(PasteMutationError::NotFound(canonical));
            };

            if expires_at.is_some_and(|exp| now >= exp) {
                let _ = tx.execute("DELETE FROM pastes WHERE id = ?1", params![canonical]);
                let _ = tx.commit();
                return Err(PasteMutationError::Expired(canonical));
            }

            let mut paste: StoredPaste = serde_json::from_str(&payload_json).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Load(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;
            paste.is_live = false;
            let updated_json = serde_json::to_string(&paste).map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;

            tx.execute(
                "UPDATE pastes SET payload_json = ?1, is_live = 0 WHERE id = ?2",
                params![updated_json, canonical],
            )
            .map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;

            tx.commit().map_err(|e| {
                PasteMutationError::Persistence(PersistenceError::Save(
                    canonical.clone(),
                    e.to_string(),
                ))
            })?;
            Ok(())
        })
        .await
        .map_err(|e| {
            PasteMutationError::Persistence(PersistenceError::Save(id.to_string(), e.to_string()))
        })?
    }

    async fn add_alias(&self, canonical: &str) -> Result<String, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let target = canonical.to_string();
        let now = current_epoch_secs();

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, &target)?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Save(target.clone(), e.to_string()))?;

            let canonical_id = resolve_canonical_id(&tx, &target)
                .map_err(|e| PersistenceError::Save(target.clone(), e.to_string()))?;

            let exists: bool = tx
                .query_row(
                    "SELECT 1 FROM pastes WHERE id = ?1 AND (expires_at IS NULL OR expires_at > ?2)",
                    params![canonical_id, now],
                    |_| Ok(true),
                )
                .optional()
                .map_err(|e| PersistenceError::Save(canonical_id.clone(), e.to_string()))?
                .unwrap_or(false);
            if !exists {
                return Err(PersistenceError::Save(
                    canonical_id,
                    "paste not found".to_string(),
                ));
            }

            let existing_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM paste_aliases WHERE canonical_id = ?1",
                    params![canonical_id],
                    |row| row.get(0),
                )
                .map_err(|e| PersistenceError::Save(canonical_id.clone(), e.to_string()))?;
            if existing_count >= 3 {
                return Err(PersistenceError::Save(canonical_id, "alias cap".to_string()));
            }

            for _ in 0..16 {
                let alias = nanoid!(10, &SHORT_ID_ALPHABET);
                let collides_paste: bool = tx
                    .query_row("SELECT 1 FROM pastes WHERE id = ?1", params![alias], |_| {
                        Ok(true)
                    })
                    .optional()
                    .map_err(|e| PersistenceError::Save(canonical_id.clone(), e.to_string()))?
                    .unwrap_or(false);
                if collides_paste {
                    continue;
                }
                let inserted = tx
                    .execute(
                        "INSERT OR IGNORE INTO paste_aliases (alias, canonical_id, created_at)
                         VALUES (?1, ?2, ?3)",
                        params![alias, canonical_id, now],
                    )
                    .map_err(|e| PersistenceError::Save(canonical_id.clone(), e.to_string()))?;
                if inserted == 1 {
                    tx.commit().map_err(|e| {
                        PersistenceError::Save(canonical_id.clone(), e.to_string())
                    })?;
                    return Ok(alias);
                }
            }

            Err(PersistenceError::Save(
                canonical_id,
                "exhausted alias generation attempts".to_string(),
            ))
        })
        .await
        .map_err(|e| PersistenceError::Save(canonical.to_string(), e.to_string()))?
    }

    async fn resolve_related_ids(&self, id: &str) -> Vec<String> {
        let conn = Arc::clone(&self.conn);
        let lookup_id = id.to_string();

        tokio::task::spawn_blocking(move || {
            let Ok(guard) = conn.lock() else {
                return vec![lookup_id];
            };
            let canonical =
                resolve_canonical_id(&guard, &lookup_id).unwrap_or_else(|_| lookup_id.clone());
            let mut ids = Vec::with_capacity(4);
            ids.push(canonical.clone());
            if lookup_id != canonical {
                ids.push(lookup_id.clone());
            }
            if let Ok(mut stmt) =
                guard.prepare("SELECT alias FROM paste_aliases WHERE canonical_id = ?1")
            {
                if let Ok(rows) = stmt.query_map(params![canonical], |row| row.get::<_, String>(0))
                {
                    for alias in rows.flatten() {
                        if alias != lookup_id && !ids.contains(&alias) {
                            ids.push(alias);
                        }
                    }
                }
            }
            ids
        })
        .await
        .unwrap_or_else(|_| vec![id.to_string()])
    }

    async fn record_metric(&self, event: MetricEventKind, source: MetricSource) {
        if let Err(err) = self
            .record_metric_at(event, source, current_epoch_secs())
            .await
        {
            log::warn!("failed to record aggregate metric: {err}");
        }
    }

    async fn query_metrics(
        &self,
        window_seconds: i64,
    ) -> Result<AggregateMetricsSummary, PersistenceError> {
        self.query_metrics_at(window_seconds, current_epoch_secs())
            .await
    }

    fn backend_name(&self) -> &'static str {
        "sqlite"
    }

    async fn purge_expired(&self) -> Result<usize, PersistenceError> {
        let conn = Arc::clone(&self.conn);
        let now = current_epoch_secs();
        let metrics_cutoff = floor_to_minute(now.saturating_sub(METRICS_RETENTION_SECONDS));

        tokio::task::spawn_blocking(move || {
            let mut guard = lock_conn(&conn, "sweep")?;
            let tx = guard
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| PersistenceError::Delete("sweep".to_string(), e.to_string()))?;

            let removed = tx
                .execute(
                    "DELETE FROM pastes WHERE expires_at IS NOT NULL AND expires_at <= ?1",
                    params![now],
                )
                .map_err(|e| PersistenceError::Delete("sweep".to_string(), e.to_string()))?;

            let _ = tx.execute(
                "DELETE FROM aggregate_metrics WHERE bucket_minute < ?1",
                params![metrics_cutoff],
            );

            tx.commit()
                .map_err(|e| PersistenceError::Delete("sweep".to_string(), e.to_string()))?;
            Ok(removed)
        })
        .await
        .map_err(|e| PersistenceError::Delete("sweep".to_string(), e.to_string()))?
    }
}

fn lock_conn<'a>(
    conn: &'a Mutex<Connection>,
    key: &str,
) -> Result<std::sync::MutexGuard<'a, Connection>, PersistenceError> {
    conn.lock()
        .map_err(|_| PersistenceError::Load(key.to_string(), "SQLite lock poisoned".to_string()))
}

fn resolve_canonical_id(conn: &Connection, id: &str) -> Result<String, rusqlite::Error> {
    let resolved: Option<String> = conn
        .query_row(
            "SELECT canonical_id FROM paste_aliases WHERE alias = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(resolved.unwrap_or_else(|| id.to_string()))
}

fn configure_connection(
    conn: &Connection,
    busy_timeout: Duration,
    synchronous: SqliteSynchronous,
    file_backed: bool,
) -> Result<(), SqliteStoreError> {
    conn.busy_timeout(busy_timeout)?;
    if file_backed {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", synchronous.as_pragma())?;
        conn.pragma_update(None, "wal_autocheckpoint", 1000i64)?;
    }
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "temp_store", "MEMORY")?;
    Ok(())
}

fn run_migrations(conn: &Connection) -> Result<(), SqliteStoreError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS paste_schema_migrations (
            version INTEGER PRIMARY KEY NOT NULL,
            applied_at INTEGER NOT NULL
        );",
    )?;

    let current_version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM paste_schema_migrations",
        [],
        |row| row.get(0),
    )?;

    if current_version < SCHEMA_VERSION_V1 {
        let now = current_epoch_secs();
        conn.execute_batch(
            "BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS pastes (
                 id TEXT PRIMARY KEY NOT NULL,
                 payload_json TEXT NOT NULL,
                 format TEXT NOT NULL,
                 encryption_algorithm TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 expires_at INTEGER,
                 burn_after_reading INTEGER NOT NULL DEFAULT 0,
                 not_before INTEGER,
                 not_after INTEGER,
                 is_live INTEGER NOT NULL DEFAULT 0,
                 owner_token_hash TEXT,
                 revoke_token_hash TEXT,
                 is_zero_knowledge INTEGER NOT NULL DEFAULT 0,
                 content_type TEXT,
                 client_kind TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_pastes_expires_at
                 ON pastes(expires_at)
                 WHERE expires_at IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_pastes_created_at
                 ON pastes(created_at);
             CREATE TABLE IF NOT EXISTS paste_aliases (
                 alias TEXT PRIMARY KEY NOT NULL,
                 canonical_id TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 FOREIGN KEY(canonical_id) REFERENCES pastes(id) ON DELETE CASCADE
             );
             CREATE INDEX IF NOT EXISTS idx_paste_aliases_canonical_id
                 ON paste_aliases(canonical_id);
             CREATE TABLE IF NOT EXISTS aggregate_metrics (
                 bucket_minute INTEGER NOT NULL,
                 source TEXT NOT NULL CHECK(source IN ('web', 'mcp', 'cli', 'api', 'other')),
                 creates INTEGER NOT NULL DEFAULT 0,
                 reads INTEGER NOT NULL DEFAULT 0,
                 burn_reads INTEGER NOT NULL DEFAULT 0,
                 denied_requests INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (bucket_minute, source)
             );
             CREATE INDEX IF NOT EXISTS idx_aggregate_metrics_bucket
                 ON aggregate_metrics(bucket_minute);
             COMMIT;",
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO paste_schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![SCHEMA_VERSION_V1, now],
        )?;
    }

    if current_version < SCHEMA_VERSION_V2 {
        ensure_forward_compatible_columns(conn)?;
        conn.execute(
            "INSERT OR IGNORE INTO paste_schema_migrations (version, applied_at) VALUES (?1, ?2)",
            params![SCHEMA_VERSION_V2, current_epoch_secs()],
        )?;
    }

    Ok(())
}

/// Safely add forward-compatible metadata columns if an earlier `pastes` table
/// existed without them.
fn ensure_forward_compatible_columns(conn: &Connection) -> Result<(), SqliteStoreError> {
    let mut existing_cols = Vec::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(pastes)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for col in rows {
            existing_cols.push(col?);
        }
    }

    let additions = [
        (
            "revoke_token_hash",
            "ALTER TABLE pastes ADD COLUMN revoke_token_hash TEXT",
        ),
        (
            "is_zero_knowledge",
            "ALTER TABLE pastes ADD COLUMN is_zero_knowledge INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "content_type",
            "ALTER TABLE pastes ADD COLUMN content_type TEXT",
        ),
        (
            "client_kind",
            "ALTER TABLE pastes ADD COLUMN client_kind TEXT",
        ),
    ];

    for (name, ddl) in additions {
        if !existing_cols.iter().any(|col| col == name) {
            conn.execute_batch(ddl)?;
        }
    }
    Ok(())
}

fn validate_sqlite_path(path: &Path) -> Result<(), SqliteStoreError> {
    let raw = path.to_str().ok_or(SqliteStoreError::InvalidPath)?;
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == ":memory:"
        || trimmed.starts_with("file:")
        || trimmed.contains('\0')
    {
        return Err(SqliteStoreError::InvalidPath);
    }
    Ok(())
}

fn prepare_database_path(path: &Path) -> Result<(), SqliteStoreError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    if !parent.exists() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(parent)?;
            // Enforce 0700 regardless of process umask.
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(parent)?;
        }
    }

    let parent_metadata = fs::symlink_metadata(parent)?;
    if !parent_metadata.is_dir() {
        return Err(SqliteStoreError::InvalidParent(parent.to_path_buf()));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

        let euid = unsafe { libc::geteuid() };
        if parent_metadata.uid() != euid || parent_metadata.permissions().mode() & 0o077 != 0 {
            return Err(SqliteStoreError::InsecureParent(parent.to_path_buf()));
        }

        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
            .open(path)?;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.uid() != euid {
            return Err(SqliteStoreError::InsecureFile(path.to_path_buf()));
        }
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }

    #[cfg(not(unix))]
    {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(path)?;
        if !file.metadata()?.is_file() {
            return Err(SqliteStoreError::InsecureFile(path.to_path_buf()));
        }
    }

    Ok(())
}

#[cfg(unix)]
fn tighten_sidecar_permissions(path: &Path) -> Result<(), SqliteStoreError> {
    use std::os::unix::fs::PermissionsExt;

    for suffix in ["-wal", "-shm"] {
        let mut os = path.as_os_str().to_os_string();
        os.push(suffix);
        let sidecar = PathBuf::from(os);
        if sidecar.exists() {
            let meta = fs::symlink_metadata(&sidecar)?;
            if meta.is_file() {
                fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o600))?;
            }
        }
    }
    Ok(())
}

#[cfg(not(unix))]
fn tighten_sidecar_permissions(_path: &Path) -> Result<(), SqliteStoreError> {
    Ok(())
}

pub(crate) fn resolve_sqlite_path_from_env() -> Result<PathBuf, SqliteStoreError> {
    for var in [
        "COPYPASTE_PASTE_SQLITE_PATH",
        "SQLITE_PATH",
        "COPYPASTE_STORAGE_PATH",
        "COPYPASTE_SQLITE_PATH",
    ] {
        match env::var(var) {
            Ok(value) if !value.trim().is_empty() => return Ok(PathBuf::from(value.trim())),
            Ok(_) | Err(env::VarError::NotPresent) => continue,
            Err(env::VarError::NotUnicode(_)) => {
                return Err(SqliteStoreError::InvalidConfig(format!(
                    "{var} must contain valid Unicode"
                )));
            }
        }
    }
    Ok(PathBuf::from(DEFAULT_SQLITE_PASTE_PATH))
}

pub(crate) fn resolve_sweep_interval_from_env() -> Result<Duration, SqliteStoreError> {
    match env::var("COPYPASTE_SWEEP_INTERVAL_SECS") {
        Ok(raw) if !raw.trim().is_empty() => {
            let secs: u64 = raw.trim().parse().map_err(|_| {
                SqliteStoreError::InvalidConfig(
                    "COPYPASTE_SWEEP_INTERVAL_SECS must be a positive integer".to_string(),
                )
            })?;
            if secs == 0 || secs > 86_400 {
                return Err(SqliteStoreError::InvalidConfig(
                    "COPYPASTE_SWEEP_INTERVAL_SECS must be between 1 and 86400".to_string(),
                ));
            }
            Ok(Duration::from_secs(secs))
        }
        Ok(_) | Err(env::VarError::NotPresent) => Ok(DEFAULT_SWEEP_INTERVAL),
        Err(env::VarError::NotUnicode(_)) => Err(SqliteStoreError::InvalidConfig(
            "COPYPASTE_SWEEP_INTERVAL_SECS must contain valid Unicode".to_string(),
        )),
    }
}

fn current_epoch_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

fn encryption_algorithm_label(content: &StoredContent) -> &'static str {
    match content {
        StoredContent::Plain { .. } => "none",
        StoredContent::Encrypted { algorithm, .. } | StoredContent::Stego { algorithm, .. } => {
            match algorithm {
                EncryptionAlgorithm::None => "none",
                EncryptionAlgorithm::Aes256Gcm => "aes256_gcm",
                EncryptionAlgorithm::ChaCha20Poly1305 => "chacha20_poly1305",
                EncryptionAlgorithm::XChaCha20Poly1305 => "xchacha20_poly1305",
                EncryptionAlgorithm::KyberHybridAes256Gcm => "kyber_hybrid_aes256_gcm",
            }
        }
    }
}

fn parse_encryption_algorithm(label: &str) -> EncryptionAlgorithm {
    match label {
        "aes256_gcm" => EncryptionAlgorithm::Aes256Gcm,
        "chacha20_poly1305" => EncryptionAlgorithm::ChaCha20Poly1305,
        "xchacha20_poly1305" => EncryptionAlgorithm::XChaCha20Poly1305,
        "kyber_hybrid_aes256_gcm" => EncryptionAlgorithm::KyberHybridAes256Gcm,
        _ => EncryptionAlgorithm::None,
    }
}

fn parse_paste_format(label: &str) -> Option<PasteFormat> {
    match label {
        "plain_text" => Some(PasteFormat::PlainText),
        "markdown" => Some(PasteFormat::Markdown),
        "code" => Some(PasteFormat::Code),
        "json" => Some(PasteFormat::Json),
        "javascript" => Some(PasteFormat::Javascript),
        "typescript" => Some(PasteFormat::Typescript),
        "python" => Some(PasteFormat::Python),
        "rust" => Some(PasteFormat::Rust),
        "go" => Some(PasteFormat::Go),
        "cpp" => Some(PasteFormat::Cpp),
        "kotlin" => Some(PasteFormat::Kotlin),
        "java" => Some(PasteFormat::Java),
        "csharp" => Some(PasteFormat::Csharp),
        "php" => Some(PasteFormat::Php),
        "ruby" => Some(PasteFormat::Ruby),
        "bash" => Some(PasteFormat::Bash),
        "yaml" => Some(PasteFormat::Yaml),
        "sql" => Some(PasteFormat::Sql),
        "swift" => Some(PasteFormat::Swift),
        "html" => Some(PasteFormat::Html),
        "css" => Some(PasteFormat::Css),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::hash_revoke_token;
    use crate::PasteMetadata;

    fn sample_paste(text: &str) -> StoredPaste {
        StoredPaste {
            content: StoredContent::Plain {
                text: text.to_string(),
            },
            format: PasteFormat::PlainText,
            created_at: current_epoch_secs(),
            expires_at: None,
            burn_after_reading: false,
            metadata: PasteMetadata::default(),
            bundle: None,
            bundle_parent: None,
            bundle_label: None,
            not_before: None,
            not_after: None,
            persistence: None,
            webhook: None,
            is_live: false,
            owner_token_hash: None,
        }
    }

    #[cfg(unix)]
    #[test]
    fn open_enforces_0700_dir_and_0600_file_and_wal_mode() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!(
            "copypaste_sqlite_perm_{}_{}",
            std::process::id(),
            nanoid!(8)
        ));
        let db_path = base.join("nested").join("pastes.db");
        let store =
            SqlitePasteStore::open(&db_path).expect("open should create 0700 dir & 0600 db");

        let parent_mode = fs::metadata(db_path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(&db_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(parent_mode, 0o700);
        assert_eq!(file_mode, 0o600);

        let journal_mode: String = store
            .conn
            .lock()
            .unwrap()
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");

        drop(store);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn open_rejects_world_readable_parent_directory() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "copypaste_sqlite_insecure_{}_{}",
            std::process::id(),
            nanoid!(8)
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();

        let err = SqlitePasteStore::open(dir.join("pastes.db"))
            .err()
            .expect("0755 parent must fail closed");
        assert!(matches!(err, SqliteStoreError::InsecureParent(_)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn migrates_legacy_pastes_table_without_pillar_columns() {
        let dir = std::env::temp_dir().join(format!(
            "copypaste_sqlite_migrate_{}_{}",
            std::process::id(),
            nanoid!(8)
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut b = fs::DirBuilder::new();
            b.recursive(true).mode(0o700);
            b.create(&dir).unwrap();
        }
        #[cfg(not(unix))]
        fs::create_dir_all(&dir).unwrap();

        let db_path = dir.join("legacy.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE paste_schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
                 INSERT INTO paste_schema_migrations VALUES (1, 1700000000);
                 CREATE TABLE pastes (
                     id TEXT PRIMARY KEY NOT NULL,
                     payload_json TEXT NOT NULL,
                     format TEXT NOT NULL,
                     encryption_algorithm TEXT NOT NULL,
                     created_at INTEGER NOT NULL,
                     expires_at INTEGER,
                     burn_after_reading INTEGER NOT NULL DEFAULT 0,
                     not_before INTEGER,
                     not_after INTEGER,
                     is_live INTEGER NOT NULL DEFAULT 0,
                     owner_token_hash TEXT
                 );
                 CREATE TABLE paste_aliases (
                     alias TEXT PRIMARY KEY NOT NULL,
                     canonical_id TEXT NOT NULL,
                     created_at INTEGER NOT NULL
                 );
                 CREATE TABLE aggregate_metrics (
                     bucket_minute INTEGER NOT NULL,
                     source TEXT NOT NULL,
                     creates INTEGER NOT NULL DEFAULT 0,
                     reads INTEGER NOT NULL DEFAULT 0,
                     burn_reads INTEGER NOT NULL DEFAULT 0,
                     denied_requests INTEGER NOT NULL DEFAULT 0,
                     PRIMARY KEY (bucket_minute, source)
                 );",
            )
            .unwrap();
            let legacy_paste = sample_paste("survived migration");
            conn.execute(
                "INSERT INTO pastes (id, payload_json, format, encryption_algorithm, created_at)
                 VALUES ('legacy-id-1', ?1, 'plain_text', 'none', 1700000000)",
                params![serde_json::to_string(&legacy_paste).unwrap()],
            )
            .unwrap();
        }

        let store = SqlitePasteStore::open(&db_path).expect("migration should succeed");
        let loaded = store
            .get_paste("legacy-id-1")
            .await
            .expect("legacy paste readable");
        assert!(matches!(
            loaded.content,
            StoredContent::Plain { ref text } if text == "survived migration"
        ));

        let mut modern = sample_paste("modern pillar paste");
        modern.metadata.revoke_token_hash = Some(hash_revoke_token("secret-revoke-receipt"));
        modern.metadata.is_zero_knowledge = true;
        modern.metadata.content_type = Some("text/plain".to_string());
        modern.metadata.client_kind = Some("cli".to_string());
        let id = store
            .create_paste(modern)
            .await
            .expect("create modern paste");
        assert!(store
            .revoke_paste(&id, "secret-revoke-receipt")
            .await
            .unwrap());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }
}
