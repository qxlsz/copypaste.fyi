# Docker Build Optimization Guide

## Current Optimizations ✅

### 1. **Layer Caching Strategy**
- The Fly builder fetches the locked Rust graph before copying application sources.
  The combined image caches Cargo downloads and npm packages with BuildKit.
  Both compile the real CLI with `--locked` and use Debian 13 builders and runtimes.
  The combined runtime is distroless and runs as UID 65532.

- **OCaml**: Similar dependency caching
  - `dune-project` and `.opam` files copied first
  - Dependencies installed before source code
  - Result: Dependencies only rebuild when `.opam` changes

### 2. **Multi-Stage Builds**
- Separate build stages for Rust, OCaml, and runtime
- Only final binaries copied to runtime image
- Reduces final image size significantly

### 3. **Improved .dockerignore**
- Excludes `.git`, `.github`, test files, logs, IDE files
- Reduces Docker context size
- Faster context transfer to Docker daemon

## Additional Speed Improvements

### 4. Build with BuildKit

Current Docker Engine and Docker Desktop releases use BuildKit. The combined
image sets `CI=true` only for `npm ci` so the prepare hook skips downloading
Playwright browsers into the build stage.

### 5. Keep outputs outside cache mounts

Cache dependency downloads. A cache mount on `/app/target` would hide the
release binary from the final stage unless the build first copied it out.

### 6. **Use GitHub Actions Cache**
Already configured in `.github/workflows/ci.yml`:
- Caches cargo registry
- Caches target directory
- Caches npm dependencies

### 7. **Parallel Builds**
BuildKit automatically parallelizes independent stages:
- Rust builder runs in parallel with OCaml builder
- Both complete before runtime stage

### 8. **Use Docker Compose for Local Development**
Use the checked-in Compose file with the Docker Compose plugin. Validate the
example without printing resolved values, then build the two local services.

```bash
docker compose --env-file .env.example config --quiet
docker compose build
```

`scripts/run_docker.sh` validates your local configuration and starts Compose.
The Dockerfile builds the frontend, so the host only needs Docker and Compose.
Keep the verifier on the internal network.

### 9. Remote Docker cache

The [publish](../.github/workflows/docker-publish.yml) and
[release](../.github/workflows/release.yml) workflows use Buildx and the
GitHub Actions cache backend for multi-platform builds.

## Quick Commands

```bash
# Build with BuildKit
DOCKER_BUILDKIT=1 docker build -f Dockerfile.backend -t copypaste-backend .

# Build with cache from previous image
docker build -f Dockerfile.backend \
  --cache-from copypaste-backend:latest \
  -t copypaste-backend:latest .

# Multi-platform build (for ARM/AMD64)
docker buildx build --platform linux/amd64,linux/arm64 \
  -f Dockerfile.backend \
  -t copypaste-backend:latest .
```

## Monitoring Build Performance

```bash
# Show build time for each layer
DOCKER_BUILDKIT=1 docker build -f Dockerfile.backend \
  --progress=plain \
  -t copypaste-backend . 2>&1 | tee build.log

# Analyze build cache
docker buildx du
```

## Best Practices

1. ✅ **Keep dependencies stable** - Only update when necessary
2. ✅ **Order Dockerfile instructions** - Most stable → most volatile
3. ✅ **Pin the builder toolchain** - Rust 1.101.0 via rustup on the multi-platform `rust:1.100.0-trixie` image
4. ✅ **Minimize layer count** - Combine RUN commands where logical
5. ✅ **Use .dockerignore** - Exclude unnecessary files
6. ✅ **Enable BuildKit** - Parallel builds and better caching
7. ✅ **Use multi-stage builds** - Smaller final images

## Troubleshooting

### Cache not working?
```bash
# Clear Docker cache
docker builder prune -a

# Rebuild without cache
docker build --no-cache -f Dockerfile.backend -t copypaste-backend .
```

### Build too slow?
```bash
# Check what's being sent to Docker daemon
docker build -f Dockerfile.backend --progress=plain . 2>&1 | grep "transferring context"

# Verify .dockerignore is working
tar -czf - . | wc -c  # Should be small
```
