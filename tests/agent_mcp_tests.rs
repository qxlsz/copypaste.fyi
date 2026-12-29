use std::sync::{Arc, Mutex};
use std::time::Duration;

use copypaste::mcp_bridge::McpBridge;
use copypaste::server::handlers::build_rocket;
use copypaste::{MemoryPasteStore, SharedPasteStore, StoredContent};
use rocket::http::{ContentType, Header, Status};
use rocket::local::asynchronous::Client;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use url::Url;

static ENV_LOCK: Mutex<()> = Mutex::new(());

fn test_rocket(store: SharedPasteStore) -> rocket::Rocket<rocket::Build> {
    let _guard = ENV_LOCK.lock().unwrap();
    build_rocket(store)
}

fn locked_test_rocket(store: SharedPasteStore, master: &str) -> rocket::Rocket<rocket::Build> {
    let _guard = ENV_LOCK.lock().unwrap();
    std::env::set_var("COPYPASTE_AUTH_TOKEN", master);
    std::env::set_var("COPYPASTE_REQUIRE_WRITE_AUTH", "true");
    let rocket = build_rocket(store);
    std::env::remove_var("COPYPASTE_AUTH_TOKEN");
    std::env::remove_var("COPYPASTE_REQUIRE_WRITE_AUTH");
    rocket
}

#[tokio::test]
async fn claim_code_mint_single_use_encrypted_and_lockout() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = Client::tracked(test_rocket(Arc::clone(&store)))
        .await
        .expect("client");

    // 1. Plaintext paste with claim_code: true
    let created: Value = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": "phone to agent snippet",
                "claim_code": true,
                "claim_code_ttl_seconds": 600
            })
            .to_string(),
        )
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();

    let code = created["claimCode"].as_str().expect("claimCode");
    assert!(code.starts_with("CP-"));
    assert!(created["claimCodeExpiresAt"].as_i64().is_some());

    // First claim succeeds (accepts lowercase without dashes via Crockford normalization)
    let normalized_input = code.to_lowercase().replace('-', "");
    let claimed = client
        .post("/api/claim")
        .header(ContentType::JSON)
        .body(json!({ "code": normalized_input }).to_string())
        .dispatch()
        .await;
    assert_eq!(claimed.status(), Status::Ok);
    assert_eq!(
        claimed.headers().get_one("Cache-Control"),
        Some("private, no-store")
    );
    let body: Value = claimed.into_json().await.unwrap();
    assert_eq!(body["content"], "phone to agent snippet");

    // Second claim is burned (404, never leaks the code)
    let second = client
        .post("/api/claim")
        .header(ContentType::JSON)
        .body(json!({ "code": code }).to_string())
        .dispatch()
        .await;
    assert_eq!(second.status(), Status::NotFound);
    let err_text = second.into_string().await.unwrap();
    assert!(!err_text.contains(code));

    // 2. Encrypted paste with claim code minted via POST /api/pastes/<id>/claim-code
    let enc_key = "super-secret-agent-claim-key-1234";
    let enc_created: Value = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": "encrypted secret payload",
                "encryption": { "algorithm": "aes256_gcm", "key": enc_key },
                "burn_after_reading": true
            })
            .to_string(),
        )
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    let enc_id = enc_created["id"].as_str().unwrap();

    let minted: Value = client
        .post(format!("/api/pastes/{enc_id}/claim-code"))
        .header(ContentType::JSON)
        .body("{}")
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    let enc_code = minted["claimCode"].as_str().unwrap();

    // Missing key returns 401 and leaves claim code retryable
    let no_key = client
        .post("/api/claim")
        .header(ContentType::JSON)
        .body(json!({ "code": enc_code }).to_string())
        .dispatch()
        .await;
    assert_eq!(no_key.status(), Status::Unauthorized);

    // Wrong key returns 403 and never leaks key
    let wrong_key = client
        .post("/api/claim")
        .header(ContentType::JSON)
        .header(Header::new("X-Paste-Key", "wrong-key-value"))
        .body(json!({ "code": enc_code }).to_string())
        .dispatch()
        .await;
    assert_eq!(wrong_key.status(), Status::Forbidden);
    assert!(!wrong_key.into_string().await.unwrap().contains("wrong-key"));

    // Right key claims, burns claim code AND burns the one-time paste
    let ok_claim = client
        .post("/api/claim")
        .header(ContentType::JSON)
        .header(Header::new("X-Paste-Key", enc_key))
        .body(json!({ "code": enc_code }).to_string())
        .dispatch()
        .await;
    assert_eq!(ok_claim.status(), Status::Ok);
    let claimed_enc: Value = ok_claim.into_json().await.unwrap();
    assert_eq!(claimed_enc["content"], "encrypted secret payload");
    assert!(store.get_paste(enc_id).await.is_err());

    // 3. Repeated invalid guesses trigger 429 lockout
    let mut got_429 = false;
    for _ in 0..15 {
        let resp = client
            .post("/api/claim")
            .header(ContentType::JSON)
            .body(json!({ "code": "CP-0000-0000" }).to_string())
            .dispatch()
            .await;
        if resp.status() == Status::TooManyRequests {
            got_429 = true;
            break;
        }
    }
    assert!(got_429, "expected claim-code brute-force lockout (429)");
}

#[tokio::test]
async fn typed_bundles_validate_paths_and_round_trip() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = Client::tracked(test_rocket(store)).await.expect("client");

    // Path traversal, absolute paths, and duplicates rejected
    for bad_files in [
        json!([{"path": "../etc/passwd", "content": "x"}]),
        json!([{"path": "/abs/path.txt", "content": "x"}]),
        json!([{"path": "a\\b.txt", "content": "x"}]),
        json!([{"path": "dup.rs", "content": "1"}, {"path": "dup.rs", "content": "2"}]),
    ] {
        let resp = client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .body(json!({ "files": bad_files }).to_string())
            .dispatch()
            .await;
        assert_eq!(resp.status(), Status::BadRequest);
    }

    // Valid multi-file typed bundle succeeds and round-trips cleanly
    let created = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "files": [
                    { "path": "src/main.rs", "language": "rust", "content": "fn main() { println!(\"hi\"); }" },
                    { "path": "Cargo.toml", "language": "toml", "content": "[package]\nname = \"demo\"" }
                ]
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(created.status(), Status::Ok);
    let created_json: Value = created.into_json().await.unwrap();
    let id = created_json["id"].as_str().unwrap();
    assert_eq!(
        created_json["contentType"],
        "application/vnd.copypaste.bundle+json"
    );

    let fetched: Value = client
        .get(format!("/api/pastes/{id}"))
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    assert_eq!(
        fetched["contentType"],
        "application/vnd.copypaste.bundle+json"
    );
    assert_eq!(fetched["bundle"]["files"].as_array().unwrap().len(), 2);
    assert_eq!(fetched["bundle"]["files"][0]["path"], "src/main.rs");
}

#[tokio::test]
async fn channels_auth_isolation_and_real_loopback_sse_delivery() {
    // Reserve a free loopback port, then launch Rocket on it.
    let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let rocket = test_rocket(Arc::clone(&store)).configure(
        rocket::Config::figment()
            .merge(("address", "127.0.0.1"))
            .merge(("port", port))
            .merge(("log_level", "off")),
    );
    let ignited = rocket.ignite().await.expect("ignite");
    let shutdown = ignited.shutdown();
    let server_handle = tokio::spawn(async move {
        let _ = ignited.launch().await;
    });

    let base = format!("http://127.0.0.1:{port}");
    let http = reqwest::Client::new();
    for _ in 0..50 {
        if http.get(format!("{base}/health")).send().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // Create channel
    let ch: Value = http
        .post(format!("{base}/api/channels"))
        .json(&json!({ "label": "sse-test" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid = ch["channelId"].as_str().unwrap().to_owned();
    let rtok = ch["readToken"].as_str().unwrap().to_owned();
    let wtok = ch["writeToken"].as_str().unwrap().to_owned();

    // Auth isolation checks
    let read_tries_write = http
        .post(format!("{base}/api/channels/{cid}/messages"))
        .header("Authorization", format!("Bearer {rtok}"))
        .json(&json!({ "content": "illegal" }))
        .send()
        .await
        .unwrap();
    assert_eq!(read_tries_write.status(), 403);

    let write_tries_read = http
        .get(format!("{base}/api/channels/{cid}/messages"))
        .header("Authorization", format!("Bearer {wtok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(write_tries_read.status(), 403);

    let bad_tok = http
        .get(format!("{base}/api/channels/{cid}/messages"))
        .header("Authorization", "Bearer cpr_invalid")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_tok.status(), 401);

    // Open raw loopback SSE connection to GET /api/channels/<id>/stream
    let mut sse_stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req_bytes = format!(
        "GET /api/channels/{cid}/stream HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\nAuthorization: Bearer {rtok}\r\n\r\n"
    );
    sse_stream.write_all(req_bytes.as_bytes()).await.unwrap();
    let mut reader = BufReader::new(sse_stream);

    // Read HTTP response status + headers + initial `: connected` comment
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await.unwrap();
    assert!(status_line.contains("200"), "SSE status: {status_line}");
    let mut saw_sse_ct = false;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        if line.to_ascii_lowercase().contains("text/event-stream") {
            saw_sse_ct = true;
        }
        if line == "\r\n" || line == "\n" || line.is_empty() {
            break;
        }
    }
    assert!(saw_sse_ct, "expected Content-Type: text/event-stream");

    // Wait for initial `: connected` frame
    let mut first_frame = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            first_frame.push_str(&line);
            if first_frame.contains("connected") {
                break;
            }
        }
    })
    .await
    .expect("SSE connected comment");

    // Post a message while the SSE subscriber is connected
    let post_resp = http
        .post(format!("{base}/api/channels/{cid}/messages"))
        .header("Authorization", format!("Bearer {wtok}"))
        .json(&json!({ "content": "live sse drop", "sender": "worker-1", "burn": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_resp.status(), 200);

    // Verify live event arrives over the open SSE connection!
    let mut event_buf = String::new();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            event_buf.push_str(&line);
            if event_buf.contains("live sse drop") {
                break;
            }
        }
    })
    .await
    .expect("live SSE message delivery");
    assert!(event_buf.contains("event:message") || event_buf.contains("event: message"));
    assert!(event_buf.contains("live sse drop"));

    // Because `burn: true` was set, polling afterwards sees an empty queue!
    let polled: Value = http
        .get(format!("{base}/api/channels/{cid}/messages"))
        .header("Authorization", format!("Bearer {rtok}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(polled["messages"].as_array().unwrap().is_empty());

    // Also test Local Zero-Knowledge MCP Stdio Bridge against the live server!
    let base_url = Url::parse(&base).unwrap();
    let store_check = Arc::clone(&store);
    tokio::task::spawn_blocking(move || {
        let bridge = McpBridge::new(base_url, None).unwrap();

        // Initialize + list tools
        let init = bridge
            .handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#)
            .unwrap();
        assert_eq!(init["result"]["serverInfo"]["name"], "copypaste-mcp-bridge");

        let tools_res = bridge
            .handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
            .unwrap();
        let names: Vec<&str> = tools_res["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"create_zk_paste"));
        assert!(names.contains(&"read_zk_paste"));
        assert!(names.contains(&"claim_paste"));
        assert!(names.contains(&"create_channel"));

        // Create a ZK encrypted typed bundle with claim_code via the local bridge
        let zk_create = bridge
            .handle_message(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "create_zk_paste",
                        "arguments": {
                            "claim_code": true,
                            "files": [
                                {"path": "secrets/token.txt", "content": "TOP-SECRET-PLAINTEXT-999"}
                            ]
                        }
                    }
                })
                .to_string(),
            )
            .unwrap();
        let sc = &zk_create["result"]["structuredContent"];
        let paste_id = sc["id"].as_str().unwrap().to_owned();
        let zk_url = sc["url"].as_str().unwrap().to_owned();
        let zk_key = sc["key"].as_str().unwrap().to_owned();
        let zk_claim_code = sc["claimCode"].as_str().unwrap().to_owned();
        assert!(zk_url.contains("#zk="));
        assert_eq!(sc["zeroKnowledge"], true);

        // Verify the server's backing store contains ONLY opaque ciphertext —
        // zero plaintext, zero filenames, zero key material!
        let stored = futures_check_paste(&store_check, &paste_id);
        let stored_text = match stored.content {
            StoredContent::Plain { text } => text,
            _ => panic!("expected opaque JSON envelope in plain slot"),
        };
        assert!(!stored_text.contains("TOP-SECRET-PLAINTEXT-999"));
        assert!(!stored_text.contains("secrets/token.txt"));
        assert!(!stored_text.contains(&zk_key));
        assert!(stored.metadata.is_zero_knowledge);
        assert!(stored_text.contains("\"v\":1"));
        assert!(stored_text.contains("\"mode\":\"fragment\""));

        // Read back via #zk= URL — bridge strips fragment and decrypts locally
        let zk_read = bridge
            .handle_message(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "read_zk_paste",
                        "arguments": { "url": zk_url }
                    }
                })
                .to_string(),
            )
            .unwrap();
        assert_eq!(
            zk_read["result"]["structuredContent"]["zeroKnowledge"],
            true
        );
        assert_eq!(
            zk_read["result"]["structuredContent"]["bundle"]["files"][0]["content"],
            "TOP-SECRET-PLAINTEXT-999"
        );

        // Also read via claim code + key
        let zk_claim = bridge
            .handle_message(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "read_zk_paste",
                        "arguments": { "code": zk_claim_code, "key": zk_key }
                    }
                })
                .to_string(),
            )
            .unwrap();
        assert_eq!(
            zk_claim["result"]["structuredContent"]["bundle"]["files"][0]["path"],
            "secrets/token.txt"
        );
    })
    .await
    .unwrap();

    // Clean teardown via Rocket shutdown
    drop(reader);
    shutdown.notify();
    let _ = tokio::time::timeout(Duration::from_secs(3), server_handle).await;
}

fn futures_check_paste(store: &SharedPasteStore, id: &str) -> copypaste::StoredPaste {
    tokio::runtime::Handle::current().block_on(async { store.get_paste(id).await.unwrap() })
}

#[tokio::test]
async fn scoped_ephemeral_tokens_enforce_scopes_and_revocation() {
    let master = "M".repeat(44);
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let rocket = locked_test_rocket(store, &master);

    let client = Client::tracked(rocket).await.expect("client");

    // Unauthenticated token minting is rejected (401)
    assert_eq!(
        client
            .post("/api/tokens")
            .header(ContentType::JSON)
            .body(json!({ "scopes": ["write"] }).to_string())
            .dispatch()
            .await
            .status(),
        Status::Unauthorized
    );

    // Operator mints a read-only scoped token
    let read_tok_resp: Value = client
        .post("/api/tokens")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {master}")))
        .body(json!({ "scopes": ["read"], "ttl_seconds": 900, "label": "reader" }).to_string())
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    let read_tok = read_tok_resp["token"].as_str().unwrap();
    let read_tok_id = read_tok_resp["id"].as_str().unwrap();
    assert!(read_tok.starts_with("cpt_"));

    // Read-only token CANNOT write a paste (403)
    assert_eq!(
        client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .header(Header::new("Authorization", format!("Bearer {read_tok}")))
            .body(json!({ "content": "nope" }).to_string())
            .dispatch()
            .await
            .status(),
        Status::Forbidden
    );

    // Read-only token CANNOT create a channel (403)
    assert_eq!(
        client
            .post("/api/channels")
            .header(ContentType::JSON)
            .header(Header::new("Authorization", format!("Bearer {read_tok}")))
            .body("{}")
            .dispatch()
            .await
            .status(),
        Status::Forbidden
    );

    // Read-only token CANNOT mint another token (403 — no escalation!)
    assert_eq!(
        client
            .post("/api/tokens")
            .header(ContentType::JSON)
            .header(Header::new("Authorization", format!("Bearer {read_tok}")))
            .body(json!({ "scopes": ["write"] }).to_string())
            .dispatch()
            .await
            .status(),
        Status::Forbidden
    );

    // Operator mints a write+channel scoped token
    let agent_tok_resp: Value = client
        .post("/api/tokens")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {master}")))
        .body(
            json!({ "scopes": ["write", "channel"], "ttl_seconds": 900, "label": "writer" })
                .to_string(),
        )
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    let agent_tok = agent_tok_resp["token"].as_str().unwrap();
    let agent_tok_id = agent_tok_resp["id"].as_str().unwrap();

    // Write+channel token CAN create a paste and CAN create a channel
    let created: Value = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {agent_tok}")))
        .body(json!({ "content": "created by scoped token" }).to_string())
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    let paste_id = created["id"].as_str().unwrap();

    let ch_resp = client
        .post("/api/channels")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {agent_tok}")))
        .body("{}")
        .dispatch()
        .await;
    assert_eq!(ch_resp.status(), Status::Ok);

    // Write+channel token CANNOT read via MCP read_paste (lacks read scope)
    let mcp_read_denied: Value = client
        .post("/mcp")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {agent_tok}")))
        .body(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "read_paste", "arguments": { "id": paste_id } }
            })
            .to_string(),
        )
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    assert_eq!(mcp_read_denied["result"]["isError"], true);

    // Read-only token CAN read via MCP read_paste
    let mcp_read_ok: Value = client
        .post("/mcp")
        .header(ContentType::JSON)
        .header(Header::new("Authorization", format!("Bearer {read_tok}")))
        .body(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "read_paste", "arguments": { "id": paste_id } }
            })
            .to_string(),
        )
        .dispatch()
        .await
        .into_json()
        .await
        .unwrap();
    assert_eq!(
        mcp_read_ok["result"]["structuredContent"]["content"],
        "created by scoped token"
    );

    // Locked GET /mcp SSE rejects unauthenticated (401) and accepts valid scoped token (200)
    assert_eq!(
        client
            .get("/mcp")
            .header(Header::new("Accept", "text/event-stream"))
            .dispatch()
            .await
            .status(),
        Status::Unauthorized
    );
    assert_eq!(
        client
            .get("/mcp")
            .header(Header::new("Accept", "text/event-stream"))
            .header(Header::new("Authorization", format!("Bearer {read_tok}")))
            .dispatch()
            .await
            .status(),
        Status::Ok
    );

    // Listing tokens never leaks plaintext token secrets
    let list_body = client
        .get("/api/tokens")
        .header(Header::new("Authorization", format!("Bearer {master}")))
        .dispatch()
        .await
        .into_string()
        .await
        .unwrap();
    assert!(list_body.contains(read_tok_id));
    assert!(list_body.contains(agent_tok_id));
    assert!(!list_body.contains(read_tok));
    assert!(!list_body.contains(agent_tok));

    // Revoking immediately invalidates the token (401)
    assert_eq!(
        client
            .delete(format!("/api/tokens/{agent_tok_id}"))
            .header(Header::new("Authorization", format!("Bearer {master}")))
            .dispatch()
            .await
            .status(),
        Status::Ok
    );
    assert_eq!(
        client
            .post("/api/pastes")
            .header(ContentType::JSON)
            .header(Header::new("Authorization", format!("Bearer {agent_tok}")))
            .body(json!({ "content": "after revoke" }).to_string())
            .dispatch()
            .await
            .status(),
        Status::Unauthorized
    );
}
