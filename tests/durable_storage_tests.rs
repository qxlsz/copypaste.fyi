use std::ffi::OsString;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use copypaste::server::handlers::build_rocket;
use copypaste::server::models::CreatePasteResponse;
use copypaste::storage::SqliteStoreConfig;
use copypaste::{
    create_paste_store, hash_revoke_token, verify_revoke_token_hash, AggregateMetricsSummary,
    EncryptionAlgorithm, MemoryPasteStore, MetricEventKind, MetricSource, PasteError, PasteFormat,
    PasteMetadata, PasteStore, PasteStoreInitError, PersistenceAdapter, PersistenceError,
    SharedPasteStore, SqlitePasteStore, StoredContent, StoredPaste,
};
use rocket::http::{ContentType, Header, Status};
use rocket::local::asynchronous::Client;
use rusqlite::Connection;
use serde_json::json;
use tokio::sync::{Barrier, Mutex as AsyncMutex};

static ENV_LOCK: AsyncMutex<()> = AsyncMutex::const_new(());

struct EnvGuard(Vec<(&'static str, Option<OsString>)>);

impl EnvGuard {
    fn capture(vars: &[&'static str]) -> Self {
        Self(vars.iter().map(|k| (*k, std::env::var_os(k))).collect())
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (k, v) in self.0.drain(..) {
            if let Some(val) = v {
                std::env::set_var(k, val);
            } else {
                std::env::remove_var(k);
            }
        }
    }
}

struct TempDbDir {
    dir: PathBuf,
}

impl TempDbDir {
    fn new(label: &str) -> Self {
        let unique = format!(
            "copypaste_durable_{}_{}_{}",
            label,
            std::process::id(),
            nanoid::nanoid!(10)
        );
        let dir = std::env::temp_dir().join(unique);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(&dir).expect("create 0700 temp dir");
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                .expect("set 0700 temp dir");
        }
        #[cfg(not(unix))]
        fs::create_dir_all(&dir).expect("create temp dir");
        Self { dir }
    }

    fn db_path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
}

impl Drop for TempDbDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn make_paste(text: &str, expires_at: Option<i64>, burn: bool) -> StoredPaste {
    StoredPaste {
        content: StoredContent::Plain {
            text: text.to_string(),
        },
        format: PasteFormat::PlainText,
        created_at: now_secs(),
        expires_at,
        burn_after_reading: burn,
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

// 1. Restart persistence: normal, encrypted, preview-safe one-time, and short alias survive drop + reopen.
#[rocket::async_test]
async fn sqlite_restart_persists_normal_encrypted_and_preview_safe_burn_pastes() {
    let tmp = TempDbDir::new("restart");
    let db_path = tmp.db_path("pastes.db");

    let (plain_id, plain_alias, enc_id, burn_id) = {
        let store: SharedPasteStore =
            Arc::new(SqlitePasteStore::open(&db_path).expect("open sqlite store"));
        let client = Client::tracked(build_rocket(store))
            .await
            .expect("rocket client");

        // Normal plain paste with short alias.
        let plain_res = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "content": "durable normal paste across restart",
                    "format": "markdown",
                    "short_link": true
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(plain_res.status(), Status::Ok);
        let plain_created: CreatePasteResponse =
            serde_json::from_str(&plain_res.into_string().await.unwrap()).unwrap();
        let alias = plain_created
            .short_url
            .expect("short alias")
            .trim_start_matches("/p/")
            .to_string();

        // Server-side encrypted paste (AES-256-GCM).
        let enc_res = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "content": "durable encrypted secret",
                    "format": "plain_text",
                    "encryption": { "algorithm": "aes256_gcm", "key": "restart-secret-key" }
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(enc_res.status(), Status::Ok);
        let enc_created: CreatePasteResponse =
            serde_json::from_str(&enc_res.into_string().await.unwrap()).unwrap();

        // Preview-safe burn-after-reading paste.
        let burn_res = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "content": "durable one-time secret",
                    "format": "plain_text",
                    "burn_after_reading": true
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(burn_res.status(), Status::Ok);
        let burn_created: CreatePasteResponse =
            serde_json::from_str(&burn_res.into_string().await.unwrap()).unwrap();

        // Preview BEFORE restart must NOT consume the one-time paste.
        let preview_before = client
            .get(format!("/api/pastes/{}/preview", burn_created.id))
            .dispatch()
            .await;
        assert_eq!(preview_before.status(), Status::Conflict);

        (plain_created.id, alias, enc_created.id, burn_created.id)
        // Store and Rocket client are completely dropped here.
    };

    // Reopen a brand new SqlitePasteStore and Rocket instance against the same DB path.
    let reopened: SharedPasteStore =
        Arc::new(SqlitePasteStore::open(&db_path).expect("reopen sqlite store"));
    let client = Client::tracked(build_rocket(reopened))
        .await
        .expect("reopened rocket client");

    // Normal paste readable by canonical ID and by short alias.
    for id in [&plain_id, &plain_alias] {
        let res = client.get(format!("/api/pastes/{id}")).dispatch().await;
        assert_eq!(res.status(), Status::Ok, "id={id}");
        let body: serde_json::Value =
            serde_json::from_str(&res.into_string().await.unwrap()).unwrap();
        assert_eq!(body["content"], "durable normal paste across restart");
    }

    // Encrypted paste rejects missing key (401) and decrypts with header key (200).
    let missing_key = client.get(format!("/api/pastes/{enc_id}")).dispatch().await;
    assert_eq!(missing_key.status(), Status::Unauthorized);
    let decrypted = client
        .get(format!("/api/pastes/{enc_id}"))
        .header(Header::new("X-Paste-Key", "restart-secret-key"))
        .dispatch()
        .await;
    assert_eq!(decrypted.status(), Status::Ok);
    let enc_body: serde_json::Value =
        serde_json::from_str(&decrypted.into_string().await.unwrap()).unwrap();
    assert_eq!(enc_body["content"], "durable encrypted secret");

    // Preview-safe one-time paste still prompts on preview after restart, then burns on confirmed POST read.
    let preview_after = client
        .get(format!("/api/pastes/{burn_id}/preview"))
        .dispatch()
        .await;
    assert_eq!(preview_after.status(), Status::Conflict);

    let confirmed = client
        .post(format!("/api/pastes/{burn_id}/read"))
        .header(ContentType::JSON)
        .dispatch()
        .await;
    assert_eq!(confirmed.status(), Status::Ok);
    let burn_body: serde_json::Value =
        serde_json::from_str(&confirmed.into_string().await.unwrap()).unwrap();
    assert_eq!(burn_body["content"], "durable one-time secret");

    // Second read after burn must be 404.
    let second = client
        .post(format!("/api/pastes/{burn_id}/read"))
        .header(ContentType::JSON)
        .dispatch()
        .await;
    assert_eq!(second.status(), Status::NotFound);
}

// 2a. Atomic burn concurrency: 32 concurrent tasks racing directly on SqlitePasteStore::consume_paste
// across multiple independent SQLite handles (simulating concurrent threads/connections).
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn sqlite_atomic_burn_concurrency_exactly_one_winner() {
    let tmp = TempDbDir::new("burn_race_direct");
    let db_path = tmp.db_path("burn.db");

    let primary = Arc::new(SqlitePasteStore::open(&db_path).expect("open sqlite"));
    let id = primary
        .create_paste(make_paste("strictly-once-payload", None, true))
        .await
        .expect("create burn paste");

    const READERS: usize = 32;
    let barrier = Arc::new(Barrier::new(READERS));
    let mut handles = Vec::with_capacity(READERS);

    for i in 0..READERS {
        let store = if i % 4 == 0 {
            // Also open separate SQLite connections against the same WAL DB to prove
            // SQLite BEGIN IMMEDIATE serializes across connections, not just one Mutex.
            Arc::new(SqlitePasteStore::open(&db_path).expect("secondary sqlite handle"))
        } else {
            Arc::clone(&primary)
        };
        let paste_id = id.clone();
        let b = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            b.wait().await;
            store.consume_paste(&paste_id).await
        }));
    }

    let mut successes = 0usize;
    let mut misses = 0usize;
    for handle in handles {
        match handle.await.expect("task join").expect("no sqlite error") {
            Some(paste) => {
                assert!(matches!(
                    paste.content,
                    StoredContent::Plain { ref text } if text == "strictly-once-payload"
                ));
                successes += 1;
            }
            None => misses += 1,
        }
    }

    assert_eq!(successes, 1, "exactly one concurrent reader may succeed");
    assert_eq!(
        misses,
        READERS - 1,
        "all N-1 losing readers must receive None"
    );
    assert!(matches!(
        primary.get_paste(&id).await,
        Err(PasteError::NotFound(_))
    ));
}

// 2b. Atomic burn concurrency over HTTP Rocket routes: 24 concurrent POST /api/pastes/{id}/read
// requests on an encrypted burn-after-read paste.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn http_atomic_burn_concurrency_on_sqlite_exactly_one_200() {
    let tmp = TempDbDir::new("burn_race_http");
    let db_path = tmp.db_path("http_burn.db");

    let store: SharedPasteStore = Arc::new(SqlitePasteStore::open(&db_path).expect("open sqlite"));
    let client = Arc::new(
        Client::tracked(build_rocket(store))
            .await
            .expect("rocket client"),
    );

    let created_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": "one-shot encrypted http payload",
                "format": "plain_text",
                "burn_after_reading": true,
                "encryption": { "algorithm": "aes256_gcm", "key": "race-key-123" }
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(created_res.status(), Status::Ok);
    let created: CreatePasteResponse =
        serde_json::from_str(&created_res.into_string().await.unwrap()).unwrap();

    // Wrong key must NOT burn the paste before the race begins.
    let bad_key = client
        .post(format!("/api/pastes/{}/read", created.id))
        .header(ContentType::JSON)
        .header(Header::new("X-Paste-Key", "wrong-key"))
        .dispatch()
        .await;
    assert_eq!(bad_key.status(), Status::Forbidden);

    const READERS: usize = 24;
    let barrier = Arc::new(Barrier::new(READERS));
    let mut handles = Vec::with_capacity(READERS);

    for _ in 0..READERS {
        let c = Arc::clone(&client);
        let id = created.id.clone();
        let b = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            b.wait().await;
            let res = c
                .post(format!("/api/pastes/{id}/read"))
                .header(ContentType::JSON)
                .header(Header::new("X-Paste-Key", "race-key-123"))
                .dispatch()
                .await;
            let status = res.status();
            let body = res.into_string().await.unwrap_or_default();
            (status, body)
        }));
    }

    let mut ok_count = 0usize;
    let mut not_found_count = 0usize;
    for handle in handles {
        let (status, body) = handle.await.expect("join");
        match status {
            Status::Ok => {
                assert!(body.contains("one-shot encrypted http payload"));
                ok_count += 1;
            }
            Status::NotFound => {
                assert!(!body.contains("one-shot encrypted http payload"));
                not_found_count += 1;
            }
            other => panic!("unexpected HTTP status in burn race: {other} ({body})"),
        }
    }

    assert_eq!(ok_count, 1, "exactly one HTTP reader must get 200 OK");
    assert_eq!(
        not_found_count,
        READERS - 1,
        "all other HTTP readers must get 404 NotFound"
    );
}

// 2c. Atomic burn concurrency through PersistenceAdapter::consume (simulating Redis GETDEL across
// multiple processes sharing the same atomic backend).
struct AtomicMapAdapter {
    records: Mutex<std::collections::HashMap<String, StoredPaste>>,
    consume_calls: AtomicUsize,
}

impl AtomicMapAdapter {
    fn new() -> Self {
        Self {
            records: Mutex::new(std::collections::HashMap::new()),
            consume_calls: AtomicUsize::new(0),
        }
    }
}

#[async_trait::async_trait]
impl PersistenceAdapter for AtomicMapAdapter {
    async fn save(&self, id: &str, paste: &StoredPaste) -> Result<(), PersistenceError> {
        self.records
            .lock()
            .unwrap()
            .insert(id.to_string(), paste.clone());
        Ok(())
    }

    async fn load(&self, id: &str) -> Result<Option<StoredPaste>, PersistenceError> {
        Ok(self.records.lock().unwrap().get(id).cloned())
    }

    async fn delete(&self, id: &str) -> Result<(), PersistenceError> {
        self.records.lock().unwrap().remove(id);
        Ok(())
    }

    async fn consume(&self, id: &str) -> Result<Option<StoredPaste>, PersistenceError> {
        self.consume_calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.records.lock().unwrap().remove(id))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_store_with_atomic_adapter_serializes_burn_across_instances() {
    let adapter = Arc::new(AtomicMapAdapter::new());
    let writer = MemoryPasteStore::with_persistence(adapter.clone());
    let id = writer
        .create_paste(make_paste("cross-machine-once", None, true))
        .await
        .expect("create paste");

    const INSTANCES: usize = 16;
    let barrier = Arc::new(Barrier::new(INSTANCES));
    let mut handles = Vec::with_capacity(INSTANCES);
    for _ in 0..INSTANCES {
        let store = MemoryPasteStore::with_persistence(adapter.clone());
        let paste_id = id.clone();
        let b = Arc::clone(&barrier);
        handles.push(tokio::spawn(async move {
            // Prime local cache on each independent instance to simulate split caches.
            let _ = store.get_paste(&paste_id).await;
            b.wait().await;
            store.consume_paste(&paste_id).await
        }));
    }

    let mut wins = 0usize;
    for handle in handles {
        if handle.await.unwrap().unwrap().is_some() {
            wins += 1;
        }
    }
    assert_eq!(wins, 1, "atomic GETDEL consume must yield exactly 1 winner");
    assert_eq!(adapter.consume_calls.load(Ordering::SeqCst), INSTANCES);
}

// 3. TTL expiration: expired pastes never returned on preview/read and are cleaned on sweep.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sqlite_ttl_expiration_blocks_preview_and_read_and_sweeps_rows() {
    let tmp = TempDbDir::new("ttl_expiry");
    let db_path = tmp.db_path("ttl.db");

    let store = Arc::new(SqlitePasteStore::open(&db_path).expect("open sqlite"));
    let now = now_secs();

    let expired_id = store
        .create_paste(make_paste("already expired", Some(now - 5), false))
        .await
        .expect("insert expired");
    let expired_burn_id = store
        .create_paste(make_paste("expired burn", Some(now - 5), true))
        .await
        .expect("insert expired burn");
    let live_id = store
        .create_paste(make_paste("still live", Some(now + 3600), false))
        .await
        .expect("insert live");

    let client = Client::tracked(build_rocket(store.clone() as SharedPasteStore))
        .await
        .expect("rocket client");

    // Expired pastes must return 404 on both preview and read (never leaking content).
    for path in [
        format!("/api/pastes/{expired_id}/preview"),
        format!("/api/pastes/{expired_id}"),
        format!("/api/pastes/{expired_burn_id}/preview"),
        format!("/api/pastes/{expired_burn_id}/read"),
    ] {
        let res = if path.ends_with("/read") {
            client
                .post(&path)
                .header(ContentType::JSON)
                .dispatch()
                .await
        } else {
            client.get(&path).dispatch().await
        };
        assert_eq!(res.status(), Status::NotFound, "path={path}");
        let body = res.into_string().await.unwrap_or_default();
        assert!(!body.contains("already expired"));
        assert!(!body.contains("expired burn"));
    }

    // Insert additional expired rows and verify both explicit purge_expired() and background sweeper.
    let sweep_target = store
        .create_paste(make_paste("for manual sweep", Some(now - 10), false))
        .await
        .expect("insert sweep target");
    let removed = store.purge_expired().await.expect("purge expired");
    assert!(removed >= 1);
    assert!(matches!(
        store.get_paste(&sweep_target).await,
        Err(PasteError::NotFound(_))
    ));

    // Verify background periodic sweeper cleans up expired rows automatically.
    let bg_target = store
        .create_paste(make_paste("for background sweep", Some(now - 10), false))
        .await
        .expect("insert bg target");
    SqlitePasteStore::spawn_expiry_sweeper(&store, Duration::from_millis(25));

    let mut swept = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let conn = Connection::open(&db_path).expect("raw sqlite inspect");
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pastes WHERE id = ?1",
                rusqlite::params![bg_target],
                |row| row.get(0),
            )
            .unwrap();
        if count == 0 {
            swept = true;
            break;
        }
    }
    assert!(swept, "periodic background sweeper must purge expired rows");

    // Live paste remains intact.
    assert!(store.get_paste(&live_id).await.is_ok());
}

// 4. Revocation hash & persistent aggregate metrics: zero PII/IPs/content stored, survives reopen.
#[rocket::async_test]
async fn sqlite_revoke_hash_and_aggregate_metrics_survive_reopen_with_zero_pii() {
    let tmp = TempDbDir::new("revoke_metrics");
    let db_path = tmp.db_path("pillar.db");
    let raw_revoke_token = "cp_revoke_super_secret_token_never_store_plaintext";
    let expected_hash = hash_revoke_token(raw_revoke_token);
    assert!(verify_revoke_token_hash(&expected_hash, raw_revoke_token));
    assert!(!verify_revoke_token_hash(&expected_hash, "wrong-token"));

    let base_ts = now_secs();
    let paste_id = {
        let store = SqlitePasteStore::open(&db_path).expect("open sqlite");

        let mut paste = make_paste("revocable secret content", None, false);
        paste.metadata.revoke_token_hash = Some(expected_hash.clone());
        paste.metadata.is_zero_knowledge = true;
        paste.metadata.content_type = Some("application/json".to_string());
        paste.metadata.client_kind = Some("mcp".to_string());
        let id = store.create_paste(paste).await.expect("create paste");

        // Record aggregate metrics across 1h, 24h, and 7d buckets (plus one >7d bucket).
        store
            .record_metric_at(MetricEventKind::Create, MetricSource::Web, base_ts - 120)
            .await
            .unwrap();
        store
            .record_metric_at(MetricEventKind::Read, MetricSource::Web, base_ts - 120)
            .await
            .unwrap();
        store
            .record_metric_at(MetricEventKind::BurnRead, MetricSource::Mcp, base_ts - 60)
            .await
            .unwrap();
        store
            .record_metric_at(
                MetricEventKind::DeniedRequest,
                MetricSource::Cli,
                base_ts - 6 * 3600,
            )
            .await
            .unwrap();
        store
            .record_metric_at(
                MetricEventKind::Create,
                MetricSource::Cli,
                base_ts - 3 * 86_400,
            )
            .await
            .unwrap();
        store
            .record_metric_at(
                MetricEventKind::Create,
                MetricSource::Api,
                base_ts - 10 * 86_400,
            )
            .await
            .unwrap();
        id
    };

    // Inspect raw SQLite rows directly to prove zero PII, zero IPs, zero plaintext revoke tokens.
    {
        let conn = Connection::open(&db_path).expect("raw inspect");
        let (stored_hash, is_zk, content_type, client_kind): (
            Option<String>,
            i64,
            Option<String>,
            Option<String>,
        ) = conn
            .query_row(
                "SELECT revoke_token_hash, is_zero_knowledge, content_type, client_kind
                 FROM pastes WHERE id = ?1",
                rusqlite::params![paste_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("pillar columns populated");
        assert_eq!(stored_hash.as_deref(), Some(expected_hash.as_str()));
        assert_ne!(stored_hash.as_deref(), Some(raw_revoke_token));
        assert_eq!(is_zk, 1);
        assert_eq!(content_type.as_deref(), Some("application/json"));
        assert_eq!(client_kind.as_deref(), Some("mcp"));

        // Verify aggregate_metrics columns contain ONLY bucket_minute, source, and numeric counters.
        let mut stmt = conn
            .prepare("PRAGMA table_info(aggregate_metrics)")
            .unwrap();
        let cols: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            cols,
            vec![
                "bucket_minute",
                "source",
                "creates",
                "reads",
                "burn_reads",
                "denied_requests"
            ]
        );
    }

    // Reopen store and verify metrics windows (1h, 24h, 7d), API route, and revocation round-trip.
    let reopened = Arc::new(SqlitePasteStore::open(&db_path).expect("reopen sqlite"));

    let m_1h = reopened.query_metrics_at(3600, base_ts).await.unwrap();
    assert_eq!(m_1h.totals.creates, 1);
    assert_eq!(m_1h.totals.reads, 1);
    assert_eq!(m_1h.totals.burn_reads, 1);
    assert_eq!(m_1h.totals.denied_requests, 0);

    let m_24h = reopened.query_metrics_at(86_400, base_ts).await.unwrap();
    assert_eq!(m_24h.totals.creates, 1);
    assert_eq!(m_24h.totals.denied_requests, 1);
    assert_eq!(m_24h.by_source["mcp"].burn_reads, 1);

    let m_7d = reopened
        .query_metrics_at(7 * 86_400, base_ts)
        .await
        .unwrap();
    assert_eq!(m_7d.totals.creates, 2); // 1h + 3d (excludes 10d)
    assert_eq!(m_7d.by_source["cli"].creates, 1);
    assert_eq!(m_7d.by_source["cli"].denied_requests, 1);

    // Check /api/stats/metrics endpoint through Rocket (public stats enabled for test).
    let client = Client::tracked(build_rocket(reopened.clone() as SharedPasteStore))
        .await
        .expect("rocket client");
    {
        let _lock = ENV_LOCK.lock().await;
        let _env = EnvGuard::capture(&["COPYPASTE_PUBLIC_STATS"]);
        std::env::set_var("COPYPASTE_PUBLIC_STATS", "true");
        let res = client.get("/api/stats/metrics?window=7d").dispatch().await;
        assert_eq!(res.status(), Status::Ok);
        let summary: AggregateMetricsSummary =
            serde_json::from_str(&res.into_string().await.unwrap()).unwrap();
        assert_eq!(summary.window_seconds, 7 * 86_400);
        assert!(summary.totals.creates >= 2);
        let bad_window = client
            .get("/api/stats/metrics?window=999y")
            .dispatch()
            .await;
        assert_eq!(bad_window.status(), Status::BadRequest);
    }

    // Wrong revoke token does not delete the paste.
    assert!(!reopened
        .revoke_paste(&paste_id, "wrong-token")
        .await
        .unwrap());
    assert!(reopened.get_paste(&paste_id).await.is_ok());

    // Correct revoke token atomically revokes the paste.
    assert!(reopened
        .revoke_paste(&paste_id, raw_revoke_token)
        .await
        .unwrap());
    assert!(matches!(
        reopened.get_paste(&paste_id).await,
        Err(PasteError::NotFound(_))
    ));
    // Re-revoking returns false cleanly.
    assert!(!reopened
        .revoke_paste(&paste_id, raw_revoke_token)
        .await
        .unwrap());
}

// 5. Storage selection fail-closed tests.
#[tokio::test]
async fn storage_selection_fails_closed_in_production_and_honors_sqlite_env() {
    let tmp = TempDbDir::new("selection");
    let db_path = tmp.db_path("selected.db");

    let _lock = ENV_LOCK.lock().await;
    let _env = EnvGuard::capture(&[
        "COPYPASTE_FORCE_MEMORY",
        "COPYPASTE_PERSISTENCE_BACKEND",
        "STORAGE_BACKEND",
        "COPYPASTE_PASTE_SQLITE_PATH",
        "SQLITE_PATH",
        "COPYPASTE_STORAGE_PATH",
        "COPYPASTE_SQLITE_PATH",
        "FLY_APP_NAME",
        "COPYPASTE_ENV",
        "APP_ENV",
        "RUST_ENV",
        "ROCKET_PROFILE",
    ]);

    for k in [
        "COPYPASTE_FORCE_MEMORY",
        "COPYPASTE_PERSISTENCE_BACKEND",
        "STORAGE_BACKEND",
        "COPYPASTE_PASTE_SQLITE_PATH",
        "SQLITE_PATH",
        "COPYPASTE_STORAGE_PATH",
        "COPYPASTE_SQLITE_PATH",
        "FLY_APP_NAME",
        "COPYPASTE_ENV",
        "APP_ENV",
        "RUST_ENV",
        "ROCKET_PROFILE",
    ] {
        std::env::remove_var(k);
    }

    // Production without explicit backend must refuse silent fallback to memory.
    std::env::set_var("FLY_APP_NAME", "copypaste-prod");
    assert!(matches!(
        create_paste_store(),
        Err(PasteStoreInitError::ProductionRequiresExplicitBackend)
    ));

    // Conflicting COPYPASTE_PERSISTENCE_BACKEND vs STORAGE_BACKEND must fail closed.
    std::env::set_var("COPYPASTE_PERSISTENCE_BACKEND", "sqlite");
    std::env::set_var("STORAGE_BACKEND", "redis");
    assert!(matches!(
        create_paste_store(),
        Err(PasteStoreInitError::ConflictingBackendConfig)
    ));

    // STORAGE_BACKEND=sqlite + SQLITE_PATH initializes durable SQLite cleanly in production.
    std::env::remove_var("COPYPASTE_PERSISTENCE_BACKEND");
    std::env::set_var("STORAGE_BACKEND", "sqlite");
    std::env::set_var("SQLITE_PATH", &db_path);
    let store = create_paste_store().expect("sqlite store should initialize");
    let id = store
        .create_paste(make_paste("selected via env", None, false))
        .await
        .expect("write through selected sqlite store");
    drop(store);

    // Reopen directly to prove it wrote to SQLITE_PATH and not memory.
    let verify = SqlitePasteStore::open_with_config(SqliteStoreConfig::new(&db_path))
        .expect("reopen sqlite");
    let loaded = verify.get_paste(&id).await.expect("persisted on disk");
    assert!(matches!(
        loaded.content,
        StoredContent::Plain { ref text } if text == "selected via env"
    ));

    // Invalid SQLite path in production fails closed (never falls back to memory).
    std::env::set_var("SQLITE_PATH", ":memory:");
    assert!(matches!(
        create_paste_store(),
        Err(PasteStoreInitError::ConfiguredBackend {
            backend: "sqlite",
            ..
        })
    ));

    // Explicit COPYPASTE_FORCE_MEMORY=true opt-in still works for public Fly memory mode.
    std::env::set_var("COPYPASTE_FORCE_MEMORY", "true");
    assert!(create_paste_store().is_ok());

    // EncryptionAlgorithm check just to ensure the re-export compiles cleanly.
    let _ = EncryptionAlgorithm::Aes256Gcm;
}
