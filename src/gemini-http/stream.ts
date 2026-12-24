import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { buildContextHandoffBlock, type SessionHistoryMessage } from "../acp/handoff.ts";
import type { NoticePayload, PromptExecutor, PromptTurnResult } from "../acp/server.ts";
import type { SessionContext } from "../acp/session.ts";
import {
  logStderr,
  type AccountEntry,
  type AppConfig,
  type InteractionMode,
  type ThinkingLevel,
} from "../config.ts";
import type { TelemetryDB } from "../telemetry/db.ts";
import { ArdiaFallbackDriver } from "../browser/ardia-fallback.ts";
import { AuthExpiredError, type BootstrapCache, type WizGlobalData } from "./bootstrap.ts";
import { loadCalibration, type DevmodeCalibration } from "./calibrate.ts";
import { ProcessSessionChannel, type ChannelRecord } from "./channel.ts";
import type { GeminiHttpClient } from "./client.ts";
import {
  acceptTaskTerms,
  allowCustomMcpTools,
  cancelGeneration,
  customMcpPromptPrefix,
  listCustomMcpApps,
  onboardTaskMode,
  selectCustomMcpApp,
  type CustomMcpApp,
} from "./custom-mcp.ts";
import type { GeminiHttpPool } from "./pool.ts";
import { buildModelExtensionHeader, nextReqId } from "./rpc.ts";
import { computeStreamDelta } from "./markdown.ts";
import { attachmentPayload, uploadPath, type UploadedAttachment } from "./upload.ts";

export const CHAT_MODE_PREAMBLE =
  "SYSTEM RULE (Chat Mode — MCP-first, Native Search/YouTube Allowed): Use connected @GeminiACP MCP tools (`read`, `read_files`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `codemode`) for all repository reads, edits, git operations, and local tests. Use `html_preview` then `html_render` for inline T3 visuals. Format replies in clean GitHub-Flavored Markdown.";

export const TASK_MODE_GUARDRAIL =
  "SYSTEM RULE (Task Mode — Split-Brain Guardrail): ALWAYS use connected @GeminiACP MCP tools (`read`, `read_files`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `codemode`) for repository files, edits, git operations, and local tests. NEVER save project changes in Google's cloud microVM or Drive. Use `html_preview` then `html_render` for inline T3 visuals.";

const NEON_MODEL_ID = "e6fa609c3fa255c0";
const HELIUM_MODEL_ID = "56fdd199312815e2";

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
  errorCode: number | null;
  controlToken?: string | null;
  modelHash?: string | null;
  modelName?: string | null;
  limitNotice?: string | null;
  failureReply?: boolean;
  mcpTool?: string | null;
  confirmCardError?: string | null;
  complete?: boolean;
}

function jspbField(container: unknown, index: number): unknown {
  if (!Array.isArray(container) || container.length === 0) return undefined;
  const direct = container[index];
  if (direct !== null && direct !== undefined && !(Array.isArray(direct) && direct.length === 0)) {
    if (!(typeof direct === "object" && !Array.isArray(direct))) return direct;
  }
  const bundle = container[container.length - 1];
  if (bundle && typeof bundle === "object" && !Array.isArray(bundle)) {
    const value = (bundle as Record<string, unknown>)[String(index + 1)];
    if (value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)) return value;
  }
  return undefined;
}

function jspbString(container: unknown, index: number): string | null {
  const value = jspbField(container, index);
  return typeof value === "string" && value.length > 0 ? value : null;
}

function deepGet(value: unknown, path: number[]): unknown {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return undefined;
    cur = cur[index];
  }
  return cur;
}

function confirmCardError(candidate: unknown[]): string | null {
  const rich = deepGet(candidate, [12]);
  if (!Array.isArray(rich)) return null;
  const cards = jspbField(rich, 34);
  if (!Array.isArray(cards)) return null;
  for (const raw of cards) {
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const bundle = raw[1];
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) continue;
    const card = (bundle as Record<string, unknown>)["154"];
    if (!Array.isArray(card)) continue;
    const appName = typeof card[1] === "string" ? card[1] : "";
    const prompt = typeof card[2] === "string" ? card[2] : "";
    return `Gemini Web requires confirming a custom app action${appName || prompt ? ` (${[appName, prompt].filter(Boolean).join(": ")})` : ""}.`;
  }
  return null;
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
  const limitNotice = [noticeTitle, noticeDetail].join(" ").trim() || null;
  const failureFlag = jspbField(payload, 31);
  const failureReply = failureFlag === true || failureFlag === 1;

  let mcpTool: string | null = null;
  const metaTool = jspbField(payload, 24);
  if (Array.isArray(metaTool) && Array.isArray(metaTool[0])) {
    const extId = metaTool[0][0];
    const toolName = metaTool[0][1];
    if (typeof extId === "string" && extId.startsWith("custom_mcp__") && typeof toolName === "string") {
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
  let text: string | null = null;
  let thoughtText: string | null = null;
  let complete = false;
  let cardError: string | null = null;
  const mediaUrls: string[] = [];

  for (const rawCandidate of candidates) {
    if (!Array.isArray(rawCandidate)) continue;
    const candidateRcid = typeof rawCandidate[0] === "string" ? rawCandidate[0] : "";
    const phase = deepGet(rawCandidate, [8, 0]);
    if (!candidateRcid.startsWith("rc_")) continue;
    if (!rcid) rcid = candidateRcid;
    const card = confirmCardError(rawCandidate);
    if (card && !cardError) cardError = card;
    const candidateText = deepGet(rawCandidate, [1, 0]);
    if (typeof candidateText === "string" && (text === null || candidateText.length > text.length)) {
      text = candidateText;
    }
    const candidateThought = deepGet(rawCandidate, [37, 0, 0]);
    if (typeof candidateThought === "string" && (thoughtText === null || candidateThought.length > thoughtText.length)) {
      thoughtText = candidateThought;
    }
    if (phase === 2 || typeof phase !== "number") complete = true;
    const collectMedia = (node: unknown) => {
      if (typeof node === "string") {
        if (/^https:\/\/lh3\.googleusercontent\.com\/(?:gg|rd-gg|gg-dl)\//i.test(node)) {
          if (!mediaUrls.includes(node)) mediaUrls.push(node);
        }
      } else if (Array.isArray(node)) {
        for (const el of node) collectMedia(el);
      }
    };
    if (rawCandidate[12]) collectMedia(rawCandidate[12]);
  }

  return {
    cid,
    rid,
    rcid,
    text,
    thoughtText,
    title,
    mediaUrls,
    errorCode: null,
    controlToken,
    modelHash,
    modelName,
    limitNotice,
    failureReply,
    mcpTool,
    confirmCardError: cardError,
    complete,
  };
}

export function parseStreamGenerateLine(line: string): ParsedStreamFrame | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("[")) return null;
  let outer: unknown;
  try {
    outer = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(outer)) return null;

  for (const item of outer) {
    if (!Array.isArray(item) || item[0] !== "wrb.fr") continue;
    const rawInner = typeof item[2] === "string" ? item[2] : null;
    if (!rawInner) {
      const errBlock = item[5];
      if (Array.isArray(errBlock) && typeof errBlock[0] === "number") {
        return {
          cid: null,
          rid: null,
          rcid: null,
          text: null,
          thoughtText: null,
          title: null,
          mediaUrls: [],
          errorCode: errBlock[0],
        };
      }
      continue;
    }
    let payload: unknown[];
    try {
      payload = JSON.parse(rawInner) as unknown[];
    } catch {
      continue;
    }
    if (!Array.isArray(payload)) continue;
    const parsed = parseProcessSessionPayload(payload);
    if (!parsed.cid && !parsed.text && !parsed.title && !parsed.rcid) continue;
    return parsed;
  }
  return null;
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

export function isRateLimitText(text: string): boolean {
  return /(?:you['’]ve reached (?:your|a) (?:limit|usage limit)|rate limit exceeded|quota exceeded|try again later|too many requests)/i.test(
    text,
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
  mode: InteractionMode;
  thinkingLevel: ThinkingLevel;
  modelMode: number;
  requestId: string;
  attachments?: UploadedAttachment[];
}): unknown[] {
  const inner = new Array<unknown>(99).fill(null);
  const attachmentList = params.attachments?.length
    ? params.attachments.map(attachmentPayload)
    : null;
  const promptInMessage = params.customApp ? params.prompt : "";
  inner[0] = [promptInMessage, 0, null, attachmentList, null, null, 0];
  inner[1] = [params.language];
  if (params.cid) {
    inner[2] = [params.cid, params.rid ?? "", params.rcid ?? ""];
  }
  inner[6] = [0];
  inner[7] = 1;
  if (params.customApp) {
    inner[9] = [[`custom_mcp__${params.customApp.id}`, params.customApp.name]];
  }
  inner[10] = 1;
  inner[11] = 0;
  inner[18] = 0;
  inner[27] = 1;
  inner[30] = [4, 27, 28, 16, 19, 12];
  inner[41] = [2];
  inner[49] = params.taskMode ? 40 : 0;
  if (params.taskMode) inner[83] = 1;
  inner[53] = 0;
  inner[59] = params.requestId;
  inner[61] = [];
  inner[68] = 1;
  inner[79] = params.modelMode;
  inner[80] = { low: 1, medium: 4, high: 2 }[params.thinkingLevel] ?? 2;
  inner[91] = 0;
  inner[96] = 0;
  inner[98] = 1;
  return inner;
}

export class GeminiHttpDriver implements PromptExecutor {
  private readonly cursors = new Map<string, ConversationCursor>();
  private readonly appCache = new Map<string, { app: CustomMcpApp | null; allowed: boolean }>();
  private readonly taskOnboarded = new Map<string, boolean>();
  private readonly fallbackDriver: ArdiaFallbackDriver | null;
  private calibration: DevmodeCalibration | null;

  constructor(
    private readonly client: GeminiHttpClient,
    private readonly bootstrap: BootstrapCache,
    private readonly pool: GeminiHttpPool,
    private readonly config: AppConfig,
    private readonly telemetry?: TelemetryDB,
  ) {
    this.calibration = loadCalibration(config.gemini_http.calibration_path);
    this.fallbackDriver = config.gemini_http.fallback_enabled
      ? new ArdiaFallbackDriver(config.gemini_http.ardia_socket_path)
      : null;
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
    if (this.calibration?.modelHeaderName === "x-goog-ext-525001261-jspb" && this.calibration.modelHeaderValue) {
      return this.calibration.modelHeaderValue;
    }
    return buildModelExtensionHeader({
      modelHash: this.modelHashFor(session),
      thinkingLevel: session.thinkingLevel,
      tierCode: account.tier === "pro" ? 2 : 1,
      language: wiz.hl || "en",
      buildLabel: wiz.cfb2h,
      modelMode: this.modelModeFor(session),
    });
  }

  private async resolveCustomApp(account: AccountEntry): Promise<CustomMcpApp | null> {
    const cached = this.appCache.get(account.id);
    if (cached) return cached.app;
    const mention = this.config.mcp.devmode_app_mention;
    try {
      const apps = await listCustomMcpApps(this.client, this.bootstrap, account);
      const app = selectCustomMcpApp(apps, mention);
      let allowed = false;
      if (app && this.config.gemini_http.auto_allow_devmode_tools) {
        try {
          await allowCustomMcpTools(this.client, this.bootstrap, account, app.id);
          allowed = true;
        } catch (err) {
          logStderr("gemini-http", `Custom MCP permission sync failed for ${account.id}: ${String(err)}`);
        }
      }
      this.appCache.set(account.id, { app, allowed });
      return app;
    } catch (err) {
      logStderr("gemini-http", `Custom MCP discovery failed for ${account.id}: ${String(err)}`);
      this.appCache.set(account.id, { app: null, allowed: false });
      return null;
    }
  }

  async runTurn(params: {
    session: SessionContext;
    promptText: string;
    systemContext?: string;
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
      const msg = session.model.pinnedAccountId
        ? `Pinned account "${session.model.pinnedAccountId}" is unavailable or cooled down.`
        : `No healthy "${session.model.tier}" accounts available for ${session.model.id}.`;
      return {
        text: msg,
        accountId: session.model.pinnedAccountId ?? "none",
        accountTier: session.model.tier,
        status: "rate_limited",
        driver: "http_utls",
        errorMessage: msg,
      };
    }

    let lastError = "";
    for (let idx = 0; idx < candidates.length; idx += 1) {
      const account = candidates[idx]!;
      const result = await this.executeOnAccount(account, params);

      if (result.status === "rate_limited" && !session.model.pinnedAccountId && idx + 1 < candidates.length) {
        const nextAcc = candidates[idx + 1]!;
        params.onNotice({
          severity: "warning",
          title: `Account ${account.id} hit quota limit — rotating to ${nextAcc.id}`,
        });
        continue;
      }

      if (result.status === "schema_drift" && this.fallbackDriver) {
        params.onNotice({
          severity: "warning",
          title: "HTTP protocol schema drift detected — using Ardia fallback",
        });
        return this.fallbackDriver.runTurn(params);
      }

      if (result.status === "ok" || result.status === "cancelled" || result.status === "rate_limited") {
        return result;
      }

      lastError = result.errorMessage ?? result.text;
      if (session.model.pinnedAccountId || idx + 1 >= candidates.length) {
        return result;
      }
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
      promptText: string;
      systemContext?: string;
      imagePaths?: string[];
      docPaths?: string[];
      getHandoffContext?: () => SessionHistoryMessage[];
      onChunk: (delta: string) => void;
      onThought?: (delta: string) => void;
      onNotice: (notice: string | NoticePayload) => void;
      signal: AbortSignal;
    },
  ): Promise<PromptTurnResult> {
    const { session, signal } = params;
    let start5hUsed: number | null = this.pool.getCachedQuota(account.id)?.fiveHourUsedPct ?? null;
    const usageProbe = this.config.telemetry.capture_usage_on_session_start && !session.hasSentFirstTurn
      ? this.pool.captureAccountUsage(account, "session_start")
      : Promise.resolve(null);

    let wiz: WizGlobalData;
    try {
      const [wizResult, startSnap] = await Promise.all([this.bootstrap.get(account), usageProbe]);
      wiz = wizResult;
      if (startSnap?.fiveHourUsedPct !== null && startSnap?.fiveHourUsedPct !== undefined) {
        start5hUsed = startSnap.fiveHourUsedPct;
      }
    } catch (err) {
      const msg = err instanceof AuthExpiredError ? err.message : String(err);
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
      if (cid) cursor = { cid, rid: "", rcid: "" };
    }

    let handoffBlock: string | null = null;
    const pendingMode = session.consumePendingModeHandoff();
    const pendingReason = session.consumePendingHandoffReason();
    const switchedAccount = Boolean(session.assignedAccountId && session.assignedAccountId !== account.id);
    if ((pendingMode || pendingReason || switchedAccount) && params.getHandoffContext) {
      const history = params.getHandoffContext();
      const watermark = slot?.lastSyncedMessageId ?? 0;
      const deltaHistory = watermark > 0 ? history.filter((m) => (m.id ?? 0) > watermark) : history;
      if (deltaHistory.length > 0) {
        handoffBlock = buildContextHandoffBlock({
          reason: pendingReason ?? (pendingMode ? "mode_switch" : "account_failover"),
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
      systemContext: isFirstTurnOnChat ? params.systemContext : undefined,
      handoffBlock,
    });

    let attachments: UploadedAttachment[] = [];
    const attachmentPaths = [...(params.imagePaths ?? []), ...(params.docPaths ?? [])];
    const modelHeaderJson = this.modelHeaderJson(account, session, wiz);
    const uploadTask = attachmentPaths.length > 0
      ? Promise.all(
          attachmentPaths.slice(0, 10).map((filePath) =>
            uploadPath({
              client: this.client,
              bootstrap: this.bootstrap,
              wiz,
              account,
              modelHeaderJson,
              filePath,
            }),
          ),
        )
      : Promise.resolve<UploadedAttachment[]>([]);
    const [customApp, uploadedAttachments] = await Promise.all([
      this.resolveCustomApp(account),
      uploadTask.then(
        (list) => ({ ok: true as const, list }),
        (err) => ({ ok: false as const, err }),
      ),
    ]);
    if (!uploadedAttachments.ok) {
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

    const taskMode = session.interactionMode === "task";
    if (taskMode && !this.taskOnboarded.get(account.id)) {
      try {
        await onboardTaskMode({
          client: this.client,
          bootstrap: this.bootstrap,
          account,
          preferencesDone: false,
        });
        this.taskOnboarded.set(account.id, true);
      } catch (err) {
        logStderr("gemini-http", `Task mode onboarding failed on ${account.id}: ${String(err)}`);
      }
    }

    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const inner = buildProcessSessionInner({
      prompt: composedPrompt,
      language: wiz.hl || "en",
      cid: cursor?.cid,
      rid: cursor?.rid,
      rcid: cursor?.rcid,
      customApp,
      taskMode,
      mode: session.interactionMode,
      thinkingLevel: session.thinkingLevel,
      modelMode: this.modelModeFor(session),
      requestId,
      attachments,
    });
    const modelHash = this.modelHashFor(session);
    const channel = new ProcessSessionChannel(this.client, this.bootstrap, wiz, account, {
      modelHash,
      modelMode: this.modelModeFor(session),
      thinkingLevel: session.thinkingLevel,
      requestId,
      calibrationHeader:
        this.calibration?.modelHeaderName === "x-goog-ext-525001261-jspb"
          ? this.calibration.modelHeaderValue
          : undefined,
    });

    // Long-running Task turns must never be cut off by an absolute timer.
    // Requests run until the caller cancels (session/cancel) or the network returns.

    let fullText = "";
    let fullThought = "";
    let latestTitle: string | null = null;
    let latestCursor: ConversationCursor | null = cursor;
    let seenModelHash: string | null = null;
    let seenModelName: string | null = null;
    let limitNotice: string | null = null;
    let failureReply = false;
    let parseError: string | null = null;
    let bardCode: number | null = null;
    let statusError: { message: string; httpStatus?: number } | null = null;
    const collectedMedia = new Set<string>();

    const consumeFrame = (frame: ParsedStreamFrame) => {
      if (frame.controlToken) {
        latestCursor = {
          cid: frame.cid ?? latestCursor?.cid ?? "",
          rid: frame.rid ?? latestCursor?.rid ?? "",
          rcid: frame.rcid ?? latestCursor?.rcid ?? "",
          controlToken: frame.controlToken,
        };
      } else if (frame.cid || frame.rid || frame.rcid) {
        latestCursor = {
          cid: frame.cid ?? latestCursor?.cid ?? "",
          rid: frame.rid ?? latestCursor?.rid ?? "",
          rcid: frame.rcid ?? latestCursor?.rcid ?? "",
          controlToken: latestCursor?.controlToken,
        };
      }
      if (frame.title) latestTitle = frame.title;
      if (frame.modelHash) seenModelHash = frame.modelHash;
      if (frame.modelName) seenModelName = frame.modelName;
      if (frame.limitNotice) limitNotice = frame.limitNotice;
      if (frame.failureReply) failureReply = true;
      if (frame.confirmCardError) parseError = frame.confirmCardError;
      if (frame.mcpTool) {
        params.onNotice({ severity: "info", title: `MCP tool: ${frame.mcpTool}` });
      }
      for (const m of frame.mediaUrls) collectedMedia.add(m);
      if (frame.thoughtText && frame.thoughtText !== fullThought) {
        const delta = computeStreamDelta(fullThought, frame.thoughtText);
        fullThought = frame.thoughtText;
        if (delta) params.onThought?.(delta);
      }
      if (frame.text && frame.text !== fullText) {
        const delta = computeStreamDelta(fullText, frame.text);
        fullText = frame.text;
        if (delta) params.onChunk(delta);
      }
    };

    try {
      await channel.open(signal);
      const configMessage = [
        [
          [1, modelHash, wiz.hl || "en", requestId],
          0,
          null,
          null,
          null,
          null,
          null,
          [null, null, null, null, [inner, null, null, 1]],
        ],
      ];
      const inputMessage = [null, [1, null, null, null, null, null, null, null, [composedPrompt]]];
      await channel.send([configMessage, inputMessage], signal);

      if (taskMode && this.taskOnboarded.get(account.id)) {
        try {
          await acceptTaskTerms({
            client: this.client,
            bootstrap: this.bootstrap,
            account,
            language: wiz.hl || "en",
            termsToken: wiz.termsToken ?? "",
          });
        } catch (err) {
          logStderr("gemini-http", `Task terms acceptance failed on ${account.id}: ${String(err)}`);
        }
      }

      let finished = false;
      await channel.readRecords(async (record: ChannelRecord) => {
        if (finished) return;
        if (record.kind === "bard_error") {
          bardCode = record.bardCode ?? null;
          return;
        }
        if (record.kind === "status_error") {
          statusError = { message: record.error ?? "processSession status error", httpStatus: record.httpStatus };
          finished = true;
          return;
        }
        if (record.kind === "end") {
          if (!record.payload) finished = true;
          return;
        }
        if (record.kind === "payload" && record.payload) {
          consumeFrame(parseProcessSessionPayload(record.payload));
        }
      }, signal);
    } catch (err) {
      if (signal.aborted) {
        if (latestCursor?.cid && latestCursor.rid && latestCursor.controlToken) {
          void cancelGeneration({
            client: this.client,
            bootstrap: this.bootstrap,
            account,
            cid: latestCursor.cid,
            rid: latestCursor.rid,
            controlToken: latestCursor.controlToken,
          }).catch(() => {});
        }
        await Promise.race([
          Promise.allSettled([channel.end(), channel.terminate()]),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
        return {
          text: fullText,
          accountId: account.id,
          accountTier: account.tier,
          status: "cancelled",
          driver: "http_utls",
          submittedToGemini: true,
          conversationUrl: latestCursor?.cid ? conversationUrlFromCid(account.user_index, latestCursor.cid) : session.conversationUrl,
        };
      }
      const isTimeout = signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      logStderr("gemini-http", `processSession error on ${account.id}: ${errMsg}`);
      await channel.end().catch(() => {});
      await channel.terminate().catch(() => {});
      if (/HTTP 429/.test(errMsg)) {
        const snap = await this.pool.captureAccountUsage(account, "rate_limit");
        this.pool.markRateLimited(account.id, snap?.fiveHourResetsAt);
        return {
          text: fullText || `Account ${account.id} returned HTTP 429 rate limit.`,
          accountId: account.id,
          accountTier: account.tier,
          status: "rate_limited",
          driver: "http_utls",
          errorMessage: `HTTP 429 on ${account.id}`,
        };
      }
      if (/HTTP (401|403)/.test(errMsg)) {
        this.bootstrap.invalidate(account);
        return {
          text: `Authentication rejected for ${account.id}. Run "gemini-web-acp import-cookies".`,
          accountId: account.id,
          accountTier: account.tier,
          status: "error",
          driver: "http_utls",
          errorMessage: errMsg,
        };
      }
      return {
        text: fullText || errMsg,
        accountId: account.id,
        accountTier: account.tier,
        status: isTimeout ? "error" : "error",
        driver: "http_utls",
        errorMessage: errMsg,
        submittedToGemini: Boolean(latestCursor?.rid),
      };
    }

    if (statusError) {
      const message = (statusError as { message: string }).message;
      const httpStatus = (statusError as { httpStatus?: number }).httpStatus;
      if (httpStatus === 401 || httpStatus === 403) this.bootstrap.invalidate(account);
      return {
        text: message,
        accountId: account.id,
        accountTier: account.tier,
        status: httpStatus === 401 || httpStatus === 403 ? "error" : "schema_drift",
        driver: "http_utls",
        errorMessage: message,
      };
    }

    if (parseError) {
      return {
        text: parseError,
        accountId: account.id,
        accountTier: account.tier,
        status: "error",
        driver: "http_utls",
        errorMessage: parseError,
      };
    }

    if (bardCode !== null) {
      const code = bardCode;
      if ([1030, 1036, 1037, 1068, 1095].includes(code)) {
        const snap = await this.pool.captureAccountUsage(account, "rate_limit");
        this.pool.markRateLimited(account.id, snap?.fiveHourResetsAt);
        return {
          text: fullText || `Account ${account.id} hit usage limit (${code}).`,
          accountId: account.id,
          accountTier: account.tier,
          status: "rate_limited",
          driver: "http_utls",
          submittedToGemini: true,
          errorMessage: `Usage limit on ${account.id} (${code})`,
        };
      }
      if (code === 1033) {
        return {
          text: "Gemini Web account failed trust verification (1033).",
          accountId: account.id,
          accountTier: account.tier,
          status: "error",
          driver: "http_utls",
          errorMessage: "Account trust verification failed (1033)",
        };
      }
      if (code === 1097) {
        this.cursors.delete(cKey);
        return {
          text: "Gemini Web conversation expired (1097); retry starts a fresh conversation.",
          accountId: account.id,
          accountTier: account.tier,
          status: "error",
          driver: "http_utls",
          errorMessage: "Conversation expired (1097)",
        };
      }
      return {
        text: fullText || `Gemini Web returned error ${code}.`,
        accountId: account.id,
        accountTier: account.tier,
        status: code === 1052 ? "schema_drift" : "error",
        driver: "http_utls",
        errorMessage: `Bard error ${code}`,
      };
    }

    if (isRateLimitText(fullText) || limitNotice) {
      const snap = await this.pool.captureAccountUsage(account, "rate_limit");
      this.pool.markRateLimited(account.id, snap?.fiveHourResetsAt);
      return {
        text: fullText || limitNotice || `Account ${account.id} hit usage limit.`,
        accountId: account.id,
        accountTier: account.tier,
        status: "rate_limited",
        driver: "http_utls",
        submittedToGemini: true,
        errorMessage: `Usage limit on ${account.id}`,
      };
    }

    if (seenModelHash && seenModelHash !== modelHash) {
      this.pool.markDowngraded(account.id);
      const msg = `Model mismatch: requested ${session.model.observedBadge} (${modelHash}), served ${seenModelName ?? "unknown"} (${seenModelHash}).`;
      return {
        text: fullText || msg,
        accountId: account.id,
        accountTier: account.tier,
        status: "error",
        driver: "http_utls",
        submittedToGemini: true,
        errorMessage: msg,
      };
    }

    if (!fullText && !fullThought && !latestCursor?.cid) {
      return {
        text: "processSession returned no parseable content (possible schema drift).",
        accountId: account.id,
        accountTier: account.tier,
        status: "schema_drift",
        driver: "http_utls",
        errorMessage: "Zero parseable processSession payloads",
      };
    }

    if (latestCursor?.cid) {
      this.cursors.set(cKey, latestCursor);
    }

    const endUsageTask = this.config.telemetry.capture_usage_on_session_end
      ? this.pool.captureAccountUsage(account, "session_end")
      : Promise.resolve(null);
    const [artifacts, endSnap] = await Promise.all([
      this.downloadArtifacts(account, session.cwd, [...collectedMedia]),
      endUsageTask,
    ]);
    let usageDeltaPct: number | null = null;
    if (
      start5hUsed !== null &&
      endSnap?.fiveHourUsedPct !== null &&
      endSnap?.fiveHourUsedPct !== undefined
    ) {
      usageDeltaPct = Number((endSnap.fiveHourUsedPct - start5hUsed).toFixed(2));
    }

    return {
      text: fullText,
      observedModel: seenModelName ?? session.model.observedBadge,
      accountId: account.id,
      accountTier: account.tier,
      status: "ok",
      driver: "http_utls",
      usage5hDeltaPct: usageDeltaPct,
      conversationUrl: latestCursor?.cid
        ? conversationUrlFromCid(account.user_index, latestCursor.cid)
        : session.conversationUrl,
      conversationTitle: latestTitle,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      submittedToGemini: true,
    };
  }

  private async downloadArtifacts(account: AccountEntry, cwd: string, urls: string[]): Promise<string[]> {
    if (urls.length === 0) return [];
    const dir = join(cwd, this.config.gemini_http.artifact_dir);
    mkdirSync(dir, { recursive: true });
    const saved: string[] = [];
    for (let i = 0; i < urls.length; i += 1) {
      const mediaUrl = urls[i]!;
      try {
        const res = await this.client.request(account.profile, mediaUrl, { method: "GET" });
        if (!res.ok) continue;
        const ct = res.headers.get("content-type") ?? "";
        const ext = ct.includes("webp")
          ? ".webp"
          : ct.includes("jpeg") || ct.includes("jpg")
            ? ".jpg"
            : extname(new URL(mediaUrl).pathname) || ".png";
        const file = join(dir, `gemini-${Date.now()}-${i + 1}${ext}`);
        writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        saved.push(file);
      } catch (err) {
        logStderr("gemini-http", `Artifact download failed (${mediaUrl}): ${String(err)}`);
      }
    }
    return saved;
  }
}
