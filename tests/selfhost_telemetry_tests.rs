use std::sync::{Arc, Mutex};
use std::time::Duration;

use copypaste::server::burst::{AdaptiveBurstDefense, BurstConfig};
use copypaste::server::handlers::{build_rocket, build_rocket_with_burst};
use copypaste::server::telemetry::TelemetrySnapshot;
use copypaste::{
    MemoryPasteStore, MetricEventKind, MetricSource, SqlitePasteStore, SqliteStoreConfig,
};
use rocket::http::{ContentType, Header, Status};
use rocket::local::asynchronous::Client as AsyncClient;
use rocket::local::blocking::Client;
use rocket::tokio::io::AsyncReadExt;
use serde_json::json;

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    saved: Vec<(&'static str, Option<String>)>,
}

impl EnvGuard {
    fn set(pairs: &[(&'static str, Option<&str>)]) -> Self {
        let mut saved = Vec::with_capacity(pairs.len());
        for (key, value) in pairs {
            saved.push((*key, std::env::var(key).ok()));
            match value {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, old) in self.saved.drain(..) {
            match old {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
    }
}

fn temp_sqlite_store(name: &str) -> (Arc<SqlitePasteStore>, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!(
        "copypaste-telemetry-test-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 0700 temp dir");
    }
    let db_path = dir.join("pastes.db");
    let mut cfg = SqliteStoreConfig::new(&db_path);
    cfg.sweep_interval = Duration::from_secs(3600);
    let store = Arc::new(SqlitePasteStore::open_with_config(cfg).expect("open sqlite store"));
    (store, dir)
}

#[test]
fn healthz_and_static_dir_override_serve_spa_and_hashed_assets() {
    let _lock = ENV_LOCK.lock().unwrap();
    let dir =
        std::env::temp_dir().join(format!("copypaste-static-override-{}", std::process::id()));
    let assets_dir = dir.join("assets");
    std::fs::create_dir_all(&assets_dir).expect("create assets dir");
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><html><body><div id=\"root\">override-spa</div></body></html>",
    )
    .expect("write index");
    std::fs::write(
        assets_dir.join("app-Ab12Cd34.js"),
        "export const ok = true;",
    )
    .expect("write js");
    std::fs::write(assets_dir.join("app-Ab12Cd34.css"), "body { color: #111; }")
        .expect("write css");
    std::fs::write(dir.join("theme-boot.js"), "window.__theme = 'light';").expect("write root js");

    let _env = EnvGuard::set(&[("COPYPASTE_STATIC_DIR", Some(dir.to_str().unwrap()))]);
    let client = Client::tracked(build_rocket(Arc::new(MemoryPasteStore::new()))).expect("client");

    let healthz = client.get("/healthz").dispatch();
    assert_eq!(healthz.status(), Status::Ok);
    let health_json: serde_json::Value =
        serde_json::from_str(&healthz.into_string().unwrap()).unwrap();
    assert_eq!(health_json["status"], "ok");

    let root = client.get("/").dispatch();
    assert_eq!(root.status(), Status::Ok);
    assert_eq!(
        root.headers().get_one("X-Content-Type-Options"),
        Some("nosniff")
    );
    assert_eq!(root.headers().get_one("X-Frame-Options"), Some("DENY"));
    assert!(root.into_string().unwrap().contains("override-spa"));

    let js = client.get("/assets/app-Ab12Cd34.js").dispatch();
    assert_eq!(js.status(), Status::Ok);
    assert_eq!(js.content_type(), Some(ContentType::JavaScript));
    assert_eq!(
        js.headers().get_one("Cache-Control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(js.into_string().unwrap(), "export const ok = true;");

    let css = client.get("/assets/app-Ab12Cd34.css").dispatch();
    assert_eq!(css.status(), Status::Ok);
    assert_eq!(css.content_type(), Some(ContentType::CSS));

    let root_js = client.get("/theme-boot.js").dispatch();
    assert_eq!(root_js.status(), Status::Ok);
    assert_eq!(root_js.content_type(), Some(ContentType::JavaScript));
    assert_eq!(root_js.headers().get_one("Cache-Control"), Some("no-cache"));

    // SPA fallback for nested routes
    let fallback = client.get("/nested/client/route").dispatch();
    assert_eq!(fallback.status(), Status::Ok);
    assert!(fallback.into_string().unwrap().contains("override-spa"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(feature = "embedded-frontend")]
#[test]
fn embedded_frontend_serves_built_spa_and_hashed_assets() {
    let _lock = ENV_LOCK.lock().unwrap();
    let _env = EnvGuard::set(&[("COPYPASTE_STATIC_DIR", None)]);
    let client = Client::tracked(build_rocket(Arc::new(MemoryPasteStore::new()))).expect("client");

    let root = client.get("/").dispatch();
    assert_eq!(root.status(), Status::Ok);
    assert_eq!(
        root.headers().get_one("X-Content-Type-Options"),
        Some("nosniff")
    );
    let html = root.into_string().expect("html body");
    assert!(
        html.contains("<div id=\"root\">"),
        "embedded index.html should contain React root"
    );

    // Extract a real hashed JS asset URL from index.html and fetch it
    let js_path = html
        .split('"')
        .find(|segment| segment.starts_with("/assets/") && segment.ends_with(".js"))
        .expect("hashed JS asset reference in embedded index.html");
    let asset = client.get(js_path).dispatch();
    assert_eq!(asset.status(), Status::Ok);
    assert_eq!(asset.content_type(), Some(ContentType::JavaScript));
    assert_eq!(
        asset.headers().get_one("Cache-Control"),
        Some("public, max-age=31536000, immutable")
    );
    assert!(!asset.into_bytes().unwrap().is_empty());

    // Root static asset from frontend/public
    let boot = client.get("/theme-boot.js").dispatch();
    assert_eq!(boot.status(), Status::Ok);
    assert_eq!(boot.content_type(), Some(ContentType::JavaScript));

    // SPA fallback route serves embedded index.html
    let stats_shell = client.get("/stats").dispatch();
    assert_eq!(stats_shell.status(), Status::Ok);
    assert!(stats_shell
        .into_string()
        .unwrap()
        .contains("<div id=\"root\">"));
}

#[test]
fn prometheus_metrics_enforces_admin_auth_and_emits_zero_pii() {
    let _lock = ENV_LOCK.lock().unwrap();
    let admin_secret = "AdminTokenForMetricsCheck_12345678901234567890123";
    let _env = EnvGuard::set(&[
        ("COPYPASTE_PUBLIC_STATS", Some("false")),
        ("COPYPASTE_ADMIN_TOKEN", Some(admin_secret)),
        ("COPYPASTE_REQUIRE_WRITE_AUTH", Some("false")),
    ]);

    let (store, dir) = temp_sqlite_store("prometheus");
    let client = Client::tracked(build_rocket(store.clone())).expect("client");

    // Create a paste with a canary body and read it
    let created = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .header(Header::new("User-Agent", "copypaste-cli/0.2.0"))
        .body(
            json!({ "content": "CANARY_SECRET_BODY_DO_NOT_LEAK", "format": "plain_text" })
                .to_string(),
        )
        .dispatch();
    assert_eq!(created.status(), Status::Ok);
    let created_json: serde_json::Value =
        serde_json::from_str(&created.into_string().unwrap()).unwrap();
    let paste_id = created_json["id"].as_str().unwrap().to_string();

    let read = client.get(format!("/api/pastes/{paste_id}")).dispatch();
    assert_eq!(read.status(), Status::Ok);

    // Unauthenticated requests to both /metrics and /api/metrics must fail closed (401)
    assert_eq!(
        client.get("/metrics").dispatch().status(),
        Status::Unauthorized
    );
    assert_eq!(
        client.get("/api/metrics").dispatch().status(),
        Status::Unauthorized
    );

    // Wrong token fails closed
    assert_eq!(
        client
            .get("/metrics")
            .header(Header::new("Authorization", "Bearer wrong-token"))
            .dispatch()
            .status(),
        Status::Unauthorized
    );

    // Valid admin bearer succeeds with Prometheus 0.0.4 headers and zero PII
    for path in ["/metrics", "/api/metrics"] {
        let resp = client
            .get(path)
            .header(Header::new(
                "Authorization",
                format!("Bearer {admin_secret}"),
            ))
            .dispatch();
        assert_eq!(resp.status(), Status::Ok);
        assert_eq!(
            resp.headers().get_one("Content-Type"),
            Some("text/plain; version=0.0.4; charset=utf-8")
        );
        assert_eq!(
            resp.headers().get_one("Cache-Control"),
            Some("private, no-store")
        );
        assert_eq!(
            resp.headers().get_one("X-Robots-Tag"),
            Some("noindex, nofollow")
        );

        let body = resp.into_string().expect("metrics text");
        assert!(body.contains("copypaste_info{backend=\"sqlite\"} 1"));
        assert!(body.contains("copypaste_events_total{event=\"create\"} 1"));
        assert!(body.contains("copypaste_events_total{event=\"read\"} 1"));
        assert!(body.contains("copypaste_source_events_total{source=\"cli\"} 1"));
        assert!(body.contains("copypaste_request_duration_seconds_bucket{le=\"+Inf\"}"));
        assert!(body.contains("copypaste_request_duration_ms{quantile=\"0.5\"}"));
        assert!(body.contains("copypaste_window_events{window=\"24h\",event=\"create\"} 1"));

        // Zero PII / zero secret invariants
        assert!(!body.contains(&paste_id));
        assert!(!body.contains("CANARY_SECRET_BODY_DO_NOT_LEAK"));
        assert!(!body.contains(admin_secret));
        assert!(!body.contains("127.0.0.1"));
        assert!(!body.contains("copypaste-cli/0.2.0"));
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sse_stream_enforces_auth_emits_live_events_and_tears_down_cleanly() {
    let _lock = ENV_LOCK.lock().unwrap();
    let admin_secret = "AdminTokenForSseStream_123456789012345678901234";
    let _env = EnvGuard::set(&[
        ("COPYPASTE_PUBLIC_STATS", Some("false")),
        ("COPYPASTE_ADMIN_TOKEN", Some(admin_secret)),
        ("COPYPASTE_REQUIRE_WRITE_AUTH", Some("false")),
    ]);

    let rt = rocket::tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");

    rt.block_on(async {
        let (store, dir) = temp_sqlite_store("sse");
        let client = AsyncClient::tracked(build_rocket(store.clone()))
            .await
            .expect("async client");

        // Unauthenticated SSE must fail closed with 401
        let denied = client.get("/api/stats/stream").dispatch().await;
        assert_eq!(denied.status(), Status::Unauthorized);

        // Open authenticated SSE stream via Authorization header (never query string)
        let mut stream_resp = client
            .get("/api/stats/stream")
            .header(Header::new(
                "Authorization",
                format!("Bearer {admin_secret}"),
            ))
            .header(Header::new("Accept", "text/event-stream"))
            .dispatch()
            .await;

        assert_eq!(stream_resp.status(), Status::Ok);
        assert_eq!(
            stream_resp.headers().get_one("Cache-Control"),
            Some("private, no-store")
        );
        assert_eq!(
            stream_resp.headers().get_one("X-Robots-Tag"),
            Some("noindex, nofollow")
        );
        assert_eq!(
            stream_resp.headers().get_one("X-Accel-Buffering"),
            Some("no")
        );
        assert!(stream_resp
            .content_type()
            .is_some_and(|ct| ct.is_event_stream()));

        // Read initial snapshot event
        let first_event = read_next_sse_snapshot(&mut stream_resp).await;
        assert_eq!(first_event.backend, "sqlite");
        assert_eq!(first_event.totals.creates, 0);
        assert_eq!(first_event.totals.burn_reads, 0);

        // Create and burn a paste while the SSE stream is open
        let created = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(
                json!({
                    "content": "live sse burn payload",
                    "format": "plain_text",
                    "burn_after_reading": true
                })
                .to_string(),
            )
            .dispatch()
            .await;
        assert_eq!(created.status(), Status::Ok);
        let created_json: serde_json::Value =
            serde_json::from_str(&created.into_string().await.unwrap()).unwrap();
        let burn_id = created_json["id"].as_str().unwrap().to_string();

        let consumed = client
            .post(format!("/api/pastes/{burn_id}/read"))
            .header(ContentType::JSON)
            .dispatch()
            .await;
        assert_eq!(consumed.status(), Status::Ok);

        // Next pushed SSE frame reflects the live create + burn read
        let mut latest = first_event;
        for _ in 0..3 {
            latest = read_next_sse_snapshot(&mut stream_resp).await;
            if latest.totals.creates >= 1 && latest.totals.burn_reads >= 1 {
                break;
            }
        }
        assert!(latest.totals.creates >= 1);
        assert!(latest.totals.burn_reads >= 1);
        assert_eq!(latest.burn_read_ratio, 1.0);

        // Dropping the response cleanly tears down the SSE stream
        drop(stream_resp);

        let _ = std::fs::remove_dir_all(&dir);
    });
}

async fn read_next_sse_snapshot(
    response: &mut rocket::local::asynchronous::LocalResponse<'_>,
) -> TelemetrySnapshot {
    let mut buffer = String::new();
    let mut chunk = [0u8; 4096];
    let deadline = rocket::tokio::time::sleep(Duration::from_secs(3));
    rocket::tokio::pin!(deadline);

    loop {
        rocket::tokio::select! {
            _ = &mut deadline => panic!("timed out waiting for SSE snapshot; buffer={buffer}"),
            read = response.read(&mut chunk) => {
                let n = read.expect("read SSE chunk");
                assert!(n > 0, "SSE stream closed unexpectedly before snapshot");
                buffer.push_str(&String::from_utf8_lossy(&chunk[..n]));
                if let Some(pos) = buffer.find("\n\n") {
                    let frame = &buffer[..pos];
                    for line in frame.lines() {
                        if let Some(json_str) = line.strip_prefix("data:") {
                            return serde_json::from_str(json_str.trim())
                                .expect("valid TelemetrySnapshot JSON in SSE data frame");
                        }
                    }
                    buffer.drain(..pos + 2);
                }
            }
        }
    }
}

#[test]
fn durable_windows_and_adaptive_burst_defense_integrate_end_to_end() {
    let _lock = ENV_LOCK.lock().unwrap();
    let write_token = "WriteTokenForBurstBypass_1234567890123456789012";
    let admin_token = "AdminTokenForBurstMetrics_123456789012345678901";
    let _env = EnvGuard::set(&[
        ("COPYPASTE_PUBLIC_STATS", Some("false")),
        ("COPYPASTE_REQUIRE_WRITE_AUTH", Some("false")),
        ("COPYPASTE_AUTH_TOKEN", Some(write_token)),
        ("COPYPASTE_ADMIN_TOKEN", Some(admin_token)),
        ("COPYPASTE_RATE_LIMIT_CREATES", Some("0")),
    ]);

    let (store, dir) = temp_sqlite_store("burst");
    let burst = AdaptiveBurstDefense::with_config(BurstConfig {
        enabled: true,
        burst_capacity: 2.0,
        refill_per_sec: 0.01,
        base_backoff_secs: 5,
        max_tracked_buckets: 100,
    });

    // Seed historical SQLite metrics in 1h, 24h, and 7d windows
    let rt = rocket::tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    rt.block_on(async {
        store
            .record_metric_at(MetricEventKind::Create, MetricSource::Mcp, now - 3 * 3600)
            .await
            .unwrap();
        store
            .record_metric_at(MetricEventKind::Read, MetricSource::Cli, now - 3 * 86400)
            .await
            .unwrap();
    });

    let client = Client::tracked(build_rocket_with_burst(store.clone(), burst)).expect("client");

    // First 2 anonymous writes pass cleanly (within burst capacity = 2)
    for i in 0..2 {
        let resp = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(json!({ "content": format!("normal {i}"), "format": "plain_text" }).to_string())
            .dispatch();
        assert_eq!(resp.status(), Status::Ok);
    }

    // 3rd rapid anonymous write is throttled with progressive Retry-After
    let throttled = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": "flood 1", "format": "plain_text" }).to_string())
        .dispatch();
    assert_eq!(throttled.status(), Status::TooManyRequests);
    assert_eq!(throttled.headers().get_one("Retry-After"), Some("5"));
    let body: serde_json::Value = serde_json::from_str(&throttled.into_string().unwrap()).unwrap();
    assert_eq!(body["code"], "burst_throttled");
    assert_eq!(body["retryAfterSeconds"], 5);

    // 4th rapid anonymous write escalates backoff to 10s + challengeRequired
    let throttled2 = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": "flood 2", "format": "plain_text" }).to_string())
        .dispatch();
    assert_eq!(throttled2.status(), Status::TooManyRequests);
    assert_eq!(throttled2.headers().get_one("Retry-After"), Some("10"));
    let body2: serde_json::Value =
        serde_json::from_str(&throttled2.into_string().unwrap()).unwrap();
    assert_eq!(body2["challengeRequired"], true);

    // Authenticated agent/CLI writes pass with zero friction even while anonymous bucket is in cooldown
    for i in 0..4 {
        let authed = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .header(Header::new("X-CopyPaste-Write-Token", write_token))
            .body(json!({ "content": format!("authed {i}"), "format": "plain_text" }).to_string())
            .dispatch();
        assert_eq!(authed.status(), Status::Ok);
    }

    // Telemetry snapshot reflects burst blocks, creates, and durable 1h / 24h / 7d windows
    let snap_resp = client
        .get("/api/stats/telemetry")
        .header(Header::new(
            "Authorization",
            format!("Bearer {admin_token}"),
        ))
        .dispatch();
    assert_eq!(snap_resp.status(), Status::Ok);
    let snap: TelemetrySnapshot =
        serde_json::from_str(&snap_resp.into_string().unwrap()).expect("snapshot");
    assert_eq!(snap.backend, "sqlite");
    assert_eq!(snap.totals.burst_blocks, 2);
    assert_eq!(snap.totals.denied_requests, 2);
    assert_eq!(snap.totals.creates, 6);
    assert_eq!(snap.windows.h1.creates, 6);
    assert_eq!(snap.windows.h24.creates, 7); // +1 seeded 3h ago
    assert_eq!(snap.windows.d7.reads, 1); // +1 seeded 3d ago
    assert!(snap.latency_ms.samples > 0);

    let _ = std::fs::remove_dir_all(&dir);
}
