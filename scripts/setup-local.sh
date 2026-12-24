#!/usr/bin/env bash
# One-shot local setup for gemini-web-acp on a Linux dev machine.
# Run from the repo root: bash scripts/setup-local.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing required command: $1" >&2; exit 1; }; }
need bun
need install

echo "==> Installing dependencies"
bun install

echo "==> Typecheck + test"
bun run typecheck
bun test

echo "==> Building + installing binary"
bun run build
bun run install-bin

echo "==> Initializing local config"
"$HOME/.local/bin/gemini-web-acp" init-config

if command -v ardia >/dev/null 2>&1; then
  echo "==> Importing live Google/Gemini cookies from Ardia (if available)"
  "$HOME/.local/bin/gemini-web-acp" import-cookies || echo "Ardia cookies not imported yet; sign in to gemini.google.com in Ardia and rerun 'gemini-web-acp import-cookies'."
else
  echo "==> Ardia CLI not found; skipping cookie import"
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user list-unit-files >/dev/null 2>&1; then
  echo "==> Installing user service"
  bun run install-service
else
  echo "==> Starting MCP daemon in background"
  bun run recycle
fi

echo "==> Health check"
"$HOME/.local/bin/gemini-web-acp" doctor

BIN="$HOME/.local/bin/gemini-web-acp"
echo
echo "Local setup complete."
echo "ACP command for T3 Code / Zed / other ACP clients:"
echo "  command: $BIN"
echo "  args:    [\"acp\"]"
echo
echo "MCP daemon health: http://127.0.0.1:18421/healthz"
echo "Public connector URL (if tunnel configured):"
python3 - <<'PY'
import json, os
p = os.path.expanduser("~/.config/gemini-web-acp/config.json")
try:
    print(" ", json.load(open(p)).get("mcp", {}).get("public_url", "(not configured)"))
except Exception:
    print("  (config.json not found)")
PY
echo
echo "Sign in to all Google accounts in Ardia, then run:"
echo "  $BIN import-cookies && $BIN usage --live"
