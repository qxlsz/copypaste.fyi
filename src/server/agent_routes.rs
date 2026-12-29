//! HTTP routes for ephemeral claim codes, dead-drop agent channels (with live SSE),
//! and operator-minted scoped ephemeral agent tokens.

use std::time::Duration;

use rocket::form::FromForm;
use rocket::response::stream::{Event, EventStream};
use rocket::Shutdown;
use tokio::select;
use tokio::sync::broadcast::error::RecvError;

use super::super::api_keys::{OptionalScopedReadAuth, RequireChannelAuth, RequireWriteAuth};
use super::super::channels::{
    ChannelError, CreateChannelRequest, CreateChannelResponse, PostChannelMessageRequest,
    PostChannelMessageResponse, ReadChannelResponse, SharedChannelStore,
};
use super::super::claim_codes::{ClaimLookupError, SharedClaimCodeStore};
use super::super::models::{ClaimPasteRequest, MintClaimCodeRequest, MintClaimCodeResponse};
use super::super::tokens::{
    ListTokensResponse, MintTokenRequest, MintTokenResponse, RequireTokenIssuer,
    RevokeTokenResponse, SharedEphemeralTokenStore,
};
use super::super::typed_content::extract_typed_bundle;
use super::*;

/// Extracts a channel read/write capability from `Authorization: Bearer <token>`
/// or `X-Channel-Token: <token>`. Tokens are never accepted in URLs.
pub(super) struct ChannelTokenHeader(String);

#[rocket::async_trait]
impl<'r> FromRequest<'r> for ChannelTokenHeader {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, Self::Error> {
        let mut auth_vals = req.headers().get("Authorization");
        let auth = match (auth_vals.next(), auth_vals.next()) {
            (Some(v), None) => match v.strip_prefix("Bearer ").filter(|t| !t.trim().is_empty()) {
                Some(t) => Some(t.trim().to_owned()),
                None => return Outcome::Error((Status::Unauthorized, ())),
            },
            (None, None) => None,
            _ => return Outcome::Error((Status::Unauthorized, ())),
        };
        let mut ch_vals = req.headers().get("X-Channel-Token");
        let ch = match (ch_vals.next(), ch_vals.next()) {
            (Some(v), None) if !v.trim().is_empty() => Some(v.trim().to_owned()),
            (None, None) => None,
            _ => return Outcome::Error((Status::Unauthorized, ())),
        };
        match (auth, ch) {
            (Some(a), Some(b)) if a != b => Outcome::Error((Status::Unauthorized, ())),
            (Some(t), _) | (None, Some(t)) => Outcome::Success(ChannelTokenHeader(t)),
            (None, None) => Outcome::Error((Status::Unauthorized, ())),
        }
    }
}

pub(super) struct LastEventIdHeader(Option<u64>);

#[rocket::async_trait]
impl<'r> FromRequest<'r> for LastEventIdHeader {
    type Error = ();

    async fn from_request(req: &'r Request<'_>) -> Outcome<Self, Self::Error> {
        let parsed = req
            .headers()
            .get_one("Last-Event-ID")
            .and_then(|v| v.trim().parse::<u64>().ok());
        Outcome::Success(LastEventIdHeader(parsed))
    }
}

fn map_channel_error(err: ChannelError) -> (Status, Json<ApiError>) {
    match err {
        ChannelError::BadRequest(msg) => (
            Status::BadRequest,
            Json(ApiError::new("invalid_request", msg)),
        ),
        ChannelError::PayloadTooLarge(msg) => (
            Status::PayloadTooLarge,
            Json(ApiError::new("payload_too_large", msg)),
        ),
        ChannelError::NotFound => (
            Status::NotFound,
            Json(ApiError::new(
                "channel_not_found",
                "Channel not found or expired",
            )),
        ),
        ChannelError::Unauthorized => (
            Status::Unauthorized,
            Json(ApiError::new("unauthorized", "Invalid channel token")),
        ),
        ChannelError::Forbidden => (
            Status::Forbidden,
            Json(ApiError::new(
                "forbidden",
                "Token does not have permission for this channel action",
            )),
        ),
    }
}

#[utoipa::path(
    post,
    path = "/api/claim",
    request_body = ClaimPasteRequest,
    params(("X-Paste-Key" = Option<String>, Header, description = "Decryption key for encrypted pastes")),
    responses(
        (status = 200, description = "Paste claimed and claim code burned", body = PasteViewResponse),
        (status = 401, description = "Key required", body = ApiError),
        (status = 403, description = "Invalid key", body = ApiError),
        (status = 404, description = "Claim code not found or expired", body = ApiError),
        (status = 429, description = "Too many claim attempts", body = ApiError),
    )
)]
#[post("/api/claim", data = "<body>")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn claim_paste_api(
    _rate: ReadRateLimit,
    _scoped: OptionalScopedReadAuth,
    client: ClientKey,
    key_header: PasteKeyHeader,
    onion: OnionAccess,
    claim_codes: &State<SharedClaimCodeStore>,
    store: &State<SharedPasteStore>,
    telemetry: &State<SharedTelemetry>,
    http: &State<WebhookClient>,
    features: &State<FeaturePolicy>,
    blocked: &State<BlockedPasteIds>,
    metric_source: ClientMetricSource,
    body: Result<Json<ClaimPasteRequest>, rocket::serde::json::Error<'_>>,
) -> Result<Json<PasteViewResponse>, (Status, Json<ApiError>)> {
    let req = match body {
        Ok(json) => json.into_inner(),
        Err(_) => {
            return Err((
                Status::BadRequest,
                Json(ApiError::new("invalid_request", "Invalid JSON request")),
            ));
        }
    };

    let (digest, paste_id) = match claim_codes.peek_for_claim(&req.code, &client.0) {
        Ok(found) => found,
        Err(ClaimLookupError::RateLimited) => {
            record_metric_event(
                store.inner(),
                telemetry.inner(),
                MetricEventKind::DeniedRequest,
                metric_source.0,
            )
            .await;
            return Err((
                Status::TooManyRequests,
                Json(ApiError::new(
                    "claim_rate_limited",
                    "Too many claim attempts. Wait before trying again.",
                )),
            ));
        }
        Err(ClaimLookupError::NotFound) => {
            return Err((
                Status::NotFound,
                Json(ApiError::new(
                    "claim_not_found",
                    "Claim code not found or expired",
                )),
            ));
        }
    };

    if request_or_canonical_blocked(blocked, store, &paste_id).await {
        claim_codes.discard(&digest);
        return Err((
            Status::NotFound,
            Json(ApiError::new(
                "claim_not_found",
                "Claim code not found or expired",
            )),
        ));
    }

    let paste = match store.get_paste(&paste_id).await {
        Ok(paste) => paste,
        Err(PasteError::NotFound(_)) | Err(PasteError::Expired(_)) => {
            claim_codes.discard(&digest);
            return Err((
                Status::NotFound,
                Json(ApiError::new(
                    "claim_not_found",
                    "Claim code not found or expired",
                )),
            ));
        }
        Err(PasteError::Persistence(_)) => {
            return Err(to_api_err(
                Status::ServiceUnavailable,
                "Paste storage is temporarily unavailable".to_string(),
            ));
        }
    };

    if (paste.metadata.tor_access_only && !onion.is_onion())
        || evaluate_time_lock(&paste.metadata, current_timestamp()).is_some()
        || paste.metadata.attestation.is_some()
    {
        claim_codes.discard(&digest);
        return Err((
            Status::NotFound,
            Json(ApiError::new(
                "claim_not_found",
                "Claim code not found or expired",
            )),
        ));
    }

    let key = resolve_paste_key(key_header.0, req.key)
        .map_err(|status| to_api_err(status, "Conflicting paste keys were supplied".to_string()))?;

    if paste.metadata.is_zero_knowledge && key.is_some() {
        record_metric_event(
            store.inner(),
            telemetry.inner(),
            MetricEventKind::DeniedRequest,
            metric_source.0,
        )
        .await;
        return Err((
            Status::BadRequest,
            Json(ApiError::new(
                "zk_key_forbidden",
                "Zero-knowledge pastes decrypt locally; do not send keys to the server",
            )),
        ));
    }

    let text = match decrypt_content(&paste.content, key.as_deref()) {
        Ok(text) => text,
        Err(DecryptError::MissingKey) => {
            claim_codes.record_code_failure(&digest, &client.0);
            record_metric_event(
                store.inner(),
                telemetry.inner(),
                MetricEventKind::DeniedRequest,
                metric_source.0,
            )
            .await;
            return Err((
                Status::Unauthorized,
                Json(ApiError::new(
                    "key_required",
                    "This paste requires an encryption key",
                )),
            ));
        }
        Err(DecryptError::InvalidKey) => {
            claim_codes.record_code_failure(&digest, &client.0);
            record_metric_event(
                store.inner(),
                telemetry.inner(),
                MetricEventKind::DeniedRequest,
                metric_source.0,
            )
            .await;
            return Err((
                Status::Forbidden,
                Json(ApiError::new(
                    "invalid_key",
                    "The provided encryption key is incorrect",
                )),
            ));
        }
    };

    // Single-claim atomic burn: only one concurrent claimant can win.
    if !claim_codes.consume(&digest, &client.0) {
        return Err((
            Status::NotFound,
            Json(ApiError::new(
                "claim_not_found",
                "Claim code not found or expired",
            )),
        ));
    }

    if paste.burn_after_reading {
        let webhook_config = features
            .allow_webhooks
            .then(|| paste.metadata.webhook.clone())
            .flatten();
        match store.consume_paste(&paste_id).await {
            Ok(Some(_)) => {
                record_metric_event(
                    store.inner(),
                    telemetry.inner(),
                    MetricEventKind::BurnRead,
                    metric_source.0,
                )
                .await;
                if let Some(config) = webhook_config {
                    trigger_webhook(
                        http.inner().0.clone(),
                        config,
                        WebhookEvent::Consumed,
                        &paste_id,
                        paste.metadata.bundle_label.clone(),
                    );
                }
            }
            Ok(None) => {
                record_metric_event(
                    store.inner(),
                    telemetry.inner(),
                    MetricEventKind::DeniedRequest,
                    metric_source.0,
                )
                .await;
                return Err(public_paste_absence());
            }
            Err(_) => {
                return Err((
                    Status::ServiceUnavailable,
                    Json(ApiError::new(
                        "delete_failed",
                        "The paste could not be consumed safely; try again later",
                    )),
                ));
            }
        }
    } else {
        record_metric_event(
            store.inner(),
            telemetry.inner(),
            MetricEventKind::Read,
            metric_source.0,
        )
        .await;
    }

    let encryption = match &paste.content {
        StoredContent::Plain { .. } => PasteEncryptionInfo {
            algorithm: EncryptionAlgorithm::None,
            requires_key: false,
        },
        StoredContent::Encrypted { algorithm, .. } | StoredContent::Stego { algorithm, .. } => {
            PasteEncryptionInfo {
                algorithm: *algorithm,
                requires_key: true,
            }
        }
    };
    let time_lock = match (paste.not_before, paste.not_after) {
        (None, None) => None,
        (not_before, not_after) => Some(PasteTimeLockInfo {
            not_before,
            not_after,
        }),
    };
    let bundle = extract_typed_bundle(paste.metadata.content_type.as_deref(), &text);

    Ok(Json(PasteViewResponse {
        id: paste_id,
        format: paste.format,
        content: text,
        created_at: paste.created_at,
        expires_at: paste.expires_at,
        burn_after_reading: paste.burn_after_reading,
        encryption,
        tor_access_only: paste.metadata.tor_access_only,
        is_live: paste.is_live,
        zero_knowledge: paste.metadata.is_zero_knowledge,
        time_lock,
        content_type: paste.metadata.content_type,
        bundle,
    }))
}

#[utoipa::path(
    post,
    path = "/api/pastes/{id}/claim-code",
    params(("id" = String, Path, description = "Paste identifier")),
    request_body = Option<MintClaimCodeRequest>,
    responses(
        (status = 200, description = "Ephemeral claim code minted", body = MintClaimCodeResponse),
        (status = 400, description = "Invalid TTL", body = ApiError),
        (status = 404, description = "Paste not found", body = ApiError),
    )
)]
#[post("/api/pastes/<id>/claim-code", data = "<body>")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn mint_claim_code_api(
    _rate: CreateRateLimit,
    _auth: RequireWriteAuth,
    store: &State<SharedPasteStore>,
    telemetry: &State<SharedTelemetry>,
    blocked: &State<BlockedPasteIds>,
    claim_codes: &State<SharedClaimCodeStore>,
    metric_source: ClientMetricSource,
    id: &str,
    body: Option<Json<MintClaimCodeRequest>>,
) -> Result<Json<MintClaimCodeResponse>, (Status, Json<ApiError>)> {
    if !is_valid_paste_id(id) || request_or_canonical_blocked(blocked, store, id).await {
        return Err(public_paste_absence());
    }
    let paste = match store.get_paste(id).await {
        Ok(p) => p,
        Err(_) => return Err(public_paste_absence()),
    };
    let related = store.resolve_related_ids(id).await;
    let root = related.first().cloned().unwrap_or_else(|| id.to_string());
    let ttl = body.and_then(|b| b.into_inner().ttl_seconds);
    let minted = claim_codes
        .mint(&root, ttl, paste.expires_at)
        .map_err(|msg| {
            (
                Status::BadRequest,
                Json(ApiError::new("invalid_request", msg)),
            )
        })?;
    record_metric_event(
        store.inner(),
        telemetry.inner(),
        MetricEventKind::Create,
        metric_source.0,
    )
    .await;
    Ok(Json(MintClaimCodeResponse {
        id: root,
        claim_code: minted.code,
        expires_at: minted.expires_at,
    }))
}

// ── Dead-drop Channels ────────────────────────────────────────────────────────

#[derive(FromForm, Default)]
pub(super) struct ReadChannelQuery {
    pub after: Option<u64>,
    pub limit: Option<usize>,
    pub drain: Option<bool>,
}

#[utoipa::path(
    post,
    path = "/api/channels",
    request_body = Option<CreateChannelRequest>,
    responses(
        (status = 200, description = "Dead-drop channel created", body = CreateChannelResponse),
        (status = 400, description = "Invalid channel options", body = ApiError),
        (status = 401, description = "Authentication required", body = ApiError),
    )
)]
#[post("/api/channels", data = "<body>")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn create_channel_api(
    _rate: CreateRateLimit,
    auth: RequireChannelAuth,
    channels: &State<SharedChannelStore>,
    store: &State<SharedPasteStore>,
    telemetry: &State<SharedTelemetry>,
    burst: &State<SharedBurstDefense>,
    challenges: &State<SharedChallengeStore>,
    client: ClientKey,
    challenge_header: ChallengeHeader,
    metric_source: ClientMetricSource,
    body: Option<Json<CreateChannelRequest>>,
) -> Result<Json<CreateChannelResponse>, (Status, Json<ApiError>)> {
    if check_adaptive_burst(
        burst.inner(),
        challenges.inner(),
        store.inner(),
        telemetry.inner(),
        &auth.0,
        &client.0,
        challenge_header.0.as_deref(),
        metric_source.0,
    )
    .await
    .is_err()
    {
        return Err((
            Status::TooManyRequests,
            Json(ApiError::new(
                "burst_throttled",
                "Too many rapid requests. Slow down and retry.",
            )),
        ));
    }
    let req = body.map(Json::into_inner).unwrap_or_default();
    let created = channels.create_channel(req).map_err(map_channel_error)?;
    record_metric_event(
        store.inner(),
        telemetry.inner(),
        MetricEventKind::Create,
        metric_source.0,
    )
    .await;
    Ok(Json(created))
}

#[utoipa::path(
    post,
    path = "/api/channels/{id}/messages",
    params(("id" = String, Path, description = "Channel identifier")),
    request_body = PostChannelMessageRequest,
    responses(
        (status = 200, description = "Message posted to channel", body = PostChannelMessageResponse),
        (status = 400, description = "Invalid message", body = ApiError),
        (status = 401, description = "Invalid token", body = ApiError),
        (status = 403, description = "Read token cannot write", body = ApiError),
        (status = 404, description = "Channel not found", body = ApiError),
    )
)]
#[post("/api/channels/<id>/messages", data = "<body>")]
pub(super) async fn post_channel_message_api(
    _rate: ReadRateLimit,
    token: ChannelTokenHeader,
    channels: &State<SharedChannelStore>,
    id: &str,
    body: Result<Json<PostChannelMessageRequest>, rocket::serde::json::Error<'_>>,
) -> Result<Json<PostChannelMessageResponse>, (Status, Json<ApiError>)> {
    let req = match body {
        Ok(json) => json.into_inner(),
        Err(_) => {
            return Err((
                Status::BadRequest,
                Json(ApiError::new("invalid_request", "Invalid JSON request")),
            ));
        }
    };
    channels
        .post_message(id, &token.0, req)
        .map(Json)
        .map_err(map_channel_error)
}

#[utoipa::path(
    get,
    path = "/api/channels/{id}/messages",
    params(("id" = String, Path, description = "Channel identifier")),
    responses(
        (status = 200, description = "Channel messages", body = ReadChannelResponse),
        (status = 401, description = "Invalid token", body = ApiError),
        (status = 403, description = "Write token cannot read", body = ApiError),
        (status = 404, description = "Channel not found", body = ApiError),
    )
)]
#[get("/api/channels/<id>/messages?<query..>")]
pub(super) async fn read_channel_messages_api(
    _rate: ReadRateLimit,
    token: ChannelTokenHeader,
    channels: &State<SharedChannelStore>,
    id: &str,
    query: ReadChannelQuery,
) -> Result<Json<ReadChannelResponse>, (Status, Json<ApiError>)> {
    channels
        .read_messages(
            id,
            &token.0,
            query.after.unwrap_or(0),
            query.limit.unwrap_or(50),
            query.drain.unwrap_or(false),
        )
        .map(Json)
        .map_err(map_channel_error)
}

#[get("/api/channels/<id>/stream?<after>")]
pub(super) async fn stream_channel_api(
    token: ChannelTokenHeader,
    last_event_id: LastEventIdHeader,
    channels: &State<SharedChannelStore>,
    id: String,
    after: Option<u64>,
    mut shutdown: Shutdown,
) -> Result<EventStream![], (Status, Json<ApiError>)> {
    let cursor = after.or(last_event_id.0).unwrap_or(0);
    let (backlog, mut rx, expires_at) = channels
        .subscribe(&id, &token.0, cursor)
        .map_err(map_channel_error)?;
    let store = channels.inner().clone();

    Ok(EventStream! {
        yield Event::comment("connected");
        let mut last_seq = cursor;
        for msg in backlog {
            if msg.seq > last_seq {
                last_seq = msg.seq;
                yield Event::json(&msg).event("message").id(msg.seq.to_string());
            }
        }
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        heartbeat.tick().await;
        loop {
            select! {
                _ = &mut shutdown => break,
                _ = heartbeat.tick() => {
                    if current_timestamp() >= expires_at {
                        break;
                    }
                    yield Event::comment("heartbeat");
                }
                recv = rx.recv() => {
                    match recv {
                        Ok(msg) => {
                            if msg.seq <= last_seq {
                                continue;
                            }
                            if msg.burn_after_reading && !store.consume_burn_message(&id, msg.seq) {
                                continue;
                            }
                            last_seq = msg.seq;
                            yield Event::json(&msg).event("message").id(msg.seq.to_string());
                        }
                        Err(RecvError::Lagged(_)) => {
                            yield Event::comment("lagged");
                        }
                        Err(RecvError::Closed) => break,
                    }
                }
            }
        }
    })
}

// ── Scoped Ephemeral Agent Tokens ─────────────────────────────────────────────

#[utoipa::path(
    post,
    path = "/api/tokens",
    request_body = MintTokenRequest,
    responses(
        (status = 200, description = "Scoped ephemeral token minted", body = MintTokenResponse),
        (status = 400, description = "Invalid token request", body = ApiError),
        (status = 401, description = "Operator authentication required", body = ApiError),
        (status = 403, description = "Forbidden", body = ApiError),
    )
)]
#[post("/api/tokens", data = "<body>")]
pub(super) async fn mint_token_api(
    _rate: ReadRateLimit,
    _issuer: RequireTokenIssuer,
    tokens: &State<SharedEphemeralTokenStore>,
    body: Result<Json<MintTokenRequest>, rocket::serde::json::Error<'_>>,
) -> Result<Json<MintTokenResponse>, (Status, Json<ApiError>)> {
    let req = match body {
        Ok(json) => json.into_inner(),
        Err(_) => {
            return Err((
                Status::BadRequest,
                Json(ApiError::new("invalid_request", "Invalid JSON request")),
            ));
        }
    };
    tokens.mint(req).map(Json).map_err(|msg| {
        (
            Status::BadRequest,
            Json(ApiError::new("invalid_request", msg)),
        )
    })
}

#[utoipa::path(
    get,
    path = "/api/tokens",
    responses(
        (status = 200, description = "Active scoped token metadata", body = ListTokensResponse),
        (status = 401, description = "Operator authentication required", body = ApiError),
    )
)]
#[get("/api/tokens")]
pub(super) async fn list_tokens_api(
    _rate: ReadRateLimit,
    _issuer: RequireTokenIssuer,
    tokens: &State<SharedEphemeralTokenStore>,
) -> Json<ListTokensResponse> {
    Json(ListTokensResponse {
        tokens: tokens.list(),
    })
}

#[utoipa::path(
    delete,
    path = "/api/tokens/{id}",
    params(("id" = String, Path, description = "Token identifier")),
    responses(
        (status = 200, description = "Token revoked", body = RevokeTokenResponse),
        (status = 401, description = "Operator authentication required", body = ApiError),
        (status = 404, description = "Token not found", body = ApiError),
    )
)]
#[delete("/api/tokens/<id>")]
pub(super) async fn revoke_token_api(
    _rate: ReadRateLimit,
    _issuer: RequireTokenIssuer,
    tokens: &State<SharedEphemeralTokenStore>,
    id: &str,
) -> Result<Json<RevokeTokenResponse>, (Status, Json<ApiError>)> {
    if !id.starts_with("tok_") || id.len() > 64 {
        return Err((
            Status::NotFound,
            Json(ApiError::new("token_not_found", "Token not found")),
        ));
    }
    if tokens.revoke(id) {
        Ok(Json(RevokeTokenResponse {
            id: id.to_owned(),
            revoked: true,
        }))
    } else {
        Err((
            Status::NotFound,
            Json(ApiError::new("token_not_found", "Token not found")),
        ))
    }
}
