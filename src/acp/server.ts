import { createInterface } from "node:readline";
import { loadAccounts, MODEL_SPECS, logStderr, type AppConfig } from "../config.ts";
import type { TurnStatus, TelemetryDB } from "../telemetry/db.ts";
import { countTokens } from "../telemetry/tokenizer.ts";
import { SessionContext } from "./session.ts";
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
import { formatAccountUsage, formatDailyStats, formatSessionsList } from "../telemetry/cli-report.ts";
import {
  extractPromptPayload,
  type AcpNewSessionParams,
  type AcpPromptParams,
  type AcpPromptResponseWithUsage,
  type JsonRpcRequest,
} from "./types.ts";

export interface PromptTurnResult {
  text: string;
  observedModel?: string | null;
  accountId: string;
  accountTier: "pro" | "free";
  status: TurnStatus;
  conversationUrl?: string | null;
  conversationTitle?: string | null;
  artifacts?: string[];
  errorMessage?: string;
  /** True when the prompt was actually submitted to Gemini Web (even if later cancelled). */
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
  writeLine?: (json: string) => void;
  input?: NodeJS.ReadableStream;
  onSessionRegistered?: (sessionId: string) => Promise<void> | void;
  onSessionUnregistered?: (sessionId: string) => Promise<void> | void;
}

/**
 * ACP v1 stdio JSON-RPC 2.0 server.
 * Diagnostic logs ALWAYS go to stderr so stdout remains pure newline-delimited JSON-RPC.
 */
export class AcpServer {
  readonly sessions = new Map<string, SessionContext>();
  private lastSessionId: string | null = null;
  private nextOutboundId = 1;
  private readonly pendingOutbound = new Map<
    string | number,
    { sessionId: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly sessionPromptQueues = new Map<string, Promise<void>>();
  private readonly writeLine: (json: string) => void;
  private readonly config: AppConfig;
  private readonly telemetry: TelemetryDB;
  private readonly executor: PromptExecutor;
  private readonly input: NodeJS.ReadableStream;
  private readonly onSessionRegistered?: AcpServerOptions["onSessionRegistered"];
  private readonly onSessionUnregistered?: AcpServerOptions["onSessionUnregistered"];

  constructor(opts: AcpServerOptions) {
    this.config = opts.config;
    this.telemetry = opts.telemetry;
    this.executor = opts.executor;
    this.writeLine = opts.writeLine ?? ((line) => process.stdout.write(line + "\n"));
    this.input = opts.input ?? process.stdin;
    this.onSessionRegistered = opts.onSessionRegistered;
    this.onSessionUnregistered = opts.onSessionUnregistered;
  }

  getSession(sessionId?: string): SessionContext | null {
    if (sessionId) return this.sessions.get(sessionId) ?? null;
    if (this.lastSessionId) return this.sessions.get(this.lastSessionId) ?? null;
    return null;
  }

  private send(msg: Record<string, unknown>): void {
    this.writeLine(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }

  private emitSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.send({ method: "session/update", params: { sessionId, update } });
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

  private async teardownSession(sid: string, opts?: { deleteTelemetry?: boolean }): Promise<void> {
    const session = this.sessions.get(sid);
    if (session) {
      this.sessions.delete(sid);
      if (this.lastSessionId === sid) {
        this.lastSessionId = [...this.sessions.keys()].at(-1) ?? null;
      }
      this.rejectPendingPermissions(sid, "Session closed");
      session.cancel();
      await this.executor.cancelTurn?.(session).catch(() => {});
      await this.executor.onSessionClosed?.(session).catch(() => {});
      await this.onSessionUnregistered?.(sid);
      session.dispose();
    }
    if (opts?.deleteTelemetry && sid) {
      this.telemetry.deleteSession(sid);
    }
  }

  private async requestPermission(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const id = `perm-${this.nextOutboundId++}`;
    const correlatedId = toolCallId ?? id;
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = () => {
        if (this.pendingOutbound.delete(id)) {
          reject(new Error("Permission request cancelled"));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingOutbound.set(id, {
        sessionId,
        resolve: (v) => {
          signal?.removeEventListener("abort", onAbort);
          resolve((v ?? {}) as Record<string, unknown>);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });
      this.send({
        id,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: correlatedId,
            title: toolName,
            kind: toolName === "bash" || toolName === "bash_kill" ? "execute" : "edit",
            rawInput: args,
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    const outcome = response.outcome as { outcome?: string; optionId?: string } | undefined;
    return outcome?.outcome === "selected" && outcome.optionId === "allow_once";
  }

  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    // Handle responses to outbound server->client requests (e.g. session/request_permission).
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const waiter = this.pendingOutbound.get(msg.id);
      if (waiter) {
        this.pendingOutbound.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      }
      return;
    }

    const id = msg.id ?? null;
    const method = msg.method ?? "";
    const params = (msg.params ?? {}) as Record<string, unknown>;

    try {
      if (method === "initialize") {
        // Advertise http: true, acp: false to avoid T3 Code issue #30013 (pre-1.10 MCP-over-ACP bug).
        this.send({
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: "gemini-web-acp", version: "0.1.0" },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { embeddedContext: true, image: true, audio: true },
              mcpCapabilities: { http: true, acp: false },
              sessionCapabilities: { setTitle: {}, close: {}, resume: {}, list: {}, delete: {}, fork: {} },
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

      if (method === "session/new") {
        const p = params as unknown as AcpNewSessionParams;
        const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : process.cwd();
        const session = await SessionContext.create({
          cwd,
          modelId: typeof p.model === "string" ? p.model : undefined,
          mcpServers: p.mcpServers,
          permissionMode: p.permissionMode,
          delegationDepth: p.delegationDepth,
          threadId: p.threadId,
          config: this.config,
          emitUpdate: (sid, u) => this.emitSessionUpdate(sid, u),
          askPermission: (sid, toolName, args, tcId, sig) => this.requestPermission(sid, toolName, args, tcId, sig),
        });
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
        this.send({
          id,
          result: {
            sessionId: session.sessionId,
            modes: session.toModeState(),
            models: session.toModelsState(),
            configOptions: [session.toModelConfigOption(), session.toThinkingConfigOption()],
          },
        });
        this.emitAvailableCommands(session);
        return;
      }

      if (method === "session/load" || method === "session/resume") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          this.send({ id, error: { code: -32602, message: "Missing sessionId" } });
          return;
        }
        let session = this.sessions.get(sid) ?? null;
        if (!session) {
          const saved = this.telemetry.getSession(sid);
          if (!saved) {
            this.send({ id, error: { code: -32002, message: `Session not found: ${sid}` } });
            return;
          }
          const p = params as unknown as AcpNewSessionParams;
          session = await SessionContext.create({
            sessionId: saved.session_id,
            cwd: typeof p.cwd === "string" && p.cwd ? p.cwd : saved.cwd,
            modelId: typeof p.model === "string" ? p.model : saved.model_id,
            interactionMode: saved.interaction_mode,
            thinkingLevel: saved.thinking_level as "low" | "medium" | "high",
            title: saved.title,
            assignedAccountId: saved.account_id,
            conversationUrl: saved.conversation_url,
            hasSentFirstTurn: saved.has_sent_first_turn,
            mcpServers: p.mcpServers,
            permissionMode: p.permissionMode,
            delegationDepth: p.delegationDepth,
            threadId: p.threadId ?? saved.thread_id ?? undefined,
            config: this.config,
            emitUpdate: (sId, u) => this.emitSessionUpdate(sId, u),
            askPermission: (sId, toolName, args, tcId, sig) => this.requestPermission(sId, toolName, args, tcId, sig),
          });
          session.cumulativeContextTokens = this.telemetry.getSessionContextTokens(session.sessionId);
          const savedSlots = this.telemetry.getConversationSlots(session.sessionId);
          if (savedSlots.length > 0) {
            session.loadSlots(savedSlots);
          } else if (saved.account_id && saved.conversation_url) {
            const lastMsgId = this.telemetry.getSessionMessages(session.sessionId, 100).at(-1)?.id ?? 0;
            session.setSlot({
              accountId: saved.account_id,
              interactionMode: saved.interaction_mode,
              conversationUrl: saved.conversation_url,
              lastSyncedMessageId: lastMsgId,
            });
          }
          this.sessions.set(session.sessionId, session);
        }
        this.lastSessionId = session.sessionId;
        this.persistSession(session);
        await this.onSessionRegistered?.(session.sessionId);
        this.send({
          id,
          result: {
            sessionId: session.sessionId,
            modes: session.toModeState(),
            models: session.toModelsState(),
            configOptions: [session.toModelConfigOption(), session.toThinkingConfigOption()],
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
        // Per ACP spec, session/load replays prior conversation messages so clients/other harnesses
        // can reconstruct full context seamlessly.
        if (method === "session/load") {
          const history = this.telemetry.getSessionMessages(session.sessionId, 100);
          for (const entry of history) {
            if (!entry.content.trim()) continue;
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: entry.role === "user" ? "user_message_chunk" : "agent_message_chunk",
              content: { type: "text", text: entry.content },
            });
          }
        }
        if (session.cumulativeContextTokens > 0) {
          this.emitSessionUpdate(session.sessionId, {
            sessionUpdate: "usage_update",
            used: Math.floor(session.cumulativeContextTokens),
            size: 1_048_576,
            cost: { amount: 0, currency: "USD" },
          });
        }
        return;
      }

      if (method === "session/list") {
        const cwdFilter = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined;
        const rows = this.telemetry.listSessions(cwdFilter);
        this.send({
          id,
          result: {
            sessions: rows.map((r) => ({
              sessionId: r.session_id,
              cwd: r.cwd,
              ...(r.title ? { title: r.title } : {}),
              ...(r.updated_at ? { updatedAt: r.updated_at } : {}),
            })),
          },
        });
        return;
      }

      if (method === "session/delete") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          this.send({ id, error: { code: -32602, message: "Missing sessionId" } });
          return;
        }
        await this.teardownSession(sid, { deleteTelemetry: true });
        this.send({ id, result: {} });
        return;
      }

      if (method === "session/fork") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          this.send({ id, error: { code: -32602, message: "Missing sessionId" } });
          return;
        }
        const source = this.sessions.get(sid) ?? null;
        const saved = source ? null : this.telemetry.getSession(sid);
        if (!source && !saved) {
          this.send({ id, error: { code: -32002, message: `Session not found: ${sid}` } });
          return;
        }
        const p = params as unknown as AcpNewSessionParams;
        const sourceHistory = this.telemetry.getSessionMessages(sid, 100);
        const forked = await SessionContext.create({
          cwd: typeof p.cwd === "string" && p.cwd ? p.cwd : (source?.cwd ?? saved?.cwd ?? process.cwd()),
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
          threadId: p.threadId,
          config: this.config,
          emitUpdate: (sId, u) => this.emitSessionUpdate(sId, u),
          askPermission: (sId, toolName, args, tcId, sig) => this.requestPermission(sId, toolName, args, tcId, sig),
        });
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
        this.sessions.set(forked.sessionId, forked);
        this.lastSessionId = forked.sessionId;
        this.persistSession(forked);
        await this.onSessionRegistered?.(forked.sessionId);
        this.send({
          id,
          result: {
            sessionId: forked.sessionId,
            modes: forked.toModeState(),
            models: forked.toModelsState(),
            configOptions: [forked.toModelConfigOption(), forked.toThinkingConfigOption()],
          },
        });
        this.emitAvailableCommands(forked);
        return;
      }

      if (method === "session/set_mode") {
        const session = this.requireSession(params.sessionId);
        if (typeof params.modeId !== "string" || !params.modeId.trim()) {
          this.send({ id, error: { code: -32602, message: "Missing modeId" } });
          return;
        }
        session.setMode(params.modeId);
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        this.send({ id, result: {} });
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
        if (!modelId) {
          this.send({ id, error: { code: -32602, message: "Missing modelId" } });
          return;
        }
        session.setModel(modelId);
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        this.send({ id, result: {} });
        return;
      }

      if (method === "session/set_config_option") {
        const session = this.requireSession(params.sessionId);
        if (params.configId === "model" && typeof params.value === "string") {
          session.setModel(params.value);
        } else if (
          (params.configId === "mode" || params.configId === "_t3/session-mode") &&
          typeof params.value === "string"
        ) {
          session.setMode(params.value);
        } else if (
          (params.configId === "thinking" || params.configId === "reasoning" || params.configId === "thought_level") &&
          typeof params.value === "string"
        ) {
          session.setThinkingLevel(params.value);
        }
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        this.send({
          id,
          result: {
            configOptions: [session.toModelConfigOption(), session.toThinkingConfigOption()],
          },
        });
        return;
      }

      if (method === "session/set_title") {
        const session = this.requireSession(params.sessionId);
        session.title = typeof params.title === "string" ? params.title : null;
        session.titleLockedByClient = Boolean(session.title);
        this.persistSession(session);
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "session_info_update",
          title: session.title,
          updatedAt: new Date().toISOString(),
        });
        this.send({ id, result: {} });
        return;
      }

      if (method === "session/close") {
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        if (!sid) {
          this.send({ id, error: { code: -32602, message: "Missing sessionId" } });
          return;
        }
        await this.teardownSession(sid);
        this.send({ id, result: {} });
        return;
      }

      if (method === "session/cancel") {
        const session = this.getSession(
          typeof params.sessionId === "string" ? params.sessionId : undefined,
        );
        if (session) {
          this.rejectPendingPermissions(session.sessionId, "Turn cancelled");
          session.cancel();
          await this.executor.cancelTurn?.(session);
        }
        if (id !== null) this.send({ id, result: {} });
        return;
      }

      if (method === "session/prompt") {
        const p = params as unknown as AcpPromptParams;
        const session = this.requireSession(p.sessionId);
        await this.enqueueSessionPrompt(session.sessionId, async () => {
          await this.handlePromptTurn(id, session, p);
        });
        return;
      }

      if (id !== null) {
        this.send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      logStderr("acp", `Error handling ${method}: ${String(err)}`);
      if (id !== null) {
        this.send({ id, error: { code: -32603, message: String(err) } });
      }
    }
  }

  private async handlePromptTurn(
    id: string | number | null,
    session: SessionContext,
    p: AcpPromptParams,
  ): Promise<void> {
    const extracted = extractPromptPayload(p.prompt ?? []);
    const rawPrompt = extracted.text;

    // Handle /compact (T3 Code compactViaAdvertisedCommand) by summarizing and resetting to a fresh chat.
    const compactMatch = /^\/compact(?:\s+([\s\S]+))?$/i.exec(rawPrompt.trim());
    if (compactMatch) {
      const focus = (compactMatch[1] ?? "").trim();
      const compactionId = `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "compaction_update",
        compactionId,
        status: "in_progress",
      });
      if (!session.hasSentFirstTurn) {
        const msg = "Nothing to compact yet — this session has no prior turns.";
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "compaction_update",
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: msg }],
        });
        this.send({
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          },
        });
        return;
      }
      const summaryPrompt =
        "Summarize this conversation into a concise, self-contained technical handoff for a fresh Gemini chat session. Include: (1) current goal, (2) files modified/inspected with absolute paths, (3) key decisions & findings, (4) exact next steps. Do NOT call any tools." +
        (focus ? `\n\nFocus especially on: ${focus}` : "");
      const turn = session.beginTurn(summaryPrompt);
      try {
        const sumResult = await this.executor.runTurn({
          session,
          promptText: summaryPrompt,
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
        if (!summary || sumResult.status === "cancelled" || sumResult.status === "error") {
          throw new Error(sumResult.errorMessage || "Compaction summary failed");
        }
        const textOutputTokens = countTokens(summary);
        const thoughtTokens = countTokens(turn.thoughtChunks.join(""));
        const totalInputTokens = turn.promptTokens + turn.mcpResultTokens;
        const totalOutputTokens = textOutputTokens + turn.mcpCallTokens + thoughtTokens;
        await this.executor.releaseTab?.(session);
        session.resetForCompaction(summary);
        this.telemetry.deleteConversationSlots(session.sessionId);
        this.persistSession(session);
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "compaction_update",
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: summary }],
        });
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "usage_update",
          used: session.cumulativeContextTokens,
          size: 1_048_576,
        });
        this.send({
          id,
          result: {
            stopReason: "end_turn",
            usage: {
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              totalTokens: totalInputTokens + totalOutputTokens,
              ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
            },
          },
        });
      } catch (err) {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "compaction_update",
          compactionId,
          status: "failed",
          error: String(err),
        });
        this.send({
          id,
          result: {
            stopReason: "end_turn",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          },
        });
      } finally {
        session.endTurn();
      }
      return;
    }

    // Handle local instant slash commands without burning Gemini Web quota.
    const slashMatch = /^\/(model|mode|thinking|stats|usage|sessions|handoff)(?:\s+([^\n]+))?\s*$/i.exec(rawPrompt.trim());
    if (slashMatch) {
      const cmd = slashMatch[1]!.toLowerCase();
      const args = (slashMatch[2] ?? "").trim().split(/\s+/).filter(Boolean);
      const arg = args[0] ?? "";
      let reply = "";
      if (cmd === "model" && arg) {
        const m = session.setModel(arg);
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        reply = `Switched model to \`${m.id}\` (mode: \`${m.interactionMode}\`).`;
      } else if (cmd === "mode" && arg) {
        const mode = session.setMode(arg);
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        reply = `Switched mode to \`${mode}\`.`;
      } else if (cmd === "thinking" && arg) {
        const level = session.setThinkingLevel(arg);
        this.persistSession(session);
        this.emitSessionStateUpdates(session);
        reply = `Set thinking level to \`${level}\`.`;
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
            ? "\n\n_No live quota snapshots yet. Run `/usage live` or `gemini-web-acp usage --live` while Ardia is open._"
            : "");
      } else {
        reply = `Current: model=\`${session.model.id}\`, mode=\`${session.interactionMode}\`, thinking=\`${session.thinkingLevel}\`.`;
      }
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      });
      this.send({
        id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        },
      });
      return;
    }

    // If this session inherited conversation slots from an earlier session on the same
    // T3 thread, check whether the first prompt is a rollback/rewind (must open a fresh
    // Gemini chat so rolled-back future turns are not leaked) or a forward return from
    // another harness (`pi -> gemini -> pi -> gemini`, reuse cached Gemini chat + delta).
    let effectiveRawPrompt = rawPrompt;
    if (session.inheritedFromThread) {
      session.inheritedFromThread = false;
      if (isRollbackOrRewindHandoff(rawPrompt)) {
        logStderr("acp", `Detected rollback/rewind handoff on ${session.sessionId}; clearing inherited thread slots for fresh chat`);
        session.clearSlots();
        this.telemetry.deleteConversationSlots(session.sessionId);
        session.conversationUrl = null;
        session.hasSentFirstTurn = false;
      } else {
        const parsed = parseInboundHandoff(rawPrompt);
        const reusableSlot = session.getSlot(session.assignedAccountId, session.interactionMode);
        if (parsed.hasHandoff && reusableSlot) {
          effectiveRawPrompt = formatHarnessReturnPrompt(parsed);
          logStderr(
            "acp",
            `Reusing cached Gemini chat for thread ${session.threadId} on harness return (${reusableSlot.conversationUrl})`,
          );
        }
      }
    }

    // Discover skills, inline full `<skill>` bodies for any referenced `/skill:<name>` or `$<name>`,
    // and prepare Turn-1 workspace context (AGENTS.md / CLAUDE.md + codemode MCP namespaces + skill index).
    const discoveredSkills = discoverSkills(session.cwd);
    const refSkills = matchReferencedSkills(rawPrompt, discoveredSkills);
    const compactionSummary = session.consumeCompactionSummary();
    const promptParts: string[] = [];
    if (compactionSummary) {
      promptParts.push(`[Compacted conversation context from previous turns:\n${compactionSummary}\n]`);
    }
    if (refSkills.length > 0) {
      const skillBlocks = refSkills.map((s) => {
        const body = readSkillBody(s);
        return body
          ? `<skill name="${s.name}" path="${s.skillFile}">\n${body}\n</skill>`
          : `[Skill referenced: ${s.name} -> read ${s.skillFile} before proceeding]`;
      });
      promptParts.push(skillBlocks.join("\n\n"));
    }
    promptParts.push(effectiveRawPrompt);
    const promptText = promptParts.join("\n\n");
    const systemContext = !session.hasSentFirstTurn
      ? buildTurn1ContextBlock({
          cwd: session.cwd,
          userMcpConfigs: session.getUserMcpConfigs(),
          skills: discoveredSkills,
        })
      : undefined;

    // If T3 Code sent an inbound cross-harness/rollback handoff, the thread already has its own
    // title in T3 Code — lock it so we never overwrite it with "Context handoff (...)".
    if (parseInboundHandoff(rawPrompt).hasHandoff || /^Context handoff\b/i.test(rawPrompt.trim())) {
      session.titleLockedByClient = true;
    }

    // Immediately derive and broadcast a clean ACP session title on the first turn
    // (stripping T3/handoff/attachment wrappers) so clients never stay stuck with raw truncated prompts.
    const dirtyTitle = Boolean(
      session.title && /<(?:user_request|user_message|t3_code_instructions)|^Context handoff\b/i.test(session.title),
    );
    if ((!session.title || dirtyTitle) && !session.titleLockedByClient) {
      const derived = deriveSessionTitle(rawPrompt);
      if (derived && !/^Context handoff\b/i.test(derived)) {
        session.title = derived;
        this.persistSession(session);
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "session_info_update",
          title: session.title,
          updatedAt: new Date().toISOString(),
        });
        // Also apply the clean title to the T3 Code thread sidebar via its MCP tool.
        void session.renameT3Thread(session.title);
      }
    }

    const turn = session.beginTurn(systemContext ? `${systemContext}\n\n${promptText}` : promptText);

    try {
      let result: PromptTurnResult;
      try {
        result = await this.executor.runTurn({
          session,
          promptText,
          systemContext,
          imagePaths: extracted.imagePaths,
          docPaths: extracted.docPaths,
          getHandoffContext: () => this.telemetry.getSessionMessages(session.sessionId, 60),
          signal: session.abortController!.signal,
          onChunk: (delta) => {
            if (!delta) return;
            turn.textOutputChunks.push(delta);
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: delta },
            });
          },
          onThought: (delta) => {
            if (!delta) return;
            turn.thoughtChunks.push(delta);
            this.emitSessionUpdate(session.sessionId, {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: delta },
            });
          },
          onNotice: (notice) => this.emitNotice(session.sessionId, notice),
          onStateChange: () => {
            this.persistSession(session);
            this.emitSessionStateUpdates(session);
          },
        });
      } catch (err) {
        const aborted = session.abortController?.signal.aborted;
        const errMsg = err instanceof Error ? err.message : String(err);
        result = {
          text: aborted ? "" : `Error: ${errMsg.replace(/^Error:\s*/i, "")}`,
          accountId: session.assignedAccountId ?? session.model.pinnedAccountId ?? "unknown",
          accountTier: session.model.tier,
          status: aborted ? "cancelled" : "error",
          errorMessage: aborted ? undefined : errMsg,
        };
      } finally {
        for (const f of extracted.tempFiles) {
          try {
            unlinkSync(f);
          } catch {
            // Ignore temp cleanup failure.
          }
        }
      }

      // Surface turn results when nothing streamed (e.g. rate-limit/sandbox/error statuses), so
      // T3 Code never shows an empty assistant turn when a turn ends without chunks.
      if (turn.textOutputChunks.length === 0 && result.text.trim().length > 0) {
        turn.textOutputChunks.push(result.text);
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: result.text },
        });
      }
      const fullOutputText =
        turn.textOutputChunks.length > 0 ? turn.textOutputChunks.join("") : result.text;
      const textOutputTokens = countTokens(fullOutputText);
      const thoughtTokens = countTokens(turn.thoughtChunks.join(""));
      const totalInputTokens = turn.promptTokens + turn.mcpResultTokens;
      const totalOutputTokens = textOutputTokens + turn.mcpCallTokens + thoughtTokens;
      const latencyMs = Date.now() - turn.startedAt;

      if (result.artifacts && result.artifacts.length > 0) {
        this.emitSessionUpdate(session.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `\n\nSaved artifacts:\n${result.artifacts.map((a) => `- ${a}`).join("\n")}\n`,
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
          interaction_mode: session.interactionMode,
          requested_model: session.model.accountModel,
          observed_model: result.observedModel ?? null,
          prompt_tokens: turn.promptTokens,
          mcp_result_tokens: turn.mcpResultTokens,
          total_input_tokens: totalInputTokens,
          text_output_tokens: textOutputTokens,
          mcp_call_tokens: turn.mcpCallTokens,
          total_output_tokens: totalOutputTokens,
          mcp_call_count: turn.mcpCallCount,
          latency_ms: latencyMs,
          status: result.status,
        });
      } catch (err) {
        logStderr("telemetry", `Failed to record turn ${turn.turnUuid}: ${String(err)}`);
      }

      if (result.conversationUrl) {
        session.conversationUrl = result.conversationUrl;
      }
      if (result.accountId && result.accountId !== "unknown" && result.accountId !== "none") {
        session.assignedAccountId = result.accountId;
      }
      const turnReachedGemini =
        result.status === "ok" ||
        result.status === "downgraded" ||
        (result.status === "cancelled" &&
          (result.submittedToGemini === true ||
            Boolean(result.conversationUrl) ||
            turn.mcpCallCount > 0 ||
            fullOutputText.trim().length > 0));

      if (turnReachedGemini) {
        session.hasSentFirstTurn = true;
        // Persist clean user + assistant messages (including partial work from cancelled
        // turns!) so neither a cancel nor a subsequent mode/account switch loses context.
        let lastMsgId = 0;
        try {
          const cleanUser = extractCleanUserText(rawPrompt) || rawPrompt.trim();
          if (cleanUser) {
            lastMsgId = this.telemetry.recordSessionMessage({
              session_id: session.sessionId,
              turn_uuid: turn.turnUuid,
              role: "user",
              content: cleanUser,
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
          if (assistantContent) {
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
        if (activeUrl && result.accountId && result.accountId !== "unknown" && result.accountId !== "none") {
          const syncedId =
            lastMsgId > 0
              ? lastMsgId
              : (this.telemetry.getSessionMessages(session.sessionId, 100).at(-1)?.id ?? 0);
          session.setSlot({
            accountId: result.accountId,
            interactionMode: session.interactionMode,
            conversationUrl: activeUrl,
            lastSyncedMessageId: syncedId,
          });
          try {
            this.telemetry.upsertConversationSlot({
              session_id: session.sessionId,
              account_id: result.accountId,
              interaction_mode: session.interactionMode,
              conversation_url: activeUrl,
              last_synced_message_id: syncedId,
            });
          } catch (err) {
            logStderr("telemetry", `Failed to persist conversation slot for ${session.sessionId}: ${String(err)}`);
          }
        }
      }

      // Upgrade session title ONCE when Gemini Web generates a meaningful conversation title
      // for a brand-new thread (never on inherited/reused threads or subsequent mode/account switches,
      // and never if the client locked a custom title via session/set_title).
      if (
        !session.titleLockedByClient &&
        !session.hasUpgradedTitleFromGemini &&
        !session.inheritedFromThread &&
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

      session.cumulativeContextTokens = Math.min(
        1_048_576,
        session.cumulativeContextTokens + totalInputTokens + totalOutputTokens,
      );
      this.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "usage_update",
        used: Math.floor(session.cumulativeContextTokens),
        size: 1_048_576,
        cost: { amount: 0, currency: "USD" },
      });

      const stopReason =
        result.status === "cancelled"
          ? "cancelled"
          : result.status === "rate_limited"
            ? "refusal"
            : "end_turn";

      const standardUsage = {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
      };

      const response: AcpPromptResponseWithUsage = {
        stopReason,
        usage: {
          ...standardUsage,
          promptTokens: turn.promptTokens,
          mcpResultTokens: turn.mcpResultTokens,
          mcpCallTokens: turn.mcpCallTokens,
          textOutputTokens,
        },
        _meta: {
          modelId: session.model.id,
          accountId: result.accountId,
          interactionMode: session.interactionMode,
          usage: standardUsage,
        },
      };
      this.send({ id, result: response });
    } finally {
      session.endTurn();
    }
  }

  private inheritThreadState(
    priorSessionId: string,
    prior: { account_id: string | null; conversation_url: string | null; interaction_mode: "chat" | "task"; has_sent_first_turn: boolean },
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
            }))
          : prior.account_id && prior.conversation_url
            ? [
                {
                  accountId: prior.account_id,
                  interactionMode: prior.interaction_mode,
                  conversationUrl: prior.conversation_url,
                  lastSyncedMessageId: maxNewId,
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
        });
      }
      if (slotsToLoad.length > 0 || idMap.size > 0) {
        target.inheritedFromThread = true;
        target.titleLockedByClient = true;
        target.assignedAccountId = prior.account_id ?? slotsToLoad[0]?.accountId ?? null;
        target.hasSentFirstTurn = prior.has_sent_first_turn || slotsToLoad.length > 0 || idMap.size > 0;
        const matchingSlot = target.getSlot(target.assignedAccountId, target.interactionMode);
        target.conversationUrl = matchingSlot?.conversationUrl ?? null;
        logStderr(
          "acp",
          `Inherited ${slotsToLoad.length} conversation slot(s) and ${idMap.size} message(s) from prior thread session ${priorSessionId} -> ${target.sessionId}`,
        );
      }
    } catch (err) {
      logStderr("acp", `Failed to inherit thread state ${priorSessionId} -> ${target.sessionId}: ${String(err)}`);
    }
  }

  private persistSession(session: SessionContext): void {
    try {
      this.telemetry.upsertSession(session.toRecord());
    } catch (err) {
      logStderr("acp", `Failed to persist session ${session.sessionId}: ${String(err)}`);
    }
  }

  private emitAvailableCommands(session: SessionContext): void {
    const skills = discoverSkills(session.cwd);
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: buildAvailableCommands(skills),
    });
  }

  private emitNotice(sessionId: string, notice: string | NoticePayload): void {
    const payload: NoticePayload = typeof notice === "string" ? { severity: "info", title: notice } : notice;
    const severity = payload.severity ?? "info";
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "notice",
      severity,
      title: payload.title,
      ...(payload.description ? { description: payload.description } : {}),
    });
    // T3 Code ACP runtimes currently ignore `notice` updates; mirror operational notices as a
    // completed work-log tool_call so users still see rotations / upload / transport warnings.
    if (severity !== "info") {
      this.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: `gwa-notice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: `${severity === "error" ? "⚠" : "ℹ"} ${payload.title}`.slice(0, 160),
        kind: "other",
        status: "completed",
        rawOutput: payload.description ?? payload.title,
      });
    }
  }

  private emitSessionStateUpdates(session: SessionContext): void {
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "current_mode_update",
      currentModeId: session.interactionMode,
    });
    this.emitSessionUpdate(session.sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: [session.toModelConfigOption(), session.toThinkingConfigOption()],
    });
  }

  private requireSession(sessionId: unknown): SessionContext {
    if (typeof sessionId !== "string") {
      throw new Error("Missing or invalid sessionId");
    }
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown sessionId: ${sessionId}`);
    return session;
  }

  async startStdio(): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    const rl = createInterface({ input: this.input, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        this.send({ id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      // Run non-blocking so session/cancel and outbound permission responses are processed immediately.
      const p = this.handleMessage(msg).finally(() => inFlight.delete(p));
      inFlight.add(p);
    }
    this.rejectPendingPermissions(undefined, "ACP stdio closed");
    for (const session of this.sessions.values()) {
      session.cancel();
    }
    if (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
    await Promise.allSettled([...this.sessions.keys()].map((sid) => this.teardownSession(sid)));
  }
}
