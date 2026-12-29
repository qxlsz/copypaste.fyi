use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use nanoid::nanoid;
use rand::rngs::SysRng;
use rand::TryRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::broadcast;
use utoipa::ToSchema;

use super::time::current_timestamp;
use super::typed_content::{
    extract_typed_bundle, validate_content_type, validate_typed_bundle, validate_typed_payload,
    TypedBundle, TypedBundleFile, CONTENT_TYPE_BUNDLE, CONTENT_TYPE_PLAIN,
};

pub const DEFAULT_CHANNEL_TTL_SECS: u64 = 3600; // 1 hour
pub const MIN_CHANNEL_TTL_SECS: u64 = 60;
pub const MAX_CHANNEL_TTL_SECS: u64 = 86_400; // 24 hours
pub const DEFAULT_CHANNEL_MAX_MESSAGES: usize = 100;
pub const MAX_CHANNEL_MESSAGES: usize = 500;
pub const MAX_CHANNEL_TOTAL_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MAX_CHANNEL_MESSAGE_BYTES: usize = 256 * 1024; // 256 KiB
const MAX_ACTIVE_CHANNELS: usize = 2_000;
const BROADCAST_CAPACITY: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, Default, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelRequest {
    #[serde(default, alias = "ttl_seconds")]
    pub ttl_seconds: Option<u64>,
    #[serde(default, alias = "max_messages")]
    pub max_messages: Option<usize>,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelResponse {
    pub channel_id: String,
    pub read_token: String,
    pub write_token: String,
    pub expires_at: i64,
    pub max_messages: usize,
    pub stream_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostChannelMessageRequest {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default, alias = "paste_id")]
    pub paste_id: Option<String>,
    #[serde(default, alias = "content_type")]
    pub content_type: Option<String>,
    #[serde(default)]
    pub files: Option<Vec<TypedBundleFile>>,
    #[serde(default)]
    pub sender: Option<String>,
    #[serde(default, alias = "burn_after_reading")]
    pub burn: bool,
    #[serde(default, alias = "ttl_seconds")]
    pub ttl_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMessage {
    pub seq: u64,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste_id: Option<String>,
    pub content_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle: Option<TypedBundle>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    pub burn_after_reading: bool,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PostChannelMessageResponse {
    pub channel_id: String,
    pub message_id: String,
    pub seq: u64,
    pub content_type: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReadChannelResponse {
    pub channel_id: String,
    pub messages: Vec<ChannelMessage>,
    pub next_cursor: u64,
    pub has_more: bool,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelError {
    BadRequest(&'static str),
    PayloadTooLarge(&'static str),
    NotFound,
    Unauthorized,
    Forbidden,
}

struct StoredChannel {
    read_token_hash: [u8; 32],
    write_token_hash: [u8; 32],
    expires_at: i64,
    created_at: i64,
    max_messages: usize,
    next_seq: u64,
    total_bytes: usize,
    messages: VecDeque<ChannelMessage>,
    broadcaster: broadcast::Sender<ChannelMessage>,
}

impl StoredChannel {
    fn purge_expired_messages(&mut self, now: i64) {
        self.messages
            .retain(|msg| msg.expires_at.is_none_or(|exp| exp > now));
        self.total_bytes = self.messages.iter().map(message_size_bytes).sum();
    }
}

fn message_size_bytes(msg: &ChannelMessage) -> usize {
    msg.content.as_ref().map_or(0, String::len)
        + msg.paste_id.as_ref().map_or(0, String::len)
        + msg.sender.as_ref().map_or(0, String::len)
        + msg.content_type.len()
        + 64
}

fn hash_token(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn generate_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS randomness unavailable");
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

pub fn is_valid_channel_id(id: &str) -> bool {
    id.starts_with("ch_")
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn is_valid_paste_ref(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub struct ChannelStore {
    channels: Mutex<HashMap<String, StoredChannel>>,
    max_channels: usize,
}

pub type SharedChannelStore = Arc<ChannelStore>;

impl Default for ChannelStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ChannelStore {
    pub fn new() -> Self {
        Self {
            channels: Mutex::new(HashMap::new()),
            max_channels: MAX_ACTIVE_CHANNELS,
        }
    }

    pub fn create_channel(
        &self,
        req: CreateChannelRequest,
    ) -> Result<CreateChannelResponse, ChannelError> {
        let ttl = req.ttl_seconds.unwrap_or(DEFAULT_CHANNEL_TTL_SECS);
        if !(MIN_CHANNEL_TTL_SECS..=MAX_CHANNEL_TTL_SECS).contains(&ttl) {
            return Err(ChannelError::BadRequest(
                "ttl_seconds must be between 60 and 86400",
            ));
        }
        let max_messages = req.max_messages.unwrap_or(DEFAULT_CHANNEL_MAX_MESSAGES);
        if max_messages == 0 || max_messages > MAX_CHANNEL_MESSAGES {
            return Err(ChannelError::BadRequest(
                "max_messages must be between 1 and 500",
            ));
        }
        if let Some(ref label) = req.label {
            if label.len() > 128 || label.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err(ChannelError::BadRequest(
                    "label must be at most 128 printable UTF-8 bytes",
                ));
            }
        }

        let now = current_timestamp();
        let expires_at = now.saturating_add(ttl as i64);
        let channel_id = format!("ch_{}", nanoid!(24));
        let read_token = generate_token("cpr_");
        let write_token = generate_token("cpw_");
        let (broadcaster, _) = broadcast::channel(BROADCAST_CAPACITY);

        let mut map = self.channels.lock().unwrap();
        if map.len() >= self.max_channels {
            map.retain(|_, ch| ch.expires_at > now);
            if map.len() >= self.max_channels {
                if let Some(oldest) = map
                    .iter()
                    .min_by_key(|(_, ch)| ch.created_at)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest);
                }
            }
        }

        map.insert(
            channel_id.clone(),
            StoredChannel {
                read_token_hash: hash_token(&read_token),
                write_token_hash: hash_token(&write_token),
                expires_at,
                created_at: now,
                max_messages,
                next_seq: 0,
                total_bytes: 0,
                messages: VecDeque::new(),
                broadcaster,
            },
        );

        Ok(CreateChannelResponse {
            stream_url: format!("/api/channels/{channel_id}/stream"),
            channel_id,
            read_token,
            write_token,
            expires_at,
            max_messages,
        })
    }

    pub fn post_message(
        &self,
        channel_id: &str,
        write_token: &str,
        req: PostChannelMessageRequest,
    ) -> Result<PostChannelMessageResponse, ChannelError> {
        if !is_valid_channel_id(channel_id) {
            return Err(ChannelError::NotFound);
        }
        if write_token.trim().is_empty() {
            return Err(ChannelError::Unauthorized);
        }

        // Validate sender label
        let sender = match req.sender {
            Some(s) => {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.len() > 64 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
                    return Err(ChannelError::BadRequest(
                        "sender must be at most 64 printable UTF-8 bytes",
                    ));
                } else {
                    Some(trimmed.to_owned())
                }
            }
            None => None,
        };

        // Validate optional paste reference
        let paste_id = match req.paste_id {
            Some(pid) => {
                let trimmed = pid.trim();
                if !is_valid_paste_ref(trimmed) {
                    return Err(ChannelError::BadRequest("Invalid paste_id"));
                }
                Some(trimmed.to_owned())
            }
            None => None,
        };

        // Resolve typed payload or bundle files
        let (content_type, content, bundle) = if let Some(files) = req.files {
            if req.content.is_some() {
                return Err(ChannelError::BadRequest(
                    "Provide either files or content, not both",
                ));
            }
            if let Some(ref ct) = req.content_type {
                let validated = validate_content_type(ct).map_err(ChannelError::BadRequest)?;
                if validated != CONTENT_TYPE_BUNDLE {
                    return Err(ChannelError::BadRequest(
                        "files requires content_type application/vnd.copypaste.bundle+json",
                    ));
                }
            }
            let b = TypedBundle { files };
            let canonical = validate_typed_bundle(&b, MAX_CHANNEL_MESSAGE_BYTES)
                .map_err(ChannelError::BadRequest)?;
            (CONTENT_TYPE_BUNDLE.to_owned(), Some(canonical), Some(b))
        } else if let Some(raw_content) = req.content {
            if raw_content.len() > MAX_CHANNEL_MESSAGE_BYTES {
                return Err(ChannelError::PayloadTooLarge(
                    "Channel message exceeds 256 KiB limit",
                ));
            }
            let ct = match req.content_type.as_deref() {
                Some(ct) => validate_content_type(ct).map_err(ChannelError::BadRequest)?,
                None => CONTENT_TYPE_PLAIN,
            };
            let canonical = validate_typed_payload(ct, &raw_content, MAX_CHANNEL_MESSAGE_BYTES)
                .map_err(ChannelError::BadRequest)?;
            let parsed_bundle = extract_typed_bundle(Some(ct), &canonical);
            (ct.to_owned(), Some(canonical), parsed_bundle)
        } else if paste_id.is_some() {
            let ct = match req.content_type.as_deref() {
                Some(ct) => validate_content_type(ct).map_err(ChannelError::BadRequest)?,
                None => CONTENT_TYPE_PLAIN,
            };
            (ct.to_owned(), None, None)
        } else {
            return Err(ChannelError::BadRequest(
                "Channel message must include content, files, or paste_id",
            ));
        };

        let now = current_timestamp();
        let candidate_hash = hash_token(write_token);

        let mut map = self.channels.lock().unwrap();
        let channel = map.get_mut(channel_id).ok_or(ChannelError::NotFound)?;
        if channel.expires_at <= now {
            map.remove(channel_id);
            return Err(ChannelError::NotFound);
        }

        let is_write: bool = channel.write_token_hash.ct_eq(&candidate_hash).into();
        let is_read: bool = channel.read_token_hash.ct_eq(&candidate_hash).into();
        if !is_write {
            return Err(if is_read {
                ChannelError::Forbidden
            } else {
                ChannelError::Unauthorized
            });
        }

        channel.purge_expired_messages(now);

        let msg_expires_at = match req.ttl_seconds {
            Some(ttl) if ttl == 0 || ttl > MAX_CHANNEL_TTL_SECS => {
                return Err(ChannelError::BadRequest(
                    "message ttl_seconds must be between 1 and 86400",
                ));
            }
            Some(ttl) => Some(now.saturating_add(ttl as i64).min(channel.expires_at)),
            None => Some(channel.expires_at),
        };

        let message_id = format!("msg_{}", nanoid!(16));
        channel.next_seq = channel.next_seq.saturating_add(1);
        let seq = channel.next_seq;

        let msg = ChannelMessage {
            seq,
            id: message_id.clone(),
            content,
            paste_id,
            content_type: content_type.clone(),
            bundle,
            sender,
            burn_after_reading: req.burn,
            created_at: now,
            expires_at: msg_expires_at,
        };

        let msg_bytes = message_size_bytes(&msg);
        // Enforce bounded queue & byte cap by evicting oldest messages.
        while channel.messages.len() >= channel.max_messages
            || channel.total_bytes.saturating_add(msg_bytes) > MAX_CHANNEL_TOTAL_BYTES
        {
            if let Some(evicted) = channel.messages.pop_front() {
                channel.total_bytes = channel
                    .total_bytes
                    .saturating_sub(message_size_bytes(&evicted));
            } else {
                break;
            }
        }

        channel.total_bytes = channel.total_bytes.saturating_add(msg_bytes);
        channel.messages.push_back(msg.clone());
        let _ = channel.broadcaster.send(msg);

        Ok(PostChannelMessageResponse {
            channel_id: channel_id.to_owned(),
            message_id,
            seq,
            content_type,
            created_at: now,
            expires_at: msg_expires_at,
        })
    }

    /// Poll or drain messages from a channel with cursor (`after_seq`).
    /// Messages with `burn_after_reading: true` are always removed upon read.
    pub fn read_messages(
        &self,
        channel_id: &str,
        read_token: &str,
        after_seq: u64,
        limit: usize,
        drain: bool,
    ) -> Result<ReadChannelResponse, ChannelError> {
        if !is_valid_channel_id(channel_id) {
            return Err(ChannelError::NotFound);
        }
        if read_token.trim().is_empty() {
            return Err(ChannelError::Unauthorized);
        }
        let limit = limit.clamp(1, 100);
        let now = current_timestamp();
        let candidate_hash = hash_token(read_token);

        let mut map = self.channels.lock().unwrap();
        let channel = map.get_mut(channel_id).ok_or(ChannelError::NotFound)?;
        if channel.expires_at <= now {
            map.remove(channel_id);
            return Err(ChannelError::NotFound);
        }

        let is_read: bool = channel.read_token_hash.ct_eq(&candidate_hash).into();
        let is_write: bool = channel.write_token_hash.ct_eq(&candidate_hash).into();
        if !is_read {
            return Err(if is_write {
                ChannelError::Forbidden
            } else {
                ChannelError::Unauthorized
            });
        }

        channel.purge_expired_messages(now);

        let mut returned = Vec::new();
        let mut has_more = false;
        let mut removed_seqs = Vec::new();

        for msg in &channel.messages {
            if msg.seq <= after_seq {
                continue;
            }
            if returned.len() >= limit {
                has_more = true;
                break;
            }
            if drain || msg.burn_after_reading {
                removed_seqs.push(msg.seq);
            }
            returned.push(msg.clone());
        }

        if !removed_seqs.is_empty() {
            channel.messages.retain(|m| !removed_seqs.contains(&m.seq));
            channel.total_bytes = channel.messages.iter().map(message_size_bytes).sum();
        }

        let next_cursor = returned.last().map(|m| m.seq).unwrap_or(after_seq);

        Ok(ReadChannelResponse {
            channel_id: channel_id.to_owned(),
            messages: returned,
            next_cursor,
            has_more,
            expires_at: channel.expires_at,
        })
    }

    /// Authenticate a read subscriber and return any queued backlog after
    /// `after_seq` plus a live broadcast receiver for subsequent drops.
    pub fn subscribe(
        &self,
        channel_id: &str,
        read_token: &str,
        after_seq: u64,
    ) -> Result<
        (
            Vec<ChannelMessage>,
            broadcast::Receiver<ChannelMessage>,
            i64,
        ),
        ChannelError,
    > {
        if !is_valid_channel_id(channel_id) {
            return Err(ChannelError::NotFound);
        }
        if read_token.trim().is_empty() {
            return Err(ChannelError::Unauthorized);
        }
        let now = current_timestamp();
        let candidate_hash = hash_token(read_token);

        let mut map = self.channels.lock().unwrap();
        let channel = map.get_mut(channel_id).ok_or(ChannelError::NotFound)?;
        if channel.expires_at <= now {
            map.remove(channel_id);
            return Err(ChannelError::NotFound);
        }

        let is_read: bool = channel.read_token_hash.ct_eq(&candidate_hash).into();
        let is_write: bool = channel.write_token_hash.ct_eq(&candidate_hash).into();
        if !is_read {
            return Err(if is_write {
                ChannelError::Forbidden
            } else {
                ChannelError::Unauthorized
            });
        }

        channel.purge_expired_messages(now);
        let rx = channel.broadcaster.subscribe();

        let mut backlog = Vec::new();
        let mut burned_seqs = Vec::new();
        for msg in &channel.messages {
            if msg.seq > after_seq {
                if msg.burn_after_reading {
                    burned_seqs.push(msg.seq);
                }
                backlog.push(msg.clone());
            }
        }
        if !burned_seqs.is_empty() {
            channel.messages.retain(|m| !burned_seqs.contains(&m.seq));
            channel.total_bytes = channel.messages.iter().map(message_size_bytes).sum();
        }

        Ok((backlog, rx, channel.expires_at))
    }

    /// Consume a burn-after-reading message when delivered over SSE so it cannot
    /// also be re-read via polling later.
    pub fn consume_burn_message(&self, channel_id: &str, seq: u64) -> bool {
        let mut map = self.channels.lock().unwrap();
        let Some(channel) = map.get_mut(channel_id) else {
            return false;
        };
        let before = channel.messages.len();
        channel
            .messages
            .retain(|m| !(m.seq == seq && m.burn_after_reading));
        let removed = channel.messages.len() != before;
        if removed {
            channel.total_bytes = channel.messages.iter().map(message_size_bytes).sum();
        }
        removed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_read_write_token_isolation_and_cursor_drain() {
        let store = ChannelStore::new();
        let ch = store
            .create_channel(CreateChannelRequest::default())
            .unwrap();
        assert!(ch.channel_id.starts_with("ch_"));
        assert!(ch.read_token.starts_with("cpr_"));
        assert!(ch.write_token.starts_with("cpw_"));
        assert_ne!(ch.read_token, ch.write_token);

        // Read token cannot write
        assert_eq!(
            store.post_message(
                &ch.channel_id,
                &ch.read_token,
                PostChannelMessageRequest {
                    content: Some("nope".into()),
                    ..Default::default()
                }
            ),
            Err(ChannelError::Forbidden)
        );
        // Wrong token rejected
        assert_eq!(
            store.post_message(
                &ch.channel_id,
                "cpw_invalid",
                PostChannelMessageRequest {
                    content: Some("nope".into()),
                    ..Default::default()
                }
            ),
            Err(ChannelError::Unauthorized)
        );

        // Write token posts two messages (one normal, one burn)
        let m1 = store
            .post_message(
                &ch.channel_id,
                &ch.write_token,
                PostChannelMessageRequest {
                    content: Some("first".into()),
                    sender: Some("agent-a".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(m1.seq, 1);

        let m2 = store
            .post_message(
                &ch.channel_id,
                &ch.write_token,
                PostChannelMessageRequest {
                    content: Some("burn-me".into()),
                    burn: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(m2.seq, 2);

        // Write token cannot read
        assert_eq!(
            store.read_messages(&ch.channel_id, &ch.write_token, 0, 50, false),
            Err(ChannelError::Forbidden)
        );

        // Read token sees both; burn message is consumed on first read
        let r1 = store
            .read_messages(&ch.channel_id, &ch.read_token, 0, 50, false)
            .unwrap();
        assert_eq!(r1.messages.len(), 2);
        assert_eq!(r1.next_cursor, 2);

        // Reading again from cursor 0 only sees the non-burn message
        let r2 = store
            .read_messages(&ch.channel_id, &ch.read_token, 0, 50, true)
            .unwrap();
        assert_eq!(r2.messages.len(), 1);
        assert_eq!(r2.messages[0].content.as_deref(), Some("first"));

        // After drain, queue is empty
        let r3 = store
            .read_messages(&ch.channel_id, &ch.read_token, 0, 50, false)
            .unwrap();
        assert!(r3.messages.is_empty());
    }

    #[test]
    fn broadcast_delivers_live_messages_and_validates_bundles() {
        let store = ChannelStore::new();
        let ch = store
            .create_channel(CreateChannelRequest::default())
            .unwrap();

        let (backlog, mut rx, _) = store.subscribe(&ch.channel_id, &ch.read_token, 0).unwrap();
        assert!(backlog.is_empty());

        // Path traversal in bundle rejected
        assert!(store
            .post_message(
                &ch.channel_id,
                &ch.write_token,
                PostChannelMessageRequest {
                    files: Some(vec![TypedBundleFile {
                        path: "../escape.txt".into(),
                        language: None,
                        content: "bad".into(),
                    }]),
                    ..Default::default()
                }
            )
            .is_err());

        // Valid bundle accepted and broadcast
        let posted = store
            .post_message(
                &ch.channel_id,
                &ch.write_token,
                PostChannelMessageRequest {
                    files: Some(vec![TypedBundleFile {
                        path: "src/app.ts".into(),
                        language: Some("typescript".into()),
                        content: "export const ok = true;".into(),
                    }]),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(posted.content_type, CONTENT_TYPE_BUNDLE);

        let received = rx.try_recv().unwrap();
        assert_eq!(received.seq, 1);
        assert_eq!(
            received.bundle.as_ref().unwrap().files[0].path,
            "src/app.ts"
        );
    }
}
