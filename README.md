# gemini-web-acp

Single-binary TypeScript / Bun AOT ACP provider that bridges **Gemini Web** (`Neon` Pro, `Helium` Free/Pro — both supporting Chat & Task modes) into **T3 Code** with full native UI parity:

- **Latest `@earendil-works/pi-coding-agent` (1.11.0)** SDK factory tools (`createCodingTools(cwd)`, `createReadOnlyTools(cwd)`) + async `bash` soft-timeout job registry (`bash`, `bash_poll`, `bash_kill`) + concurrent `read_files` + multimodal-safe `~/.pi/agent/extensions` loader
- **Dual-era Streamable HTTP MCP** (`/mcp/:secret`): **MCP `2026-07-28`** (`server/discover`, stateless `_meta` envelope, `Mcp-Method`/`Mcp-Name` headers) + **`2025-11-25` / `2025-03-26`** (`initialize`), with automatic multi-process primary/peer hub election & forwarding
- **Full T3 Code ACP Parity** (`@agentclientprotocol/sdk` 2.16.0):
  - `loadSession: true`, `session/load`, `session/resume`, `session/fork`, `session/list`, `session/delete`, `session/set_model`, `session/set_mode`, `session/set_config_option`, `session/set_title`, `session/request_permission`, `session/cancel`
  - Two-phase `tool_call` → `tool_call_update` with multi-hunk diffs, pre-edit `oldText`, structured `bash` `exitCode`, and native T3 MCP tool identity (`_meta: { serverId: "t3-code", toolName }`)
  - Native `agent_thought_chunk` + `thoughtTokens` (`reasoningTokens`), `usage_update`, `notice` updates, `/compact` (`compaction_update`), and `$`-prefixed Skills discovery (`cognition.ai/category: "Skills"`)
  - Automatic same-turn **Visual Relay** for MCP tool-returned images (`read`, `read_files`, `device_screenshot`, `html_preview`) via CDP while Google DevMode strips MCP `ImageContent` pixels
  - **Per-`(account, mode)` conversation slot caching & delta-only handoffs**: `chat <-> task` ping-pong, cross-harness switching (`pi -> gemini -> pi -> gemini`), and cancelled turns reuse warm cached Gemini Web conversations and inject only missed-turn deltas (`mode_return` / `account_return` / `harness_return`), opening a fresh chat only on new thread, `session/fork`, rollback/rewind, `/compact`, failover, or first entry into a mode
  - **Trusted-surface error classification**: model Markdown can never trigger a system-error abort; stale previous-turn DOM is marked and ignored; Task-sandbox detection is gated to Task mode and fresh plain error replies only
  - **Content-hash attachment dedupe**: T3's `[Attached image ...]` marker + base64 image block for the same file upload once, with per-tab/per-turn upload guards and composer preview settling
  - **Hardened Ardia transport**: bounded 20s/25s CLI spawn timeouts, transient socket-reset retries, correct `tabGroups.list` group reuse, and file-input wait retries
- **Ardia Browser** sanctioned CLI automation (`ardia call` + `ardia browse cdp`) with 1:1 per-session tab isolation (`<= 5` tab LRU cap), collapsed tab groups, fast follow-up turn reuse, Chat/Task toggle, thinking-level control, persistent `/devmode/<chatId>` resume, quota-aware cooldown hydration, Canvas/media artifact capture, and live `/usage` scraping
- **Rust WASM SIMD tokenizer** (`@goliapkg/tiktoken-wasm` 5.9.2 `o200k_base`) + **`bun:sqlite`** WAL telemetry & session store

## Build & Install

```bash
bun install
bunx tsc --noEmit
bun test
bun run build
bun run install-bin
```

## CLI Commands

```bash
gemini-web-acp doctor                                                # Verify binaries, tokenizer, config & Ardia socket
gemini-web-acp init-config                                           # Generate ~/.config/gemini-web-acp/{config,accounts}.json
gemini-web-acp acp                                                   # Run ACP stdio + embedded MCP HTTP server (default)
gemini-web-acp mcp --cwd . --port 18421                              # Run standalone Streamable HTTP MCP server
gemini-web-acp usage [--account ID] [--live] [--format table|md|json] # Per-account 5h/weekly quota & token usage
gemini-web-acp accounts [--format table|json]                        # List configured accounts, models & remaining quota
gemini-web-acp sessions [--cwd DIR] [--format table|json]            # List persisted SQLite ACP sessions & chat IDs
gemini-web-acp stats [--account ID] [--window 5h] [--format table|json] # Daily or 5h rolling token telemetry
gemini-web-acp export [--account ID] [--format csv|json]             # Export raw turn telemetry
```

## In-Chat Slash Commands

- `/usage [live | account-id]` — cached SQLite quota table (0 quota burn) or live `/u/X/usage` refresh
- `/compact [focus]` — summarize thread context and cleanly reset to a fresh Gemini Web chat
- `/model <id>`, `/mode <chat|task>`, `/thinking <low|medium|high>`, `/stats`

## T3 Code Setup

1. Run `gemini-web-acp init-config` and set `public_url` to your tunnel URL (e.g. `https://your-tunnel.example.com/mcp/<secret>`).
2. In Ardia (`gemini.google.com/u/X/devmode?pageId=none`), register the Streamable HTTP app pointing at `public_url`.
3. Configure `~/.t3/userdata/settings.json` with `driver: "acpRegistry"`, `source: "registry"`, `agentId: "gemini"`, `commandPath: "/home/<you>/.local/bin/gemini-web-acp"`, `commandArgs: ["--acp"]` to get the official Gemini sparkle icon in T3 Code.
