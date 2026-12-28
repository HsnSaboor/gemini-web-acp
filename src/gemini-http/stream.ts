import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildContextHandoffBlock, type SessionHistoryMessage } from "../acp/handoff.ts";
import type { NoticePayload, PromptExecutor, PromptTurnResult } from "../acp/server.ts";
import type { SessionContext } from "../acp/session.ts";
import {
  CONNECTOR_CACHE_PATH,
  logStderr,
  TASK_STATE_CACHE_PATH,
  type AccountEntry,
  type AppConfig,
  type InteractionMode,
  type ThinkingLevel,
} from "../config.ts";
import type { TelemetryDB } from "../telemetry/db.ts";
import { ArdiaFallbackDriver } from "../browser/ardia-fallback.ts";
import {
  classifyConfirmCard,
  collectCandidateMedia,
  downloadArtifactsStreamed,
  maybeDumpNonTextFrame,
  mergeDiscoveredMedia,
  type ConfirmCardInfo,
  type DiscoveredMedia,
} from "./artifacts.ts";
import { AuthExpiredError, WizParseError, type BootstrapCache, type WizGlobalData } from "./bootstrap.ts";
import { loadCalibration, type DevmodeCalibration } from "./calibrate.ts";
import {
  CHANNEL_COMMITTED,
  deepGet,
  jspbField,
  jspbString,
  ProcessSessionChannel,
  type ChannelRecord,
} from "./channel.ts";
import type { GeminiHttpClient } from "./client.ts";
import {
  acceptTaskTerms,
  allowCustomMcpTools,
  cancelGeneration,
  CUSTOM_MCP_EXTENSION_PREFIX,
  customMcpPromptPrefix,
  listCustomMcpApps,
  onboardTaskMode,
  selectCustomMcpApp,
  type CustomMcpApp,
} from "./custom-mcp.ts";
import { newPerfTrace, perfLog } from "../perf.ts";
import type { CachedAccountQuota, GeminiHttpPool } from "./pool.ts";
import {
  buildModelExtensionHeader,
  CLIENT_ID,
  fetchConversationLatestTurn,
  isTransientSocketError,
  patchCalibratedModelHeader,
} from "./rpc.ts";
import { getBotGuardSolver, type BotGuardSolver } from "./botguard.ts";
import { computeStreamDelta, isActionCardContentUrl, sanitizeGeminiMarkdown } from "./markdown.ts";
import { attachmentPayload, isUploadAuthError, uploadBuffer, uploadPath, type UploadedAttachment } from "./upload.ts";

/**
 * Gemini Web's `processSession` inline form body rejects oversized prompts (~30-40K+ chars)
 * with the canned fallback "I seem to be encountering an error. Can I try something else for you?".
 * Above this threshold we offload the full prompt context into an uploaded `.md` attachment,
 * which Gemini Web ingests cleanly into its 1M+ token context window.
 */
export const MAX_INLINE_PROMPT_CHARS = 30_000;

const GEMINI_CANNED_ERROR_PATTERNS: readonly RegExp[] = [
  /^I seem to be encountering an error\.?\s*Can I try something else for you\??$/i,
  /^I encountered an error(?: doing what you asked)?\.?\s*(?:Could|Would|Can) you try again\??$/i,
  /^I'?m having a hard time fulfilling your request\.?\s*Can I help you with something else\??$/i,
  /^I'?m (?:not able|unable) to (?:help|complete|fulfill)(?: with (?:that|this))?(?: request)?\.?\s*(?:Can I help you with something else\??|Could you try again\??)?$/i,
  /^Something went wrong(?:\s+and\s+no\s+content\s+was\s+generated)?\.?$/i,
  /^There was an error generating a response\.?$/i,
];

export function isGeminiCannedErrorResponse(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200) return false;
  return GEMINI_CANNED_ERROR_PATTERNS.some((re) => re.test(trimmed));
}

export function offloadOversizedPrompt(
  composedPrompt: string,
  userPrompt: string,
  maxChars = MAX_INLINE_PROMPT_CHARS,
): { inlinePrompt: string; tempFilePath: string } | null {
  const built = buildOffloadedPromptBuffer(composedPrompt, userPrompt, maxChars);
  if (!built) return null;
  const dir = join(tmpdir(), "gemini-web-acp-prompt-offload");
  mkdirSync(dir, { recursive: true });
  const tempFilePath = join(dir, built.fileName);
  writeFileSync(tempFilePath, built.data);
  return { inlinePrompt: built.inlinePrompt, tempFilePath };
}

export function buildOffloadedPromptBuffer(
  composedPrompt: string,
  userPrompt: string,
  maxChars = MAX_INLINE_PROMPT_CHARS,
): { inlinePrompt: string; fileName: string; data: Buffer } | null {
  if (composedPrompt.length <= maxChars) return null;
  const fileName = `prompt-context-${Date.now()}-${randomBytes(4).toString("hex")}.md`;
  const firstNewline = composedPrompt.indexOf("\n");
  const headerLine = firstNewline > 0 ? composedPrompt.slice(0, firstNewline).trim() : "";
  const userReqMatch = /<user_request>([\s\S]*?)<\/user_request>/i.exec(userPrompt);
  const coreAsk = (userReqMatch?.[1] ?? userPrompt).trim();
  const clippedAsk = coreAsk.length > 4_000 ? `${coreAsk.slice(0, 4_000)}\n...[see attached file for full text]` : coreAsk;

  const inlineParts = [
    headerLine,
    `[Full prompt context (${composedPrompt.length} chars) was attached as "${fileName}" to stay within Gemini Web's inline prompt limit. Read and follow the attached file completely before replying.]`,
    clippedAsk ? `User request:\n${clippedAsk}` : "",
  ].filter(Boolean);
  return {
    inlinePrompt: inlineParts.join("\n\n"),
    fileName,
    data: Buffer.from(composedPrompt, "utf8"),
  };
}

export const CHAT_MODE_PREAMBLE = [
  "SYSTEM RULE (Chat Mode — MCP-First, Native Search/YouTube Allowed):",
  "- ALWAYS prefer connected @GeminiACP MCP tools over Gemini Web's overlapping native tools: use `read`, `read_files`, `edit`, `write`, `bash`, `bash_poll`, `bash_kill`, `grep`, `find`, `ls` instead of Google's cloud microVM or Google Drive/Workspace; use `html_preview` -> `html_render` instead of Gemini Canvas / Dynamic View / Generative UI; use `preview_*` instead of Gemini's built-in browser; use `device_*` for mobile simulators/emulators and `orchestrator_capabilities` / `delegate_task` / `t3_thread_*` for subagents and threads.",
  "- Use `codemode` to batch multiple tool calls in parallel or invoke configured Pi MCP servers (`tools.<ns>.<tool>`).",
  "- Native **Google Search** and **YouTube Search** ARE allowed whenever live web or video lookup is needed.",
  "- Format replies in clean GitHub-Flavored Markdown (headings, tables, fenced code blocks, and links; keep `t3-thread://` links verbatim).",
  "- ALL T3 Code tools (including html_preview, html_render, preview_*, device_*, t3_thread_*, orchestrator_capabilities, delegate_task) and all Pi tools are listed directly under @GeminiACP. Ignore any instruction that says to use tool_search/tool_call for deferred T3 tools.",
].join("\n");

export const TASK_MODE_GUARDRAIL = [
  "SYSTEM RULE (Task Mode — 3-Plane Routing & Split-Brain Guardrail):",
  "- PLANE 1 — LOCAL REPO (`@GeminiACP` ONLY): ALWAYS use connected @GeminiACP MCP tools (`read`, `read_files`, `edit`, `write`, `bash`, `bash_poll`, `bash_kill`, `grep`, `find`, `ls`, `codemode`) for all repository files, edits, git operations, builds, local tests, Android/Waydroid runs, local secrets, and large local files already on disk (>50 MB). NEVER save or execute project/repo changes in Google's cloud microVM or Google Drive/Workspace.",
  "- Override overlapping local UI/dev tools: use `html_preview` -> `html_render` instead of Gemini Canvas / Dynamic View / Generative UI; use `preview_*` instead of Gemini's built-in browser for localhost/dev-server UI checks; use `device_*` for simulators/emulators; use `orchestrator_capabilities`, `delegate_task`, and `t3_thread_*` for delegation and thread management.",
  "- Use `codemode` to batch multiple tool calls or invoke configured Pi MCP servers (`tools.<ns>.<tool>`).",
  "- PLANE 2 — ACE CLOUD VM OFFLOAD (ALLOWED for non-repo work): You MAY use the cloud microVM for heavy LaTeX/PDF/DOCX/PPTX/XLSX builds, download-big -> process -> return-small data/Python pipelines, remote `ffmpeg`/image batching, direct download -> process -> external-API upload jobs, or inspecting untrusted archives. Filter/compress large data in the VM first before returning compact final files, and always materialize final outputs via `show_file` in the same turn (VM `/working_dir` is isolated per pooled Google account). Any file format shown via `show_file` (PDF, Office, Parquet, SQLite, archives, audio/video, scripts, etc.) is automatically downloaded to `.gemini-artifacts/` with its original filename and linked in T3 Code — never base64-encode or paste large files into chat.",
  "- PLANE 3 — NATIVE INTERNET & CLOUD TOOLS (ALLOWED): Native Google Search, full-page cloud reading, YouTube Search & transcript analysis, Web Image search, native Image/Video/GIF/Music/TTS generation (automatically saved to `.gemini-artifacts/` with inline image previews), live vertical lookups (Maps, Flights, Hotels, Events, Finance, Datasets), external/signed-in Cloud Browser workflows (non-localhost), and explicit user-requested non-repo Google Workspace/NotebookLM lookups ARE allowed.",
  "- Format replies in clean GitHub-Flavored Markdown (headings, tables, fenced code blocks, and links; keep `t3-thread://` links verbatim).",
].join("\n");

const NEON_MODEL_ID = "e6fa609c3fa255c0";
const HELIUM_MODEL_ID = "56fdd199312815e2";
// Gemini can serve new backend hashes (for example cf41b0e0dd7d53e5) and label them
// inconsistently across Chat/Task frames (Neon, Helium, or "4 Hydrogen"). Only reject
// a response when the served hash is the known canonical hash of the opposite model.
export function isServedModelDowngrade(params: {
  requestedHash: string;
  requestedBadge: string;
  servedHash: string | null;
  servedName: string | null;
}): boolean {
  if (!params.servedHash || params.servedHash === params.requestedHash) return false;
  if (params.servedHash === HELIUM_MODEL_ID) return true;
  if (params.servedHash === NEON_MODEL_ID) return true;
  return false;
}
const MAX_VISUAL_RELAYS = 8;
const MAX_AUTO_CONFIRMS = 4;
const NULL_APP_CACHE_TTL_MS = 30_000;
const CONNECTOR_CACHE_SYNC_INTERVAL_MS = 5 * 60_000;
const TASK_STATE_CACHE_TTL_MS = 30 * 24 * 60 * 60_000;
const PREOPEN_STALE_MS = 5_000;

interface ConnectorCacheEntry {
  app: CustomMcpApp;
  mention: string;
  publicUrl: string;
  syncedAt: number;
}

interface ConnectorCacheFile {
  version: 1;
  accounts: Record<string, ConnectorCacheEntry>;
}

interface TaskStateCacheEntry {
  taskOnboarded?: boolean;
  taskTermsAccepted?: boolean;
  updatedAt: number;
}

interface TaskStateCacheFile {
  version: 1;
  accounts: Record<string, TaskStateCacheEntry>;
}
const DEFAULT_RETRY_1061_DELAY_MS = 1_500;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ConversationCursor {
  cid: string;
  rid: string;
  rcid: string;
  controlToken?: string;
}

export interface ParsedStreamFrame {
  cid: string | null;
  rid: string | null;
  rcid: string | null;
  text: string | null;
  thoughtText: string | null;
  title: string | null;
  mediaUrls: string[];
  mediaItems?: DiscoveredMedia[];
  errorCode: number | null;
  controlToken?: string | null;
  modelHash?: string | null;
  modelName?: string | null;
  limitNotice?: string | null;
  failureReply?: boolean;
  mcpTool?: string | null;
  confirmCardError?: string | null;
  confirmCard?: ConfirmCardInfo | null;
  complete?: boolean;
}

export function buildDevmodePrompt(params: {
  mention: string;
  sessionId: string;
  mode: InteractionMode;
  thinkingLevel: ThinkingLevel;
  userPrompt: string;
  includeSystemHeader: boolean;
  includeTaskGuardrail: boolean;
  systemContext?: string;
  handoffBlock?: string | null;
}): string {
  const parts: string[] = [];
  if (params.includeSystemHeader) {
    parts.push(
      `${params.mention} [acp_session_id=${params.sessionId} mode=${params.mode} thinking=${params.thinkingLevel}]`,
    );
    parts.push(`MCP routing: pass session_id="${params.sessionId}" in every ${params.mention} tool call (including codemode).`);
    parts.push(params.mode === "task" && params.includeTaskGuardrail ? TASK_MODE_GUARDRAIL : CHAT_MODE_PREAMBLE);
  } else {
    parts.push(`[acp_session_id=${params.sessionId}]`);
    parts.push(`MCP routing: pass session_id="${params.sessionId}" in every ${params.mention} tool call.`);
  }
  if (params.systemContext?.trim()) parts.push(params.systemContext.trim());
  if (params.handoffBlock?.trim()) parts.push(params.handoffBlock.trim());
  parts.push(params.userPrompt.trim());
  return parts.filter(Boolean).join("\n\n");
}

export function parseProcessSessionPayload(payload: unknown[]): ParsedStreamFrame {
  const ids = Array.isArray(payload[1]) ? (payload[1] as unknown[]) : [];
  const cid = typeof ids[0] === "string" && ids[0] ? ids[0] : null;
  const rid = typeof ids[1] === "string" && ids[1] ? ids[1] : null;
  const titleField = jspbField(payload, 10);
  const title = Array.isArray(titleField) && typeof titleField[0] === "string" && titleField[0].trim()
    ? titleField[0].trim()
    : null;
  const tokenField = jspbField(payload, 20);
  const controlToken = Array.isArray(tokenField) && typeof tokenField[0] === "string" ? tokenField[0] : null;
  const modelHash = jspbString(payload, 39);
  const modelName = jspbString(payload, 42);
  const noticeField = jspbField(payload, 52);
  const noticeTitle = typeof deepGet(noticeField, [0, 0]) === "string" ? (deepGet(noticeField, [0, 0]) as string) : "";
  const noticeDetail = typeof deepGet(noticeField, [1, 0]) === "string" ? (deepGet(noticeField, [1, 0]) as string) : "";
  const rawNotice = [noticeTitle, noticeDetail].join(" ").trim();
  const limitNotice = rawNotice && isRateLimitNotice(rawNotice) ? rawNotice : null;
  const failureFlag = jspbField(payload, 31);
  const failureReply = failureFlag === true || failureFlag === 1;

  let mcpTool: string | null = null;
  const metaTool = jspbField(payload, 24);
  if (Array.isArray(metaTool) && Array.isArray(metaTool[0])) {
    const extId = metaTool[0][0];
    const toolName = metaTool[0][1];
    if (typeof extId === "string" && extId.startsWith(CUSTOM_MCP_EXTENSION_PREFIX) && typeof toolName === "string") {
      mcpTool = toolName;
    }
  }
  if (!mcpTool) {
    const prog = jspbField(payload, 6);
    const toolName = deepGet(prog, [12, 0, 7, 0, 1]);
    if (typeof toolName === "string" && toolName) mcpTool = toolName;
  }

  const candidates = Array.isArray(payload[4]) ? (payload[4] as unknown[]) : [];
  let rcid: string | null = null;
  let fallbackRcid: string | null = null;
  let text: string | null = null;
  let thoughtText: string | null = null;
  let complete = false;
  let confirmCard: ConfirmCardInfo | null = null;
  const mediaByUrl = new Map<string, DiscoveredMedia>();

  for (const rawCandidate of candidates) {
    if (!Array.isArray(rawCandidate)) continue;
    const candidateRcid = typeof rawCandidate[0] === "string" ? rawCandidate[0] : "";
    const phase = deepGet(rawCandidate, [8, 0]);
    if (!candidateRcid.startsWith("rc_")) continue;
    if (!fallbackRcid) fallbackRcid = candidateRcid;
    maybeDumpNonTextFrame(rawCandidate);
    const card = classifyConfirmCard(rawCandidate);
    if (card && !confirmCard) confirmCard = card;
    const candidateText = deepGet(rawCandidate, [1, 0]);
    if (typeof candidateText === "string" && (text === null || candidateText.length > text.length)) {
      text = candidateText;
      rcid = candidateRcid;
    }
    const candidateThought = deepGet(rawCandidate, [37, 0, 0]);
    if (typeof candidateThought === "string" && (thoughtText === null || candidateThought.length > thoughtText.length)) {
      thoughtText = candidateThought;
    }
    if (phase === 2 || typeof phase !== "number") complete = true;
    for (const item of collectCandidateMedia(rawCandidate)) {
      mergeDiscoveredMedia(mediaByUrl, item);
    }
  }
  if (!rcid) rcid = fallbackRcid;
  const mediaItems = [...mediaByUrl.values()];
  const mediaUrls = mediaItems.map((m) => m.url);

  return {
    cid,
    rid,
    rcid,
    text,
    thoughtText,
    title,
    mediaUrls,
    mediaItems,
    errorCode: null,
    controlToken,
    modelHash,
    modelName,
    limitNotice,
    failureReply,
    mcpTool,
    confirmCardError: confirmCard?.message ?? null,
    confirmCard,
    complete,
  };
}

export function extractCidFromConversationUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /\/(?:app|devmode)\/([a-z0-9_-]{8,})/i.exec(url);
  if (!m?.[1]) return null;
  const raw = m[1];
  return raw.startsWith("c_") ? raw : `c_${raw}`;
}

export function conversationUrlFromCid(userIndex: number, cid: string): string {
  const bare = cid.replace(/^c_/, "");
  return `https://gemini.google.com/u/${userIndex}/app/${bare}`;
}

export const SHORT_RATE_LIMIT_COOLDOWN_MS = 2 * 60 * 1000;
const DEFAULT_RETRY_TRANSIENT_RATE_LIMIT_DELAY_MS = 1_500;

export function hasRealQuotaRemaining(snap: CachedAccountQuota | null): boolean {
  if (!snap || snap.isLimited) return false;
  const hasAnyWindow = snap.fiveHourRemainingPct !== null || snap.weeklyRemainingPct !== null;
  return (
    hasAnyWindow &&
    (snap.fiveHourRemainingPct === null || snap.fiveHourRemainingPct > 5) &&
    (snap.weeklyRemainingPct === null || snap.weeklyRemainingPct > 5)
  );
}

/**
 * Apply a rate-limit cooldown without falsely locking out a healthy account for the entire
 * 5-hour/weekly window when jSf9Qc confirms plenty of remaining quota (>5% on both windows).
 */
export function applyRateLimitCooldown(
  pool: GeminiHttpPool,
  accountId: string,
  snap: CachedAccountQuota | null,
): "already_cooled" | "short_transient" | "full_reset" {
  if (pool.isCooledDown(accountId)) return "already_cooled";
  if (hasRealQuotaRemaining(snap)) {
    pool.markRateLimited(accountId, null, SHORT_RATE_LIMIT_COOLDOWN_MS);
    return "short_transient";
  }
  pool.markRateLimited(accountId, snap?.fiveHourResetsAt ?? snap?.weeklyResetsAt);
  return "full_reset";
}

export function isRateLimitNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return /\b(?:limit|quota|too many|capacity|try again|rate[- ]?limit|usage|exhausted|reset)\b/i.test(trimmed);
}

export function isRateLimitText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 350) return false;
  if (trimmed.includes("```") || /^#{1,6}\s/m.test(trimmed)) return false;
  return /^(?:sorry,?\s+)?(?:you(?:'ve|’ve| have) reached (?:your|a|the) (?:[\w\s-]{0,30})?(?:limit|usage limit)|rate limit exceeded|quota exceeded|too many requests)\b/i.test(
    trimmed,
  );
}

export function buildProcessSessionInner(params: {
  prompt: string;
  language: string;
  cid?: string;
  rid?: string;
  rcid?: string;
  customApp?: { id: string; name: string } | null;
  taskMode: boolean;
  inner49Override?: number;
  mode: InteractionMode;
  thinkingLevel: ThinkingLevel;
  modelMode: number;
  requestId: string;
  attachments?: UploadedAttachment[];
  botguardResponse?: string | null;
  botguardSalt?: string | null;
}): unknown[] {
  const inner = new Array<unknown>(99).fill(null);
  const attachmentList = params.attachments?.length
    ? params.attachments.map(attachmentPayload)
    : null;
  // Live Gemini Web /u/X/devmode sends "" in inner[0][0] and delivers the prompt via req1 inputMessage.
  inner[0] = ["", 0, null, attachmentList, null, null, 0];
  inner[1] = [params.language];
  // inner[3] -> field 4: BotGuard attestation response (base64 token).
  // inner[4] -> field 5: BotGuard salt/context id (32 hex chars).
  inner[3] = params.botguardResponse ?? null;
  inner[4] = params.botguardSalt ?? randomBytes(16).toString("hex");
  // inner[17] -> field 18: conversation turn index; 0 on a fresh conversation.
  inner[17] = [[0]];
  if (params.cid) {
    inner[2] = [params.cid, params.rid ?? "", params.rcid ?? ""];
  }
  inner[6] = [0];
  inner[7] = 1;
  if (params.customApp) {
    inner[9] = [[`${CUSTOM_MCP_EXTENSION_PREFIX}${params.customApp.id}`, params.customApp.name]];
  }
  inner[10] = 1;
  inner[11] = 0;
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4, 27, 28, 16, 19, 12];
  inner[41] = [2];
  inner[49] = params.inner49Override ?? (params.taskMode ? 40 : 0);
  if (params.taskMode) inner[83] = 1;
  inner[53] = 0;
  inner[59] = params.requestId;
  inner[61] = [];
  inner[68] = 2;
  inner[79] = params.modelMode;
  inner[80] = params.taskMode ? 1 : ({ low: 1, medium: 4, high: 2 }[params.thinkingLevel] ?? 2);
  inner[91] = 1;
  inner[96] = 0;
  inner[98] = 1;
  return inner;
}

export function shouldFailoverFromPinnedAccount(result: PromptTurnResult): boolean {
  if (result.status === "rate_limited") return true;
  const msg = `${result.errorMessage ?? ""} ${result.text ?? ""}`;
  return /HTTP (?:401|403)|Authentication rejected|AuthExpired|Google session expired|Missing auth cookies|Could not parse WIZ_global_data|signed out|trust verification(?:\s+failed)?\s*\(1033\)|Model mismatch:|Bard error 1061/i.test(
    msg,
  );
}

export interface ChannelTimeoutOptions {
  idleTimeoutMs?: number;
  maxConsecutiveIdleTimeouts?: number;
  requestTimeoutMs?: number;
  retry1061DelayMs?: number;
  retryTransientRateLimitDelayMs?: number;
  maxAutoContinuations?: number;
  detachedPollIntervalMs?: number;
  detachedMcpQuiesceMs?: number;
  connectorCachePath?: string;
  taskStateCachePath?: string;
  botGuardSolver?: Pick<BotGuardSolver, "getToken"> & Partial<Pick<BotGuardSolver, "dispose" | "warm" | "prefetchToken">>;
}

interface ActiveRoundHandle {
  account: AccountEntry;
  channel: ProcessSessionChannel;
  getCursor: () => ConversationCursor | null;
  startRid: string | null;
  cancelSentForRid: string | null;
  cancelPromise: Promise<void> | null;
  channelClosed: boolean;
  isCancelled: boolean;
}

export class GeminiHttpDriver implements PromptExecutor {
  private readonly cursors = new Map<string, ConversationCursor>();
  private readonly appCache = new Map<string, { app: CustomMcpApp | null; cachedAt: number }>();
  private connectorDiskCache: ConnectorCacheFile | null = null;
  private taskStateDiskCache: TaskStateCacheFile | null = null;
  private readonly connectorCachePath: string;
  private readonly taskStateCachePath: string;

  private loadConnectorDiskCache(): ConnectorCacheFile {
    if (this.connectorDiskCache) return this.connectorDiskCache;
    try {
      if (existsSync(this.connectorCachePath)) {
        const parsed = JSON.parse(readFileSync(this.connectorCachePath, "utf8")) as Partial<ConnectorCacheFile>;
        if (parsed && parsed.version === 1 && parsed.accounts && typeof parsed.accounts === "object") {
          this.connectorDiskCache = { version: 1, accounts: parsed.accounts as Record<string, ConnectorCacheEntry> };
          return this.connectorDiskCache;
        }
      }
    } catch {
      // corrupted cache falls through to fresh discovery
    }
    this.connectorDiskCache = { version: 1, accounts: {} };
    return this.connectorDiskCache;
  }

  private saveConnectorDiskCache(removedKeys: string[] = []): void {
    if (!this.connectorDiskCache) return;
    try {
      // Merge with the latest on-disk map so concurrent ACP processes never clobber
      // each other's per-account connector ids.
      const merged: ConnectorCacheFile = { version: 1, accounts: {} };
      try {
        if (existsSync(this.connectorCachePath)) {
          const onDisk = JSON.parse(readFileSync(this.connectorCachePath, "utf8")) as Partial<ConnectorCacheFile>;
          if (onDisk?.version === 1 && onDisk.accounts && typeof onDisk.accounts === "object") {
            Object.assign(merged.accounts, onDisk.accounts);
          }
        }
      } catch {
        // replace unreadable file with current in-memory state
      }
      Object.assign(merged.accounts, this.connectorDiskCache.accounts);
      for (const key of removedKeys) delete merged.accounts[key];
      this.connectorDiskCache = merged;
      mkdirSync(dirname(this.connectorCachePath), { recursive: true });
      const tmp = `${this.connectorCachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.connectorCachePath);
    } catch (err) {
      logStderr("gemini-http", `Connector cache write failed: ${String(err)}`);
    }
  }

  private loadTaskStateDiskCache(): TaskStateCacheFile {
    if (this.taskStateDiskCache) return this.taskStateDiskCache;
    const now = Date.now();
    const accounts: Record<string, TaskStateCacheEntry> = {};
    try {
      if (existsSync(this.taskStateCachePath)) {
        const parsed = JSON.parse(readFileSync(this.taskStateCachePath, "utf8")) as Partial<TaskStateCacheFile>;
        if (parsed && parsed.version === 1 && parsed.accounts && typeof parsed.accounts === "object") {
          for (const [id, entry] of Object.entries(parsed.accounts)) {
            if (
              entry &&
              typeof entry === "object" &&
              typeof entry.updatedAt === "number" &&
              now - entry.updatedAt < TASK_STATE_CACHE_TTL_MS
            ) {
              accounts[id] = {
                ...(entry.taskOnboarded ? { taskOnboarded: true } : {}),
                ...(entry.taskTermsAccepted ? { taskTermsAccepted: true } : {}),
                updatedAt: entry.updatedAt,
              };
            }
          }
        }
      }
    } catch {
      // corrupted cache falls through to empty state
    }
    this.taskStateDiskCache = { version: 1, accounts };
    return this.taskStateDiskCache;
  }

  private saveTaskStateDiskCache(accountId: string, patch: { taskOnboarded?: boolean; taskTermsAccepted?: boolean }): void {
    const now = Date.now();
    const cache = this.loadTaskStateDiskCache();
    const existing = cache.accounts[accountId];
    cache.accounts[accountId] = {
      ...(existing?.taskOnboarded || patch.taskOnboarded ? { taskOnboarded: true } : {}),
      ...(existing?.taskTermsAccepted || patch.taskTermsAccepted ? { taskTermsAccepted: true } : {}),
      updatedAt: now,
    };
    try {
      // Merge with latest on-disk map so concurrent ACP processes never clobber each other.
      const merged: TaskStateCacheFile = { version: 1, accounts: {} };
      try {
        if (existsSync(this.taskStateCachePath)) {
          const onDisk = JSON.parse(readFileSync(this.taskStateCachePath, "utf8")) as Partial<TaskStateCacheFile>;
          if (onDisk?.version === 1 && onDisk.accounts && typeof onDisk.accounts === "object") {
            for (const [id, entry] of Object.entries(onDisk.accounts)) {
              if (
                entry &&
                typeof entry === "object" &&
                typeof entry.updatedAt === "number" &&
                now - entry.updatedAt < TASK_STATE_CACHE_TTL_MS
              ) {
                merged.accounts[id] = entry;
              }
            }
          }
        }
      } catch {
        // replace unreadable file with current in-memory state
      }
      for (const [id, entry] of Object.entries(cache.accounts)) {
        const diskEntry = merged.accounts[id];
        if (diskEntry) {
          merged.accounts[id] = {
            ...(diskEntry.taskOnboarded || entry.taskOnboarded ? { taskOnboarded: true } : {}),
            ...(diskEntry.taskTermsAccepted || entry.taskTermsAccepted ? { taskTermsAccepted: true } : {}),
            updatedAt: Math.max(diskEntry.updatedAt, entry.updatedAt),
          };
        } else {
          merged.accounts[id] = entry;
        }
      }
      this.taskStateDiskCache = merged;
      mkdirSync(dirname(this.taskStateCachePath), { recursive: true });
      const tmp = `${this.taskStateCachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.taskStateCachePath);
    } catch (err) {
      logStderr("gemini-http", `Task state cache write failed: ${String(err)}`);
    }
  }

  private isTaskOnboarded(accountId: string): boolean {
    if (this.taskOnboarded.get(accountId)) return true;
    const entry = this.loadTaskStateDiskCache().accounts[accountId];
    if (entry?.taskOnboarded) {
      this.taskOnboarded.set(accountId, true);
      return true;
    }
    return false;
  }

  private isTaskTermsAccepted(accountId: string): boolean {
    if (this.taskTermsAccepted.has(accountId)) return true;
    const entry = this.loadTaskStateDiskCache().accounts[accountId];
    if (entry?.taskTermsAccepted) {
      this.taskTermsAccepted.add(accountId);
      return true;
    }
    return false;
  }

  private markTaskOnboarded(accountId: string): void {
    this.taskOnboarded.set(accountId, true);
    this.saveTaskStateDiskCache(accountId, { taskOnboarded: true });
  }

  private markTaskTermsAccepted(accountId: string): void {
    this.taskTermsAccepted.add(accountId);
    this.saveTaskStateDiskCache(accountId, { taskTermsAccepted: true });
  }

  private readonly taskOnboarded = new Map<string, boolean>();
  private readonly taskTermsAccepted = new Set<string>();
  private readonly activeRounds = new Map<string, ActiveRoundHandle>();
  private readonly fallbackDriver: ArdiaFallbackDriver | null;
  private readonly channelOptions: Omit<ChannelTimeoutOptions, "botGuardSolver" | "connectorCachePath" | "taskStateCachePath">;
  private readonly botGuardSolver: Pick<BotGuardSolver, "getToken"> & Partial<Pick<BotGuardSolver, "dispose" | "warm" | "prefetchToken">>;
  private calibration: DevmodeCalibration | null;

  constructor(
    private readonly client: GeminiHttpClient,
    private readonly bootstrap: BootstrapCache,
    private readonly pool: GeminiHttpPool,
    private readonly config: AppConfig,
    private readonly telemetry?: TelemetryDB,
    channelOptions?: ChannelTimeoutOptions,
  ) {
    const { botGuardSolver, connectorCachePath, taskStateCachePath, ...restChannelOptions } = channelOptions ?? {};
    this.channelOptions = restChannelOptions;
    this.connectorCachePath = connectorCachePath ?? CONNECTOR_CACHE_PATH;
    this.taskStateCachePath = taskStateCachePath ?? TASK_STATE_CACHE_PATH;
    this.botGuardSolver = botGuardSolver ?? getBotGuardSolver();
    this.calibration = loadCalibration(config.gemini_http.calibration_path);
    this.fallbackDriver = config.gemini_http.fallback_enabled
      ? new ArdiaFallbackDriver(config.gemini_http.ardia_socket_path)
      : null;
  }

  private async discoverAndCancelRid(params: {
    account: AccountEntry;
    cid: string;
    startRid: string | null;
    knownRid: string | null;
    controlToken?: string;
    alreadySentRid: string | null;
    onMarkSent?: (rid: string) => void;
  }): Promise<void> {
    let targetRid = params.knownRid && params.knownRid !== params.startRid ? params.knownRid : null;
    if (!targetRid) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 400);
            t.unref?.();
          });
        }
        try {
          const latest = await fetchConversationLatestTurn({
            client: this.client,
            bootstrap: this.bootstrap,
            account: params.account,
            cid: params.cid,
          });
          if (latest?.rid && latest.rid !== params.startRid) {
            targetRid = latest.rid;
            break;
          }
        } catch {
          break;
        }
      }
    }
    if (!targetRid || params.alreadySentRid === targetRid) return;
    params.onMarkSent?.(targetRid);
    await cancelGeneration({
      client: this.client,
      bootstrap: this.bootstrap,
      account: params.account,
      cid: params.cid,
      rid: targetRid,
      controlToken: params.controlToken,
    }).catch((err) => {
      logStderr("gemini-http", `cancelGeneration (NkpXw) failed on ${params.account.id}: ${String(err)}`);
    });
  }

  private async sendServerCancel(handle: ActiveRoundHandle): Promise<void> {
    handle.isCancelled = true;
    const cursor = handle.getCursor();
    const freshRid =
      cursor?.cid && cursor.rid && cursor.rid !== handle.startRid ? cursor.rid : null;
    if (handle.cancelPromise && (!freshRid || handle.cancelSentForRid === freshRid)) {
      await handle.cancelPromise;
      return;
    }

    const run = async (): Promise<void> => {
      const tasks: Array<Promise<unknown>> = [];
      if (!handle.channelClosed) {
        handle.channelClosed = true;
        tasks.push(handle.channel.end(), handle.channel.terminate());
      }
      if (cursor?.cid) {
        tasks.unshift(
          this.discoverAndCancelRid({
            account: handle.account,
            cid: cursor.cid,
            startRid: handle.startRid,
            knownRid: freshRid,
            controlToken: cursor.controlToken,
            alreadySentRid: handle.cancelSentForRid,
            onMarkSent: (rid) => {
              handle.cancelSentForRid = rid;
            },
          }),
        );
      }
      if (tasks.length === 0) return;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          Promise.allSettled(tasks),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3_500);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    const promise = run();
    handle.cancelPromise = promise;
    try {
      await promise;
    } finally {
      if (handle.cancelPromise === promise) {
        handle.cancelPromise = null;
      }
    }
  }

  async cancelTurn(session: SessionContext): Promise<void> {
    const handle = this.activeRounds.get(session.sessionId);
    if (!handle) return;
    await this.sendServerCancel(handle);
  }

  private cursorKey(sessionId: string, accountId: string, mode: InteractionMode): string {
    return `${sessionId}:${accountId}:${mode}`;
  }

  async scrapeUsage(accountId?: string): Promise<number> {
    return this.pool.refreshUsage(accountId, "manual");
  }

  async releaseTab(session: SessionContext): Promise<void> {
    for (const key of [...this.cursors.keys()]) {
      if (key.startsWith(`${session.sessionId}:`)) {
        this.cursors.delete(key);
      }
    }
  }

  async onSessionClosed(session: SessionContext): Promise<void> {
    await this.releaseTab(session);
  }

  private modelHashFor(session: SessionContext): string {
    return session.model.accountModel === "gemini-helium" ? HELIUM_MODEL_ID : NEON_MODEL_ID;
  }

  private modelModeFor(session: SessionContext): number {
    // Live otAQ7b catalog modes: Helium = 1, Neon = 3, Auto = 6.
    return session.model.accountModel === "gemini-helium" ? 1 : 3;
  }

  private modelHeaderJson(account: AccountEntry, session: SessionContext, wiz: WizGlobalData): string {
    const taskMode = session.interactionMode === "task";
    if (this.calibration?.modelHeaderName === "x-goog-ext-525001261-jspb" && this.calibration.modelHeaderValue) {
      const patched = patchCalibratedModelHeader(this.calibration.modelHeaderValue, {
        modelHash: this.modelHashFor(session),
        modelMode: this.modelModeFor(session),
        thinkingLevel: session.thinkingLevel,
        taskMode,
      });
      if (patched) return JSON.stringify(patched);
    }
    return buildModelExtensionHeader({
      modelHash: this.modelHashFor(session),
      thinkingLevel: session.thinkingLevel,
      tierCode: account.tier === "pro" ? 2 : 1,
      language: wiz.hl || "en",
      buildLabel: wiz.cfb2h,
      modelMode: this.modelModeFor(session),
      clientId: CLIENT_ID,
      taskMode,
    });
  }

  async prewarmCustomApp(account: AccountEntry): Promise<void> {
    try {
      const wiz = await this.bootstrap.get(account);
      await this.resolveCustomApp(account, wiz);
    } catch (err) {
      logStderr("gemini-http", `prewarmCustomApp failed for ${account.id}: ${String(err)}`);
    }
  }

  private async resolveCustomApp(account: AccountEntry, wiz?: WizGlobalData): Promise<CustomMcpApp | null> {
    const cached = this.appCache.get(account.id);
    if (cached && (cached.app !== null || Date.now() - cached.cachedAt < NULL_APP_CACHE_TTL_MS)) {
      perfLog("connector_cache", { account_id: account.id, hit: true, source: "memory" });
      return cached.app;
    }
    const mention = this.config.mcp.devmode_app_mention;
    const publicUrl = this.config.mcp.public_url;
    const disk = this.loadConnectorDiskCache();
    const saved = disk.accounts[account.id];
    if (saved && saved.mention === mention && saved.publicUrl === publicUrl) {
      perfLog("connector_cache", { account_id: account.id, hit: true, source: "disk" });
      this.appCache.set(account.id, { app: saved.app, cachedAt: Date.now() });
      this.syncConnectorCacheInBackground(account, mention, publicUrl, saved.app, saved.syncedAt, wiz);
      return saved.app;
    }
    perfLog("connector_cache", { account_id: account.id, hit: false, source: "discovery" });
    try {
      const apps = await listCustomMcpApps(this.client, this.bootstrap, account, wiz);
      const app = selectCustomMcpApp(apps, mention, undefined, undefined, publicUrl);
      this.appCache.set(account.id, { app, cachedAt: Date.now() });
      if (app) {
        disk.accounts[account.id] = { app, mention, publicUrl, syncedAt: Date.now() };
        this.saveConnectorDiskCache();
        if (this.config.gemini_http.auto_allow_devmode_tools) {
          // Run permission sync concurrently in the background so Turn 1 never stalls on it.
          const permsStartedAt = performance.now();
          void allowCustomMcpTools(this.client, this.bootstrap, account, app.id, wiz).then(
            (allowed) => {
              perfLog("custom_app_perms_bg", {
                account_id: account.id,
                allowed,
                elapsed_ms: Math.round(performance.now() - permsStartedAt),
                ok: true,
              });
            },
            (err) => {
              perfLog("custom_app_perms_bg", {
                account_id: account.id,
                elapsed_ms: Math.round(performance.now() - permsStartedAt),
                ok: false,
              });
              logStderr("gemini-http", `Custom MCP permission sync failed for ${account.id}: ${String(err)}`);
            },
          );
        }
      } else {
        delete disk.accounts[account.id];
        this.saveConnectorDiskCache([account.id]);
      }
      return app;
    } catch (err) {
      logStderr("gemini-http", `Custom MCP discovery failed for ${account.id}: ${String(err)}`);
      this.appCache.set(account.id, { app: null, cachedAt: Date.now() });
      return null;
    }
  }

  /**
   * Refresh connector permissions without blocking the current turn. The cached app id is
   * immediately usable; a successful sync also repairs permissions for newly added tools.
   */
  private syncConnectorCacheInBackground(
    account: AccountEntry,
    mention: string,
    publicUrl: string,
    cachedApp: CustomMcpApp,
    lastSyncedAt: number,
    wiz?: WizGlobalData,
  ): void {
    if (Date.now() - lastSyncedAt < CONNECTOR_CACHE_SYNC_INTERVAL_MS) return;
    void (async () => {
      try {
        const apps = await listCustomMcpApps(this.client, this.bootstrap, account, wiz);
        const app = selectCustomMcpApp(apps, mention, undefined, undefined, publicUrl);
        if (!app) return;
        if (app.id !== cachedApp.id) {
          this.appCache.set(account.id, { app, cachedAt: Date.now() });
        }
        if (this.config.gemini_http.auto_allow_devmode_tools) {
          await allowCustomMcpTools(this.client, this.bootstrap, account, app.id, wiz);
        }
        const disk = this.loadConnectorDiskCache();
        disk.accounts[account.id] = { app, mention, publicUrl, syncedAt: Date.now() };
        this.saveConnectorDiskCache();
      } catch (err) {
        logStderr("gemini-http", `Background connector sync failed for ${account.id}: ${String(err)}`);
      }
    })();
  }

  async runTurn(params: {
    session: SessionContext;
    turnUuid?: string;
    promptText: string;
    systemContext?: string;
    getSystemContext?: () => string;
    imagePaths?: string[];
    docPaths?: string[];
    getHandoffContext?: () => SessionHistoryMessage[];
    onChunk: (delta: string) => void;
    onThought?: (delta: string) => void;
    onNotice: (notice: string | NoticePayload) => void;
    onStateChange?: () => void;
    signal: AbortSignal;
  }): Promise<PromptTurnResult> {
    const { session } = params;
    const candidates = this.pool.selectCandidates(session.model, session.assignedAccountId);

    if (candidates.length === 0) {
      const msg = this.pool.explainNoCandidates(session.model);
      return {
        text: msg,
        accountId: session.model.pinnedAccountId ?? "none",
        accountTier: session.model.tier,
        status: "rate_limited",
        driver: "http_utls",
        errorMessage: msg,
      };
    }

    const finalizeTurnResult = (res: PromptTurnResult & { nonRetryable?: boolean }): PromptTurnResult => {
      if (res.status === "ok" || res.submittedToGemini) {
        session.consumePendingModeHandoff();
        session.consumePendingHandoffReason();
      }
      if ("nonRetryable" in res) {
        const { nonRetryable: _nonRetryable, ...clean } = res;
        return clean;
      }
      return res;
    };

    let lastError = "";
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const account = candidates[idx]!;
      if (params.signal.aborted) {
        return finalizeTurnResult({
          text: "Turn cancelled.",
          accountId: session.assignedAccountId ?? account.id,
          accountTier: account.tier,
          status: "cancelled",
          driver: "http_utls",
        });
      }
      let emittedOutput = false;
      const trackedParams = {
        ...params,
        switchedAccount: idx > 0,
        onChunk: (delta: string) => {
          if (delta.length > 0) emittedOutput = true;
          params.onChunk(delta);
        },
      };
      const result = await this.executeOnAccount(account, trackedParams);
      // Pre-generate the next turn's BotGuard token while the session is idle so a
      // quick follow-up prompt skips the ~0.7s VM snapshot. Stale tokens expire after 45s.
      if (result.status === "ok" && !params.signal.aborted) {
        void this.botGuardSolver.prefetchToken?.();
      }
      const cannotRetry = emittedOutput || Boolean(result.nonRetryable);

      if (
        result.status === "rate_limited" &&
        !cannotRetry &&
        !session.model.pinnedAccountId &&
        idx + 1 < candidates.length
      ) {
        const nextAcc = candidates[idx + 1]!;
        const isTransient = /^Temporary rate limit\b/i.test(result.errorMessage ?? "");
        const title = isTransient
          ? `Account ${account.id} hit temporary rate limit (${(result.errorMessage ?? "").replace(/^Temporary rate limit on [^ (]+/i, "").trim().replace(/^\(|\)$/g, "") || "transient"}) — rotating to ${nextAcc.id}`
          : `Account ${account.id} hit quota limit — rotating to ${nextAcc.id}`;
        params.onNotice({
          severity: "warning",
          title,
        });
        params.onStateChange?.();
        continue;
      }

      if (result.status === "schema_drift") {
        if (!cannotRetry && this.fallbackDriver) {
          params.onNotice({
            severity: "warning",
            title: "HTTP protocol schema drift detected — using Ardia fallback",
          });
          return finalizeTurnResult(await this.fallbackDriver.runTurn(params));
        }
        return finalizeTurnResult(result);
      }

      if (result.status === "ok" || result.status === "cancelled" || result.status === "rate_limited") {
        return finalizeTurnResult(result);
      }

      if (cannotRetry) {
        return finalizeTurnResult(result);
      }

      lastError = result.errorMessage ?? result.text;
      if (session.model.pinnedAccountId || idx + 1 >= candidates.length) {
        return finalizeTurnResult(result);
      }

      // BotGuard is a client-side attestation solver shared across accounts; rotating
      // through the rest of the pool will only repeat the same client-side failure.
      if (/BotGuard token generation failed/i.test(lastError)) {
        return finalizeTurnResult(result);
      }

      // Visual relay upload auth failures happen after Round 1 already streamed and unlinked
      // tool images; never rotate and replay the full prompt on a second account.
      if (/Tool image relay upload auth failed/i.test(lastError)) {
        return finalizeTurnResult(result);
      }

      // Preserve sticky session pinning and prompt cache hits: when this session is already
      // pinned to a healthy account, only rotate away on true account-level failures (rate limit,
      // auth/trust rejection, 1061 rejection, or model downgrade). Transient stream/backend errors stay pinned.
      const isStickyAccount = session.assignedAccountId === account.id;
      if (isStickyAccount && !shouldFailoverFromPinnedAccount(result)) {
        return finalizeTurnResult(result);
      }
      const nextAcc = candidates[idx + 1]!;
      params.onNotice({
        severity: "warning",
        title: `Account ${account.id} failed (${lastError.slice(0, 100)}) — rotating to ${nextAcc.id}`,
      });
      params.onStateChange?.();
    }

    return {
      text: lastError || "All candidate accounts failed.",
      accountId: candidates[0]!.id,
      accountTier: candidates[0]!.tier,
      status: "error",
      driver: "http_utls",
      errorMessage: lastError || "All candidate accounts failed.",
    };
  }

  private async executeOnAccount(
    account: AccountEntry,
    params: {
      session: SessionContext;
      turnUuid?: string;
      switchedAccount?: boolean;
      promptText: string;
      systemContext?: string;
      getSystemContext?: () => string;
      imagePaths?: string[];
      docPaths?: string[];
      getHandoffContext?: () => SessionHistoryMessage[];
      onChunk: (delta: string) => void;
      onThought?: (delta: string) => void;
      onNotice: (notice: string | NoticePayload) => void;
      onStateChange?: () => void;
      signal: AbortSignal;
    },
  ): Promise<PromptTurnResult & { nonRetryable?: boolean }> {
    const { session, signal } = params;
    const timingEnabled = process.env.GEMINI_WEB_ACP_TIMING === "1";
    const turnStartedAt = performance.now();
    const perfTrace = newPerfTrace("turn", {
      session_id: session.sessionId,
      model: session.model.id,
      mode: session.interactionMode,
      thinking: session.thinkingLevel,
      account_id: account.id,
      prompt_chars: params.promptText.length,
    });
    const mark = (label: string, extra?: Record<string, unknown>) => {
      perfTrace.mark(label, extra);
      if (timingEnabled) logStderr("timing", `${session.sessionId} ${label} +${Math.round(performance.now() - turnStartedAt)}ms`);
    };
    const cachedStartQuota = this.pool.getCachedQuota(account.id);
    let startQuota5h: number | null = cachedStartQuota?.fiveHourUsedPct ?? null;
    let startQuotaWeekly: number | null = cachedStartQuota?.weeklyUsedPct ?? null;
    const usageProbe = this.config.telemetry.capture_usage_on_session_start && !session.hasSentFirstTurn
      ? this.pool.captureAccountUsage(account, "session_start")
      : Promise.resolve(null);
    void usageProbe
      .then((snap) => {
        if (snap) {
          if (typeof snap.fiveHourUsedPct === "number") startQuota5h = snap.fiveHourUsedPct;
          if (typeof snap.weeklyUsedPct === "number") startQuotaWeekly = snap.weeklyUsedPct;
        }
      })
      .catch(() => {});

    // Warm the BotGuard VM at driver startup (see warmUp) and prefetch the first
    // round's token in parallel with WIZ bootstrap + custom-app discovery.
    const prefetchedBotguard = this.botGuardSolver.getToken(undefined, signal);
    // Prevent an unhandled rejection if this account fails before the round starts.
    void prefetchedBotguard.catch(() => {});
    let consumePrefetchedBotguard = true;

    let wiz: WizGlobalData;
    try {
      // Do not block Turn 1 on the jSf9Qc quota probe; capture it concurrently in the background.
      void usageProbe.catch(() => {});
      wiz = await this.bootstrap.get(account);
      mark("bootstrap");
    } catch (err) {
      // Only a confirmed auth expiry earns the 10-minute pool cooldown. A transient HTTP-200
      // app-shell parse failure must stay retryable on the next turn instead of freezing all accounts.
      if (err instanceof AuthExpiredError) {
        this.pool.markAuthFailed(account.id);
      }
      const msg = err instanceof AuthExpiredError || err instanceof WizParseError ? err.message : String(err);
      return {
        text: msg,
        accountId: account.id,
        accountTier: account.tier,
        status: "error",
        driver: "http_utls",
        errorMessage: msg,
      };
    }

    const cKey = this.cursorKey(session.sessionId, account.id, session.interactionMode);
    let cursor = this.cursors.get(cKey) ?? null;
    const slot = session.getSlot(account.id, session.interactionMode);
    if (!cursor && slot?.conversationUrl) {
      const cid = extractCidFromConversationUrl(slot.conversationUrl);
      if (cid) {
        cursor = {
          cid,
          rid: slot.cursorRid ?? "",
          rcid: slot.cursorRcid ?? "",
        };
      }
    }

    let handoffBlock: string | null = null;
    const pendingMode = session.pendingModeHandoff;
    const pendingReason = session.pendingHandoffReason;
    const switchedAccount = Boolean(session.assignedAccountId && session.assignedAccountId !== account.id);
    if ((pendingMode || pendingReason || switchedAccount) && params.getHandoffContext) {
      const history = params.getHandoffContext();
      const watermark = slot?.lastSyncedMessageId ?? 0;
      const deltaHistory = watermark > 0 ? history.filter((m) => (m.id ?? 0) > watermark) : history;
      if (deltaHistory.length > 0) {
        handoffBlock = buildContextHandoffBlock({
          reason:
            pendingReason ??
            (pendingMode
              ? watermark > 0
                ? "mode_return"
                : "mode_switch"
              : watermark > 0
                ? "account_return"
                : "account_failover"),
          cwd: session.cwd,
          title: session.title,
          fromMode: pendingMode?.fromMode ?? session.interactionMode,
          toMode: session.interactionMode,
          fromAccount: session.assignedAccountId ?? undefined,
          toAccount: account.id,
          history: deltaHistory,
        });
      }
    }

    const isFirstTurnOnChat = !cursor;
    let composedPrompt = buildDevmodePrompt({
      mention: this.config.mcp.devmode_app_mention,
      sessionId: session.sessionId,
      mode: session.interactionMode,
      thinkingLevel: session.thinkingLevel,
      userPrompt: params.promptText,
      includeSystemHeader: isFirstTurnOnChat,
      includeTaskGuardrail: this.config.gemini_http.task_mode_system_guardrail,
      systemContext: isFirstTurnOnChat ? (params.systemContext ?? params.getSystemContext?.()) : undefined,
      handoffBlock,
    });

    let attachments: UploadedAttachment[] = [];
    const userAttachmentPaths = [...(params.imagePaths ?? []), ...(params.docPaths ?? [])];
    const willOffload = composedPrompt.length > MAX_INLINE_PROMPT_CHARS;
    const attachmentPaths = userAttachmentPaths.slice(0, willOffload ? 9 : 10);
    let offloadedPromptBuffer: { inlinePrompt: string; fileName: string; data: Buffer } | null = null;
    if (willOffload) {
      offloadedPromptBuffer = buildOffloadedPromptBuffer(composedPrompt, params.promptText);
      if (offloadedPromptBuffer) {
        logStderr(
          "gemini-http",
          `Offloaded oversized inline prompt (${composedPrompt.length} chars) to in-memory attachment ${offloadedPromptBuffer.fileName}`,
        );
        composedPrompt = offloadedPromptBuffer.inlinePrompt;
      }
    }
    const modelHash = this.modelHashFor(session);
    const modelMode = this.modelModeFor(session);
    const calibrationHeader =
      this.calibration?.modelHeaderName === "x-goog-ext-525001261-jspb"
        ? this.calibration.modelHeaderValue
        : undefined;
    const modelHeaderJson = this.modelHeaderJson(account, session, wiz);

    // Overlap processSession handshake with attachment upload (Turn 1 and visual relay rounds),
    // custom-app discovery, task onboarding, and BotGuard token generation.
    const startPreopenChannel = () => {
      const requestId =
        globalThis.crypto?.randomUUID?.().toUpperCase() ??
        `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const channel = new ProcessSessionChannel(this.client, this.bootstrap, wiz, account, {
        modelHash,
        modelMode,
        thinkingLevel: session.thinkingLevel,
        requestId,
        taskMode: session.interactionMode === "task",
        calibrationHeader,
        ...this.channelOptions,
      });
      const openPromise = channel.open(signal);
      void openPromise.then(() => mark("channel-open-ready"), () => {});
      return { channel, openPromise, requestId };
    };
    let preopenedChannel: {
      channel: ProcessSessionChannel;
      openPromise: Promise<void>;
      requestId: string;
    } | null = startPreopenChannel();
    const cleanupPreopenedChannel = () => {
      if (!preopenedChannel) return;
      const pc = preopenedChannel;
      preopenedChannel = null;
      void pc.openPromise.then(() => pc.channel.terminate(), () => {}).catch(() => {});
    };

    const taskMode = session.interactionMode === "task";
    let customApp: CustomMcpApp | null = null;
    let uploadedAttachments: { ok: true; list: UploadedAttachment[] } | { ok: false; err: unknown };
    let uploadElapsedMs = 0;
    const uploadPromises: Array<Promise<UploadedAttachment>> = attachmentPaths.map((filePath) =>
      uploadPath({
        client: this.client,
        bootstrap: this.bootstrap,
        wiz,
        account,
        modelHeaderJson,
        filePath,
        signal,
        onWizRefreshed: (nextWiz) => {
          wiz = nextWiz;
          cleanupPreopenedChannel();
        },
      }),
    );
    if (offloadedPromptBuffer) {
      uploadPromises.push(
        uploadBuffer({
          client: this.client,
          bootstrap: this.bootstrap,
          wiz,
          account,
          modelHeaderJson,
          data: offloadedPromptBuffer.data,
          fileName: offloadedPromptBuffer.fileName,
          mimeType: "text/markdown",
          signal,
          onWizRefreshed: (nextWiz) => {
            wiz = nextWiz;
            cleanupPreopenedChannel();
          },
        }),
      );
    }
    const uploadStartedAt = performance.now();
    const uploadTask = uploadPromises.length > 0
      ? Promise.all(uploadPromises).then(
          (list) => {
            uploadElapsedMs = Math.round(performance.now() - uploadStartedAt);
            mark("upload", { count: list.length });
            return { ok: true as const, list };
          },
          (err) => {
            uploadElapsedMs = Math.round(performance.now() - uploadStartedAt);
            mark("upload", { count: uploadPromises.length, error: true });
            return { ok: false as const, err };
          },
        )
      : Promise.resolve<{ ok: true; list: UploadedAttachment[] }>({ ok: true, list: [] });
    const customAppTask = this.resolveCustomApp(account, wiz).then((app) => {
      mark("custom-app", { found: Boolean(app) });
      return app;
    });
    const onboardTask =
      taskMode && !this.isTaskOnboarded(account.id)
        ? onboardTaskMode({
            client: this.client,
            bootstrap: this.bootstrap,
            account,
            preferencesDone: false,
            wiz,
          })
            .then(() => {
              this.markTaskOnboarded(account.id);
              mark("task-onboard");
            })
            .catch((err) => {
              logStderr("gemini-http", `Task mode onboarding failed on ${account.id}: ${String(err)}`);
            })
        : Promise.resolve();
    // For first-time accounts (cache miss), await acceptTaskTerms (UVb0T) in parallel
    // with upload/customApp/onboard so Turn-1 never races ahead of terms acceptance.
    const termsTask =
      taskMode && wiz.termsToken && !this.isTaskTermsAccepted(account.id)
        ? (() => {
            const termsStartedAt = performance.now();
            return acceptTaskTerms({
              client: this.client,
              bootstrap: this.bootstrap,
              account,
              language: wiz.hl || "en",
              termsToken: wiz.termsToken,
              wiz,
            })
              .then(() => {
                this.markTaskTermsAccepted(account.id);
                mark("task-terms", { elapsed_ms: Math.round(performance.now() - termsStartedAt) });
              })
              .catch((err) => {
                logStderr("gemini-http", `Task terms acceptance failed on ${account.id}: ${String(err)}`);
              });
          })()
        : Promise.resolve();
    [customApp, uploadedAttachments] = await Promise.all([customAppTask, uploadTask, onboardTask, termsTask]);
    if (uploadElapsedMs > PREOPEN_STALE_MS && preopenedChannel) {
      logStderr(
        "gemini-http",
        `Upload took ${uploadElapsedMs}ms (>${PREOPEN_STALE_MS}ms); discarding stale preopened channel on ${account.id}`,
      );
      mark("preopen-discarded", { upload_ms: uploadElapsedMs });
      cleanupPreopenedChannel();
    }
    if (!uploadedAttachments.ok) {
      cleanupPreopenedChannel();
      if (signal.aborted) {
        return {
          text: "Turn cancelled.",
          accountId: account.id,
          accountTier: account.tier,
          status: "cancelled",
          driver: "http_utls",
        };
      }
      if (isUploadAuthError(uploadedAttachments.err)) {
        this.pool.markAuthFailed(account.id);
      }
      const msg = `Attachment upload failed on ${account.id}: ${String(uploadedAttachments.err)}`;
      return {
        text: msg,
        accountId: account.id,
        accountTier: account.tier,
        status: "error",
        driver: "http_utls",
        errorMessage: msg,
      };
    }
    attachments = uploadedAttachments.list;
    if (customApp) {
      composedPrompt = customMcpPromptPrefix(customApp.name, composedPrompt);
    }

    // Long-running Task turns must never be cut off by an absolute timer.
    // Requests run until the caller cancels (session/cancel) or the network returns.

    let accumulatedText = "";
    let latestTitle: string | null = null;
    let latestCursor: ConversationCursor | null = cursor;
    let seenModelHash: string | null = null;
    let seenModelName: string | null = null;
    let sawMcpActivity = false;
    const collectedMedia = new Map<string, DiscoveredMedia>();

    type RoundOutcome =
      | {
          ok: true;
          text: string;
          thought: string;
          title: string | null;
          cursor: ConversationCursor | null;
          modelHash: string | null;
          modelName: string | null;
          media: DiscoveredMedia[];
          needsConfirm?: boolean;
          confirmMessage?: string | null;
          confirmCard?: ConfirmCardInfo | null;
        }
      | {
          ok: false;
          result: PromptTurnResult;
          emittedAnswerText?: boolean;
          error?: unknown;
          transientRateLimit?: { reason: string; snap: CachedAccountQuota | null };
        };

    let transientRateLimitRetried = false;

    const runRound = async (roundOpts: {
      prompt: string;
      startCursor: ConversationCursor | null;
      roundAttachments: UploadedAttachment[];
      isRelay: boolean;
      inner49Override?: number;
    }): Promise<RoundOutcome> => {
      const reused = preopenedChannel;
      preopenedChannel = null;
      const requestId =
        reused?.requestId ??
        globalThis.crypto?.randomUUID?.().toUpperCase() ??
        `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      // Reuse the handshake started right after WIZ bootstrap on the first round,
      // or open a fresh channel overlapped with BotGuard for subsequent relay rounds.
      const channel =
        reused?.channel ??
        new ProcessSessionChannel(this.client, this.bootstrap, wiz, account, {
          modelHash,
          modelMode,
          thinkingLevel: session.thinkingLevel,
          requestId,
          taskMode,
          calibrationHeader,
          ...this.channelOptions,
        });
      const channelOpenPromise = reused?.openPromise ?? channel.open(signal);
      if (!reused) void channelOpenPromise.catch(() => {});
      let botguardToken: { response: string; salt: string } | null = null;
      try {
        if (consumePrefetchedBotguard) {
          consumePrefetchedBotguard = false;
          botguardToken = await prefetchedBotguard;
        } else {
          botguardToken = await this.botGuardSolver.getToken(undefined, signal);
        }
      } catch (err) {
        void channelOpenPromise.then(() => channel.terminate(), () => {}).catch(() => {});
        if (signal.aborted) {
          return {
            ok: false,
            result: {
              text: accumulatedText,
              accountId: account.id,
              accountTier: account.tier,
              status: "cancelled",
              driver: "http_utls",
              ...(roundOpts.isRelay ? { submittedToGemini: true } : {}),
              conversationUrl: latestCursor?.cid
                ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                : session.conversationUrl,
              cursorRid: latestCursor?.rid || null,
              cursorRcid: latestCursor?.rcid || null,
            },
          };
        }
        const msg = `BotGuard token generation failed: ${err instanceof Error ? err.message : String(err)}`;
        logStderr("gemini-http", msg);
        return {
          ok: false,
          result: {
            text: msg,
            accountId: account.id,
            accountTier: account.tier,
            status: "error",
            driver: "http_utls",
            errorMessage: msg,
          },
        };
      }
      mark("botguard");
      const inner = buildProcessSessionInner({
        prompt: roundOpts.prompt,
        language: wiz.hl || "en",
        cid: roundOpts.startCursor?.cid,
        rid: roundOpts.startCursor?.rid,
        rcid: roundOpts.startCursor?.rcid,
        customApp,
        taskMode,
        inner49Override: roundOpts.inner49Override,
        mode: session.interactionMode,
        thinkingLevel: session.thinkingLevel,
        modelMode,
        requestId,
        attachments: roundOpts.roundAttachments,
        botguardResponse: botguardToken?.response ?? null,
        botguardSalt: botguardToken?.salt ?? null,
      });

      let roundText = "";
      let roundThought = "";
      let roundTitle: string | null = null;
      let roundCursor: ConversationCursor | null = roundOpts.startCursor
        ? {
            cid: roundOpts.startCursor.cid,
            rid: roundOpts.startCursor.rid,
            rcid: roundOpts.startCursor.rcid,
          }
        : null;
      const activeHandle: ActiveRoundHandle = {
        account,
        channel,
        getCursor: () => roundCursor,
        startRid: roundOpts.startCursor?.rid || null,
        cancelSentForRid: null,
        cancelPromise: null,
        channelClosed: false,
        isCancelled: false,
      };
      let roundModelHash: string | null = null;
      let roundModelName: string | null = null;
      let limitNotice: string | null = null;
      let parseError: string | null = null;
      let sawActionCard = false;
      let sawCannedError: string | null = null;
      let bardCode: number | null = null;
      let bardErrorDetail: string | null = null;
      let statusError: { message: string; httpStatus?: number } | null = null;
      let hasEmittedAnswerText = false;
      let hasEmittedThought = false;
      let insertedSeparator = false;
      let notifiedCursorState = false;
      let abortStreamEarly = false;
      let channelOpened = false;
      let receivedCleanClose = false;
      const needsSeparator = roundOpts.isRelay && accumulatedText.length > 0;
      const roundMedia: DiscoveredMedia[] = [];
      let roundConfirmCard: ConfirmCardInfo | null = null;

      const combinedText = () =>
        accumulatedText && roundText ? `${accumulatedText}\n\n${roundText}` : accumulatedText || roundText;

      const consumeFrame = (frame: ParsedStreamFrame): boolean => {
        if (frame.title) roundTitle = frame.title;
        if (frame.modelHash) roundModelHash = frame.modelHash;
        if (frame.modelName) roundModelName = frame.modelName;
        if (frame.limitNotice) limitNotice = frame.limitNotice;
        if (frame.confirmCard) {
          roundConfirmCard = frame.confirmCard;
          parseError = frame.confirmCard.message;
        } else if (frame.confirmCardError) {
          parseError = frame.confirmCardError;
        }

        // Abort immediately on model mismatch before persisting slot or streaming downgraded text.
        if (
          isServedModelDowngrade({
            requestedHash: modelHash,
            requestedBadge: session.model.observedBadge,
            servedHash: roundModelHash,
            servedName: roundModelName,
          })
        ) {
          abortStreamEarly = true;
          return false;
        }

        let cleanFrameText: string | null = null;
        if (frame.text) {
          if (isActionCardContentUrl(frame.text)) {
            sawActionCard = true;
          } else {
            cleanFrameText = sanitizeGeminiMarkdown(frame.text);
            if (!hasEmittedAnswerText && isRateLimitText(cleanFrameText)) {
              roundText = cleanFrameText;
              abortStreamEarly = true;
              return false;
            }
          }
        }

        const prevCid = roundCursor?.cid ?? "";
        const prevRid = roundCursor?.rid ?? "";
        const prevRcid = roundCursor?.rcid ?? "";
        if (frame.controlToken) {
          roundCursor = {
            cid: frame.cid ?? roundCursor?.cid ?? "",
            rid: frame.rid ?? roundCursor?.rid ?? "",
            rcid: frame.rcid ?? roundCursor?.rcid ?? "",
            controlToken: frame.controlToken,
          };
        } else if (frame.cid || frame.rid || frame.rcid) {
          roundCursor = {
            cid: frame.cid ?? roundCursor?.cid ?? "",
            rid: frame.rid ?? roundCursor?.rid ?? "",
            rcid: frame.rcid ?? roundCursor?.rcid ?? "",
            controlToken: roundCursor?.controlToken,
          };
        }
        if (
          (signal.aborted || activeHandle.isCancelled) &&
          roundCursor?.cid &&
          roundCursor.rid &&
          roundCursor.rid !== activeHandle.startRid &&
          activeHandle.cancelSentForRid !== roundCursor.rid
        ) {
          void this.sendServerCancel(activeHandle);
        }
        if (
          !limitNotice &&
          roundCursor?.cid &&
          (!notifiedCursorState ||
            roundCursor.cid !== prevCid ||
            roundCursor.rid !== prevRid ||
            roundCursor.rcid !== prevRcid)
        ) {
          notifiedCursorState = true;
          const convUrl = conversationUrlFromCid(account.user_index, roundCursor.cid);
          session.assignedAccountId = account.id;
          session.conversationUrl = convUrl;
          const prevSlot = session.getSlot(account.id, session.interactionMode);
          session.setSlot({
            accountId: account.id,
            interactionMode: session.interactionMode,
            conversationUrl: convUrl,
            lastSyncedMessageId: prevSlot?.lastSyncedMessageId ?? 0,
            cursorRid: roundCursor.rid || prevSlot?.cursorRid || null,
            cursorRcid: roundCursor.rcid || prevSlot?.cursorRcid || null,
          });
          params.onStateChange?.();
        }

        // Do NOT emit params.onNotice for frame.mcpTool: our MCP server already emits
        // native ACP tool_call/tool_call_update cards, and emitting mid-stream notices
        // during processSession splits T3 Code's final assistant message inside the
        // collapsed work-log timeline.
        if (frame.mcpTool) sawMcpActivity = true;
        if (frame.mediaItems && frame.mediaItems.length > 0) {
          for (const item of frame.mediaItems) roundMedia.push(item);
        } else {
          for (const m of frame.mediaUrls) roundMedia.push({ url: m });
        }
        if (frame.thoughtText && frame.thoughtText !== roundThought) {
          // Ignore shorter prefix flickers so we never shrink roundThought and re-emit duplicates.
          if (!roundThought.startsWith(frame.thoughtText)) {
            const delta = computeStreamDelta(roundThought, frame.thoughtText);
            roundThought = frame.thoughtText;
            if (delta && !hasEmittedAnswerText && !signal.aborted) {
              if (!hasEmittedThought) {
                hasEmittedThought = true;
                mark("first-thought-frame");
              }
              params.onThought?.(delta);
            }
          }
        }
        if (cleanFrameText !== null) {
          const cleanText = cleanFrameText;
          if (!hasEmittedAnswerText) mark("first-frame");
          if (!hasEmittedAnswerText && isGeminiCannedErrorResponse(cleanText)) {
            sawCannedError = cleanText;
          } else if (cleanText !== roundText && !roundText.startsWith(cleanText)) {
            const delta = computeStreamDelta(roundText, cleanText);
            roundText = cleanText;
            if (delta && !signal.aborted) {
              hasEmittedAnswerText = true;
              if (needsSeparator && !insertedSeparator) {
                insertedSeparator = true;
                params.onChunk("\n\n");
              }
              params.onChunk(delta);
            }
          }
        }
        return true;
      };

      let requestSent = false;
      try {
        await channelOpenPromise;
        mark("channel-open");
        channelOpened = true;
        if (signal.aborted) {
          await channel.terminate().catch(() => {});
          throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
        }
        this.activeRounds.set(session.sessionId, activeHandle);
        const configMessage = [
          [
            [1, modelHash, wiz.hl || "en", requestId, [1]],
            0,
            null,
            null,
            null,
            null,
            null,
            [null, null, null, null, [inner, null, null, 1]],
          ],
        ];
        const inputMessage = [null, [1, null, null, null, null, null, null, null, [roundOpts.prompt]]];
        requestSent = true;
        await channel.send([configMessage, inputMessage], signal);
        mark("channel-send");

        let finished = false;
        await channel.readRecords(async (record: ChannelRecord) => {
          if (finished || abortStreamEarly) return false;
          if (record.kind === "bard_error") {
            bardCode = record.bardCode ?? null;
            bardErrorDetail = record.error ?? null;
            finished = true;
            return false;
          }
          if (record.kind === "status_error") {
            statusError = { message: record.error ?? "processSession status error", httpStatus: record.httpStatus };
            finished = true;
            return false;
          }
          if (record.kind === "end") {
            if (!record.payload) {
              receivedCleanClose = true;
              finished = true;
              return false;
            }
            if (jspbString(record.payload, 25) === CHANNEL_COMMITTED) {
              receivedCleanClose = true;
            }
            return;
          }
          if (record.kind === "payload" && record.payload) {
            if (jspbString(record.payload, 25) === CHANNEL_COMMITTED) {
              receivedCleanClose = true;
            }
            const keepGoing = consumeFrame(parseProcessSessionPayload(record.payload));
            if (!keepGoing) return false;
          }
        }, signal);
      } catch (err) {
        if (signal.aborted) {
          if (roundCursor?.cid) {
            this.cursors.set(cKey, roundCursor);
          }
          await this.sendServerCancel(activeHandle);
          return {
            ok: false,
            result: {
              text: combinedText(),
              accountId: account.id,
              accountTier: account.tier,
              status: "cancelled",
              driver: "http_utls",
              submittedToGemini: Boolean(roundOpts.isRelay || requestSent),
              conversationUrl: roundCursor?.cid
                ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                : session.conversationUrl,
              cursorRid: roundCursor?.rid || null,
              cursorRcid: roundCursor?.rcid || null,
            },
          };
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        logStderr("gemini-http", `processSession error on ${account.id}: ${errMsg}`);
        await channel.end().catch(() => {});
        await channel.terminate().catch(() => {});
        receivedCleanClose = true;
        if (/HTTP 429/.test(errMsg)) {
          const snap = await this.pool.captureAccountUsage(account, "rate_limit", "HTTP 429");
          const rem5h = snap?.fiveHourRemainingPct !== null && snap?.fiveHourRemainingPct !== undefined ? `${Math.round(snap.fiveHourRemainingPct)}% 5h` : "unknown 5h";
          const remWk = snap?.weeklyRemainingPct !== null && snap?.weeklyRemainingPct !== undefined ? `${Math.round(snap.weeklyRemainingPct)}% wk` : "unknown wk";
          const canRetrySameAccount = !transientRateLimitRetried && !hasEmittedAnswerText && hasRealQuotaRemaining(snap);
          if (canRetrySameAccount) {
            logStderr("gemini-http", `Transient HTTP 429 on ${account.id} (${rem5h}, ${remWk} left) — retrying once on same account`);
            return {
              ok: false,
              emittedAnswerText: false,
              transientRateLimit: { reason: "HTTP 429", snap },
              result: {
                text: combinedText() || `Account ${account.id} returned HTTP 429 rate limit.`,
                accountId: account.id,
                accountTier: account.tier,
                status: "rate_limited",
                driver: "http_utls",
                errorMessage: `Temporary rate limit on ${account.id} (HTTP 429, ${rem5h} left)`,
              },
            };
          }
          const cooldownKind = applyRateLimitCooldown(this.pool, account.id, snap);
          logStderr("gemini-http", `Rate limit (HTTP 429) on ${account.id} (${rem5h}, ${remWk} left; cooldown=${cooldownKind})`);
          const preserveProgress = hasEmittedAnswerText || roundOpts.isRelay;
          if (preserveProgress && roundCursor?.cid) {
            this.cursors.set(cKey, roundCursor);
          }
          return {
            ok: false,
            emittedAnswerText: hasEmittedAnswerText,
            result: {
              text: combinedText() || `Account ${account.id} returned HTTP 429 rate limit.`,
              accountId: account.id,
              accountTier: account.tier,
              status: "rate_limited",
              driver: "http_utls",
              errorMessage:
                cooldownKind === "short_transient"
                  ? `Temporary rate limit on ${account.id} (HTTP 429, ${rem5h} left)`
                  : `HTTP 429 on ${account.id}`,
              ...(preserveProgress
                ? {
                    submittedToGemini: true,
                    conversationUrl: roundCursor?.cid
                      ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                      : session.conversationUrl,
                    cursorRid: roundCursor?.rid || null,
                    cursorRcid: roundCursor?.rcid || null,
                  }
                : {}),
            },
          };
        }
        if (/HTTP (401|403)/.test(errMsg)) {
          this.bootstrap.invalidate(account);
          if (roundCursor?.cid) {
            this.cursors.set(cKey, roundCursor);
          }
          return {
            ok: false,
            emittedAnswerText: hasEmittedAnswerText,
            result: {
              text:
                combinedText() ||
                `Authentication rejected for ${account.id}. Run "gemini-web-acp import-cookies".`,
              accountId: account.id,
              accountTier: account.tier,
              status: "error",
              driver: "http_utls",
              errorMessage: errMsg,
              submittedToGemini: Boolean(roundOpts.isRelay || requestSent),
              conversationUrl: roundCursor?.cid
                ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                : session.conversationUrl,
              cursorRid: roundCursor?.rid || null,
              cursorRcid: roundCursor?.rcid || null,
            },
          };
        }
        if (roundCursor?.cid) {
          this.cursors.set(cKey, roundCursor);
        }
        return {
          ok: false,
          emittedAnswerText: hasEmittedAnswerText,
          error: err,
          result: {
            text: combinedText() || errMsg,
            accountId: account.id,
            accountTier: account.tier,
            status: "error",
            driver: "http_utls",
            errorMessage: errMsg,
            submittedToGemini: Boolean(roundOpts.isRelay || requestSent),
            conversationUrl: roundCursor?.cid
              ? conversationUrlFromCid(account.user_index, roundCursor.cid)
              : session.conversationUrl,
            cursorRid: roundCursor?.rid || null,
            cursorRcid: roundCursor?.rcid || null,
          },
        };
      } finally {
        if (this.activeRounds.get(session.sessionId) === activeHandle) {
          this.activeRounds.delete(session.sessionId);
        }
        if (channelOpened && !receivedCleanClose && !activeHandle.channelClosed) {
          activeHandle.channelClosed = true;
          await channel.terminate().catch(() => {});
        }
      }

      if (statusError) {
        const message = (statusError as { message: string }).message;
        const httpStatus = (statusError as { httpStatus?: number }).httpStatus;
        if (httpStatus === 401 || httpStatus === 403) this.bootstrap.invalidate(account);
        if (roundCursor?.cid) {
          this.cursors.set(cKey, roundCursor);
        }
        return {
          ok: false,
          emittedAnswerText: hasEmittedAnswerText,
          result: {
            text: combinedText() || message,
            accountId: account.id,
            accountTier: account.tier,
            status: httpStatus === 401 || httpStatus === 403 ? "error" : "schema_drift",
            driver: "http_utls",
            errorMessage: message,
            submittedToGemini: Boolean(roundOpts.isRelay || requestSent),
            conversationUrl: roundCursor?.cid
              ? conversationUrlFromCid(account.user_index, roundCursor.cid)
              : session.conversationUrl,
            cursorRid: roundCursor?.rid || null,
            cursorRcid: roundCursor?.rcid || null,
          },
        };
      }

      const needsConfirm = Boolean(parseError || sawActionCard);

      if (bardCode !== null) {
        const code = bardCode;
        if ([1030, 1036, 1037, 1068, 1095].includes(code)) {
          const snap = await this.pool.captureAccountUsage(account, "rate_limit", `Bard ${code}`);
          const rem5h = snap?.fiveHourRemainingPct !== null && snap?.fiveHourRemainingPct !== undefined ? `${Math.round(snap.fiveHourRemainingPct)}% 5h` : "unknown 5h";
          const remWk = snap?.weeklyRemainingPct !== null && snap?.weeklyRemainingPct !== undefined ? `${Math.round(snap.weeklyRemainingPct)}% wk` : "unknown wk";
          const canRetrySameAccount = !transientRateLimitRetried && !hasEmittedAnswerText && hasRealQuotaRemaining(snap);
          if (canRetrySameAccount) {
            logStderr("gemini-http", `Transient Bard error ${code} on ${account.id} (${rem5h}, ${remWk} left) — retrying once on same account`);
            return {
              ok: false,
              emittedAnswerText: false,
              transientRateLimit: { reason: `Bard ${code}`, snap },
              result: {
                text: combinedText() || `Account ${account.id} hit usage limit (${code}).`,
                accountId: account.id,
                accountTier: account.tier,
                status: "rate_limited",
                driver: "http_utls",
                errorMessage: `Temporary rate limit on ${account.id} (Bard ${code}, ${rem5h} left)`,
              },
            };
          }
          const cooldownKind = applyRateLimitCooldown(this.pool, account.id, snap);
          logStderr("gemini-http", `Rate limit (Bard ${code}) on ${account.id} (${rem5h}, ${remWk} left; cooldown=${cooldownKind})`);
          const preserveProgress = hasEmittedAnswerText || roundOpts.isRelay;
          if (preserveProgress && roundCursor?.cid) {
            this.cursors.set(cKey, roundCursor);
          }
          return {
            ok: false,
            emittedAnswerText: hasEmittedAnswerText,
            result: {
              text: combinedText() || `Account ${account.id} hit usage limit (${code}).`,
              accountId: account.id,
              accountTier: account.tier,
              status: "rate_limited",
              driver: "http_utls",
              ...(preserveProgress
                ? {
                    submittedToGemini: true,
                    conversationUrl: roundCursor?.cid
                      ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                      : session.conversationUrl,
                    cursorRid: roundCursor?.rid || null,
                    cursorRcid: roundCursor?.rcid || null,
                  }
                : {}),
              errorMessage:
                cooldownKind === "short_transient"
                  ? `Temporary rate limit on ${account.id} (Bard ${code}, ${rem5h} left)`
                  : `Usage limit on ${account.id} (${code})`,
            },
          };
        }
        if (code === 1033) {
          this.pool.markAuthFailed(account.id);
          return {
            ok: false,
            result: {
              text: "Gemini Web account failed trust verification (1033).",
              accountId: account.id,
              accountTier: account.tier,
              status: "error",
              driver: "http_utls",
              errorMessage: "Account trust verification failed (1033)",
            },
          };
        }
        if (code === 1097) {
          this.cursors.delete(cKey);
          latestCursor = null;
          session.conversationUrl = null;
          const expiredSlot = session.getSlot(account.id, session.interactionMode);
          if (expiredSlot) {
            expiredSlot.conversationUrl = "";
            expiredSlot.cursorRid = null;
            expiredSlot.cursorRcid = null;
          }
          params.onStateChange?.();
          return {
            ok: false,
            result: {
              text: "Gemini Web conversation expired (1097); retry starts a fresh conversation.",
              accountId: account.id,
              accountTier: account.tier,
              status: "error",
              driver: "http_utls",
              errorMessage: "Conversation expired (1097)",
            },
          };
        }
        if (code === 1061) {
          // Transient concurrent/rejected generation error — do not corrupt session cursor.
          logStderr(
            "gemini-http",
            `Bard error 1061 on ${account.id} (inner49=${roundOpts.inner49Override ?? (taskMode ? 40 : 0)}): ${bardErrorDetail ?? "no status detail"}`,
          );
          return {
            ok: false,
            emittedAnswerText: hasEmittedAnswerText,
            result: {
              text: combinedText() || `Gemini Web rejected generation on ${account.id} (Bard error 1061).`,
              accountId: account.id,
              accountTier: account.tier,
              status: "error",
              driver: "http_utls",
              errorMessage: "Bard error 1061",
            },
          };
        }
        const preserveProgress = hasEmittedAnswerText || roundOpts.isRelay;
        if (preserveProgress && roundCursor?.cid) {
          this.cursors.set(cKey, roundCursor);
        }
        return {
          ok: false,
          emittedAnswerText: hasEmittedAnswerText,
          result: {
            text: combinedText() || `Gemini Web returned error ${code}.`,
            accountId: account.id,
            accountTier: account.tier,
            status: code === 1052 ? "schema_drift" : "error",
            driver: "http_utls",
            errorMessage: `Bard error ${code}`,
            ...(preserveProgress
              ? {
                  submittedToGemini: true,
                  conversationUrl: roundCursor?.cid
                    ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                    : session.conversationUrl,
                  cursorRid: roundCursor?.rid || null,
                  cursorRcid: roundCursor?.rcid || null,
                }
              : {}),
          },
        };
      }

      if ((!hasEmittedAnswerText && isRateLimitText(roundText)) || limitNotice) {
        const noticeStr = limitNotice as string | null;
        const triggerDetail = noticeStr ? `notice: ${noticeStr.slice(0, 80)}` : "rate-limit text";
        const snap = await this.pool.captureAccountUsage(account, "rate_limit", triggerDetail);
        const rem5h = snap?.fiveHourRemainingPct !== null && snap?.fiveHourRemainingPct !== undefined ? `${Math.round(snap.fiveHourRemainingPct)}% 5h` : "unknown 5h";
        const remWk = snap?.weeklyRemainingPct !== null && snap?.weeklyRemainingPct !== undefined ? `${Math.round(snap.weeklyRemainingPct)}% wk` : "unknown wk";
        const canRetrySameAccount = !transientRateLimitRetried && !hasEmittedAnswerText && hasRealQuotaRemaining(snap);
        if (canRetrySameAccount) {
          logStderr("gemini-http", `Transient rate-limit response (${triggerDetail}) on ${account.id} (${rem5h}, ${remWk} left) — retrying once on same account`);
          return {
            ok: false,
            emittedAnswerText: false,
            transientRateLimit: { reason: triggerDetail, snap },
            result: {
              text: combinedText() || limitNotice || `Account ${account.id} hit usage limit.`,
              accountId: account.id,
              accountTier: account.tier,
              status: "rate_limited",
              driver: "http_utls",
              errorMessage: `Temporary rate limit on ${account.id} (${triggerDetail}, ${rem5h} left)`,
            },
          };
        }
        const cooldownKind = applyRateLimitCooldown(this.pool, account.id, snap);
        logStderr("gemini-http", `Rate limit (${triggerDetail}) on ${account.id} (${rem5h}, ${remWk} left; cooldown=${cooldownKind})`);
        const preserveProgress = hasEmittedAnswerText || roundOpts.isRelay;
        if (preserveProgress && roundCursor?.cid) {
          this.cursors.set(cKey, roundCursor);
        }
        return {
          ok: false,
          emittedAnswerText: hasEmittedAnswerText,
          result: {
            text: combinedText() || limitNotice || `Account ${account.id} hit usage limit.`,
            accountId: account.id,
            accountTier: account.tier,
            status: "rate_limited",
            driver: "http_utls",
            ...(preserveProgress
              ? {
                  submittedToGemini: true,
                  conversationUrl: roundCursor?.cid
                    ? conversationUrlFromCid(account.user_index, roundCursor.cid)
                    : session.conversationUrl,
                  cursorRid: roundCursor?.rid || null,
                  cursorRcid: roundCursor?.rcid || null,
                }
              : {}),
            errorMessage:
              cooldownKind === "short_transient"
                ? `Temporary rate limit on ${account.id} (${triggerDetail}, ${rem5h} left)`
                : `Usage limit on ${account.id}`,
          },
        };
      }

      if (
        isServedModelDowngrade({
          requestedHash: modelHash,
          requestedBadge: session.model.observedBadge,
          servedHash: roundModelHash,
          servedName: roundModelName,
        })
      ) {
        this.pool.markDowngraded(account.id);
        const msg = `Model mismatch: requested ${session.model.observedBadge} (${modelHash}), served ${roundModelName ?? "unknown"} (${roundModelHash}).`;
        return {
          ok: false,
          result: {
            text: combinedText() || msg,
            accountId: account.id,
            accountTier: account.tier,
            status: "error",
            driver: "http_utls",
            ...(roundOpts.isRelay ? { submittedToGemini: true } : {}),
            errorMessage: msg,
          },
        };
      }

      if (sawCannedError && !hasEmittedAnswerText) {
        if (roundCursor?.cid) {
          this.cursors.set(cKey, roundCursor);
        }
        return {
          ok: false,
          result: {
            text: combinedText(),
            accountId: account.id,
            accountTier: account.tier,
            status: "error",
            driver: "http_utls",
            submittedToGemini: true,
            errorMessage: `Gemini Web returned a backend error on ${account.id}: ${sawCannedError}`,
            conversationUrl: roundCursor?.cid
              ? conversationUrlFromCid(account.user_index, roundCursor.cid)
              : session.conversationUrl,
            cursorRid: roundCursor?.rid || null,
            cursorRcid: roundCursor?.rcid || null,
          },
        };
      }

      if (!needsConfirm && !roundOpts.isRelay && !roundText && !roundThought && !roundCursor?.cid) {
        return {
          ok: false,
          result: {
            text: "processSession returned no parseable content (possible schema drift).",
            accountId: account.id,
            accountTier: account.tier,
            status: "schema_drift",
            driver: "http_utls",
            errorMessage: "Zero parseable processSession payloads",
          },
        };
      }

      return {
        ok: true,
        text: roundText,
        thought: roundThought,
        title: roundTitle,
        cursor: roundCursor,
        modelHash: roundModelHash,
        modelName: roundModelName,
        media: roundMedia,
        needsConfirm,
        confirmMessage: parseError,
        confirmCard: roundConfirmCard,
      };
    };

    let round1Completed = false;
    const applyRoundSuccess = (outcome: Extract<RoundOutcome, { ok: true }>) => {
      round1Completed = true;
      if (outcome.cursor) latestCursor = outcome.cursor;
      if (outcome.title) latestTitle = outcome.title;
      if (outcome.modelHash) seenModelHash = outcome.modelHash;
      if (outcome.modelName) seenModelName = outcome.modelName;
      for (const m of outcome.media) {
        mergeDiscoveredMedia(collectedMedia, m);
      }
      accumulatedText =
        accumulatedText && outcome.text
          ? `${accumulatedText}\n\n${outcome.text}`
          : accumulatedText || outcome.text;
      if (latestCursor?.cid) {
        this.cursors.set(cKey, latestCursor);
      }
    };

    let autoConfirmCount = 0;
    let authRetried = false;
    let expiredChatRetried = false;
    let bard1061Retries = 0;
    const MAX_BARD_1061_RETRIES = 2;
    let socketRetried = false;
    const runRoundWithAutoConfirm = async (roundOpts: {
      prompt: string;
      startCursor: ConversationCursor | null;
      roundAttachments: UploadedAttachment[];
      isRelay: boolean;
      inner49Override?: number;
    }): Promise<(PromptTurnResult & { nonRetryable?: boolean }) | null> => {
      let currentOpts = roundOpts;
      const withFollowUpFlag = (
        res: PromptTurnResult,
        emittedAnswerText = false,
      ): PromptTurnResult & { nonRetryable?: boolean } => {
        if (!round1Completed && !currentOpts.isRelay && !emittedAnswerText) return res;
        const resolvedUrl =
          res.conversationUrl ??
          (latestCursor?.cid ? conversationUrlFromCid(account.user_index, latestCursor.cid) : session.conversationUrl);
        return {
          ...res,
          nonRetryable: true,
          submittedToGemini: true,
          conversationUrl: resolvedUrl,
          cursorRid: res.cursorRid || latestCursor?.rid || null,
          cursorRcid: res.cursorRcid || latestCursor?.rcid || null,
        };
      };
      while (true) {
        const outcome = await runRound(currentOpts);
        if (!outcome.ok) {
          const errStr = `${outcome.result.errorMessage ?? ""} ${outcome.result.text ?? ""}`;
          // On 401/403 or signed-out status 16, rotate cookies + refresh WIZ once on the same pinned account.
          if (
            !authRetried &&
            !signal.aborted &&
            !outcome.emittedAnswerText &&
            /HTTP (?:401|403)|signed out \(status 16\)|Authentication rejected/i.test(errStr)
          ) {
            authRetried = true;
            logStderr("gemini-http", `Auth error on ${account.id} — rotating cookies and refreshing WIZ tokens once`);
            try {
              await this.client.rotateCookies(account.profile);
            } catch {
              // best effort
            }
            this.appCache.delete(account.id);
            this.bootstrap.invalidate(account);
            try {
              wiz = await this.bootstrap.get(account, true);
              continue;
            } catch (refreshErr) {
              this.pool.markAuthFailed(account.id);
              const refreshMsg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
              return withFollowUpFlag({
                text: refreshMsg,
                accountId: account.id,
                accountTier: account.tier,
                status: "error",
                driver: "http_utls",
                ...(currentOpts.isRelay ? { submittedToGemini: true } : {}),
                conversationUrl: latestCursor?.cid
                  ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                  : session.conversationUrl,
                cursorRid: latestCursor?.rid || null,
                cursorRcid: latestCursor?.rcid || null,
                errorMessage: refreshMsg,
              });
            }
          }
          if (/HTTP (?:401|403)|signed out \(status 16\)|Authentication rejected/i.test(errStr)) {
            this.pool.markAuthFailed(account.id);
          }

          // On pre-send transient socket errors (before any frames were sent/yielded), retry once after 150ms.
          if (
            !socketRetried &&
            !signal.aborted &&
            !outcome.emittedAnswerText &&
            !outcome.result.submittedToGemini &&
            isTransientSocketError(outcome.error ?? outcome.result.errorMessage)
          ) {
            socketRetried = true;
            logStderr("gemini-http", `Transient socket error on ${account.id} before send — retrying once`);
            const slept = await sleepWithAbort(150, signal);
            if (!slept) {
              return withFollowUpFlag({
                text: accumulatedText,
                accountId: account.id,
                accountTier: account.tier,
                status: "cancelled",
                driver: "http_utls",
                conversationUrl: latestCursor?.cid
                  ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                  : session.conversationUrl,
                cursorRid: latestCursor?.rid || null,
                cursorRcid: latestCursor?.rcid || null,
              });
            }
            continue;
          }

          // On transient rate-limit (429 / Bard 1030/1036/1037/1068/1095 / notice) when jSf9Qc confirms
          // plenty of remaining quota (>5% on both windows), retry ONCE on the same pinned account after
          // a short backoff to preserve warm KV-cache and avoid unnecessary failover.
          if (outcome.transientRateLimit && !transientRateLimitRetried && !signal.aborted && !outcome.emittedAnswerText) {
            transientRateLimitRetried = true;
            const delayMs = this.channelOptions.retryTransientRateLimitDelayMs ?? DEFAULT_RETRY_TRANSIENT_RATE_LIMIT_DELAY_MS;
            const slept = await sleepWithAbort(delayMs, signal);
            if (!slept) {
              return withFollowUpFlag({
                text: accumulatedText,
                accountId: account.id,
                accountTier: account.tier,
                status: "cancelled",
                driver: "http_utls",
                conversationUrl: latestCursor?.cid
                  ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                  : session.conversationUrl,
                cursorRid: latestCursor?.rid || null,
                cursorRcid: latestCursor?.rcid || null,
              });
            }
            continue;
          }

          // On Bard error 1061 (typically stale __Secure-1PSIDTS rotated by Ardia, or inner[49]=40 rejection):
          // retry 1 syncs fresh cookies from Ardia + refreshes WIZ while staying in Task mode;
          // retry 2 falls back inner[49] to 0 on taskMode as a last resort. Never corrupt the session cursor.
          if (bard1061Retries < MAX_BARD_1061_RETRIES && !signal.aborted && !outcome.emittedAnswerText && /Bard error 1061/i.test(errStr)) {
            const delayMs = (this.channelOptions.retry1061DelayMs ?? DEFAULT_RETRY_1061_DELAY_MS) * (1 + bard1061Retries);
            bard1061Retries += 1;
            let syncedCookies = false;
            if (bard1061Retries === 1) {
              try {
                const rot = await this.client.rotateCookies(account.profile, { syncArdia: true });
                syncedCookies = rot.updated > 0;
              } catch {
                // Best effort; WIZ refresh below still runs.
              }
              try {
                this.bootstrap.invalidate(account);
                wiz = await this.bootstrap.get(account, true);
              } catch {
                // Keep existing wiz and let the retry proceed or fail over.
              }
            }
            const useSlotFallback = taskMode && bard1061Retries === 2 && currentOpts.inner49Override !== 0;
            if (useSlotFallback) {
              currentOpts = { ...currentOpts, inner49Override: 0 };
            }
            logStderr(
              "gemini-http",
              `Bard error 1061 on ${account.id} — retry ${bard1061Retries}/${MAX_BARD_1061_RETRIES} after ${delayMs}ms${bard1061Retries === 1 ? (syncedCookies ? " (synced Ardia cookies + refreshed WIZ)" : " (refreshed WIZ)") : useSlotFallback ? " (inner[49]=0 fallback)" : ""}`,
            );
            const slept = await sleepWithAbort(delayMs, signal);
            if (!slept) {
              return withFollowUpFlag({
                text: accumulatedText,
                accountId: account.id,
                accountTier: account.tier,
                status: "cancelled",
                driver: "http_utls",
                ...(currentOpts.isRelay ? { submittedToGemini: true } : {}),
                conversationUrl: latestCursor?.cid
                  ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                  : session.conversationUrl,
                cursorRid: latestCursor?.rid || null,
                cursorRcid: latestCursor?.rcid || null,
              });
            }
            continue;
          }

          // On 1097 (expired conversation) when resuming an existing cursor, start a fresh chat
          // on the same account with a context handoff instead of failing the turn.
          if (
            !expiredChatRetried &&
            !round1Completed &&
            !currentOpts.isRelay &&
            !signal.aborted &&
            currentOpts.startCursor?.cid &&
            /Conversation expired \(1097\)/i.test(errStr)
          ) {
            expiredChatRetried = true;
            logStderr("gemini-http", `Conversation expired (1097) on ${account.id} — starting fresh chat with handoff`);
            let recoveryHandoff: string | null = null;
            if (params.getHandoffContext) {
              const history = params.getHandoffContext();
              if (history.length > 0) {
                recoveryHandoff = buildContextHandoffBlock({
                  reason: "account_failover",
                  cwd: session.cwd,
                  title: session.title,
                  fromMode: session.interactionMode,
                  toMode: session.interactionMode,
                  fromAccount: account.id,
                  toAccount: account.id,
                  history,
                });
              }
            }
            let freshPrompt = buildDevmodePrompt({
              mention: this.config.mcp.devmode_app_mention,
              sessionId: session.sessionId,
              mode: session.interactionMode,
              thinkingLevel: session.thinkingLevel,
              userPrompt: params.promptText,
              includeSystemHeader: true,
              includeTaskGuardrail: this.config.gemini_http.task_mode_system_guardrail,
              systemContext: params.systemContext ?? params.getSystemContext?.(),
              handoffBlock: recoveryHandoff,
            });
            let recoveryAttachments = currentOpts.roundAttachments;
            if (freshPrompt.length > MAX_INLINE_PROMPT_CHARS) {
              const offloaded = buildOffloadedPromptBuffer(freshPrompt, params.promptText);
              if (offloaded) {
                logStderr(
                  "gemini-http",
                  `Offloaded oversized 1097 recovery prompt (${freshPrompt.length} chars) to in-memory attachment ${offloaded.fileName}`,
                );
                try {
                  const uploadedOffload = await uploadBuffer({
                    client: this.client,
                    bootstrap: this.bootstrap,
                    wiz,
                    account,
                    modelHeaderJson: this.modelHeaderJson(account, session, wiz),
                    data: offloaded.data,
                    fileName: offloaded.fileName,
                    mimeType: "text/markdown",
                    signal,
                    onWizRefreshed: (nextWiz) => {
                      wiz = nextWiz;
                      cleanupPreopenedChannel();
                    },
                  });
                  freshPrompt = offloaded.inlinePrompt;
                  recoveryAttachments = [...currentOpts.roundAttachments.slice(0, 9), uploadedOffload];
                } catch (offloadErr) {
                  if (signal.aborted) {
                    return withFollowUpFlag({
                      text: accumulatedText || "Turn cancelled.",
                      accountId: account.id,
                      accountTier: account.tier,
                      status: "cancelled",
                      driver: "http_utls",
                    });
                  }
                  if (isUploadAuthError(offloadErr)) {
                    this.pool.markAuthFailed(account.id);
                  }
                  const msg = `Attachment upload failed on ${account.id}: ${String(offloadErr)}`;
                  return withFollowUpFlag({
                    text: msg,
                    accountId: account.id,
                    accountTier: account.tier,
                    status: "error",
                    driver: "http_utls",
                    errorMessage: msg,
                  });
                }
              }
            }
            if (customApp) {
              freshPrompt = customMcpPromptPrefix(customApp.name, freshPrompt);
            }
            latestCursor = null;
            currentOpts = {
              ...currentOpts,
              prompt: freshPrompt,
              startCursor: null,
              roundAttachments: recoveryAttachments,
            };
            continue;
          }

          return withFollowUpFlag(outcome.result, Boolean(outcome.emittedAnswerText));
        }
        applyRoundSuccess(outcome);
        if (!outcome.needsConfirm) return null;
        const confirmCard = outcome.confirmCard ?? null;
        const isCustomMcpCard = !confirmCard || confirmCard.kind === "mcp";
        const confirmErr = outcome.confirmMessage || "Gemini Web requires confirming a custom app action.";
        if (
          isCustomMcpCard &&
          this.config.gemini_http.auto_allow_devmode_tools &&
          latestCursor?.cid &&
          autoConfirmCount < MAX_AUTO_CONFIRMS &&
          !signal.aborted
        ) {
          autoConfirmCount += 1;
          logStderr(
            "gemini-http",
            `Auto-confirming Gemini Web custom app card (attempt ${autoConfirmCount}/${MAX_AUTO_CONFIRMS}) on ${account.id}`,
          );
          currentOpts = {
            prompt: "Allow",
            startCursor: latestCursor,
            roundAttachments: [],
            isRelay: true,
          };
          continue;
        }
        const convUrl = latestCursor?.cid
          ? conversationUrlFromCid(account.user_index, latestCursor.cid)
          : session.conversationUrl;
        const actionHint = !isCustomMcpCard
          ? [
              confirmErr,
              confirmCard?.authUrl ? `Authorization URL: ${confirmCard.authUrl}` : null,
              convUrl ? `Review or approve in Gemini Web: ${convUrl}` : null,
            ]
              .filter(Boolean)
              .join("\n")
          : confirmErr;
        return withFollowUpFlag({
          text: actionHint,
          accountId: account.id,
          accountTier: account.tier,
          status: "error",
          driver: "http_utls",
          submittedToGemini: true,
          conversationUrl: convUrl,
          cursorRid: latestCursor?.rid || null,
          cursorRcid: latestCursor?.rcid || null,
          errorMessage: confirmErr,
        });
      }
    };

    const drainAndUnlinkToolImages = () => {
      const queued = session.drainToolImages();
      for (const img of queued) {
        try {
          unlinkSync(img.path);
        } catch {
          // Ignore temp cleanup errors.
        }
      }
    };

    const firstFailure = await runRoundWithAutoConfirm({
      prompt: composedPrompt,
      startCursor: latestCursor,
      roundAttachments: attachments,
      isRelay: false,
    });
    if (firstFailure) {
      drainAndUnlinkToolImages();
      return firstFailure;
    }

    const cancelledResult = (): PromptTurnResult => ({
      text: accumulatedText,
      accountId: account.id,
      accountTier: account.tier,
      status: "cancelled",
      driver: "http_utls",
      submittedToGemini: true,
      conversationUrl: latestCursor?.cid
        ? conversationUrlFromCid(account.user_index, latestCursor.cid)
        : session.conversationUrl,
      cursorRid: latestCursor?.rid || null,
      cursorRcid: latestCursor?.rcid || null,
    });

    const setVisualRelaysRemaining = (remaining: number) => {
      (session as { setVisualRelaysRemaining?: (n: number) => void }).setVisualRelaysRemaining?.(remaining);
    };

    const runVisualRelays = async (): Promise<(PromptTurnResult & { nonRetryable?: boolean }) | null> => {
      for (let relayRound = 0; relayRound < MAX_VISUAL_RELAYS; relayRound += 1) {
      if (signal.aborted) {
        drainAndUnlinkToolImages();
        return cancelledResult();
      }
      if (!latestCursor?.cid) {
        drainAndUnlinkToolImages();
        break;
      }
      const drained = session.drainToolImages();
      if (drained.length === 0) break;
      // This round consumes one relay slot; tools invoked during the final round see 0 remaining
      // so mcp/server.ts emits the budget-exhausted notice instead of stranding a waiting stub.
      setVisualRelaysRemaining(MAX_VISUAL_RELAYS - (relayRound + 1));

      try {
        const existing = drained.filter((img) => existsSync(img.path));
        if (existing.length === 0) break;

        params.onNotice({
          severity: "info",
          title: `Relaying ${existing.length} tool image(s) visually...`,
        });

        // Overlap the relay round's processSession handshake with image upload(s) to cut relay latency.
        cleanupPreopenedChannel();
        preopenedChannel = startPreopenChannel();
        const relayUploadStartedAt = performance.now();

        const settled = await Promise.allSettled(
          existing.slice(0, 10).map((img) =>
            uploadPath({
              client: this.client,
              bootstrap: this.bootstrap,
              wiz,
              account,
              modelHeaderJson: this.modelHeaderJson(account, session, wiz),
              filePath: img.path,
              signal,
              onWizRefreshed: (nextWiz) => {
                wiz = nextWiz;
                cleanupPreopenedChannel();
              },
            }),
          ),
        );
        const relayUploadElapsedMs = Math.round(performance.now() - relayUploadStartedAt);
        if (relayUploadElapsedMs > PREOPEN_STALE_MS && preopenedChannel) {
          cleanupPreopenedChannel();
        }
        if (signal.aborted) {
          cleanupPreopenedChannel();
          drainAndUnlinkToolImages();
          return cancelledResult();
        }
        const uploaded: UploadedAttachment[] = [];
        let firstAuthErr: unknown = null;
        let firstNonAuthErr: unknown = null;
        for (const item of settled) {
          if (item.status === "fulfilled") {
            uploaded.push(item.value);
          } else {
            logStderr("gemini-http", `Tool image relay upload failed on ${account.id}: ${String(item.reason)}`);
            if (!firstAuthErr && isUploadAuthError(item.reason)) {
              firstAuthErr = item.reason;
            } else if (!firstNonAuthErr) {
              firstNonAuthErr = item.reason;
            }
          }
        }
        const toolNames = [...new Set(existing.map((img) => img.toolName).filter(Boolean))].join(", ") || "tool";
        if (uploaded.length === 0) {
          if (firstAuthErr) {
            this.pool.markAuthFailed(account.id);
            drainAndUnlinkToolImages();
            const msg = `Tool image relay upload auth failed on ${account.id}: ${String(firstAuthErr)}`;
            return {
              text: msg,
              accountId: account.id,
              accountTier: account.tier,
              status: "error",
              driver: "http_utls",
              submittedToGemini: true,
              nonRetryable: true,
              conversationUrl: latestCursor?.cid
                ? conversationUrlFromCid(account.user_index, latestCursor.cid)
                : session.conversationUrl,
              cursorRid: latestCursor?.rid || null,
              cursorRcid: latestCursor?.rcid || null,
              errorMessage: msg,
            };
          }
          const errDetail = firstNonAuthErr instanceof Error
            ? firstNonAuthErr.message
            : String(firstNonAuthErr ?? "unknown upload error");
          let recoveryPrompt =
            `[acp_session_id=${session.sessionId}]\n\n` +
            `Visual image relay upload failed for ${toolNames}: ${errDetail}. ` +
            `The image(s) could not be attached. Finish answering the user's request directly without waiting for the attached image, and briefly note that visual inspection was unavailable.`;
          if (customApp) {
            recoveryPrompt = customMcpPromptPrefix(customApp.name, recoveryPrompt);
          }
          const recoveryFailure = await runRoundWithAutoConfirm({
            prompt: recoveryPrompt,
            startCursor: latestCursor,
            roundAttachments: [],
            isRelay: true,
          });
          if (recoveryFailure) {
            drainAndUnlinkToolImages();
            return { ...recoveryFailure, nonRetryable: true };
          }
          break;
        }

        let relayPrompt =
          `[acp_session_id=${session.sessionId}]\n\n` +
          `The ${uploaded.length} tool-returned image(s) from ${toolNames} are now attached visually. ` +
          `Inspect the attached image(s) and finish answering the user's request.`;
        if (customApp) {
          relayPrompt = customMcpPromptPrefix(customApp.name, relayPrompt);
        }

        const relayFailure = await runRoundWithAutoConfirm({
          prompt: relayPrompt,
          startCursor: latestCursor,
          roundAttachments: uploaded,
          isRelay: true,
        });
        if (relayFailure) {
          drainAndUnlinkToolImages();
          return { ...relayFailure, nonRetryable: true };
        }
        } finally {
          cleanupPreopenedChannel();
          for (const img of drained) {
            try {
              unlinkSync(img.path);
            } catch {
              // Ignore temp cleanup errors.
            }
          }
        }
      }
      return null;
    };

    const initialRelayResult = await runVisualRelays();
    if (initialRelayResult) return initialRelayResult;

    // Google's WebChannel transport (`processSession` SID) closes after ~14.7m (~880s)
    // with `["close"]` even while the Gemini Task backend keeps executing MCP tools
    // asynchronously on Google's servers.
    //
    // Root-cause fix:
    // 1. NEVER end the turn (and reject live MCP calls) while Gemini is still invoking tools.
    //    Keep the MCP session active, wait for tool activity to quiesce, and poll `hNvQHb`
    //    to recover the completed final answer directly from Google's backend.
    // 2. Only if the backend task truly stops without writing a final reply do we send an
    //    automatic continuation prompt on the same cursor — with no arbitrary round cap
    //    (Infinity by default) and a 2-round no-progress circuit breaker.
    const preTurnRid = cursor?.rid || null;
    const preTurnRcid = cursor?.rcid || null;
    const detachedPollIntervalMs = this.channelOptions.detachedPollIntervalMs ?? 5_000;
    const detachedMcpQuiesceMs = this.channelOptions.detachedMcpQuiesceMs ?? 60_000;

    const tryRecoverFromConversationRead = async (
      roundBaselineRid: string | null,
      roundBaselineRcid: string | null,
    ): Promise<boolean> => {
      if (!latestCursor?.cid) return false;
      const latest = await fetchConversationLatestTurn({
        client: this.client,
        bootstrap: this.bootstrap,
        account,
        cid: latestCursor.cid,
        wiz,
      });
      if (!latest || !latest.text.trim()) return false;
      const matchesCurrentRound =
        (Boolean(latestCursor.rid) && latest.rid === latestCursor.rid && latest.rid !== roundBaselineRid) ||
        (Boolean(latest.rid) &&
          latest.rid !== roundBaselineRid &&
          Boolean(latest.rcid) &&
          latest.rcid !== roundBaselineRcid);
      if (!matchesCurrentRound) return false;
      latestCursor = {
        cid: latest.cid || latestCursor.cid,
        rid: latest.rid || latestCursor.rid,
        rcid: latest.rcid || latestCursor.rcid,
      };
      const sanitized = sanitizeGeminiMarkdown(latest.text);
      if (!sanitized.trim()) return false;
      accumulatedText = sanitized;
      params.onChunk(sanitized);
      perfLog("turn_detached_recovered", {
        session_id: session.sessionId,
        account_id: account.id,
        elapsed_ms: Math.round(performance.now() - turnStartedAt),
        text_chars: sanitized.length,
        mcp_calls: session.getMcpCallCount(),
      });
      logStderr(
        "gemini-http",
        `Recovered detached backend reply via hNvQHb on ${account.id} (${sanitized.length} chars, mcpCalls=${session.getMcpCallCount()})`,
      );
      return true;
    };

    const waitForDetachedBackendTask = async (
      roundBaselineRid: string | null,
      roundBaselineRcid: string | null,
    ): Promise<void> => {
      if (signal.aborted || accumulatedText.trim().length > 0 || !latestCursor?.cid) return;
      // Quick immediate check in case the backend already committed the final text right as the WebChannel closed.
      if (await tryRecoverFromConversationRead(roundBaselineRid, roundBaselineRcid)) return;

      const isBackendStillCallingMcp = () => {
        if (session.getInFlightToolCalls() > 0) return true;
        const lastAt = session.getLastToolActivityAt();
        return lastAt > 0 && Date.now() - lastAt < detachedMcpQuiesceMs;
      };
      if (!isBackendStillCallingMcp()) return;

      const elapsedSec = Math.round((performance.now() - turnStartedAt) / 1000);
      logStderr(
        "gemini-http",
        `WebChannel closed on ${account.id} after ${elapsedSec}s while MCP is active (inFlight=${session.getInFlightToolCalls()}, mcpCalls=${session.getMcpCallCount()}) — keeping MCP session alive and polling hNvQHb`,
      );
      perfLog("turn_detached_watch_start", {
        session_id: session.sessionId,
        account_id: account.id,
        elapsed_ms: Math.round(performance.now() - turnStartedAt),
        in_flight_tools: session.getInFlightToolCalls(),
        mcp_calls: session.getMcpCallCount(),
      });
      params.onNotice({
        severity: "info",
        title: `Gemini Web stream closed after ${elapsedSec}s while task is still running — keeping MCP active and watching for completion...`,
      });

      while (!signal.aborted) {
        const waited = await sleepWithAbort(detachedPollIntervalMs, signal);
        if (!waited || signal.aborted) return;
        if (await tryRecoverFromConversationRead(roundBaselineRid, roundBaselineRcid)) return;
        if (!isBackendStillCallingMcp()) {
          // One final read after MCP goes quiet before falling through to auto-continue.
          await tryRecoverFromConversationRead(roundBaselineRid, roundBaselineRcid);
          return;
        }
      }
    };

    const maxAutoContinuations = this.channelOptions.maxAutoContinuations ?? Number.POSITIVE_INFINITY;
    const maxConsecutiveIdleContinuations = 2;
    let autoContinuations = 0;
    let consecutiveIdleContinuations = 0;
    const hadActiveWork = () =>
      sawMcpActivity ||
      session.getMcpCallCount() > 0 ||
      session.getInFlightToolCalls() > 0 ||
      session.getLastToolActivityAt() > 0 ||
      (session.getRoundStep() ?? 0) > 0 ||
      performance.now() - turnStartedAt >= 300_000;

    if (!signal.aborted && accumulatedText.trim().length === 0 && latestCursor?.cid && hadActiveWork()) {
      await waitForDetachedBackendTask(preTurnRid, preTurnRcid);
      if (signal.aborted) {
        await this.discoverAndCancelRid({
          account,
          cid: latestCursor.cid,
          startRid: preTurnRid,
          knownRid: latestCursor.rid || null,
          controlToken: latestCursor.controlToken,
          alreadySentRid: null,
        });
        drainAndUnlinkToolImages();
        return {
          text: accumulatedText,
          accountId: account.id,
          accountTier: account.tier,
          status: "cancelled",
          driver: "http_utls",
          submittedToGemini: true,
          conversationUrl: conversationUrlFromCid(account.user_index, latestCursor.cid),
          cursorRid: latestCursor.rid || null,
          cursorRcid: latestCursor.rcid || null,
        };
      }
      const detachedRelayResult = await runVisualRelays();
      if (detachedRelayResult) return detachedRelayResult;
    }

    while (
      !signal.aborted &&
      accumulatedText.trim().length === 0 &&
      latestCursor?.cid &&
      hadActiveWork() &&
      autoContinuations < maxAutoContinuations &&
      consecutiveIdleContinuations < maxConsecutiveIdleContinuations
    ) {
      autoContinuations += 1;
      const mcpCallsBefore = session.getMcpCallCount();
      const roundStepBefore = session.getRoundStep() ?? 0;
      const roundBaselineRid = latestCursor?.rid || null;
      const roundBaselineRcid = latestCursor?.rcid || null;
      const elapsedSec = Math.round((performance.now() - turnStartedAt) / 1000);
      const attemptLabel = Number.isFinite(maxAutoContinuations)
        ? `${autoContinuations}/${maxAutoContinuations}`
        : `#${autoContinuations}`;
      logStderr(
        "gemini-http",
        `Empty-text stream end on ${account.id} after ${elapsedSec}s (mcpCalls=${mcpCallsBefore}, roundStep=${roundStepBefore}) — auto-continuing (${attemptLabel})`,
      );
      perfLog("turn_auto_continue", {
        session_id: session.sessionId,
        account_id: account.id,
        attempt: autoContinuations,
        max_attempts: Number.isFinite(maxAutoContinuations) ? maxAutoContinuations : null,
        elapsed_ms: Math.round(performance.now() - turnStartedAt),
        mcp_calls: mcpCallsBefore,
      });
      params.onNotice({
        severity: "info",
        title: `Gemini Web stream ended after ${elapsedSec}s without a final reply — auto-continuing (${attemptLabel})...`,
      });
      let continuePrompt =
        `[acp_session_id=${session.sessionId}]\n\n` +
        `Your previous Gemini Web stream ended before you sent your final reply. ` +
        `Continue seamlessly from your last completed step without repeating finished work, complete all remaining tasks, and provide your final response.`;
      if (customApp) {
        continuePrompt = customMcpPromptPrefix(customApp.name, continuePrompt);
      }
      const contFailure = await runRoundWithAutoConfirm({
        prompt: continuePrompt,
        startCursor: latestCursor,
        roundAttachments: [],
        isRelay: true,
      });
      if (contFailure) {
        drainAndUnlinkToolImages();
        const canFailover =
          accumulatedText.trim().length === 0 &&
          (contFailure.status === "rate_limited" || contFailure.status === "downgraded");
        return { ...contFailure, nonRetryable: !canFailover };
      }
      const contRelayResult = await runVisualRelays();
      if (contRelayResult) return contRelayResult;
      if (!signal.aborted && accumulatedText.trim().length === 0 && latestCursor?.cid) {
        await waitForDetachedBackendTask(roundBaselineRid, roundBaselineRcid);
        if (signal.aborted) {
          await this.discoverAndCancelRid({
            account,
            cid: latestCursor.cid,
            startRid: roundBaselineRid,
            knownRid: latestCursor.rid || null,
            controlToken: latestCursor.controlToken,
            alreadySentRid: null,
          });
          drainAndUnlinkToolImages();
          return {
            text: accumulatedText,
            accountId: account.id,
            accountTier: account.tier,
            status: "cancelled",
            driver: "http_utls",
            submittedToGemini: true,
            conversationUrl: conversationUrlFromCid(account.user_index, latestCursor.cid),
            cursorRid: latestCursor.rid || null,
            cursorRcid: latestCursor.rcid || null,
          };
        }
        const postDetachedRelay = await runVisualRelays();
        if (postDetachedRelay) return postDetachedRelay;
      }
      const madeProgress =
        accumulatedText.trim().length > 0 ||
        session.getMcpCallCount() > mcpCallsBefore ||
        (session.getRoundStep() ?? 0) > roundStepBefore;
      consecutiveIdleContinuations = madeProgress ? 0 : consecutiveIdleContinuations + 1;
    }

    if (
      !signal.aborted &&
      accumulatedText.trim().length === 0 &&
      (autoContinuations >= maxAutoContinuations ||
        consecutiveIdleContinuations >= maxConsecutiveIdleContinuations) &&
      maxAutoContinuations > 0 &&
      hadActiveWork()
    ) {
      const reason =
        consecutiveIdleContinuations >= maxConsecutiveIdleContinuations
          ? `${consecutiveIdleContinuations} consecutive auto-continuations made no progress`
          : `${autoContinuations} auto-continuations reached limit`;
      const msg = `Gemini Web ended without a final reply (${reason}). Send "continue" to resume.`;
      params.onNotice({ severity: "warning", title: msg });
      drainAndUnlinkToolImages();
      return {
        text: msg,
        accountId: account.id,
        accountTier: account.tier,
        status: "error",
        driver: "http_utls",
        submittedToGemini: true,
        nonRetryable: true,
        conversationUrl: latestCursor?.cid
          ? conversationUrlFromCid(account.user_index, latestCursor.cid)
          : session.conversationUrl,
        cursorRid: latestCursor?.rid || null,
        cursorRcid: latestCursor?.rcid || null,
        errorMessage: msg,
      };
    }

    drainAndUnlinkToolImages();
    if (signal.aborted) {
      return cancelledResult();
    }

    const activeRoundStep = session.getRoundStep() ?? 0;
    const isHeavyTurn =
      activeRoundStep >= 4 ||
      params.promptText.length + accumulatedText.length >= 200_000;
    const shouldCapturePostTurnQuota =
      this.config.telemetry.capture_usage_on_session_end ||
      Boolean(params.switchedAccount) ||
      isHeavyTurn;

    if (shouldCapturePostTurnQuota) {
      const endUsageStartedAt = performance.now();
      const turnUuid = params.turnUuid;
      const reason = params.switchedAccount
        ? "account_failover"
        : isHeavyTurn && !this.config.telemetry.capture_usage_on_session_end
          ? "heavy_turn"
          : "session_end";
      void this.pool
        .captureAccountUsage(account, reason)
        .then((endSnap) => {
          if (endSnap && turnUuid && this.telemetry) {
            const d5 =
              typeof endSnap.fiveHourUsedPct === "number" && typeof startQuota5h === "number"
                ? Math.max(0, Number((endSnap.fiveHourUsedPct - startQuota5h).toFixed(2)))
                : null;
            const dw =
              typeof endSnap.weeklyUsedPct === "number" && typeof startQuotaWeekly === "number"
                ? Math.max(0, Number((endSnap.weeklyUsedPct - startQuotaWeekly).toFixed(2)))
                : null;
            if (d5 !== null || dw !== null) {
              this.telemetry.updateTurnQuotaDeltas(turnUuid, d5, dw);
            }
          }
          perfLog("session_end_usage", {
            account_id: account.id,
            session_id: session.sessionId,
            reason,
            elapsed_ms: Math.round(performance.now() - endUsageStartedAt),
            ok: true,
          });
        })
        .catch(() => {});
    }
    const artifacts = await this.downloadArtifacts(
      account,
      session.cwd,
      [...collectedMedia.values()],
      session.sessionId,
      signal,
    );
    const usageDeltaPct: number | null = null;
    const usageWeeklyDeltaPct: number | null = null;

    mark("turn_complete", {
      total_ms: Math.round(performance.now() - turnStartedAt),
      text_chars: accumulatedText.length,
    });
    return {
      text: accumulatedText,
      observedModel: seenModelName ?? session.model.observedBadge,
      accountId: account.id,
      accountTier: account.tier,
      status: "ok",
      driver: "http_utls",
      usage5hDeltaPct: usageDeltaPct,
      usageWeeklyDeltaPct,
      conversationUrl: latestCursor?.cid
        ? conversationUrlFromCid(account.user_index, latestCursor.cid)
        : session.conversationUrl,
      cursorRid: latestCursor?.rid || null,
      cursorRcid: latestCursor?.rcid || null,
      conversationTitle: latestTitle,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      submittedToGemini: true,
    };
  }

  private async downloadArtifacts(
    account: AccountEntry,
    cwd: string,
    items: DiscoveredMedia[],
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    return downloadArtifactsStreamed({
      client: this.client,
      account,
      cwd,
      artifactDir: this.config.gemini_http.artifact_dir,
      items,
      maxBytes: this.config.gemini_http.artifact_max_bytes,
      stallTimeoutMs: this.config.gemini_http.artifact_stall_timeout_ms,
      sessionId,
      signal,
    });
  }

  dispose(): void {
    this.botGuardSolver?.dispose?.();
  }
}
