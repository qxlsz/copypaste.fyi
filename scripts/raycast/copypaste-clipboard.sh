#!/usr/bin/env bash

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title CopyPaste Clipboard
# @raycast.mode silent

# Optional parameters:
# @raycast.icon 📋
# @raycast.packageName copypaste.fyi
# @raycast.description Upload clipboard text to copypaste.fyi and replace clipboard with the share URL.

# Documentation:
# @raycast.author qxlsz
# @raycast.authorURL https://www.copypaste.fyi

set -euo pipefail

export COPYPASTE_HOST="${COPYPASTE_HOST:-https://www.copypaste.fyi}"

if ! command -v copypaste >/dev/null 2>&1; then
  echo "copypaste CLI not found in PATH (brew install qxlsz/copypaste/copypaste)"
  exit 1
fi

url="$(copypaste clip --host "$COPYPASTE_HOST")"
echo "Copied: $url"
