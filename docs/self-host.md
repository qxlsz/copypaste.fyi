# Self-host copypaste

## One-command single-container self-hosting (SQLite + embedded UI)

The combined container image embeds the React UI inside the `copypaste` binary
(`--features embedded-frontend`), runs as non-root UID `65532` on distroless,
and stores pastes + zero-PII aggregate metrics durably in SQLite on `/data`.

```sh
docker run -d --name copypaste \
  -p 127.0.0.1:8080:8080 \
  -v copypaste_data:/data \
  -e ROCKET_PORT=8080 \
  -e STORAGE_BACKEND=sqlite \
  -e COPYPASTE_PASTE_SQLITE_PATH=/data/copypaste-pastes.db \
  -e COPYPASTE_ALLOWED_ORIGINS=http://127.0.0.1:8080 \
  ghcr.io/qxlsz/copypaste
```

Or launch with the minimal single-container Compose file:

```sh
docker compose -f docker-compose.selfhost.yml up -d
curl -fsS http://127.0.0.1:8080/healthz
```

For automatic HTTPS, place Caddy in front of `127.0.0.1:8080` using
[`Caddyfile.example`](../Caddyfile.example) (`flush_interval -1` keeps real-time
SSE telemetry unbuffered) and set `COPYPASTE_ALLOWED_ORIGINS=https://paste.example.com`.

### Build a standalone single binary from source

```sh
(cd frontend && npm ci && npm run build)
cargo build --release --locked --features embedded-frontend --bin copypaste

STORAGE_BACKEND=sqlite \
COPYPASTE_PASTE_SQLITE_PATH=./data/copypaste-pastes.db \
COPYPASTE_ALLOWED_ORIGINS=http://127.0.0.1:8000 \
./target/release/copypaste serve
```

The resulting binary serves the SPA, API, `/healthz`, and durable SQLite with
zero external static directory required. Setting `COPYPASTE_STATIC_DIR` overrides
the embedded UI with files from disk when needed.

### Operator telemetry & Prometheus metrics

Private operator endpoints require `COPYPASTE_ADMIN_TOKEN` via `Authorization: Bearer <token>`
(never in URL query strings) unless `COPYPASTE_PUBLIC_STATS=true`:

- `/stats` — live SSE operator telemetry console (`Live 5m`, `1h`, `24h`, `7d`)
- `GET /api/stats/stream` — header-authenticated Server-Sent Events stream
- `GET /metrics` and `GET /api/metrics` — Prometheus text exposition format (`0.0.4`), zero PII

## Start locally from a clean checkout (with OCaml crypto verifier)

Use Docker with the Compose plugin supporting `up --wait` and a local Linux
container engine. Run these commands at the repository root. The first build
downloads the toolchains and dependencies. You need no account or external
database. The example permits anonymous writes on loopback.

```sh
# Optional configuration for a fresh checkout. Keep any existing .env.
(umask 077 && cp -n .env.example .env)

# Optional local preflight with Python 3.9+ and Compose
python3 scripts/self-host.py

docker compose -f docker-compose.yml up --build -d --wait
docker compose -f docker-compose.yml ps
```

The app build uses `Dockerfile.dockerignore` and the verifier has its own
`ocaml-crypto-verifier/.dockerignore`. Both allow only build inputs. Keep
credentials outside source and public asset files. Update these lists when
adding build inputs.

The preflight reads resolved settings in memory and prints a short summary.
It checks the local defaults, credentials, port, strict verification and store
configuration. It starts nothing and cannot check port availability, daemon
health, credential validity or network access. Compose also works without
Python or a dotenv file. Shell variables override `.env`. Keep `.env` private,
including from other local accounts. Docker administrators can inspect the
container environment. Avoid printing resolved Compose output or sharing logs.

Expect both services to be healthy. Open <http://127.0.0.1:8000>, type a
disposable note and choose **Get link**. Copy the link into a new tab and
verify the text. Repeat with **Encrypt** and a throwaway passphrase to
exercise strict server-side verification. Rocket and the OCaml service can
handle plaintext and key material. Keep the verifier on the internal network.

- **Port busy** — set `COPYPASTE_HOST_PORT=18080` in `.env` and use that
  port in the browser. Only the host port changes. Leave
  `COPYPASTE_ALLOWED_ORIGINS` empty for the matching loopback defaults.
- **Verifier unhealthy** — check `docker compose -f docker-compose.yml ps -a`.
  Check the verifier build, memory and private network alias
  `crypto-verifier.internal`. Compose waits for the verifier before starting
  Rocket. Strict encrypted creates fail if verification later goes offline.
  The app's `/api/health` checks liveness only. Test creates to check the
  verifier and store.
- **Stop** — `docker compose -f docker-compose.yml down` removes the stack
  and loses RAM pastes. The named data volume remains. Avoid `down -v`.
  Rebuilding or applying settings can recreate containers and lose RAM too.

## Control access

Anyone who can reach the default service can write, including local processes.
Loopback links work on the host. For other users put a TLS reverse proxy on
the host, allow only the intended clients, set `COPYPASTE_ALLOWED_ORIGINS`
to the exact browser origins including scheme and non-default port, and open
the site at its external address. CORS alone cannot restrict API clients.
Use a trusted IP header only if the proxy overwrites it and clients cannot
bypass the proxy. Set rate limits before exposing anonymous writes.

For a locked instance, set `COPYPASTE_REQUIRE_WRITE_AUTH=true` and supply
`COPYPASTE_AUTH_TOKEN` privately in `.env`. Use 43–128 random base64url
characters from a password manager. A token alone leaves anonymous writes
open. Keep `COPYPASTE_ALLOW_SESSION_WRITES=false`. An optional separate
`COPYPASTE_ADMIN_TOKEN` also grants writes and unlocks administration.
Keep it out of ordinary clients. Recheck configuration and repeat the
Compose command after planning for any RAM loss.

Check that an anonymous create returns 401 using a disposable sample.

```sh
curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' \
  -H 'Content-Type: application/json' \
  -d '{"content":"disposable check","format":"plain_text"}' \
  http://127.0.0.1:8000/api/pastes
```

With the CLI installed, put
the write token alone in a private mode-0600 file outside the checkout
and verify an authenticated create.

```sh
export COPYPASTE_HOST=http://127.0.0.1:8000
printf '%s' 'disposable check' | copypaste send --auth-token-file "$HOME/write.token"
```

API clients use the `X-CopyPaste-Write-Token` header. Keep credentials out of
arguments, links and logs. Locking writes leaves plain links readable by
anyone with access. Private stats require admin access by default.

## Choose storage before creating pastes

- **Memory** is the default. Run one app process. Restarts, crashes, deploys
  and replacement lose its pastes. The `data` volume keeps the SQLite API-key
  database only. Protect it and keep its directory owned by UID 65532 with
  mode 0700. A separate volume starts with separate keys.
- **Redis REST** is optional. Set `COPYPASTE_PERSISTENCE_BACKEND=redis`,
  `UPSTASH_REDIS_REST_URL` to a clean HTTPS origin and
  `UPSTASH_REDIS_REST_TOKEN` privately. A TCP Redis endpoint cannot be used.
  Check for any force-memory overrides. Redis receives paste data and
  availability depends on the provider, credentials, eviction and retention.
  Switching stores does not migrate existing data. Verify a disposable
  non-burning paste survives a planned test restart before relying on it.
  Test backups separately. Local caches and rate limits still exist per
  process. Shared storage alone gives no guarantee of coordinated multi-node
  burns, deletes or quotas. Vault is disabled.

## Other launch options

See [packaging](packaging.md) for CLI installation and
[terminals](terminals.md) for clipboard integration. On Ubuntu or Debian,
`./scripts/agent-setup.sh --serve` is also available. A native binary
reads exported settings separately from Compose. For local anonymous use
with memory and without the Compose verifier, run from the checkout.

```sh
ROCKET_ADDRESS=127.0.0.1 COPYPASTE_FORCE_MEMORY=true \
COPYPASTE_ALLOWED_ORIGINS=http://127.0.0.1:8000 \
COPYPASTE_REQUIRE_WRITE_AUTH=false copypaste serve
```

Native verification is optional by default. See the
[environment reference](environment.md) for limits, origin settings,
challenge tickets, banning, proxy configuration and strict mode.
Public Fly operators should read the [memory deployment runbook](fly-memory.md)
before staging changes. Leave the public site anonymous.
