import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import {
  logStderr,
  MODEL_SPECS,
  resolveFsPath,
  resolveModelSpec,
  resolveThinkingLevel,
  THINKING_LEVELS,
  type AppConfig,
  type InteractionMode,
  type ModelSpec,
  type ThinkingLevel,
} from "../config.ts";
import { createCodemodeTool } from "../mcp/codemode.ts";
import { loadPiExtensions } from "../mcp/extensions.ts";
import { createPiBridge, type McpToolEntry, type PiBridge } from "../mcp/pi-bridge.ts";
import type { McpSessionLike } from "../mcp/server.ts";
import { resolveT3Endpoint, T3McpProxy, type AcpMcpServerEntry } from "../mcp/t3-proxy.ts";
import { UserMcpManager, type UserMcpServerConfig } from "../mcp/user-mcp.ts";
import type { ConversationSlotRecord, McpToolTarget, SessionRecord } from "../telemetry/db.ts";
import { countTokens } from "../telemetry/tokenizer.ts";
import type { HandoffReason } from "./handoff.ts";
import { RpcError } from "./types.ts";

export interface ConversationSlot {
  accountId: string;
  interactionMode: InteractionMode;
  conversationUrl: string;
  lastSyncedMessageId: number;
  cursorRid?: string | null;
  cursorRcid?: string | null;
}

export interface TurnCounters {
  turnUuid: string;
  startedAt: number;
  promptTokens: number;
  mcpResultTokens: number;
  mcpCallTokens: number;
  mcpCallCount: number;
  roundStep: number;
  textOutputChunks: string[];
  thoughtChunks: string[];
  toolSummaries: string[];
}

export type PermissionDecision = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface SessionCreateOptions {
  sessionId?: string;
  cwd: string;
  modelId?: string;
  interactionMode?: InteractionMode;
  thinkingLevel?: ThinkingLevel;
  title?: string | null;
  titleLockedByClient?: boolean;
  assignedAccountId?: string | null;
  conversationUrl?: string | null;
  hasSentFirstTurn?: boolean;
  mcpServers?: AcpMcpServerEntry[];
  permissionMode?: string;
  delegationDepth?: number;
  threadId?: string | null;
  config: AppConfig;
  emitUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  askPermission?: (
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
    signal?: AbortSignal,
  ) => Promise<PermissionDecision | boolean>;
}

export type AcpToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

const MAX_PRE_EDIT_BYTES = 256 * 1024;

function readPreEditText(filePath: string, cwd: string): string | undefined {
  try {
    const abs = resolveFsPath(filePath, cwd);
    if (!existsSync(abs)) return undefined;
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_PRE_EDIT_BYTES) return undefined;
    return readFileSync(abs, "utf8");
  } catch {
    return undefined;
  }
}

export function describeToolCall(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  opts?: { target?: McpToolTarget; preEditText?: string; omitDiff?: boolean },
): {
  kind: AcpToolKind;
  title: string;
  locations?: Array<{ path: string; line?: number }>;
  content?: Array<Record<string, unknown>>;
  _meta?: Record<string, unknown>;
} {
  const pathArg = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
  const resolveLoc = (p: string, line?: number) => {
    const abs = resolveFsPath(p, cwd);
    return line && Number.isFinite(line) ? { path: abs, line: Math.max(1, Math.floor(line)) } : { path: abs };
  };
  const lineArg = typeof args.offset === "number" ? args.offset : undefined;

  if (opts?.target === "t3_mcp") {
    return {
      kind: "other",
      title: toolName,
      _meta: { serverId: "t3-code", toolName },
    };
  }

  if (toolName === "read") {
    return {
      kind: "read",
      title: pathArg ? `Read ${pathArg}` : "Read file",
      ...(pathArg ? { locations: [resolveLoc(pathArg, lineArg)] } : {}),
    };
  }
  if (toolName === "read_files") {
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    return {
      kind: "read",
      title: paths.length > 0 ? `Read ${paths.length} files` : "Read files",
      ...(paths.length > 0 ? { locations: paths.slice(0, 8).map((p) => resolveLoc(p)) } : {}),
    };
  }
  if (toolName === "edit") {
    const edits = Array.isArray(args.edits) ? (args.edits as Array<{ oldText?: string; newText?: string }>) : [];
    const abs = pathArg ? resolveLoc(pathArg).path : undefined;
    let diffs: Array<Record<string, unknown>> = [];
    if (!opts?.omitDiff && abs && edits.length > 0) {
      if (opts?.preEditText !== undefined) {
        let updated = opts.preEditText;
        let allApplied = true;
        for (const e of edits) {
          if (typeof e?.oldText !== "string" || typeof e?.newText !== "string") {
            allApplied = false;
            break;
          }
          const idx = updated.indexOf(e.oldText);
          if (idx < 0) {
            allApplied = false;
            break;
          }
          updated = updated.slice(0, idx) + e.newText + updated.slice(idx + e.oldText.length);
        }
        if (allApplied) {
          diffs = [{ type: "diff", path: abs, oldText: opts.preEditText, newText: updated }];
        }
      }
      if (diffs.length === 0) {
        diffs = edits
          .filter((e) => typeof e?.newText === "string")
          .map((e) => ({
            type: "diff",
            path: abs,
            ...(typeof e.oldText === "string" ? { oldText: e.oldText } : {}),
            newText: e.newText!,
          }));
      }
    }
    return {
      kind: "edit",
      title: pathArg ? `Edit ${pathArg}` : "Edit file",
      ...(pathArg ? { locations: [resolveLoc(pathArg)] } : {}),
      ...(diffs.length > 0 ? { content: diffs } : {}),
    };
  }
  if (toolName === "write") {
    const abs = pathArg ? resolveLoc(pathArg).path : undefined;
    const text = typeof args.content === "string" ? args.content : undefined;
    return {
      kind: "edit",
      title: pathArg ? `Write ${pathArg}` : "Write file",
      ...(pathArg ? { locations: [resolveLoc(pathArg)] } : {}),
      ...(!opts?.omitDiff && abs && text !== undefined
        ? {
            content: [
              {
                type: "diff",
                path: abs,
                ...(opts?.preEditText !== undefined ? { oldText: opts.preEditText } : {}),
                newText: text,
              },
            ],
          }
        : {}),
    };
  }
  if (toolName === "grep") {
    const pat = typeof args.pattern === "string" ? args.pattern : "";
    return {
      kind: "search",
      title: pat ? `Search: ${pat.slice(0, 48)}` : "Search files",
      ...(pathArg ? { locations: [resolveLoc(pathArg)] } : {}),
    };
  }
  if (toolName === "find" || toolName === "ls") {
    return {
      kind: "search",
      title: pathArg ? `${toolName === "find" ? "Find in" : "List"} ${pathArg}` : toolName === "find" ? "Find files" : "List directory",
      ...(pathArg ? { locations: [resolveLoc(pathArg)] } : {}),
    };
  }
  if (toolName === "bash") {
    const cmd = typeof args.command === "string" ? args.command.replace(/\s+/g, " ").trim() : "";
    return { kind: "execute", title: cmd ? `Run: ${cmd.slice(0, 64)}` : "Run bash command" };
  }
  if (toolName === "bash_poll" || toolName === "bash_kill") {
    return { kind: "execute", title: `${toolName}: ${String(args.job_id ?? "")}` };
  }
  if (toolName === "codemode") {
    return { kind: "execute", title: "Run codemode script" };
  }
  if (opts?.target === "user_mcp") {
    const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(toolName);
    return {
      kind: "other",
      title: m ? `${m[1]}.${m[2]}` : toolName,
      ...(m ? { _meta: { serverId: m[1], toolName: m[2] } } : {}),
    };
  }
  return { kind: "other", title: toolName };
}


/** Per-thread ACP session holding worktree-scoped pi tools, T3 proxy, and turn telemetry. */
export class SessionContext implements McpSessionLike {
  readonly sessionId: string;
  readonly cwd: string;
  readonly threadId: string | null;
  readonly delegationDepth: number;
  readonly permissionMode: string;
  model: ModelSpec;
  interactionMode: InteractionMode;
  thinkingLevel: ThinkingLevel = "high";
  title: string | null = null;
  titleLockedByClient = false;
  hasUpgradedTitleFromGemini = false;
  hasSentFirstTurn = false;
  assignedAccountId: string | null = null;
  conversationUrl: string | null = null;
  activeTurnUuid: string | null = null;
  activeTurn: TurnCounters | null = null;
  abortController?: AbortController;
  cumulativeContextTokens = 0;
  inFlightToolCalls = 0;
  lastToolFinishedAt = 0;
  pendingCompactionSummary: string | null = null;
  pendingModeHandoff: { fromMode: InteractionMode; toMode: InteractionMode } | null = null;
  pendingHandoffReason: HandoffReason | null = null;
  inheritedFromThread = false;
  cancelEpoch = 0;
  private hasEverBegunTurn = false;
  private turnCancelled = false;
  readonly conversationSlots = new Map<string, ConversationSlot>();

  private readonly explicitMcpServers: boolean;
  private readonly permissionDecisions = new Map<string, "allow" | "reject">();
  private lastLiveUsageEmitAt = 0;
  private lastRenamedT3Title: string | null = null;

  private readonly pendingToolImages: Array<{ path: string; toolName: string; hash: string }> = [];
  private readonly seenToolImageHashes = new Set<string>();
  private readonly preEditByToolCall = new Map<string, string>();

  private readonly piBridge: PiBridge;
  private readonly t3Proxy: T3McpProxy | null;
  private readonly userMcp: UserMcpManager;
  private readonly codemodeStore = new Map<string, unknown>();
  private readonly codemodeTool: McpToolEntry | null;
  private readonly extensionTools: McpToolEntry[];
  private readonly userDirectTools: McpToolEntry[];
  private t3Tools: McpToolEntry[] = [];
  private readonly emitUpdate?: SessionCreateOptions["emitUpdate"];
  private readonly askPermission?: SessionCreateOptions["askPermission"];

  private constructor(
    sessionId: string,
    opts: SessionCreateOptions,
    piBridge: PiBridge,
    t3Proxy: T3McpProxy | null,
    userMcp: UserMcpManager,
    extensionTools: McpToolEntry[],
    userDirectTools: McpToolEntry[],
    t3Tools: McpToolEntry[],
  ) {
    this.sessionId = sessionId;
    this.cwd = opts.cwd;
    this.explicitMcpServers = Boolean(opts.mcpServers && opts.mcpServers.length > 0);
    // Explicit `null` (e.g. session/fork without a new threadId) must NOT fall back to process.env.T3CODE_THREAD_ID.
    this.threadId = opts.threadId !== undefined ? opts.threadId : (process.env.T3CODE_THREAD_ID ?? null);
    const rawDepth = opts.delegationDepth ?? Number(process.env.GEMINI_ACP_DELEGATION_DEPTH ?? 0);
    this.delegationDepth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 0;
    this.permissionMode =
      opts.permissionMode ??
      process.env.GEMINI_ACP_PERMISSION_MODE ??
      (this.explicitMcpServers ? "client-boundary" : "full-access");
    this.model = resolveModelSpec(opts.modelId);
    this.interactionMode = this.model.interactionMode;
    this.thinkingLevel = this.interactionMode === "task"
      ? "high"
      : opts.thinkingLevel
        ? resolveThinkingLevel(opts.thinkingLevel, opts.config.gemini_http.default_thinking)
        : opts.config.gemini_http.default_thinking;
    this.title = opts.title ?? null;
    this.titleLockedByClient = Boolean(opts.titleLockedByClient);
    this.assignedAccountId = opts.assignedAccountId ?? null;
    this.conversationUrl = opts.conversationUrl ?? null;
    this.hasSentFirstTurn = Boolean(opts.hasSentFirstTurn);
    this.piBridge = piBridge;
    this.t3Proxy = t3Proxy;
    this.userMcp = userMcp;
    this.extensionTools = extensionTools;
    this.userDirectTools = userDirectTools;
    this.t3Tools = t3Tools;
    this.emitUpdate = opts.emitUpdate;
    this.askPermission = opts.askPermission;
    this.codemodeTool =
      opts.config.mcp.enable_codemode !== false
        ? createCodemodeTool({
            getBaseTools: () => this.getBaseTools(),
            userMcp: this.userMcp,
            sessionStore: this.codemodeStore,
          })
        : null;
  }

  static async create(opts: SessionCreateOptions): Promise<SessionContext> {
    const sessionId = opts.sessionId ?? `sess-${randomUUID().slice(0, 12)}`;
    const piBridge = createPiBridge(opts.cwd, {
      softTimeoutSec: opts.config.mcp.bash_soft_timeout_sec,
    });
    const userMcp = new UserMcpManager(
      opts.cwd,
      opts.config.mcp.load_user_mcp === false ? [] : undefined,
    );
    // Register any non-T3 client-supplied ACP mcpServers (HTTP or stdio) into UserMcpManager.
    if (Array.isArray(opts.mcpServers) && opts.mcpServers.length > 0) {
      const clientConfigs: UserMcpServerConfig[] = [];
      for (const entry of opts.mcpServers) {
        if (!entry?.name || entry.name === "t3-code") continue;
        const toRecord = (
          items?: Array<{ name: string; value: string }> | Record<string, string>,
        ): Record<string, string> | undefined => {
          if (!items) return undefined;
          if (Array.isArray(items)) {
            const out: Record<string, string> = {};
            for (const item of items) {
              if (item?.name) out[item.name] = item.value;
            }
            return Object.keys(out).length > 0 ? out : undefined;
          }
          return Object.keys(items).length > 0 ? { ...items } : undefined;
        };
        if (typeof entry.url === "string" && entry.url) {
          clientConfigs.push({
            name: entry.name,
            url: entry.url,
            args: [],
            headers: toRecord(entry.headers),
            exposure: "direct",
            enabled: true,
            sourcePath: "acp:mcpServers",
          });
        } else if (typeof entry.command === "string" && entry.command) {
          clientConfigs.push({
            name: entry.name,
            command: entry.command,
            args: Array.isArray(entry.args) ? entry.args : [],
            env: toRecord(entry.env),
            exposure: "direct",
            enabled: true,
            sourcePath: "acp:mcpServers",
          });
        }
      }
      if (clientConfigs.length > 0) {
        userMcp.addServerConfigs(clientConfigs);
      }
    }
    const t3Endpoint = resolveT3Endpoint(
      opts.mcpServers,
      opts.config.mcp.max_delegation_depth,
    );
    const t3Proxy = t3Endpoint ? new T3McpProxy(t3Endpoint) : null;
    const builtinNames = new Set([...piBridge.tools.map((t) => t.name), "codemode"]);
    // Session creation is latency-sensitive in T3 Code; load extension tools, user MCP
    // servers and the T3 MCP tool inventory concurrently instead of serially.
    let extensionTools: McpToolEntry[];
    let userDirectTools: McpToolEntry[];
    let t3Tools: McpToolEntry[];
    try {
      [extensionTools, userDirectTools, t3Tools] = await Promise.all([
        opts.config.mcp.load_pi_extensions ? loadPiExtensions(opts.cwd, builtinNames) : Promise.resolve([]),
        opts.config.mcp.load_user_mcp === false && !(opts.mcpServers?.some((s) => s.name && s.name !== "t3-code"))
          ? Promise.resolve([])
          : userMcp.loadDirectTools(),
        t3Proxy ? t3Proxy.listTools() : Promise.resolve([]),
      ]);
    } catch (err) {
      t3Proxy?.dispose();
      userMcp.dispose();
      piBridge.dispose();
      throw err;
    }
    return new SessionContext(
      sessionId,
      opts,
      piBridge,
      t3Proxy,
      userMcp,
      extensionTools,
      userDirectTools,
      t3Tools,
    );
  }

  needsToolRefresh(): boolean {
    return Boolean(this.t3Proxy) && this.t3Tools.length === 0;
  }

  async refreshTools(): Promise<void> {
    if (!this.t3Proxy) return;
    const refreshed = await this.t3Proxy.listTools(true);
    if (refreshed.length > 0) {
      this.t3Tools = refreshed;
    }
  }

  private static slotKey(accountId: string, mode: InteractionMode): string {
    return `${accountId}:${mode}`;
  }

  getSlot(accountId: string | null | undefined, mode: InteractionMode): ConversationSlot | null {
    if (!accountId) return null;
    return this.conversationSlots.get(SessionContext.slotKey(accountId, mode)) ?? null;
  }

  setSlot(slot: ConversationSlot): void {
    if (!slot.accountId || !slot.conversationUrl) return;
    const key = SessionContext.slotKey(slot.accountId, slot.interactionMode);
    const prev = this.conversationSlots.get(key);
    const sameConversation = prev?.conversationUrl === slot.conversationUrl;
    this.conversationSlots.set(key, {
      accountId: slot.accountId,
      interactionMode: slot.interactionMode,
      conversationUrl: slot.conversationUrl,
      lastSyncedMessageId: Math.max(0, Math.floor(slot.lastSyncedMessageId)),
      cursorRid: slot.cursorRid ?? (sameConversation ? (prev?.cursorRid ?? null) : null),
      cursorRcid: slot.cursorRcid ?? (sameConversation ? (prev?.cursorRcid ?? null) : null),
    });
  }

  loadSlots(slots: Array<ConversationSlot | ConversationSlotRecord>): void {
    for (const s of slots) {
      if ("account_id" in s) {
        this.setSlot({
          accountId: s.account_id,
          interactionMode: s.interaction_mode,
          conversationUrl: s.conversation_url,
          lastSyncedMessageId: s.last_synced_message_id,
          cursorRid: s.cursor_rid ?? null,
          cursorRcid: s.cursor_rcid ?? null,
        });
      } else {
        this.setSlot(s);
      }
    }
  }

  clearSlots(): void {
    this.conversationSlots.clear();
  }

  private transitionInteractionMode(prevMode: InteractionMode, nextMode: InteractionMode): void {
    if (nextMode === prevMode) return;
    if (!this.hasSentFirstTurn) return;
    // Preserve the previous mode's Gemini chat URL in its per-(account, mode) slot so
    // returning later (e.g. chat -> task -> chat) reuses the warm cached chat with only
    // the missed delta instead of spawning a brand-new Gemini conversation.
    if (this.assignedAccountId && this.conversationUrl && !this.getSlot(this.assignedAccountId, prevMode)) {
      this.setSlot({
        accountId: this.assignedAccountId,
        interactionMode: prevMode,
        conversationUrl: this.conversationUrl,
        lastSyncedMessageId: 0,
      });
    }
    this.pendingModeHandoff = { fromMode: prevMode, toMode: nextMode };
    const existingTarget = this.getSlot(this.assignedAccountId, nextMode);
    this.conversationUrl = existingTarget?.conversationUrl ?? null;
  }

  setModel(modelId: string): ModelSpec {
    const prevMode = this.interactionMode;
    const prevModel = this.model;
    this.model = resolveModelSpec(modelId);
    this.interactionMode = this.model.interactionMode;
    if (this.interactionMode === "task") {
      this.thinkingLevel = "high";
    }
    const tierChanged = this.model.tier !== prevModel.tier;
    const pinnedConflict = Boolean(
      this.model.pinnedAccountId &&
        this.assignedAccountId &&
        this.assignedAccountId !== this.model.pinnedAccountId,
    );
    if (tierChanged || pinnedConflict) {
      if (this.assignedAccountId && this.conversationUrl && !this.getSlot(this.assignedAccountId, prevMode)) {
        this.setSlot({
          accountId: this.assignedAccountId,
          interactionMode: prevMode,
          conversationUrl: this.conversationUrl,
          lastSyncedMessageId: 0,
        });
      }
      this.assignedAccountId = this.model.pinnedAccountId ?? null;
      const existingTarget = this.getSlot(this.assignedAccountId, this.interactionMode);
      this.conversationUrl = existingTarget?.conversationUrl ?? null;
      if (this.hasSentFirstTurn && !this.conversationUrl && !this.pendingHandoffReason) {
        this.pendingHandoffReason = "account_failover";
      }
    }
    this.transitionInteractionMode(prevMode, this.interactionMode);
    return this.model;
  }

  setMode(mode: string): InteractionMode {
    const prevMode = this.interactionMode;
    const nextMode: InteractionMode = mode === "task" ? "task" : "chat";
    if (nextMode === prevMode) return this.interactionMode;
    const target =
      MODEL_SPECS.find((m) => m.interactionMode === nextMode && m.accountModel === this.model.accountModel) ??
      MODEL_SPECS.find((m) => m.interactionMode === nextMode);
    if (target && target.id !== this.model.id) {
      this.setModel(target.id);
    } else {
      this.interactionMode = nextMode;
      if (nextMode === "task") this.thinkingLevel = "high";
      this.transitionInteractionMode(prevMode, nextMode);
    }
    return this.interactionMode;
  }

  consumePendingModeHandoff(): { fromMode: InteractionMode; toMode: InteractionMode } | null {
    const h = this.pendingModeHandoff;
    this.pendingModeHandoff = null;
    return h;
  }

  consumePendingHandoffReason(): HandoffReason | null {
    const r = this.pendingHandoffReason;
    this.pendingHandoffReason = null;
    return r;
  }

  setThinkingLevel(level: string): ThinkingLevel {
    const next = resolveThinkingLevel(level);
    if (next !== this.thinkingLevel) {
      this.thinkingLevel = next;
    }
    return this.thinkingLevel;
  }

  getContextWindowLimit(): number {
    return this.model.tier === "free" ? 32_768 : 1_048_576;
  }

  toThinkingConfigOption() {
    return {
      id: "thinking",
      name: "Thinking Level",
      category: "thought_level",
      type: "select" as const,
      currentValue: this.thinkingLevel,
      options: [
        { value: "low", name: "Low", description: "Fast and efficient" },
        { value: "medium", name: "Medium", description: "Balanced depth" },
        { value: "high", name: "High", description: "Extra thorough" },
      ],
    };
  }

  toModeConfigOption() {
    return {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select" as const,
      currentValue: this.interactionMode,
      options: [
        { value: "chat", name: "Chat Mode", description: "Fast everyday coding with Neon / Helium" },
        { value: "task", name: "Task Mode", description: "Cloud microVM + remote browser with Neon / Helium" },
      ],
    };
  }

  toConfigOptions() {
    const options: any[] = [this.toModelConfigOption()];
    if (this.interactionMode === "chat") options.push(this.toThinkingConfigOption());
    return options;
  }

  getUserMcpConfigs(): UserMcpServerConfig[] {
    return this.userMcp.getConfigs();
  }

  private getBaseTools(): McpToolEntry[] {
    const merged = new Map<string, McpToolEntry>();
    for (const list of [this.piBridge.tools, this.extensionTools, this.userDirectTools, this.t3Tools]) {
      for (const tool of list) {
        if (!merged.has(tool.name)) merged.set(tool.name, tool);
      }
    }
    return [...merged.values()];
  }

  getTools(): McpToolEntry[] {
    const base = this.getBaseTools();
    return this.codemodeTool ? [...base, this.codemodeTool] : base;
  }

  beginTurn(promptText: string): TurnCounters {
    this.cleanupPendingImages();
    this.hasEverBegunTurn = true;
    this.turnCancelled = false;
    this.abortController = new AbortController();
    this.lastToolFinishedAt = 0;
    this.lastLiveUsageEmitAt = 0;
    const counters: TurnCounters = {
      turnUuid: randomUUID(),
      startedAt: Date.now(),
      promptTokens: countTokens(promptText),
      mcpResultTokens: 0,
      mcpCallTokens: 0,
      mcpCallCount: 0,
      roundStep: 0,
      textOutputChunks: [],
      thoughtChunks: [],
      toolSummaries: [],
    };
    this.activeTurn = counters;
    this.activeTurnUuid = counters.turnUuid;
    return counters;
  }

  consumeCompactionSummary(): string | null {
    const s = this.pendingCompactionSummary;
    this.pendingCompactionSummary = null;
    return s;
  }

  resetForCompaction(summary: string): void {
    this.conversationUrl = null;
    this.hasSentFirstTurn = false;
    this.pendingModeHandoff = null;
    this.pendingHandoffReason = null;
    this.clearSlots();
    this.pendingCompactionSummary = summary;
    this.cumulativeContextTokens = Math.min(this.getContextWindowLimit(), countTokens(summary));
  }

  queueToolImage(filePath: string, toolName: string, hash: string): boolean {
    if (this.isTurnCancelledOrEnded()) return false;
    if (this.seenToolImageHashes.has(hash) || this.pendingToolImages.length >= 4) return false;
    this.seenToolImageHashes.add(hash);
    this.pendingToolImages.push({ path: filePath, toolName, hash });
    return true;
  }

  clearToolImages(toolName: string): number {
    let removed = 0;
    for (let i = this.pendingToolImages.length - 1; i >= 0; i--) {
      if (this.pendingToolImages[i]!.toolName !== toolName) continue;
      const [item] = this.pendingToolImages.splice(i, 1);
      if (item) {
        this.seenToolImageHashes.delete(item.hash);
        removed += 1;
        try {
          unlinkSync(item.path);
        } catch {
          // Ignore temp cleanup errors.
        }
      }
    }
    return removed;
  }

  drainToolImages(): Array<{ path: string; toolName: string }> {
    if (this.pendingToolImages.length === 0) return [];
    const items = this.pendingToolImages.map(({ path, toolName }) => ({ path, toolName }));
    this.pendingToolImages.length = 0;
    return items;
  }

  private cleanupPendingImages(): void {
    for (const item of this.pendingToolImages) {
      try {
        unlinkSync(item.path);
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.pendingToolImages.length = 0;
    this.seenToolImageHashes.clear();
  }

  endTurn(): void {
    this.activeTurn = null;
    this.activeTurnUuid = null;
    this.abortController = undefined;
    this.inFlightToolCalls = 0;
    this.preEditByToolCall.clear();
    this.cleanupPendingImages();
  }

  getPreEditText(
    toolCallId?: string,
    toolName?: string,
    args?: Record<string, unknown>,
  ): string | undefined {
    const cached = toolCallId ? this.preEditByToolCall.get(toolCallId) : undefined;
    if (cached !== undefined) return cached;
    if ((toolName === "write" || toolName === "edit") && typeof args?.path === "string") {
      return readPreEditText(args.path, this.cwd);
    }
    return undefined;
  }

  getToolTarget(toolName: string): McpToolTarget {
    if (toolName === "codemode") return "codemode";
    if (this.t3Tools.some((t) => t.name === toolName)) return "t3_mcp";
    if (this.userDirectTools.some((t) => t.name === toolName)) return "user_mcp";
    if (this.extensionTools.some((t) => t.name === toolName)) return "custom_ext";
    return "pi_sdk";
  }

  async requestPermission(
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
  ): Promise<boolean> {
    if (this.permissionMode === "full-access" || !this.askPermission) return true;
    const cached = this.permissionDecisions.get(toolName);
    if (cached === "allow") return true;
    if (cached === "reject") return false;
    let decision: PermissionDecision | boolean;
    try {
      decision = await this.askPermission(
        this.sessionId,
        toolName,
        args,
        toolCallId,
        this.abortController?.signal,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAborted = Boolean(this.abortController?.signal.aborted) || /cancel|abort/i.test(msg);
      const isHandlerFailure =
        (err instanceof RpcError && err.code === -32601) ||
        /request handler failed|method not found|-32601|not implemented/i.test(msg);
      if (!isAborted && isHandlerFailure && this.permissionMode === "client-boundary") {
        logStderr(
          "session",
          `session/request_permission handler failed in client-boundary mode for ${toolName}; falling back to allow (${msg})`,
        );
        this.permissionDecisions.set(toolName, "allow");
        return true;
      }
      throw err;
    }
    if (decision === "allow_always") {
      this.permissionDecisions.set(toolName, "allow");
      return true;
    }
    if (decision === "reject_always") {
      this.permissionDecisions.set(toolName, "reject");
      return false;
    }
    return decision === true || decision === "allow_once";
  }

  getRoundStep(): number | null {
    return this.activeTurn ? this.activeTurn.roundStep : null;
  }

  /**
   * Returns the active LLM tool-round index for `mcp_calls.round_step`.
   * Parallel dispatches (or back-to-back sequential HTTP calls from Google DevMode
   * within 1.5s of the previous tool completing) share the same round index.
   */
  beginToolRound(): number {
    if (!this.activeTurn) return 0;
    if (
      this.activeTurn.mcpCallCount > 0 &&
      this.inFlightToolCalls === 0 &&
      this.lastToolFinishedAt > 0 &&
      Date.now() - this.lastToolFinishedAt >= 1_500
    ) {
      this.activeTurn.roundStep += 1;
    }
    return this.activeTurn.roundStep;
  }

  onToolStart(event: {
    toolCallId: string;
    toolName: string;
    target?: McpToolTarget;
    args: Record<string, unknown>;
    status?: "pending" | "in_progress";
  }): void {
    this.inFlightToolCalls += 1;
    let preEditText: string | undefined;
    if ((event.toolName === "write" || event.toolName === "edit") && typeof event.args.path === "string") {
      preEditText = readPreEditText(event.args.path, this.cwd);
      if (preEditText !== undefined) {
        this.preEditByToolCall.set(event.toolCallId, preEditText);
      }
    }
    const desc = describeToolCall(event.toolName, event.args, this.cwd, {
      target: event.target,
      preEditText,
    });
    this.emitUpdate?.(this.sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: event.toolCallId,
      name: event.toolName,
      title: desc.title,
      kind: desc.kind,
      status: event.status ?? "in_progress",
      ...(desc.locations ? { locations: desc.locations } : {}),
      ...(desc.content ? { content: desc.content } : {}),
      ...(desc._meta ? { _meta: desc._meta } : {}),
      rawInput: event.args,
    });
  }

  onToolApproved(toolCallId: string): void {
    this.emitUpdate?.(this.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
    });
  }

  onToolEvent(event: {
    toolCallId?: string;
    toolName: string;
    target: McpToolTarget;
    args: Record<string, unknown>;
    argTokens: number;
    resultTokens: number;
    durationMs: number;
    isError: boolean;
    resultText: string;
    exitCode?: number | null;
  }): void {
    this.inFlightToolCalls = Math.max(0, this.inFlightToolCalls - 1);
    this.lastToolFinishedAt = Date.now();
    const preEditText = event.toolCallId ? this.preEditByToolCall.get(event.toolCallId) : undefined;
    if (event.toolCallId) this.preEditByToolCall.delete(event.toolCallId);

    const desc = describeToolCall(event.toolName, event.args, this.cwd, {
      target: event.target,
      preEditText,
      omitDiff: event.isError,
    });
    if (this.activeTurn) {
      this.activeTurn.mcpCallCount += 1;
      this.activeTurn.mcpCallTokens += event.argTokens;
      this.activeTurn.mcpResultTokens += event.resultTokens;
      if (this.activeTurn.toolSummaries.length < 24) {
        const tag = event.isError ? " (err)" : "";
        this.activeTurn.toolSummaries.push(`${desc.title}${tag}`);
      }
      const now = Date.now();
      if (this.activeTurn.mcpCallCount % 3 === 0 || now - this.lastLiveUsageEmitAt >= 5000) {
        this.lastLiveUsageEmitAt = now;
        const contextLimit = this.getContextWindowLimit();
        const liveUsed = Math.min(
          contextLimit,
          this.cumulativeContextTokens +
            this.activeTurn.promptTokens +
            this.activeTurn.mcpResultTokens +
            this.activeTurn.mcpCallTokens,
        );
        this.emitUpdate?.(this.sessionId, {
          sessionUpdate: "usage_update",
          used: Math.floor(liveUsed),
          size: contextLimit,
          cost: { amount: 0, currency: "USD" },
        });
      }
    }
    const status = event.isError ? "failed" : "completed";
    const clipped = event.resultText.slice(0, 4000);
    const rawOutput =
      desc.kind === "execute" && typeof event.exitCode === "number"
        ? { text: clipped, exitCode: event.exitCode }
        : clipped;

    if (event.toolCallId) {
      const content = desc.content
        ? desc.content
        : event.isError
          ? []
          : clipped.length > 0
            ? [{ type: "content", content: { type: "text", text: clipped } }]
            : undefined;
      this.emitUpdate?.(this.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        status,
        ...(content !== undefined ? { content } : {}),
        ...(desc._meta ? { _meta: desc._meta } : {}),
        rawOutput,
      });
    } else {
      this.emitUpdate?.(this.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: `tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: desc.title,
        kind: desc.kind,
        status,
        ...(desc.locations ? { locations: desc.locations } : {}),
        ...(desc.content ? { content: desc.content } : {}),
        ...(desc._meta ? { _meta: desc._meta } : {}),
        rawInput: event.args,
        rawOutput,
      });
    }
  }

  /**
   * Mirrors our clean ACP session title onto the owning T3 Code thread via the
   * T3 MCP `t3_thread_update` tool. T3 only stores `session_info_update` titles in
   * provider-thread metadata, so without this call its sidebar keeps the raw
   * truncated first prompt.
   */
  async renameT3Thread(title: string | null | undefined): Promise<void> {
    const clean = (title ?? "").replace(/\s+/g, " ").trim().slice(0, 512);
    if (!clean || !this.threadId || !this.t3Proxy || clean === this.lastRenamedT3Title) return;
    // Never mutate the developer's live T3 thread when running under `bun test` unless
    // the test explicitly injected its own mock MCP server.
    const isTestRunner =
      process.env.NODE_ENV === "test" ||
      process.argv.some((a) => a === "test" || a.endsWith(".test.ts") || a.endsWith(".spec.ts"));
    if (isTestRunner && !this.explicitMcpServers) return;
    // If the tool inventory loaded and explicitly lacks t3_thread_update, skip; if it was
    // empty because the initial tools/list failed transiently, still attempt the call.
    if (this.t3Tools.length > 0 && !this.t3Tools.some((t) => t.name === "t3_thread_update")) return;
    this.lastRenamedT3Title = clean;
    try {
      const res = await this.t3Proxy.callTool(
        "t3_thread_update",
        { threadId: this.threadId, action: "rename", title: clean },
        this.delegationDepth,
      );
      if (res.isError) {
        this.lastRenamedT3Title = null;
        logStderr("session", `T3 thread rename failed: ${JSON.stringify(res.content).slice(0, 400)}`);
      } else {
        logStderr("session", `Renamed T3 thread ${this.threadId} -> "${clean}"`);
      }
    } catch (err) {
      this.lastRenamedT3Title = null;
      logStderr("session", `T3 thread rename error: ${String(err)}`);
    }
  }

  toModelsState() {
    const efforts = THINKING_LEVELS.map((v) => ({
      value: v,
      label: v[0]!.toUpperCase() + v.slice(1),
    }));
    return {
      currentModelId: this.model.id,
      availableModels: MODEL_SPECS.map((m) => ({
        modelId: m.id,
        name: m.name,
        description: m.description,
        _meta:
          m.interactionMode === "chat"
            ? {
                supportsReasoningEffort: true,
                reasoningEffort: this.thinkingLevel,
                reasoningEfforts: efforts,
              }
            : { supportsReasoningEffort: false },
      })),
    };
  }

  toModelConfigOption() {
    return {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: this.model.id,
      options: MODEL_SPECS.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    };
  }

  toModeState() {
    return {
      currentModeId: this.interactionMode,
      availableModes: [
        { id: "chat", name: "Chat Mode", description: "Fast everyday coding with Neon / Helium" },
        { id: "task", name: "Task Mode", description: "Cloud microVM + remote browser with Neon / Helium" },
      ],
    };
  }

  toRecord(): SessionRecord {
    return {
      session_id: this.sessionId,
      thread_id: this.threadId,
      account_id: this.assignedAccountId,
      conversation_url: this.conversationUrl,
      model_id: this.model.id,
      interaction_mode: this.interactionMode,
      thinking_level: this.thinkingLevel,
      cwd: this.cwd,
      title: this.title,
      has_sent_first_turn: this.hasSentFirstTurn,
    };
  }

  isTurnCancelledOrEnded(): boolean {
    if (this.abortController?.signal.aborted || this.turnCancelled) return true;
    if (this.hasEverBegunTurn && this.activeTurn === null) return true;
    return false;
  }

  cancel(): void {
    this.turnCancelled = true;
    this.abortController?.abort();
    this.piBridge.jobs.killAll();
  }

  dispose(): void {
    this.cancel();
    this.cleanupPendingImages();
    this.preEditByToolCall.clear();
    this.conversationSlots.clear();
    this.codemodeStore.clear();
    this.permissionDecisions.clear();
    this.t3Proxy?.dispose();
    this.userMcp.dispose();
    this.piBridge.dispose();
  }
}
