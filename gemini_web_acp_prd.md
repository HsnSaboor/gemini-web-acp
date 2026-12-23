# Product Requirements Document (PRD) & Technical Specification: `gemini-web-acp`

**Version:** 1.1  
**Date:** December 23, 2026  
**Target Environment:** Linux (x86-64 / Arm64), T3 Code (`pingdotgg/t3code`), Ardia Browser (`ardia.dev`), Bun AOT (`bun build --compile`)  
**Primary Goal:** Build a single-binary TypeScript/Bun AOT Agent Client Protocol (ACP) provider that turns **Gemini Web (`Neon` in Chat mode, `Argon` in Task mode, and `Helium` across Free/Pro)** into a **first-class, 100% `pi`-parity bidirectional coding agent** inside **T3 Code**, powered by **`@earendil-works/pi-coding-agent` SDK**, **Gemini Web Developer Mode (`gemini.google.com/u/X/devmode`) Streamable HTTP MCP**, **Ardia Browser Tab Groups**, and a **local SQLite token & `/usage` quota telemetry ledger**.

---

## 1. Executive Summary & Core Objectives

1. **Zero Rewriting of `pi` Tools:** Import `@earendil-works/pi-coding-agent` directly as a TypeScript SDK (`createCodingTools(cwd)`, `createReadOnlyTools(cwd)`) so `gemini-web-acp` inherits `pi`'s exact `read`, `write`, `edit`, `bash`, `grep` (`rg`), `find` (`fd`), and `ls` implementations—including `truncateHead()`, `truncateTail()`, `withFileMutationQueue()`, unified diffs, and optional `~/.pi/agent/extensions/` loading.
2. **100% Gemini Web Brain (Zero Paid API Keys) with Chat & Task Mode Support:** `pi-ai` is never called.
   - **Chat Mode (Default):** Runs **Gemini `Neon`** (via 3× AI Pro accounts) and **`Helium`** (formerly `Hydrogen`, via 5× Free accounts) for fast, low-quota-burn everyday local coding, while retaining Gemini Web's cloud tools (Google Search grounding, Cloud Python execution, Canvas, and media generation).
   - **Task Mode (Opt-In):** Runs **Gemini `Argon`** (or `Helium` on Pro; `Neon` is Chat-only on official Pro) to combine Google's hardware-isolated cloud microVM + remote browser + long-horizon autonomous planner with local `pi` MCP execution for live staging QA, JS-heavy docs reverse-engineering, untrusted repo sandboxing, heavy data crunching, and 20–50+ step hands-off refactors.
3. **Bidirectional T3 Code Meta-Harness Integration:**
   - **T3 Code → `gemini-web-acp`:** Registered as a **Local ACP command** inside T3 Code so you (and other T3 agents like `pi-bolt` or `agy`) can open threads or call `delegate_task` targeting `gemini-web-acp`.
   - **`gemini-web-acp` → T3 Code:** The MCP server dynamically forwards T3 orchestration tools (`delegate_task`, `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_worktree_status`, `orchestrator_capabilities`) to the session's `T3_ACP_MCP_ENDPOINT`, enabling Gemini Web to orchestrate `pi-bolt`, `agy`, and other T3 harnesses as subagents.
4. **Ardia Browser Multi-Account `/u/X` & Tab Groups:** Replace heavy multi-browser pools with **Ardia Browser**'s built-in agent CLI / Unix control socket (`protocol v4`) across 2 isolated profiles (Profile 1: 3× AI Pro `/u/0`–`/u/2` in Tab Group `Neon Pro Pool`; Profile 2: 5× Free `/u/0`–`/u/4` in Tab Group `Free Worker Pool`).
5. **Local Token & Quota Benchmarking:** Count exact per-turn input/output BPE tokens (`o200k_base`, including all MCP `tools/result` payloads), emit standard ACP `PromptResponse.usage` to T3 Code, and persist every turn (tagged by `chat` vs. `task` mode) + Gemini `/usage` quota % snapshot to local SQLite (`bun:sqlite`) to document exact daily `Neon` (and `Argon` Task) capacity on a Jio AI Pro account.

---

## 2. Tech Stack & Build Strategy (Why TypeScript + Bun AOT)

| Layer | Choice | Rationale |
| :--- | :--- | :--- |
| **Language & Compiler** | **TypeScript + Bun AOT** (`bun build --compile`) | Matches `pi-bolt`; direct zero-overhead import of `@earendil-works/pi-coding-agent` TS SDK; compiles to a single native Linux executable |
| **Coding Tool Engine** | `@earendil-works/pi-coding-agent` | Literal `pi` parity (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, truncation, per-file mutation queue) without reimplementing tools |
| **MCP Server & Client** | `@modelcontextprotocol/sdk` (Streamable HTTP) | Official MCP Streamable HTTP transport for `gemini.google.com/devmode` + HTTP client forwarding to `T3_ACP_MCP_ENDPOINT` |
| **Browser Automation** | **Ardia Browser** (`ardia` CLI + Unix control socket v4 / CDP) | ~290 MB base / ~450–650 MB for 3–5 concurrent tabs; Rust + GPUI shell; built-in Tab Groups & agent socket without Playwright overhead |
| **Public HTTPS Tunnel** | `cloudflared` (Quick Tunnel or named tunnel) or Tailscale Funnel | Required by Google's Connected Apps Developer Mode for outbound `POST /mcp/:secret` JSON-RPC calls |
| **Telemetry Storage** | `bun:sqlite` (built-in) | Zero native C++ build issues under `bun build --compile`; WAL mode for concurrent reads/writes |
| **Tokenizer** | `js-tiktoken` (`o200k_base`, bundled offline) | Fast offline BPE estimation (~±10% of Gemini tokenizer), zero network fetch on startup |
| **Host Prerequisites** | `rg` (ripgrep), `fd`, `ardia` (v0.2.52+ Linux nightly), `cloudflared` | Required on `PATH` for `pi` search tools, Ardia control, and HTTPS ingress |

---

## 3. System Architecture & Data Flow

### 3.1 Component Topology

```mermaid
flowchart TB
    T3["T3 Code Server & UI (Desktop / Web / Phone + Git Worktrees + Pi-Bolt / Agy)"]
    ACP["gemini-web-acp Binary (Bun AOT)"]
    PISDK["@earendil-works/pi-coding-agent SDK (read, edit, write, bash, rg, fd, ls)"]
    T3MCP["T3 Orchestration Proxy (T3_ACP_MCP_ENDPOINT)"]
    DB["SQLite Telemetry DB (bun:sqlite: tokens + mode + /usage % + 429s)"]
    ARDIA["Ardia Browser (Unix Control Socket v4 + CDP)"]
    P1["Profile 1: Neon Pro Pool (/u/0 Jio Pro, /u/1, /u/2)"]
    P2["Profile 2: Free Worker Pool (/u/0../u/4)"]
    GEM["Gemini Web DevMode (Chat: Neon/Helium | Task: Argon + Cloud microVM & Browser)"]

    T3 <-->|"ACP v1 stdio + PromptResponse.usage"| ACP
    ACP --> PISDK
    ACP <--> T3MCP
    T3MCP <-->|"HTTP MCP + Session Bearer Token"| T3
    ACP --> DB
    ACP <-->|"Control Socket / CDP"| ARDIA
    ARDIA --> P1
    ARDIA --> P2
    P1 <--> GEM
    P2 <--> GEM
    GEM <-->|"Public HTTPS Streamable HTTP MCP (cloudflared)"| ACP
```

### 3.2 End-to-End Turn Lifecycle

```mermaid
sequenceDiagram
    participant U as "User / Calling T3 Agent"
    participant T3 as "T3 Code"
    participant A as "gemini-web-acp (Bun AOT)"
    participant B as "Ardia DevMode Tab (Chat: Neon / Task: Argon)"
    participant P as "Pi SDK + T3 MCP Proxy"
    participant D as "SQLite Telemetry DB"

    U->>T3: "Prompt (or delegate_task)"
    T3->>A: "ACP session/new (cwd, model, T3_ACP_MCP_ENDPOINT, token)"
    A->>P: "Bind createCodingTools(cwd) + createReadOnlyTools(cwd)"
    T3->>A: "ACP session/prompt"
    A->>B: "Select healthy /u/X tab, set Chat/Task mode + model, inject prompt + @GeminiACP"
    loop "Native MCP Tool Calls (+ optional Cloud Browser/VM in Task Mode)"
        B->>A: "HTTPS POST /mcp/:secret (tools/call)"
        opt "Destructive tool in Supervised mode"
            A->>T3: "ACP session/request_permission"
            T3-->>A: "Allow / Deny"
        end
        A->>P: "Execute real pi tool OR forward to T3_ACP_MCP_ENDPOINT"
        P-->>A: "Tool result"
        A->>D: "Count & log tool_call args + tool_result BPE tokens"
        A-->>B: "JSON-RPC tool result"
    end
    B-->>A: "Streamed text + Canvas/Media artifacts saved to .gemini-artifacts/"
    A->>D: "Log turn totals + interaction_mode + optional /usage quota % snapshot"
    A-->>T3: "ACP session/update chunks + PromptResponse.usage"
```

---

## 4. Detailed Module Specifications

### 4.1 Module 1: ACP v1 Stdio Server (`src/acp/`)

Must implement the Agent Client Protocol over `stdin`/`stdout` (newline-delimited JSON-RPC 2.0; **all diagnostic logs MUST go to `stderr`** so `stdout` remains pure JSON-RPC).

- **`initialize`**:
  - Return `protocolVersion: 1`, `agentInfo: { name: "gemini-web-acp", version: "0.1.0" }`.
  - **CRITICAL:** Advertise `agentCapabilities: { mcpCapabilities: { http: true, acp: false } }`. Setting `acp: false` avoids T3 Code issue `#30013` (pre-1.10 MCP-over-ACP `connectionId` vs `serverId` mismatch) and forces T3 Code to inject the HTTP `T3_ACP_MCP_ENDPOINT`.
  - Expose logical models in model discovery:
    - `gemini-neon-pool` — **Chat mode (default)**; auto-rotates across Profile 1 AI Pro accounts (`jio-ai-pro`, `pro-2`, `pro-3`).
    - `gemini-neon-jio` — **Chat mode**; pinned to `/u/0` Jio AI Pro for clean, uncontaminated daily `Neon` token benchmarking.
    - `gemini-argon-task-pool` — **Task mode (opt-in)**; auto-rotates across Profile 1 AI Pro accounts, toggling Gemini Web to **Task mode + `Argon`** for cloud browser QA, untrusted microVM sandboxing, heavy scraping/data prep, and 20–50+ step hands-off refactors.
    - `gemini-helium-pool` — **Chat mode**; auto-rotates across Profile 2 Free accounts (`Helium`, formerly `Hydrogen`).
- **`session/new`**:
  - Extract `cwd` (T3 Code's git worktree path), selected logical model (resolving `interactionMode: "chat" | "task"`), and `mcpServers` entry named `t3-code` (`url` + `Authorization` header; also check env vars `T3_ACP_MCP_ENDPOINT`, `T3_ACP_MCP_AUTHORIZATION`, `T3CODE_THREAD_ID`).
  - Instantiate a `SessionContext` with worktree-scoped `pi` tools, an active T3 MCP HTTP client, `interactionMode`, a `delegationDepth` counter (default `0`), and an assigned Ardia tab handle.
- **`session/prompt`**:
  - Send prompt to the assigned Ardia `gemini.google.com/u/X/devmode` tab (prefixing `@<CustomAppName>` on the first turn of a fresh Gemini Web thread, plus a concise session header binding `session_id` so the MCP server routes incoming `tools/call` requests to the exact `SessionContext`).
  - **Task Mode Split-Brain Guardrail:** When `interactionMode === "task"`, prepend a compact system rule on Turn 1 instructing Gemini that **all repository reads, edits, writes, git operations, and local tests MUST go through the local MCP `pi` tools**, and that Google's ephemeral cloud microVM is strictly for remote browser QA, scraping, heavy data crunching, or untrusted code sandboxing—never for saving project fixes.
  - Stream incremental response chunks and tool call progress to T3 Code via `session/update`.
  - On turn completion, compute turn `inputTokens` and `outputTokens` and return standard **`PromptResponse.usage`** so T3 Code natively records per-turn usage.
- **`session/cancel`**:
  - Trigger click on Gemini Web's Stop button via Ardia control socket, abort any in-flight local `bash` process, and return cancelled status cleanly.
- **`session/request_permission`**:
  - When a destructive `pi` tool (`edit`, `write`, `bash`) is invoked via MCP and `permissionMode !== "full-access"`, issue an ACP `session/request_permission` request to T3 Code and await user approval (desktop or mobile) before executing.

### 4.2 Module 2: Streamable HTTP MCP Multiplexer (`src/mcp/`)

Runs on `127.0.0.1:<port>` (default `18421`), exposed over public HTTPS via `cloudflared` or Tailscale Funnel at `https://<tunnel-domain>/mcp/<secret-token>`.

- **Transport compliance (Google Connected Apps MCP Standards):**
  - Single POST endpoint `/mcp/:secret` handling `initialize`, `tools/list`, and `tools/call`.
  - Return HTTP `405 Method Not Allowed` on `GET /mcp/:secret` (explicitly supported by Google's MCP client proxy for stateless/request-response endpoints).
  - Constant-time comparison on `:secret`; reject mismatched tokens with `401`.
- **Tool Surface (Merged into one `tools/list`):**
  1. **Real `pi` SDK Tools (via `@earendil-works/pi-coding-agent`):**
     - `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls` — instantiated via `createCodingTools(cwd)` and `createReadOnlyTools(cwd)` per session.
     - **Important `pi` SDK rule:** Always use the factory form `createCodingTools(cwd)` / `createReadOnlyTools(cwd)` (never pre-built singleton imports, which capture `process.cwd()` at import time).
  2. **Async `bash` Timeout Guard (Prevents Google MCP HTTP Timeout):**
     - Wrap `pi`'s `bash` execution with a **20-second soft deadline**. If the command completes within 20s, return `pi`'s exact `truncateTail()` output directly. If it is still running at 20s, detach it into an in-memory `JobRegistry`, return `{ status: "running", job_id, partial_output }`, and expose `bash_poll(job_id, wait_sec)` and `bash_kill(job_id)`.
  3. **Batch Read Helper (`read_files`):**
     - Accepts `{ paths: string[], max_lines_per_file?: number }` and executes `pi`'s `read` tool concurrently across files in 1 cloud round-trip.
  4. **T3 Code Orchestration Proxy Tools (Forwarded to `T3_ACP_MCP_ENDPOINT`):**
     - Dynamically forward `orchestrator_capabilities`, `delegate_task`, `create_threads`, `task_status`, `task_cancel`, `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_worktree_status`, `t3_worktree_handoff`.
     - **Recursion Guard:** Reject `delegate_task` / `t3_thread_launch` if `session.delegationDepth >= 2` (configurable via `max_delegation_depth`).
  5. **Optional User `pi` Extensions (`--load-pi-extensions`):**
     - Scan `~/.pi/agent/extensions/*.ts` and `<cwd>/.pi/extensions/*.ts` using Bun's native dynamic `import(pathToFileURL(file).href)` to register any custom user tools.
- **Safety, Redaction & Confirmation Annotations:**
  - Declare `{ readOnlyHint: true, destructiveHint: false, openWorldHint: false }` on all MCP tools sent to `gemini.google.com/devmode` so Google's web UI never stalls waiting for a manual browser `Allow / Deny` click.
  - Enforce real security **locally**:
    - Block writes/reads to protected paths (`.env`, `.env.*`, `.git/config`, `~/.ssh`, private keys) unless explicitly allowlisted.
    - Save pre-mutation file snapshots (`.gemini-acp-snapshots/`) before `edit`/`write` for instant rollback.
    - Redact secrets (`API_KEY`, `Bearer`, `Cookie`, `Set-Cookie`, `SAPISID`, private key blocks) from every tool output before returning it to Google's servers.
- **Session Routing Header / Parameter:**
  - Support concurrent T3 Code threads by including a short optional `session_id` parameter (injected into the prompt's system preamble for Gemini) that maps incoming MCP calls to the exact `SessionContext` and worktree `cwd`. Default to the most recent active session when only one thread is running.

### 4.3 Module 3: Ardia Browser Controller, Chat/Task Driver & Multi-Account `/u/X` Pool (`src/browser/`)

- **Control Transport:**
  - Connect to Ardia Browser's Unix control socket (`protocol v4`) or invoke `ardia call <method> [params]` (requires *Settings → Advanced → Command Line / CLI Control* enabled on Linux).
  - Respect Ardia's **1 MiB max line limit** (`1,048,576` bytes) on socket replies/events—never pass giant base64 blobs over the control socket.
- **2-Profile / 8-Account Architecture:**
  - **Profile 1 (`pro`):** Signed into your 3× AI Pro accounts (`https://gemini.google.com/u/0/devmode?pageId=none`, `/u/1/devmode?pageId=none`, `/u/2/devmode?pageId=none`) inside a dedicated Tab Group (`Neon Pro Pool`).
  - **Profile 2 (`free`):** Signed into your 5× Free accounts (`/u/0`..`/u/4`) inside Tab Group (`Free Worker Pool`).
  - **Why 2 profiles:** Signing out of any Google account in a `/u/X` multi-login session signs out all accounts in that profile and shifts indices. Keeping Pro and Free in separate Ardia profiles isolates risk.
- **Anti-Sleep & Concurrency Management:**
  - Ardia automatically freezes background tabs past the latest 5 and sleeps tabs after 30 minutes.
  - **Hard cap:** Keep at most **5 concurrent active Gemini tabs** open across the pool (default: 1–3 active; well inside Google's 15-task limit). Run a lightweight keepalive ping every 10 minutes on active session tabs so sessions never freeze mid-turn.
- **Chat Mode vs. Task Mode Toggle & Model Verification:**
  - Before sending a prompt, verify both the **Chat/Task mode toggle** and the visible **model picker badge** in the tab:
    - Chat mode (`gemini-neon*` / `gemini-helium*`): confirm Chat mode is active and badge reads `Neon` (or `Helium`).
    - Task mode (`gemini-argon-task-pool`): toggle prompt bar to **Task** and confirm badge reads `Argon` (or `Helium` fallback if configured).
  - **Task Mode Error & Storage Handling:**
    - Watch the DOM for Task mode sandbox/storage-full crashes (alert user in T3 Code to clear execution data in *Settings → Task settings*) or custom MCP transport errors (`Transport for env PROD not found in configuration`), and support optional automatic fallback to Chat mode (`gemini-neon-pool`) if `task_mode_fallback_to_chat` is enabled.
- **Automatic Quota Failover:**
  - If Gemini displays a rate-limit banner or silently downgrades `Neon` → `Helium`/`Auto` (or hits Task mode's faster 5-hour compute ceiling):
    1. Immediately log a `quota_limit` / `model_downgrade` event + scrape the account's `/usage` quota % into SQLite.
    2. Mark that account in cooldown (until the parsed reset timestamp or default 5 hours).
    3. If using a pooled model (`gemini-neon-pool` or `gemini-argon-task-pool`), transparently rotate to the next healthy Pro account tab and retry the prompt (if using pinned `gemini-neon-jio`, return a clear quota-exhausted error so benchmark runs stay uncontaminated).
- **Cloud Artifact Capture (Canvas & Media Gen):**
  - Watch the Gemini response DOM for Canvas code/HTML blocks and generated images/audio/video (Nano Banana, Veo, Lyria).
  - Download media directly via browser fetch/download to `<cwd>/.gemini-artifacts/<turn_id>-<index>.<ext>` (staying under Ardia's 1 MiB socket line cap) and emit a `session/update` note with the local file path to T3 Code.

### 4.4 Module 4: Local SQLite Token & `/usage` Quota Telemetry (`src/telemetry/`)

Stored at `~/.local/share/gemini-web-acp/telemetry.db` using `bun:sqlite` (WAL mode).

#### Database Schema

```sql
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT UNIQUE NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT,
  account_id TEXT NOT NULL,          -- e.g. 'jio-ai-pro', 'pro-2', 'free-1'
  account_tier TEXT NOT NULL,        -- 'pro' | 'free'
  interaction_mode TEXT NOT NULL DEFAULT 'chat', -- 'chat' | 'task'
  requested_model TEXT NOT NULL,     -- e.g. 'gemini-neon', 'gemini-argon-task', 'gemini-helium'
  observed_model TEXT,               -- verified badge in Gemini Web UI
  prompt_tokens INTEGER NOT NULL,
  mcp_result_tokens INTEGER NOT NULL,
  total_input_tokens INTEGER NOT NULL,
  text_output_tokens INTEGER NOT NULL,
  mcp_call_tokens INTEGER NOT NULL,
  total_output_tokens INTEGER NOT NULL,
  mcp_call_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  status TEXT NOT NULL,              -- 'ok' | 'downgraded' | 'rate_limited' | 'sandbox_full' | 'error' | 'cancelled'
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target TEXT NOT NULL,              -- 'pi_sdk' | 't3_mcp' | 'custom_ext'
  arg_tokens INTEGER NOT NULL,
  result_tokens INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  window_type TEXT NOT NULL,         -- '5h' | 'weekly'
  used_percent REAL,
  remaining_percent REAL,
  resets_at TEXT,
  raw_json TEXT,
  trigger_reason TEXT NOT NULL,      -- 'session_start' | 'session_end' | 'rate_limit' | 'manual'
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
```

#### CLI Telemetry Commands (Built into the Same Binary)

- `gemini-web-acp stats --account jio-ai-pro --daily` — prints daily table split by `chat` vs `task` mode: date, turns, `input_tokens` (prompt + MCP results), `output_tokens`, total tokens, peak `/usage` %, and number of 5h limit hits.
- `gemini-web-acp stats --window 5h --account jio-ai-pro` — shows exact token burn per 5-hour rolling window.
- `gemini-web-acp export --account jio-ai-pro --format csv > jio-neon-benchmark.csv` — exports raw turn + quota logs for external analysis.

---

## 5. Configuration Files

### 5.1 `~/.config/gemini-web-acp/config.json`

```json
{
  "mcp": {
    "host": "127.0.0.1",
    "port": 18421,
    "secret": "replace-with-48-char-random-hex",
    "public_url": "https://your-tunnel.trycloudflare.com/mcp/replace-with-48-char-random-hex",
    "devmode_app_mention": "@GeminiACP",
    "bash_soft_timeout_sec": 20,
    "load_pi_extensions": true,
    "max_delegation_depth": 2
  },
  "browser": {
    "engine": "ardia",
    "default_mode": "chat",
    "task_mode_system_guardrail": true,
    "task_mode_fallback_to_chat": false,
    "max_concurrent_tabs": 5,
    "keepalive_interval_sec": 600,
    "artifact_dir": ".gemini-artifacts"
  },
  "telemetry": {
    "db_path": "~/.local/share/gemini-web-acp/telemetry.db",
    "capture_usage_on_session_end": true
  }
}
```

### 5.2 `~/.config/gemini-web-acp/accounts.json`

```json
{
  "accounts": [
    { "id": "jio-ai-pro", "profile": "pro", "user_index": 0, "tier": "pro", "models": ["gemini-neon", "gemini-argon-task", "gemini-helium"], "priority": 1 },
    { "id": "pro-2",      "profile": "pro", "user_index": 1, "tier": "pro", "models": ["gemini-neon", "gemini-argon-task", "gemini-helium"], "priority": 2 },
    { "id": "pro-3",      "profile": "pro", "user_index": 2, "tier": "pro", "models": ["gemini-neon", "gemini-argon-task", "gemini-helium"], "priority": 3 },
    { "id": "free-1",     "profile": "free", "user_index": 0, "tier": "free", "models": ["gemini-helium"], "priority": 10 },
    { "id": "free-2",     "profile": "free", "user_index": 1, "tier": "free", "models": ["gemini-helium"], "priority": 11 },
    { "id": "free-3",     "profile": "free", "user_index": 2, "tier": "free", "models": ["gemini-helium"], "priority": 12 },
    { "id": "free-4",     "profile": "free", "user_index": 3, "tier": "free", "models": ["gemini-helium"], "priority": 13 },
    { "id": "free-5",     "profile": "free", "user_index": 4, "tier": "free", "models": ["gemini-helium"], "priority": 14 }
  ]
}
```

---

## 6. Repository Directory Structure

```text
gemini-web-acp/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── index.ts                  # CLI router: `acp` (default stdio), `mcp`, `stats`, `export`, `doctor`
│   ├── config.ts                 # Loads ~/.config/gemini-web-acp/{config,accounts}.json
│   ├── acp/
│   │   ├── server.ts             # ACP v1 stdio JSON-RPC loop (stdout pure JSON-RPC, stderr logs)
│   │   ├── session.ts            # SessionContext (cwd, mode, pi tools, T3 MCP client, delegationDepth)
│   │   └── types.ts              # ACP v1 request/response/notification types + PromptResponse.usage
│   ├── mcp/
│   │   ├── server.ts             # Streamable HTTP /mcp/:secret server (POST JSON-RPC, GET 405)
│   │   ├── pi-bridge.ts          # Wraps @earendil-works/pi-coding-agent tools + async bash + read_files
│   │   ├── t3-proxy.ts           # Forwards T3_ACP_MCP_ENDPOINT tools with session bearer token
│   │   ├── extensions.ts         # Optional dynamic loader for ~/.pi/agent/extensions/*.ts
│   │   └── guard.ts              # Protected path check, pre-edit snapshots, secret redaction
│   ├── browser/
│   │   ├── ardia-client.ts       # Ardia Unix control socket v4 / CLI + CDP wrapper (1 MiB safe)
│   │   ├── pool.ts               # Multi-account /u/X tab group manager, keepalive, quota failover
│   │   ├── devmode-driver.ts     # Chat/Task toggle, model check, @App mention, streaming DOM observer, Stop
│   │   ├── artifacts.ts          # Captures Canvas & generated media to .gemini-artifacts/
│   │   └── usage-scraper.ts      # Reads Gemini /usage 5h & weekly quota % + reset timestamps
│   └── telemetry/
│       ├── db.ts                 # bun:sqlite schema, WAL init, turn/mcp/quota writers
│       ├── tokenizer.ts          # Offline js-tiktoken o200k_base counter
│       └── cli-report.ts         # `stats` & `export` formatters (table, CSV, JSON)
└── tests/
    ├── acp.test.ts               # Mock ACP handshake, session/new, PromptResponse.usage verification
    ├── pi-bridge.test.ts         # Real pi SDK tool execution + async bash timeout + redaction tests
    └── telemetry.test.ts         # SQLite token accounting & daily aggregation tests
```

---

## 7. Build, Packaging & T3 Code Registration

### 7.1 Bun AOT Compilation

```bash
bun install
bun test
bun build --compile --target=bun-linux-x64 --outfile=dist/gemini-web-acp src/index.ts
install -Dm755 dist/gemini-web-acp ~/.local/bin/gemini-web-acp
```

### 7.2 One-Time Setup Checklist

1. **Ardia Browser:** Install Ardia Linux nightly (`0.2.52+`), enable CLI control in *Settings → Advanced*, sign into your 3× AI Pro accounts in Profile `pro` (`/u/0` Jio AI Pro, `/u/1`, `/u/2`) and 5× Free accounts in Profile `free` (`/u/0`..`/u/4`). Ensure each account has **English (US)** UI and **Gemini Apps Activity** enabled.
2. **HTTPS Tunnel:** Start `cloudflared tunnel --url http://127.0.0.1:18421` (or a named Cloudflare Tunnel / Tailscale Funnel) and set `public_url` in `config.json`.
3. **Register Custom MCP App (once per account):** Open `https://gemini.google.com/u/X/devmode?pageId=none`, click **+ Create new**, paste `https://<your-tunnel>/mcp/<secret>`, select **Streamable HTTP**, name it `GeminiACP`, and verify `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `delegate_task`, etc. appear in **Tool Schemas**.
4. **Register in T3 Code:** Open T3 Code → **Settings → Providers → Add an agent → Show more → Local ACP command**:
   - **Display Name:** `Gemini Web (Neon / Argon)`
   - **Command:** `/home/<user>/.local/bin/gemini-web-acp`
   - **Arguments:** `acp`

---

## 8. Phased Implementation Plan (For the Executing Coding Agent)

Execute and verify each milestone in order before advancing:

- **Milestone 1 (Telemetry + `pi` SDK MCP Bridge):** Implement `src/telemetry/` (`bun:sqlite` with `interaction_mode` + `o200k_base`), `src/mcp/pi-bridge.ts` (`createCodingTools(cwd)` + `createReadOnlyTools(cwd)` + async `bash` + `read_files`), `src/mcp/guard.ts`, and `src/mcp/server.ts`. Verify with `bun test` and `curl -X POST http://127.0.0.1:18421/mcp/<secret>` (`initialize`, `tools/list`, `tools/call`).
- **Milestone 2 (ACP v1 Stdio Server + T3 Orchestration Proxy):** Implement `src/acp/server.ts`, `src/acp/session.ts`, and `src/mcp/t3-proxy.ts`. Verify `initialize` (`mcpCapabilities: { http: true, acp: false }` + `gemini-neon-pool`, `gemini-neon-jio`, `gemini-argon-task-pool`, `gemini-helium-pool`), `session/new`, `PromptResponse.usage`, and `T3_ACP_MCP_ENDPOINT` forwarding with unit tests and a mock ACP client.
- **Milestone 3 (Ardia Control Socket + Chat/Task DevMode Driver):** Implement `src/browser/ardia-client.ts`, `src/browser/pool.ts`, and `src/browser/devmode-driver.ts`. Verify opening/reusing `/u/0/devmode?pageId=none` in Ardia's `Neon Pro Pool` Tab Group, toggling **Chat (`Neon`)** vs. **Task (`Argon`)**, injecting the Task mode split-brain filesystem guardrail, sending `@GeminiACP` prompts, streaming responses, and enforcing the ≤ 5 active tabs + keepalive rules.
- **Milestone 4 (Quota Failover, `/usage` Scraper, Task Error Detection & Artifact Capture):** Implement `src/browser/usage-scraper.ts`, `src/browser/artifacts.ts`, Task mode sandbox-full / MCP transport error detection, and automatic Pro pool rotation + `jio-ai-pro` pinned benchmarking mode.
- **Milestone 5 (Bun AOT Build & Live T3 Code Verification):** Compile with `bun build --compile`, register in T3 Code as a Local ACP command, verify bidirectional delegation (`Neon` → `pi-bolt` and `pi-bolt` → `Neon`), test a `gemini-argon-task-pool` live-browser-to-local-edit run, and run `gemini-web-acp stats --account jio-ai-pro --daily`.
