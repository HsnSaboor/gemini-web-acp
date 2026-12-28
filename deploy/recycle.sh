#!/usr/bin/env bash
# Restart the gemini-web-acp MCP daemon.
#
# Prefers the supervised systemd --user unit so the daemon (a) restarts after a
# binary upgrade and (b) never ends up as an unowned nohup process. Falls back to
# a detached nohup process on machines without systemd.
set -u

UNIT="gemini-web-acp.service"
BIN="${HOME}/.local/bin/gemini-web-acp"
LOG_DIR="${HOME}/.local/share/gemini-web-acp"
HEALTH_URL="http://127.0.0.1:18421/healthz"
HEALTH_TRIES="${HEALTH_TRIES:-20}"

wait_healthy() {
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    if curl -sf -m 2 "$HEALTH_URL" >/dev/null 2>&1; then
      curl -sf -m 2 "$HEALTH_URL"
      echo ""
      return 0
    fi
    sleep 0.5
  done
  echo "health check failed: $HEALTH_URL" >&2
  return 1
}

has_systemd_unit() {
  command -v systemctl >/dev/null 2>&1 &&
    systemctl --user list-unit-files "$UNIT" >/dev/null 2>&1 &&
    systemctl --user list-unit-files "$UNIT" 2>/dev/null | grep -q "^${UNIT}"
}

if has_systemd_unit; then
  systemctl --user daemon-reload 2>/dev/null || true
  if ! systemctl --user is-active --quiet "$UNIT"; then
    systemctl --user enable --now "$UNIT" >/dev/null 2>&1 || {
      echo "failed to start $UNIT" >&2
      exit 1
    }
  else
    systemctl --user restart "$UNIT" || {
      echo "failed to restart $UNIT" >&2
      exit 1
    }
  fi
  wait_healthy
  exit $?
fi

# Fallback: unsupervised detached process (no systemd available).
pkill -f "gemini-web-acp(-bun)?[[:space:]]+mcp" 2>/dev/null || pkill -x gemini-web-acp 2>/dev/null || true
sleep 1
mkdir -p "$LOG_DIR"
nohup "$BIN" mcp >>"$LOG_DIR/mcp.log" 2>&1 </dev/null &
wait_healthy
