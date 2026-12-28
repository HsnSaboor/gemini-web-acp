import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import pkg from "../../package.json" with { type: "json" };
import {
  isKnownModelId,
  loadAccounts,
  MODEL_SPECS,
  resolveModelSpec,
  THINKING_LEVELS,
  logStderr,
  type AppConfig,
  type DriverMode,
} from "../config.ts";
import type { TurnStatus, TelemetryDB } from "../telemetry/db.ts";
import { countTokens } from "../telemetry/tokenizer.ts";
import { describeNativeToolCall, describeToolCall, SessionContext, type PermissionDecision } from "./session.ts";
import type { ConfirmCardInfo } from "../gemini-http/artifacts.ts";
import type { ParsedPlanMilestone, ParsedSubagentBlock } from "../gemini-http/rpc.ts";
import type { ConfirmCardDecision, NativeToolUpdateEvent } from "../gemini-http/stream.ts";
import { unlinkSync } from "node:fs";
import { buildTurn1ContextBlock } from "./context.ts";
import {
  buildContextHandoffBlock,
  deriveSessionTitle,
  extractCleanUserText,
  formatHarnessReturnPrompt,
  isMeaningfulGeminiTitle,
  isRollbackOrRewindHandoff,
  parseInboundHandoff,
  type SessionHistoryMessage,
} from "./handoff.ts";
import { buildAvailableCommands, discoverSkills, matchReferencedSkills, readSkillBody } from "./skills.ts";
import { formatArtifactsMarkdown } from "./artifact-format.ts";
import { formatAccountUsage, formatDailyStats, formatSessionsList } from "../telemetry/cli-report.ts";
import { perfLog } from "../perf.ts";
import {
  extractPromptPayload,
  RpcError,
  type AcpNewSessionParams,
  type AcpPromptParams,
  type AcpPromptResponseWithUsage,
  type JsonRpcRequest,
} from "./types.ts";

export { RpcError };

export interface PromptTurnResult {
  text: string;
  observedModel?: string | null;
  accountId: string;
  accountTier: "pro" | "free";
  status: TurnStatus;
  driver?: DriverMode;
  usage5hDeltaPct?: number | null;
  usageWeeklyDeltaPct?: number | null;
  conversationUrl?: string | null;
  cursorRid?: string | null;
  cursorRcid?: string | null;
  controlToken?: string | null;
  conversationTitle?: string | null;
  artifacts?: string[];
  errorMessage?: string;
  submittedToGemini?: boolean;
}

export interface NoticePayload {
  severity?: "info" | "warning" | "error";
  title: string;
  description?: string;
}

export interface PromptExecutor {
  runTurn(params: {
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
    onNativeToolUpdate?: (update: NativeToolUpdateEvent) => void;
    onSubagentUpdate?: (subagent: ParsedSubagentBlock) => void;
    onPlanUpdate?: (milestones: ParsedPlanMilestone[]) => void;
    onConfirmCard?: (params: {
      card: ConfirmCardInfo;
      conversationUrl: string | null;
    }) => Promise<ConfirmCardDecision>;
    signal: AbortSignal;
  }): Promise<PromptTurnResult>;
  cancelTurn?(session: SessionContext): Promise<void>;
  releaseTab?(session: SessionContext): Promise<void>;
  onSessionClosed?(session: SessionContext): Promise<void>;
  scrapeUsage?(accountId?: string): Promise<number>;
}

export interface AcpServerOptions {
  config: AppConfig;
  telemetry: TelemetryDB;
  executor: PromptExecutor;
  clientEnv?: Readonly<Record<string, string>>;
  writeLine?: (json: string) => void;
  input?: NodeJS.ReadableStream;
  onSessionRegistered?: (sessionId: string) => Promise<void> | void;
  onSessionUnregistered?: (sessionId: string) => Promise<void> | void;
  permissionTimeoutMs?: number;
  eofShutdownTimeoutMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeSliceUtf16(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function stripLeadingErrorPrefix(message: string): string {
  return message.replace(/^(?:Error:\s*)+/i, "").trim();
}

function formatFailedTurnMessage(result: PromptTurnResult): string {
  const errPart = stripLeadingErrorPrefix(result.errorMessage?.trim() ?? "");
  const textPart = stripLeadingErrorPrefix(result.text.trim());
  if (textPart && errPart) {
    if (textPart === errPart || textPart.startsWith(errPart)) return textPart;
    if (errPart.startsWith(textPart)) return errPart;
    return `${errPart}\n${textPart}`;
  }
  return textPart || errPart || `Turn failed (${result.status})`;
}

/**
 * ACP v1/v2 stdio JSON-RPC 2.0 server.
 * Diagnostic logs ALWAYS go to stderr so stdout remains pure newline-delimited JSON-RPC.
 */
export class AcpServer {
  readonly sessions = new Map<string, SessionContext>();
  private lastSessionId: string | null = null;
  private negotiatedProtocolVersion = 1;
  private clientCapabilities: Record<string, unknown> | null = null;
  private clientInfo: Record<string, unknown> | null = null;
  private nextOutboundId = 1;
  private readonly pendingOutbound = new Map<
    string | number,
    { sessionId: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly sessionPromptQueues = new Map<string, Promise<void>>();
  private readonly inFlightLoads = new Map<string, Promise<SessionContext>>();
  private readonly teardownEpochBySession = new Map<string, number>();
  private readonly persistedSlotFingerprints = new Map<string, string>();
  private accountBillingKindCache: Map<string, string | undefined> | null = null;
  private accountBillingKindCachedAt = 0;
  private shuttingDown = false;
  private readonly writeLine: (json: string) => void;
  private readonly config: AppConfig;
  private readonly telemetry: TelemetryDB;
  private readonly executor: PromptExecutor;
  private readonly clientEnv?: Readonly<Record<string, string>>;
  private readonly input: NodeJS.ReadableStream;
  private readonly onSessionRegistered?: AcpServerOptions["onSessionRegistered"];
  private readonly onSessionUnregistered?: AcpServerOptions["onSessionUnregistered"];
  private readonly permissionTimeoutMs: number;
  private readonly eofShutdownTimeoutMs: number;

  constructor(opts: AcpServerOptions) {
    this.config = opts.config;
    this.telemetry = opts.telemetry;
    this.executor = opts.executor;
    this.clientEnv = opts.clientEnv;
    this.writeLine = opts.writeLine ?? ((line) => process.stdout.write(line + "\n"));
    this.input = opts.input ?? process.stdin;
    this.onSessionRegistered = opts.onSessionRegistered;
    this.onSessionUnregistered = opts.onSessionUnregistered;
    this.permissionTimeoutMs =
      typeof opts.permissionTimeoutMs === "number" && Number.isFinite(opts.permissionTimeoutMs) && opts.permissionTimeoutMs > 0
        ? opts.permissionTimeoutMs
        : 120_000;
    this.eofShutdownTimeoutMs =
      typeof opts.eofShutdownTimeoutMs === "number" && Number.isFinite(opts.eofShutdownTimeoutMs) && opts.eofShutdownTimeoutMs > 0
        ? opts.eofShutdownTimeoutMs
        : 5_000;
  }

  getSession(sessionId?: string): SessionContext | null {
    if (sessionId) return this.sessions.get(sessionId) ?? null;
    if (this.lastSessionId) return this.sessions.get(this.lastSessionId) ?? null;
    return null;
  }

  isIdle(): boolean {
    if (this.sessionPromptQueues.size > 0 || this.pendingOutbound.size > 0) return false;
    for (const s of this.sessions.values()) {
      if (s.activeTurn || s.inFlightToolCalls > 0) return false;
    }
    return true;
  }

  private send(msg: Record<string, unknown>): void {
    this.writeLine(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }

  private emitSessionUpdate(
    sessionId: string,
    update: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): void {
    // ACP v2 unifies tool call creation and updates under `tool_call_update`;
    // emitting v1 `tool_call` to a v2 client triggers `_t3_unknown`.
    const normalized =
      this.negotiatedProtocolVersion >= 2 && update.sessionUpdate === "tool_call"
        ? { ...update, sessionUpdate: "tool_call_update" }
        : update;
    this.send({
      method: "session/update",
      params: {
        sessionId,
        update: normalized,
        ...(meta ? { _meta: meta } : {}),
      },
    });
  }

  private isT3CodeClient(): boolean {
    const name = typeof this.clientInfo?.name === "string" ? this.clientInfo.name.trim().toLowerCase() : "";
    return name === "t3-code" || name === "t3code" || name === "t3 code";
  }

  private clientSupportsSubagents(): boolean {
    if (this.negotiatedProtocolVersion < 2) return false;
    const caps = this.clientCapabilities;
    if (!caps) return false;
    if (caps.subagents != null && caps.subagents !== false) return true;
    const sessionCaps = isPlainRecord(caps.session) ? caps.session : null;
    return sessionCaps?.subagents != null && sessionCaps.subagents !== false;
  }

  private clientSupportsReplayComplete(): boolean {
    if (this.negotiatedProtocolVersion < 2) return false;
    const caps = this.clientCapabilities;
    const sessionCaps = isPlainRecord(caps?.session) ? caps.session : null;
    if (sessionCaps?.replayComplete != null && sessionCaps.replayComplete !== false) return true;
    // T3 Code alpha.3 normalizes `replay_complete` to `_t3_unknown`; suppress unless explicitly opted in.
    return !this.isT3CodeClient();
  }

  private settleActiveSubagents(
    session: SessionContext,
    stopReason: "end_turn" | "cancelled" | "error",
  ): void {
    if (!this.clientSupportsSubagents()) {
      session.activeSubagents.clear();
      return;
    }
    const toolStatus = stopReason === "end_turn" ? "completed" : "failed";
    for (const [subagentCid, info] of session.activeSubagents) {
      if (info.completed) continue;
      info.completed = true;
      session.settleOpenToolCalls(toolStatus, { onlySessionId: subagentCid });
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: subagentCid,
        title: info.title,
        state: { state: "idle", stopReason },
      });
      this.emitStateUpdate(subagentCid, "idle", { stopReason });
    }
  }

  private emitUserMessageAck(sessionId: string, prompt: AcpPromptParams["prompt"]): void {
    if (this.negotiatedProtocolVersion < 2) return;
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "user_message",
      messageId: `user-${randomUUID()}`,
      content: prompt,
    });
  }

  private emitStateUpdate(
    sessionId: string,
    state: "running" | "requires_action" | "idle",
    opts?: {
      stopReason?: "end_turn" | "cancelled" | "error";
      usage?: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        thoughtTokens?: number;
      };
      error?: { code: number; message: string };
    },
  ): void {
    if (this.negotiatedProtocolVersion < 2) return;
    if (state === "idle") {
      this.emitSessionUpdate(sessionId, {
        sessionUpdate: "state_update",
        state: "idle",
        ...(opts?.stopReason ? { stopReason: opts.stopReason } : {}),
        ...(opts?.usage ? { usage: opts.usage } : {}),
        ...(opts?.error ? { error: opts.error } : {}),
      });
      return;
    }
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "state_update",
      state,
    });
  }

  private rejectPendingPermissions(sessionId?: string, reason = "Session closed or cancelled"): void {
    for (const [key, waiter] of this.pendingOutbound) {
      if (!sessionId || waiter.sessionId === sessionId) {
        this.pendingOutbound.delete(key);
        waiter.reject(new Error(reason));
      }
    }
  }

  private async enqueueSessionPrompt(sessionId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.sessionPromptQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.sessionPromptQueues.set(sessionId, next);
    try {
      await next;
    } finally {
      if (this.sessionPromptQueues.get(sessionId) === next) {
        this.sessionPromptQueues.delete(sessionId);
      }
    }
  }

  async shutdown(timeoutMs = 2000): Promise<void> {
    this.shuttingDown = true;
    this.rejectPendingPermissions(undefined, "ACP server shutting down");
    const sids = [...new Set([...this.sessions.keys(), ...this.inFlightLoads.keys()])];
    if (sids.length === 0) return;
    await Promise.race([
      Promise.allSettled(sids.map((sid) => this.teardownSession(sid))),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  private async teardownSession(sid: string, opts?: { deleteTelemetry?: boolean }): Promise<void> {
    if (sid) {
      this.teardownEpochBySession.set(sid, (this.teardownEpochBySession.get(sid) ?? 0) + 1);
    }
    const inFlight = sid ? this.inFlightLoads.get(sid) : undefined;
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    const session = this.sessions.get(sid);
    try {
      if (session) {
        this.sessions.delete(sid);
        if (this.lastSessionId === sid) {
          this.lastSessionId = [...this.sessions.keys()].at(-1) ?? null;
        }
        session.cancelEpoch += 1;
        this.rejectPendingPermissions(sid, "Session closed");
        session.settleOpenToolCalls("failed", { includeMcp: true });
        this.settleActiveSubagents(session, "cancelled");
        session.cancel();
        try {
          await this.executor.cancelTurn?.(session).catch(() => {});
          const pendingQueue = this.sessionPromptQueues.get(sid);
          if (pendingQueue) {
            await Promise.race([pendingQueue.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
          }
          await this.executor.onSessionClosed?.(session).catch(() => {});
          await Promise.resolve(this.onSessionUnregistered?.(sid)).catch(() => {});
        } finally {
          session.dispose();
        }
      }
    } finally {
      if (sid) {
        this.clearPersistedSlotFingerprints(sid);
      }
      if (opts?.deleteTelemetry && sid) {
        this.telemetry.deleteSession(sid);
      }
    }
  }

  private async sendOutboundRequest(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
    opts?: {
      signal?: AbortSignal;
      rejectOnAbort?: boolean;
      timeoutResult?: Record<string, unknown> | null;
      rejectAsNull?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const signal = opts?.signal;
    if (signal?.aborted) {
      if (opts?.rejectOnAbort) throw new Error(`${method} cancelled`);
      return null;
    }
    const id = this.nextOutboundId++;
    this.emitStateUpdate(sessionId, "requires_action");
    try {
      return await new Promise<Record<string, unknown> | null>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (this.pendingOutbound.delete(id)) {
            cleanup();
            this.send({ method: "$/cancel_request", params: { requestId: id } });
            if (opts?.rejectOnAbort) {
              reject(new Error(`${method} cancelled`));
            } else {
              resolve(null);
            }
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          if (this.pendingOutbound.delete(id)) {
            cleanup();
            this.send({ method: "$/cancel_request", params: { requestId: id } });
            resolve(opts?.timeoutResult ?? null);
          }
        }, this.permissionTimeoutMs);
        this.pendingOutbound.set(id, {
          sessionId,
          resolve: (v) => {
            cleanup();
            resolve(isPlainRecord(v) ? v : {});
          },
          reject: (err) => {
            cleanup();
            if (opts?.rejectAsNull) {
              resolve(null);
            } else {
              reject(err);
            }
          },
        });
        this.send({
          id,
          method,
          params: {
            sessionId,
            ...params,
          },
        });
      });
    } finally {
      if (!signal?.aborted && this.sessions.get(sessionId)?.activeTurn) {
        this.emitStateUpdate(sessionId, "running");
      }
    }
  }

  private async requestPermission(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
    signal?: AbortSignal,
  ): Promise<PermissionDecision> {
    if (signal?.aborted) return "reject_once";
    const correlatedId = toolCallId ?? `perm-${this.nextOutboundId}`;
    const session = this.sessions.get(sessionId);
    const desc = describeToolCall(toolName, args, session?.cwd ?? process.cwd(), {
      target: session?.getToolTarget(toolName),
      preEditText: session?.getPreEditText(toolCallId, toolName, args),
      protocolVersion: this.negotiatedProtocolVersion,
    });
    const toolCall = {
      toolCallId: correlatedId,
      name: toolName,
      title: desc.title,
      kind: desc.kind,
      ...(desc.locations ? { locations: desc.locations } : {}),
      ...(desc.content ? { content: desc.content } : {}),
      ...(desc._meta ? { _meta: desc._meta } : {}),
      rawInput: args,
    };
    const options = [
      { optionId: "allow_once", name: "Allow", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      { optionId: "reject_always", name: "Deny Always", kind: "reject_always" },
    ];
    const params =
      this.negotiatedProtocolVersion >= 2
        ? {
            title: desc.title,
            subject: { type: "tool_call", toolCall },
            options,
          }
        : {
            toolCall,
            options,
          };
    const response =
      (await this.sendOutboundRequest(sessionId, "session/request_permission", params, {
        signal,
        rejectOnAbort: true,
        timeoutResult: { outcome: { outcome: "cancelled" } },
      })) ?? {};
    const outcome = response.outcome as { outcome?: string; optionId?: string } | undefined;
    if (outcome?.outcome === "selected") {
      if (
        outcome.optionId === "allow_once" ||
        outcome.optionId === "allow_always" ||
        outcome.optionId === "reject_once" ||
        outcome.optionId === "reject_always"
      ) {
        return outcome.optionId;
      }
    }
    return "reject_once";
  }

  private async sendOutboundElicitation(
    sessionId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    return this.sendOutboundRequest(sessionId, "elicitation/create", params, {
      signal,
      rejectOnAbort: false,
      timeoutResult: null,
      rejectAsNull: true,
    });
  }

  /**
   * Bridges Gemini Web non-MCP confirmation cards (`154`, `158`, `167`, `172`, `bobbin:`)
   * to ACP `elicitation/create` when the client advertises `elicitation`
   * support, falling back cleanly to the `convUrl`/`authUrl` action hint text
   * if unsupported, declined, or cancelled.
   */
  private async requestConfirmCardElicitation(
    sessionId: string,
    card: ConfirmCardInfo,
    conversationUrl: string | null,
    signal?: AbortSignal,
  ): Promise<ConfirmCardDecision> {
    if (signal?.aborted) return "fallback";
    const elicitationCaps = this.clientCapabilities?.elicitation;
    if (!isPlainRecord(elicitationCaps)) return "fallback";

    const explicitSupportsText = (card as ConfirmCardInfo & { supportsTextConfirm?: boolean }).supportsTextConfirm;
    const supportsTextConfirm =
      explicitSupportsText !== undefined
        ? explicitSupportsText
        : card.kind === "vm_internet" || card.kind === "mcp";

    if (!supportsTextConfirm) {
      const targetUrl = card.authUrl || conversationUrl;
      if (elicitationCaps.url == null || elicitationCaps.url === false || !targetUrl) {
        return "fallback";
      }
      const elicitationId = `elicit-${card.kind}-${randomUUID()}`;
      const response = await this.sendOutboundElicitation(
        sessionId,
        {
          mode: "url",
          elicitationId,
          url: targetUrl,
          message: card.message,
        },
        signal,
      );
      if (response?.action === "accept") {
        this.send({
          method: "elicitation/complete",
          params: { elicitationId },
        });
        return "allow";
      }
      return "fallback";
    }

    if (elicitationCaps.form == null || elicitationCaps.form === false) {
      return "fallback";
    }
    const messageLines = [card.message, conversationUrl ? `Gemini Web: ${conversationUrl}` : null]
      .filter(Boolean)
      .join("\n");
    const response = await this.sendOutboundElicitation(
      sessionId,
      {
        mode: "form",
        message: messageLines,
        requestedSchema: {
          type: "object",
          title: card.header || "Confirmation required",
          properties: {
            decision: {
              type: "string",
              title: "Action",
              description: card.body || card.message,
              oneOf: [
                { const: "allow", title: "Allow" },
                { const: "deny", title: "Deny" },
              ],
            },
          },
          required: ["decision"],
        },
      },
      signal,
    );
    if (response?.action === "accept") {
      const content = response.content as Record<string, unknown> | undefined;
      if (content?.decision === "allow") return "allow";
      if (content?.decision === "deny") return "deny";
    }
    return "fallback";
  }

  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    // Handle responses to outbound server->client requests (e.g. session/request_permission).
    if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
      const waiter = this.pendingOutbound.get(msg.id);
      if (waiter) {
        this.pendingOutbound.delete(msg.id);
        if (msg.error) {
          waiter.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }

    const hasId = msg.id !== undefined;
    const id = msg.id ?? null;
    const reply = (payload: Record<string, unknown>) => {
      if (hasId) this.send({ id, ...payload });
    };

    if (typeof msg.method !== "string" || !msg.method) {
      reply({ error: { code: -32600, message: "Invalid Request: method must be a non-empty string" } });
      return;
    }
    if (
      msg.params !== undefined &&
      (typeof msg.params !== "object" || msg.params === null || Array.isArray(msg.params))
    ) {
      reply({ error: { code: -32602, message: "Invalid params: expected an object" } });
      return;
    }

    const method = msg.method;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    try {
      if (method === "$/cancel_request") {
        // Notification from client cancelling an in-flight request; acknowledge silently.
        const reqId = params.requestId as string | number | undefined;
        if (reqId !== undefined) {
          const waiter = this.pendingOutbound.get(reqId);
          if (waiter) {
            this.pendingOutbound.delete(reqId);
            waiter.reject(new Error("Cancelled by $/cancel_request"));
          }
        }
        return;
      }

      if (method === "initialize") {
        const initStarted = performance.now();
        let negotiatedVersion = 1;
        if (params.protocolVersion !== undefined) {
          if (typeof params.protocolVersion !== "number" || !Number.isInteger(params.protocolVersion)) {
            throw new RpcError(-32602, "protocolVersion must be an integer");
          }
          if (params.protocolVersion < 1) {
            throw new RpcError(-32022, `Unsupported protocolVersion: ${params.protocolVersion}`, {
              requested: params.protocolVersion,
              supported: [1, 2],
            });
          }
          negotiatedVersion = params.protocolVersion >= 2 ? 2 : 1;
        }
        this.negotiatedProtocolVersion = negotiatedVersion;
        const v1Caps = isPlainRecord(params.clientCapabilities) ? params.clientCapabilities : null;
        const v2Caps = isPlainRecord(params.capabilities) ? params.capabilities : null;
        if (v1Caps || v2Caps) {
          const merged: Record<string, unknown> = { ...(v1Caps ?? {}), ...(v2Caps ?? {}) };
          if (isPlainRecord(v1Caps?.session) && isPlainRecord(v2Caps?.session)) {
            merged.session = { ...v1Caps.session, ...v2Caps.session };
          }
          this.clientCapabilities = merged;
        }
        const v1Info = isPlainRecord(params.clientInfo) ? params.clientInfo : null;
        const v2Info = isPlainRecord(params.info) ? params.info : null;
        if (v2Info || v1Info) {
          this.clientInfo = v2Info ?? v1Info;
        }
        // Advertise http: true, acp: false to avoid T3 Code issue #30013 (pre-1.10 MCP-over-ACP bug).
        perfLog("acp_initialize", {
          elapsed_ms: Math.round(performance.now() - initStarted),
          client: this.clientInfo,
          protocol_version: negotiatedVersion,
        });
        if (negotiatedVersion >= 2) {
          reply({
            result: {
              protocolVersion: 2,
              info: { name: "gemini-web-acp", title: "Gemini Web ACP", version: pkg.version },
              capabilities: {
                session: {
                  prompt: { image: {}, audio: {}, embeddedContext: {} },
                  mcp: { stdio: {}, http: {} },
                  title: {},
                  delete: {},
                  fork: {},
                  additionalDirectories: {},
                },
              },
              authMethods: [],
            },
          });
          return;
        }
        reply({
          result: {
            protocolVersion: 1,
            agentInfo: { name: "gemini-web-acp", title: "Gemini Web ACP", version: pkg.version },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { embeddedContext: true, image: true, audio: true },
              mcpCapabilities: { http: true, sse: false, acp: false },
              sessionCapabilities: {
                title: {},
                close: {},
                resume: {},
                list: {},
                delete: {},
                fork: {},
                additionalDirectories: {},
              },
            },
            authMethods: [],
            availableModels: MODEL_SPECS.map((m) => ({
              modelId: m.id,
              name: m.name,
              description: m.description,
            })),
          },
        });
        return;
      }

      if (method === "authenticate") {
        const methodId = typeof params.methodId === "string" ? params.methodId.trim() : "";
        if (!methodId) {
          throw new RpcError(-32602, "Missing methodId");
        }
        throw new RpcError(-32602, `Unsupported authentication method: ${methodId}`);
      }

      if (method === "session/new") {
        const newSessionStarted = performance.now();
        const p = params as unknown as AcpNewSessionParams;
        const rawCwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
        if (rawCwd && !isAbsolute(rawCwd)) {
          throw new RpcError(-32602, `cwd must be an absolute path: ${rawCwd}`);
        }
        if (this.shuttingDown) {
          throw new RpcError(-32002, "Server shutting down");
        }
        const cwd = rawCwd || process.cwd();
        const rawAdditionalDirs = (p as { additionalDirectories?: unknown }).additionalDirectories;
        const additionalDirectories = Array.isArray(rawAdditionalDirs)
          ? rawAdditionalDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
          : undefined;
        const session = await SessionContext.create({
          cwd,
          modelId: typeof p.model === "string" ? p.model : undefined,
          mcpServers: p.mcpServers,
          permissionMode: p.permissionMode,
          delegationDepth: p.delegationDepth,
          threadId: p.threadId,
          ...(this.clientEnv ? { clientEnv: this.clientEnv } : {}),
          ...(additionalDirectories && additionalDirectories.length > 0 ? { additionalDirectories } : {}),
          config: this.config,
          getProtocolVersion: () => this.negotiatedProtocolVersion,
          emitUpdate: (sid, u) => this.emitSessionUpdate(sid, u),
          askPermission: (sid, toolName, args, tcId, sig) => this.requestPermission(sid, toolName, args, tcId, sig),
        });
        if (this.shuttingDown) {
          await session.dispose();
          throw new RpcError(-32002, "Server shutting down");
        }
        // If T3 Code creates a fresh ACP session on a thread that ALREADY had a Gemini
        // session (e.g. `pi -> gemini -> pi -> gemini` or restart), inherit its saved
        // per-(account, mode) conversation slots + history so we reuse the warm cached
        // Gemini chat instead of spawning a duplicate conversation. (Rollback/rewind is
        // checked on the first prompt and clears inherited slots if detected.)
        if (session.threadId) {
          const liveSiblingOwnsThread = [...this.sessions.values()].some(
            (s) => s.threadId === session.threadId,
          );
          if (!liveSiblingOwnsThread) {
            const prior = this.telemetry.findLatestReusableSessionByThreadId(session.threadId, session.cwd);
            if (prior && prior.session_id !== session.sessionId) {
              this.inheritThreadState(prior.session_id, prior, session);
            }
          }
        }
        this.sessions.set(session.sessionId, session);
        this.lastSessionId = session.sessionId;
        this.persistSession(session);
        await this.onSessionRegistered?.(session.sessionId);
        perfLog("acp_session_new", {
          elapsed_ms: Math.round(performance.now() - newSessionStarted),
          session_id: session.sessionId,
          model: session.model.id,
          mode: session.interactionMode,
          tool_count: session.getTools().length,
        });
        reply({
          result: {
            sessionId: session.sessionId,
            modes: session.toModeState(),
            models: session.toModelsState(),
            configOptions: session.toConfigOptions(this.negotiatedProtocolVersion),
          },
        });
        this.emitAvailableCommands(session);
        return;
      }

      if (method === "session/load" || method === "session/resume") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          throw new RpcError(-32602, "Missing sessionId");
        }
        const p = params as unknown as AcpNewSessionParams;
        const rawCwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
        if (rawCwd && !isAbsolute(rawCwd)) {
          throw new RpcError(-32602, `cwd must be an absolute path: ${rawCwd}`);
        }
        if (this.shuttingDown) {
          throw new RpcError(-32002, `Server shutting down: ${sid}`, { sessionId: sid });
        }
        const loadTeardownEpoch = this.teardownEpochBySession.get(sid) ?? 0;
        let session = this.sessions.get(sid) ?? null;
        const hitLiveSession = Boolean(session);
        let joinedInFlightLoad = false;
        const rawAdditionalDirs = (p as { additionalDirectories?: unknown }).additionalDirectories;
        const additionalDirectories = Array.isArray(rawAdditionalDirs)
          ? rawAdditionalDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
          : undefined;
        if (!session) {
          let pendingLoad = this.inFlightLoads.get(sid);
          if (pendingLoad) {
            joinedInFlightLoad = true;
          } else {
            const saved = this.telemetry.getSession(sid);
            if (!saved) {
              throw new RpcError(-32002, `Session not found: ${sid}`, { sessionId: sid });
            }
            const loadPromise = (async () => {
              const savedHasCleanTitle = Boolean(
                saved.title &&
                  !/<(?:user_request|user_message|t3_code_instructions)|^Context handoff\b/i.test(saved.title),
              );
              const created = await SessionContext.create({
                sessionId: saved.session_id,
                cwd: rawCwd || saved.cwd,
                modelId: typeof p.model === "string" ? p.model : saved.model_id,
                interactionMode: saved.interaction_mode,
                thinkingLevel: saved.thinking_level as "low" | "medium" | "high",
                title: saved.title,
                titleLockedByClient: savedHasCleanTitle,
                assignedAccountId: saved.account_id,
                conversationUrl: saved.conversation_url,
                hasSentFirstTurn: saved.has_sent_first_turn,
                mcpServers: p.mcpServers,
                permissionMode: p.permissionMode,
                delegationDepth: p.delegationDepth,
                threadId: p.threadId ?? saved.thread_id ?? undefined,
                ...(this.clientEnv ? { clientEnv: this.clientEnv } : {}),
                ...(additionalDirectories && additionalDirectories.length > 0 ? { additionalDirectories } : {}),
                config: this.config,
                getProtocolVersion: () => this.negotiatedProtocolVersion,
                emitUpdate: (sId, u) => this.emitSessionUpdate(sId, u),
                askPermission: (sId, toolName, args, tcId, sig) =>
                  this.requestPermission(sId, toolName, args, tcId, sig),
              });
              if (
                this.shuttingDown ||
                (this.teardownEpochBySession.get(sid) ?? 0) !== loadTeardownEpoch
              ) {
                created.dispose();
                throw new RpcError(-32002, `Session closed or deleted while loading: ${sid}`, {
                  sessionId: sid,
                });
              }
              const existing = this.sessions.get(sid);
              if (existing) {
                created.dispose();
                return existing;
              }
              created.cumulativeContextTokens = this.telemetry.getSessionContextTokens(
                created.sessionId,
                created.getContextWindowLimit(),
              );
              const savedSlots = this.telemetry.getConversationSlots(created.sessionId);
              if (savedSlots.length > 0) {
                created.loadSlots(savedSlots);
              } else if (saved.account_id && saved.conversation_url) {
                const lastMsgId = this.telemetry.getSessionMessages(created.sessionId, 100).at(-1)?.id ?? 0;
                created.setSlot({
                  accountId: saved.account_id,
                  interactionMode: saved.interaction_mode,
                  conversationUrl: saved.conversation_url,
                  lastSyncedMessageId: lastMsgId,
                });
              } else if (!created.conversationUrl && !created.hasSentFirstTurn) {
                const compactedMsg = this.telemetry.getSessionMessages(created.sessionId, 1)[0];
                if (compactedMsg?.tool_summary === "compacted_summary" && compactedMsg.content.trim()) {
                  created.pendingCompactionSummary = compactedMsg.content;
                  created.cumulativeContextTokens = Math.min(
                    created.getContextWindowLimit(),
                    countTokens(compactedMsg.content),
                  );
                }
              }
              if (created.interactionMode !== saved.interaction_mode) {
                created.conversationUrl =
                  created.getSlot(created.assignedAccountId, created.interactionMode)?.conversationUrl ?? null;
                if (created.hasSentFirstTurn) {
                  created.pendingModeHandoff = {
                    fromMode: saved.interaction_mode,
                    toMode: created.interactionMode,
                  };
                }
              } else if (created.hasSentFirstTurn) {
                const matchingSlot = created.getSlot(created.assignedAccountId, created.interactionMode);
                const latestMsg = this.telemetry.getSessionMessages(created.sessionId, 1)[0];
                if (!matchingSlot?.conversationUrl && !created.conversationUrl) {
                  if (latestMsg) {
                    created.pendingHandoffReason = "session_resume";
                  }
                } else if (
                  matchingSlot?.conversationUrl &&
                  typeof latestMsg?.id === "number" &&
                  matchingSlot.lastSyncedMessageId < latestMsg.id
                ) {
                  created.pendingHandoffReason = "mode_return";
                }
              }
              this.sessions.set(created.sessionId, created);
              return created;
            })().finally(() => {
              if (this.inFlightLoads.get(sid) === loadPromise) {
                this.inFlightLoads.delete(sid);
              }
            });
            this.inFlightLoads.set(sid, loadPromise);
            pendingLoad = loadPromise;
          }
          session = await pendingLoad;
        }
        if (
          this.shuttingDown ||
          (this.teardownEpochBySession.get(sid) ?? 0) !== loadTeardownEpoch ||
          this.sessions.get(sid) !== session
        ) {
          throw new RpcError(-32002, `Session closed or deleted while loading: ${sid}`, {
            sessionId: sid,
          });
        }
        if (hitLiveSession || joinedInFlightLoad) {
          await session.reconcileClientConfig({
            mcpServers: p.mcpServers,
            permissionMode: p.permissionMode,
          });
        }
        this.lastSessionId = session.sessionId;
        this.persistSession(session);
        await this.onSessionRegistered?.(session.sessionId);
        // Per ACP spec, session/load (v1) and session/resume with replayFrom (v2) MUST
        // replay prior conversation messages via session/update notifications BEFORE replying.
        const shouldReplay =
          method === "session/load" || (method === "session/resume" && params.replayFrom != null);
        if (shouldReplay) {
          const history = this.telemetry.getSessionMessages(session.sessionId, 100);
          const replayMeta = this.negotiatedProtocolVersion >= 2 ? { isReplay: true } : undefined;
          for (const entry of history) {
            if (!entry.content.trim()) continue;
            const messageId =
              this.negotiatedProtocolVersion >= 2
                ? `msg-${entry.turn_uuid ?? entry.id}-${entry.role}`
                : undefined;
            this.emitSessionUpdate(
              session.sessionId,
              {
                sessionUpdate: entry.role === "user" ? "user_message_chunk" : "agent_message_chunk",
                ...(messageId ? { messageId } : {}),
                content: { type: "text", text: entry.content },
              },
              replayMeta,
            );
          }
          if (this.clientSupportsReplayComplete() && params.replayFrom != null) {
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: "replay_complete",
            });
          }
        }
        this.emitStateUpdate(session.sessionId, session.activeTurn ? "running" : "idle");
        reply({
          result: {
            modes: session.toModeState(),
            models: session.toModelsState(),
            configOptions: session.toConfigOptions(this.negotiatedProtocolVersion),
          },
        });
        this.emitAvailableCommands(session);
        if (session.title) {
          this.emitSessionUpdate(session.sessionId, {
            sessionUpdate: "session_info_update",
            title: session.title,
            updatedAt: new Date().toISOString(),
          });
        }
        if (session.cumulativeContextTokens > 0) {
          this.emitUsageUpdate(session);
        }
        return;
      }

      if (method === "session/list") {
        const cwdFilter = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
        if (cwdFilter && !isAbsolute(cwdFilter)) {
          throw new RpcError(-32602, `cwd must be an absolute path: ${cwdFilter}`);
        }
        let offset = 0;
        if (params.cursor !== undefined && params.cursor !== null) {
          if (typeof params.cursor !== "string" || !/^\d+$/.test(params.cursor)) {
            throw new RpcError(-32602, `Invalid cursor: ${String(params.cursor)}`);
          }
          offset = Number.parseInt(params.cursor, 10);
        }
        const pageSize = 50;
        const rows = this.telemetry.listSessions(cwdFilter, pageSize + 1, offset);
        const hasMore = rows.length > pageSize;
        const page = hasMore ? rows.slice(0, pageSize) : rows;
        reply({
          result: {
            sessions: page.map((r) => ({
              sessionId: r.session_id,
              cwd: r.cwd,
              ...(r.title ? { title: r.title } : {}),
              ...(r.updated_at ? { updatedAt: r.updated_at } : {}),
            })),
            ...(hasMore ? { nextCursor: String(offset + pageSize) } : {}),
          },
        });
        return;
      }

      if (method === "session/delete") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          throw new RpcError(-32602, "Missing sessionId");
        }
        await this.teardownSession(sid, { deleteTelemetry: true });
        reply({ result: {} });
        return;
      }

      if (method === "session/fork") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          throw new RpcError(-32602, "Missing sessionId");
        }
        const p = params as unknown as AcpNewSessionParams;
        const rawCwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
        if (rawCwd && !isAbsolute(rawCwd)) {
          throw new RpcError(-32602, `cwd must be an absolute path: ${rawCwd}`);
        }
        if (this.shuttingDown) {
          throw new RpcError(-32002, "Server shutting down");
        }
        const source = this.sessions.get(sid) ?? null;
        const saved = source ? null : this.telemetry.getSession(sid);
        if (!source && !saved) {
          throw new RpcError(-32002, `Session not found: ${sid}`, { sessionId: sid });
        }
        const sourceHistory = this.telemetry.getSessionMessages(sid, 100);
        const forked = await SessionContext.create({
          cwd: rawCwd || (source?.cwd ?? saved?.cwd ?? process.cwd()),
          modelId: source?.model.id ?? saved?.model_id,
          interactionMode: source?.interactionMode ?? saved?.interaction_mode,
          thinkingLevel: source?.thinkingLevel ?? (saved?.thinking_level as "low" | "medium" | "high" | undefined),
          // Inherit the source title for ACP metadata, but do not push it back over the
          // title T3 created for the forked thread.
          title: source?.title ?? saved?.title ?? null,
          titleLockedByClient: true,
          assignedAccountId: source?.assignedAccountId ?? saved?.account_id ?? null,
          hasSentFirstTurn: sourceHistory.length > 0 || Boolean(source?.hasSentFirstTurn ?? saved?.has_sent_first_turn),
          mcpServers: p.mcpServers,
          permissionMode: p.permissionMode ?? source?.permissionMode,
          delegationDepth: p.delegationDepth ?? source?.delegationDepth,
          // Explicit null prevents inheriting the parent process's T3CODE_THREAD_ID env var.
          threadId: typeof p.threadId === "string" ? p.threadId : null,
          ...(this.clientEnv ? { clientEnv: this.clientEnv } : {}),
          config: this.config,
          getProtocolVersion: () => this.negotiatedProtocolVersion,
          emitUpdate: (sId, u) => this.emitSessionUpdate(sId, u),
          askPermission: (sId, toolName, args, tcId, sig) => this.requestPermission(sId, toolName, args, tcId, sig),
        });
        if (this.shuttingDown) {
          await forked.dispose();
          throw new RpcError(-32002, "Server shutting down");
        }
        // ACP session/fork must retain the source session's conversation context in an
        // independent session. Copy history into the fork (NEVER inherit parent
        // conversationSlots); the first fork prompt opens a fresh Gemini chat seeded
        // with a full `<context_handoff reason="fork">` block.
        if (sourceHistory.length > 0) {
          try {
            this.telemetry.copySessionMessages(sid, forked.sessionId, 100);
            forked.pendingHandoffReason = "fork";
          } catch (err) {
            logStderr("acp", `Failed to copy fork history ${sid} -> ${forked.sessionId}: ${String(err)}`);
          }
        }
        forked.cumulativeContextTokens =
          source?.cumulativeContextTokens ??
          this.telemetry.getSessionContextTokens(sid, forked.getContextWindowLimit());
        this.sessions.set(forked.sessionId, forked);
        this.lastSessionId = forked.sessionId;
        this.persistSession(forked);
        await this.onSessionRegistered?.(forked.sessionId);
        reply({
          result: {
            sessionId: forked.sessionId,
            modes: forked.toModeState(),
            models: forked.toModelsState(),
            configOptions: forked.toConfigOptions(this.negotiatedProtocolVersion),
          },
        });
        this.emitAvailableCommands(forked);
        return;
      }

      if (method === "session/set_mode") {
        const session = this.requireSession(params.sessionId);
        if (typeof params.modeId !== "string" || (params.modeId !== "chat" && params.modeId !== "task")) {
          throw new RpcError(-32602, `Invalid modeId: ${String(params.modeId ?? "")}`);
        }
        const prevMode = session.interactionMode;
        session.setMode(params.modeId);
        this.persistSession(session);
        this.emitSessionStateUpdates(session, prevMode);
        reply({ result: {} });
        return;
      }

      if (method === "session/set_model") {
        const session = this.requireSession(params.sessionId);
        const modelId =
          typeof params.modelId === "string"
            ? params.modelId
            : typeof params.model === "string"
              ? params.model
              : "";
        if (!isKnownModelId(modelId)) {
          throw new RpcError(-32602, `Unknown modelId: ${modelId || "(missing)"}`);
        }
        const prevMode = session.interactionMode;
        session.setModel(modelId);
        this.persistSession(session);
        this.emitSessionStateUpdates(session, prevMode);
        reply({ result: {} });
        return;
      }

      if (method === "session/set_config_option") {
        const session = this.requireSession(params.sessionId);
        const configId = typeof params.configId === "string" ? params.configId : "";
        const value = typeof params.value === "string" ? params.value : "";
        const prevMode = session.interactionMode;
        if (configId === "model") {
          if (!isKnownModelId(value)) {
            throw new RpcError(-32602, `Unknown model value: ${value}`);
          }
          session.setModel(value);
        } else if (configId === "mode" || configId === "_t3/session-mode") {
          if (value !== "chat" && value !== "task") {
            throw new RpcError(-32602, `Invalid mode value: ${value}`);
          }
          session.setMode(value);
        } else if (configId === "thinking" || configId === "reasoning" || configId === "thought_level") {
          if (session.interactionMode === "task") {
            throw new RpcError(-32602, "Thinking level is not configurable in Task mode.");
          }
          const norm = value.trim().toLowerCase();
          if (!(THINKING_LEVELS as readonly string[]).includes(norm)) {
            throw new RpcError(-32602, `Invalid thinking level: ${value}`);
          }
          session.setThinkingLevel(norm);
        } else {
          throw new RpcError(-32602, `Unknown configId: ${configId}`);
        }
        this.persistSession(session);
        this.emitSessionStateUpdates(session, prevMode);
        reply({
          result: {
            configOptions: session.toConfigOptions(this.negotiatedProtocolVersion),
          },
        });
        return;
      }

      if (method === "session/set_title") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          throw new RpcError(-32602, "Missing or invalid sessionId");
        }
        if (typeof params.title !== "string") {
          throw new RpcError(-32602, "title must be a string");
        }
        const nextTitle = params.title.trim();
        if (!nextTitle) {
          throw new RpcError(-32602, "title must be non-empty");
        }
        const session = this.sessions.get(sid);
        if (session) {
          session.title = nextTitle;
          session.titleLockedByClient = true;
          this.persistSession(session);
          this.emitSessionUpdate(session.sessionId, {
            sessionUpdate: "session_info_update",
            title: session.title,
            updatedAt: new Date().toISOString(),
          });
          reply({ result: { title: nextTitle } });
          return;
        }
        const saved = this.telemetry.getSession(sid);
        if (!saved) {
          throw new RpcError(-32002, `Session not found: ${sid}`, { sessionId: sid });
        }
        this.telemetry.updateSessionTitle(sid, nextTitle);
        reply({ result: { title: nextTitle } });
        return;
      }

      if (method === "session/close") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          throw new RpcError(-32602, "Missing sessionId");
        }
        await this.teardownSession(sid);
        reply({ result: {} });
        return;
      }

      if (method === "session/cancel") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        const session = sid ? (this.sessions.get(sid) ?? null) : null;
        if (session) {
          session.cancelEpoch += 1;
          this.rejectPendingPermissions(session.sessionId, "Turn cancelled");
          session.settleOpenToolCalls("failed", { includeMcp: true });
          this.settleActiveSubagents(session, "cancelled");
          session.cancel();
          await this.executor.cancelTurn?.(session);
        }
        reply({ result: {} });
        return;
      }

      if (method === "session/prompt") {
        const p = params as unknown as AcpPromptParams;
        if (!Array.isArray(p.prompt)) {
          throw new RpcError(-32602, "prompt must be an array of ContentBlock");
        }
        const session = this.requireSession(p.sessionId);
        const enqueuedEpoch = session.cancelEpoch;
        await this.enqueueSessionPrompt(session.sessionId, async () => {
          if (session.cancelEpoch !== enqueuedEpoch || !this.sessions.has(session.sessionId)) {
            this.emitUserMessageAck(session.sessionId, p.prompt);
            this.emitStateUpdate(session.sessionId, "idle", {
              stopReason: "cancelled",
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            });
            reply({
              result: {
                stopReason: "cancelled",
                usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              },
            });
            return;
          }
          await this.handlePromptTurn(hasId ? id : undefined, session, p, enqueuedEpoch);
        });
        return;
      }

      reply({ error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
      logStderr("acp", `Error handling ${method}: ${String(err)}`);
      if (hasId) {
        if (err instanceof RpcError) {
          this.send({
            id,
            error: {
              code: err.code,
              message: err.message,
              ...(err.data !== undefined ? { data: err.data } : {}),
            },
          });
        } else {
          const cleanErr = stripLeadingErrorPrefix(err instanceof Error ? err.message : String(err)) || "Internal error";
          this.send({ id, error: { code: -32603, message: cleanErr } });
        }
      }
    }
  }

  private async handlePromptTurn(
    id: string | number | null | undefined,
    session: SessionContext,
    p: AcpPromptParams,
    enqueuedEpoch?: number,
  ): Promise<void> {
    const hasId = id !== undefined;
    const sendReply = (payload: Record<string, unknown>) => {
      if (hasId) this.send({ id, ...payload });
    };
    const extracted = extractPromptPayload(p.prompt ?? []);
    const rawPrompt = extracted.text;
    perfLog("prompt_received", {
      session_id: session.sessionId,
      prompt_chars: rawPrompt.length,
    });
    const cleanupExtractedTempFiles = () => {
      for (const f of extracted.tempFiles) {
        try {
          unlinkSync(f);
        } catch {
          // Ignore temp cleanup failure.
        }
      }
      extracted.tempFiles.length = 0;
    };

    try {
    this.emitUserMessageAck(session.sessionId, p.prompt ?? []);
    // Handle /compact (T3 Code compactViaAdvertisedCommand) by summarizing and resetting to a fresh chat.
    const compactMatch = /^\/compact(?:\s+([\s\S]+))?$/i.exec(rawPrompt.trim());
    if (compactMatch) {
      this.emitStateUpdate(session.sessionId, "running");
      const focus = (compactMatch[1] ?? "").trim();
      const compactionId = `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      this.emitCompactionUpdate(session.sessionId, {
        compactionId,
        status: "in_progress",
      });
      if (!session.hasSentFirstTurn) {
        const msg = "Nothing to compact yet — this session has no prior turns.";
        this.emitCompactionUpdate(session.sessionId, {
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: msg }],
        });
        const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        this.emitStateUpdate(session.sessionId, "idle", { stopReason: "end_turn", usage: zeroUsage });
        sendReply({
          result: {
            stopReason: "end_turn",
            usage: zeroUsage,
          },
        });
        return;
      }
      const summaryPrompt =
        "Summarize this conversation into a concise, self-contained technical handoff for a fresh Gemini chat session. Include: (1) current goal, (2) files modified/inspected with absolute paths, (3) key decisions & findings, (4) exact next steps. Do NOT call any tools." +
        (focus ? `\n\nFocus especially on: ${focus}` : "");
      const turn = session.beginTurn(summaryPrompt);
      try {
        await Promise.resolve(this.onSessionRegistered?.(session.sessionId)).catch(() => {});
        const sumResult = await this.executor.runTurn({
          session,
          promptText: summaryPrompt,
          getHandoffContext: () => this.telemetry.getSessionMessages(session.sessionId, 60),
          signal: session.abortController!.signal,
          onChunk: (delta) => {
            if (delta) turn.textOutputChunks.push(delta);
          },
          onThought: (delta) => {
            if (delta) turn.thoughtChunks.push(delta);
          },
          onNotice: (n) => this.emitNotice(session.sessionId, n),
          onStateChange: () => {
            this.persistSession(session);
            this.emitSessionStateUpdates(session);
          },
        });
        const summary = (
          turn.textOutputChunks.length > 0 ? turn.textOutputChunks.join("") : sumResult.text
        ).trim();
        if (sumResult.status === "cancelled" || session.abortController?.signal.aborted) {
          this.emitCompactionUpdate(session.sessionId, {
            compactionId,
            status: "failed",
            error: "Compaction cancelled",
          });
          const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
          this.emitStateUpdate(session.sessionId, "idle", { stopReason: "cancelled", usage: zeroUsage });
          sendReply({
            result: {
              stopReason: "cancelled",
              usage: zeroUsage,
            },
          });
          return;
        }
        if (!summary || (sumResult.status !== "ok" && sumResult.status !== "downgraded")) {
          throw new Error(
            sumResult.errorMessage || summary || `Compaction summary failed (${sumResult.status})`,
          );
        }
        const promptTokens = session.ensurePromptTokens();
        const textOutputTokens = countTokens(summary);
        const thoughtTokens = countTokens(turn.thoughtChunks.join(""));
        const totalInputTokens = promptTokens + turn.mcpResultTokens;
        const totalOutputTokens = textOutputTokens + turn.mcpCallTokens + thoughtTokens;
        const latencyMs = Date.now() - turn.startedAt;
        try {
          this.telemetry?.recordTurn({
            turn_uuid: turn.turnUuid,
            session_id: session.sessionId,
            thread_id: session.threadId,
            account_id: sumResult.accountId,
            account_tier: sumResult.accountTier,
            account_billing_kind: this.getAccountBillingKind(sumResult.accountId),
            driver: sumResult.driver ?? this.config.gemini_http.driver,
            interaction_mode: session.interactionMode,
            thinking_level: session.thinkingLevel,
            requested_model: session.model.accountModel,
            observed_model: sumResult.observedModel ?? null,
            prompt_tokens: promptTokens,
            mcp_result_tokens: turn.mcpResultTokens,
            total_input_tokens: totalInputTokens,
            text_output_tokens: textOutputTokens,
            mcp_call_tokens: turn.mcpCallTokens,
            total_output_tokens: totalOutputTokens,
            mcp_call_count: turn.mcpCallCount,
            latency_ms: latencyMs,
            usage_5h_delta_pct: sumResult.usage5hDeltaPct ?? null,
            usage_weekly_delta_pct: sumResult.usageWeeklyDeltaPct ?? null,
            status: sumResult.status,
          });
        } catch (err) {
          logStderr("telemetry", `Failed to record compaction turn ${turn.turnUuid}: ${String(err)}`);
        }
        await this.executor.releaseTab?.(session);
        const sessionPresent = this.sessions.has(session.sessionId);
        const compactCancelled =
          !sessionPresent ||
          (enqueuedEpoch !== undefined && session.cancelEpoch !== enqueuedEpoch) ||
          Boolean(session.abortController?.signal.aborted);
        if (compactCancelled) {
          if (sessionPresent) {
            this.emitCompactionUpdate(session.sessionId, {
              compactionId,
              status: "failed",
              error: "Compaction cancelled",
            });
          }
          const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
          this.emitStateUpdate(session.sessionId, "idle", { stopReason: "cancelled", usage: zeroUsage });
          sendReply({
            result: {
              stopReason: "cancelled",
              usage: zeroUsage,
            },
          });
          return;
        }
        session.resetForCompaction(summary);
        this.telemetry.deleteConversationSlots(session.sessionId);
        this.clearPersistedSlotFingerprints(session.sessionId);
        try {
          this.telemetry.replaceSessionMessages(session.sessionId, summary);
        } catch (err) {
          logStderr(
            "telemetry",
            `Failed to replace session messages after compaction for ${session.sessionId}: ${String(err)}`,
          );
        }
        this.persistSession(session);
        this.emitCompactionUpdate(session.sessionId, {
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: summary }],
        });
        this.emitUsageUpdate(session);
        const compactUsage = {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          totalTokens: totalInputTokens + totalOutputTokens,
          ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
        };
        this.emitStateUpdate(session.sessionId, "idle", { stopReason: "end_turn", usage: compactUsage });
        sendReply({
          result: {
            stopReason: "end_turn",
            usage: compactUsage,
          },
        });
      } catch (err) {
        const aborted = session.abortController?.signal.aborted;
        const cleanErr = stripLeadingErrorPrefix(err instanceof Error ? err.message : String(err)) || "Compaction failed";
        this.emitCompactionUpdate(session.sessionId, {
          compactionId,
          status: "failed",
          error: cleanErr,
        });
        if (aborted) {
          const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
          this.emitStateUpdate(session.sessionId, "idle", { stopReason: "cancelled", usage: zeroUsage });
          sendReply({
            result: {
              stopReason: "cancelled",
              usage: zeroUsage,
            },
          });
        } else {
          this.emitStateUpdate(session.sessionId, "idle", {
            stopReason: "error",
            error: { code: -32603, message: cleanErr },
          });
          sendReply({
            error: {
              code: -32603,
              message: cleanErr,
            },
          });
        }
      } finally {
        session.endTurn();
      }
      return;
    }

    // Handle local instant slash commands without burning Gemini Web quota.
    const slashMatch = /^\/(model|mode|thinking|stats|usage|sessions|handoff)(?:\s+([^\n]+))?\s*$/i.exec(rawPrompt.trim());
    if (slashMatch) {
      this.emitStateUpdate(session.sessionId, "running");
      const cmd = slashMatch[1]!.toLowerCase();
      const args = (slashMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
      const arg = args[0] ?? "";
      let reply = "";
      if (cmd === "model" && arg) {
        if (!isKnownModelId(arg)) {
          reply = `Unknown model \`${arg}\`. Valid models: ${MODEL_SPECS.map((m) => `\`${m.id}\``).join(", ")}.`;
        } else {
          const prevMode = session.interactionMode;
          const m = session.setModel(arg);
          this.persistSession(session);
          this.emitSessionStateUpdates(session, prevMode);
          reply = `Switched model to \`${m.id}\` (mode: \`${m.interactionMode}\`).`;
        }
      } else if (cmd === "mode" && arg) {
        const normMode = arg.toLowerCase();
        if (normMode !== "chat" && normMode !== "task") {
          reply = `Invalid mode \`${arg}\`. Valid modes: \`chat\`, \`task\`.`;
        } else {
          const prevMode = session.interactionMode;
          const mode = session.setMode(normMode);
          this.persistSession(session);
          this.emitSessionStateUpdates(session, prevMode);
          reply = `Switched mode to \`${mode}\`.`;
        }
      } else if (cmd === "thinking" && arg) {
        if (session.interactionMode === "task") {
          reply = "Thinking level is not configurable in Task mode.";
        } else {
          const normLevel = arg.toLowerCase();
          if (!(THINKING_LEVELS as readonly string[]).includes(normLevel)) {
            reply = `Invalid thinking level \`${arg}\`. Valid levels: ${THINKING_LEVELS.map((l) => `\`${l}\``).join(", ")}.`;
          } else {
            const prevMode = session.interactionMode;
            const level = session.setThinkingLevel(normLevel);
            this.persistSession(session);
            this.emitSessionStateUpdates(session, prevMode);
            reply = `Set thinking level to \`${level}\`.`;
          }
        }
      } else if (cmd === "stats") {
        reply = "```text\n" + formatDailyStats(this.telemetry.getDailyStats(arg || undefined)) + "\n```";
      } else if (cmd === "sessions") {
        reply = "```text\n" + formatSessionsList(this.telemetry.listSessions(arg || session.cwd), "table") + "\n```";
      } else if (cmd === "handoff") {
        const history = this.telemetry.getSessionMessages(session.sessionId, 80);
        const block = buildContextHandoffBlock({
          reason: "manual",
          cwd: session.cwd,
          title: session.title,
          fromMode: session.interactionMode,
          history,
          maxChars: 14_000,
        });
        reply = block
          ? `### Context Handoff\n\n\`\`\`markdown\n${block}\n\`\`\``
          : "No recorded turns in this session yet — nothing to hand off.";
      } else if (cmd === "usage") {
        const wantsLive = args.some((a) => a.toLowerCase() === "live" || a.toLowerCase() === "refresh");
        const filterAccount = args.find((a) => a.toLowerCase() !== "live" && a.toLowerCase() !== "refresh");
        if (wantsLive && this.executor.scrapeUsage) {
          const count = await this.executor.scrapeUsage(filterAccount);
          logStderr("usage", `Live /usage refreshed (${count} windows captured)`);
        }
        const accounts = loadAccounts();
        const rows = this.telemetry.getAccountUsageSummaries(accounts, filterAccount);
        reply =
          `### Per-Account Gemini Usage${wantsLive ? " (live refreshed)" : " (cached SQLite)"}\n\n` +
          formatAccountUsage(rows, "md") +
          (rows.every((r) => r.five_hour_remaining_pct === null)
            ? "\n\n_No live quota snapshots yet. Run `/usage live` or `gemini-web-acp usage --live` (direct `jSf9Qc` RPC, no browser required)._"
            : "");
      } else {
        reply = `Current: model=\`${session.model.id}\`, mode=\`${session.interactionMode}\`, thinking=\`${session.thinkingLevel}\`.`;
      }
      const slashMessageId = this.negotiatedProtocolVersion >= 2 ? `msg-${randomUUID()}` : undefined;
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        ...(slashMessageId ? { messageId: slashMessageId } : {}),
        content: { type: "text", text: reply },
      });
      const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      this.emitStateUpdate(session.sessionId, "idle", { stopReason: "end_turn", usage: zeroUsage });
      sendReply({
        result: {
          stopReason: "end_turn",
          ...(slashMessageId ? { messageId: slashMessageId } : {}),
          usage: zeroUsage,
        },
      });
      return;
    }

    // Check for rollback/rewind handoffs unconditionally (both on inherited thread
    // sessions and active sessions) so rolled-back future turns are never leaked from
    // an older Gemini Web chat. On forward harness returns (`pi -> gemini -> pi -> gemini`),
    // reuse the cached Gemini chat and wrap only the missed delta.
    let effectiveRawPrompt = rawPrompt;
    const inboundHandoff = parseInboundHandoff(rawPrompt);
    const wasInherited = session.inheritedFromThread;
    if (isRollbackOrRewindHandoff(rawPrompt)) {
      logStderr("acp", `Detected rollback/rewind handoff on ${session.sessionId}; clearing slots for fresh chat`);
      await this.executor.releaseTab?.(session);
      if (
        (enqueuedEpoch !== undefined && session.cancelEpoch !== enqueuedEpoch) ||
        !this.sessions.has(session.sessionId)
      ) {
        const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        this.emitStateUpdate(session.sessionId, "idle", {
          stopReason: "cancelled",
          usage: zeroUsage,
        });
        sendReply({
          result: {
            stopReason: "cancelled",
            usage: zeroUsage,
          },
        });
        return;
      }
      session.inheritedFromThread = false;
      session.clearSlots();
      this.telemetry.deleteConversationSlots(session.sessionId);
      this.clearPersistedSlotFingerprints(session.sessionId);
      this.telemetry.clearSessionMessages(session.sessionId);
      session.conversationUrl = null;
      session.hasSentFirstTurn = false;
      session.pendingModeHandoff = null;
      session.pendingHandoffReason = null;
      session.consumeCompactionSummary();
      session.cumulativeContextTokens = 0;
    } else if (session.inheritedFromThread) {
      session.inheritedFromThread = false;
      const reusableSlot = session.getSlot(session.assignedAccountId, session.interactionMode);
      if (inboundHandoff.hasHandoff && reusableSlot) {
        effectiveRawPrompt = formatHarnessReturnPrompt(inboundHandoff);
        logStderr(
          "acp",
          `Reusing cached Gemini chat for thread ${session.threadId} on harness return (${reusableSlot.conversationUrl})`,
        );
      }
    }

    // Discover skills, inline small `<skill>` bodies directly, and attach large `SKILL.md`
    // files via `docPaths` so Gemini Web's inline prompt-text cap is never exceeded.
    const MAX_SINGLE_INLINE_SKILL_CHARS = 4_000;
    const MAX_TOTAL_INLINE_SKILL_CHARS = 8_000;
    const discoveredSkills = discoverSkills(session.cwd);
    const refSkills = matchReferencedSkills(rawPrompt, discoveredSkills);
    const compactionSummary = session.pendingCompactionSummary;
    const promptParts: string[] = [];
    const docPaths = [...extracted.docPaths];
    if (compactionSummary) {
      promptParts.push(`[Compacted conversation context from previous turns:\n${compactionSummary}\n]`);
    }
    if (refSkills.length > 0) {
      let inlinedSkillChars = 0;
      const skillBlocks = refSkills.map((s) => {
        const body = readSkillBody(s);
        if (!body) {
          return `[Skill referenced: ${s.name} -> read ${s.skillFile} before proceeding]`;
        }
        if (
          body.length <= MAX_SINGLE_INLINE_SKILL_CHARS &&
          inlinedSkillChars + body.length <= MAX_TOTAL_INLINE_SKILL_CHARS
        ) {
          inlinedSkillChars += body.length;
          return `<skill name="${s.name}" path="${s.skillFile}">\n${body}\n</skill>`;
        }
        if (!docPaths.includes(s.skillFile)) {
          docPaths.push(s.skillFile);
        }
        return `<skill name="${s.name}" path="${s.skillFile}" attached="true">Full skill instructions (${body.length} chars) are attached as "${basename(s.skillFile)}". Follow them completely.</skill>`;
      });
      promptParts.push(skillBlocks.join("\n\n"));
    }
    promptParts.push(effectiveRawPrompt);
    const promptText = promptParts.join("\n\n");
    const buildSystemContext = () =>
      buildTurn1ContextBlock({
        cwd: session.cwd,
        userMcpConfigs: session.getUserMcpConfigs(),
        skills: discoveredSkills,
      });
    const willOpenNewChat = !session.hasSentFirstTurn || !session.conversationUrl;
    const systemContext = willOpenNewChat ? buildSystemContext() : undefined;

    // If T3 Code sent an inbound cross-harness/rollback handoff, the thread already has its own
    // title in T3 Code — lock it so we never overwrite it with "Context handoff (...)".
    if (parseInboundHandoff(rawPrompt).hasHandoff || /^Context handoff\b/i.test(rawPrompt.trim())) {
      session.titleLockedByClient = true;
    }

    // Derive a clean fallback title locally for ACP session/list and telemetry,
    // but DO NOT call `session.renameT3Thread(derived)` with a truncated first prompt:
    // calling `t3_thread_update(rename)` sets `titleRenamed: true` in T3 Code and blocks
    // T3 Code's ThreadTitleRegenerationService from generating a proper AI title.
    const dirtyTitle = Boolean(
      session.title && /<(?:user_request|user_message|t3_code_instructions)|^Context handoff\b/i.test(session.title),
    );
    if ((!session.title || dirtyTitle) && !session.titleLockedByClient) {
      const derived = deriveSessionTitle(rawPrompt);
      if (derived && !/^Context handoff\b/i.test(derived)) {
        session.title = derived;
        this.persistSession(session);
      }
    }

    const turn = session.beginTurn(systemContext ? `${systemContext}\n\n${promptText}` : promptText);
    const agentMessageId = this.negotiatedProtocolVersion >= 2 ? `msg-${turn.turnUuid}` : undefined;
    const thoughtMessageId = this.negotiatedProtocolVersion >= 2 ? `thought-${turn.turnUuid}` : undefined;
    this.emitStateUpdate(session.sessionId, "running");

    // Per-turn projection state for native VM tools, background subagents, and live plans.
    let nativeToolSeq = 0;
    const openBashToolCallIds: string[] = [];
    const invokeSubagentByHash = new Map<string, string[]>();
    const unboundInvokeSubagentIds: string[] = [];
    const subagentParentToolByCid = new Map<string, string>();
    const emittedSubagentTools = new Map<string, Set<string>>();
    let lastEmittedPlanKey = "";

    const handleNativeToolUpdate = (update: NativeToolUpdateEvent) => {
      if (update.kind === "vm_bash") {
        const cmd = update.command ?? "";
        const out = safeSliceUtf16(update.output ?? "", 4000);
        const title = cmd ? `Run: ${safeSliceUtf16(cmd.replace(/\s+/g, " ").trim(), 64)}` : "Run VM bash command";
        const content = out ? [{ type: "content", content: { type: "text", text: out } }] : undefined;
        const existingId = openBashToolCallIds.shift();
        if (existingId) {
          session.markNativeToolCallSettled(existingId);
          this.emitSessionUpdate(session.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: existingId,
            name: "vm.execute_bash",
            title,
            kind: "execute",
            status: "completed",
            rawInput: { command: cmd },
            ...(content ? { content } : {}),
            ...(out ? { rawOutput: out } : {}),
          });
        } else {
          const toolCallId = `native-bash-${turn.turnUuid.slice(0, 8)}-${++nativeToolSeq}`;
          this.emitSessionUpdate(session.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId,
            name: "vm.execute_bash",
            title,
            kind: "execute",
            status: "completed",
            rawInput: { command: cmd },
            ...(content ? { content } : {}),
            ...(out ? { rawOutput: out } : {}),
          });
        }
        return;
      }

      if (update.kind === "skills_lookup") {
        const names = update.skills.map((s) => s.name).filter(Boolean);
        const toolCallId = `native-skills-${turn.turnUuid.slice(0, 8)}-${++nativeToolSeq}`;
        const title = names.length > 0 ? `Look up skills: ${names.join(", ").slice(0, 64)}` : "Look up skills";
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId,
          name: update.toolName || "lookup_skills",
          title,
          kind: "other",
          status: "completed",
          rawInput: { skills: names },
        });
        return;
      }

      const desc = describeNativeToolCall(update.namespace, update.toolName, update.explanation);
      const toolCallId = update.callId || `native-${turn.turnUuid.slice(0, 8)}-${++nativeToolSeq}`;
      const rawInput: Record<string, unknown> = {
        ...(update.explanation ? { explanation: update.explanation } : {}),
        ...(update.groupLabel ? { groupLabel: update.groupLabel } : {}),
      };
      if (desc.name === "vm.execute_bash") {
        openBashToolCallIds.push(toolCallId);
      } else if (desc.name === "invoke_subagent") {
        if (update.correlationHash) {
          const queue = invokeSubagentByHash.get(update.correlationHash);
          if (queue) {
            queue.push(toolCallId);
          } else {
            invokeSubagentByHash.set(update.correlationHash, [toolCallId]);
          }
        }
        unboundInvokeSubagentIds.push(toolCallId);
      }
      session.trackOpenNativeToolCall(toolCallId, session.sessionId);
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId,
        name: desc.name,
        title: desc.title,
        kind: desc.kind,
        status: "in_progress",
        rawInput,
      });
    };

    const resolveParentSubagentToolCallId = (sb: ParsedSubagentBlock, subagentCid: string): string => {
      const existing = subagentParentToolByCid.get(subagentCid);
      if (existing) return existing;
      if (sb.correlationHash) {
        const queue = invokeSubagentByHash.get(sb.correlationHash);
        const matched = queue?.shift();
        if (queue && queue.length === 0) {
          invokeSubagentByHash.delete(sb.correlationHash);
        }
        if (matched) {
          const idx = unboundInvokeSubagentIds.indexOf(matched);
          if (idx >= 0) unboundInvokeSubagentIds.splice(idx, 1);
          subagentParentToolByCid.set(subagentCid, matched);
          return matched;
        }
      }
      const nextUnbound = unboundInvokeSubagentIds.shift();
      if (nextUnbound) {
        subagentParentToolByCid.set(subagentCid, nextUnbound);
        return nextUnbound;
      }
      const createdId = `native-subagent-${subagentCid}`;
      subagentParentToolByCid.set(subagentCid, createdId);
      session.trackOpenNativeToolCall(createdId, session.sessionId);
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: createdId,
        name: "invoke_subagent",
        title: sb.title || "Run background subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { title: sb.title || "Background subagent" },
      });
      return createdId;
    };

    const handleSubagentUpdate = (sb: ParsedSubagentBlock) => {
      const subagentCid = sb.subagentCid || sb.correlationHash || `subagent-${turn.turnUuid.slice(0, 8)}-${++nativeToolSeq}`;
      const parentToolCallId = resolveParentSubagentToolCallId(sb, subagentCid);
      const isDone = sb.completed || sb.status === "completed";
      const prevSubagent = session.activeSubagents.get(subagentCid);
      const isFirstAnnouncement = !prevSubagent;
      const wasAlreadyCompleted = Boolean(prevSubagent?.completed);
      session.activeSubagents.set(subagentCid, { title: sb.title || null, completed: isDone });

      if (this.clientSupportsSubagents()) {
        const childStopReason = sb.status === "unknown" ? "error" : "end_turn";
        const childState = isDone
          ? { state: "idle", stopReason: childStopReason }
          : { state: "running" };
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: subagentCid,
          title: sb.title || null,
          ...(sb.summary ? { description: sb.summary } : {}),
          state: childState,
        });

        if (isFirstAnnouncement) {
          this.emitSessionUpdate(subagentCid, {
            sessionUpdate: "session_message",
            messageId: parentToolCallId,
            senderSessionId: session.sessionId,
            recipientSessionId: subagentCid,
            content: [{ type: "text", text: sb.summary || sb.title || "Background subagent" }],
          });
        }

        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: parentToolCallId,
          ...(sb.title ? { title: sb.title } : {}),
          status: isDone ? "completed" : "in_progress",
        });
        if (isDone) {
          session.markNativeToolCallSettled(parentToolCallId);
        }

        let seen = emittedSubagentTools.get(subagentCid);
        if (!seen) {
          seen = new Set<string>();
          emittedSubagentTools.set(subagentCid, seen);
        }
        for (const nested of sb.nestedTools) {
          const nKey = `${nested.callId ?? ""}:${nested.correlationHash ?? ""}:${nested.namespace}:${nested.toolName}:${nested.explanation}`;
          if (seen.has(nKey)) continue;
          seen.add(nKey);
          const nDesc = describeNativeToolCall(nested.namespace, nested.toolName, nested.explanation);
          const childToolCallId = nested.callId || `sub-${subagentCid}-${++nativeToolSeq}`;
          if (!isDone) {
            session.trackOpenNativeToolCall(childToolCallId, subagentCid);
          }
          this.emitSessionUpdate(subagentCid, {
            sessionUpdate: "tool_call",
            toolCallId: childToolCallId,
            name: nDesc.name,
            title: nDesc.title,
            kind: nDesc.kind,
            status: isDone ? "completed" : "in_progress",
            rawInput: {
              ...(nested.explanation ? { explanation: nested.explanation } : {}),
            },
          });
        }
        if (isDone) {
          session.settleOpenToolCalls("completed", { onlySessionId: subagentCid });
          if (!wasAlreadyCompleted) {
            this.emitStateUpdate(subagentCid, "idle", { stopReason: childStopReason });
          }
        }
      } else {
        // v1 client fallback: never send v2-only subagent_update or session content blocks.
        const summaryParts = [
          sb.title || "Background subagent",
          sb.nestedToolCount > 0 ? `(${sb.nestedToolCount} tool calls)` : null,
          sb.summary ? `— ${sb.summary}` : null,
        ].filter(Boolean);
        const textSummary = summaryParts.join(" ");
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: parentToolCallId,
          title: sb.title || "Run background subagent",
          status: isDone ? "completed" : "in_progress",
          ...(textSummary
            ? { content: [{ type: "content", content: { type: "text", text: textSummary } }] }
            : {}),
        });
        if (isDone) {
          session.markNativeToolCallSettled(parentToolCallId);
        }
      }
    };

    const handlePlanUpdate = (milestones: ParsedPlanMilestone[]) => {
      if (!milestones || milestones.length === 0) return;
      const planKey = milestones.map((m) => `${m.status}:${m.label}`).join("|");
      if (planKey === lastEmittedPlanKey) return;
      lastEmittedPlanKey = planKey;
      const entries = milestones.map((m) => ({
        content: m.label,
        priority: "medium" as const,
        status: m.status,
      }));
      const supportsPlanUpdate =
        this.negotiatedProtocolVersion >= 2 ||
        (this.clientCapabilities?.plan != null && this.clientCapabilities.plan !== false);
      if (supportsPlanUpdate) {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: `plan-${turn.turnUuid}`,
            entries,
          },
        });
      } else {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "plan",
          entries,
        });
      }
    };

    try {
      let result: PromptTurnResult;
      try {
        await Promise.resolve(this.onSessionRegistered?.(session.sessionId)).catch(() => {});
        result = await this.executor.runTurn({
          session,
          turnUuid: turn.turnUuid,
          promptText,
          systemContext,
          getSystemContext: buildSystemContext,
          imagePaths: extracted.imagePaths,
          docPaths,
          getHandoffContext: () => this.telemetry.getSessionMessages(session.sessionId, 60),
          signal: session.abortController!.signal,
          onChunk: (delta) => {
            if (!delta) return;
            turn.textOutputChunks.push(delta);
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: "agent_message_chunk",
              ...(agentMessageId ? { messageId: agentMessageId } : {}),
              content: { type: "text", text: delta },
            });
          },
          onThought: (delta) => {
            if (!delta) return;
            turn.thoughtChunks.push(delta);
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: "agent_thought_chunk",
              ...(thoughtMessageId ? { messageId: thoughtMessageId } : {}),
              content: { type: "text", text: delta },
            });
          },
          onNotice: (notice) => this.emitNotice(session.sessionId, notice),
          onStateChange: () => {
            openBashToolCallIds.length = 0;
            this.persistSession(session);
            this.emitSessionStateUpdates(session);
          },
          onNativeToolUpdate: handleNativeToolUpdate,
          onSubagentUpdate: handleSubagentUpdate,
          onPlanUpdate: handlePlanUpdate,
          onConfirmCard: ({ card, conversationUrl }) =>
            this.requestConfirmCardElicitation(
              session.sessionId,
              card,
              conversationUrl,
              session.abortController?.signal,
            ),
        });
      } catch (err) {
        const aborted = session.abortController?.signal.aborted;
        const cleanErr = stripLeadingErrorPrefix(err instanceof Error ? err.message : String(err)) || "Unknown error";
        result = {
          text: aborted ? "" : `Error: ${cleanErr}`,
          accountId: session.assignedAccountId ?? session.model.pinnedAccountId ?? "unknown",
          accountTier: session.model.tier,
          status: aborted ? "cancelled" : "error",
          errorMessage: aborted ? undefined : cleanErr,
        };
      }

      // Normalize any repeated leading "Error: Error:" prefix in executor-returned result.text.
      if (/^(?:Error:\s*){2,}/i.test(result.text.trim())) {
        result = { ...result, text: `Error: ${stripLeadingErrorPrefix(result.text)}` };
      }

      // If a turn failed outright (error / sandbox_full / rate_limited / schema_drift) before
      // streaming any assistant text, record telemetry and return a JSON-RPC error instead of
      // stopReason: "end_turn" or "refusal" (which T3 Code misinterprets as a completed turn).
      const failedWithoutStream =
        (result.status === "error" ||
          result.status === "sandbox_full" ||
          result.status === "rate_limited" ||
          result.status === "schema_drift") &&
        turn.textOutputChunks.length === 0;

      if (!failedWithoutStream && turn.textOutputChunks.length === 0 && result.text.trim().length > 0) {
        turn.textOutputChunks.push(result.text);
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          ...(agentMessageId ? { messageId: agentMessageId } : {}),
          content: { type: "text", text: result.text },
        });
      }
      const fullOutputText = failedWithoutStream
        ? ""
        : turn.textOutputChunks.length > 0
          ? turn.textOutputChunks.join("")
          : result.text;
      const promptTokens = session.ensurePromptTokens();
      const textOutputTokens = countTokens(fullOutputText);
      const thoughtTokens = countTokens(turn.thoughtChunks.join(""));
      const totalInputTokens = promptTokens + turn.mcpResultTokens;
      const totalOutputTokens = textOutputTokens + turn.mcpCallTokens + thoughtTokens;
      const latencyMs = Date.now() - turn.startedAt;

      if (result.artifacts && result.artifacts.length > 0) {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          ...(agentMessageId ? { messageId: agentMessageId } : {}),
          content: {
            type: "text",
            text: formatArtifactsMarkdown(session.cwd, result.artifacts),
          },
        });
      }

      try {
        this.telemetry.recordTurn({
          turn_uuid: turn.turnUuid,
          session_id: session.sessionId,
          thread_id: session.threadId,
          account_id: result.accountId,
          account_tier: result.accountTier,
          account_billing_kind: this.getAccountBillingKind(result.accountId),
          driver: result.driver ?? this.config.gemini_http.driver,
          interaction_mode: session.interactionMode,
          thinking_level: session.thinkingLevel,
          requested_model: session.model.accountModel,
          observed_model: result.observedModel ?? null,
          prompt_tokens: promptTokens,
          mcp_result_tokens: turn.mcpResultTokens,
          total_input_tokens: totalInputTokens,
          text_output_tokens: textOutputTokens,
          mcp_call_tokens: turn.mcpCallTokens,
          total_output_tokens: totalOutputTokens,
          mcp_call_count: turn.mcpCallCount,
          latency_ms: latencyMs,
          usage_5h_delta_pct: result.usage5hDeltaPct ?? null,
          usage_weekly_delta_pct: result.usageWeeklyDeltaPct ?? null,
          status: result.status,
        });
      } catch (err) {
        logStderr("telemetry", `Failed to record turn ${turn.turnUuid}: ${String(err)}`);
      }

      const turnReachedGemini =
        result.status === "ok" ||
        result.status === "downgraded" ||
        (result.status === "cancelled" &&
          (result.submittedToGemini === true ||
            Boolean(result.conversationUrl) ||
            turn.mcpCallCount > 0 ||
            fullOutputText.trim().length > 0)) ||
        (result.status === "error" &&
          result.submittedToGemini === true &&
          fullOutputText.trim().length > 0);

      if (result.conversationUrl && (turnReachedGemini || result.accountId === session.assignedAccountId)) {
        session.conversationUrl = result.conversationUrl;
      }
      if (
        turnReachedGemini &&
        result.accountId &&
        result.accountId !== "unknown" &&
        result.accountId !== "none"
      ) {
        session.assignedAccountId = result.accountId;
      }

      if (turnReachedGemini) {
        if (compactionSummary) {
          session.consumeCompactionSummary();
        }
        session.hasSentFirstTurn = true;
        // Persist clean user + assistant messages (including partial work from cancelled
        // turns!) so neither a cancel nor a subsequent mode/account switch loses context.
        let lastMsgId = 0;
        try {
          const cleanUser = extractCleanUserText(rawPrompt) || rawPrompt.trim();
          const recordedUserContent =
            inboundHandoff.hasHandoff && inboundHandoff.handoffBody
              ? `[Prior harness context (${inboundHandoff.handoffKind ?? "handoff"}): ${inboundHandoff.handoffBody.slice(0, 2500)}]\n\n${cleanUser}`
              : cleanUser;
          const sessionAlive = this.sessions.has(session.sessionId);
          if (recordedUserContent && sessionAlive) {
            lastMsgId = this.telemetry.recordSessionMessage({
              session_id: session.sessionId,
              turn_uuid: turn.turnUuid,
              role: "user",
              content: recordedUserContent,
              model_id: session.model.id,
              account_id: result.accountId,
              interaction_mode: session.interactionMode,
            });
          }
          const assistantContent =
            result.status === "cancelled"
              ? fullOutputText.trim()
                ? `${fullOutputText.trim()}\n\n[Turn stopped by user before completion]`
                : "[Turn stopped by user before completion]"
              : fullOutputText.trim();
          if (assistantContent && sessionAlive) {
            const assistantId = this.telemetry.recordSessionMessage({
              session_id: session.sessionId,
              turn_uuid: turn.turnUuid,
              role: "assistant",
              content: assistantContent,
              tool_summary: turn.toolSummaries.length > 0 ? turn.toolSummaries.join("; ") : null,
              model_id: session.model.id,
              account_id: result.accountId,
              interaction_mode: session.interactionMode,
            });
            if (assistantId > lastMsgId) lastMsgId = assistantId;
          }
        } catch (err) {
          logStderr("telemetry", `Failed to record session messages for ${turn.turnUuid}: ${String(err)}`);
        }

        const activeUrl = result.conversationUrl ?? session.conversationUrl;
        if (
          this.sessions.has(session.sessionId) &&
          activeUrl &&
          result.accountId &&
          result.accountId !== "unknown" &&
          result.accountId !== "none"
        ) {
          const syncedId =
            lastMsgId > 0
              ? lastMsgId
              : (this.telemetry.getSessionMessages(session.sessionId, 100).at(-1)?.id ?? 0);
          const prevSlot = session.getSlot(result.accountId, session.interactionMode);
          const sameConversation = prevSlot?.conversationUrl === activeUrl;
          const cursorRid = result.cursorRid ?? (sameConversation ? (prevSlot?.cursorRid ?? null) : null);
          const cursorRcid = result.cursorRcid ?? (sameConversation ? (prevSlot?.cursorRcid ?? null) : null);
          const controlToken = result.controlToken ?? (sameConversation ? (prevSlot?.controlToken ?? null) : null);
          session.setSlot({
            accountId: result.accountId,
            interactionMode: session.interactionMode,
            conversationUrl: activeUrl,
            lastSyncedMessageId: syncedId,
            cursorRid,
            cursorRcid,
            controlToken,
          });
        }
      } else if (
        this.sessions.has(session.sessionId) &&
        result.conversationUrl &&
        result.accountId &&
        result.accountId !== "unknown" &&
        result.accountId !== "none"
      ) {
        // Mid-stream stall / canned error returned a live cursor: persist (cid, rid, rcid, controlToken)
        // so restarts still resume the exact same Gemini conversation on this account.
        const prevSlot = session.getSlot(result.accountId, session.interactionMode);
        const sameConversation = prevSlot?.conversationUrl === result.conversationUrl;
        const syncedId = sameConversation ? (prevSlot?.lastSyncedMessageId ?? 0) : 0;
        const cursorRid = result.cursorRid ?? (sameConversation ? (prevSlot?.cursorRid ?? null) : null);
        const cursorRcid = result.cursorRcid ?? (sameConversation ? (prevSlot?.cursorRcid ?? null) : null);
        const controlToken = result.controlToken ?? (sameConversation ? (prevSlot?.controlToken ?? null) : null);
        session.setSlot({
          accountId: result.accountId,
          interactionMode: session.interactionMode,
          conversationUrl: result.conversationUrl,
          lastSyncedMessageId: syncedId,
          cursorRid,
          cursorRcid,
          controlToken,
        });
      }

      // Upgrade session title ONCE when Gemini Web generates a meaningful conversation title
      // for a brand-new thread (never on inherited/reused threads or subsequent mode/account switches,
      // and never if the client locked a custom title via session/set_title).
      if (
        !session.titleLockedByClient &&
        !session.hasUpgradedTitleFromGemini &&
        !wasInherited &&
        isMeaningfulGeminiTitle(result.conversationTitle) &&
        result.conversationTitle !== session.title
      ) {
        session.title = result.conversationTitle;
        session.hasUpgradedTitleFromGemini = true;
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "session_info_update",
          title: session.title,
          updatedAt: new Date().toISOString(),
        });
        void session.renameT3Thread(session.title);
      }

      this.persistSession(session);

      if (failedWithoutStream) {
        session.settleOpenToolCalls("failed", { includeMcp: true });
        this.settleActiveSubagents(session, "error");
        const cleanErrMsg = formatFailedTurnMessage(result);
        const errCode = result.status === "rate_limited" ? -32003 : -32603;
        this.emitStateUpdate(session.sessionId, "idle", {
          stopReason: "error",
          error: { code: errCode, message: cleanErrMsg },
        });
        sendReply({
          error: {
            code: errCode,
            message: cleanErrMsg,
            data: { status: result.status, accountId: result.accountId },
          },
        });
        return;
      }

      const stopReason = result.status === "cancelled" ? "cancelled" : "end_turn";
      if (result.status === "cancelled" || result.status === "error") {
        session.settleOpenToolCalls("failed", { includeMcp: true });
        this.settleActiveSubagents(session, result.status === "cancelled" ? "cancelled" : "error");
      } else {
        session.settleOpenToolCalls("completed", { includeMcp: false });
        this.settleActiveSubagents(session, "end_turn");
      }

      session.cumulativeContextTokens = Math.min(
        session.getContextWindowLimit(),
        session.cumulativeContextTokens + totalInputTokens + totalOutputTokens,
      );
      this.emitUsageUpdate(session);
      const sessionCaps = this.clientCapabilities?.session as Record<string, unknown> | undefined;
      if (sessionCaps?.tokenUsage) {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "token_usage",
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          totalTokens: totalInputTokens + totalOutputTokens,
          ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
        });
      }

      const standardUsage = {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
      };

      this.emitStateUpdate(session.sessionId, "idle", {
        stopReason,
        usage: standardUsage,
      });

      const response: AcpPromptResponseWithUsage & { messageId?: string } = {
        stopReason,
        ...(agentMessageId ? { messageId: agentMessageId } : {}),
        usage: standardUsage,
        _meta: {
          modelId: session.model.id,
          accountId: result.accountId,
          interactionMode: session.interactionMode,
          usage: standardUsage,
          usageBreakdown: {
            promptTokens,
            mcpResultTokens: turn.mcpResultTokens,
            mcpCallTokens: turn.mcpCallTokens,
            textOutputTokens,
          },
        },
      };
      sendReply({ result: response });
    } finally {
      openBashToolCallIds.length = 0;
      session.endTurn();
    }
    } finally {
      cleanupExtractedTempFiles();
    }
  }

  private inheritThreadState(
    priorSessionId: string,
    prior: {
      account_id: string | null;
      conversation_url: string | null;
      interaction_mode: "chat" | "task";
      has_sent_first_turn: boolean;
      model_id?: string | null;
    },
    target: SessionContext,
  ): void {
    try {
      const idMap = this.telemetry.copySessionMessages(priorSessionId, target.sessionId, 100);
      const maxNewId = [...idMap.values()].at(-1) ?? 0;
      const remapId = (oldId: number): number => {
        if (oldId <= 0) return 0;
        if (idMap.has(oldId)) return idMap.get(oldId)!;
        // If the exact watermark message was pruned, map to the highest copied id <= oldId.
        let best = 0;
        for (const [k, v] of idMap) {
          if (k <= oldId && v > best) best = v;
        }
        return best;
      };
      const priorSlots = this.telemetry.getConversationSlots(priorSessionId);
      const slotsToLoad =
        priorSlots.length > 0
          ? priorSlots.map((s) => ({
              accountId: s.account_id,
              interactionMode: s.interaction_mode,
              conversationUrl: s.conversation_url,
              lastSyncedMessageId: remapId(s.last_synced_message_id),
              cursorRid: s.cursor_rid ?? null,
              cursorRcid: s.cursor_rcid ?? null,
              controlToken: s.control_token ?? null,
            }))
          : prior.account_id && prior.conversation_url
            ? [
                {
                  accountId: prior.account_id,
                  interactionMode: prior.interaction_mode,
                  conversationUrl: prior.conversation_url,
                  lastSyncedMessageId: maxNewId,
                  cursorRid: null,
                  cursorRcid: null,
                  controlToken: null,
                },
              ]
            : [];
      for (const slot of slotsToLoad) {
        target.setSlot(slot);
        this.telemetry.upsertConversationSlot({
          session_id: target.sessionId,
          account_id: slot.accountId,
          interaction_mode: slot.interactionMode,
          conversation_url: slot.conversationUrl,
          last_synced_message_id: slot.lastSyncedMessageId,
          cursor_rid: slot.cursorRid ?? null,
          cursor_rcid: slot.cursorRcid ?? null,
          control_token: slot.controlToken ?? null,
        });
      }
      if (slotsToLoad.length > 0 || idMap.size > 0) {
        target.inheritedFromThread = true;
        target.titleLockedByClient = true;
        const priorModelSpec = prior.model_id ? resolveModelSpec(prior.model_id) : null;
        const tierMismatch = Boolean(priorModelSpec && priorModelSpec.tier !== target.model.tier);
        const inheritedAccount = prior.account_id ?? slotsToLoad[0]?.accountId ?? null;
        const pinnedConflict = Boolean(
          target.model.pinnedAccountId &&
            inheritedAccount &&
            inheritedAccount !== target.model.pinnedAccountId,
        );
        if (tierMismatch) {
          target.assignedAccountId = target.model.pinnedAccountId ?? null;
        } else if (pinnedConflict) {
          target.assignedAccountId = target.model.pinnedAccountId!;
        } else {
          target.assignedAccountId = inheritedAccount;
        }
        target.hasSentFirstTurn = prior.has_sent_first_turn || slotsToLoad.length > 0 || idMap.size > 0;
        const matchingSlot =
          tierMismatch ? null : target.getSlot(target.assignedAccountId, target.interactionMode);
        target.conversationUrl = matchingSlot?.conversationUrl ?? null;
        target.cumulativeContextTokens = this.telemetry.getSessionContextTokens(
          priorSessionId,
          target.getContextWindowLimit(),
        );
        if (idMap.size > 0) {
          if (prior.interaction_mode !== target.interactionMode) {
            target.pendingModeHandoff = { fromMode: prior.interaction_mode, toMode: target.interactionMode };
          } else if (!matchingSlot?.conversationUrl) {
            target.pendingHandoffReason = "session_resume";
          } else {
            const latestMsgId = Math.max(0, ...idMap.values());
            if (matchingSlot.lastSyncedMessageId < latestMsgId) {
              target.pendingHandoffReason = "mode_return";
            }
          }
        }
        logStderr(
          "acp",
          `Inherited ${slotsToLoad.length} conversation slot(s) and ${idMap.size} message(s) from prior thread session ${priorSessionId} -> ${target.sessionId}`,
        );
      }
    } catch (err) {
      logStderr("acp", `Failed to inherit thread state ${priorSessionId} -> ${target.sessionId}: ${String(err)}`);
    }
  }

  private slotFingerprint(slot: {
    conversationUrl: string;
    lastSyncedMessageId: number;
    cursorRid?: string | null;
    cursorRcid?: string | null;
    controlToken?: string | null;
  }): string {
    return JSON.stringify([
      slot.conversationUrl,
      slot.lastSyncedMessageId,
      slot.cursorRid ?? null,
      slot.cursorRcid ?? null,
      slot.controlToken ?? null,
    ]);
  }

  private clearPersistedSlotFingerprints(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of this.persistedSlotFingerprints.keys()) {
      if (key.startsWith(prefix)) this.persistedSlotFingerprints.delete(key);
    }
  }

  private persistSessionSlots(session: SessionContext): void {
    if (!this.sessions.has(session.sessionId)) return;
    for (const slot of session.conversationSlots.values()) {
      if (!slot.accountId || !slot.conversationUrl) continue;
      const fpKey = `${session.sessionId}:${slot.accountId}:${slot.interactionMode}`;
      const fp = this.slotFingerprint(slot);
      if (this.persistedSlotFingerprints.get(fpKey) === fp) continue;
      try {
        this.telemetry.upsertConversationSlot({
          session_id: session.sessionId,
          account_id: slot.accountId,
          interaction_mode: slot.interactionMode,
          conversation_url: slot.conversationUrl,
          last_synced_message_id: slot.lastSyncedMessageId,
          cursor_rid: slot.cursorRid ?? null,
          cursor_rcid: slot.cursorRcid ?? null,
          control_token: slot.controlToken ?? null,
        });
        this.persistedSlotFingerprints.set(fpKey, fp);
      } catch (err) {
        logStderr("acp", `Failed to persist conversation slot for ${session.sessionId}: ${String(err)}`);
      }
    }
  }

  private persistSession(session: SessionContext): void {
    if (!this.sessions.has(session.sessionId)) return;
    try {
      this.telemetry.upsertSession(session.toRecord());
    } catch (err) {
      logStderr("acp", `Failed to persist session ${session.sessionId}: ${String(err)}`);
    }
    this.persistSessionSlots(session);
  }

  private emitAvailableCommands(session: SessionContext): void {
    const skills = discoverSkills(session.cwd);
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: buildAvailableCommands(skills, this.negotiatedProtocolVersion),
    });
  }

  private emitUsageUpdate(session: SessionContext): void {
    const contextLimit = session.getContextWindowLimit();
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "usage_update",
      used: Math.min(contextLimit, Math.floor(session.cumulativeContextTokens)),
      size: contextLimit,
      cost: { amount: 0, currency: "USD" },
    });
  }

  private getAccountBillingKind(accountId: string): string | undefined {
    const now = Date.now();
    if (!this.accountBillingKindCache || now - this.accountBillingKindCachedAt > 60_000) {
      this.accountBillingKindCache = new Map(loadAccounts().map((a) => [a.id, a.billing_kind]));
      this.accountBillingKindCachedAt = now;
    }
    return this.accountBillingKindCache.get(accountId);
  }

  private emitCompactionUpdate(sessionId: string, update: Record<string, unknown>): void {
    const sessionCaps = this.clientCapabilities?.session as Record<string, unknown> | undefined;
    if (!sessionCaps || sessionCaps.compaction == null || sessionCaps.compaction === false) return;
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "compaction_update",
      ...update,
    });
  }

  private emitNotice(sessionId: string, notice: string | NoticePayload): void {
    const sessionCaps = this.clientCapabilities?.session as Record<string, unknown> | undefined;
    if (!sessionCaps || sessionCaps.notices == null || sessionCaps.notices === false) return;
    const payload: NoticePayload = typeof notice === "string" ? { severity: "info", title: notice } : notice;
    const title = payload.title.trim();
    if (!title) return;
    const severity = payload.severity ?? "info";
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "notice",
      severity,
      title,
      ...(payload.description ? { description: payload.description } : {}),
    });
  }

  private emitSessionStateUpdates(session: SessionContext, prevMode?: string): void {
    if (this.negotiatedProtocolVersion < 2 && (prevMode === undefined || prevMode !== session.interactionMode)) {
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "current_mode_update",
        currentModeId: session.interactionMode,
      });
    }
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: session.toConfigOptions(this.negotiatedProtocolVersion),
    });
  }

  private requireSession(sessionId: unknown): SessionContext {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new RpcError(-32602, "Missing or invalid sessionId");
    }
    const session = this.sessions.get(sessionId);
    if (!session) throw new RpcError(-32002, `Session not found: ${sessionId}`, { sessionId });
    return session;
  }

  async startStdio(): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    const rl = createInterface({ input: this.input, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.send({ id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
        this.send({ id: null, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      const msg = parsed as JsonRpcRequest;
      // Run non-blocking so session/cancel and outbound permission responses are processed immediately.
      const p = this.handleMessage(msg).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
    this.rejectPendingPermissions(undefined, "ACP stdio closed");
    for (const session of this.sessions.values()) {
      session.cancel();
    }
    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled(inFlight),
        new Promise<void>((resolve) => setTimeout(resolve, this.eofShutdownTimeoutMs)),
      ]);
    }
    await this.shutdown(this.eofShutdownTimeoutMs);
  }
}
