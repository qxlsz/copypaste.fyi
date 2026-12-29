//! Ephemeral real-time terminal streaming (`/api/streams/*`).
//!
//! Isolated from the core paste handlers so live output streaming (`cmd | copypaste clip --live`)
//! can broadcast chunks via Server-Sent Events (SSE) with strict byte, rate, and TTL caps,
//! hashed write tokens verified in constant time, and optional freeze into an immutable paste.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nanoid::nanoid;
use rand::rngs::SysRng;
use rand::TryRng;
use rocket::http::{ContentType, Status};
use rocket::request::{FromRequest, Outcome};
use rocket::response::stream::{Event, EventStream};
use rocket::serde::json::Json;
use rocket::serde::{Deserialize, Serialize};
use rocket::{get, head, post, Request, Shutdown, State};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, RwLock};
use utoipa::ToSchema;

use crate::{
    MetricEventKind, PasteFormat, PasteMetadata, SharedPasteStore, StoredContent, StoredPaste,
};

use super::api_keys::RequireWriteAuth;
use super::burst::SharedBurstDefense;
use super::challenge::{RequireCreateChallenge, SharedChallengeStore};
use super::handlers::{
    check_adaptive_burst, record_metric_event, ChallengeHeader, ClientKey, ClientMetricSource,
};
use super::rate_limit::{CreateRateLimit, ReadRateLimit};
use super::telemetry::SharedTelemetry;

/// Default TTL for a live stream (30 minutes).
pub const DEFAULT_STREAM_TTL_SECONDS: u64 = 1_800;
/// Minimum allowed stream TTL (1 minute).
pub const MIN_STREAM_TTL_SECONDS: u64 = 60;
/// Maximum allowed stream TTL (24 hours).
pub const MAX_STREAM_TTL_SECONDS: u64 = 86_400;
/// Hard ceiling for total buffered bytes per stream (1 MiB, matching paste cap).
pub const MAX_STREAM_BYTES: usize = 1_048_576;
/// Minimum configurable stream byte cap.
pub const MIN_STREAM_BYTES: usize = 1_024;
/// Maximum bytes accepted in a single append call (64 KiB).
pub const MAX_CHUNK_BYTES: usize = 65_536;
/// Maximum concurrent/recent streams held in process memory.
pub const MAX_STREAMS_IN_MEMORY: usize = 256;
/// Maximum title length in UTF-8 bytes.
pub const MAX_TITLE_BYTES: usize = 120;
/// Maximum append requests allowed per stream per rate window.
pub const DEFAULT_APPENDS_PER_WINDOW: u32 = 120;
/// Per-stream append rate window duration.
pub const APPEND_RATE_WINDOW: Duration = Duration::from_secs(10);
/// Default retention for a paste frozen from a closed stream (24 hours).
pub const DEFAULT_FROZEN_RETENTION_MINUTES: u64 = 1_440;
/// Maximum retention for a paste frozen from a closed stream (30 days).
pub const MAX_FROZEN_RETENTION_MINUTES: u64 = 43_200;
/// Broadcast channel capacity per live stream.
const BROADCAST_CAPACITY: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StreamApiError {
    pub code: String,
    pub message: String,
}

impl StreamApiError {
    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

type StreamResult<T> = Result<Json<T>, (Status, Json<StreamApiError>)>;

fn err_json(status: Status, code: &str, message: &str) -> (Status, Json<StreamApiError>) {
    (status, Json(StreamApiError::new(code, message)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StreamStatus {
    Live,
    Ended,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(default)]
pub struct CreateStreamRequest {
    pub title: Option<String>,
    pub ttl_seconds: Option<u64>,
    pub max_bytes: Option<usize>,
    pub freeze_on_close: Option<bool>,
    pub retention_minutes: Option<u64>,
    pub format: Option<PasteFormat>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateStreamResponse {
    pub id: String,
    pub view_url: String,
    pub events_url: String,
    pub write_token: String,
    pub ttl_seconds: u64,
    pub max_bytes: usize,
    pub created_at: i64,
    pub expires_at: i64,
    pub freeze_on_close: bool,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(default)]
pub struct AppendStreamRequest {
    pub chunk: Option<String>,
    pub chunks: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AppendStreamResponse {
    pub id: String,
    pub seq: u64,
    pub bytes_written: usize,
    pub max_bytes: usize,
    pub status: StreamStatus,
}

#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(default)]
pub struct CloseStreamRequest {
    pub freeze: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CloseStreamResponse {
    pub id: String,
    pub status: StreamStatus,
    pub bytes_written: usize,
    pub ended_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StreamSnapshotResponse {
    pub id: String,
    pub status: StreamStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub content: String,
    pub bytes_written: usize,
    pub max_bytes: usize,
    pub seq: u64,
    pub created_at: i64,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct SseInitPayload {
    id: String,
    status: StreamStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    bytes_written: usize,
    max_bytes: usize,
    seq: u64,
    created_at: i64,
    expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paste_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paste_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct SseChunkPayload {
    seq: u64,
    data: String,
    bytes_written: usize,
}

#[derive(Debug, Clone, Serialize)]
struct SseDonePayload {
    id: String,
    bytes_written: usize,
    ended_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    paste_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paste_url: Option<String>,
}

#[derive(Debug, Clone)]
enum StreamBroadcast {
    Chunk(SseChunkPayload),
    Done(SseDonePayload),
}

struct LiveStreamRecord {
    id: String,
    title: Option<String>,
    format: PasteFormat,
    token_hash: [u8; 32],
    created_at: i64,
    expires_at: i64,
    ended_at: Option<i64>,
    max_bytes: usize,
    freeze_on_close: bool,
    retention_minutes: u64,
    buffer: String,
    seq: u64,
    paste_id: Option<String>,
    paste_url: Option<String>,
    window_started: Instant,
    window_appends: u32,
    tx: broadcast::Sender<StreamBroadcast>,
}

impl LiveStreamRecord {
    fn is_expired(&self, now: i64) -> bool {
        now >= self.expires_at
    }

    fn status(&self) -> StreamStatus {
        if self.ended_at.is_some() {
            StreamStatus::Ended
        } else {
            StreamStatus::Live
        }
    }

    fn verify_token(&self, candidate: &str) -> bool {
        let candidate_hash = sha256_bytes(candidate.as_bytes());
        bool::from(self.token_hash.ct_eq(&candidate_hash))
    }

    fn init_payload(&self) -> SseInitPayload {
        SseInitPayload {
            id: self.id.clone(),
            status: self.status(),
            title: self.title.clone(),
            bytes_written: self.buffer.len(),
            max_bytes: self.max_bytes,
            seq: self.seq,
            created_at: self.created_at,
            expires_at: self.expires_at,
            ended_at: self.ended_at,
            paste_id: self.paste_id.clone(),
            paste_url: self.paste_url.clone(),
        }
    }

    fn snapshot(&self) -> StreamSnapshotResponse {
        StreamSnapshotResponse {
            id: self.id.clone(),
            status: self.status(),
            title: self.title.clone(),
            content: self.buffer.clone(),
            bytes_written: self.buffer.len(),
            max_bytes: self.max_bytes,
            seq: self.seq,
            created_at: self.created_at,
            expires_at: self.expires_at,
            ended_at: self.ended_at,
            paste_id: self.paste_id.clone(),
            paste_url: self.paste_url.clone(),
        }
    }
}

pub struct StreamStore {
    streams: RwLock<HashMap<String, LiveStreamRecord>>,
    max_streams: usize,
    appends_per_window: u32,
    append_window: Duration,
}

pub type SharedStreamStore = Arc<StreamStore>;

impl StreamStore {
    pub fn new() -> Self {
        Self {
            streams: RwLock::new(HashMap::new()),
            max_streams: MAX_STREAMS_IN_MEMORY,
            appends_per_window: DEFAULT_APPENDS_PER_WINDOW,
            append_window: APPEND_RATE_WINDOW,
        }
    }

    #[cfg(test)]
    pub fn with_limits(max_streams: usize, appends_per_window: u32) -> Self {
        Self {
            streams: RwLock::new(HashMap::new()),
            max_streams: max_streams.max(1),
            appends_per_window: appends_per_window.max(1),
            append_window: APPEND_RATE_WINDOW,
        }
    }

    async fn evict_expired(&self, now: i64) {
        let mut map = self.streams.write().await;
        map.retain(|_, record| !record.is_expired(now));
    }

    async fn has_active_stream(&self, id: &str) -> bool {
        if !is_valid_stream_id(id) {
            return false;
        }
        let now = current_unix_timestamp();
        let map = self.streams.read().await;
        map.get(id).is_some_and(|record| !record.is_expired(now))
    }
}

impl Default for StreamStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Request guard extracting the `X-Stream-Token` header without leaking it into URLs.
pub struct StreamTokenHeader(pub Option<String>);

#[rocket::async_trait]
impl<'r> FromRequest<'r> for StreamTokenHeader {
    type Error = ();

    async fn from_request(request: &'r Request<'_>) -> Outcome<Self, Self::Error> {
        let token = request
            .headers()
            .get_one("X-Stream-Token")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        Outcome::Success(StreamTokenHeader(token))
    }
}

fn current_unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let digest = Sha256::digest(input);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn generate_write_token() -> String {
    let mut bytes = [0u8; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS randomness unavailable");
    data_encoding::BASE64URL_NOPAD.encode(&bytes)
}

pub fn is_valid_stream_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn sanitize_title(raw: Option<String>) -> Result<Option<String>, (Status, Json<StreamApiError>)> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > MAX_TITLE_BYTES {
        return Err(err_json(
            Status::BadRequest,
            "invalid_title",
            "Stream title must be 120 bytes or fewer.",
        ));
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err(err_json(
            Status::BadRequest,
            "invalid_title",
            "Stream title must not contain control characters.",
        ));
    }
    Ok(Some(trimmed.to_owned()))
}

#[post("/api/streams", data = "<body>")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn create_stream_api(
    _rate: CreateRateLimit,
    _challenge: RequireCreateChallenge,
    auth: RequireWriteAuth,
    streams: &State<SharedStreamStore>,
    paste_store: &State<SharedPasteStore>,
    telemetry: &State<SharedTelemetry>,
    burst: &State<SharedBurstDefense>,
    challenges: &State<SharedChallengeStore>,
    client: ClientKey,
    challenge_header: ChallengeHeader,
    metric_source: ClientMetricSource,
    body: Option<Result<Json<CreateStreamRequest>, rocket::serde::json::Error<'_>>>,
) -> StreamResult<CreateStreamResponse> {
    if check_adaptive_burst(
        burst.inner(),
        challenges.inner(),
        paste_store.inner(),
        telemetry.inner(),
        &auth.0,
        &client.0,
        challenge_header.0.as_deref(),
        metric_source.0,
    )
    .await
    .is_err()
    {
        return Err(err_json(
            Status::TooManyRequests,
            "burst_throttled",
            "Too many rapid requests. Slow down and retry.",
        ));
    }
    let req = match body {
        None => CreateStreamRequest::default(),
        Some(Ok(json)) => json.into_inner(),
        Some(Err(_)) => {
            return Err(err_json(
                Status::BadRequest,
                "invalid_request",
                "Invalid JSON request.",
            ));
        }
    };

    let title = sanitize_title(req.title)?;
    let ttl_seconds = req.ttl_seconds.unwrap_or(DEFAULT_STREAM_TTL_SECONDS);
    if !(MIN_STREAM_TTL_SECONDS..=MAX_STREAM_TTL_SECONDS).contains(&ttl_seconds) {
        return Err(err_json(
            Status::BadRequest,
            "invalid_ttl",
            "ttl_seconds must be between 60 and 86400.",
        ));
    }

    let max_bytes = req.max_bytes.unwrap_or(MAX_STREAM_BYTES);
    if !(MIN_STREAM_BYTES..=MAX_STREAM_BYTES).contains(&max_bytes) {
        return Err(err_json(
            Status::BadRequest,
            "invalid_max_bytes",
            "max_bytes must be between 1024 and 1048576.",
        ));
    }

    let freeze_on_close = req.freeze_on_close.unwrap_or(true);
    let retention_minutes = req
        .retention_minutes
        .unwrap_or(DEFAULT_FROZEN_RETENTION_MINUTES);
    if retention_minutes == 0 || retention_minutes > MAX_FROZEN_RETENTION_MINUTES {
        return Err(err_json(
            Status::BadRequest,
            "invalid_retention",
            "retention_minutes must be between 1 and 43200.",
        ));
    }
    let format = req.format.unwrap_or(PasteFormat::PlainText);

    let now = current_unix_timestamp();
    let expires_at = now.saturating_add(ttl_seconds as i64);
    streams.evict_expired(now).await;

    let mut map = streams.streams.write().await;
    if map.len() >= streams.max_streams {
        return Err(err_json(
            Status::TooManyRequests,
            "stream_capacity_reached",
            "Live stream capacity reached. Try again shortly.",
        ));
    }

    let id = loop {
        let candidate = nanoid!(43);
        if !map.contains_key(&candidate) {
            break candidate;
        }
    };
    let write_token = generate_write_token();
    let token_hash = sha256_bytes(write_token.as_bytes());
    let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);

    map.insert(
        id.clone(),
        LiveStreamRecord {
            id: id.clone(),
            title,
            format,
            token_hash,
            created_at: now,
            expires_at,
            ended_at: None,
            max_bytes,
            freeze_on_close,
            retention_minutes,
            buffer: String::new(),
            seq: 0,
            paste_id: None,
            paste_url: None,
            window_started: Instant::now(),
            window_appends: 0,
            tx,
        },
    );

    record_metric_event(
        paste_store.inner(),
        telemetry.inner(),
        MetricEventKind::Create,
        metric_source.0,
    )
    .await;

    Ok(Json(CreateStreamResponse {
        view_url: format!("/s/{id}"),
        events_url: format!("/api/streams/{id}/events"),
        id,
        write_token,
        ttl_seconds,
        max_bytes,
        created_at: now,
        expires_at,
        freeze_on_close,
    }))
}

#[post("/api/streams/<id>/append", data = "<body>")]
pub async fn append_stream_api(
    id: String,
    token: StreamTokenHeader,
    streams: &State<SharedStreamStore>,
    body: Result<Json<AppendStreamRequest>, rocket::serde::json::Error<'_>>,
) -> StreamResult<AppendStreamResponse> {
    if !is_valid_stream_id(&id) {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    }
    let Some(token) = token.0 else {
        return Err(err_json(
            Status::Unauthorized,
            "stream_token_required",
            "Missing X-Stream-Token header.",
        ));
    };

    let req = match body {
        Ok(json) => json.into_inner(),
        Err(_) => {
            return Err(err_json(
                Status::BadRequest,
                "invalid_request",
                "Invalid JSON request.",
            ));
        }
    };

    let mut combined = String::new();
    if let Some(chunk) = req.chunk {
        combined.push_str(&chunk);
    }
    if let Some(chunks) = req.chunks {
        for part in chunks {
            if combined.len().saturating_add(part.len()) > MAX_CHUNK_BYTES {
                return Err(err_json(
                    Status::PayloadTooLarge,
                    "chunk_too_large",
                    "Chunk exceeds 64 KiB per-request limit.",
                ));
            }
            combined.push_str(&part);
        }
    }
    if combined.is_empty() {
        return Err(err_json(
            Status::BadRequest,
            "empty_chunk",
            "Chunk payload must not be empty.",
        ));
    }
    if combined.len() > MAX_CHUNK_BYTES {
        return Err(err_json(
            Status::PayloadTooLarge,
            "chunk_too_large",
            "Chunk exceeds 64 KiB per-request limit.",
        ));
    }
    if combined.contains('\0') {
        return Err(err_json(
            Status::BadRequest,
            "binary_not_supported",
            "Stream chunks must be valid UTF-8 text without NUL bytes.",
        ));
    }

    let now_unix = current_unix_timestamp();
    let now_instant = Instant::now();
    let mut map = streams.streams.write().await;
    let Some(record) = map.get_mut(&id) else {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    };

    if record.is_expired(now_unix) {
        map.remove(&id);
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    }
    if !record.verify_token(&token) {
        return Err(err_json(
            Status::Forbidden,
            "invalid_stream_token",
            "Invalid stream write token.",
        ));
    }
    if record.ended_at.is_some() {
        return Err(err_json(
            Status::Conflict,
            "stream_closed",
            "Stream has already ended.",
        ));
    }

    if now_instant.duration_since(record.window_started) >= streams.append_window {
        record.window_started = now_instant;
        record.window_appends = 0;
    }
    if record.window_appends >= streams.appends_per_window {
        return Err(err_json(
            Status::TooManyRequests,
            "rate_limited",
            "Stream append rate limit exceeded.",
        ));
    }

    let next_len = record.buffer.len().saturating_add(combined.len());
    if next_len > record.max_bytes {
        return Err(err_json(
            Status::PayloadTooLarge,
            "stream_size_exceeded",
            "Stream byte limit exceeded.",
        ));
    }

    record.window_appends = record.window_appends.saturating_add(1);
    record.seq = record.seq.saturating_add(1);
    record.buffer.push_str(&combined);
    let seq = record.seq;
    let bytes_written = record.buffer.len();
    let max_bytes = record.max_bytes;

    let _ = record.tx.send(StreamBroadcast::Chunk(SseChunkPayload {
        seq,
        data: combined,
        bytes_written,
    }));

    Ok(Json(AppendStreamResponse {
        id,
        seq,
        bytes_written,
        max_bytes,
        status: StreamStatus::Live,
    }))
}

#[post("/api/streams/<id>/close", data = "<body>")]
pub(super) async fn close_stream_api(
    id: String,
    token: StreamTokenHeader,
    streams: &State<SharedStreamStore>,
    paste_store: &State<SharedPasteStore>,
    telemetry: &State<SharedTelemetry>,
    metric_source: ClientMetricSource,
    body: Option<Result<Json<CloseStreamRequest>, rocket::serde::json::Error<'_>>>,
) -> StreamResult<CloseStreamResponse> {
    if !is_valid_stream_id(&id) {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    }
    let Some(token) = token.0 else {
        return Err(err_json(
            Status::Unauthorized,
            "stream_token_required",
            "Missing X-Stream-Token header.",
        ));
    };

    let req = match body {
        None => CloseStreamRequest::default(),
        Some(Ok(json)) => json.into_inner(),
        Some(Err(_)) => {
            return Err(err_json(
                Status::BadRequest,
                "invalid_request",
                "Invalid JSON request.",
            ));
        }
    };

    let now = current_unix_timestamp();

    // First phase: validate token/expiry and extract freeze snapshot without
    // holding the streams write lock across paste store persistence I/O.
    let freeze_job = {
        let mut map = streams.streams.write().await;
        let Some(record) = map.get_mut(&id) else {
            return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
        };
        if record.is_expired(now) {
            map.remove(&id);
            return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
        }
        if !record.verify_token(&token) {
            return Err(err_json(
                Status::Forbidden,
                "invalid_stream_token",
                "Invalid stream write token.",
            ));
        }
        if let Some(ended_at) = record.ended_at {
            return Ok(Json(CloseStreamResponse {
                id,
                status: StreamStatus::Ended,
                bytes_written: record.buffer.len(),
                ended_at,
                paste_id: record.paste_id.clone(),
                paste_url: record.paste_url.clone(),
            }));
        }

        let should_freeze = req.freeze.unwrap_or(record.freeze_on_close)
            && !record.buffer.trim().is_empty()
            && record.buffer.len() <= MAX_STREAM_BYTES;

        if should_freeze {
            Some((
                record.buffer.clone(),
                record.format,
                record.retention_minutes,
            ))
        } else {
            record.ended_at = Some(now);
            let bytes_written = record.buffer.len();
            let _ = record.tx.send(StreamBroadcast::Done(SseDonePayload {
                id: id.clone(),
                bytes_written,
                ended_at: now,
                paste_id: None,
                paste_url: None,
            }));
            return Ok(Json(CloseStreamResponse {
                id,
                status: StreamStatus::Ended,
                bytes_written,
                ended_at: now,
                paste_id: None,
                paste_url: None,
            }));
        }
    };

    let (frozen_id, frozen_url) = if let Some((content, format, retention_minutes)) = freeze_job {
        let expires_at = now.saturating_add((retention_minutes as i64).saturating_mul(60));
        let stored = StoredPaste {
            content: StoredContent::Plain { text: content },
            format,
            created_at: now,
            expires_at: Some(expires_at),
            burn_after_reading: false,
            metadata: PasteMetadata {
                client_kind: Some(metric_source.0.as_str().to_string()),
                ..Default::default()
            },
            bundle: None,
            bundle_parent: None,
            bundle_label: None,
            not_before: None,
            not_after: None,
            persistence: None,
            webhook: None,
            is_live: false,
            owner_token_hash: None,
        };
        match paste_store.create_paste(stored).await {
            Ok(paste_id) => {
                record_metric_event(
                    paste_store.inner(),
                    telemetry.inner(),
                    MetricEventKind::Create,
                    metric_source.0,
                )
                .await;
                let paste_url = format!("/p/{paste_id}");
                (Some(paste_id), Some(paste_url))
            }
            Err(_) => {
                return Err(err_json(
                    Status::ServiceUnavailable,
                    "freeze_failed",
                    "Could not freeze stream into a paste.",
                ));
            }
        }
    } else {
        (None, None)
    };

    let mut map = streams.streams.write().await;
    let Some(record) = map.get_mut(&id) else {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    };
    if let Some(ended_at) = record.ended_at {
        return Ok(Json(CloseStreamResponse {
            id,
            status: StreamStatus::Ended,
            bytes_written: record.buffer.len(),
            ended_at,
            paste_id: record.paste_id.clone(),
            paste_url: record.paste_url.clone(),
        }));
    }

    record.ended_at = Some(now);
    record.paste_id = frozen_id.clone();
    record.paste_url = frozen_url.clone();
    let bytes_written = record.buffer.len();
    let _ = record.tx.send(StreamBroadcast::Done(SseDonePayload {
        id: id.clone(),
        bytes_written,
        ended_at: now,
        paste_id: frozen_id.clone(),
        paste_url: frozen_url.clone(),
    }));

    Ok(Json(CloseStreamResponse {
        id,
        status: StreamStatus::Ended,
        bytes_written,
        ended_at: now,
        paste_id: frozen_id,
        paste_url: frozen_url,
    }))
}

#[get("/api/streams/<id>")]
pub async fn get_stream_api(
    id: String,
    _rate: ReadRateLimit,
    streams: &State<SharedStreamStore>,
) -> StreamResult<StreamSnapshotResponse> {
    if !is_valid_stream_id(&id) {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    }
    let now = current_unix_timestamp();
    let map = streams.streams.read().await;
    let Some(record) = map.get(&id).filter(|r| !r.is_expired(now)) else {
        return Err(err_json(Status::NotFound, "not_found", "Stream not found."));
    };
    Ok(Json(record.snapshot()))
}

#[head("/api/streams/<id>")]
pub async fn head_stream_api(id: String, streams: &State<SharedStreamStore>) -> Status {
    if streams.has_active_stream(&id).await {
        Status::Ok
    } else {
        Status::NotFound
    }
}

#[get("/api/streams/<id>/raw")]
pub async fn raw_stream_api(
    id: String,
    _rate: ReadRateLimit,
    streams: &State<SharedStreamStore>,
) -> Result<(ContentType, String), Status> {
    if !is_valid_stream_id(&id) {
        return Err(Status::NotFound);
    }
    let now = current_unix_timestamp();
    let map = streams.streams.read().await;
    let Some(record) = map.get(&id).filter(|r| !r.is_expired(now)) else {
        return Err(Status::NotFound);
    };
    Ok((ContentType::Plain, record.buffer.clone()))
}

#[head("/api/streams/<id>/events")]
pub async fn head_stream_events_api(id: String, streams: &State<SharedStreamStore>) -> Status {
    if streams.has_active_stream(&id).await {
        Status::Ok
    } else {
        Status::NotFound
    }
}

#[get("/api/streams/<id>/events")]
pub async fn stream_events_api(
    id: String,
    _rate: ReadRateLimit,
    streams: &State<SharedStreamStore>,
    mut end: Shutdown,
) -> Result<EventStream![], Status> {
    if !is_valid_stream_id(&id) {
        return Err(Status::NotFound);
    }
    let now = current_unix_timestamp();

    // Subscribe BEFORE snapshotting the replay buffer so no chunk is dropped
    // or duplicated between initial history and live broadcast delivery.
    let (init_payload, replay_buffer, mut rx, already_done) = {
        let map = streams.streams.read().await;
        let Some(record) = map.get(&id).filter(|r| !r.is_expired(now)) else {
            return Err(Status::NotFound);
        };
        let rx = record.tx.subscribe();
        let init = record.init_payload();
        let replay = record.buffer.clone();
        let done = record.ended_at.map(|ended_at| SseDonePayload {
            id: record.id.clone(),
            bytes_written: record.buffer.len(),
            ended_at,
            paste_id: record.paste_id.clone(),
            paste_url: record.paste_url.clone(),
        });
        (init, replay, rx, done)
    };

    let streams_handle = Arc::clone(streams.inner());
    let stream_id = id.clone();

    Ok(EventStream! {
        let mut last_seq = init_payload.seq;
        let expires_at = init_payload.expires_at;

        yield Event::json(&init_payload).event("init");

        if !replay_buffer.is_empty() {
            let chunk = SseChunkPayload {
                seq: last_seq,
                data: replay_buffer,
                bytes_written: init_payload.bytes_written,
            };
            yield Event::json(&chunk).event("chunk");
        }

        if let Some(done) = already_done {
            yield Event::json(&done).event("done");
            return;
        }

        let mut keepalive = tokio::time::interval(Duration::from_secs(15));
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Consume the immediate first tick.
        keepalive.tick().await;

        loop {
            tokio::select! {
                _ = &mut end => break,
                _ = keepalive.tick() => {
                    if current_unix_timestamp() >= expires_at {
                        break;
                    }
                    yield Event::comment("keepalive");
                }
                msg = rx.recv() => {
                    match msg {
                        Ok(StreamBroadcast::Chunk(chunk)) => {
                            if chunk.seq <= last_seq {
                                continue;
                            }
                            last_seq = chunk.seq;
                            yield Event::json(&chunk).event("chunk");
                        }
                        Ok(StreamBroadcast::Done(done)) => {
                            yield Event::json(&done).event("done");
                            break;
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            // Re-sync from the authoritative buffer on lag.
                            let map = streams_handle.streams.read().await;
                            let Some(record) = map.get(&stream_id) else {
                                break;
                            };
                            if record.seq > last_seq {
                                last_seq = record.seq;
                                let full = SseChunkPayload {
                                    seq: last_seq,
                                    data: record.buffer.clone(),
                                    bytes_written: record.buffer.len(),
                                };
                                yield Event::json(&full).event("sync");
                            }
                            if let Some(ended_at) = record.ended_at {
                                let done = SseDonePayload {
                                    id: record.id.clone(),
                                    bytes_written: record.buffer.len(),
                                    ended_at,
                                    paste_id: record.paste_id.clone(),
                                    paste_url: record.paste_url.clone(),
                                };
                                yield Event::json(&done).event("done");
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    })
}

#[head("/s/<id>")]
pub async fn head_stream_page(id: String, streams: &State<SharedStreamStore>) -> Status {
    if streams.has_active_stream(&id).await {
        Status::Ok
    } else {
        Status::NotFound
    }
}

/// Request guard marking `/s/<id>` as serving the bundled SPA shell so `Cors`
/// preserves strict private headers while allowing same-origin SPA scripts.
pub struct StreamSpaShell;

#[rocket::async_trait]
impl<'r> FromRequest<'r> for StreamSpaShell {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, Self::Error> {
        if super::embedded::has_spa_frontend() {
            req.local_cache(|| super::cors::ServedSpaShell(true));
        }
        Outcome::Success(Self)
    }
}

#[get("/s/<_id>")]
pub async fn show_stream_page(
    _id: String,
    _spa: StreamSpaShell,
) -> rocket::response::content::RawHtml<String> {
    rocket::response::content::RawHtml(super::embedded::resolve_index_html())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemoryPasteStore;
    use rocket::http::{ContentType, Header};
    use rocket::local::asynchronous::Client;
    use serde_json::json;

    fn test_rocket(streams: SharedStreamStore) -> rocket::Rocket<rocket::Build> {
        let store: SharedPasteStore = Arc::new(MemoryPasteStore::new());
        super::super::handlers::build_rocket_with_stream_store(store, streams)
    }

    #[tokio::test]
    async fn create_append_replay_and_close_freezes_paste() {
        let streams = Arc::new(StreamStore::new());
        let client = Client::tracked(test_rocket(streams)).await.expect("client");

        // 1. Create stream
        let create_resp = client
            .post("/api/streams")
            .header(ContentType::JSON)
            .body(json!({ "title": "build log", "ttl_seconds": 300 }).to_string())
            .dispatch()
            .await;
        assert_eq!(create_resp.status(), Status::Ok);
        assert_eq!(
            create_resp.headers().get_one("Cache-Control"),
            Some("private, no-store")
        );
        assert_eq!(
            create_resp.headers().get_one("X-Robots-Tag"),
            Some("noindex, nofollow, noarchive, nosnippet, noimageindex")
        );
        let created: CreateStreamResponse =
            serde_json::from_str(&create_resp.into_string().await.unwrap()).unwrap();
        assert!(created.view_url.starts_with("/s/"));
        assert!(!created.view_url.contains(&created.write_token));
        assert!(!created.events_url.contains(&created.write_token));
        assert!(created.write_token.len() >= 32);

        // 2. Unauthorized append rejected
        let missing_tok = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .body(json!({ "chunk": "denied" }).to_string())
            .dispatch()
            .await;
        assert_eq!(missing_tok.status(), Status::Unauthorized);

        let wrong_tok = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", "wrong-token"))
            .body(json!({ "chunk": "denied" }).to_string())
            .dispatch()
            .await;
        assert_eq!(wrong_tok.status(), Status::Forbidden);

        // 3. Authorized appends succeed
        let append1 = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body(json!({ "chunk": "line 1\n" }).to_string())
            .dispatch()
            .await;
        assert_eq!(append1.status(), Status::Ok);
        let a1: AppendStreamResponse =
            serde_json::from_str(&append1.into_string().await.unwrap()).unwrap();
        assert_eq!(a1.seq, 1);
        assert_eq!(a1.bytes_written, 7);

        let append2 = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body(json!({ "chunks": ["line 2\n", "line 3\n"] }).to_string())
            .dispatch()
            .await;
        assert_eq!(append2.status(), Status::Ok);

        // 4. HEAD preview safety
        let head_resp = client
            .head(format!("/api/streams/{}/events", created.id))
            .dispatch()
            .await;
        assert_eq!(head_resp.status(), Status::Ok);

        // 5. Close & freeze into immutable paste
        let close_resp = client
            .post(format!("/api/streams/{}/close", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body("{}")
            .dispatch()
            .await;
        assert_eq!(close_resp.status(), Status::Ok);
        let closed: CloseStreamResponse =
            serde_json::from_str(&close_resp.into_string().await.unwrap()).unwrap();
        assert_eq!(closed.status, StreamStatus::Ended);
        assert_eq!(closed.bytes_written, 21);
        let paste_id = closed.paste_id.expect("frozen paste id");
        assert_eq!(
            closed.paste_url.as_deref(),
            Some(format!("/p/{paste_id}").as_str())
        );

        // 6. Appending after close returns 409 Conflict
        let after_close = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body(json!({ "chunk": "too late" }).to_string())
            .dispatch()
            .await;
        assert_eq!(after_close.status(), Status::Conflict);

        // 7. SSE replay delivers init + buffered content + done
        let sse_resp = client
            .get(format!("/api/streams/{}/events", created.id))
            .dispatch()
            .await;
        assert_eq!(sse_resp.status(), Status::Ok);
        assert_eq!(
            sse_resp.headers().get_one("Cache-Control"),
            Some("private, no-store")
        );
        assert_eq!(
            sse_resp.headers().get_one("X-Robots-Tag"),
            Some("noindex, nofollow, noarchive, nosnippet, noimageindex")
        );
        let sse_body = sse_resp.into_string().await.unwrap();
        assert!(sse_body.contains("event:init") || sse_body.contains("event: init"));
        assert!(sse_body.contains("event:chunk") || sse_body.contains("event: chunk"));
        assert!(sse_body.contains("line 1\\nline 2\\nline 3\\n"));
        assert!(sse_body.contains("event:done") || sse_body.contains("event: done"));
        assert!(sse_body.contains(&paste_id));

        // 8. Frozen paste is readable via normal paste preview API
        let paste_resp = client
            .get(format!("/api/pastes/{paste_id}/preview"))
            .dispatch()
            .await;
        assert_eq!(paste_resp.status(), Status::Ok);
        let paste_body = paste_resp.into_string().await.unwrap();
        assert!(paste_body.contains("line 1\\nline 2\\nline 3\\n"));
    }

    #[tokio::test]
    async fn enforces_byte_cap_and_append_rate_limit() {
        let streams = Arc::new(StreamStore::with_limits(8, 2));
        let client = Client::tracked(test_rocket(streams)).await.expect("client");

        let created: CreateStreamResponse = serde_json::from_str(
            &client
                .post("/api/streams")
                .header(ContentType::JSON)
                .body(json!({ "max_bytes": 1024, "freeze_on_close": false }).to_string())
                .dispatch()
                .await
                .into_string()
                .await
                .unwrap(),
        )
        .unwrap();

        // Exceeds byte cap
        let too_big = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body(json!({ "chunk": "a".repeat(1025) }).to_string())
            .dispatch()
            .await;
        assert_eq!(too_big.status(), Status::PayloadTooLarge);

        // Two small appends succeed, third hits per-stream rate cap
        for _ in 0..2 {
            let ok = client
                .post(format!("/api/streams/{}/append", created.id))
                .header(ContentType::JSON)
                .header(Header::new("X-Stream-Token", created.write_token.clone()))
                .body(json!({ "chunk": "ok\n" }).to_string())
                .dispatch()
                .await;
            assert_eq!(ok.status(), Status::Ok);
        }
        let limited = client
            .post(format!("/api/streams/{}/append", created.id))
            .header(ContentType::JSON)
            .header(Header::new("X-Stream-Token", created.write_token.clone()))
            .body(json!({ "chunk": "third\n" }).to_string())
            .dispatch()
            .await;
        assert_eq!(limited.status(), Status::TooManyRequests);
    }
}
