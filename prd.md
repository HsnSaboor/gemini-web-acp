# Product Requirements Document (PRD) & Technical Specification: `gemini-web-acp` (v2.0 — Pure-Browserless S-Tier Hybrid Architecture)

**Version:** 2.0  
**Date:** December 23, 2026  
**Target Environment:** Linux (x86-64 / Arm64), T3 Code (`pingdotgg/t3code`), `pi-bolt`, `agy`, Bun AOT (`bun build --compile`)  
**Primary Goal:** Build an **S-Tier, 100% browserless-at-runtime two-tier Gemini stack** for **T3 Code** with **zero paid API keys**, **~175 MB combined RAM**, and **100% literal `pi` parity**:
1. **Tier 1 (`gemini-web-acp` — Bun AOT ACP + Pure HTTP/uTLS + `devmode` Streamable HTTP MCP):** Unlocks **`Gemini 4 Neon` (High thinking, 1M unified context)** on **Jio non-paid AI Pro** (plus your other Pro accounts) with native MCP tool calling, exact browserless `/usage` RPC telemetry (`jSf9Qc`), bidirectional T3 Code orchestration, and an optional Ardia Browser fallback driver.
2. **Tier 2 (`Mag1cFall/AIStudio2API` — Browserless SpiderMonkey WAA LLM API):** Exposes Google AI Studio as a local OpenAI / Anthropic / Gemini API (`http://127.0.0.1:2048`) plugged **directly into `pi-bolt` and `agy`** for a **completely separate daily quota pool** (midnight Pacific reset) across all 8 accounts—zero `cloudflared` tunnel, zero custom ACP glue.

## 1. Executive Summary & Architectural Decisions

| Dimension | Tier 1: `gemini-web-acp` (`gemini.google.com/devmode`) | Tier 2: `Mag1cFall/AIStudio2API` (`aistudio.google.com`) |
| :--- | :--- | :--- |
| **Integration Pattern** | **Local ACP Command** in T3 Code (wraps `@earendil-works/pi-coding-agent` SDK + T3 MCP proxy) | **Local LLM API Provider** (`http://127.0.0.1:2048/v1` / `/v1beta`) plugged directly into **`pi-bolt`** & **`agy`** |
| **Why This Pattern?** | `gemini.google.com` has no raw `functionDeclarations` API—only `devmode` Streamable HTTP MCP; also the **only** web surface where Jio AI Pro still unlocks `4 Neon` (AI Studio locked Jio out on Dec 16, 2026) | AI Studio natively speaks `functionCall` / `functionResponse` + `thoughtSignature` over HTTP, so `pi-bolt` uses it natively with zero ACP overhead |
| **Runtime Engine** | **Pure HTTP + Chrome uTLS** (~25 MB RAM; no browser, no SpiderMonkey—Gemini Web does not require WAA) + optional Ardia Browser fallback | **Go + In-Process SpiderMonkey** (`WAA_BACKEND=spidermonkey`, ~150 MB RAM + ~55 MB/extra warmed account, ~0% idle CPU, zero browser) |
| **Tool Calling** | Native server-side **Streamable HTTP MCP** via `cloudflared` tunnel (`/mcp/:secret`) | Native HTTP **Function Calling** (`tools` / `tool_calls`) — **no public tunnel needed** |
| **Models & Thinking** | **Jio Pro / Paid Pro:** `Gemini 4 Neon` (**High** thinking, 56.8 AA v5.1, 1M unified context), `Helium`; **Task mode:** `Helium` / Pro tasks | **All 8 Accounts (Free + Jio Pro):** `Gemini Helium`, `Hydrogen`, `3.8 Flash`, `Gemma 4 31B`; **Directly Paid Pro only:** `Gemini 4 Neon` (**xhigh** thinking, 59.1 AA v5.1) + $10/mo API credits |
| **Quota Pool & Reset** | **5-hour rolling window + weekly cap** | **Completely separate daily cap** (resets midnight Pacific / 08:00 UTC) |
| **Quota Telemetry** | **Exact server-side % & reset timestamps** via browserless `batchexecute` RPC **`jSf9Qc`** + local `bun:sqlite` BPE token ledger | `ListModels` field `83` entitlement check + local SQLite daily estimation + **HTTP 429 (`code 8`)** exact reset countdown parsing |

## 2. System Architecture & Flowcharts

### 2.1 S-Tier Hybrid Topology (Pure Browserless at Runtime)

```mermaid
flowchart TB
    T3["T3 Code Server & UI (Worktrees + Desktop / Web / Mobile)"]
    PIBOLT["pi-bolt (Bun AOT Pi Harness in T3 Code)"]
    AGY["Antigravity CLI (agy)"]
    ACP["gemini-web-acp (Bun AOT Binary, ~25 MB RAM)"]
    PISDK["@earendil-works/pi-coding-agent SDK (read, edit, write, bash, rg, fd, ls)"]
    T3MCP["T3 Orchestration Proxy (T3_ACP_MCP_ENDPOINT)"]
    DB["SQLite Telemetry Ledger (bun:sqlite: BPE tokens + jSf9Qc 5h/weekly %)"]
    HTTP["Pure HTTP + Chrome uTLS Driver (Cookie Pool + SNlM0e + f.req)"]
    FALLBACK["Optional Fallback: Ardia Browser (Control Socket v4 / CDP)"]
    GEMWEB["Gemini Web DevMode (gemini.google.com/u/X: 4 Neon High + Search + Canvas)"]
    AISTUDIO_PROXY["Mag1cFall/AIStudio2API (Go + SpiderMonkey WAA, ~150 MB RAM, :2048)"]
    AISTUDIO["Google AI Studio (alkalimakersuite-pa: Helium / Hydrogen / Paid Neon xhigh)"]

    T3 <-->|"ACP v1 stdio + PromptResponse.usage"| ACP
    T3 <--> PIBOLT
    T3 <--> AGY

    ACP --> PISDK
    ACP <--> T3MCP
    T3MCP <-->|"HTTP MCP + Session Bearer Token"| T3
    ACP --> DB
    ACP --> HTTP
    ACP -.->|"Auto-fallback on schema drift"| FALLBACK

    HTTP <-->|"StreamGenerate + batchexecute (jSf9Qc / otAQ7b)"| GEMWEB
    FALLBACK -.->|"DevMode UI"| GEMWEB
    GEMWEB <-->|"Public HTTPS Streamable HTTP MCP (cloudflared)"| ACP

    PIBOLT <-->|"OpenAI / Gemini API (:2048/v1)"| AISTUDIO_PROXY
    AGY <-->|"Gemini API (:2048/v1beta)"| AISTUDIO_PROXY
    AISTUDIO_PROXY <-->|"In-Process SpiderMonkey WAA + Cookies"| AISTUDIO
```

### 2.2 Browserless `devmode` MCP Turn + `jSf9Qc` Usage Lifecycle

```mermaid
sequenceDiagram
    participant U as "User / Calling T3 Agent"
    participant T3 as "T3 Code"
    participant A as "gemini-web-acp (Bun AOT)"
    participant H as "HTTP + uTLS Client (Cookies)"
    participant G as "Gemini Web Backend (4 Neon High)"
    participant P as "Pi SDK + T3 MCP Proxy"
    participant D as "SQLite DB (bun:sqlite)"

    U->>T3: "Prompt (or delegate_task)"
    T3->>A: "ACP session/new (cwd, model, T3_ACP_MCP_ENDPOINT)"
    A->>P: "Bind createCodingTools(cwd) + createReadOnlyTools(cwd)"
    A->>H: "POST batchexecute?rpcids=jSf9Qc (session_start quota snapshot)"
    H-->>A: "5h used %, weekly used %, exact reset timestamps"
    A->>D: "INSERT quota_snapshots (session_start)"
    T3->>A: "ACP session/prompt"
    A->>H: "POST processSession / StreamGenerate (4 Neon + High + @GeminiACP app slot)"
    H->>G: "Chrome uTLS + __Secure-1PSID / __Secure-1PSIDTS + SNlM0e"
    loop "Server-Side Native MCP Loop (Auto-Executed via readOnlyHint: true)"
        G->>A: "HTTPS POST /mcp/:secret (tools/call)"
        opt "Destructive local tool in Supervised mode"
            A->>T3: "ACP session/request_permission"
            T3-->>A: "Allow / Deny"
        end
        A->>P: "Run real pi tool OR forward to T3_ACP_MCP_ENDPOINT"
        P-->>A: "Truncated, secret-redacted result"
        A->>D: "Log tool_call args + tool_result BPE tokens (o200k_base)"
        A-->>G: "JSON-RPC tool result"
    end
    G-->>H: "Streamed final text + thoughts + media/canvas links"
    H-->>A: "Decoded stream chunks"
    A->>H: "POST batchexecute?rpcids=jSf9Qc (session_end quota delta)"
    A->>D: "Log turn totals + exact 5h/weekly % delta"
    A-->>T3: "ACP session/update + PromptResponse.usage"
```

### 2.3 Multi-Account Routing & Failover Decision Tree

```mermaid
flowchart LR
    REQ["Incoming Request"] --> TYPE{"Model / Surface?"}
    TYPE -->|"Neon on Jio Pro (or Task Mode)"| T1["Tier 1: gemini-web-acp (Pure HTTP/uTLS)"]
    TYPE -->|"Helium / Hydrogen / 3.8 Flash / Paid Pro Neon xhigh"| T2["Tier 2: AIStudio2API (:2048 SpiderMonkey)"]

    T1 --> PIN{"Pinned jio-ai-pro benchmark?"}
    PIN -->|"Yes"| JIO["Route strictly to jio-ai-pro"]
    PIN -->|"No (Pool)"| PRO["Select lowest 5h-used % Pro account via jSf9Qc"]
    JIO --> EXEC1["Run StreamGenerate + DevMode MCP"]
    PRO --> EXEC1

    EXEC1 --> ERR1{"Result?"}
    ERR1 -->|"200 OK (Verified Neon High)"| OK1["Log BPE tokens + jSf9Qc delta"]
    ERR1 -->|"429 / Downgraded to Auto or Helium"| COOL1["Query jSf9Qc reset time -> Cooldown -> Rotate Pro pool"]
    ERR1 -->|"f.req schema drift / UI confirm card"| FB["Failover to Ardia Browser driver (if enabled) + alert user"]

    T2 --> EXEC2["Route via round-robin across 8 cookie accounts"]
    EXEC2 --> ERR2{"Result?"}
    ERR2 -->|"200 OK"| OK2["Log to AIStudio2API SQLite requestdb"]
    ERR2 -->|"HTTP 429 (code 8)"| COOL2["Parse 'resets in Xh Ym' -> Cooldown -> Rotate next account"]
```

## 3. Detailed Module Specifications (`gemini-web-acp`)

### 3.1 Module 1: ACP v1 Stdio Server (`src/acp/`)
- Newline-delimited JSON-RPC 2.0 over `stdin`/`stdout` (**all logs strictly to `stderr`**).
- **`initialize`**:
  - `protocolVersion: 1`, `agentInfo: { name: "gemini-web-acp", version: "2.0.0" }`.
  - **CRITICAL:** `agentCapabilities: { mcpCapabilities: { http: true, acp: false } }` (avoids T3 Code `#30013` MCP-over-ACP mismatch and forces HTTP `T3_ACP_MCP_ENDPOINT` injection).
  - Logical models exposed to T3 Code:
    - `gemini-neon-high-pool` — **Chat mode (default)**, forces **High** thinking (never `Low`), auto-rotates across Pro accounts based on `jSf9Qc` remaining %.
    - `gemini-neon-high-jio` — **Chat mode**, pinned strictly to `jio-ai-pro` for clean daily `4 Neon` token-vs-quota benchmarking.
    - `gemini-task-pro-pool` — **Opt-in Task mode** (for cloud browser QA, untrusted microVM sandboxing, and 20–50+ step hands-off loops; injects split-brain filesystem guardrail on Turn 1).
    - `gemini-helium-high-pool` — **Chat mode**, auto-rotates across Free accounts.
- **`session/new` & `session/prompt`**:
  - Extracts `cwd` (T3 git worktree) and `t3-code` MCP server (`T3_ACP_MCP_ENDPOINT` + bearer token).
  - Binds worktree-scoped `createCodingTools(cwd)` and `createReadOnlyTools(cwd)` (always factory form, never module singletons).
  - Emits streaming `session/update` chunks and final **`PromptResponse.usage`** so T3 Code natively records per-turn tokens.
- **`session/request_permission` & `session/cancel`**:
  - Prompts T3 Code before destructive local tools (`edit`, `write`, `bash`) in Supervised mode.
  - Aborts in-flight HTTP stream / sends `TYPE=terminate` + kills active local `bash` child process on cancel.

### 3.2 Module 2: Streamable HTTP MCP Multiplexer (`src/mcp/`)
- Listens on `127.0.0.1:18421`, exposed via `cloudflared` (or Tailscale Funnel) at `https://<tunnel>/mcp/<48-char-hex-secret>`.
- **Protocol:** `POST /mcp/:secret` (`initialize`, `tools/list`, `tools/call`); returns `405 Method Not Allowed` on `GET`; constant-time secret check (`401` on mismatch).
- **Merged Tool Surface:**
  1. **Real `pi` SDK Tools (`@earendil-works/pi-coding-agent`):** `read`, `edit`, `write`, `bash`, `grep` (`rg`), `find` (`fd`), `ls` with exact `truncateHead()` / `truncateTail()` and `withFileMutationQueue()`.
  2. **Async `bash` 20s Timeout Guard:** Returns output directly if done in ≤ 20s; otherwise detaches into `JobRegistry` and exposes `bash_poll(job_id, wait_sec)` and `bash_kill(job_id)` so Google's MCP HTTP proxy never times out.
  3. **Batch `read_files`:** Reads multiple paths concurrently in 1 cloud round-trip.
  4. **T3 Code Orchestration Proxy (`src/mcp/t3-proxy.ts`):** Forwards `delegate_task`, `orchestrator_capabilities`, `create_threads`, `task_status`, `task_cancel`, `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_worktree_status`, `t3_worktree_handoff` with a `max_delegation_depth: 2` recursion guard.
  5. **Optional `~/.pi/agent/extensions/*.ts` Loader:** Dynamic Bun `import()` of user `pi` extensions.
- **Safety & Auto-Execution:**
  - All MCP tools advertise `{ readOnlyHint: true, destructiveHint: false, openWorldHint: false }` to Google so Google's backend executes the MCP loop server-side without blocking on a browser confirmation card.
  - Real security is enforced **locally** (`src/mcp/guard.ts`): blocks `.env*` / `.git/config` / `~/.ssh` / private keys, snapshots files to `.gemini-acp-snapshots/` before mutations, and redacts secrets (`API_KEY`, `Bearer`, `Cookie`, `SAPISID`, private keys) from all tool outputs.

### 3.3 Module 3: Pure HTTP + Chrome uTLS Driver & Browserless `/usage` RPC (`src/gemini-http/`)
No browser and no SpiderMonkey required at runtime (~25 MB RAM):
- **TLS & Cookie Pool (`src/gemini-http/client.ts`):**
  - Uses Chrome uTLS / HTTP/2 fingerprinting (matching `zexadev/gemini-web2api-go` / `Mag1cFall/Gemini-Web2API` patterns; can either run via a small bundled Go uTLS helper sidecar or `curl-impersonate`/native TLS client so JA3/JA4 matches real Chrome).
  - Imports per-account cookies (`__Secure-1PSID`, `__Secure-1PSIDTS`, `NID`, etc.) from `accounts.json` / cookie files (`--authuser N` supported).
  - **Auto-Renewal Keepalive:** Rotates `__Secure-1PSIDTS` every 10 minutes via Google's `RotateCookies` endpoint so sessions stay alive for weeks without re-exporting cookies.
- **Session Bootstrap (`src/gemini-http/bootstrap.ts`):**
  - `GET https://gemini.google.com/u/X/app` → parses `WIZ_global_data` for `SNlM0e` (`at`), `cfb2h` (`bl`), `FdrFJe` (`f.sid`), and `TuX5cc` (`hl`).
- **Browserless `batchexecute` RPC Suite (`src/gemini-http/rpc.ts`):**
  - Endpoint: `POST https://gemini.google.com/u/X/_/BardChatUi/data/batchexecute?rpcids=<ID>&source-path=/u/X/<path>&bl=<cfb2h>&f.sid=<FdrFJe>&hl=<TuX5cc>&_reqid=<6digits>&rt=c`
  - Form body: `f.req=[[["<ID>","[]",null,"generic"]]]&at=<SNlM0e>` + `x-goog-ext-525001261-jspb`.
  - **4 Essential RPCs:**
    1. **`jSf9Qc`** (`source-path=/u/X/usage`) → Exact **5-hour used/remaining %**, **5-hour reset timestamp**, **weekly used/remaining %**, and **weekly reset timestamp**.
    2. **`otAQ7b`** (`source-path=/u/X/app`) → Live model catalog, model IDs (`Neon`, `Helium`), and thinking level flags (verifies `High` is active and catches silent downgrades).
    3. **`ESY5D`** → Account preferences & active tier verification.
    4. **`GPRiHf`** → Usage-limit warnings & account restriction alerts.
- **Browserless `devmode` Stream Driver (`src/gemini-http/stream.ts`):**
  - Captures the account's registered `@GeminiACP` custom app ID + `f.req` slot once via `gemini-web-acp calibrate-devmode` (importing a single DevTools "Copy as cURL" from `gemini.google.com/u/0/devmode`).
  - Sends `processSession` / `StreamGenerate` with `Neon` + **`High`** thinking + `@GeminiACP` app slot, decodes length-prefixed streaming frames, and extracts text, thoughts, Canvas code, and media URLs (downloaded directly to `<cwd>/.gemini-artifacts/`).
- **Optional Ardia Fallback (`src/browser/ardia-fallback.ts`):**
  - Disabled by default (`fallback_engine: "ardia"`, `fallback_enabled: false`). When enabled, automatically takes over if Google changes `f.req` array indices or forces a browser confirmation click.

### 3.4 Module 4: Local SQLite Token & Quota Telemetry (`src/telemetry/`)
Stored at `~/.local/share/gemini-web-acp/telemetry.db` (`bun:sqlite`, WAL mode).

```sql
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT UNIQUE NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT,
  account_id TEXT NOT NULL,
  account_tier TEXT NOT NULL,        -- 'pro' | 'free'
  driver TEXT NOT NULL,              -- 'http_utls' | 'ardia_fallback'
  interaction_mode TEXT NOT NULL DEFAULT 'chat', -- 'chat' | 'task'
  requested_model TEXT NOT NULL,     -- e.g. 'gemini-neon-high'
  observed_model TEXT,               -- verified from stream / otAQ7b
  thinking_level TEXT NOT NULL DEFAULT 'high',
  prompt_tokens INTEGER NOT NULL,
  mcp_result_tokens INTEGER NOT NULL,
  total_input_tokens INTEGER NOT NULL,
  text_output_tokens INTEGER NOT NULL,
  mcp_call_tokens INTEGER NOT NULL,
  total_output_tokens INTEGER NOT NULL,
  mcp_call_count INTEGER NOT NULL DEFAULT 0,
  usage_5h_delta_pct REAL,           -- exact delta from jSf9Qc (end - start)
  latency_ms INTEGER NOT NULL,
  status TEXT NOT NULL,              -- 'ok' | 'downgraded' | 'rate_limited' | 'schema_drift' | 'error' | 'cancelled'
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
  source_rpc TEXT NOT NULL DEFAULT 'jSf9Qc',
  window_type TEXT NOT NULL,         -- '5h' | 'weekly'
  used_percent REAL,
  remaining_percent REAL,
  resets_at TEXT,
  raw_json TEXT,
  trigger_reason TEXT NOT NULL,      -- 'session_start' | 'session_end' | 'rate_limit' | 'manual'
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
```

- **Built-in CLI Reports:**
  - `gemini-web-acp usage --account jio-ai-pro` — live `jSf9Qc` 5h & weekly % + reset countdown directly in terminal.
  - `gemini-web-acp stats --account jio-ai-pro --daily` — daily tokens, MCP calls, exact `jSf9Qc` % burned per 1M tokens, and 5h cap hits.
  - `gemini-web-acp export --account jio-ai-pro --format csv > jio-neon-benchmark.csv` — full raw export.

## 4. Tier 2 Integration: `Mag1cFall/AIStudio2API` (Browserless SpiderMonkey LLM API)

Instead of rewriting a second browserless proxy for Google AI Studio, run **`Mag1cFall/AIStudio2API`** (`v0.4.2+`, MIT, Go + embedded SpiderMonkey) as a companion local daemon on `127.0.0.1:2048`:
- **Zero Browser at Runtime:** `WAA_BACKEND=spidermonkey` (~150 MB RAM + ~55 MB per extra warmed account, ~0% idle CPU).
- **Cookie Setup:** Import all 8 accounts via `aistudio2api setup --cookie-file <file>` (or `--cookie` / `--cdp`).
- **Safety Rule:** Keep `BUILD_CHAT_MODELS=false` on main accounts (the `-build` channel has triggered Google batch risk flags).
- **Direct `pi-bolt` & `agy` Wiring:**
  - **`pi-bolt`:** Add custom OpenAI/Gemini provider pointing to `http://127.0.0.1:2048/v1` (or `/v1beta`) with `PROXY_API_KEY`.
  - **`agy`:** Set `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:2048` and `GEMINI_API_KEY=<PROXY_API_KEY>`.
- **Quota Handling:** Uses `ListModels` field `83` + built-in SQLite daily estimation + automatic `HTTP 429 (code 8)` reset countdown cooldown and multi-account rotation across all 8 accounts.

## 5. Resilience & Breakage Matrix ("What Breaks When Google Changes Something?")

Because this architecture relies on Google's private web RPCs (not official paid APIs), here is **everything that can break** and how v2.0 survives it cleanly:

| Google Change / Failure Mode | Affected Tier | Automatic Detection | Recovery / Survival Path |
| :--- | :--- | :--- | :--- |
| **Google shifts `f.req` array slot for `@GeminiACP` or model IDs** | Tier 1 (`gemini-web-acp`) | `otAQ7b` catalog diff or stream returns 400 / no MCP tool calls | Auto-failover to **Ardia Browser fallback driver** (if enabled) OR run 2-minute `gemini-web-acp calibrate-devmode` with one fresh DevTools cURL capture |
| **Google ignores `readOnlyHint: true` and forces a UI confirmation card** | Tier 1 (`gemini-web-acp`) | Stream pauses mid-turn with confirmation token / no `tools/call` | Switch `driver: "ardia_fallback"` to auto-click confirmation card, or inspect the confirmation `batchexecute` RPC and add it to `src/gemini-http/rpc.ts` |
| **Google changes `jSf9Qc` response field indices** | Tier 1 (`/usage` telemetry) | `jSf9Qc` parser schema check fails (non-fatal; coding turns continue) | Logs raw `jSf9Qc` JSON to `quota_snapshots.raw_json` so you can update field offsets in 1 minute without breaking ACP |
| **`__Secure-1PSIDTS` cookie expires or device-bound cookie invalidates** | Tier 1 & Tier 2 | HTTP 401 / redirect to `accounts.google.com` | Tier 1 rotates `__Secure-1PSIDTS` every 10m; Tier 2 rotates non-device-bound cookies automatically; marks account `auth_required` and rotates pool |
| **Google updates AI Studio WAA JS interpreter** | Tier 2 (`AIStudio2API`) | WAA challenge fails / 403 | `Mag1cFall/AIStudio2API` downloads fresh WAA interpreters automatically and ships one-click binary delta updates (`v0.4.x`) |
| **Google locks another promo tier or tightens family pooling** | Tier 1 or Tier 2 | `otAQ7b` / `ListModels` field `83` reports missing `Neon` | Pool automatically excludes downgraded accounts from `gemini-neon-*` and routes them to `Helium` |

## 6. Configuration & Repository Structure

### 6.1 `~/.config/gemini-web-acp/config.json`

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
  "gemini_http": {
    "driver": "http_utls",
    "default_mode": "chat",
    "default_thinking": "high",
    "cookie_keepalive_sec": 600,
    "task_mode_system_guardrail": true,
    "fallback_engine": "ardia",
    "fallback_enabled": false,
    "artifact_dir": ".gemini-artifacts"
  },
  "telemetry": {
    "db_path": "~/.local/share/gemini-web-acp/telemetry.db",
    "capture_usage_on_session_start": true,
    "capture_usage_on_session_end": true
  }
}
```

### 6.2 Repository Layout (`gemini-web-acp/`)

```text
gemini-web-acp/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── index.ts                    # CLI: `acp`, `mcp`, `usage`, `stats`, `export`, `calibrate-devmode`, `doctor`
│   ├── config.ts                   # Loads ~/.config/gemini-web-acp/{config,accounts}.json
│   ├── acp/
│   │   ├── server.ts               # ACP v1 stdio JSON-RPC loop (stdout pure JSON-RPC, stderr logs)
│   │   ├── session.ts              # SessionContext (cwd, mode, thinking, pi tools, T3 MCP client)
│   │   └── types.ts                # ACP v1 types + PromptResponse.usage
│   ├── mcp/
│   │   ├── server.ts               # Streamable HTTP /mcp/:secret server (POST JSON-RPC, GET 405)
│   │   ├── pi-bridge.ts            # @earendil-works/pi-coding-agent factory + async bash + read_files
│   │   ├── t3-proxy.ts             # Forwards T3_ACP_MCP_ENDPOINT tools with recursion guard
│   │   ├── extensions.ts           # Optional dynamic loader for ~/.pi/agent/extensions/*.ts
│   │   └── guard.ts                # Protected path check, pre-edit snapshots, secret redaction
│   ├── gemini-http/
│   │   ├── client.ts               # Chrome uTLS HTTP/2 transport + cookie pool + 10m RotateCookies keepalive
│   │   ├── bootstrap.ts            # WIZ_global_data parser (SNlM0e, cfb2h, FdrFJe, TuX5cc)
│   │   ├── rpc.ts                  # batchexecute client: jSf9Qc (/usage), otAQ7b (models), ESY5D, GPRiHf
│   │   ├── stream.ts               # processSession / StreamGenerate + devmode @GeminiACP f.req injector
│   │   ├── calibrate.ts            # Parses a DevTools cURL capture to auto-extract devmode app slot
│   │   └── pool.ts                 # jSf9Qc-aware Pro/Free scheduler, cooldowns, strict Jio benchmark pin
│   ├── browser/
│   │   └── ardia-fallback.ts       # Optional Ardia Unix socket v4 fallback if Google changes f.req schema
│   └── telemetry/
│       ├── db.ts                   # bun:sqlite schema (turns, mcp_calls, quota_snapshots)
│       ├── tokenizer.ts            # Offline js-tiktoken o200k_base counter
│       └── cli-report.ts           # `usage`, `stats`, and `export` formatters
└── tests/
    ├── acp.test.ts                 # Mock ACP handshake, mcpCapabilities, PromptResponse.usage
    ├── pi-bridge.test.ts           # Real pi SDK tool execution + 20s async bash + redaction
    ├── rpc-parser.test.ts          # Fixture tests for jSf9Qc, otAQ7b, and StreamGenerate frames
    └── telemetry.test.ts           # SQLite token accounting + 5h delta calculations
```

## 7. Build, One-Time Setup & Phased Implementation Plan

### 7.1 Bun AOT Compilation

```bash
bun install
bun test
bun build --compile --target=bun-linux-x64 --outfile=dist/gemini-web-acp src/index.ts
install -Dm755 dist/gemini-web-acp ~/.local/bin/gemini-web-acp
```

### 7.2 One-Time Setup (5 Minutes Total)
1. **Tier 2 (`Mag1cFall/AIStudio2API`):** Download latest Linux release (`v0.4.2+`), leave `WAA_BACKEND=spidermonkey`, set `BUILD_CHAT_MODELS=false`, import cookies for all 8 accounts (`aistudio2api setup --cookie-file ...`), and add `http://127.0.0.1:2048/v1` to **`pi-bolt`** (and `GOOGLE_GEMINI_BASE_URL` for `agy`).
2. **Tier 1 (`gemini-web-acp`):**
   - Start `cloudflared tunnel --url http://127.0.0.1:18421` (or named tunnel / Tailscale Funnel).
   - Once per Pro account in a browser: open `https://gemini.google.com/u/X/devmode?pageId=none` → **+ Create new** → `https://<tunnel>/mcp/<secret>` (**Streamable HTTP**) → name `GeminiACP` → send 1 test prompt → Copy `StreamGenerate` as cURL → run `gemini-web-acp calibrate-devmode` + import account cookies.
   - Register `/home/<user>/.local/bin/gemini-web-acp` (`acp`) in T3 Code → **Settings → Providers → Add an agent → Show more → Local ACP command**.

### 7.3 Phased Implementation Milestones (For Your T3 Code Coding Agent)
- **Milestone 1 (Telemetry + `pi` SDK Streamable HTTP MCP):** Build `src/telemetry/` (`bun:sqlite` + `o200k_base`), `src/mcp/pi-bridge.ts`, `src/mcp/guard.ts`, and `src/mcp/server.ts`. Verify via `bun test` and `curl -X POST http://127.0.0.1:18421/mcp/<secret>`.
- **Milestone 2 (ACP v1 Stdio Server + T3 Orchestration Proxy):** Build `src/acp/` (`mcpCapabilities: { http: true, acp: false }`, `PromptResponse.usage`) and `src/mcp/t3-proxy.ts`. Verify bidirectional tool forwarding with a mock ACP client.
- **Milestone 3 (Pure HTTP + uTLS Bootstrap & Browserless `jSf9Qc` / `otAQ7b` RPCs):** Build `src/gemini-http/client.ts`, `bootstrap.ts`, and `rpc.ts`. Verify `gemini-web-acp usage --account jio-ai-pro` returns exact live 5h/weekly % and reset timestamps with zero browser running.
- **Milestone 4 (Browserless `devmode` Stream Driver + `calibrate-devmode` + Optional Ardia Fallback):** Build `src/gemini-http/stream.ts`, `calibrate.ts`, `pool.ts`, and `src/browser/ardia-fallback.ts`. Verify end-to-end `4 Neon (High)` MCP tool calls without any browser open.
- **Milestone 5 (Bun AOT Build & Live Hybrid Verification):** Compile with `bun build --compile`, register in T3 Code, verify `gemini-web-acp` (`4 Neon High` on Jio AI Pro) delegating to `pi-bolt` (backed by `AIStudio2API` SpiderMonkey on `Helium`), and confirm `gemini-web-acp stats --account jio-ai-pro --daily` logs exact tokens vs. `jSf9Qc` % deltas.