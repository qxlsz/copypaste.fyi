# Durable Storage & Safe Fly Rollout Runbook

This runbook moves `copypaste.fyi` off ephemeral in-memory Fly storage onto
durable storage without silently wiping active links, causing split-brain 404s
across VMs, or breaking the `4942000` Fly release guard.

> **Security invariant:** Encryption remains server-side. Never log paste
> plaintext, encryption keys, write/admin tokens, or sender revoke tokens.
> Keep `COPYPASTE_REQUIRE_CRYPTO_VERIFICATION=true` and the separate
> `crypto-verifier` process group intact throughout every step.

## How this relates to commit `4942000` (Fly Guard)

Commit `4942000` (`Guard Fly releases against ambiguous storage and make Compose
self-hosting loopback-first`) introduced `scripts/check-fly-machines.py` and the
`deploy-fly.yml` path filter so workflow/guard changes can land on `main`
without restarting the live single-machine memory app.

The updated `scripts/check-fly-machines.py` preserves that exact boundary and
extends it to validate durable SQLite volumes:

| Target backend in `fly.toml` | `COPYPASTE_FORCE_MEMORY` | App machine count | Additional guard checks |
|---|---|---|---|
| `memory` | `true` or `false` | Exactly 1 (`started`, uncordoned, `host_status=ok`) | Blocks multi-machine memory and storage mismatches |
| `sqlite` | Must be `false` / unset | Exactly 1 (`started`, uncordoned, `host_status=ok`) | Requires Fly `[mounts]` for `app`, provisioned `created` Fly volume matching `source` in `primary_region` (`flyctl volumes list --json`), attached volume on live machine, and SQLite DB path strictly inside the mount |
| `redis` | Must be `false` / unset | 1 or more (all `started`, uncordoned, `host_status=ok`) | Blocks mixed backends and `FORCE_MEMORY=true` |

If `fly.toml` declares a different backend than the currently running `app`
machine (for example `memory` -> `sqlite` or `memory` -> `redis`), the guard
intentionally **blocks automatic deploys** (`Storage migration requires operator
review`) so an unplanned push can never silently discard in-memory pastes.

---

## Option A (Recommended Default): Single-Region SQLite on a Fly Volume

Best fit for `copypaste.fyi`'s single-machine Fly topology (`primary_region = 'iad'`):

- Zero external network hop or third-party outage surface (no Upstash 503s).
- WAL mode (`journal_mode = WAL`), `busy_timeout = 5000ms`, `synchronous = NORMAL`
  (or `FULL` via `COPYPASTE_SQLITE_SYNCHRONOUS=FULL`), `foreign_keys = ON`.
- Strict Unix permissions: parent directory `0700`, DB file and `-wal`/`-shm`
  sidecars `0600`.
- Atomic single-consumer burn-after-read via `BEGIN IMMEDIATE` +
  `DELETE ... RETURNING`.
- Indexed `expires_at` TTL enforcement on every read/preview plus periodic
  background expiry sweep (`COPYPASTE_SWEEP_INTERVAL_SECS=60`).
- Short aliases, stats, revocation hashes, and zero-PII minute-bucketed
  aggregate metrics all survive restarts.

### Target `fly.toml` changes for Option A

1. Remove `COPYPASTE_FORCE_MEMORY = 'true'` (or set `'false'`) and switch to
   `sqlite`, placing the DB in a dedicated subdirectory under the volume mount
   (`/data/db/copypaste-pastes.db`) so `copypaste` auto-creates `/data/db` at
   mode `0700` even if a freshly formatted Fly volume root is `0755`:

```toml
[env]
  COPYPASTE_PERSISTENCE_BACKEND = 'sqlite'
  COPYPASTE_FORCE_MEMORY = 'false'
  COPYPASTE_PASTE_SQLITE_PATH = '/data/db/copypaste-pastes.db'
  COPYPASTE_SQLITE_SYNCHRONOUS = 'NORMAL'
  COPYPASTE_SWEEP_INTERVAL_SECS = '60'
```

2. Attach a persistent Fly volume to the `app` process group only (never to
   `crypto-verifier`):

```toml
[mounts]
  source = 'copypaste_data'
  destination = '/data'
  processes = ['app']
```

3. Keep `min_machines_running = 1`, `auto_stop_machines = 'off'`, and deploy
   strictly with `--ha=false` so exactly one `app` machine owns the volume.

### Optional Litestream continuous backup (S3 / R2)

For off-host disaster recovery without changing the single-writer SQLite engine:

1. Create a private S3 or Cloudflare R2 bucket with default encryption and
   lifecycle rules aligned with paste retention (e.g. 30 days max).
2. Store bucket credentials as Fly secrets (`LITESTREAM_ACCESS_KEY_ID`,
   `LITESTREAM_SECRET_ACCESS_KEY`, `LITESTREAM_REPLICA_URL`).
3. Configure `/etc/litestream.yml` replicating `/data/db/copypaste-pastes.db`:

```yaml
dbs:
  - path: /data/db/copypaste-pastes.db
    replicas:
      - url: ${LITESTREAM_REPLICA_URL}
        sync-interval: 10s
        retention: 72h
```

4. Launch the `app` process under `litestream replicate -exec "copypaste serve"`
   after running `litestream restore -if-db-not-exists -if-replica-exists` on
   startup. Note that off-host backups retain encrypted/plain paste blobs until
   replica retention expires; disclose backup retention in operational docs if
   enabled.

---

## Option B: Multi-Region Managed Redis / Upstash REST

Use Option B only if multi-machine horizontal scaling across regions is required
and Upstash REST availability is verified healthy:

- Atomic burn-after-read uses Redis `GETDEL` (`["GETDEL", key]`) over HTTPS JSON
  command bodies, preventing split-brain double reads across machines.
- Note current architectural limits (see `CLAUDE.md`): short aliases, sessions,
  rate limits, and process-cache summary counts remain process-local when using
  `MemoryPasteStore` + `RedisPersistenceAdapter`.

### Target `fly.toml` & Fly secrets for Option B

```toml
[env]
  COPYPASTE_PERSISTENCE_BACKEND = 'redis'
  COPYPASTE_FORCE_MEMORY = 'false'
  COPYPASTE_REDIS_KEY_PREFIX = 'paste:'
```

Stage secrets via stdin (never in argv or `fly.toml`):

```bash
printf '%s\n' \
  "UPSTASH_REDIS_REST_URL=https://<verified-db>.upstash.io" \
  "UPSTASH_REDIS_REST_TOKEN=<token>" \
  | flyctl secrets import --stage
```

Verify Upstash REST `SET` + `GET` + `GETDEL` round-trip health independently
before switching `fly.toml`.

---

## Step-by-Step Zero-Surprise Rollout Order

Execute in strict order: **Guard -> Backend Cutover -> Frontend**.

### Phase 0: Land the Guard Without Restarting the Live App

1. Confirm no Fly deploy is queued or running.
2. If landing `4942000` (and updated `scripts/check-fly-machines.py`) before the
   backend code, follow `docs/fly-memory.md` ("Land without restarting the app"):
   temporarily pause **Deploy backend to Fly.io**, merge the guard + workflow
   filter change, verify `python3 scripts/__tests__/fly-machines.test.py` is
   green, then re-enable the workflow without dispatching.
3. Verify offline preflight before any live mutation:
   ```bash
   python3 scripts/check-fly-machines.py pre
   ```

### Phase 1: Protect Existing In-Memory Pastes Before Cutover

Because the currently live Fly `app` machine holds active links in RAM only, a
cutover restart will clear that RAM:

1. Inspect live inventory and secret names in an authorized operator session
   (never print raw machine JSON or secret values to public logs):
   ```bash
   flyctl machine list
   flyctl secrets list
   ```
   - Confirm whether any extra/cordoned `app` machine exists alongside the active
     `app` machine in `iad` (leaving the separate `crypto-verifier` group
     intact). If a cordoned spare `app` machine exists, retire it by ID during
     the approved maintenance window before switching to single-machine SQLite.
   - Check `flyctl secrets list` for a leftover `COPYPASTE_PERSISTENCE_BACKEND`
     Fly secret. **Fly secrets override `fly.toml` `[env]`**, so any leftover
     `COPYPASTE_PERSISTENCE_BACKEND` secret (for example `redis`) must be unset
     (`flyctl secrets unset COPYPASTE_PERSISTENCE_BACKEND --stage`) before
     setting `COPYPASTE_FORCE_MEMORY = 'false'`.
2. Schedule a brief cutover window (or allow active ephemeral links to expire
   naturally; default retention is 24h) and obtain operator sign-off before
   replacing the memory machine.
3. Do **not** probe burn-after-read links during preflight.

### Phase 2: Provision Durable Storage (Option A — Fly Volume)

1. Create a 1 GB encrypted Fly volume in the primary region (`iad`):
   ```bash
   flyctl volumes create copypaste_data --region iad --size 1 --yes
   ```
2. Verify the volume exists and is in `iad`:
   ```bash
   flyctl volumes list
   ```
3. Keep `COPYPASTE_REQUIRE_WRITE_AUTH=false` on the public `copypaste.fyi` site
   so anonymous "Get link" continues to work.

### Phase 3: Backend Code + Durable Config Cutover

1. Merge the durable storage backend PR (with `fly.toml` still on `memory` if
   landing code first, or directly with the planned cutover PR once Phase 1
   maintenance sign-off is complete).
2. Because `scripts/check-fly-machines.py` intentionally blocks automatic
   `memory -> sqlite` transitions, perform the one-time cutover manually in an
   authorized operator session during the approved maintenance window:
   - Update `fly.toml` to Option A (`COPYPASTE_PERSISTENCE_BACKEND = 'sqlite'`,
     `COPYPASTE_FORCE_MEMORY = 'false'`, `COPYPASTE_PASTE_SQLITE_PATH = '/data/db/copypaste-pastes.db'`,
     and `[mounts]`).
   - Run `flyctl config validate`.
   - Deploy with `--ha=false --strategy immediate` (note: Fly volumes cannot be
     mounted simultaneously by two machines during a rolling swap, so a single
     mounted `app` machine requires `--strategy immediate`; update
     `.github/workflows/deploy-fly.yml` from `--strategy rolling` to
     `--strategy immediate` in the same cutover PR once `[mounts]` is active):
     ```bash
     flyctl deploy --ha=false --remote-only --strategy immediate \
       --dockerfile Dockerfile.backend \
       --build-arg GIT_COMMIT="$(git rev-parse --short HEAD)"
     ```
   - Confirm only **1** `app` machine exists, has `copypaste_data` mounted at
     `/data`, and is `started` + `ok`.
   - Run the post-deploy guard check — it must now pass in `sqlite` mode:
     ```bash
     python3 scripts/check-fly-machines.py post
     ```
3. Run live functional verification against the backend:
   - `GET /api/health` -> `200 OK`
   - `POST /api/pastes` (plain + AES-256-GCM encrypted + `burn_after_reading: true`) -> `200 OK` JSON with `shareableUrl` (confirms anonymous public writes and strict OCaml verifier are healthy)
   - `GET /api/pastes/{burn_id}/preview` -> `409 Conflict` (non-consuming preview)
   - Restart the `app` machine (`flyctl machine restart <app-machine-id>`) and
     verify the plain, encrypted, and unconsumed burn paste are **still
     readable** after restart!
   - Confirm the burn paste via `POST /api/pastes/{burn_id}/read` -> `200 OK`,
     then immediately repeat -> `404 Not Found`.
   - `GET /.well-known/copypaste.json` -> `copypaste: 1`
   - Admin-authenticated `GET /api/stats/summary` and
     `GET /api/stats/metrics?window=1h` -> `200 OK` with expected counts and zero
     PII/IPs/paste IDs.

### Phase 4: Frontend Rollout

Only after Phase 3 backend checks pass:

1. Deploy frontend changes (Vercel) with `VITE_API_BASE` pointing at the live
   API origin (or `/api` via identical `vercel.json` / `frontend/vercel.json`).
2. Verify on desktop and mobile (~390x844):
   - "Get link" stays visible above the fold and above the software keyboard.
   - Creating a paste copies/shares cleanly.
   - Opening a one-time link shows the non-consuming confirmation gate first.
   - Open-with AI agent links strip `#key=`.

### Phase 5: Rollback Plan

If durable cutover fails during Phase 3:

1. Do **not** delete the `copypaste_data` Fly volume (preserve any written DB
   state for forensics).
2. Inspect `flyctl logs` (confirm no paste plaintext or secrets appear) and
   `flyctl machine list`.
3. To roll back cleanly to single-machine memory mode while diagnosing:
   - Revert `fly.toml` to `COPYPASTE_PERSISTENCE_BACKEND = 'memory'`,
     `COPYPASTE_FORCE_MEMORY = 'true'`, removing `[mounts]`.
   - Redeploy with `flyctl deploy --ha=false --remote-only --strategy immediate --dockerfile Dockerfile.backend`.
   - Verify `python3 scripts/check-fly-machines.py post` passes and
     `POST /api/pastes` succeeds.
