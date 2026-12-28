use httpmock::prelude::*;
use serde_json::json;
use std::process::Command;

fn isolated_cli() -> Command {
    let mut cli = Command::new(env!("CARGO_BIN_EXE_copypaste"));
    cli.env_clear();
    // Keep instrumented child processes writing to the coverage directory.
    if let Some(path) = std::env::var_os("LLVM_PROFILE_FILE") {
        cli.env("LLVM_PROFILE_FILE", path);
    }
    cli
}

#[test]
fn send_reads_host_and_encryption_key_from_env() {
    let server = MockServer::start();
    let mock = server.mock(|when, then| {
        when.method(POST).path("/").json_body_includes(
            json!({ "encryption": { "algorithm": "aes256_gcm", "key": "example-key" } })
                .to_string(),
        );
        then.status(200).body("/p/envKey01");
    });
    let output = isolated_cli()
        .env("COPYPASTE_HOST", server.base_url())
        .env("COPYPASTE_ENCRYPTION_KEY", "example-key")
        .args([
            "send",
            "payload",
            "--encryption-mode",
            "aes256_gcm",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    mock.assert();
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(parsed["key"], "example-key");
    assert_eq!(parsed["headers"]["X-Paste-Key"], "example-key");
    assert_eq!(
        parsed["get"],
        format!("{}/api/pastes/envKey01", server.base_url())
    );
    assert_eq!(parsed["url"], format!("{}/p/envKey01", server.base_url()));
}

#[test]
fn send_host_argument_overrides_environment() {
    let server = MockServer::start();
    let mock = server.mock(|when, then| {
        when.method(POST).path("/");
        then.status(200).body("/p/override");
    });
    let output = isolated_cli()
        .env("COPYPASTE_HOST", "invalid")
        .args(["send", "payload", "--host", &server.base_url()])
        .output()
        .unwrap();
    assert!(output.status.success());
    mock.assert();
}
