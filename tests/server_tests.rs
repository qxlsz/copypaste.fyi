use base64::engine::general_purpose;
use base64::Engine;
use copypaste::server::crypto::{decrypt_content, encrypt_content, DecryptError};
use copypaste::server::handlers::build_rocket;
use copypaste::server::render::format_json;
use copypaste::server::time::current_timestamp;
use copypaste::{
    create_paste_store, AttestationRequirement, EncryptionAlgorithm, MemoryPasteStore, PasteFormat,
    PasteMetadata, SharedPasteStore, StoredContent, StoredPaste,
};
use rocket::http::{ContentType, Status};
use rocket::local::asynchronous::Client;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;

async fn rocket_client() -> Client {
    Client::tracked(build_rocket(
        create_paste_store().expect("paste store should initialize"),
    ))
    .await
    .expect("valid rocket instance")
}

async fn rocket_client_with_store(store: SharedPasteStore) -> Client {
    Client::tracked(build_rocket(store))
        .await
        .expect("valid rocket instance")
}

#[rocket::async_test]
async fn post_plain_text_returns_id() {
    let client = rocket_client().await;
    let payload = json!({
        "content": "plain content",
        "format": "plain_text",
        "retention_minutes": 60
    });

    let response = client
        .post("/")
        .header(ContentType::JSON)
        .body(payload.to_string())
        .dispatch()
        .await;

    assert_eq!(response.status(), Status::Ok);
    let body = response.into_string().await.expect("response body");
    assert!(body.starts_with('/'));

    let get_response = client.get(&body).dispatch().await;
    assert_eq!(get_response.status(), Status::Ok);
    let html = get_response.into_string().await.expect("html body");
    assert!(html.contains("plain content"));
}

#[rocket::async_test]
async fn post_encrypted_requires_key() {
    let client = rocket_client().await;
    let payload = json!({
        "content": "secret text",
        "format": "markdown",
        "retention_minutes": 60,
        "encryption": {
            "algorithm": "aes256_gcm",
            "key": "passphrase"
        }
    });

    let response = client
        .post("/")
        .header(ContentType::JSON)
        .body(payload.to_string())
        .dispatch()
        .await;

    assert_eq!(response.status(), Status::Ok);
    let path = response.into_string().await.expect("body");

    let without_key = client.get(&path).dispatch().await;
    let without_body = without_key.into_string().await.expect("html");
    assert!(without_body.contains("Encryption key"));

    let with_key = client
        .get(format!("{path}?key=passphrase"))
        .dispatch()
        .await;
    let html = with_key.into_string().await.expect("html");
    assert!(html.contains("secret text"));
}

#[rocket::async_test]
async fn raw_endpoint_requires_key_for_encrypted_content() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::default());
    let encrypted = encrypt_content(
        "stealth payload",
        "super-secret",
        EncryptionAlgorithm::Aes256Gcm,
    )
    .await
    .expect("encryption successful");

    let metadata = PasteMetadata::default();
    let paste = StoredPaste {
        content: encrypted,
        format: PasteFormat::PlainText,
        created_at: current_timestamp(),
        expires_at: None,
        burn_after_reading: false,
        bundle: metadata.bundle.clone(),
        bundle_parent: metadata.bundle_parent.clone(),
        bundle_label: metadata.bundle_label.clone(),
        not_before: metadata.not_before,
        not_after: metadata.not_after,
        persistence: metadata.persistence.clone(),
        webhook: metadata.webhook.clone(),
        metadata,
        is_live: false,
        owner_token_hash: None,
    };

    let id = store.create_paste(paste).await.expect("create paste");
    let client = rocket_client_with_store(store.clone()).await;

    let missing_key = client.get(format!("/raw/{id}")).dispatch().await;
    assert_eq!(missing_key.status(), Status::Unauthorized);

    let wrong_key = client.get(format!("/raw/{id}?key=not-it")).dispatch().await;
    assert_eq!(wrong_key.status(), Status::Forbidden);

    let ok = client
        .get(format!("/raw/{id}?key=super-secret"))
        .dispatch()
        .await;
    assert_eq!(ok.status(), Status::Ok);
    let content = ok.into_string().await.expect("body");
    assert_eq!(content, "stealth payload");
}

#[rocket::async_test]
async fn shared_secret_attestation_fails_closed_in_hardened_builder() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::default());
    let secret = "trust-me";
    let mut hasher = Sha256::new();
    hasher.update(secret.as_bytes());
    let digest = hasher.finalize();
    let hash = general_purpose::STANDARD.encode(digest);

    let metadata = PasteMetadata {
        attestation: Some(AttestationRequirement::SharedSecret { hash }),
        ..Default::default()
    };

    let paste = StoredPaste {
        content: StoredContent::Plain {
            text: "attested".into(),
        },
        format: PasteFormat::PlainText,
        created_at: current_timestamp(),
        expires_at: None,
        burn_after_reading: false,
        bundle: metadata.bundle.clone(),
        bundle_parent: metadata.bundle_parent.clone(),
        bundle_label: metadata.bundle_label.clone(),
        not_before: metadata.not_before,
        not_after: metadata.not_after,
        persistence: metadata.persistence.clone(),
        webhook: metadata.webhook.clone(),
        metadata,
        is_live: false,
        owner_token_hash: None,
    };

    let id = store.create_paste(paste).await.expect("create paste");
    let client = rocket_client_with_store(store.clone()).await;

    let response = client.get(format!("/{id}")).dispatch().await;
    assert_eq!(response.status(), Status::ServiceUnavailable);
}

#[rocket::async_test]
async fn encrypt_then_decrypt_roundtrip() {
    let key = "correct horse battery staple";
    let stored = encrypt_content("super secret", key, EncryptionAlgorithm::Aes256Gcm)
        .await
        .expect("encrypt");
    let decrypted = decrypt_content(&stored, Some(key)).expect("decrypt");
    assert_eq!(decrypted, "super secret");
}

#[rocket::async_test]
async fn chacha_roundtrip() {
    let key = "tachyon-vector-2048";
    let stored = encrypt_content("ghost signal", key, EncryptionAlgorithm::ChaCha20Poly1305)
        .await
        .expect("encrypt");
    let decrypted = decrypt_content(&stored, Some(key)).expect("decrypt");
    assert_eq!(decrypted, "ghost signal");
}

#[rocket::async_test]
async fn xchacha_roundtrip() {
    let key = "tachyon-subroutine-7331";
    let stored = encrypt_content("link shell", key, EncryptionAlgorithm::XChaCha20Poly1305)
        .await
        .expect("encrypt");
    let decrypted = decrypt_content(&stored, Some(key)).expect("decrypt");
    assert_eq!(decrypted, "link shell");
}

#[rocket::async_test]
async fn decrypt_requires_key_for_encrypted_content() {
    let stored = encrypt_content(
        "classified",
        "moonbase",
        EncryptionAlgorithm::XChaCha20Poly1305,
    )
    .await
    .expect("encrypt");
    match decrypt_content(&stored, None) {
        Err(DecryptError::MissingKey) => {}
        other => panic!("expected missing key error, got {other:?}"),
    }
}

#[test]
fn format_json_pretty_prints() {
    let result = format_json(r#"{"foo":1,"bar":[true,false]}"#);
    assert!(result.contains('\n'));
    assert!(result.starts_with("<pre><code>"));
    assert!(result.contains("&quot;foo&quot;"));
}

#[rocket::async_test]
async fn time_locked_paste_is_protected() {
    let store: SharedPasteStore = Arc::new(MemoryPasteStore::default());
    let future_unlock = current_timestamp() + 3600;
    let metadata = PasteMetadata {
        not_before: Some(future_unlock),
        ..Default::default()
    };

    let paste = StoredPaste {
        content: StoredContent::Plain {
            text: "sealed".into(),
        },
        format: PasteFormat::PlainText,
        created_at: current_timestamp(),
        expires_at: None,
        burn_after_reading: false,
        bundle: metadata.bundle.clone(),
        bundle_parent: metadata.bundle_parent.clone(),
        bundle_label: metadata.bundle_label.clone(),
        not_before: metadata.not_before,
        not_after: metadata.not_after,
        persistence: metadata.persistence.clone(),
        webhook: metadata.webhook.clone(),
        metadata,
        is_live: false,
        owner_token_hash: None,
    };

    let id = store.create_paste(paste).await.expect("create paste");
    let client = rocket_client_with_store(store.clone()).await;

    let gated = client.get(format!("/{id}")).dispatch().await;
    assert_eq!(gated.status(), Status::Locked);
    let gated_html = gated.into_string().await.expect("html body");
    assert!(gated_html.contains("Time-locked paste"));
    assert!(!gated_html.contains("sealed"));

    let raw = client.get(format!("/raw/{id}")).dispatch().await;
    assert_eq!(raw.status(), Status::Locked);
}

#[rocket::async_test]
async fn bundle_creation_is_disabled() {
    let client = rocket_client().await;
    let payload = json!({
        "content": "parent plain",
        "format": "plain_text",
        "bundle": {
            "children": [
                { "content": "child secret" }
            ]
        }
    });

    let response = client
        .post("/")
        .header(ContentType::JSON)
        .body(payload.to_string())
        .dispatch()
        .await;

    assert_eq!(response.status(), Status::Forbidden);
    let message = response.into_string().await.expect("error body");
    assert!(message.contains("Bundles are disabled"));
}

#[rocket::async_test]
async fn encrypted_bundle_creation_is_still_disabled() {
    let client = rocket_client().await;
    let payload = json!({
        "content": "parent encrypted",
        "format": "plain_text",
        "encryption": {
            "algorithm": "aes256_gcm",
            "key": "bundle-pass"
        },
        "bundle": {
            "children": [
                {
                    "content": "child payload",
                    "label": "child-one"
                }
            ]
        }
    });

    let response = client
        .post("/")
        .header(ContentType::JSON)
        .body(payload.to_string())
        .dispatch()
        .await;

    assert_eq!(response.status(), Status::Forbidden);
    let message = response.into_string().await.expect("error body");
    assert!(message.contains("Bundles are disabled"));
}

#[rocket::async_test]
async fn health_endpoint_responds_quickly() {
    let client = rocket_client().await;
    let response = client.get("/health").dispatch().await;

    assert_eq!(response.status(), Status::Ok);
    let body = response.into_string().await.expect("body");
    assert!(body.contains("\"status\""));
    assert!(body.contains("\"timestamp\""));
}

#[rocket::async_test]
async fn api_health_excludes_internal_service_status() {
    let client = rocket_client().await;
    let response = client.get("/api/health").dispatch().await;

    assert_eq!(response.status(), Status::Ok);
    let body = response.into_string().await.expect("body");
    let value: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(value["status"], "ok");
    assert!(value.get("services").is_none());
    assert!(value.get("commit_message").is_none());
}

#[rocket::async_test]
async fn api_health_does_not_probe_or_disclose_crypto_verifier() {
    let client = rocket_client().await;
    let response = client.get("/api/health").dispatch().await;
    assert_eq!(response.status(), Status::Ok);
    let body = response.into_string().await.expect("body");
    let v: serde_json::Value = serde_json::from_str(&body).expect("valid JSON");
    assert_eq!(v["status"], "ok");
    assert!(v.get("services").is_none());
}

#[rocket::async_test]
async fn workspace_too_long_rejected() {
    let client = rocket_client().await;
    let long_ws = "a".repeat(129);
    let body = serde_json::json!({
        "content": "hello",
        "workspace": long_ws
    });
    let response = client
        .post("/api/pastes")
        .header(rocket::http::ContentType::JSON)
        .body(body.to_string())
        .dispatch()
        .await;
    assert_eq!(response.status(), Status::BadRequest);
}

#[rocket::async_test]
async fn workspace_at_max_length_accepted() {
    let client = rocket_client().await;
    let max_ws = "a".repeat(128);
    let body = serde_json::json!({
        "content": "hello",
        "workspace": max_ws
    });
    let response = client
        .post("/api/pastes")
        .header(rocket::http::ContentType::JSON)
        .body(body.to_string())
        .dispatch()
        .await;
    assert_eq!(response.status(), Status::Ok);
}

#[rocket::async_test]
async fn concurrent_burn_reads_return_at_most_one_body() {
    let client = rocket_client().await;
    let payload = json!({
        "content": "one shot",
        "format": "plain_text",
        "burn_after_reading": true
    });

    let created = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(payload.to_string())
        .dispatch()
        .await;
    assert_eq!(created.status(), Status::Ok);
    let body: serde_json::Value =
        serde_json::from_str(&created.into_string().await.expect("create body")).expect("json");
    let id = body["id"].as_str().expect("id");
    let path = format!("/api/pastes/{id}");

    let (first, second) = tokio::join!(client.get(&path).dispatch(), client.get(&path).dispatch());

    let outcomes = [first, second];
    let ok_count = outcomes
        .iter()
        .filter(|response| response.status() == Status::Ok)
        .count();
    assert_eq!(
        ok_count, 1,
        "exactly one concurrent burn read may return the body"
    );
    for response in outcomes {
        if response.status() != Status::Ok {
            assert_eq!(response.status(), Status::NotFound);
            let body = response.into_string().await.expect("absence body");
            assert!(body.contains("paste_not_found"));
            assert!(!body.contains("one shot"));
            assert!(!body.contains("paste_consumed"));
        }
    }
}

#[rocket::async_test]
async fn previews_and_head_leave_one_deliberate_read_across_aliases() {
    use rocket::http::Header;
    let client = rocket_client_with_store(Arc::new(MemoryPasteStore::new())).await;
    let created = client
        .post("/api/pastes")
        .header(ContentType::JSON)
        .body(
            json!({"content":"private fixture","short_link":true,"burn_after_reading":true,
            "encryption":{"algorithm":"aes256_gcm","key":"fixture-pass"}})
            .to_string(),
        )
        .dispatch()
        .await
        .into_json::<serde_json::Value>()
        .await
        .unwrap();
    let id = created["id"].as_str().unwrap();
    let alias = created["shortUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/p/")
        .unwrap();
    let key = Header::new("X-Paste-Key", "fixture-pass");
    for name in [id, alias] {
        let api = format!("/api/pastes/{name}");
        for path in [
            format!("/{name}"),
            format!("/p/{name}"),
            format!("/raw/{name}"),
            api.clone(),
            format!("{api}/preview"),
        ] {
            let head = client.head(&path).header(key.clone()).dispatch().await;
            assert_eq!(head.status(), Status::NoContent);
            assert_eq!(
                head.headers().get_one("Cache-Control"),
                Some("private, no-store")
            );
            assert!(head
                .headers()
                .get_one("X-Robots-Tag")
                .unwrap()
                .contains("noindex"));
        }
        for path in [format!("/{name}"), format!("/p/{name}")] {
            let view = client
                .get(format!("{path}?read=once"))
                .header(key.clone())
                .dispatch()
                .await;
            assert_eq!(view.status(), Status::Ok);
            let html = view.into_string().await.unwrap();
            assert!(html.contains("Read once"));
            assert!(!html.contains("private fixture") && !html.contains("fixture-pass"));
            assert!(!html.split("</head>").next().unwrap().contains(name));
            let unconfirmed = client
                .post(&path)
                .header(ContentType::Form)
                .body("key=fixture-pass")
                .dispatch()
                .await;
            assert!(unconfirmed
                .into_string()
                .await
                .unwrap()
                .contains("Read once"));
        }
        for request in [
            client.get(format!("{api}/preview")),
            client
                .get(&api)
                .header(Header::new("X-Requested-With", "XMLHttpRequest")),
        ] {
            let response = request.header(key.clone()).dispatch().await;
            assert_eq!(response.status(), Status::Conflict);
            let body = response.into_string().await.unwrap();
            assert!(body.contains("read_once_with_key"));
            assert!(!body.contains(name) && !body.contains("private fixture"));
        }
    }
    let path = format!("/api/pastes/{alias}/read");
    let read = || client.post(&path).header(ContentType::JSON);
    assert_eq!(read().dispatch().await.status(), Status::Unauthorized);
    assert_eq!(
        read()
            .header(Header::new("X-Paste-Key", "wrong"))
            .dispatch()
            .await
            .status(),
        Status::Forbidden
    );
    let opened = read().header(key.clone()).dispatch().await;
    assert_eq!(opened.status(), Status::Ok);
    assert!(opened
        .into_string()
        .await
        .unwrap()
        .contains("private fixture"));
    assert_eq!(
        read().header(key).dispatch().await.status(),
        Status::NotFound
    );
    assert_eq!(
        client.get(format!("/p/{id}")).dispatch().await.status(),
        Status::NotFound
    );
}
