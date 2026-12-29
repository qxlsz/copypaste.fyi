use std::io::{self, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use clap::{Parser, Subcommand, ValueEnum};
use copypaste::PasteFormat;
use serde::{Deserialize, Serialize};

const HOST_ENV: &str = "COPYPASTE_HOST";
const DEFAULT_HOST: &str = "http://127.0.0.1:8000";

#[derive(Parser)]
#[command(name = "copypaste", about = "Open-source paste sharing service")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Start the HTTP server
    Serve {
        /// Path to a TOML config file
        #[arg(long)]
        config: Option<String>,
    },
    /// Probe a running server (Docker HEALTHCHECK; exec form, no shell)
    Healthcheck {
        /// Base URL of the copypaste server (defaults to COPYPASTE_HOST or ROCKET_PORT).
        #[arg(long, env = HOST_ENV)]
        host: Option<String>,
    },
    /// Submit text to a copypaste instance and print the resulting URL
    Send(SendArgs),
    /// Read the clipboard (or piped stdin), store it on the server, put the share URL back.
    /// Pass `--live` / `--stream` to pipe real-time terminal output to a live URL.
    Clip(ClipArgs),
    /// Run a local zero-knowledge MCP stdio bridge (for Claude Code, Cursor, Codex, Orca).
    /// Encrypts/decrypts #zk= AES-256-GCM links locally and proxies remote MCP tools.
    Mcp {
        /// Base URL of the copypaste server.
        #[arg(long, env = HOST_ENV, default_value = DEFAULT_HOST)]
        host: String,
        /// Read the write or scoped bearer token from an owner-only file.
        /// Falls back to COPYPASTE_AUTH_TOKEN when set. Never accepted in argv.
        #[arg(long, value_name = "PATH")]
        auth_token_file: Option<PathBuf>,
    },
    /// Config file management
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },
}

#[derive(Subcommand)]
enum ConfigAction {
    /// Print an annotated example config to stdout, or write it to --path
    Init {
        /// Write the generated config to this file instead of stdout
        #[arg(long)]
        path: Option<String>,
    },
}

/// Arguments for the `clip` subcommand.
#[derive(Parser, Debug)]
struct ClipArgs {
    /// Base URL of the copypaste server.
    #[arg(long, env = HOST_ENV, default_value = DEFAULT_HOST)]
    host: String,

    /// Stream piped stdin live to a real-time URL before EOF.
    #[arg(long, alias = "stream")]
    live: bool,

    /// Copy the shareable URL to the OS clipboard (warn if unavailable).
    #[arg(long, default_value_t = false)]
    copy: bool,

    /// Skip copying the shareable URL to the OS clipboard.
    #[arg(long, conflicts_with = "copy")]
    no_copy: bool,

    /// Do not echo live stdin chunks through to stdout.
    #[arg(long)]
    quiet: bool,

    /// Optional title displayed on the live stream viewer.
    #[arg(long)]
    title: Option<String>,

    /// Stream or paste TTL, e.g. 5m, 30m, 2h (default 30m for live streams).
    #[arg(long)]
    ttl: Option<String>,

    /// Keep the closed stream read-only until TTL instead of freezing to a paste.
    #[arg(long)]
    no_freeze: bool,

    /// Read the write bearer token from an owner-only file. If omitted,
    /// COPYPASTE_AUTH_TOKEN is used when set. Tokens are never accepted in argv.
    #[arg(long, value_name = "PATH")]
    auth_token_file: Option<PathBuf>,

    /// Emit machine-readable JSON metadata to stderr (never includes write_token).
    #[arg(long)]
    json: bool,
}

/// Arguments for the `send` subcommand.
#[derive(Parser, Debug)]
struct SendArgs {
    /// Text to paste. When omitted, reads from piped stdin.
    #[arg(conflicts_with = "stdin")]
    text: Option<String>,

    /// Read input from stdin (explicit; piped stdin is auto-detected).
    #[arg(long)]
    stdin: bool,

    /// Read the OS clipboard (pbpaste / wl-paste / xclip / Get-Clipboard).
    #[arg(long, conflicts_with_all = ["text", "stdin"])]
    clipboard: bool,

    /// Base URL of the copypaste server (e.g. http://127.0.0.1:8000).
    #[arg(long, env = HOST_ENV, default_value = DEFAULT_HOST)]
    host: String,

    /// Read the write bearer token from an owner-only file. If omitted,
    /// COPYPASTE_AUTH_TOKEN is used when set. Tokens are never accepted in argv.
    #[arg(long, value_name = "PATH")]
    auth_token_file: Option<PathBuf>,

    /// Output rendering format.
    #[arg(long, value_enum, default_value_t = PasteFormat::PlainText)]
    format: PasteFormat,

    /// TTL for the paste, e.g. 5m, 2h, 7d, 1w. Overrides --retention.
    #[arg(long, conflicts_with = "retention")]
    ttl: Option<String>,

    /// Retention window in minutes (0 = host default). Use --ttl for human-friendly units.
    #[arg(long, default_value_t = 0)]
    retention: u64,

    /// Encryption algorithm to use for this paste.
    #[arg(long, value_enum, default_value_t = CliEncryption::None)]
    encryption_mode: CliEncryption,

    /// Read the encryption key from an owner-only file. If omitted,
    /// COPYPASTE_ENCRYPTION_KEY is used. Keys are never accepted in argv.
    #[arg(long, value_name = "PATH")]
    encryption_key_file: Option<PathBuf>,

    /// Request best-effort deletion after a successful view.
    #[arg(long, alias = "burn")]
    burn_after_reading: bool,

    /// Print a JSON receipt (url, id, and tokens). For agents.
    #[arg(long)]
    json: bool,

    /// Agent-to-agent: encrypt with AES-256-GCM if unset, print JSON tokens.
    /// A human opening the URL without the key cannot read the body.
    #[arg(long, alias = "encode")]
    agent: bool,
}

#[derive(ValueEnum, Clone, Debug, PartialEq, Eq, Default)]
enum CliEncryption {
    #[value(name = "none")]
    #[default]
    None,
    #[value(name = "aes256_gcm")]
    Aes256Gcm,
    #[value(name = "chacha20_poly1305")]
    ChaCha20Poly1305,
    #[value(name = "xchacha20_poly1305")]
    XChaCha20Poly1305,
}

#[derive(Serialize)]
struct EncryptionPayload<'a> {
    algorithm: &'static str,
    key: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
struct PastePayload<'a> {
    content: &'a str,
    format: PasteFormat,
    #[serde(skip_serializing_if = "Option::is_none")]
    retention_minutes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    encryption: Option<EncryptionPayload<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    burn_after_reading: Option<bool>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    env_logger::init();

    let cli = Cli::parse();

    match cli.command {
        Command::Serve { config } => {
            use copypaste::server::{config::Config, handlers};

            let config = Config::load(config.as_deref()).map_err(|e| format!("{e}"))?;
            config.bridge_to_env();

            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?
                .block_on(handlers::launch())
        }
        Command::Healthcheck { host } => {
            let resolved = resolve_healthcheck_host(host);
            execute_healthcheck(&resolved)?;
            Ok(())
        }
        Command::Clip(args) => {
            if args.live {
                execute_live_clip(args)?;
            } else {
                let url = execute_clip(args)?;
                if io::stdout().is_terminal() {
                    println!("Clipboard now holds {url}");
                } else {
                    println!("{url}");
                }
            }
            Ok(())
        }
        Command::Mcp {
            host,
            auth_token_file,
        } => {
            let base_url = validated_base_url(&host)?;
            let auth_token = load_secret(
                auth_token_file.as_deref(),
                "COPYPASTE_AUTH_TOKEN",
                "Auth token",
                4096,
            )?;
            let bridge = copypaste::mcp_bridge::McpBridge::new(base_url, auth_token)?;
            let stdin = io::stdin();
            let stdout = io::stdout();
            bridge.serve_stdio(stdin.lock(), stdout.lock())?;
            Ok(())
        }
        Command::Send(args) => {
            let machine = args.json || args.agent;
            let receipt = execute_send_receipt(args)?;
            if machine {
                println!("{}", receipt.to_json()?);
            } else if io::stdout().is_terminal() {
                println!("Paste link: {}", receipt.url);
            } else {
                println!("{}", receipt.url);
            }
            Ok(())
        }
        Command::Config { action } => match action {
            ConfigAction::Init { path } => {
                let content = copypaste::server::config::EXAMPLE_CONFIG;
                match path {
                    Some(p) => {
                        std::fs::write(&p, content)?;
                        println!("Config written to {p}");
                    }
                    None => print!("{content}"),
                }
                Ok(())
            }
        },
    }
}

fn parse_ttl(s: &str) -> io::Result<u64> {
    let s = s.trim();
    if let Ok(n) = s.parse::<u64>() {
        return Ok(n);
    }
    let (value, mult) = if let Some(rest) = s.strip_suffix('m') {
        (rest, 1u64)
    } else if let Some(rest) = s.strip_suffix('h') {
        (rest, 60u64)
    } else if let Some(rest) = s.strip_suffix('d') {
        (rest, 60u64 * 24)
    } else if let Some(rest) = s.strip_suffix('w') {
        (rest, 60u64 * 24 * 7)
    } else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Invalid TTL '{s}'. Use e.g. 5m, 2h, 7d, 1w or a raw number of minutes."),
        ));
    };
    value
        .trim()
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(mult))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Invalid TTL '{s}'. Use e.g. 5m, 2h, 7d, 1w or a raw number of minutes."),
            )
        })
}

fn load_secret(
    path: Option<&Path>,
    environment_name: &str,
    label: &str,
    maximum_bytes: usize,
) -> io::Result<Option<String>> {
    let token = if let Some(path) = path {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        // Open exactly once, refusing symlinks on Unix, then validate and read
        // through the same descriptor to avoid path replacement races.
        let file = options.open(path)?;
        let metadata = file.metadata()?;
        if !metadata.file_type().is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{label} path must be a regular file."),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "{label} file must not be accessible by group or other users (mode 0600)."
                    ),
                ));
            }
        }
        if metadata.len() > maximum_bytes as u64 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{label} file is too large."),
            ));
        }
        let mut value = String::new();
        file.take(maximum_bytes as u64 + 1)
            .read_to_string(&mut value)?;
        if value.len() > maximum_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{label} file is too large."),
            ));
        }
        Some(value)
    } else {
        std::env::var(environment_name).ok()
    };

    token
        .map(|value| {
            let value = value.trim().to_owned();
            if value.is_empty()
                || value.len() > maximum_bytes
                || value.bytes().any(|byte| matches!(byte, b'\r' | b'\n'))
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!(
                        "{label} must be a single non-empty value no larger than {maximum_bytes} bytes."
                    ),
                ));
            }
            Ok(value)
        })
        .transpose()
}

fn validated_base_url(host: &str) -> io::Result<reqwest::Url> {
    let mut url = reqwest::Url::parse(host.trim())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "--host must be a valid URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "--host must be an http(s) origin without credentials, query, or fragment",
        ));
    }
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        None => false,
    };
    if url.scheme() == "http" && !loopback {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Remote --host URLs must use HTTPS; plain HTTP is allowed only for loopback development.",
        ));
    }
    let normalized_path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&normalized_path);
    Ok(url)
}

fn resolve_healthcheck_host(explicit: Option<String>) -> String {
    if let Some(host) = explicit
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return host;
    }
    if let Ok(port_raw) = std::env::var("ROCKET_PORT") {
        if let Ok(port) = port_raw.trim().parse::<u16>() {
            if port > 0 {
                return format!("http://127.0.0.1:{port}");
            }
        }
    }
    DEFAULT_HOST.to_string()
}

fn execute_healthcheck(host: &str) -> io::Result<()> {
    let base_url = validated_base_url(host)?;
    let url = base_url
        .join("/api/health")
        .map_err(|_| io::Error::other("Invalid healthcheck URL."))?;
    if url.origin() != base_url.origin() {
        return Err(io::Error::other("Healthcheck URL left the request origin."));
    }

    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(io::Error::other)?;
    let response = client.get(url).send().map_err(io::Error::other)?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "Healthcheck failed with status: {}",
            response.status()
        )))
    }
}

fn write_os_clipboard(text: &str) -> io::Result<()> {
    let candidates: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else if cfg!(target_os = "windows") {
        &[("clip", &[])]
    } else {
        &[("wl-copy", &[]), ("xclip", &["-selection", "clipboard"])]
    };

    let mut last_error = String::from("clipboard tool not found");
    for (command, args) in candidates {
        let mut child = match std::process::Command::new(command)
            .args(*args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
        {
            Ok(child) => child,
            Err(error) => {
                last_error = format!("{command}: {error}");
                continue;
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            stdin.write_all(text.as_bytes())?;
        }
        let output = child.wait_with_output()?;
        if output.status.success() {
            return Ok(());
        }
        last_error = format!(
            "{command} failed ({})",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Err(io::Error::other(last_error))
}

fn execute_clip(args: ClipArgs) -> io::Result<String> {
    let from_pipe = !io::stdin().is_terminal();
    let send_args = SendArgs {
        text: None,
        stdin: from_pipe,
        clipboard: !from_pipe,
        host: args.host,
        auth_token_file: args.auth_token_file,
        format: PasteFormat::PlainText,
        ttl: args.ttl,
        retention: 0,
        encryption_mode: CliEncryption::None,
        encryption_key_file: None,
        burn_after_reading: false,
        json: false,
        agent: false,
    };
    let url = execute_send_receipt(send_args)?.url;
    if !args.no_copy {
        if let Err(err) = write_os_clipboard(&url) {
            if args.copy || !from_pipe {
                return Err(err);
            }
        }
    }
    Ok(url)
}

#[derive(Deserialize)]
struct LiveCreateResponse {
    id: String,
    view_url: String,
    write_token: String,
    expires_at: i64,
}

#[derive(Deserialize)]
struct LiveCloseResponse {
    #[serde(default)]
    paste_url: Option<String>,
}

const LIVE_FLUSH_INTERVAL: Duration = Duration::from_millis(150);
const LIVE_FLUSH_BYTES: usize = 8_192;
const LIVE_MAX_APPEND_BYTES: usize = 32_768;

fn parse_stream_ttl_seconds(ttl: Option<&str>) -> io::Result<Option<u64>> {
    let Some(raw) = ttl else {
        return Ok(None);
    };
    let minutes = parse_ttl(raw)?;
    if minutes == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Stream --ttl must be at least 1m.",
        ));
    }
    minutes
        .checked_mul(60)
        .map(Some)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Stream --ttl is too large."))
}

fn split_utf8_prefix(buf: &str, max_bytes: usize) -> (&str, &str) {
    if buf.len() <= max_bytes {
        return (buf, "");
    }
    let mut split_at = max_bytes;
    while split_at > 0 && !buf.is_char_boundary(split_at) {
        split_at -= 1;
    }
    if split_at == 0 {
        let first_len = buf.chars().next().map(char::len_utf8).unwrap_or(0);
        return (&buf[..first_len], &buf[first_len..]);
    }
    (&buf[..split_at], &buf[split_at..])
}

async fn flush_live_buffer(
    client: &reqwest::Client,
    append_url: &reqwest::Url,
    write_token: &str,
    pending: &mut String,
) -> io::Result<()> {
    while !pending.is_empty() {
        let (head, rest) = split_utf8_prefix(pending, LIVE_MAX_APPEND_BYTES);
        let chunk = head.to_owned();
        let remaining = rest.to_owned();
        let response = client
            .post(append_url.clone())
            .header("X-Stream-Token", write_token)
            .json(&serde_json::json!({ "chunk": chunk }))
            .send()
            .await
            .map_err(io::Error::other)?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "Live append failed with status: {}",
                response.status()
            )));
        }
        *pending = remaining;
    }
    Ok(())
}

fn execute_live_clip(args: ClipArgs) -> io::Result<()> {
    let base_url = validated_base_url(&args.host)?;
    let auth_token = load_secret(
        args.auth_token_file.as_deref(),
        "COPYPASTE_AUTH_TOKEN",
        "Auth token",
        4096,
    )?;
    let ttl_seconds = parse_stream_ttl_seconds(args.ttl.as_deref())?;
    let freeze_on_close = !args.no_freeze;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;

    runtime.block_on(async move {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(io::Error::other)?;

        let create_url = base_url
            .join("/api/streams")
            .map_err(|_| io::Error::other("Invalid stream creation URL."))?;
        if create_url.origin() != base_url.origin() {
            return Err(io::Error::other("Stream URL left the request origin."));
        }

        let mut create_body = serde_json::Map::new();
        create_body.insert("freeze_on_close".into(), serde_json::json!(freeze_on_close));
        if let Some(title) = args.title.as_deref() {
            create_body.insert("title".into(), serde_json::json!(title));
        }
        if let Some(ttl) = ttl_seconds {
            create_body.insert("ttl_seconds".into(), serde_json::json!(ttl));
        }

        let mut request = client.post(create_url).json(&create_body);
        if let Some(token) = auth_token.as_deref() {
            request = request.header("X-CopyPaste-Write-Token", token);
        }
        let response = request.send().await.map_err(io::Error::other)?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "Failed to create live stream (status {})",
                response.status()
            )));
        }
        let created: LiveCreateResponse = response.json().await.map_err(io::Error::other)?;

        let share_url = base_url
            .join(&created.view_url)
            .map_err(|_| io::Error::other("Server returned an invalid stream view URL."))?;
        if share_url.origin() != base_url.origin()
            || share_url.as_str().contains(&created.write_token)
        {
            return Err(io::Error::other(
                "Server returned an unsafe stream view URL.",
            ));
        }

        let share_url_str = share_url.to_string();
        if args.json {
            let line = serde_json::json!({
                "copypaste": 1,
                "live": true,
                "id": created.id,
                "url": share_url_str,
                "expires_at": created.expires_at,
            });
            eprintln!("{line}");
        } else {
            eprintln!("{share_url_str}");
        }
        let _ = io::stderr().flush();

        if !args.no_copy {
            if let Err(err) = write_os_clipboard(&share_url_str) {
                if args.copy {
                    eprintln!("Warning: could not copy live URL to clipboard ({err})");
                }
            }
        }

        let append_url = base_url
            .join(&format!("/api/streams/{}/append", created.id))
            .map_err(|_| io::Error::other("Invalid stream append URL."))?;
        let close_url = base_url
            .join(&format!("/api/streams/{}/close", created.id))
            .map_err(|_| io::Error::other("Invalid stream close URL."))?;

        // Read stdin on a dedicated blocking thread so SIGINT and flush timers
        // remain responsive while stdin is waiting for upstream command output.
        let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(64);
        std::thread::spawn(move || {
            let mut stdin = io::stdin();
            let mut buf = [0u8; 4096];
            let mut carry: Vec<u8> = Vec::new();
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) => {
                        if !carry.is_empty() {
                            let tail = String::from_utf8_lossy(&carry).into_owned();
                            let _ = tx.blocking_send(tail);
                        }
                        break;
                    }
                    Ok(n) => {
                        carry.extend_from_slice(&buf[..n]);
                        let text = match std::str::from_utf8(&carry) {
                            Ok(valid) => {
                                let out = valid.to_owned();
                                carry.clear();
                                out
                            }
                            Err(err) => {
                                let valid_up_to = err.valid_up_to();
                                let mut out = String::new();
                                if valid_up_to > 0 {
                                    out.push_str(
                                        std::str::from_utf8(&carry[..valid_up_to])
                                            .unwrap_or_default(),
                                    );
                                }
                                if let Some(invalid_len) = err.error_len() {
                                    out.push('\u{FFFD}');
                                    carry.drain(..valid_up_to + invalid_len);
                                } else {
                                    carry.drain(..valid_up_to);
                                }
                                out
                            }
                        };
                        if !text.is_empty() && tx.blocking_send(text).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let mut pending = String::new();
        let mut stdout = io::stdout();
        let mut flush_tick = tokio::time::interval(LIVE_FLUSH_INTERVAL);
        flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        flush_tick.tick().await;

        let ctrl_c = tokio::signal::ctrl_c();
        tokio::pin!(ctrl_c);

        let mut stream_err: Option<io::Error> = None;

        loop {
            tokio::select! {
                _ = &mut ctrl_c => {
                    break;
                }
                _ = flush_tick.tick() => {
                    if !pending.is_empty() {
                        if let Err(err) = flush_live_buffer(&client, &append_url, &created.write_token, &mut pending).await {
                            stream_err = Some(err);
                            break;
                        }
                    }
                }
                maybe_chunk = rx.recv() => {
                    match maybe_chunk {
                        Some(chunk) => {
                            if !args.quiet {
                                let _ = stdout.write_all(chunk.as_bytes());
                                let _ = stdout.flush();
                            }
                            // Strip NUL bytes defensively so binary noise never breaks UTF-8 JSON streaming.
                            let clean = if chunk.contains('\0') {
                                chunk.replace('\0', "\u{FFFD}")
                            } else {
                                chunk
                            };
                            pending.push_str(&clean);
                            if pending.len() >= LIVE_FLUSH_BYTES {
                                if let Err(err) = flush_live_buffer(&client, &append_url, &created.write_token, &mut pending).await {
                                    stream_err = Some(err);
                                    break;
                                }
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        if stream_err.is_none() && !pending.is_empty() {
            if let Err(err) =
                flush_live_buffer(&client, &append_url, &created.write_token, &mut pending).await
            {
                stream_err = Some(err);
            }
        }

        // Always attempt to close & freeze cleanly on EOF or SIGINT.
        if let Ok(close_resp) = client
            .post(close_url)
            .header("X-Stream-Token", &created.write_token)
            .json(&serde_json::json!({ "freeze": freeze_on_close }))
            .send()
            .await
        {
            if close_resp.status().is_success() {
                if let Ok(closed) = close_resp.json::<LiveCloseResponse>().await {
                    if let Some(paste_path) = closed.paste_url {
                        if let Ok(frozen_url) = base_url.join(&paste_path) {
                            if frozen_url.origin() == base_url.origin() {
                                if args.json {
                                    eprintln!(
                                        "{}",
                                        serde_json::json!({
                                            "copypaste": 1,
                                            "live": false,
                                            "id": created.id,
                                            "frozen_url": frozen_url.to_string(),
                                        })
                                    );
                                } else if io::stderr().is_terminal() {
                                    eprintln!("Frozen paste: {frozen_url}");
                                }
                            }
                        }
                    }
                }
            }
        }

        match stream_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    })
}

fn read_os_clipboard() -> io::Result<String> {
    let candidates: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbpaste", &[])]
    } else if cfg!(target_os = "windows") {
        &[("powershell", &["-NoProfile", "-Command", "Get-Clipboard"])]
    } else {
        &[
            ("wl-paste", &["--no-newline"]),
            ("xclip", &["-selection", "clipboard", "-o"]),
        ]
    };

    let mut last_error = String::from("clipboard tool not found");
    for (command, args) in candidates {
        match std::process::Command::new(command).args(*args).output() {
            Ok(output) if output.status.success() => {
                return String::from_utf8(output.stdout)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
            }
            Ok(output) => {
                last_error = format!(
                    "{command} failed ({})",
                    String::from_utf8_lossy(&output.stderr).trim()
                );
            }
            Err(error) => last_error = format!("{command}: {error}"),
        }
    }
    Err(io::Error::new(io::ErrorKind::NotFound, last_error))
}

fn generate_agent_key() -> String {
    use rand::rngs::SysRng;
    use rand::TryRng;
    let mut bytes = [0u8; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS randomness unavailable");
    data_encoding::BASE64URL_NOPAD.encode(&bytes)
}

#[derive(Debug, Serialize)]
struct SendReceipt {
    url: String,
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    algorithm: Option<String>,
}

fn api_read_url(share_url: &str, id: &str) -> String {
    let share_url = share_url.trim_end_matches('/');
    let id = id.trim_end_matches('/');
    if let Some(idx) = share_url.rfind("/p/") {
        let prefix = &share_url[..idx];
        return format!("{prefix}/api/pastes/{id}");
    }
    let suffix = format!("/{id}");
    if let Some(prefix) = share_url.strip_suffix(suffix.as_str()) {
        format!("{prefix}/api/pastes/{id}")
    } else {
        share_url.to_string()
    }
}

impl SendReceipt {
    fn to_json(&self) -> io::Result<String> {
        let get = api_read_url(&self.url, &self.id);
        let mut headers = serde_json::Map::new();
        if let Some(key) = &self.key {
            headers.insert(
                "X-Paste-Key".to_string(),
                serde_json::Value::String(key.clone()),
            );
        }
        let mut body = serde_json::Map::new();
        body.insert("copypaste".into(), serde_json::json!(1));
        body.insert("url".into(), serde_json::Value::String(self.url.clone()));
        body.insert("id".into(), serde_json::Value::String(self.id.clone()));
        body.insert("get".into(), serde_json::Value::String(get));
        if let Some(algorithm) = &self.algorithm {
            body.insert(
                "algorithm".into(),
                serde_json::Value::String(algorithm.clone()),
            );
        }
        if let Some(key) = &self.key {
            body.insert("key".into(), serde_json::Value::String(key.clone()));
        }
        if !headers.is_empty() {
            body.insert("headers".into(), serde_json::Value::Object(headers));
        }
        serde_json::to_string(&body).map_err(io::Error::other)
    }
}

fn paste_id_from_url(url: &str) -> String {
    url.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("paste")
        .to_string()
}

#[cfg(test)]
fn execute_send(args: SendArgs) -> io::Result<String> {
    Ok(execute_send_receipt(args)?.url)
}

fn execute_send_receipt(args: SendArgs) -> io::Result<SendReceipt> {
    let SendArgs {
        text,
        stdin,
        clipboard,
        host,
        auth_token_file,
        format,
        ttl,
        retention,
        mut encryption_mode,
        encryption_key_file,
        burn_after_reading,
        json: _,
        agent,
    } = args;

    let content = if let Some(t) = text {
        t
    } else if clipboard {
        read_os_clipboard()?.trim().to_owned()
    } else if stdin || !io::stdin().is_terminal() {
        let mut buffer = String::new();
        io::stdin().read_to_string(&mut buffer)?;
        buffer.trim().to_owned()
    } else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "No input provided. Pass text as an argument, --clipboard, or pipe stdin.",
        ));
    };

    if content.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "No input provided.",
        ));
    }

    let minutes = ttl
        .as_deref()
        .map(parse_ttl)
        .transpose()?
        .unwrap_or(retention);
    let retention_minutes = (minutes != 0).then_some(minutes);

    let mut encryption_key = load_secret(
        encryption_key_file.as_deref(),
        "COPYPASTE_ENCRYPTION_KEY",
        "Encryption key",
        1024,
    )?;
    if agent && encryption_mode == CliEncryption::None {
        encryption_mode = CliEncryption::Aes256Gcm;
    }
    if agent && encryption_key.is_none() {
        encryption_key = Some(generate_agent_key());
    }
    let algorithm = match encryption_mode {
        CliEncryption::None => None,
        CliEncryption::Aes256Gcm => Some("aes256_gcm"),
        CliEncryption::ChaCha20Poly1305 => Some("chacha20_poly1305"),
        CliEncryption::XChaCha20Poly1305 => Some("xchacha20_poly1305"),
    };
    let encryption = if let Some(algorithm) = algorithm {
        let key = encryption_key.as_deref().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("--encryption-key-file or COPYPASTE_ENCRYPTION_KEY must be supplied when using --encryption-mode {algorithm}"),
            )
        })?;
        Some(EncryptionPayload { algorithm, key })
    } else {
        None
    };

    let payload = PastePayload {
        content: &content,
        format,
        retention_minutes,
        encryption,
        burn_after_reading: if burn_after_reading { Some(true) } else { None },
    };

    let base_url = validated_base_url(&host)?;
    let auth_token = load_secret(
        auth_token_file.as_deref(),
        "COPYPASTE_AUTH_TOKEN",
        "Auth token",
        4096,
    )?;
    let client = reqwest::blocking::Client::builder()
        // Paste bodies and write credentials must never be replayed to a
        // redirect target. Operators must configure the final HTTPS origin.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(io::Error::other)?;

    let mut request = client.post(base_url.clone()).json(&payload);
    if let Some(token) = auth_token.as_deref() {
        request = request.header("X-CopyPaste-Write-Token", token);
    }
    let response = request.send().map_err(io::Error::other)?;

    if !response.status().is_success() {
        return Err(io::Error::other(format!(
            "Request failed with status: {}",
            response.status()
        )));
    }

    const MAX_RESPONSE_BYTES: u64 = 4096;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES)
    {
        return Err(io::Error::other("Server response is too large."));
    }
    let mut path = String::new();
    response
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_string(&mut path)
        .map_err(io::Error::other)?;
    if path.len() as u64 > MAX_RESPONSE_BYTES {
        return Err(io::Error::other("Server response is too large."));
    }
    let path = path.trim();

    if path.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Server returned an empty response.",
        ));
    }

    let returned = base_url
        .join(path)
        .map_err(|_| io::Error::other("Server returned an invalid paste URL."))?;
    if !matches!(returned.scheme(), "http" | "https")
        || !returned.username().is_empty()
        || returned.password().is_some()
        || returned.origin() != base_url.origin()
    {
        return Err(io::Error::other(
            "Server returned a paste URL on an unexpected origin.",
        ));
    }
    if returned.query().is_some() || returned.fragment().is_some() {
        return Err(io::Error::other("Unexpected paste URL query or fragment."));
    }
    let full_url = returned.to_string();

    Ok(SendReceipt {
        id: paste_id_from_url(&full_url),
        url: full_url,
        key: payload
            .encryption
            .as_ref()
            .map(|payload| payload.key.to_string()),
        algorithm: payload
            .encryption
            .as_ref()
            .map(|payload| payload.algorithm.to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use httpmock::prelude::*;
    use serde_json::json;
    use std::io::Write;

    fn write_owner_only_secret_file(token: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("copypaste-token-{}", nanoid::nanoid!()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        let mut file = options.open(&path).expect("create token file");
        file.write_all(token.as_bytes()).expect("write token file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .expect("restrict token file");
        }
        path
    }

    #[test]
    fn send_submits_plain_text_and_returns_url() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/").json_body_includes(
                json!({ "content": "hello", "format": "plain_text" }).to_string(),
            );
            then.status(200).body("/paste/abc123");
        });

        let base = server.base_url();
        let args = SendArgs::parse_from(["copypaste-send", "hello", "--host", base.as_str()]);
        let url = execute_send(args).expect("url");
        assert_eq!(url, format!("{base}/paste/abc123"));
        mock.assert();
    }

    #[test]
    fn send_reads_auth_token_from_owner_only_file() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST)
                .path("/")
                .header("x-copypaste-write-token", "operator-issued-token");
            then.status(200).body("/paste/authorized");
        });
        let token_file = write_owner_only_secret_file("operator-issued-token\n");

        let base = server.base_url();
        let args = SendArgs::parse_from([
            "copypaste-send",
            "hello",
            "--host",
            base.as_str(),
            "--auth-token-file",
            token_file.to_str().expect("utf-8 token path"),
        ]);
        let url = execute_send(args).expect("authorized send");
        std::fs::remove_file(token_file).expect("remove token file");

        assert_eq!(url, format!("{base}/paste/authorized"));
        assert!(!url.contains("operator-issued-token"));
        mock.assert();
    }

    #[test]
    fn send_does_not_follow_redirects_with_paste_or_token() {
        let server = MockServer::start();
        let base = server.base_url();
        let redirected_url = format!("{base}/capture");
        let redirect = server.mock(|when, then| {
            when.method(POST)
                .path("/")
                .header("x-copypaste-write-token", "no-redirect-token");
            then.status(307).header("Location", redirected_url.as_str());
        });
        let capture = server.mock(|when, then| {
            when.method(POST).path("/capture");
            then.status(200).body("/paste/leaked");
        });
        let token_file = write_owner_only_secret_file("no-redirect-token");

        let args = SendArgs::parse_from([
            "copypaste-send",
            "sensitive body",
            "--host",
            base.as_str(),
            "--auth-token-file",
            token_file.to_str().expect("utf-8 token path"),
        ]);
        let error = execute_send(args).expect_err("redirect must not be followed");
        std::fs::remove_file(token_file).expect("remove token file");

        assert!(error.to_string().contains("307"));
        redirect.assert();
        assert_eq!(capture.calls(), 0);
    }

    #[test]
    fn send_keeps_encryption_key_out_of_url() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/").json_body_includes(
                json!({ "encryption": { "algorithm": "aes256_gcm" } }).to_string(),
            );
            then.status(200).body("/secret");
        });

        let base = server.base_url();
        let key_file = write_owner_only_secret_file("super key");
        let args = SendArgs::parse_from([
            "copypaste-send",
            "payload",
            "--host",
            base.as_str(),
            "--encryption-mode",
            "aes256_gcm",
            "--encryption-key-file",
            key_file.to_str().expect("utf-8 key path"),
        ]);
        let url = execute_send(args).expect("url");
        std::fs::remove_file(key_file).expect("remove key file");
        assert_eq!(url, format!("{base}/secret"));
        assert!(!url.contains("super"));
        mock.assert();
    }

    #[test]
    fn send_requires_key_for_encryption() {
        let args = SendArgs::parse_from([
            "copypaste-send",
            "payload",
            "--encryption-mode",
            "aes256_gcm",
        ]);
        let err = execute_send(args).expect_err("missing key should fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(err
            .to_string()
            .contains("--encryption-key-file or COPYPASTE_ENCRYPTION_KEY"));
    }

    #[test]
    fn send_rejects_remote_plain_http() {
        let args =
            SendArgs::parse_from(["copypaste-send", "payload", "--host", "http://example.com"]);
        let error = execute_send(args).expect_err("remote HTTP must fail before sending");
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
        assert!(error.to_string().contains("must use HTTPS"));
    }

    #[test]
    fn send_rejects_network_path_response_on_another_origin() {
        let server = MockServer::start();
        let response = server.mock(|when, then| {
            when.method(POST).path("/");
            then.status(200).body("//evil.example/paste");
        });
        let base = server.base_url();
        let args = SendArgs::parse_from(["copypaste-send", "payload", "--host", base.as_str()]);

        let error = execute_send(args).expect_err("cross-origin result must fail");
        assert!(error.to_string().contains("unexpected origin"));
        response.assert();
    }

    #[cfg(unix)]
    #[test]
    fn secret_file_symlinks_are_rejected() {
        use std::os::unix::fs::symlink;

        let target = write_owner_only_secret_file("secret-token");
        let link = std::env::temp_dir().join(format!("copypaste-token-link-{}", nanoid::nanoid!()));
        symlink(&target, &link).expect("create token symlink");

        let error =
            load_secret(Some(&link), "UNUSED", "Auth token", 4096).expect_err("symlink must fail");
        std::fs::remove_file(link).expect("remove link");
        std::fs::remove_file(target).expect("remove target");

        assert!(matches!(
            error.raw_os_error(),
            Some(code) if code == libc::ELOOP
        ));
    }

    #[test]
    fn send_rejects_empty_input() {
        let args = SendArgs::parse_from(["copypaste-send", " "]);
        let err = execute_send(args).expect_err("empty input should fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn send_clipboard_conflicts_with_text() {
        let err = SendArgs::try_parse_from(["copypaste-send", "--clipboard", "hello"]);
        assert!(err.is_err());
    }

    #[test]
    fn clip_is_a_top_level_command() {
        let cli = Cli::try_parse_from(["copypaste", "clip", "--host", "http://127.0.0.1:8000"]);
        assert!(cli.is_ok());
        match cli.expect("clip") {
            Cli {
                command: Command::Clip(args),
            } => {
                assert_eq!(args.host, "http://127.0.0.1:8000");
                assert!(!args.live);
            }
            _ => panic!("expected clip"),
        }
    }

    #[test]
    fn clip_supports_live_and_stream_alias() {
        for flag in ["--live", "--stream"] {
            let cli = Cli::try_parse_from([
                "copypaste",
                "clip",
                flag,
                "--host",
                "http://127.0.0.1:8000",
                "--no-copy",
                "--ttl",
                "15m",
                "--title",
                "deploy log",
            ])
            .expect("clip live parse");
            match cli.command {
                Command::Clip(args) => {
                    assert!(args.live);
                    assert!(args.no_copy);
                    assert_eq!(args.ttl.as_deref(), Some("15m"));
                    assert_eq!(args.title.as_deref(), Some("deploy log"));
                }
                _ => panic!("expected clip"),
            }
        }
    }

    #[test]
    fn split_utf8_prefix_never_splits_multibyte_codepoints() {
        let text = "a😀b";
        let (head, rest) = split_utf8_prefix(text, 2);
        assert_eq!(head, "a");
        assert_eq!(rest, "😀b");
        let (head2, rest2) = split_utf8_prefix(rest, 2);
        assert_eq!(head2, "😀");
        assert_eq!(rest2, "b");
    }

    #[test]
    fn clip_help_mentions_copypaste_host() {
        let help = Cli::try_parse_from(["copypaste", "clip", "--help"]);
        let text = match help {
            Err(err) => err.to_string(),
            Ok(_) => panic!("expected help"),
        };
        assert!(text.contains("COPYPASTE_HOST"));
    }

    #[test]
    fn send_formats_match_discovery() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../static/copypaste.json")).unwrap();
        for name in manifest["formats"].as_array().unwrap() {
            let format = PasteFormat::from_str(name.as_str().unwrap(), false).unwrap();
            assert_eq!(&json!(format), name);
        }
    }

    #[test]
    fn send_rejects_queries_and_fragments_in_receipts() {
        for path in ["/p/sample?tracking=example", "/p/sample#fragment"] {
            let server = MockServer::start();
            let response = server.mock(|when, then| {
                when.method(POST).path("/");
                then.status(200).body(path);
            });
            let base = server.base_url();
            let args = SendArgs::parse_from(["send", "sample", "--host", &base, "--agent"]);
            let error = execute_send_receipt(args).unwrap_err();
            response.assert();
            assert!(error.to_string().contains("query or fragment"));
            assert!(!error.to_string().contains(path));
        }
    }

    #[test]
    fn send_agent_encrypts_and_puts_key_in_json_not_url() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/").json_body_includes(
                json!({ "encryption": { "algorithm": "aes256_gcm" } }).to_string(),
            );
            then.status(200).body("/p/agentId01");
        });
        let base = server.base_url();
        let args = SendArgs::parse_from([
            "copypaste-send",
            "payload for another agent",
            "--host",
            base.as_str(),
            "--agent",
        ]);
        let receipt = execute_send_receipt(args).expect("agent send");
        mock.assert();
        assert_eq!(receipt.url, format!("{base}/p/agentId01"));
        assert!(!receipt.url.contains('='), "key must not leak into the URL");
        assert_eq!(receipt.id, "agentId01");
        assert_eq!(receipt.algorithm.as_deref(), Some("aes256_gcm"));
        let key = receipt.key.clone().expect("generated key");
        assert!(key.len() >= 32);
        let json = receipt.to_json().expect("json");
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert_eq!(parsed["copypaste"], 1);
        assert_eq!(parsed["key"], key);
        assert_eq!(parsed["headers"]["X-Paste-Key"], key);
        assert!(parsed["get"].as_str().unwrap().contains("/api/pastes/"));
        assert!(!parsed["url"].as_str().unwrap().contains(&key));
    }

    #[test]
    fn send_json_legacy_html_path_receipt_uses_api_get_url() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/");
            then.status(200).body("/legacyId01");
        });
        let base = server.base_url();
        let args =
            SendArgs::parse_from(["copypaste-send", "hello", "--host", base.as_str(), "--json"]);
        let receipt = execute_send_receipt(args).expect("legacy path send");
        mock.assert();
        assert_eq!(receipt.url, format!("{base}/legacyId01"));
        assert_eq!(receipt.id, "legacyId01");
        let parsed: serde_json::Value =
            serde_json::from_str(&receipt.to_json().expect("json")).expect("parse");
        assert_eq!(parsed["get"], format!("{base}/api/pastes/legacyId01"));
        assert_eq!(parsed["url"], format!("{base}/legacyId01"));
        assert!(
            parsed["get"].as_str().unwrap().contains("/api/pastes/"),
            "agent get must be the JSON read route"
        );
    }

    #[test]
    fn send_reports_unauthorized_without_echoing_the_write_token() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST)
                .path("/")
                .header("x-copypaste-write-token", "closed-instance-token");
            then.status(401).body(r#"{"code":"unauthorized"}"#);
        });
        let token_file = write_owner_only_secret_file("closed-instance-token");
        let base = server.base_url();
        let args = SendArgs::parse_from([
            "copypaste-send",
            "hello",
            "--host",
            base.as_str(),
            "--auth-token-file",
            token_file.to_str().expect("utf-8 token path"),
        ]);
        let error = execute_send(args).expect_err("closed instance");
        std::fs::remove_file(token_file).expect("remove token file");
        mock.assert();
        let message = error.to_string();
        assert!(message.contains("401"), "{message}");
        assert!(!message.contains("closed-instance-token"), "{message}");
    }

    #[test]
    fn send_json_plain_omits_key() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/");
            then.status(200).body("/p/plain01");
        });
        let base = server.base_url();
        let args =
            SendArgs::parse_from(["copypaste-send", "hello", "--host", base.as_str(), "--json"]);
        let receipt = execute_send_receipt(args).expect("json send");
        mock.assert();
        assert!(receipt.key.is_none());
        let json = receipt.to_json().expect("json");
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("parse");
        assert_eq!(parsed["copypaste"], 1);
        assert!(parsed.get("key").is_none());
        assert!(parsed.get("headers").is_none());
    }

    #[test]
    fn api_read_url_maps_share_and_legacy_html_paths() {
        assert_eq!(
            api_read_url("https://www.copypaste.fyi/p/AbCdEf", "AbCdEf"),
            "https://www.copypaste.fyi/api/pastes/AbCdEf"
        );
        assert_eq!(
            api_read_url("http://127.0.0.1:8000/legacyId01", "legacyId01"),
            "http://127.0.0.1:8000/api/pastes/legacyId01"
        );
        assert_eq!(
            api_read_url("https://www.copypaste.fyi/p/AbCdEf/", "AbCdEf"),
            "https://www.copypaste.fyi/api/pastes/AbCdEf"
        );
    }

    #[test]
    fn paste_id_from_url_reads_last_segment() {
        assert_eq!(
            paste_id_from_url("https://www.copypaste.fyi/p/AbCdEf"),
            "AbCdEf"
        );
        assert_eq!(paste_id_from_url("/p/x/"), "x");
    }

    #[test]
    fn generate_agent_key_is_32_bytes_base64url() {
        let key = generate_agent_key();
        assert!(key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
        let decoded = data_encoding::BASE64URL_NOPAD
            .decode(key.as_bytes())
            .expect("base64url");
        assert_eq!(decoded.len(), 32);
        assert_ne!(key, generate_agent_key());
    }

    #[test]
    fn send_reports_http_error() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST).path("/");
            then.status(500).body("error");
        });

        let base = server.base_url();
        let args = SendArgs::parse_from(["copypaste-send", "hello", "--host", base.as_str()]);
        let err = execute_send(args).expect_err("http failure expected");
        assert_eq!(err.kind(), io::ErrorKind::Other);
        assert!(err.to_string().contains("Request failed"));
        mock.assert();
    }

    #[test]
    fn healthcheck_accepts_successful_liveness() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(GET).path("/api/health");
            then.status(200).body(r#"{"status":"ok"}"#);
        });

        execute_healthcheck(server.base_url().as_str()).expect("healthy");
        mock.assert();
    }

    #[test]
    fn healthcheck_fails_on_non_success_status() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(GET).path("/api/health");
            then.status(503).body("unavailable");
        });

        let err = execute_healthcheck(server.base_url().as_str()).expect_err("unhealthy");
        assert_eq!(err.kind(), io::ErrorKind::Other);
        assert!(err.to_string().contains("503"));
        mock.assert();
    }

    #[test]
    fn healthcheck_does_not_follow_redirects() {
        let server = MockServer::start();
        let redirected_url = format!("{}/capture", server.base_url());
        let redirect = server.mock(|when, then| {
            when.method(GET).path("/api/health");
            then.status(302).header("Location", redirected_url.as_str());
        });
        let capture = server.mock(|when, then| {
            when.method(GET).path("/capture");
            then.status(200).body(r#"{"status":"ok"}"#);
        });

        let err = execute_healthcheck(server.base_url().as_str()).expect_err("redirect");
        assert!(err.to_string().contains("Healthcheck failed"));
        redirect.assert();
        assert_eq!(capture.calls(), 0);
    }

    #[test]
    fn healthcheck_rejects_remote_plain_http() {
        let err = execute_healthcheck("http://example.com").expect_err("remote HTTP");
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(err.to_string().contains("must use HTTPS"));
    }

    #[test]
    fn parse_ttl_minutes() {
        assert_eq!(parse_ttl("5m").unwrap(), 5);
        assert_eq!(parse_ttl("30m").unwrap(), 30);
    }

    #[test]
    fn parse_ttl_hours() {
        assert_eq!(parse_ttl("2h").unwrap(), 120);
        assert_eq!(parse_ttl("1h").unwrap(), 60);
    }

    #[test]
    fn parse_ttl_days() {
        assert_eq!(parse_ttl("1d").unwrap(), 1440);
        assert_eq!(parse_ttl("7d").unwrap(), 10080);
    }

    #[test]
    fn parse_ttl_weeks() {
        assert_eq!(parse_ttl("1w").unwrap(), 10080);
        assert_eq!(parse_ttl("2w").unwrap(), 20160);
    }

    #[test]
    fn parse_ttl_raw_minutes() {
        assert_eq!(parse_ttl("60").unwrap(), 60);
        assert_eq!(parse_ttl("0").unwrap(), 0);
    }

    #[test]
    fn parse_ttl_invalid() {
        assert!(parse_ttl("5x").is_err());
        assert!(parse_ttl("abc").is_err());
        assert!(parse_ttl("").is_err());
        assert!(parse_ttl("18446744073709551615w").is_err());
    }

    #[test]
    fn send_ttl_flag_sends_retention_minutes() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST)
                .path("/")
                .json_body_includes(json!({ "retention_minutes": 120 }).to_string());
            then.status(200).body("/paste/timed");
        });

        let base = server.base_url();
        let args = SendArgs::parse_from([
            "copypaste-send",
            "hello",
            "--host",
            base.as_str(),
            "--ttl",
            "2h",
        ]);
        let url = execute_send(args).expect("url");
        assert_eq!(url, format!("{base}/paste/timed"));
        mock.assert();
    }

    #[test]
    fn send_burn_alias_sends_burn_after_reading() {
        let server = MockServer::start();
        let mock = server.mock(|when, then| {
            when.method(POST)
                .path("/")
                .json_body_includes(json!({ "burn_after_reading": true }).to_string());
            then.status(200).body("/paste/burned");
        });

        let base = server.base_url();
        let args =
            SendArgs::parse_from(["copypaste-send", "hello", "--host", base.as_str(), "--burn"]);
        let url = execute_send(args).expect("url");
        assert_eq!(url, format!("{base}/paste/burned"));
        mock.assert();
    }
}
