# Environment reference

Keep credentials in the process that needs them. Use disposable values for tests.
Never commit local configuration, print resolved Compose settings in CI, or put
secrets in browser builds, image arguments, command arguments or URLs.

## Choosing the right file

- **Compose** reads the root [example](../.env.example) when copied to `.env`.
  Shell values win. Only the interpolations in [docker-compose.yml](../docker-compose.yml)
  reach the app from that file. Empty values use the manifest fallback.
  Compose publishes only on 127.0.0.1. `COPYPASTE_HOST_PORT` (default 8000)
  sets the published port and default localhost and 127.0.0.1 browser origins.
  See the [local preflight and verification steps](self-host.md).
  Use a service environment override for extra settings such as
  `COPYPASTE_TRUSTED_IP_HEADER` or `COPYPASTE_FORCE_MEMORY`.
- **Native server** reads the process environment. Select one TOML file via
  `serve --config`, then `COPYPASTE_CONFIG`, then the first existing
  `./copypaste.toml` or `/etc/copypaste/server.toml`, otherwise built-in defaults.
  Export variables explicitly. The binary does not load dotenv files.
- **Browser** builds use [frontend/.env.example](../frontend/.env.example).
  Keep all `VITE_*` values public. Vite loads from the frontend working directory,
  with existing process values taking priority over mode-specific and then generic
  dotenv files. Local variants override their matching base file.
  The Vercel build check filters `loadEnv` to the `VITE_API_BASE` prefix.
  Only `VITE_API_BASE` is read as an application setting by browser code.
  Development (`import.meta.env.DEV`) always uses `/api` via the proxy to
  `http://127.0.0.1:8000`. Other builds default to `/api` when absent.
  Production mode with a nonempty `VERCEL` requires a nonempty value.
  Vercel uses the Node range from `frontend/package.json`. CI covers Node
  22.24.0 and 26.13.0. Use `/api` with the checked-in Vercel rewrites or the public Fly API base
  allowed by the CSP. Keep both `vercel.json` files identical.
  The Vercel renderer for `/p/{id}` (`frontend/middleware.ts`) calls the same
  API base, resolving a relative value through the `/api` rewrite.

## Server runtime

All settings are optional unless a feature below requires them. These are native
`serve` defaults. [Config](../src/server/config.rs) applies environment overrides
before validation, then fills missing runtime variables. Direct runtime values
win over bridged values. Invalid config can still fail validation before bridging.

| Setting | Default and behavior |
|---|---|
| `COPYPASTE_ADDRESS`, `COPYPASTE_PORT` | Bind to `0.0.0.0`, port `8000`. `ROCKET_ADDRESS` and `ROCKET_PORT` override these independently. Both images set the Rocket pair. Use loopback for local-only access. |
| `COPYPASTE_ALLOWED_ORIGINS` | Exact comma-separated origins. Defaults to `https://copypaste.fyi,https://www.copypaste.fyi`. |
| `COPYPASTE_TRUSTED_IP_HEADER` | Unset disables forwarded IP trust. Set only behind a proxy that overwrites this header and prevents direct access. Fly uses `Fly-Client-IP`. |
| `COPYPASTE_MAX_PASTE_SIZE` | 1048576 bytes maximum and default. Use decimal bytes in the environment (e.g. `262144`). TOML accepts `256kb`. A suffix on the environment value can pass validation but cause request handlers to fall back to 1 MiB. |
| `COPYPASTE_RETENTION_DEFAULT`, `COPYPASTE_RETENTION_MAX` | Durations `24h`, `30d`. Direct `COPYPASTE_RETENTION_DEFAULT_MINUTES` and `COPYPASTE_RETENTION_MAX_MINUTES` override the corresponding converted values (1440 and 43200). |
| `COPYPASTE_RATE_LIMIT_CREATES`, `COPYPASTE_RATE_LIMIT_READS` | 10 creates and 120 reads per IP per minute. Zero disables the respective limit. |
| `COPYPASTE_BAN_AFTER`, `COPYPASTE_BAN_SECONDS` | Auto-ban disabled until a positive threshold of create limit violations is set. Default ban lasts 600 seconds. Fly sets the threshold to 12. |
| `COPYPASTE_BLOCKED_PASTE_IDS` | Empty. Comma-separated exact paste IDs for quarantine. |
| `COPYPASTE_REQUIRE_WRITE_AUTH` | False. True closes anonymous writes even without a static token. Setting a token alone leaves anonymous writes open. |
| `COPYPASTE_AUTH_TOKEN`, `COPYPASTE_ADMIN_TOKEN` | Separate private write and bootstrap admin tokens. Empty disables each static credential. Use 43–128 random base64url characters each. Admin also grants writes. |
| `COPYPASTE_ALLOW_SESSION_WRITES`, `COPYPASTE_REQUIRE_CHALLENGE` | Both false. Allow session writes or require challenge tickets respectively. |
| `COPYPASTE_PUBLIC_STATS` | False (true by default in Rust unit-test builds). Otherwise stats require admin access. |
| `COPYPASTE_GOOGLE_CLIENT_ID` | Unset disables Google sign-in. The client ID is returned publicly by the providers endpoint. |
| `COPYPASTE_ONION_HOST`, `COPYPASTE_ONION_INGRESS_TOKEN` | Both absent or both set. Use an onion hostname and a private 32–512 byte visible ASCII token. |
| `COPYPASTE_STORAGE_BACKEND`, `STORAGE_BACKEND` | Backend selector (`memory`, `sqlite`, or `redis`). `COPYPASTE_PERSISTENCE_BACKEND` is the primary runtime variable; setting both `COPYPASTE_PERSISTENCE_BACKEND` and `STORAGE_BACKEND` to different values fails startup. In production (`FLY_APP_NAME`, `COPYPASTE_ENV=production`, or `ROCKET_PROFILE=release`), leaving storage unset without `COPYPASTE_FORCE_MEMORY=true` fails closed rather than silently falling back to memory. |
| `COPYPASTE_FORCE_MEMORY` | False. True bypasses persistence selection. Fly, Homebrew service and systemd set true while in memory mode. Keep Fly anonymous and on one app machine. |
| `COPYPASTE_PASTE_SQLITE_PATH`, `SQLITE_PATH` | Path for the durable SQLite paste database when backend is `sqlite`. Precedence: `COPYPASTE_PASTE_SQLITE_PATH` -> `SQLITE_PATH` -> `COPYPASTE_STORAGE_PATH` -> `COPYPASTE_SQLITE_PATH` -> `./data/copypaste-pastes.db`. Parent directory must be owner-only `0700` (auto-created at `0700` if missing); database and `-wal`/`-shm` sidecars are enforced to `0600`. |
| `COPYPASTE_SQLITE_SYNCHRONOUS` | SQLite WAL durability mode: `NORMAL` (default) or `FULL`. |
| `COPYPASTE_SWEEP_INTERVAL_SECS` | Periodic SQLite TTL expiry sweep interval in seconds (1..86400, default `60`). |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Required for Redis. URL overrides TOML `storage.url`. Use a clean HTTPS origin (HTTP only on loopback) and a private token. Burn-after-reading uses atomic `GETDEL`. |
| `COPYPASTE_REDIS_KEY_PREFIX` | Non-empty Redis key namespace, default `paste:`. |
| `COPYPASTE_SQLITE_PATH` | Unset disables persistent API-key storage. Root Dockerfile sets `/data/copypaste.db`. See [directory permissions](../CLAUDE.md). When backend is `sqlite` and no paste-specific path is set, `COPYPASTE_SQLITE_PATH` is also reused cleanly with separate tables. |
| `COPYPASTE_LOG_FORMAT`, `COPYPASTE_LOG_LEVEL` | Validated config fields, defaults `json`, `info`. Logging uses `RUST_LOG` for env_logger (Fly sets `info`) and `ROCKET_LOG_LEVEL` for Rocket (Compose sets `normal`). Otherwise library defaults apply. |
| `CRYPTO_VERIFIER_URL`, `COPYPASTE_REQUIRE_CRYPTO_VERIFICATION` | Default `http://localhost:8001`, strict checks false. Compose uses `http://crypto-verifier.internal:8001` and defaults to strict. Fly uses private process DNS and requires verification. See [server-side encryption](encryption.md). |

Rocket also consumes framework `ROCKET_*` settings through Figment. The app
explicitly sets IP header policy and the JSON limit. There is no general
`COPYPASTE_*` pass-through. Boolean flags recognize `1/true/yes/on` and `0/false/no/off`
ignoring case and surrounding whitespace. Omit unused flags. Invalid write
auth and strict verification settings fail startup, while opt-in switches
such as force-memory and challenge treat unrecognized values as disabled.

The OCaml service reads `HOST` (default `::`) and `PORT` (default 8001).
Keep it private. The backend image launcher uses `FLY_PROCESS_GROUP` to select
`app` or `crypto-verifier`, starting both otherwise. Fly specifies process
commands directly. Compose always waits for verifier health.

### Disabled and legacy settings

Leave `COPYPASTE_ALLOW_WEBHOOKS`, `COPYPASTE_ALLOW_ATTESTATIONS`,
`COPYPASTE_ALLOW_UPLOADED_STEGO` and `COPYPASTE_ALLOW_STEGO` false.
Enabling any aborts startup. The relayer still reads `ANCHOR_RELAY_ENDPOINT`
and optional private `ANCHOR_RELAY_API_KEY` at startup. Leave both unset.
The separate Hardhat workspace loads dotenv and reads `POLYGON_RPC_URL`,
`ARBITRUM_RPC_URL` (empty defaults) and private `DEPLOYER_PRIVATE_KEY`
(no accounts by default). These do not enable attestations.
`COPYPASTE_VAULT_ADDR` and `COPYPASTE_VAULT_TOKEN` occur in tests only.
Vault persistence is unavailable.

## CLI and local tooling

| Consumer | Inputs and defaults |
|---|---|
| `send`, `clip`, `healthcheck` | `--host` overrides `COPYPASTE_HOST`, default `http://127.0.0.1:8000`. Only send credentials to a trusted host. |
| `send` and `clip` | `COPYPASTE_AUTH_TOKEN` for closed writes. For `send`, `--auth-token-file` and `--encryption-key-file` take precedence over their respective private variables `COPYPASTE_AUTH_TOKEN` and `COPYPASTE_ENCRYPTION_KEY`. Explicit encryption modes need a key. Agent mode can generate one. |
| macOS selection and terminal integrations | Selection helper defaults to `https://www.copypaste.fyi` and `COPYPASTE_BIN=copypaste`. Terminal installer uses the CLI host default and Ghostty under `XDG_CONFIG_HOME` (fallback `$HOME/.config`). |
| Shell installer | `COPYPASTE_INSTALL_DIR` defaults to `/usr/local/bin`. `COPYPASTE_INSTALL_DRY_RUN=1` previews installation. |
| Agent setup | `COPYPASTE_AGENT_DRY_RUN` and `COPYPASTE_AGENT_SKIP_BUILD` default to 0. Use 1 for a preview or to reuse an existing debug binary. `COPYPASTE_SMOKE_PORT` defaults to 18080. |
| Install verification | `COPYPASTE_BIN` defaults to the repo's `target/debug/copypaste`, `COPYPASTE_VERIFY_PORT` to 18080. Forces memory and anonymous writes on loopback. |
| `scripts/run_both.sh` | `USE_LOCAL_REDIS=true`, `REDIS_CONTAINER_NAME=copypaste-redis-dev`, `REDIS_TCP_PORT=6380`, `REDIS_HTTP_PORT=8787`. A successful proxy start sets Redis persistence and both Upstash variables to local test settings. Force-memory still wins. |
| `scripts/redis_proxy.js` | Development only. `REDIS_HTTP_HOST` defaults to `127.0.0.1`, HTTP port as above. `REDIS_TCP_URL` defaults to `redis://127.0.0.1:6380` and the launcher supplies it from the TCP port. Only host and port are used. |

## Builds and GitHub Actions

- Cargo supplies `CARGO_BIN_EXE_copypaste` for isolated CLI tests and
  `CARGO_PKG_VERSION` for the application. CLI tests preserve only the optional
  `LLVM_PROFILE_FILE` coverage path from the parent environment.
- `GIT_COMMIT` is public compile-time
  metadata and a backend image label. Local `build.rs` tries Git first, then
  `GIT_COMMIT` with optional `GIT_COMMIT_MESSAGE`, then a static fallback.
  Its `COPYPASTE_VERSION` is build output. The Fly build passes only the short SHA.
- The frontend Playwright installer skips installation for `VERCEL=1` or
  `CI=true`. The standalone root helper checks only `VERCEL=1`.
  The Fly workflow separately builds the frontend with the Fly API URL.
- GitHub supplies `GITHUB_TOKEN` for publishing and as `GH_TOKEN` for manual
  research. Fly deploy requires private `FLY_API_TOKEN`. It stages only nonempty
  GitHub `COPYPASTE_ADMIN_TOKEN` and `COPYPASTE_AUTH_TOKEN` secrets. Missing
  values leave existing Fly secrets untouched. Fly secrets override `fly.toml`
  settings of the same name.
- Release skips tap or crate publishing without `HOMEBREW_TAP_TOKEN` or
  `CARGO_REGISTRY_TOKEN` respectively. Actions supplies `GITHUB_REF_NAME`
  and `GITHUB_ENV`. Release sets `CC_aarch64_unknown_linux_gnu`,
  `AR_aarch64_unknown_linux_gnu` and `CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER`
  for cross-compilation. CI sets `CARGO_TERM_COLOR=always`.
  Cursor locates Cargo binaries under `CARGO_HOME` (default `$HOME/.cargo`).
