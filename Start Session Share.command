#!/bin/bash
# Double-click on macOS to set up and launch Session Share.
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  for p in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin"; do [ -x "$p/node" ] && export PATH="$p:$PATH"; done
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js isn't installed. Get the LTS from https://nodejs.org, then double-click this again."
  open "https://nodejs.org"
  read -p "Press Return to close…" _
  exit 1
fi
node start.mjs "$@"
