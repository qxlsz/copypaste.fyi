# Fly memory deployments

Each app process owns its pastes. An encrypted paste can return 401 without
a key on its holder and 404 on another VM. Healthy verifiers and a passing
health check say nothing about shared data. The minimum running count is
a floor. Stopped machines can start again and cordoning keeps RAM isolated.

## Land without restarting the app

The old main filter matches both `.github/workflows/deploy-fly.yml` and
`ocaml-crypto-verifier/.dockerignore`. The new filter excludes both. Do not
rely on a filter change to protect its own landing.

1. Have an authorized operator disable **Deploy backend to Fly.io** before
   merging. Check that no deployment is running or queued.
2. Land the guard and self-host tooling separately from backend changes.
   Verify the new filter and guard on main. The GHCR publish, OCaml CI and
   live smoke triggers are independent.
3. Re-enable the workflow without dispatching or rerunning anything. Keep
   fly.toml, Dockerfile.backend, Cargo files, src and verifier source changes
   on hold until the inventory is safe and RAM loss and downtime are accepted.

## When the check fails

1. Pause deployments and scaling. Inspect the targeted app with
   `flyctl machine list` in an authorized operator session. Confirm each ID,
   process group, state, host availability and cordon status. Treat raw JSON
   as sensitive. Resolve lookup failures or partial metadata before retrying.
2. Preserve every running store. Establish which VM holds required data
   using existing routing evidence or approved non-burning probes. Avoid
   reading burn-after-read links. Different VMs may each hold unique pastes.
   A restart, removal or deploy can permanently discard them.
3. With operator approval, plan a maintenance window, quiesce writes and
   preserve required data or wait for expiry. Choose the survivor by ID.
   Only after accepting any loss, retire specific extra app machines and
   confirm exactly one started, uncordoned app remains. Leave the separate
   crypto-verifier group intact. Never scale blindly by count.
4. Recheck before a planned rollout. Afterward confirm the single app,
   verifier availability and repeated reads of a disposable non-burning
   paste. A failed postcheck stops the job without undoing mutations.
   Inspect staged secrets and partial deployments before any retry.

## Guard scope

Python 3.11+ reads fly.toml and checks inventory before staging secrets,
immediately before rollout and after a successful or failed deploy. Every
deploy uses `--ha=false`. Empty or verifier-only inventories block releases,
including first provisioning. Memory requires one started, available,
uncordoned app. Declare `COPYPASTE_PERSISTENCE_BACKEND` explicitly in
fly.toml and on every app machine. Missing, conflicting or different storage
settings block even a single app. Plan storage migrations separately.
Multiple apps require matching Redis settings with no forced memory,
no cordons and all started. Vault is disabled.
No scaling, routing, restart or repair command runs on failure.

This guard checks declared settings. It cannot verify secret overrides,
storage availability or shared namespace. Confirm these independently before
moving to Redis. Workflow concurrency serializes releases. External changes,
manual deploys and cancellations can still bypass snapshots or postchecks.
The workflow stages nonempty GitHub admin and write secrets through stdin.
Removing a GitHub secret leaves the corresponding Fly secret in place.

The pinned [flyctl list command](https://github.com/superfly/flyctl/blob/v0.5.43/internal/command/machine/list.go)
emits full [machine records](https://github.com/superfly/fly-go/blob/v0.12.24/machine_types.go).
The [deploy logic](https://github.com/superfly/flyctl/blob/v0.5.43/internal/command/deploy/machines_deploymachinesapp.go)
can create spares for new service groups. Recheck these contracts on upgrades.
Run `python3 scripts/__tests__/fly-machines.test.py` offline.
