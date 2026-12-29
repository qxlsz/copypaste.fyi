//! Privacy-preserving real-time operator telemetry, latency histograms, and
//! Prometheus text exposition (`0.0.4`).
//!
//! Strictly aggregate-only: zero IP addresses, zero paste IDs, zero user-agents,
//! zero paste content, and zero secrets are ever stored or emitted.

use std::collections::VecDeque;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rocket::fairing::{Fairing, Info, Kind};
use rocket::{Request, Response, State};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use utoipa::ToSchema;

use crate::{AggregateMetricTotals, MetricEventKind, MetricSource, StoreStats};

use super::models::StatsSummaryResponse;
use super::time::current_timestamp;

pub type SharedTelemetry = Arc<TelemetryStore>;

/// Fixed Prometheus histogram bucket upper bounds in milliseconds.
const LATENCY_BUCKET_BOUNDS_MS: [f64; 12] = [
    1.0, 2.5, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0, 5000.0,
];
const LATENCY_BUCKET_COUNT: usize = 13; // 12 finite bounds + +Inf
const LATENCY_RING_CAPACITY: usize = 1024;

/// Live sliding timeline uses 10-second buckets over the last 5 minutes (30 buckets).
const LIVE_BUCKET_SECS: i64 = 10;
const LIVE_WINDOW_SECS: i64 = 300;
const LIVE_MAX_BUCKETS: usize = 30;
const BROADCAST_CAPACITY: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LatencySummary {
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub samples: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryTotals {
    pub creates: u64,
    pub reads: u64,
    pub burn_reads: u64,
    pub denied_requests: u64,
    pub burst_blocks: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SourceCounts {
    pub web: u64,
    pub mcp: u64,
    pub cli: u64,
    pub api: u64,
    pub other: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LiveBucketPoint {
    /// Start of the 10-second UTC bucket (Unix epoch seconds).
    pub at: i64,
    pub requests: u64,
    pub creates: u64,
    pub reads: u64,
    pub burn_reads: u64,
    pub denied_requests: u64,
    pub burst_blocks: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DurableWindowTotals {
    #[serde(rename = "1h")]
    pub h1: AggregateMetricTotals,
    #[serde(rename = "24h")]
    pub h24: AggregateMetricTotals,
    #[serde(rename = "7d")]
    pub d7: AggregateMetricTotals,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySnapshot {
    pub timestamp: i64,
    pub started_at: i64,
    pub uptime_seconds: u64,
    pub backend: String,
    pub pageviews: u64,
    pub requests_per_minute: f64,
    pub latency_ms: LatencySummary,
    pub totals: TelemetryTotals,
    pub burn_read_ratio: f64,
    pub by_source: SourceCounts,
    pub live_series: Vec<LiveBucketPoint>,
    pub windows: DurableWindowTotals,
    pub summary: StatsSummaryResponse,
}

struct LatencyRing {
    samples_us: Vec<u32>,
    next_index: usize,
    filled: bool,
}

impl Default for LatencyRing {
    fn default() -> Self {
        Self {
            samples_us: Vec::with_capacity(LATENCY_RING_CAPACITY),
            next_index: 0,
            filled: false,
        }
    }
}

impl LatencyRing {
    fn push(&mut self, micros: u32) {
        if self.samples_us.len() < LATENCY_RING_CAPACITY {
            self.samples_us.push(micros);
            if self.samples_us.len() == LATENCY_RING_CAPACITY {
                self.filled = true;
            }
        } else {
            self.samples_us[self.next_index] = micros;
            self.next_index = (self.next_index + 1) % LATENCY_RING_CAPACITY;
            self.filled = true;
        }
    }

    fn percentiles(&self) -> LatencySummary {
        let len = self.samples_us.len();
        if len == 0 {
            return LatencySummary::default();
        }
        let mut sorted = self.samples_us.clone();
        sorted.sort_unstable();
        LatencySummary {
            p50: round2(percentile_ms(&sorted, 0.50)),
            p95: round2(percentile_ms(&sorted, 0.95)),
            p99: round2(percentile_ms(&sorted, 0.99)),
            samples: len as u64,
        }
    }
}

fn percentile_ms(sorted_us: &[u32], quantile: f64) -> f64 {
    if sorted_us.is_empty() {
        return 0.0;
    }
    let idx = ((sorted_us.len() as f64) * quantile).ceil() as usize;
    let clamped = idx.saturating_sub(1).min(sorted_us.len() - 1);
    (sorted_us[clamped] as f64) / 1000.0
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

const fn floor_live_bucket(timestamp_secs: i64) -> i64 {
    timestamp_secs - timestamp_secs.rem_euclid(LIVE_BUCKET_SECS)
}

pub struct TelemetryStore {
    started_at: i64,
    started_instant: Instant,
    http_2xx: AtomicU64,
    http_4xx: AtomicU64,
    http_5xx: AtomicU64,
    creates: AtomicU64,
    reads: AtomicU64,
    burn_reads: AtomicU64,
    denied_requests: AtomicU64,
    burst_blocks: AtomicU64,
    source_web: AtomicU64,
    source_mcp: AtomicU64,
    source_cli: AtomicU64,
    source_api: AtomicU64,
    source_other: AtomicU64,
    latency_buckets: [AtomicU64; LATENCY_BUCKET_COUNT],
    latency_sum_micros: AtomicU64,
    latency_count: AtomicU64,
    latency_ring: Mutex<LatencyRing>,
    live_ring: Mutex<VecDeque<LiveBucketPoint>>,
    notify: broadcast::Sender<()>,
}

impl Default for TelemetryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl TelemetryStore {
    pub fn new() -> Self {
        let (notify, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            started_at: current_timestamp(),
            started_instant: Instant::now(),
            http_2xx: AtomicU64::new(0),
            http_4xx: AtomicU64::new(0),
            http_5xx: AtomicU64::new(0),
            creates: AtomicU64::new(0),
            reads: AtomicU64::new(0),
            burn_reads: AtomicU64::new(0),
            denied_requests: AtomicU64::new(0),
            burst_blocks: AtomicU64::new(0),
            source_web: AtomicU64::new(0),
            source_mcp: AtomicU64::new(0),
            source_cli: AtomicU64::new(0),
            source_api: AtomicU64::new(0),
            source_other: AtomicU64::new(0),
            latency_buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            latency_sum_micros: AtomicU64::new(0),
            latency_count: AtomicU64::new(0),
            latency_ring: Mutex::new(LatencyRing::default()),
            live_ring: Mutex::new(VecDeque::with_capacity(LIVE_MAX_BUCKETS)),
            notify,
        }
    }

    /// Subscribe to real-time telemetry change notifications (used by SSE stream).
    pub fn subscribe(&self) -> broadcast::Receiver<()> {
        self.notify.subscribe()
    }

    /// Wake SSE telemetry subscribers when store inventory changes (e.g. paste revoked).
    pub fn notify_change(&self) {
        let _ = self.notify.send(());
    }

    /// Observe an HTTP request duration and coarse status class.
    pub fn observe_http_request(&self, duration: Duration, status_code: u16) {
        self.observe_http_request_at(duration, status_code, current_timestamp());
    }

    pub fn observe_http_request_at(
        &self,
        duration: Duration,
        status_code: u16,
        timestamp_secs: i64,
    ) {
        match status_code {
            200..=399 => {
                self.http_2xx.fetch_add(1, Ordering::Relaxed);
            }
            400..=499 => {
                self.http_4xx.fetch_add(1, Ordering::Relaxed);
            }
            500..=599 => {
                self.http_5xx.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }

        let micros_u128 = duration.as_micros();
        let micros_u64 = micros_u128.min(u64::MAX as u128) as u64;
        let micros_u32 = micros_u128.min(u32::MAX as u128) as u32;
        let ms = (micros_u64 as f64) / 1000.0;

        self.latency_count.fetch_add(1, Ordering::Relaxed);
        self.latency_sum_micros
            .fetch_add(micros_u64, Ordering::Relaxed);

        for (index, bound) in LATENCY_BUCKET_BOUNDS_MS.iter().enumerate() {
            if ms <= *bound {
                self.latency_buckets[index].fetch_add(1, Ordering::Relaxed);
            }
        }
        self.latency_buckets[LATENCY_BUCKET_COUNT - 1].fetch_add(1, Ordering::Relaxed);

        if let Ok(mut ring) = self.latency_ring.lock() {
            ring.push(micros_u32);
        }

        self.update_live_bucket(timestamp_secs, |bucket| {
            bucket.requests = bucket.requests.saturating_add(1);
        });
    }

    /// Record a coarse paste/API event and notify active SSE listeners.
    pub fn record_event(&self, event: MetricEventKind, source: MetricSource) {
        self.record_event_at(event, source, current_timestamp());
    }

    pub fn record_event_at(
        &self,
        event: MetricEventKind,
        source: MetricSource,
        timestamp_secs: i64,
    ) {
        match event {
            MetricEventKind::Create => {
                self.creates.fetch_add(1, Ordering::Relaxed);
            }
            MetricEventKind::Read => {
                self.reads.fetch_add(1, Ordering::Relaxed);
            }
            MetricEventKind::BurnRead => {
                self.burn_reads.fetch_add(1, Ordering::Relaxed);
            }
            MetricEventKind::DeniedRequest => {
                self.denied_requests.fetch_add(1, Ordering::Relaxed);
            }
        }
        self.bump_source(source);
        self.update_live_bucket(timestamp_secs, |bucket| match event {
            MetricEventKind::Create => bucket.creates = bucket.creates.saturating_add(1),
            MetricEventKind::Read => bucket.reads = bucket.reads.saturating_add(1),
            MetricEventKind::BurnRead => bucket.burn_reads = bucket.burn_reads.saturating_add(1),
            MetricEventKind::DeniedRequest => {
                bucket.denied_requests = bucket.denied_requests.saturating_add(1)
            }
        });
        let _ = self.notify.send(());
    }

    /// Record an adaptive burst block (also increments denied_requests) and notify SSE listeners.
    pub fn record_burst_block(&self, source: MetricSource) {
        self.record_burst_block_at(source, current_timestamp());
    }

    pub fn record_burst_block_at(&self, source: MetricSource, timestamp_secs: i64) {
        self.burst_blocks.fetch_add(1, Ordering::Relaxed);
        self.denied_requests.fetch_add(1, Ordering::Relaxed);
        self.bump_source(source);
        self.update_live_bucket(timestamp_secs, |bucket| {
            bucket.burst_blocks = bucket.burst_blocks.saturating_add(1);
            bucket.denied_requests = bucket.denied_requests.saturating_add(1);
        });
        let _ = self.notify.send(());
    }

    /// Notify SSE listeners on pageview or other aggregate change.
    pub fn notify_update(&self) {
        let _ = self.notify.send(());
    }

    fn bump_source(&self, source: MetricSource) {
        let counter = match source {
            MetricSource::Web => &self.source_web,
            MetricSource::Mcp => &self.source_mcp,
            MetricSource::Cli => &self.source_cli,
            MetricSource::Api => &self.source_api,
            MetricSource::Other => &self.source_other,
        };
        counter.fetch_add(1, Ordering::Relaxed);
    }

    fn update_live_bucket(&self, timestamp_secs: i64, update: impl FnOnce(&mut LiveBucketPoint)) {
        let bucket_at = floor_live_bucket(timestamp_secs);
        let cutoff = floor_live_bucket(timestamp_secs.saturating_sub(LIVE_WINDOW_SECS));
        if let Ok(mut ring) = self.live_ring.lock() {
            while ring.front().is_some_and(|front| front.at < cutoff) {
                ring.pop_front();
            }
            if let Some(last) = ring.back_mut() {
                if last.at == bucket_at {
                    update(last);
                    return;
                }
            }
            let mut point = LiveBucketPoint {
                at: bucket_at,
                ..Default::default()
            };
            update(&mut point);
            ring.push_back(point);
            while ring.len() > LIVE_MAX_BUCKETS {
                ring.pop_front();
            }
        }
    }

    pub fn latency_summary(&self) -> LatencySummary {
        let mut summary = self
            .latency_ring
            .lock()
            .map(|ring| ring.percentiles())
            .unwrap_or_default();
        summary.samples = self.latency_count.load(Ordering::Relaxed);
        summary
    }

    pub fn totals(&self) -> TelemetryTotals {
        TelemetryTotals {
            creates: self.creates.load(Ordering::Relaxed),
            reads: self.reads.load(Ordering::Relaxed),
            burn_reads: self.burn_reads.load(Ordering::Relaxed),
            denied_requests: self.denied_requests.load(Ordering::Relaxed),
            burst_blocks: self.burst_blocks.load(Ordering::Relaxed),
        }
    }

    pub fn by_source(&self) -> SourceCounts {
        SourceCounts {
            web: self.source_web.load(Ordering::Relaxed),
            mcp: self.source_mcp.load(Ordering::Relaxed),
            cli: self.source_cli.load(Ordering::Relaxed),
            api: self.source_api.load(Ordering::Relaxed),
            other: self.source_other.load(Ordering::Relaxed),
        }
    }

    pub fn burn_read_ratio(&self) -> f64 {
        let reads = self.reads.load(Ordering::Relaxed);
        let burn_reads = self.burn_reads.load(Ordering::Relaxed);
        let total = reads.saturating_add(burn_reads);
        if total == 0 {
            0.0
        } else {
            round4((burn_reads as f64) / (total as f64))
        }
    }

    fn live_series_and_rpm(&self, now_secs: i64) -> (Vec<LiveBucketPoint>, f64) {
        let cutoff = floor_live_bucket(now_secs.saturating_sub(LIVE_WINDOW_SECS));
        let rpm_cutoff = floor_live_bucket(now_secs.saturating_sub(60));
        let points: Vec<LiveBucketPoint> = self
            .live_ring
            .lock()
            .map(|ring| {
                ring.iter()
                    .filter(|point| point.at >= cutoff)
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let recent_requests: u64 = points
            .iter()
            .filter(|point| point.at >= rpm_cutoff)
            .map(|point| point.requests)
            .sum();
        let elapsed_secs = self
            .started_instant
            .elapsed()
            .as_secs_f64()
            .clamp(1.0, 60.0);
        let rpm = round2((recent_requests as f64) * (60.0 / elapsed_secs));
        (points, rpm)
    }

    pub fn build_snapshot(
        &self,
        backend: &str,
        store_stats: StoreStats,
        pageviews: u64,
        windows: DurableWindowTotals,
    ) -> TelemetrySnapshot {
        let now = current_timestamp();
        let (live_series, requests_per_minute) = self.live_series_and_rpm(now);
        TelemetrySnapshot {
            timestamp: now,
            started_at: self.started_at,
            uptime_seconds: self.started_instant.elapsed().as_secs(),
            backend: backend.to_string(),
            pageviews,
            requests_per_minute,
            latency_ms: self.latency_summary(),
            totals: self.totals(),
            burn_read_ratio: self.burn_read_ratio(),
            by_source: self.by_source(),
            live_series,
            windows,
            summary: store_stats.into(),
        }
    }

    /// Render aggregate-only Prometheus text exposition format (`0.0.4`).
    pub fn render_prometheus(
        &self,
        backend: &str,
        store_stats: &StoreStats,
        pageviews: u64,
        windows: &DurableWindowTotals,
    ) -> String {
        let backend_label = match backend {
            "sqlite" => "sqlite",
            "redis" => "redis",
            _ => "memory",
        };
        let latency = self.latency_summary();
        let totals = self.totals();
        let sources = self.by_source();
        let burn_ratio = self.burn_read_ratio();
        let uptime = self.started_instant.elapsed().as_secs();
        let sum_seconds = (self.latency_sum_micros.load(Ordering::Relaxed) as f64) / 1_000_000.0;
        let count = self.latency_count.load(Ordering::Relaxed);

        let mut out = String::with_capacity(2048);

        let _ = writeln!(
            out,
            "# HELP copypaste_info Static instance metadata and active storage backend."
        );
        let _ = writeln!(out, "# TYPE copypaste_info gauge");
        let _ = writeln!(out, "copypaste_info{{backend=\"{backend_label}\"}} 1");

        let _ = writeln!(
            out,
            "# HELP copypaste_uptime_seconds Process uptime in seconds."
        );
        let _ = writeln!(out, "# TYPE copypaste_uptime_seconds gauge");
        let _ = writeln!(out, "copypaste_uptime_seconds {uptime}");

        let _ = writeln!(
            out,
            "# HELP copypaste_pastes_total Total pastes tracked by the store."
        );
        let _ = writeln!(out, "# TYPE copypaste_pastes_total gauge");
        let _ = writeln!(out, "copypaste_pastes_total {}", store_stats.total_pastes);

        let _ = writeln!(
            out,
            "# HELP copypaste_pastes_active Active non-expired pastes in the store."
        );
        let _ = writeln!(out, "# TYPE copypaste_pastes_active gauge");
        let _ = writeln!(out, "copypaste_pastes_active {}", store_stats.active_pastes);

        let _ = writeln!(
            out,
            "# HELP copypaste_pastes_expired Expired pastes awaiting cleanup."
        );
        let _ = writeln!(out, "# TYPE copypaste_pastes_expired gauge");
        let _ = writeln!(
            out,
            "copypaste_pastes_expired {}",
            store_stats.expired_pastes
        );

        let _ = writeln!(
            out,
            "# HELP copypaste_pageviews_total Aggregate first-party pageview count."
        );
        let _ = writeln!(out, "# TYPE copypaste_pageviews_total counter");
        let _ = writeln!(out, "copypaste_pageviews_total {pageviews}");

        let _ = writeln!(
            out,
            "# HELP copypaste_events_total Aggregate paste and admission events since start."
        );
        let _ = writeln!(out, "# TYPE copypaste_events_total counter");
        let _ = writeln!(
            out,
            "copypaste_events_total{{event=\"create\"}} {}",
            totals.creates
        );
        let _ = writeln!(
            out,
            "copypaste_events_total{{event=\"read\"}} {}",
            totals.reads
        );
        let _ = writeln!(
            out,
            "copypaste_events_total{{event=\"burn_read\"}} {}",
            totals.burn_reads
        );
        let _ = writeln!(
            out,
            "copypaste_events_total{{event=\"denied\"}} {}",
            totals.denied_requests
        );

        let _ = writeln!(
            out,
            "# HELP copypaste_source_events_total Aggregate events by coarse client surface."
        );
        let _ = writeln!(out, "# TYPE copypaste_source_events_total counter");
        let _ = writeln!(
            out,
            "copypaste_source_events_total{{source=\"web\"}} {}",
            sources.web
        );
        let _ = writeln!(
            out,
            "copypaste_source_events_total{{source=\"mcp\"}} {}",
            sources.mcp
        );
        let _ = writeln!(
            out,
            "copypaste_source_events_total{{source=\"cli\"}} {}",
            sources.cli
        );
        let _ = writeln!(
            out,
            "copypaste_source_events_total{{source=\"api\"}} {}",
            sources.api
        );
        let _ = writeln!(
            out,
            "copypaste_source_events_total{{source=\"other\"}} {}",
            sources.other
        );

        let _ = writeln!(
            out,
            "# HELP copypaste_burn_read_ratio Fraction of paste reads that were burn-after-read."
        );
        let _ = writeln!(out, "# TYPE copypaste_burn_read_ratio gauge");
        let _ = writeln!(out, "copypaste_burn_read_ratio {burn_ratio:.4}");

        let _ = writeln!(
            out,
            "# HELP copypaste_burst_blocks_total Anonymous write requests throttled by adaptive burst defense."
        );
        let _ = writeln!(out, "# TYPE copypaste_burst_blocks_total counter");
        let _ = writeln!(out, "copypaste_burst_blocks_total {}", totals.burst_blocks);

        let _ = writeln!(
            out,
            "# HELP copypaste_http_requests_total HTTP responses observed by coarse status class."
        );
        let _ = writeln!(out, "# TYPE copypaste_http_requests_total counter");
        let _ = writeln!(
            out,
            "copypaste_http_requests_total{{status_class=\"2xx\"}} {}",
            self.http_2xx.load(Ordering::Relaxed)
        );
        let _ = writeln!(
            out,
            "copypaste_http_requests_total{{status_class=\"4xx\"}} {}",
            self.http_4xx.load(Ordering::Relaxed)
        );
        let _ = writeln!(
            out,
            "copypaste_http_requests_total{{status_class=\"5xx\"}} {}",
            self.http_5xx.load(Ordering::Relaxed)
        );

        let _ = writeln!(
            out,
            "# HELP copypaste_request_duration_seconds HTTP request latency histogram in seconds."
        );
        let _ = writeln!(out, "# TYPE copypaste_request_duration_seconds histogram");
        for (index, bound_ms) in LATENCY_BUCKET_BOUNDS_MS.iter().enumerate() {
            let bound_secs = bound_ms / 1000.0;
            let bucket_val = self.latency_buckets[index].load(Ordering::Relaxed);
            let _ = writeln!(
                out,
                "copypaste_request_duration_seconds_bucket{{le=\"{bound_secs}\"}} {bucket_val}"
            );
        }
        let inf_val = self.latency_buckets[LATENCY_BUCKET_COUNT - 1].load(Ordering::Relaxed);
        let _ = writeln!(
            out,
            "copypaste_request_duration_seconds_bucket{{le=\"+Inf\"}} {inf_val}"
        );
        let _ = writeln!(
            out,
            "copypaste_request_duration_seconds_sum {sum_seconds:.6}"
        );
        let _ = writeln!(out, "copypaste_request_duration_seconds_count {count}");

        let _ = writeln!(
            out,
            "# HELP copypaste_request_duration_ms Rolling HTTP request latency percentiles in milliseconds."
        );
        let _ = writeln!(out, "# TYPE copypaste_request_duration_ms gauge");
        let _ = writeln!(
            out,
            "copypaste_request_duration_ms{{quantile=\"0.5\"}} {:.2}",
            latency.p50
        );
        let _ = writeln!(
            out,
            "copypaste_request_duration_ms{{quantile=\"0.95\"}} {:.2}",
            latency.p95
        );
        let _ = writeln!(
            out,
            "copypaste_request_duration_ms{{quantile=\"0.99\"}} {:.2}",
            latency.p99
        );

        let _ = writeln!(
            out,
            "# HELP copypaste_window_events Persistent aggregate event counts across durable windows."
        );
        let _ = writeln!(out, "# TYPE copypaste_window_events gauge");
        for (label, data) in [
            ("1h", &windows.h1),
            ("24h", &windows.h24),
            ("7d", &windows.d7),
        ] {
            let _ = writeln!(
                out,
                "copypaste_window_events{{window=\"{label}\",event=\"create\"}} {}",
                data.creates
            );
            let _ = writeln!(
                out,
                "copypaste_window_events{{window=\"{label}\",event=\"read\"}} {}",
                data.reads
            );
            let _ = writeln!(
                out,
                "copypaste_window_events{{window=\"{label}\",event=\"burn_read\"}} {}",
                data.burn_reads
            );
            let _ = writeln!(
                out,
                "copypaste_window_events{{window=\"{label}\",event=\"denied\"}} {}",
                data.denied_requests
            );
        }

        out
    }
}

struct RequestStart(Instant);

/// Lightweight fairing recording request latency & status class into `TelemetryStore`.
#[derive(Clone, Copy)]
pub struct TelemetryFairing;

#[rocket::async_trait]
impl Fairing for TelemetryFairing {
    fn info(&self) -> Info {
        Info {
            name: "Aggregate Request Latency Telemetry",
            kind: Kind::Request | Kind::Response,
        }
    }

    async fn on_request(&self, request: &mut Request<'_>, _: &mut rocket::Data<'_>) {
        request.local_cache(|| RequestStart(Instant::now()));
    }

    async fn on_response<'r>(&self, request: &'r Request<'_>, response: &mut Response<'r>) {
        // Long-lived SSE streams would artificially distort request latency percentiles.
        let path = request.uri().path().as_str();
        let is_sse = path == "/api/stats/stream"
            || (path.starts_with("/api/streams/") && path.ends_with("/events"))
            || (path.starts_with("/api/channels/") && path.ends_with("/stream"))
            || (path == "/mcp"
                && request
                    .headers()
                    .get("Accept")
                    .any(|v| v.contains("text/event-stream")));
        if is_sse {
            return;
        }
        let start = request.local_cache(|| RequestStart(Instant::now()));
        if let Some(telemetry) = request.rocket().state::<SharedTelemetry>() {
            telemetry.observe_http_request(start.0.elapsed(), response.status().code);
        }
    }
}

/// Convenience helper for Rocket handlers reading `TelemetryStore` from managed state.
pub fn record_telemetry_event(
    telemetry: &State<SharedTelemetry>,
    event: MetricEventKind,
    source: MetricSource,
) {
    telemetry.record_event(event, source);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_percentiles_and_histogram_buckets_are_accurate() {
        let store = TelemetryStore::new();
        // Record 1..=100 ms in ascending order
        for ms in 1u64..=100 {
            store.observe_http_request_at(Duration::from_millis(ms), 200, 1_700_000_000);
        }
        let summary = store.latency_summary();
        assert_eq!(summary.samples, 100);
        assert_eq!(summary.p50, 50.0);
        assert_eq!(summary.p95, 95.0);
        assert_eq!(summary.p99, 99.0);

        // Verify Prometheus buckets are monotonically non-decreasing and end at 100
        let prom = store.render_prometheus(
            "sqlite",
            &StoreStats::default(),
            42,
            &DurableWindowTotals::default(),
        );
        let mut prev = 0u64;
        let mut bucket_lines = 0usize;
        for line in prom.lines() {
            if line.starts_with("copypaste_request_duration_seconds_bucket{") {
                let value: u64 = line.rsplit(' ').next().unwrap().parse().unwrap();
                assert!(value >= prev, "histogram buckets must be cumulative");
                prev = value;
                bucket_lines += 1;
            }
        }
        assert_eq!(bucket_lines, LATENCY_BUCKET_COUNT);
        assert_eq!(prev, 100);
        assert!(prom.contains("copypaste_request_duration_seconds_count 100"));
        assert!(prom.contains("copypaste_info{backend=\"sqlite\"} 1"));
        assert!(prom.contains("copypaste_pageviews_total 42"));
    }

    #[test]
    fn events_update_totals_burn_ratio_sources_and_notify_subscribers() {
        let store = TelemetryStore::new();
        let mut rx = store.subscribe();

        store.record_event_at(MetricEventKind::Create, MetricSource::Web, 1_700_000_010);
        store.record_event_at(MetricEventKind::Read, MetricSource::Mcp, 1_700_000_011);
        store.record_event_at(MetricEventKind::BurnRead, MetricSource::Cli, 1_700_000_012);
        store.record_burst_block_at(MetricSource::Api, 1_700_000_013);

        assert!(rx.try_recv().is_ok());

        let totals = store.totals();
        assert_eq!(totals.creates, 1);
        assert_eq!(totals.reads, 1);
        assert_eq!(totals.burn_reads, 1);
        assert_eq!(totals.burst_blocks, 1);
        assert_eq!(totals.denied_requests, 1);
        assert_eq!(store.burn_read_ratio(), 0.5);

        let sources = store.by_source();
        assert_eq!(sources.web, 1);
        assert_eq!(sources.mcp, 1);
        assert_eq!(sources.cli, 1);
        assert_eq!(sources.api, 1);
        assert_eq!(sources.other, 0);
    }

    #[test]
    fn prometheus_output_contains_durable_windows_and_zero_pii() {
        let store = TelemetryStore::new();
        let windows = DurableWindowTotals {
            h1: AggregateMetricTotals {
                creates: 3,
                reads: 5,
                burn_reads: 1,
                denied_requests: 2,
            },
            h24: AggregateMetricTotals {
                creates: 12,
                reads: 24,
                burn_reads: 4,
                denied_requests: 3,
            },
            d7: AggregateMetricTotals {
                creates: 80,
                reads: 140,
                burn_reads: 19,
                denied_requests: 7,
            },
        };
        let prom = store.render_prometheus("sqlite", &StoreStats::default(), 0, &windows);
        assert!(prom.contains("copypaste_window_events{window=\"1h\",event=\"create\"} 3"));
        assert!(prom.contains("copypaste_window_events{window=\"24h\",event=\"burn_read\"} 4"));
        assert!(prom.contains("copypaste_window_events{window=\"7d\",event=\"denied\"} 7"));
        assert!(!prom.contains("127.0.0.1"));
        assert!(!prom.contains("Authorization"));
    }
}
