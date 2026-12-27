#!/usr/bin/env bash
set -euo pipefail

# Syncs the local gemini-web-acp binary, shared Cloudflare tunnel (gemini-acp.mualim.app),
# shared MCP secret, fresh accounts/cookies, and cross-machine remote_peers config to
# `ssh workstation` (so both machines share the single @GeminiACP Connected App).
#
# Usage:
#   bash scripts/sync-workstation.sh [ssh-host]

HOST="${1:-workstation}"
SHARED_TUNNEL_ID="5a1a53e3-a659-4f74-8f35-329b1fc72970"
SHARED_HOSTNAME="gemini-acp.mualim.app"
LAPTOP_PEER_URL="https://gemini-acp-laptop.mualim.app"
WS_PEER_URL="https://gemini-acp-ws.mualim.app"

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_BIN="${REPO_DIR}/dist/gemini-web-acp"
LOCAL_CFG="${HOME}/.config/gemini-web-acp/config.json"
LOCAL_ACCOUNTS="${HOME}/.config/gemini-web-acp/accounts.json"
LOCAL_COOKIES_DIR="${HOME}/.config/gemini-web-acp/cookies"
LOCAL_TUNNEL_CRED="${HOME}/.cloudflared/${SHARED_TUNNEL_ID}.json"

if [[ ! -f "${LOCAL_CFG}" ]]; then
  echo "ERROR: missing local config at ${LOCAL_CFG}" >&2
  exit 1
fi
if [[ ! -f "${LOCAL_TUNNEL_CRED}" ]]; then
  echo "ERROR: missing shared tunnel credential at ${LOCAL_TUNNEL_CRED}" >&2
  exit 1
fi

echo "[1/6] Checking SSH reachability for ${HOST}..."
if ! ssh -o BatchMode=yes -o ConnectTimeout=5 "${HOST}" "true" 2>/dev/null; then
  echo "ERROR: '${HOST}' is currently unreachable over SSH. Run this script again once it is online." >&2
  exit 1
fi

if [[ ! -x "${LOCAL_BIN}" ]]; then
  echo "[2/6] Building dist/gemini-web-acp..."
  (cd "${REPO_DIR}" && bun run build)
else
  echo "[2/6] Using built binary ${LOCAL_BIN}"
fi

echo "[3/6] Uploading binary, shared tunnel credentials, accounts, and cookies..."
ssh "${HOST}" bash -s <<'REMOTE'
set -euo pipefail
mkdir -p "${HOME}/.local/bin" "${HOME}/.config/gemini-web-acp/cookies" "${HOME}/.cloudflared" "${HOME}/.config/systemd/user"
chmod 700 "${HOME}/.config/gemini-web-acp" "${HOME}/.config/gemini-web-acp/cookies" "${HOME}/.cloudflared"
REMOTE

scp -q "${LOCAL_BIN}" "${HOST}:~/.local/bin/gemini-web-acp.new"
scp -q "${LOCAL_TUNNEL_CRED}" "${HOST}:~/.cloudflared/${SHARED_TUNNEL_ID}.json"
if [[ -f "${LOCAL_ACCOUNTS}" ]]; then
  scp -q "${LOCAL_ACCOUNTS}" "${HOST}:~/.config/gemini-web-acp/accounts.json"
fi
if [[ -d "${LOCAL_COOKIES_DIR}" ]]; then
  for f in "${LOCAL_COOKIES_DIR}"/*.json; do
    [[ -f "${f}" ]] || continue
    scp -q "${f}" "${HOST}:~/.config/gemini-web-acp/cookies/$(basename "${f}")"
  done
fi

echo "[4/6] Generating workstation config.json with shared secret and remote_peers..."
TMP_CFG="$(mktemp)"
trap 'rm -f "${TMP_CFG}"' EXIT
bun -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const cfg = JSON.parse(readFileSync(process.argv[1], "utf8"));
  cfg.mcp = cfg.mcp ?? {};
  cfg.mcp.host = "127.0.0.1";
  cfg.mcp.port = 18421;
  cfg.mcp.public_url = `https://${process.argv[2]}/mcp/${cfg.mcp.secret}`;
  cfg.mcp.devmode_app_mention = "@GeminiACP";
  cfg.mcp.remote_peers = [process.argv[3]];
  writeFileSync(process.argv[4], JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
' "${LOCAL_CFG}" "${SHARED_HOSTNAME}" "${LAPTOP_PEER_URL}" "${TMP_CFG}"
scp -q "${TMP_CFG}" "${HOST}:~/.config/gemini-web-acp/config.json"

echo "[5/6] Installing binary, shared tunnel unit, and restarting user services on ${HOST}..."
ssh "${HOST}" bash -s -- "${SHARED_TUNNEL_ID}" "${SHARED_HOSTNAME}" <<'REMOTE'
set -euo pipefail
SHARED_TUNNEL_ID="$1"
SHARED_HOSTNAME="$2"

chmod 755 "${HOME}/.local/bin/gemini-web-acp.new"
mv -f "${HOME}/.local/bin/gemini-web-acp.new" "${HOME}/.local/bin/gemini-web-acp"
chmod 600 "${HOME}/.cloudflared/${SHARED_TUNNEL_ID}.json" "${HOME}/.config/gemini-web-acp/config.json"
chmod 600 "${HOME}/.config/gemini-web-acp/cookies/"*.json 2>/dev/null || true

cat > "${HOME}/.cloudflared/gemini-web-acp.yml" <<EOF
tunnel: ${SHARED_TUNNEL_ID}
credentials-file: ${HOME}/.cloudflared/${SHARED_TUNNEL_ID}.json
ingress:
  - hostname: ${SHARED_HOSTNAME}
    service: http://127.0.0.1:18421
  - service: http_status:404
EOF

CLOUDFLARED_BIN="$(command -v cloudflared || echo "${HOME}/.local/bin/cloudflared")"
cat > "${HOME}/.config/systemd/user/cloudflared-gemini-web-acp.service" <<EOF
[Unit]
Description=Cloudflare Tunnel for shared Gemini Web ACP (${SHARED_HOSTNAME})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${CLOUDFLARED_BIN} tunnel --config ${HOME}/.cloudflared/gemini-web-acp.yml run ${SHARED_TUNNEL_ID}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now cloudflared-gemini-web-acp.service
systemctl --user restart cloudflared-gemini-web-acp.service gemini-web-acp.service
if systemctl --user list-unit-files cloudflared-gemini-web-acp-ws.service >/dev/null 2>&1; then
  systemctl --user enable --now cloudflared-gemini-web-acp-ws.service
fi
sleep 2
curl -fsS http://127.0.0.1:18421/healthz
echo ""
REMOTE

echo "[6/6] Verifying public & peer health endpoints..."
curl -fsS "https://${SHARED_HOSTNAME}/healthz" && echo ""
curl -fsS "${WS_PEER_URL}/healthz" && echo ""
echo "Workstation sync complete! Both machines now share https://${SHARED_HOSTNAME} (@GeminiACP)."
