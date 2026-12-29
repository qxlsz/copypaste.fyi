# syntax=docker/dockerfile:1

# ─── Stage 1: Build frontend ──────────────────────────────────────────────────
FROM node:26.13.0-trixie-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package*.json ./
COPY frontend/scripts/ ./scripts/
RUN --mount=type=cache,target=/root/.npm CI=true npm ci --prefer-offline
COPY frontend/ ./
RUN npm run build -- --base=/static/dist/

# ─── Stage 2: Build Rust binary ───────────────────────────────────────────────
# Bootstrap from a tag available on both amd64 and arm64.
FROM rust:1.100.0-trixie AS builder
ENV RUSTUP_TOOLCHAIN=1.101.0
RUN rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src/ ./src/
COPY static/ ./static/
# Rocket embeds static/index.html at compile time and serves files under /static.
COPY --from=frontend /app/frontend/dist ./static/dist/
COPY --from=frontend /app/frontend/dist/index.html ./static/index.html
RUN --mount=type=cache,target=/usr/local/cargo/registry cargo build --release --locked --bin copypaste
# Prepare /data with correct ownership for distroless nonroot (UID 65532)
RUN mkdir -p /data && chown 65532:65532 /data && chmod 0700 /data

# ─── Stage 3: Runtime (distroless — no shell, runs as nonroot UID 65532) ─────
FROM gcr.io/distroless/cc-debian13:nonroot AS runtime
COPY --from=builder --chown=65532:65532 /app/target/release/copypaste /usr/local/bin/copypaste
COPY --from=builder --chown=65532:65532 /app/static /app/static
COPY --from=builder --chown=65532:65532 --chmod=0700 /data /data

WORKDIR /app
VOLUME /data
EXPOSE 8000

ENV ROCKET_ADDRESS=0.0.0.0 \
    ROCKET_PORT=8000 \
    COPYPASTE_SQLITE_PATH=/data/copypaste.db

# Exec form: distroless has no shell. The same binary probes GET /api/health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/copypaste", "healthcheck"]

CMD ["/usr/local/bin/copypaste", "serve"]
