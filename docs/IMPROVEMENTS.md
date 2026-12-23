# Improvement log (study loop)

## Wave 3 — 2026-12-23

### Root cause 1 — false "Task mode sandbox storage full" abort in Chat mode

Three bugs compounded in `src/browser/devmode-driver.ts`:

1. `streamResponse()` ran `classifyDomState(snap.alertText + "\n" + snap.text, ...)`, i.e. it
   matched the Task-storage regex against the assistant's **own Markdown reply**. Any normal
   reply that mentioned the phrase (a summary table, a quote, a user prompt echoed by the
   model) aborted the turn and emitted the warning notice.
2. A **stale previous-turn `<model-response>`** was inspected before the new response mounted
   (`classifyDomState` ran before verifying a fresh node). Resume turns aborted in seconds
   even in Chat mode.
3. Sandbox detection was not gated by `interactionMode`; Chat mode has no Task sandbox at all.

**Fixes**

- Alert detection now reads only trusted error surfaces outside the conversation DOM
  (`[role=alert]`, `.error-banner`, snackbars, etc.). Model Markdown is never inspected for
  sandbox/MCP errors; normal prose, tables, code fences, or multi-paragraph answers are
  ignored. Short plain error replies are still detected in Task mode only.
- `submitPrompt()` waits for conversation hydration to settle and marks every pre-existing
  `<model-response>` with `data-gwa-stale="1"`. `streamResponse()` only reads fresh nodes
  (and requires `freshCount > 0 && count > prevCount`), so stale previous-turn DOM can never
  be streamed or misclassified.
- Sandbox-full detection is disabled entirely in Chat mode; Task-mode notices are throttled
  (once per minute per session) and no longer emit duplicates.
- `DevMode` "Connecting to <app>…" banner is now timed out after 60s as an MCP transport
  error instead of silently closing an empty turn.
- Empty/tool-only turns now finish after a longer quiet window (previously they stalled for
  the full 10-minute deadline).
- `submitPrompt` send-button readiness wait extended from 3s to 5s for large handoff prompts.

### Root cause 2 — duplicate image uploads from the T3 Code composer

T3 Code's ACP adapter sends **both** a text marker
`[Attached image "x.png" is saved at: <path>]` **and** a base64 `image` ContentBlock for the
same attachment. `extractPromptPayload()` deduped only by path, so the same image was
uploaded twice (and re-uploaded on turn retries / rotation / relay rounds).

**Fixes**

- `src/acp/types.ts`: SHA-256 content-hash dedupe across text markers, `resource_link`s,
  base64 image blocks and audio blocks. Identical content materializes/uploads once.
- `src/browser/ardia-client.ts`: `uploadFiles()` hashes and dedupes paths before
  `DOM.setFileInputFiles`, retries finding the correct hidden file input (5x), and never
  falls back to the wrong input when several exist.
- `src/browser/devmode-driver.ts`: per-tab/per-turn upload key set prevents re-uploading the
  same content on retries; composer attachment previews (`.attachment-preview-wrapper`) are
  awaited instead of a fixed sleep; attachments cache is cleared after a successful send.
- Verified live with Ardia on the reported conversation: passing three duplicate paths
  produced exactly **one** composer attachment, and a T3-shaped prompt with duplicate marker
  + base64 block uploaded **1 image** and the model reported `IMAGES: 1`.

### Additional hardening (same wave)

- `src/browser/markdown.ts`: `unwrapGeminiHref()` restores local file links wrapped in Google
  Search/redirect URLs (`file:///abs/path`), GFM task-list checkboxes render as `[x]`/`[ ]`,
  and `stableMarkdownPrefix()` withholds incomplete/ragged GFM tables while streaming.
- `src/browser/ardia-client.ts`: bounded CLI spawn timeouts (20s control / 25s CDP), retries
  on transient socket resets/EPIPE, and `listGroups()` now uses `tabGroups.list` (was reading
  a non-existent `workspace.groups`, causing a fresh tab group on every tab open).
- `src/acp/server.ts`: advertises `sessionCapabilities.fork` and implements `session/fork` on
  a fresh Gemini chat tab; surfaces `result.text` when a turn ends with no streamed chunks;
  mirrors non-info notices as completed work-log `tool_call` rows because T3's current ACP
  adapter ignores `sessionUpdate: "notice"`.
- `src/mcp/pi-bridge.ts`: `read_files` dedupes requested paths before concurrent reads.
- `src/index.ts`: unhandled rejections/exceptions are logged to stderr instead of tearing
  down the MCP tunnel mid-thread.

### Verification

- `bunx tsc --noEmit` — 0 errors
- `bun test` — 27 pass, 0 fail (240 assertions)
- Binary rebuilt and installed at `~/.local/bin/gemini-web-acp`
- Live ACP E2E (pinned `mualim-pro` / `/u/1`, chat mode): prompt containing the exact
  "Task mode sandbox storage full — clear execution data…" sentence + duplicate image
  marker/base64 block completed with `stopReason: end_turn`, 0 notices, `Uploaded 1 image(s)`,
  and model reply `... IMAGES: 1`.
- `session/load` of the reported thread session `sess-55ced32f-0d0` restores
  `mode: chat`, `model: gemini-neon-pool`.

## Wave 4 — continued study loop (2026-12-23)

- **`devmode-driver.ts`**: `syncSchemasIfNeeded()` now runs whenever we freshly attach to a
tab (`!canFastReuse`) as well as on the first turn — previously resumed conversations /
process restarts could keep a stale DevMode tool schema (0/10 tools).
- **`devmode-driver.ts`**: `SANDBOX_STRICT_REPLY_RE` tightened to the exact full known
sentence so a Task-mode reply that quotes the phrase cannot abort a turn.
- **`mcp/server.ts`**: tool routing order fixed — exact local session → exact owning peer →
local fallback for stale/hallucinated `session_id` → any live peer. Fixes both multi-thread
peer routing and stale-ID tool failures (unit tested).
- **Live resume E2E**: `session/load sess-7129cfc4-d1f` reopened its `/devmode/<id>` chat,
clicked `GeminiACP` in the DevMode app picker, detected `Neon`/chat, synced tool schema
(`0 -> 10`), replied `RESUME-OK` in 24s with 0 notices — the exact path used when T3 Code
resumes thread `1ebcd7ac-e427-4763-a2b3-277cf9b085ba`.
- Tests: 28 pass, 0 fail (241 assertions).

## Wave 5 — CDP timeout, hidden tabs & DevMode connect latency (2026-12-23)

- **`Runtime.evaluate timed out after 25s` fixed**: long single-shot in-page wait loops were
  removed. `selectAppIfNeeded`, `ensureModeAndReadBadge`, `syncSchemasIfNeeded`, and
  `submitPrompt` now use short Node-driven polling evals (8-20s max each), and CDP calls have a
  40s default with one timeout retry. A busy/hydrating DevMode tab can no longer trip the 25s cap.
- **Hidden tabs**: `openTabInGroup()` now always creates the tab via `new_tab` with
  `background: true`, moves it into the pool group, and collapses that group (`group.update
  collapsed:true`) — both for new and existing groups. Verified active tab never changes.
- **Faster DevMode connect**: `syncSchemasIfNeeded` polls the tool count from Node (no fixed
  2.5s in-page sleep, exits as soon as `N/N tools` appears), then `waitForDevModeActive` treats a
  synced tool count or `Active` as ready. Live cold-tab E2E dropped from ~45s to ~30s with no
  "Connecting to GeminiACP…" response.
- Tests: 28 pass, 0 fail (241 assertions); live E2E re-verified (1 image upload, no false
  sandbox notice, active tab unchanged, `Neon Pro Pool` collapsed).

## Wave 6 — fork MCP parity, single-emit errors, wall-clock DOM waits & DRY hashing (2026-12-23)

- **`acp/server.ts` (`session/fork`)**: passed `mcpServers: p.mcpServers` into
  `SessionContext.create(...)` so forked T3 Code threads keep all T3 MCP tools (`html_render`,
  `html_preview`, `preview_*`, `device_*`, `t3_thread_*`) instead of initializing with `t3Proxy = null`.
- **`acp/server.ts` (duplicate error bug)**: fixed `session/prompt` `catch` emitting `result.text`
  once before `finally` and a second time in the post-`finally` fallback (which produced
  `Error: Error: ...Error: Error: ...` on Run 7), and stripped redundant `Error:` prefix.
- **`browser/markdown.ts` (`unwrapGeminiHref`)**: fixed `~/` paths being turned into
  `file:///foo/bar.ts` (missing `$HOME`) by expanding `~/` against `homedir()` both in Node and
  inside `HTML_TO_MARKDOWN_JS`.
- **`config.ts` / `acp/types.ts` / `browser/ardia-client.ts` / `browser/devmode-driver.ts`**:
  consolidated three duplicate `readFileSync` + SHA-256 helpers into one DRY `hashFileContent()`
  with a 16 MiB cap (`meta:<size>:<mtime>` fallback for huge videos so RAM never spikes).
- **`browser/devmode-driver.ts` & `browser/ardia-client.ts`**: replaced remaining iteration-based
  in-page sleeps (`sendExpr` 50×100ms, `modelItem`, `captureConversationUrl`) with wall-clock
  `Date.now() < deadline` loops so Chromium background 1000ms timer clamping can never blow past
  CDP timeouts; added tail-recovery in `streamResponse()` if Angular reformats an earlier block
  mid-stream; added 1× timeout retry on idempotent `ardia call` read methods (`status`, `tabs.list`,
  `tabGroups.list`).

## Wave 7 — exact reset-time cooldowns, cached DOM->MD streaming, T3 MCP session recovery & bounded snapshots (2026-12-23)

- **`browser/usage-scraper.ts`, `browser/pool.ts`, `telemetry/db.ts`**: added `parseResetTimestampMs()`
  parsing Gemini Web's human-readable reset strings (`6:54 PM`, `19:16`, `Dec 25 at 9:54 AM`, `2h 15m`,
  ISO) so `AccountPool.markCooldown()`, `hydrateCooldowns()`, and `getRecentExhaustedAccounts()` use
  the real reset deadline instead of falling back to 5h/30m; added `pool.clearCooldown()` triggered by
  `/usage live` when 5h remaining recovers (`> 5%`).
- **`browser/devmode-driver.ts`**: cached `HTML_TO_MARKDOWN_JS` on `window.__gwaToMd` once per tab
  (auto-reinjecting on page reload), cutting streaming CDP eval payload by ~85% on polls 2..N; gated
  `downgraded` detection by `interactionMode !== "task"` so `/mode task` never triggers a false Neon
  downgrade rotation.
- **`mcp/t3-proxy.ts`**: automatic single-retry re-initialization when the T3 Code MCP server invalidates
  `mcp-session-id` (HTTP 404 / session-not-found).
- **`mcp/guard.ts`**: bounded `.gemini-acp-snapshots/` retention (`MAX_SNAPSHOTS = 50`, lazily pruning
  oldest files on mutation) to prevent unbounded workspace disk growth.
- **`acp/server.ts` & `acp/skills.ts`**: handled `configId === "mode"` in `session/set_config_option`,
  added multi-arg local slash parsing (e.g. `/usage live mualim-pro` with 0 quota burn), and added
  `/sessions` command.

## Wave 8 — tool-wait polling throttle, capability token pruning, dead-peer sweep & `_t3/session-mode` (2026-12-23)

- **`browser/devmode-driver.ts`**: throttled `streamResponse()` polling to `1000ms` while local MCP
  tools or subagent waits are executing (`hasInFlightTools()`), cutting Ardia CLI spawns by ~70%
  and eliminating socket contention during concurrent threads / subagent delegation.
- **`mcp/t3-proxy.ts`**: pruned disabled zero-model providers (`canRunChildTask === false && models.length === 0`)
  from both filtered (`search`) and unfiltered `orchestrator_capabilities` responses (~40% fewer
  tokens burned per delegation).
- **`mcp/server.ts`**: dead-port sweep in `forwardToPeer()` evicts every session pointing at an
  unreachable peer port instead of only the single attempted key.
- **`acp/server.ts`**: accepted `configId === "_t3/session-mode"` in `session/set_config_option`
  alongside `"mode"` for full T3 Code option-sync parity.

## Next improvement candidates

- Add a real `/devmode` Task-mode sandbox-full recovery path (auto-clear execution data flow)
  once its DOM selectors are confirmed on a live Task tab.
- Emit a compact prompt-prefix option to hide `[acp_session_id=…]` from the visible Gemini
  message while keeping MCP session routing intact.
- Consider per-account Ardia profile mapping (`account.profile`) instead of a single default
  profile.

## Wave 9 — T3 thread titles, zero turn timeouts, modal-safe submit & live Task/Chat thought (2026-12-23)

- **T3 Code session titles**: `extractCleanUserText()` now unwraps T3's `<user_request>` / `<user_message>` wrapper and strips `<runtime_info>` / `<pull_request_linking>`; `AcpServer` repairs dirty saved titles and calls the T3 MCP `t3_thread_update` (`action: "rename"`) tool via `SessionContext.renameT3Thread()` so T3's sidebar stops showing raw truncated first prompts (T3 only records `session_info_update` titles in provider-thread metadata).
- **No activity-based or absolute turn timeouts**: removed the 10m/45m idle cutoff, 2h/3h maximum, 12s/45s completion quiet timers, 35s no-fresh-node fail, 60s connecting-banner fail and 45s submit cutoff. Turns now end only when Gemini Web's DOM is genuinely idle (stop button gone, send composer ready, no modal/spinner/tool activity) or when ACP `session/cancel` arrives. Tasks can safely run for hours or days.
- **Modal-safe cancellation & submit recovery**: `ensureIdleBeforeSubmit()` waits indefinitely (no 45s bailout), confirms the "Cancel response generation?" modal in a loop, reloads stuck greyed-out Stop buttons, and `submitPrompt()` now runs an unbounded state machine that re-injects lost text (`EDITOR_EMPTY`), waits out uploads (`UPLOADING`), cancels active generations and re-injects before sending instead of throwing `Send message button did not become enabled within 5s`.
- **No premature "done" while Gemini is still running**: streaming snapshots now detect the cancel modal, page-wide spinners/progress bars and the composer send/stop buttons. A turn is only closed when Gemini itself is idle (`sendReady || hasCompletedActions`, no stop button, no modal, no spinner, no in-flight MCP tools), fixing T3 showing done while the Gemini tab is still working.
- **Task/Chat thought summaries**: broadened thinking/step-row selectors for both Chat and Task DOM (spark step rows, thinking steps, thought containers) so Gemini's live planning summaries stream as ACP `agent_thought_chunk` in both modes.
- **Chat ↔ Task context handoff**: `setMode()` / model mode switch now clears `conversationUrl` and forces a fresh Gemini conversation (`AccountPool.acquireTab({ forceFresh: true })`) while preserving the pending `mode_switch` handoff across failover retries, injecting full recorded history as `<context_handoff>`.
- **Faster session/new**: extension tools, user MCP direct tools and the T3 MCP tool inventory now load concurrently.
- **Tests**: added T3 wrapper title + mode-switch reset coverage; 49 pass, 0 fail (419 assertions); `tsc --noEmit` 0 errors.

### Wave 9 follow-up — T3 fork/rewind coverage
- **`session/fork`**: now copies the source session's recorded conversation history into the forked ACP session and keeps `hasSentFirstTurn = true`, so the forked T3 thread starts an independent Gemini chat pre-seeded with a full `<context_handoff>` block (while inheriting title/mode/model/thinking and MCP servers). Fork titles are locked from ACP auto-rename so T3's forked-thread title is preserved.
- Verified T3 rollback/rewind path: T3 starts a fresh ACP session (`session/new`) for rollback and replays kept history as a handoff; our `session/load` replay + inbound handoff parser/title cleaner supports this.
- Tests: 50 pass, 0 fail (423 assertions); `tsc --noEmit` 0 errors.

## Wave 10 — idle composer detection, title rename resilience & deterministic submit recovery (2026-12-23)

- **Idle detection fix**: Gemini's Send button is disabled when the composer is empty, so completion now treats a present (even disabled) send button or visible composer as idle instead of requiring an enabled Send button; avoids hanging after empty-composer turns.
- **T3 title rename resilience**: `SessionContext.renameT3Thread()` now still attempts `t3_thread_update` if the initial `tools/list` inventory failed transiently, instead of permanently skipping rename when the T3 MCP tool list is empty.
- **Submit failure guard**: if post-submit verification still fails after the normal verification window, the prompt is re-injected and Send retried once deterministically; a clear error is returned only if Gemini truly refused the prompt instead of silently stalling the session.
- Tests: 50 pass, 0 fail (423 assertions); `tsc --noEmit` 0 errors.

## Waves 11–20 — review/study hardening pass (2026-12-23)

- **Streaming snapshot fidelity**: included full thought text + response signature in the DOM snapshot key so same-length reasoning changes are never skipped; slightly increased idle debounce ticks to avoid premature completion.
- **Attachment pipeline DRY**: unified base64 image/audio materialization through one helper with SHA-256 dedupe; added missing image/audio MIME mappings (`image/jpg`, `image/bmp`, `audio/mp3`, `audio/x-wav`, `audio/webm`).
- **Pi tool guard parity**: `wrapPiTool` now passes configured allowlist into `assertPathAllowed`, matching `read_files` behavior.
- **ACP validation**: `session/delete`, `session/close`, and `session/set_mode` now return proper `-32602` JSON-RPC errors on missing IDs/mode.
- **Editor injection DRY**: extracted one shared `quillInjectBody` used by pre-upload injection and submit prep, removing ~90 lines of duplicated DOM injection logic.
- **Cleanup**: removed unused cancel-modal constant and dead mode-transition branch; kept handoff behavior unified.
- Verification: `bunx tsc --noEmit` 0 errors; `bun test` 50 pass / 0 fail (423 assertions).

## Wave 21 — S-tier conversation slot caching, delta-only handoffs, cancel recovery & cross-harness continuity (2026-12-23)

- **Per-`(accountId, interactionMode)` conversation slots (`session_conversations` table in SQLite)**:
  - Preserves warm Gemini Web `/devmode/<chatId>` URLs and `last_synced_message_id` watermarks per `(accountId, mode)` instead of discarding `conversationUrl` on mode switches.
  - **`chat -> task -> chat` (and arbitrary ping-pong)**: switching back to `chat` reuses the cached Chat conversation and injects only the missed Task turns (`<context_handoff reason="mode_return">`), preserving Gemini's prompt cache instead of spawning duplicate conversations.
  - **Task→Chat `sandboxFull` fallback**: preserves the Task slot before switching to Chat mode.
- **Cancelled / stopped turn recovery**:
  - `DevmodeDriver.runTurn()` now captures `conversationUrl` and reports `submittedToGemini: true` on `streamed.cancelled`.
  - `AcpServer` sets `hasSentFirstTurn = true`, records the user prompt + partial assistant output / tool summaries (`[Turn stopped by user before completion]`) in `session_messages`, persists `assignedAccountId`, and upserts the conversation slot watermark so the next prompt stays in the **same** Gemini chat (and any later failover/mode switch includes the partial work).
- **Cross-harness thread continuity (`pi -> gemini-acp -> pi -> gemini-acp`) vs. rollback/rewind**:
  - On `session/new` for an existing `threadId` (with no live sibling session), `AcpServer.inheritThreadState()` copies prior `session_messages` and remaps `session_conversations` slot watermarks so returning to `gemini-acp` reuses the cached Gemini chat (`harness_return`) with only the new harness delta.
  - Rollback/rewind handoffs are detected via `isRollbackOrRewindHandoff()` and clear inherited slots to open a clean Gemini chat at the rewound checkpoint.
  - `session/fork` copies messages without inheriting parent slots (`reason="fork"`), and `/compact` clears slots to start fresh.
- **Test safety**: `SessionContext.renameT3Thread()` skips live `T3CODE_MCP_URL` calls during `bun test` unless `mcpServers` were explicitly injected.
- Verification: `bunx tsc --noEmit` 0 errors; `bun test` 52 pass / 0 fail (446 assertions).
