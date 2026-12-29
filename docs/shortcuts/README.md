# Instant Capture Shortcuts

Zero-dependency templates and shell one-liners for sharing terminal output, diffs, and clipboard snippets in a single gesture.

## Shell One-Liners

Add a short `clip` alias to `~/.zshrc` or `~/.bashrc`:

```sh
alias clip='copypaste clip'
export COPYPASTE_HOST='https://www.copypaste.fyi'   # or your self-hosted HTTPS origin
```

Stream any live command output to a real-time URL (prints the URL to `stderr` and copies it before the command finishes; freezes to a permanent paste on EOF or `Ctrl+C`):

```sh
cargo test | clip --live
docker compose logs -f | clip --live --title "compose logs"
./deploy.sh 2>&1 | clip --live --ttl 1h
```

Share a git diff or piped output straight to your clipboard:

```sh
git diff | clip
git diff --staged | clip
pbpaste | copypaste send --burn --ttl 10m
```

## OS Integrations

- **macOS & iOS Apple Shortcut:** [apple-shortcut.md](./apple-shortcut.md) — `POST /api/pastes` directly from Share Sheet or Spotlight, copies the returned link.
- **Raycast Script Command:** [`scripts/raycast/copypaste-clipboard.sh`](../../scripts/raycast/copypaste-clipboard.sh) — one hotkey to upload clipboard text via `copypaste clip`.
- **Android / iOS PWA Share Sheet:** Install the web app to your home screen. Shares use a zero-leak `POST /share-target` service worker handoff so shared text never appears in URLs or server access logs.
