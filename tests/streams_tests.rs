use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use copypaste::server::handlers::build_rocket;
use copypaste::{MemoryPasteStore, SharedPasteStore};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as AsyncBufReader};

/// Spawn a real Rocket loopback server bound to an ephemeral port and return its base URL.
async fn spawn_loopback_server() -> (String, rocket::Shutdown) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("pick ephemeral port");
    let port = listener.local_addr().expect("local addr").port();
    drop(listener);

    let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
    let rocket = build_rocket(store);
    let figment = rocket
        .figment()
        .clone()
        .merge(("address", "127.0.0.1"))
        .merge(("port", port))
        .merge(("log_level", "off"));
    let rocket = rocket.configure(figment);
    let ignited = rocket.ignite().await.expect("ignite loopback server");
    let shutdown = ignited.shutdown();
    tokio::spawn(async move {
        let _ = ignited.launch().await;
    });

    // Wait briefly until health endpoint responds.
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    for _ in 0..80 {
        if client
            .get(format!("{base_url}/api/health"))
            .send()
            .await
            .is_ok_and(|resp| resp.status().is_success())
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    (base_url, shutdown)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cli_clip_live_prints_url_before_eof_and_streams_to_sse_client() {
    let (base_url, shutdown) = spawn_loopback_server().await;
    let bin = env!("CARGO_BIN_EXE_copypaste");

    let mut child = Command::new(bin)
        .args([
            "clip",
            "--live",
            "--no-copy",
            "--host",
            &base_url,
            "--title",
            "e2e live pipe",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn copypaste clip --live");

    let mut child_stdin = child.stdin.take().expect("child stdin");
    let child_stderr = child.stderr.take().expect("child stderr");
    let mut stderr_reader = BufReader::new(child_stderr);

    // The CLI must create the stream and print the share URL BEFORE stdin closes.
    let started = Instant::now();
    let mut url_line = String::new();
    let url_read = tokio::task::spawn_blocking(move || {
        stderr_reader
            .read_line(&mut url_line)
            .expect("read live url from stderr");
        (url_line, stderr_reader)
    })
    .await
    .expect("join stderr reader");
    let share_url = url_read.0.trim().to_string();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "URL should print immediately before EOF"
    );
    assert!(
        share_url.starts_with(&format!("{base_url}/s/")),
        "unexpected live share URL: {share_url}"
    );
    let stream_id = share_url
        .rsplit('/')
        .next()
        .expect("stream id segment")
        .to_string();

    // Connect an SSE subscriber over loopback TCP while stdin is still open.
    let addr = base_url.trim_start_matches("http://").to_string();
    let sse_stream_id = stream_id.clone();
    let sse_task = tokio::spawn(async move {
        let mut tcp = tokio::net::TcpStream::connect(&addr)
            .await
            .expect("connect SSE");
        let req = format!(
            "GET /api/streams/{sse_stream_id}/events HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n"
        );
        tcp.write_all(req.as_bytes()).await.expect("write SSE req");
        let mut reader = AsyncBufReader::new(tcp);
        let mut raw = String::new();
        let mut line = String::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        loop {
            line.clear();
            let read = tokio::time::timeout_at(deadline, reader.read_line(&mut line)).await;
            match read {
                Ok(Ok(0)) => break,
                Ok(Ok(_)) => {
                    raw.push_str(&line);
                    if raw.contains("event:done") && raw.contains("\"paste_url\"") {
                        // Read one trailing blank line if available then stop.
                        break;
                    }
                }
                _ => break,
            }
        }
        raw
    });

    // Give the SSE client a brief moment to subscribe before piping timed chunks.
    tokio::time::sleep(Duration::from_millis(120)).await;

    child_stdin
        .write_all(b"chunk-alpha\n")
        .expect("write first chunk");
    child_stdin.flush().expect("flush first chunk");
    tokio::time::sleep(Duration::from_millis(260)).await;

    child_stdin
        .write_all(b"\x1b[32mchunk-beta\x1b[0m\n")
        .expect("write second chunk");
    child_stdin.flush().expect("flush second chunk");
    tokio::time::sleep(Duration::from_millis(260)).await;

    // Close stdin to trigger EOF flush + close + freeze.
    drop(child_stdin);

    let output = tokio::task::spawn_blocking(move || child.wait_with_output())
        .await
        .expect("join child")
        .expect("wait child");
    assert!(
        output.status.success(),
        "copypaste clip --live failed: {:?}",
        output.status
    );

    // Echoed stdout should match what was piped in.
    let echoed = String::from_utf8(output.stdout).expect("utf8 stdout");
    assert_eq!(echoed, "chunk-alpha\n\x1b[32mchunk-beta\x1b[0m\n");

    // SSE client should have received init, live chunks, and done with frozen paste URL.
    let sse_raw = sse_task.await.expect("join sse task");
    assert!(
        sse_raw.contains("text/event-stream"),
        "missing SSE content-type: {sse_raw}"
    );
    assert!(
        sse_raw.contains("no-store"),
        "missing no-store header: {sse_raw}"
    );
    assert!(
        sse_raw.contains("noindex"),
        "missing noindex header: {sse_raw}"
    );
    assert!(
        sse_raw.contains("chunk-alpha"),
        "missing chunk 1: {sse_raw}"
    );
    assert!(sse_raw.contains("chunk-beta"), "missing chunk 2: {sse_raw}");
    assert!(sse_raw.contains("event:done") || sse_raw.contains("event: done"));

    // Snapshot endpoint confirms ended + frozen paste exists and is readable.
    let client = reqwest::Client::new();
    let snap: serde_json::Value = client
        .get(format!("{base_url}/api/streams/{stream_id}"))
        .send()
        .await
        .expect("get snapshot")
        .json()
        .await
        .expect("snapshot json");
    assert_eq!(snap["status"], "ended");
    assert_eq!(snap["content"], "chunk-alpha\n\x1b[32mchunk-beta\x1b[0m\n");
    let paste_id = snap["paste_id"].as_str().expect("frozen paste id");
    let frozen: serde_json::Value = client
        .get(format!("{base_url}/api/pastes/{paste_id}/preview"))
        .send()
        .await
        .expect("get frozen paste")
        .json()
        .await
        .expect("frozen paste json");
    assert_eq!(
        frozen["content"],
        "chunk-alpha\n\x1b[32mchunk-beta\x1b[0m\n"
    );

    shutdown.notify();
}
