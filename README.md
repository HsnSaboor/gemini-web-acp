# gemini-web-acp v2.0

Pure-browserless ACP v1 bridge for Gemini Web built in TypeScript and compiled with Bun AOT (`bun build --compile`).

## Architecture

- **Pure HTTP/2 Gemini client (`src/gemini-http/`):** Connects directly to `gemini.google.com` without running a browser at runtime.
  - `bootstrap.ts`: Fetches and caches `WIZ_global_data` (`SNlM0e`, `cfb2h`, `FdrFJe`, `hl`) per `/u/X` account.
  - `rpc.ts`: Executes `batchexecute` RPCs (`jSf9Qc` live 5h/weekly quota, `otAQ7b` model catalog, `ESY5D` account prefs, `GPRiHf` warnings).
  - `channel.ts`: Opens and drives the `geminiweb-pa.clients6.google.com/v1/processSession` WebChannel with the 99-slot JSPB protocol, base64 protobuf model headers, length-prefixed frame decoding, and terminate/cancel frames.
  - `botguard.ts`: Generates the per-request BotGuard attestation token (`WAA/Create` + in-process JSDOM VM) required by the current `processSession` backend.
  - `stream.ts`: Builds DevMode Task/chat generation payloads (including BotGuard response/salt, context id, and turn index), streams text/thought deltas over `processSession`, tracks multi-turn `cid`/`rid`/`rcid` and control tokens, guards against served-model downgrades, records `jSf9Qc` 5h deltas, and downloads generated media artifacts.
  - `custom-mcp.ts`: Resolves the registered `@GeminiACP` connector via `SFvMZb`/`PXXNzd`/`QOyZyd`, binds it to `inner[9]`, handles Task onboarding (`L5adhe`/`UVb0T`), and sends server-side cancel (`NkpXw`).
  - `upload.ts`: Resumable attachment upload + `ProcessFile` registration into `inner[0][3]`.
  - `pool.ts`: Schedules Pro and Free accounts by lowest `jSf9Qc` 5h used percentage, enforces strict pinning on `gemini-neon-high-jio`, and rotates automatically on `429`/quota limits.
  - `client.ts`: Manages per-profile cookie jars (`0600`) with 10-minute `RotateCookies` keepalive and `SAPISIDHASH`/`SAPISID1PHASH`/`SAPISID3PHASH` signing. Expired profiles automatically re-import from live Ardia CDP (60s cooldown).
- **Embedded Streamable HTTP MCP hub (`src/mcp/`):** Exposes local `pi-coding-agent` tools, `codemode`, user MCP servers, and T3 Code proxy tools over a single local HTTP endpoint.
- **SQLite telemetry & Rust WASM tokenizer (`src/telemetry/`):** Offline `o200k_base` token counting via `@goliapkg/tiktoken-wasm` and WAL-mode SQLite persistence.
- **Optional Ardia fallback (`src/browser/ardia-fallback.ts`):** Disabled by default (`fallback_enabled: false`). Ardia CDP is only used on demand by `import-cookies` to extract live Google cookies.

## Logical ACP Models

| Model ID | Mode | Default Thinking | Routing |
| --- | --- | --- | --- |
| `gemini-neon-high-pool` | Chat | High | Rotates Pro pool by lowest `jSf9Qc` 5h used % |
| `gemini-neon-high-jio` | Chat | High | Pinned to primary Pro account (`mualim-pro`) |
| `gemini-task-pro-pool` | Task | High | Opt-in Task mode with Turn-1 split-brain guardrail |
| `gemini-helium-high-pool` | Chat | High | Rotates Free pool (`Helium`) |
| `gemini-helium-high-pro-pool` | Chat | High | Rotates Pro pool (`Helium`) |
| `gemini-helium-task-pro-pool` | Task | Fixed High | Pro pool Task mode (`Helium`); no thinking config |

Chat mode supports configurable thinking levels; Task mode uses fixed High thinking and exposes only Task models.

## Build & Setup

```bash
bun install
bun run typecheck
bun test
bun run build
bun run install-bin
```

### Run the MCP daemon as a supervised service

The daemon exits cleanly when it detects a newer installed binary, so it needs a
supervisor to come back after `install-bin`. Without one it stays down and the
tunnel serves a dead process.

```bash
bun run install-service   # install + enable the systemd --user unit
bun run recycle           # restart via systemd (falls back to nohup if absent)
```

Files: `deploy/gemini-web-acp.service` and `deploy/recycle.sh`.
Inspect with `systemctl --user status gemini-web-acp.service`.

Initialize config and import cookies once from a logged-in Ardia session:

```bash
gemini-web-acp init-config
gemini-web-acp import-cookies
gemini-web-acp doctor
gemini-web-acp usage --live
```

## CLI Commands

- `gemini-web-acp [acp]` — Run ACP v1 stdio server + embedded MCP HTTP hub
- `gemini-web-acp mcp [--cwd DIR] [--port N]` — Run standalone MCP HTTP server
- `gemini-web-acp usage [--account ID] [--live] [--format table|md|json]` — Live `jSf9Qc` or cached quota table
- `gemini-web-acp stats [--account ID] [--window 5h] [--format table|json]` — Token & 5h-delta telemetry
- `gemini-web-acp export [--account ID] [--format csv|json]` — Export turn telemetry
- `gemini-web-acp import-cookies [--profile P]` — Extract Google/Gemini cookies from Ardia CDP
- `gemini-web-acp calibrate-devmode [--file F]` — Parse DevTools `Copy as cURL` into `devmode-calibration.json`
- `gemini-web-acp doctor` — Verify binaries, cookie jars, tokenizer, and config
