use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use copypaste::server::handlers::build_rocket;
use copypaste::server::models::ApiError;
use copypaste::{MemoryPasteStore, SharedPasteStore, StoredContent};
use rocket::http::{ContentType, Header, Status};
use rocket::local::asynchronous::Client;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

async fn rocket_client_with_store(store: SharedPasteStore) -> Client {
    Client::tracked(build_rocket(store))
        .await
        .expect("valid rocket instance")
}

fn sample_zk_envelope() -> String {
    let iv = URL_SAFE_NO_PAD.encode([7u8; 12]);
    let ct = URL_SAFE_NO_PAD.encode([42u8; 32]);
    json!({
        "v": 1,
        "alg": "AES-256-GCM",
        "mode": "fragment",
        "iv": iv,
        "ct": ct
    })
    .to_string()
}

fn sample_zk_passphrase_envelope() -> String {
    let iv = URL_SAFE_NO_PAD.encode([9u8; 12]);
    let salt = URL_SAFE_NO_PAD.encode([11u8; 16]);
    let ct = URL_SAFE_NO_PAD.encode([99u8; 48]);
    json!({
        "v": 1,
        "alg": "AES-256-GCM",
        "mode": "fragment+passphrase",
        "kdf": "PBKDF2-SHA256",
        "iter": 600_000,
        "salt": salt,
        "iv": iv,
        "ct": ct
    })
    .to_string()
}

#[rocket::async_test]
async fn revoke_token_stores_only_sha256_hash_and_kills_all_read_surfaces() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = rocket_client_with_store(store.clone()).await;

    let created_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": "sensitive draft to revoke",
                "format": "plain_text",
                "short_link": true
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(created_res.status(), Status::Ok);
    let created: serde_json::Value =
        serde_json::from_str(&created_res.into_string().await.unwrap()).unwrap();
    let id = created["id"].as_str().unwrap().to_string();
    let revoke_token = created["revokeToken"].as_str().unwrap().to_string();
    assert!(revoke_token.len() >= 43, "256-bit base64url token expected");
    let short_path = created["shortUrl"].as_str().unwrap().to_string();
    let short_id = short_path.trim_start_matches("/p/");

    // Verify stored record holds ONLY SHA-256(revoke_token), never raw token.
    let stored = store.get_paste(&id).await.expect("stored paste");
    let expected_hash = hex::encode(Sha256::digest(revoke_token.as_bytes()));
    assert_eq!(
        stored.metadata.revoke_token_hash.as_deref(),
        Some(expected_hash.as_str())
    );
    assert_ne!(
        stored.metadata.revoke_token_hash.as_deref(),
        Some(revoke_token.as_str())
    );

    // Missing token -> 403
    let missing = client.delete(format!("/api/pastes/{id}")).dispatch().await;
    assert_eq!(missing.status(), Status::Forbidden);

    // Wrong token -> 403
    let wrong = client
        .delete(format!("/api/pastes/{id}"))
        .header(Header::new("X-Revoke-Token", "not-the-right-token"))
        .dispatch()
        .await;
    assert_eq!(wrong.status(), Status::Forbidden);

    // Duplicate token headers -> 400 (fail closed)
    let dup = client
        .delete(format!("/api/pastes/{id}"))
        .header(Header::new("X-Revoke-Token", revoke_token.clone()))
        .header(Header::new("X-Revoke-Token", "second"))
        .dispatch()
        .await;
    assert_eq!(dup.status(), Status::BadRequest);

    // Valid token -> 200 revoked
    let revoked = client
        .delete(format!("/api/pastes/{id}"))
        .header(Header::new("X-Revoke-Token", revoke_token.clone()))
        .dispatch()
        .await;
    assert_eq!(revoked.status(), Status::Ok);
    let revoked_body: serde_json::Value =
        serde_json::from_str(&revoked.into_string().await.unwrap()).unwrap();
    assert_eq!(revoked_body["id"], id);
    assert_eq!(revoked_body["revoked"], true);

    // Second revoke -> 404
    let again = client
        .delete(format!("/api/pastes/{id}"))
        .header(Header::new("X-Revoke-Token", revoke_token))
        .dispatch()
        .await;
    assert_eq!(again.status(), Status::NotFound);

    // All read surfaces (canonical & short alias) must return 404.
    for path in [
        format!("/api/pastes/{id}"),
        format!("/api/pastes/{id}/preview"),
        format!("/p/{id}"),
        format!("/raw/{id}"),
        format!("/api/pastes/{short_id}"),
        format!("/p/{short_id}"),
    ] {
        let res = client.get(&path).dispatch().await;
        assert_eq!(res.status(), Status::NotFound, "GET {path} must be 404");
    }

    let post_read = client
        .post(format!("/api/pastes/{id}/read"))
        .header(ContentType::JSON)
        .body("{}")
        .dispatch()
        .await;
    assert_eq!(post_read.status(), Status::NotFound);

    // MCP read_paste must report not found after revocation.
    let mcp_res = client
        .post("/mcp")
        .header(ContentType::JSON)
        .body(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "read_paste",
                    "arguments": { "id": id }
                }
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(mcp_res.status(), Status::Ok);
    let mcp_json: serde_json::Value =
        serde_json::from_str(&mcp_res.into_string().await.unwrap()).unwrap();
    assert_eq!(mcp_json["result"]["isError"], true);
    assert_eq!(mcp_json["result"]["content"][0]["text"], "Paste not found.");
}

#[rocket::async_test]
async fn post_revoke_endpoint_also_destroys_paste() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = rocket_client_with_store(store).await;

    let created_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": "post revoke check" }).to_string())
        .dispatch()
        .await;
    assert_eq!(created_res.status(), Status::Ok);
    let created: serde_json::Value =
        serde_json::from_str(&created_res.into_string().await.unwrap()).unwrap();
    let id = created["id"].as_str().unwrap();
    let revoke_token = created["revokeToken"].as_str().unwrap().to_string();

    let revoked = client
        .post(format!("/api/pastes/{id}/revoke"))
        .header(Header::new("X-Revoke-Token", revoke_token))
        .dispatch()
        .await;
    assert_eq!(revoked.status(), Status::Ok);

    let after = client
        .get(format!("/api/pastes/{id}/preview"))
        .dispatch()
        .await;
    assert_eq!(after.status(), Status::NotFound);
}

#[rocket::async_test]
async fn zero_knowledge_paste_stores_opaque_ciphertext_forces_generic_format_and_preserves_burn() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = rocket_client_with_store(store.clone()).await;
    let envelope = sample_zk_passphrase_envelope();

    let created_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": envelope,
                "format": "rust",
                "zero_knowledge": true,
                "burn_after_reading": true
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(created_res.status(), Status::Ok);
    let created: serde_json::Value =
        serde_json::from_str(&created_res.into_string().await.unwrap()).unwrap();
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["zeroKnowledge"], true);
    assert!(created["revokeToken"].as_str().is_some());

    // Stored record holds opaque ciphertext, zero_knowledge=true, and generic plain_text format.
    let stored = store.get_paste(id).await.expect("stored zk paste");
    assert!(stored.metadata.is_zero_knowledge);
    assert_eq!(stored.format, copypaste::PasteFormat::PlainText);
    match stored.content {
        StoredContent::Plain { ref text } => assert_eq!(text, &envelope),
        _ => panic!("ZK envelope must not be double-encrypted server-side"),
    }

    // Sending X-Paste-Key on a ZK paste is rejected so keys never traverse the server.
    let with_key = client
        .get(format!("/api/pastes/{id}/preview"))
        .header(Header::new("X-Paste-Key", "should-never-be-sent"))
        .dispatch()
        .await;
    assert_eq!(with_key.status(), Status::BadRequest);
    let err: ApiError = serde_json::from_str(&with_key.into_string().await.unwrap()).unwrap();
    assert_eq!(err.code, "zk_key_forbidden");

    // Preview-safe burn: GET /preview returns 409 read_once with NO ciphertext.
    let preview = client
        .get(format!("/api/pastes/{id}/preview"))
        .dispatch()
        .await;
    assert_eq!(preview.status(), Status::Conflict);
    let preview_body = preview.into_string().await.unwrap();
    assert!(!preview_body.contains(&envelope));
    let preview_err: ApiError = serde_json::from_str(&preview_body).unwrap();
    assert_eq!(preview_err.code, "read_once");

    // Paste still exists until explicit POST /read.
    assert!(store.get_paste(id).await.is_ok());

    // Explicit POST /read returns opaque ciphertext + zeroKnowledge: true and burns the paste.
    let read = client
        .post(format!("/api/pastes/{id}/read"))
        .header(ContentType::JSON)
        .body("{}")
        .dispatch()
        .await;
    assert_eq!(read.status(), Status::Ok);
    let viewed: serde_json::Value =
        serde_json::from_str(&read.into_string().await.unwrap()).unwrap();
    assert_eq!(viewed["zeroKnowledge"], true);
    assert_eq!(viewed["format"], "plain_text");
    assert_eq!(viewed["content"], envelope);
    assert_eq!(viewed["burnAfterReading"], true);

    // Subsequent read returns 404.
    let after_burn = client
        .post(format!("/api/pastes/{id}/read"))
        .header(ContentType::JSON)
        .body("{}")
        .dispatch()
        .await;
    assert_eq!(after_burn.status(), Status::NotFound);
}

#[rocket::async_test]
async fn zero_knowledge_validation_rejects_malformed_or_secret_bearing_envelopes() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let client = rocket_client_with_store(store).await;

    // Plaintext with zero_knowledge: true rejected
    let plain_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": "not an envelope", "zero_knowledge": true }).to_string())
        .dispatch()
        .await;
    assert_eq!(plain_res.status(), Status::BadRequest);

    // Server-side encryption + zero_knowledge rejected
    let both_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({
                "content": sample_zk_envelope(),
                "zero_knowledge": true,
                "encryption": { "algorithm": "aes256_gcm", "key": "server-key" }
            })
            .to_string(),
        )
        .dispatch()
        .await;
    assert_eq!(both_res.status(), Status::BadRequest);

    // Envelope with extra key field rejected (defense-in-depth)
    let leaky_env = json!({
        "v": 1,
        "alg": "AES-256-GCM",
        "mode": "fragment",
        "iv": URL_SAFE_NO_PAD.encode([1u8; 12]),
        "ct": URL_SAFE_NO_PAD.encode([2u8; 32]),
        "key": "leaked-secret"
    })
    .to_string();
    let leaky_res = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(json!({ "content": leaky_env, "zero_knowledge": true }).to_string())
        .dispatch()
        .await;
    assert_eq!(leaky_res.status(), Status::BadRequest);

    // CORS preflight allows X-Revoke-Token and DELETE
    let preflight = client
        .options("/api/pastes/example")
        .header(Header::new("Origin", "https://www.copypaste.fyi"))
        .header(Header::new("Access-Control-Request-Method", "DELETE"))
        .header(Header::new(
            "Access-Control-Request-Headers",
            "X-Revoke-Token",
        ))
        .dispatch()
        .await;
    assert_eq!(preflight.status(), Status::NoContent);
    let headers = preflight
        .headers()
        .get_one("Access-Control-Allow-Headers")
        .unwrap_or_default();
    assert!(headers.contains("X-Revoke-Token"), "{headers}");
}
