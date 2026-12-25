# Local Use (PC + Laptop)

`gemini-web-acp` runs as a local stdio ACP server and exposes the local Streamable HTTP MCP hub on `127.0.0.1:18421`.

## 1. Install on each machine

```bash
git clone https://github.com/HsnSaboor/gemini-web-acp.git
cd gemini-web-acp
bash scripts/setup-local.sh
```

Requirements: `bun`, `rg`, `fd`, and optionally `cloudflared` + a running Ardia browser.

## 2. Sign in and import cookies (per machine)

Open `https://gemini.google.com` in Ardia and make sure all intended Google accounts are signed in (their `/u/0`, `/u/1`, … indexes are what `accounts.json` points to).

```bash
gemini-web-acp import-cookies
gemini-web-acp usage --live
gemini-web-acp doctor
```

If your account order differs on a second machine, edit `~/.config/gemini-web-acp/accounts.json` and set each account's `user_index` to the matching `/u/N` index:

- `mughalistian@gmail.com` → current machine `/u/1`
- `mualim.apps@gmail.com` → current machine `/u/2`
- `alsaboor1@gmail.com` → current machine `/u/3`
- `business.saboorhassan@gmail.com` → current machine `/u/0`

## 3. Connect `@GeminiACP` per account

The Gemini connector is a Google-account setting. In Ardia, while signed into each account, open:

`https://gemini.google.com/u/<N>/customize/connectors`

Create a custom app with the public URL from `~/.config/gemini-web-acp/config.json` (`mcp.public_url`) and allow all tools. Repeat for every account in `accounts.json`.

If the public URL is not reachable from your machine, configure a Cloudflare tunnel (or another HTTPS tunnel) to `http://127.0.0.1:18421` and put that HTTPS `/mcp/<secret>` URL in `config.json` and the Gemini connector.

## 4. Configure T3 Code and other ACP clients

In T3 Code (or any ACP client such as Zed/custom ACP client), register an ACP agent with:

- Command: `~/.local/bin/gemini-web-acp`
- Arguments: `["acp"]`

No extra environment variables are required; config lives in `~/.config/gemini-web-acp`.

## 5. Verify a live tool call

From the repo:

```bash
bun run smoke                    # default Neon Chat
bun run smoke gemini-task-pro-pool  # Task mode
bun run smoke gemini-helium-high-pro-pool
```

Or simply send a prompt in T3 Code asking Gemini to call `@GeminiACP bash` with `echo OK`.

Models exposed:

- `gemini-neon-high-pool` (Chat, Neon)
- `gemini-helium-high-pro-pool` (Chat, Helium)
- `gemini-task-pro-pool` (Task, Neon fixed High)
- `gemini-helium-task-pro-pool` (Task, Helium fixed High)

## Client configuration paths (this machine)

### T3 Code nightly
Edit `~/.t3/userdata/settings.json`:

```json
{
  "providerInstances": {
    "gemini-web-acp": {
      "driver": "acpRegistry",
      "displayName": "Gemini Web ACP",
      "enabled": true,
      "config": {
        "source": "registry",
        "agentId": "gemini",
        "commandPath": "/home/<user>/.local/bin/gemini-web-acp",
        "commandArgs": ["acp"]
      }
    }
  }
}
```

Restart T3 Code after changing it. T3 also caches probed models in `~/.t3/caches/gemini-web-acp.json`.

### Zeron
Zeron stores own ACP agents under `~/.zeron/agents/<id>/agent.json`. On this machine it is registered as:

- id: `own.gemini-web-acp`
- harness: `acp.own.gemini-web-acp`
- program: `/home/<user>/.local/bin/gemini-web-acp`
- args: `["acp"]`

If the engine is running, add it through the Zeron IPC RPC method `AddOwnAgent` with `{ name, command, env }` (e.g. `command: "/home/<user>/.local/bin/gemini-web-acp acp"`). The Zeron UI will then show **Gemini Web ACP** under Providers.
