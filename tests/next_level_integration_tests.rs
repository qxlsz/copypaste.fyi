//! Combined end-to-end integration tests uniting all 5 next-level pillars:
//! 1. Durable SQLite WAL storage + atomic burn across restarts
//! 2. Zero-knowledge E2EE (`ZkEnvelopeV1`) + sender kill switch (`PasteStore::revoke_paste`)
//! 3. AI Agent claim codes, typed bundles, dead-drop channels, scoped tokens & ZK MCP bridge
//! 4. Live terminal streaming (`POST /api/streams` -> append -> close/freeze into SQLite)
//! 5. Prometheus `/metrics`, SSE telemetry, and adaptive burst defense

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use copypaste::mcp_bridge::{zk_decrypt_payload, McpBridge, ZkEnvelopeV1, ZK_FRAGMENT_AAD_V1};
use copypaste::server::burst::{AdaptiveBurstDefense, BurstConfig};
use copypaste::server::handlers::{build_rocket, build_rocket_with_burst};
use copypaste::storage::sqlite::SqlitePasteStore;
use copypaste::SharedPasteStore;
use rocket::http::{ContentType, Header, Status};
use rocket::local::asynchronous::Client;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use url::Url;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> std::io::Result<Self> {
        let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "copypaste-next-level-test-{}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(Self { path })
    }

    fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn open_sqlite_store(path: &std::path::Path) -> SharedPasteStore {
    Arc::new(SqlitePasteStore::open(path).expect("open sqlite paste store"))
}

/// Helper creating a browser-format `ZkEnvelopeV1` with canonical AAD,
/// matching `frontend/src/crypto/zk.ts` byte-for-byte.
fn browser_encrypt_zk_v1(text: &str, format: &str, content_type: Option<&str>) -> (String, String) {
    let key_bytes = [0x5Au8; 32];
    let iv_bytes = [0xA5u8; 12];
    let mut inner = json!({ "text": text, "format": format });
    if let Some(ct) = content_type {
        inner["content_type"] = json!(ct);
    }
    let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(key_bytes));
    let ct = cipher
        .encrypt(
            &Nonce::from(iv_bytes),
            Payload {
                msg: inner.to_string().as_bytes(),
                aad: ZK_FRAGMENT_AAD_V1,
            },
        )
        .expect("encrypt browser zk v1");
    let envelope = ZkEnvelopeV1 {
        v: 1,
        alg: "AES-256-GCM".to_owned(),
        mode: "fragment".to_owned(),
        iv: URL_SAFE_NO_PAD.encode(iv_bytes),
        ct: URL_SAFE_NO_PAD.encode(ct),
    };
    (
        serde_json::to_string(&envelope).unwrap(),
        URL_SAFE_NO_PAD.encode(key_bytes),
    )
}

#[rocket::async_test]
async fn sqlite_persists_zk_revoke_typed_bundle_and_frozen_stream_across_restart() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("combined.db");

    let (zk_id, zk_short_id, zk_revoke_token, bundle_id, frozen_paste_id);

    // Phase 1: Create ZK paste + alias, typed bundle paste, and frozen live stream in SQLite.
    {
        let store = open_sqlite_store(&db_path);
        let client = Client::tracked(build_rocket(store)).await.unwrap();

        // 1) ZK E2EE paste with short alias
        let (envelope_json, _key_b64) = browser_encrypt_zk_v1("top secret sqlite zk", "rust", None);
        let zk_resp = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "content": envelope_json,
                    "format": "plain_text",
                    "zero_knowledge": true,
                    "short_link": true
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(zk_resp.status(), Status::Ok);
        let zk_body: Value = zk_resp.into_json().await.unwrap();
        assert_eq!(zk_body["zeroKnowledge"], true);
        zk_id = zk_body["id"].as_str().unwrap().to_owned();
        zk_short_id = zk_body["shortUrl"]
            .as_str()
            .unwrap()
            .trim_start_matches("/p/")
            .to_owned();
        zk_revoke_token = zk_body["revokeToken"].as_str().unwrap().to_owned();

        // 2) Typed multi-file bundle paste
        let bundle_resp = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "files": [
                        { "path": "src/main.rs", "language": "rust", "content": "fn main() {}\n" },
                        { "path": "README.md", "language": "markdown", "content": "# Hello\n" }
                    ]
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(bundle_resp.status(), Status::Ok);
        let bundle_body: Value = bundle_resp.into_json().await.unwrap();
        assert_eq!(
            bundle_body["contentType"],
            "application/vnd.copypaste.bundle+json"
        );
        bundle_id = bundle_body["id"].as_str().unwrap().to_owned();

        // 3) Live terminal stream -> append -> close (freeze into SQLite paste)
        let stream_resp = client
            .post("/api/streams")
            .header(ContentType::JSON)
            .body(json!({ "title": "ci-build", "freeze_on_close": true }).to_string())
            .dispatch()
            .await;
        assert_eq!(stream_resp.status(), Status::Ok);
        let stream_body: Value = stream_resp.into_json().await.unwrap();
        let stream_id = stream_body["id"].as_str().unwrap();
        let write_token = stream_body["write_token"].as_str().unwrap();

        let append_resp = client
            .post(format!("/api/streams/{stream_id}/append"))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", write_token.to_owned()))
            .body(json!({ "chunk": "\x1b[32mPASS\x1b[0m build complete\n" }).to_string())
            .dispatch()
            .await;
        assert_eq!(append_resp.status(), Status::Ok);

        let close_resp = client
            .post(format!("/api/streams/{stream_id}/close"))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", write_token.to_owned()))
            .body(json!({ "freeze": true }).to_string())
            .dispatch()
            .await;
        assert_eq!(close_resp.status(), Status::Ok);
        let close_body: Value = close_resp.into_json().await.unwrap();
        frozen_paste_id = close_body["paste_id"].as_str().unwrap().to_owned();
    }

    // Phase 2: Simulate full process restart against the same SQLite DB.
    {
        let store = open_sqlite_store(&db_path);
        let client = Client::tracked(build_rocket(store)).await.unwrap();

        // ZK paste persists zeroKnowledge flag and rejects X-Paste-Key
        let zk_get = client.get(format!("/api/pastes/{zk_id}")).dispatch().await;
        assert_eq!(zk_get.status(), Status::Ok);
        let zk_view: Value = zk_get.into_json().await.unwrap();
        assert_eq!(zk_view["zeroKnowledge"], true);

        let zk_bad_key = client
            .get(format!("/api/pastes/{zk_id}"))
            .header(Header::new("X-Paste-Key", "forbidden"))
            .dispatch()
            .await;
        assert_eq!(zk_bad_key.status(), Status::BadRequest);

        // Wrong revoke token fails closed (403)
        let bad_revoke = client
            .delete(format!("/api/pastes/{zk_id}"))
            .header(Header::new("X-Revoke-Token", "wrong-token"))
            .dispatch()
            .await;
        assert_eq!(bad_revoke.status(), Status::Forbidden);

        // Valid revoke token deletes atomically via PasteStore::revoke_paste
        let ok_revoke = client
            .delete(format!("/api/pastes/{zk_id}"))
            .header(Header::new("X-Revoke-Token", zk_revoke_token.clone()))
            .dispatch()
            .await;
        assert_eq!(ok_revoke.status(), Status::Ok);
        let revoke_body: Value = ok_revoke.into_json().await.unwrap();
        assert_eq!(revoke_body["revoked"], true);

        // Typed bundle persisted across restart
        let bundle_get = client
            .get(format!("/api/pastes/{bundle_id}"))
            .dispatch()
            .await;
        assert_eq!(bundle_get.status(), Status::Ok);
        let bundle_view: Value = bundle_get.into_json().await.unwrap();
        assert_eq!(
            bundle_view["contentType"],
            "application/vnd.copypaste.bundle+json"
        );
        assert_eq!(bundle_view["bundle"]["files"].as_array().unwrap().len(), 2);

        // Frozen stream paste persisted across restart
        let frozen_get = client
            .get(format!("/api/pastes/{frozen_paste_id}"))
            .dispatch()
            .await;
        assert_eq!(frozen_get.status(), Status::Ok);
        let frozen_view: Value = frozen_get.into_json().await.unwrap();
        assert!(frozen_view["content"]
            .as_str()
            .unwrap()
            .contains("build complete"));
    }

    // Phase 3: Reopen a third time to prove revocation persisted durably (canonical + alias both 404).
    {
        let store = open_sqlite_store(&db_path);
        let client = Client::tracked(build_rocket(store)).await.unwrap();
        assert_eq!(
            client
                .get(format!("/api/pastes/{zk_id}"))
                .dispatch()
                .await
                .status(),
            Status::NotFound
        );
        assert_eq!(
            client
                .get(format!("/api/pastes/{zk_short_id}"))
                .dispatch()
                .await
                .status(),
            Status::NotFound
        );
    }
}

#[rocket::async_test]
async fn atomic_burn_races_between_claim_code_and_direct_read_on_sqlite() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("burn_race.db");
    let store = open_sqlite_store(&db_path);
    let client = Arc::new(Client::tracked(build_rocket(store)).await.unwrap());

    let create_resp = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": "strictly one winner",
                "burn_after_reading": true,
                "claim_code": true
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(create_resp.status(), Status::Ok);
    let created: Value = create_resp.into_json().await.unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let code = created["claimCode"].as_str().unwrap().to_owned();

    // Launch 24 concurrent reads split between POST /api/claim and POST /api/pastes/:id/read.
    let mut handles = Vec::new();
    for idx in 0..24 {
        let c = Arc::clone(&client);
        let id = id.clone();
        let code = code.clone();
        handles.push(tokio::spawn(async move {
            if idx % 2 == 0 {
                c.post("/api/claim")
                    .header(ContentType::JSON)
                    .body(json!({ "code": code }).to_string())
                    .dispatch()
                    .await
                    .status()
            } else {
                c.post(format!("/api/pastes/{id}/read"))
                    .dispatch()
                    .await
                    .status()
            }
        }));
    }

    let mut successes = 0usize;
    for h in handles {
        if h.await.unwrap() == Status::Ok {
            successes += 1;
        }
    }
    assert_eq!(
        successes, 1,
        "exactly one concurrent caller must win atomic burn-after-reading"
    );
}

#[tokio::test]
async fn bidirectional_zk_interop_between_browser_format_and_rust_mcp_bridge() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("interop.db");
    let store = open_sqlite_store(&db_path);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);

    let figment = rocket::Config::figment()
        .merge(("address", "127.0.0.1"))
        .merge(("port", port))
        .merge(("log_level", "off"));
    let rocket = build_rocket(store).configure(figment);
    let ignited = rocket.ignite().await.unwrap();
    let shutdown = ignited.shutdown();
    let server_task = tokio::spawn(async move {
        let _ = ignited.launch().await;
    });

    let base_url = Url::parse(&format!("http://127.0.0.1:{port}")).unwrap();
    // Wait until /healthz responds
    let probe = reqwest::Client::new();
    for _ in 0..50 {
        if probe
            .get(format!("http://127.0.0.1:{port}/healthz"))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    let base_for_blocking = base_url.clone();
    tokio::task::spawn_blocking(move || {
        let bridge = McpBridge::new(base_for_blocking.clone(), None).unwrap();
        let http = reqwest::blocking::Client::new();

        // Direction A: Browser WebCrypto (`zk.ts` ZkEnvelopeV1) -> Rust `copypaste mcp` (`read_zk_paste`)
        let browser_secret = "line 1\nBrowser -> Rust ZK interop payload\nline 3";
        let (browser_env, browser_key) =
            browser_encrypt_zk_v1(browser_secret, "rust", Some("text/plain"));
        let created: Value = http
            .post(format!("{base_for_blocking}api/pastes"))
            .json(&json!({
                "content": browser_env,
                "format": "plain_text",
                "zero_knowledge": true
            }))
            .send()
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .unwrap();
        assert_eq!(created["zeroKnowledge"], true);
        let browser_id = created["id"].as_str().unwrap();

        let read_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "read_zk_paste",
                "arguments": {
                    "url": format!("{base_for_blocking}p/{browser_id}#zk=v1.{browser_key}&L=2-3")
                }
            }
        });
        let read_resp = bridge.handle_message(&read_req.to_string()).unwrap();
        assert_eq!(
            read_resp["result"]["structuredContent"]["content"],
            browser_secret
        );

        // Direction B: Rust `copypaste mcp` (`create_zk_paste`) -> Server validation -> Browser `ZkEnvelopeV1` decrypt
        let create_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "create_zk_paste",
                "arguments": {
                    "files": [
                        { "path": "src/interop.ts", "language": "typescript", "content": "export const ok = 1;\n" }
                    ],
                    "claim_code": true
                }
            }
        });
        let create_resp = bridge.handle_message(&create_req.to_string()).unwrap();
        let sc = &create_resp["result"]["structuredContent"];
        assert_eq!(sc["zeroKnowledge"], true);
        let rust_id = sc["id"].as_str().unwrap();
        let rust_key = sc["key"].as_str().unwrap();
        let rust_url = sc["url"].as_str().unwrap();
        assert!(rust_url.contains("#zk=v1."));

        // Server stored opaque ZkEnvelopeV1 with zeroKnowledge: true and rejects X-Paste-Key
        let raw_view: Value = http
            .get(format!("{base_for_blocking}api/pastes/{rust_id}"))
            .send()
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .unwrap();
        assert_eq!(raw_view["zeroKnowledge"], true);
        let raw_content = raw_view["content"].as_str().unwrap();
        assert!(!raw_content.contains("interop.ts"));
        assert!(!raw_content.contains(rust_key));

        let rejected = http
            .get(format!("{base_for_blocking}api/pastes/{rust_id}"))
            .header("X-Paste-Key", rust_key)
            .send()
            .unwrap();
        assert_eq!(rejected.status().as_u16(), 400);

        // Decrypting with ZkEnvelopeV1 + canonical AAD yields browser-compatible JSON payload
        let inner = zk_decrypt_payload(raw_content, rust_key).unwrap();
        assert_eq!(inner.format, "json");
        assert_eq!(
            inner.content_type.as_deref(),
            Some("application/vnd.copypaste.bundle+json")
        );
        assert!(inner.text.contains("src/interop.ts"));
    })
    .await
    .unwrap();

    shutdown.notify();
    let _ = server_task.await;
}

#[rocket::async_test]
async fn adaptive_burst_protects_anonymous_while_scoped_tokens_pass_and_metrics_emit_zero_pii() {
    let dir = TempDir::new().unwrap();
    let db_path = dir.path().join("burst_metrics.db");
    let store = open_sqlite_store(&db_path);

    let admin_token = "TestAdminToken_12345678901234567890123456789012345";
    std::env::set_var("COPYPASTE_ADMIN_TOKEN", admin_token);

    let burst = AdaptiveBurstDefense::with_config(BurstConfig {
        enabled: true,
        burst_capacity: 2.0,
        refill_per_sec: 0.01,
        base_backoff_secs: 5,
        max_tracked_buckets: 100,
    });
    let client = Client::tracked(build_rocket_with_burst(store, burst))
        .await
        .unwrap();

    // First 2 anonymous writes pass; 3rd is burst-throttled
    for _ in 0..2 {
        let r = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(json!({ "content": "anon ok" }).to_string())
            .dispatch()
            .await;
        assert_eq!(r.status(), Status::Ok);
    }
    let throttled = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": "anon flood" }).to_string())
        .dispatch()
        .await;
    assert_eq!(throttled.status(), Status::TooManyRequests);

    // Mint a scoped ephemeral cpt_ token and verify it bypasses anonymous burst throttling cleanly
    let mint = client
        .post("/api/tokens")
        .header(ContentType::JSON)
        .header(Header::new(
            "Authorization",
            format!("Bearer {admin_token}"),
        ))
        .body(json!({ "scopes": ["read", "write", "channel"], "ttl_seconds": 300 }).to_string())
        .dispatch()
        .await;
    assert_eq!(mint.status(), Status::Ok);
    let mint_body: Value = mint.into_json().await.unwrap();
    let scoped_tok = mint_body["token"].as_str().unwrap().to_owned();
    assert!(scoped_tok.starts_with("cpt_"));

    for i in 0..4 {
        let r = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .header(Header::new("Authorization", format!("Bearer {scoped_tok}")))
            .body(json!({ "content": format!("scoped write {i}") }).to_string())
            .dispatch()
            .await;
        assert_eq!(r.status(), Status::Ok);
    }

    // Channel creation with scoped token also passes smoothly
    let ch = client
        .post("/api/channels")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {scoped_tok}")))
        .body(json!({ "label": "agent-drop" }).to_string())
        .dispatch()
        .await;
    assert_eq!(ch.status(), Status::Ok);

    // Prometheus /metrics enforces admin auth, reports sqlite + burst_blocks, and leaks zero PII
    assert_eq!(
        client.get("/metrics").dispatch().await.status(),
        Status::Unauthorized
    );
    let prom_resp = client
        .get("/metrics")
        .header(Header::new(
            "Authorization",
            format!("Bearer {admin_token}"),
        ))
        .dispatch()
        .await;
    assert_eq!(prom_resp.status(), Status::Ok);
    let prom = prom_resp.into_string().await.unwrap();
    assert!(prom.contains("copypaste_info{backend=\"sqlite\"} 1"));
    assert!(prom.contains("copypaste_burst_blocks_total 1"));
    assert!(!prom.contains(admin_token));
    assert!(!prom.contains(&scoped_tok));
    assert!(!prom.contains("127.0.0.1"));

    std::env::remove_var("COPYPASTE_ADMIN_TOKEN");
}
