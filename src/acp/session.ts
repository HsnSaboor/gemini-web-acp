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
import type { CodemodeDeps } from "../mcp/codemode.ts";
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
  controlToken?: string | null;
}

export interface TurnCounters {
  turnUuid: string;
  startedAt: number;
  promptText: string;
  promptTokens: number;
  promptTokensComputed: boolean;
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
  clientEnv?: Readonly<Record<string, string>>;
  additionalDirectories?: string[];
  config: AppConfig;
  getProtocolVersion?: () => number;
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
const MAX_PRE_EDIT_ENTRIES = 16;
export const DEFAULT_MAX_VISUAL_RELAYS = 8;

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

type DiffOperation = "add" | "delete" | "modify" | "move" | "copy";

function splitPatchLines(s: string): string[] {
  if (!s) return [];
  const lines = s.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

function buildDiffLines(
  oldText: string | undefined,
  newText: string | undefined,
): { oldLines: string[]; newLines: string[]; body: string[] } {
  const oldLines = oldText !== undefined ? splitPatchLines(oldText) : [];
  const newLines = newText !== undefined ? splitPatchLines(newText) : [];
  return {
    oldLines,
    newLines,
    body: [
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ],
  };
}

function buildPatchHunk(oldText: string | undefined, newText: string | undefined): string {
  const { oldLines, newLines, body } = buildDiffLines(oldText, newText);
  if (oldLines.length === 0 && newLines.length === 0) return "";
  const oldStart = oldLines.length === 0 ? 0 : 1;
  const newStart = newLines.length === 0 ? 0 : 1;
  return [
    `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`,
    ...body,
  ].join("\n");
}

function buildEditSnippet(edits: Array<{ oldText?: string; newText?: string }>): string {
  const blocks: string[] = [];
  for (const e of edits) {
    if (typeof e?.newText !== "string") continue;
    const { body } = buildDiffLines(typeof e.oldText === "string" ? e.oldText : undefined, e.newText);
    if (body.length > 0) blocks.push(body.join("\n"));
  }
  return blocks.join("\n...\n");
}

function buildUnifiedPatch(
  absPath: string,
  operation: Extract<DiffOperation, "add" | "delete" | "modify">,
  hunks: Array<{ oldText?: string; newText?: string }>,
): string {
  if (hunks.length === 0) return "";
  const normPath = absPath.replace(/^\/+/, "");
  const fmtPath = (prefix: "a" | "b") =>
    /[\s"\\]/.test(normPath) ? JSON.stringify(`${prefix}/${normPath}`) : `${prefix}/${normPath}`;
  const aPath = fmtPath("a");
  const bPath = fmtPath("b");
  const header = [`diff --git ${aPath} ${bPath}`];
  if (operation === "add") {
    header.push("new file mode 100644", "--- /dev/null", `+++ ${bPath}`);
  } else if (operation === "delete") {
    header.push("deleted file mode 100644", `--- ${aPath}`, "+++ /dev/null");
  } else {
    header.push(`--- ${aPath}`, `+++ ${bPath}`);
  }
  const renderedHunks = hunks
    .map((h) => buildPatchHunk(h.oldText, h.newText))
    .filter((h) => h.length > 0);
  return [...header, ...renderedHunks].join("\n");
}

export function describeToolCall(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  opts?: { target?: McpToolTarget; preEditText?: string; omitDiff?: boolean; protocolVersion?: number },
): {
  kind: AcpToolKind;
  title: string;
  locations?: Array<{ path: string; line?: number }>;
  content?: Array<Record<string, unknown>>;
  _meta?: Record<string, unknown>;
} {
  const protocolVersion = opts?.protocolVersion ?? 1;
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
      let updated: string | undefined;
      if (opts?.preEditText !== undefined) {
        let candidate = opts.preEditText;
        let allApplied = true;
        for (const e of edits) {
          if (typeof e?.oldText !== "string" || typeof e?.newText !== "string") {
            allApplied = false;
            break;
          }
          const idx = candidate.indexOf(e.oldText);
          if (idx < 0) {
            allApplied = false;
            break;
          }
          candidate = candidate.slice(0, idx) + e.newText + candidate.slice(idx + e.oldText.length);
        }
        if (allApplied) {
          updated = candidate;
        }
      }
      if (protocolVersion >= 2) {
        const operation: DiffOperation = "modify";
        if (updated !== undefined && opts?.preEditText !== undefined) {
          const patchText = buildUnifiedPatch(abs, operation, [{ oldText: opts.preEditText, newText: updated }]);
          diffs = [
            {
              type: "diff",
              changes: [{ operation, path: abs }],
              ...(patchText ? { patch: { format: "git_patch", text: patchText } } : {}),
            },
          ];
        } else {
          const snippetText = buildEditSnippet(edits);
          diffs = [
            {
              type: "diff",
              changes: [{ operation, path: abs }],
              ...(snippetText ? { patch: { format: "snippet", text: snippetText } } : {}),
            },
          ];
        }
      } else {
        if (updated !== undefined) {
          diffs = [{ type: "diff", path: abs, oldText: opts!.preEditText, newText: updated }];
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
    const operation = opts?.preEditText === undefined ? "add" : "modify";
    const diffContent =
      !opts?.omitDiff && abs && text !== undefined
        ? protocolVersion >= 2
          ? [
              {
                type: "diff",
                changes: [{ operation, path: abs }],
                patch: {
                  format: "git_patch",
                  text: buildUnifiedPatch(abs, operation, [{ oldText: opts?.preEditText, newText: text }]),
                },
              },
            ]
          : [
              {
                type: "diff",
                path: abs,
                ...(opts?.preEditText !== undefined ? { oldText: opts.preEditText } : {}),
                newText: text,
              },
            ]
        : undefined;
    return {
      kind: "edit",
      title: pathArg ? `Write ${pathArg}` : "Write file",
      ...(pathArg ? { locations: [resolveLoc(pathArg)] } : {}),
      ...(diffContent ? { content: diffContent } : {}),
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

export interface NativeToolDescriptor {
  name: string;
  kind: AcpToolKind;
  title: string;
}

/**
 * Projects Gemini Cloud VM & internal native tool calls into canonical ACP tool
 * descriptors so T3 Code renders `execute_bash` as native `command_execution`,
 * `google:search` as search, `google:browse` as fetch, `view_file` as read,
 * `write_to_file` as edit, and internal tools with clean human-readable titles.
 */
export function describeNativeToolCall(
  namespace: string,
  toolName: string,
  explanation?: string | null,
): NativeToolDescriptor {
  const ns = namespace.trim();
  const rawName = toolName.trim();
  const cleanExpl = explanation?.trim() || "";
  const fqName =
    ns && ns !== "default_api" && !rawName.includes(":") ? `${ns}:${rawName}` : rawName;

  if (rawName === "execute_bash" || fqName === "execute_bash") {
    return {
      name: "vm.execute_bash",
      kind: "execute",
      title: cleanExpl || "Run VM bash command",
    };
  }
  if (fqName === "google:search" || rawName === "google:search") {
    return {
      name: "google:search",
      kind: "search",
      title: cleanExpl || "Google Search",
    };
  }
  if (fqName === "google:browse" || rawName === "google:browse") {
    return {
      name: "google:browse",
      kind: "fetch",
      title: cleanExpl || "Browse web page",
    };
  }
  if (rawName === "view_file" || fqName === "view_file") {
    return {
      name: "vm.view_file",
      kind: "read",
      title: cleanExpl || "View file",
    };
  }
  if (rawName === "write_to_file" || fqName === "write_to_file") {
    return {
      name: "vm.write_to_file",
      kind: "edit",
      title: cleanExpl || "Write file",
    };
  }
  if (fqName === "google:show_file" || rawName === "google:show_file") {
    return {
      name: "google:show_file",
      kind: "other",
      title: cleanExpl || "Show file",
    };
  }
  if (rawName === "lookup_skills" || fqName === "lookup_skills") {
    return {
      name: "lookup_skills",
      kind: "other",
      title: cleanExpl || "Look up skills",
    };
  }
  if (rawName === "invoke_subagent" || fqName === "invoke_subagent" || ns === "invoke_subagent") {
    return {
      name: "invoke_subagent",
      kind: "other",
      title: cleanExpl || "Run background subagent",
    };
  }
  if (rawName === "request_internet_access" || fqName === "request_internet_access") {
    return {
      name: "request_internet_access",
      kind: "other",
      title: cleanExpl || "Request VM internet access",
    };
  }
  return {
    name: fqName || "native_tool",
    kind: "other",
    title: cleanExpl || fqName || "Native tool",
  };
}


/** Per-thread ACP session holding worktree-scoped pi tools, T3 proxy, and turn telemetry. */
export class SessionContext implements McpSessionLike {
  readonly sessionId: string;
  readonly cwd: string;
  readonly threadId: string | null;
  readonly delegationDepth: number;
  permissionMode: string;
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
  lastToolStartedAt = 0;
  lastToolFinishedAt = 0;
  pendingCompactionSummary: string | null = null;
  pendingModeHandoff: { fromMode: InteractionMode; toMode: InteractionMode } | null = null;
  pendingHandoffReason: HandoffReason | null = null;
  inheritedFromThread = false;
  cancelEpoch = 0;
  private hasEverBegunTurn = false;
  private turnCancelled = false;
  private disposed = false;
  readonly conversationSlots = new Map<string, ConversationSlot>();
  readonly activeSubagents = new Map<string, { title: string | null; completed: boolean }>();

  private readonly explicitMcpServers: boolean;
  private readonly clientEnv?: Readonly<Record<string, string>>;
  private readonly permissionDecisions = new Map<string, "allow" | "reject">();
  private lastLiveUsageEmitAt = 0;
  private lastRenamedT3Title: string | null = null;

  private readonly pendingToolImages: Array<{ path: string; toolName: string; hash: string }> = [];
  private readonly seenToolImageHashes = new Set<string>();
  private visualRelaysRemaining = DEFAULT_MAX_VISUAL_RELAYS;
  private readonly preEditByToolCall = new Map<string, string>();
  private readonly openMcpToolCallIds = new Set<string>();
  private readonly openNativeToolCalls = new Map<string, string>();

  private readonly piBridge: PiBridge;
  private t3Proxy: T3McpProxy | null;
  private t3EndpointHeaders: string;
  private readonly userMcp: UserMcpManager;
  private readonly maxDelegationDepth: number;
  private readonly codemodeStore = new Map<string, unknown>();
  private codemodeTool: McpToolEntry | null;
  private readonly extensionTools: McpToolEntry[];
  private userDirectTools: McpToolEntry[];
  private t3Tools: McpToolEntry[] = [];
  private getProtocolVersion?: SessionCreateOptions["getProtocolVersion"];
  private emitUpdate?: SessionCreateOptions["emitUpdate"];
  private askPermission?: SessionCreateOptions["askPermission"];

  private constructor(
    sessionId: string,
    opts: SessionCreateOptions,
    piBridge: PiBridge,
    t3Proxy: T3McpProxy | null,
    t3EndpointHeaders: Record<string, string> | undefined,
    userMcp: UserMcpManager,
    extensionTools: McpToolEntry[],
    userDirectTools: McpToolEntry[],
    t3Tools: McpToolEntry[],
    createCodemodeToolFn?: (deps: CodemodeDeps) => McpToolEntry,
  ) {
    this.sessionId = sessionId;
    this.cwd = opts.cwd;
    this.explicitMcpServers = Boolean(opts.mcpServers && opts.mcpServers.length > 0);
    this.clientEnv = opts.clientEnv;
    const envVal = (key: string): string | undefined =>
      opts.clientEnv !== undefined ? opts.clientEnv[key] : process.env[key];
    // Explicit `null` (e.g. session/fork without a new threadId) must NOT fall back to T3CODE_THREAD_ID.
    this.threadId = opts.threadId !== undefined ? opts.threadId : (envVal("T3CODE_THREAD_ID") ?? null);
    const rawDepth = opts.delegationDepth ?? Number(envVal("GEMINI_ACP_DELEGATION_DEPTH") ?? 0);
    this.delegationDepth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.floor(rawDepth) : 0;
    this.permissionMode =
      opts.permissionMode ??
      envVal("GEMINI_ACP_PERMISSION_MODE") ??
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
    this.t3EndpointHeaders = SessionContext.normalizeRecord(t3EndpointHeaders);
    this.userMcp = userMcp;
    this.maxDelegationDepth = opts.config.mcp.max_delegation_depth;
    this.extensionTools = extensionTools;
    this.userDirectTools = userDirectTools;
    this.t3Tools = t3Tools;
    this.getProtocolVersion = opts.getProtocolVersion;
    this.emitUpdate = opts.emitUpdate;
    this.askPermission = opts.askPermission;
    this.codemodeTool =
      createCodemodeToolFn
        ? createCodemodeToolFn({
            getBaseTools: () => this.getBaseTools(),
            userMcp: this.userMcp,
            sessionStore: this.codemodeStore,
          })
        : null;
  }

  private static extractClientUserMcpConfigs(mcpServers?: AcpMcpServerEntry[]): UserMcpServerConfig[] {
    if (!Array.isArray(mcpServers) || mcpServers.length === 0) return [];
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
    const clientConfigs: UserMcpServerConfig[] = [];
    for (const entry of mcpServers) {
      if (!entry?.name || entry.name === "t3-code") continue;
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
    return clientConfigs;
  }

  private static normalizeRecord(rec?: Record<string, string>): string {
    if (!rec) return "";
    return JSON.stringify(
      Object.entries(rec).sort(([a], [b]) => a.localeCompare(b)),
    );
  }

  static async create(opts: SessionCreateOptions): Promise<SessionContext> {
    const sessionId = opts.sessionId ?? `sess-${randomUUID().slice(0, 12)}`;
    const rawAdditional = Array.isArray(opts.additionalDirectories)
      ? opts.additionalDirectories.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
      : [];
    const piBridge = createPiBridge(opts.cwd, {
      softTimeoutSec: opts.config.mcp.bash_soft_timeout_sec,
      ...(rawAdditional.length > 0 ? { allowlist: rawAdditional } : {}),
    });
    const userMcp = new UserMcpManager(
      opts.cwd,
      opts.config.mcp.load_user_mcp === false ? [] : undefined,
    );
    // Register any non-T3 client-supplied ACP mcpServers (HTTP or stdio) into UserMcpManager.
    const clientConfigs = SessionContext.extractClientUserMcpConfigs(opts.mcpServers);
    if (clientConfigs.length > 0) {
      userMcp.addServerConfigs(clientConfigs);
    }
    const t3Endpoint = resolveT3Endpoint(
      opts.mcpServers,
      opts.config.mcp.max_delegation_depth,
      opts.clientEnv,
    );
    const t3Proxy = t3Endpoint ? new T3McpProxy(t3Endpoint) : null;
    const builtinNames = new Set([...piBridge.tools.map((t) => t.name), "codemode"]);
    // Session creation is latency-sensitive in T3 Code; load extension tools, user MCP
    // servers and the T3 MCP tool inventory concurrently instead of serially.
    let extensionTools: McpToolEntry[];
    let userDirectTools: McpToolEntry[];
    let t3Tools: McpToolEntry[];
    let createCodemodeToolFn: ((deps: CodemodeDeps) => McpToolEntry) | undefined;
    try {
      [extensionTools, userDirectTools, t3Tools, createCodemodeToolFn] = await Promise.all([
        opts.config.mcp.load_pi_extensions
          ? import("../mcp/extensions.ts").then((m) => m.loadPiExtensions(opts.cwd, builtinNames))
          : Promise.resolve([]),
        opts.config.mcp.load_user_mcp === false && !(opts.mcpServers?.some((s) => s.name && s.name !== "t3-code"))
          ? Promise.resolve([])
          : userMcp.loadDirectTools(),
        t3Proxy ? t3Proxy.listTools() : Promise.resolve([]),
        opts.config.mcp.enable_codemode !== false
          ? import("../mcp/codemode.ts").then((m) => m.createCodemodeTool)
          : Promise.resolve(undefined),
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
      t3Endpoint?.headers,
      userMcp,
      extensionTools,
      userDirectTools,
      t3Tools,
      createCodemodeToolFn,
    );
  }

  async reconcileClientConfig(opts: {
    mcpServers?: AcpMcpServerEntry[];
    permissionMode?: string;
  }): Promise<void> {
    if (typeof opts.permissionMode === "string" && opts.permissionMode.trim()) {
      this.permissionMode = opts.permissionMode.trim();
    }
    if (!Array.isArray(opts.mcpServers)) return;

    const refreshTasks: Promise<void>[] = [];

    // 1. Reconcile T3 Code MCP proxy endpoint / bearer token / headers if changed.
    const nextT3Endpoint = resolveT3Endpoint(opts.mcpServers, this.maxDelegationDepth, this.clientEnv);
    const prevT3Url = this.t3Proxy?.url ?? null;
    const prevT3Auth = this.t3Proxy?.authorization ?? null;
    const nextT3Url = nextT3Endpoint?.url ?? null;
    const nextT3Auth = nextT3Endpoint?.authorization ?? null;
    const nextT3Headers = SessionContext.normalizeRecord(nextT3Endpoint?.headers);
    if (
      nextT3Endpoint &&
      (nextT3Url !== prevT3Url || nextT3Auth !== prevT3Auth || nextT3Headers !== this.t3EndpointHeaders)
    ) {
      const oldProxy = this.t3Proxy;
      const nextProxy = new T3McpProxy(nextT3Endpoint);
      this.t3Proxy = nextProxy;
      this.t3EndpointHeaders = nextT3Headers;
      this.t3Tools = [];
      oldProxy?.dispose();
      refreshTasks.push(
        nextProxy.listTools(true).then((tools) => {
          if (!this.disposed && this.t3Proxy === nextProxy) {
            this.t3Tools = tools;
          }
        }),
      );
    }

    // 2. Reconcile non-T3 client-supplied MCP servers (HTTP/stdio) if added or changed.
    const nextClientConfigs = SessionContext.extractClientUserMcpConfigs(opts.mcpServers);
    if (nextClientConfigs.length > 0) {
      const existingByName = new Map(this.userMcp.getConfigs().map((c) => [c.name, c]));
      const changed: UserMcpServerConfig[] = [];
      for (const cfg of nextClientConfigs) {
        const prev = existingByName.get(cfg.name);
        if (
          !prev ||
          prev.url !== cfg.url ||
          prev.command !== cfg.command ||
          JSON.stringify(prev.args) !== JSON.stringify(cfg.args) ||
          SessionContext.normalizeRecord(prev.headers) !== SessionContext.normalizeRecord(cfg.headers) ||
          SessionContext.normalizeRecord(prev.env) !== SessionContext.normalizeRecord(cfg.env)
        ) {
          changed.push(cfg);
        }
      }
      if (changed.length > 0) {
        this.userMcp.addServerConfigs(changed);
        refreshTasks.push(
          this.userMcp.loadDirectTools().then((tools) => {
            if (!this.disposed) {
              this.userDirectTools = tools;
            }
          }),
        );
      }
    }

    if (refreshTasks.length > 0) {
      await Promise.all(refreshTasks);
    }
  }

  needsToolRefresh(): boolean {
    return Boolean(this.t3Proxy) && this.t3Tools.length === 0;
  }

  async refreshTools(): Promise<void> {
    if (this.disposed || !this.t3Proxy) return;
    const refreshed = await this.t3Proxy.listTools(true);
    if (!this.disposed && refreshed.length > 0) {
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
    const incomingSyncedId = Math.max(0, Math.floor(slot.lastSyncedMessageId));
    this.conversationSlots.set(key, {
      accountId: slot.accountId,
      interactionMode: slot.interactionMode,
      conversationUrl: slot.conversationUrl,
      lastSyncedMessageId:
        incomingSyncedId > 0
          ? incomingSyncedId
          : sameConversation
            ? prev.lastSyncedMessageId
            : 0,
      cursorRid: slot.cursorRid ?? (sameConversation ? (prev?.cursorRid ?? null) : null),
      cursorRcid: slot.cursorRcid ?? (sameConversation ? (prev?.cursorRcid ?? null) : null),
      controlToken: slot.controlToken ?? (sameConversation ? (prev?.controlToken ?? null) : null),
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
          controlToken: s.control_token ?? null,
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

  toThinkingConfigOption(protocolVersion = 1) {
    const idField = protocolVersion >= 2 ? { configId: "thinking" as const } : { id: "thinking" as const };
    return {
      ...idField,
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

  toConfigOptions(protocolVersion = 1) {
    const options: any[] = [this.toModelConfigOption(protocolVersion)];
    if (this.interactionMode === "chat") options.push(this.toThinkingConfigOption(protocolVersion));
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
    this.visualRelaysRemaining = DEFAULT_MAX_VISUAL_RELAYS;
    this.hasEverBegunTurn = true;
    this.turnCancelled = false;
    this.abortController = new AbortController();
    this.lastToolStartedAt = 0;
    this.lastToolFinishedAt = 0;
    this.lastLiveUsageEmitAt = 0;
    this.openMcpToolCallIds.clear();
    this.openNativeToolCalls.clear();
    this.activeSubagents.clear();
    const counters: TurnCounters = {
      turnUuid: randomUUID(),
      startedAt: Date.now(),
      promptText,
      promptTokens: 0,
      promptTokensComputed: false,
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

  ensurePromptTokens(): number {
    if (!this.activeTurn) return 0;
    if (!this.activeTurn.promptTokensComputed) {
      this.activeTurn.promptTokens = countTokens(this.activeTurn.promptText);
      this.activeTurn.promptTokensComputed = true;
    }
    return this.activeTurn.promptTokens;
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

  setVisualRelaysRemaining(n: number): void {
    this.visualRelaysRemaining = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  }

  decrementVisualRelaysRemaining(): number {
    this.visualRelaysRemaining = Math.max(0, this.visualRelaysRemaining - 1);
    return this.visualRelaysRemaining;
  }

  getVisualRelaysRemaining(): number {
    return this.visualRelaysRemaining;
  }

  queueToolImage(filePath: string, toolName: string, hash: string): boolean {
    if (this.isTurnCancelledOrEnded()) return false;
    if (this.visualRelaysRemaining <= 0) return false;
    if (this.seenToolImageHashes.has(hash) || this.pendingToolImages.length >= 10) return false;
    this.seenToolImageHashes.add(hash);
    this.pendingToolImages.push({ path: filePath, toolName, hash });
    return true;
  }

  clearToolImages(toolName?: string): number {
    let removed = 0;
    for (let i = this.pendingToolImages.length - 1; i >= 0; i--) {
      if (toolName !== undefined && this.pendingToolImages[i]!.toolName !== toolName) continue;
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
    this.openMcpToolCallIds.clear();
    this.openNativeToolCalls.clear();
    this.activeSubagents.clear();
    this.cleanupPendingImages();
  }

  trackOpenNativeToolCall(toolCallId: string, targetSessionId: string = this.sessionId): void {
    if (!toolCallId) return;
    this.openNativeToolCalls.set(toolCallId, targetSessionId);
  }

  markNativeToolCallSettled(toolCallId: string): void {
    if (!toolCallId) return;
    this.openNativeToolCalls.delete(toolCallId);
  }

  /**
   * Settles any still-open native (and optionally MCP) tool calls to a terminal
   * status (`completed` on clean finish, `failed` on cancel/error) so T3 Code
   * never renders orphaned in-progress rows.
   */
  settleOpenToolCalls(
    status: "completed" | "failed",
    opts?: { includeMcp?: boolean; onlySessionId?: string },
  ): number {
    let settled = 0;
    for (const [toolCallId, targetSessionId] of [...this.openNativeToolCalls.entries()]) {
      if (opts?.onlySessionId && targetSessionId !== opts.onlySessionId) continue;
      this.openNativeToolCalls.delete(toolCallId);
      this.emitUpdate?.(targetSessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status,
      });
      settled += 1;
    }
    if (opts?.includeMcp && (!opts.onlySessionId || opts.onlySessionId === this.sessionId)) {
      for (const toolCallId of [...this.openMcpToolCallIds]) {
        this.openMcpToolCallIds.delete(toolCallId);
        this.emitUpdate?.(this.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId,
          status,
        });
        settled += 1;
      }
    }
    return settled;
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
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.disposed) return false;
    const sessionSignal = this.abortController?.signal;
    const combinedSignal =
      sessionSignal && signal
        ? AbortSignal.any([sessionSignal, signal])
        : (signal ?? sessionSignal);
    if (combinedSignal?.aborted) return false;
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
        combinedSignal,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAborted = Boolean(combinedSignal?.aborted) || /cancel|abort/i.test(msg);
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

  getMcpCallCount(): number {
    return this.activeTurn ? this.activeTurn.mcpCallCount : 0;
  }

  getInFlightToolCalls(): number {
    return this.inFlightToolCalls;
  }

  getLastToolActivityAt(): number {
    return Math.max(this.lastToolStartedAt, this.lastToolFinishedAt);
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
    this.lastToolStartedAt = Date.now();
    this.openMcpToolCallIds.add(event.toolCallId);
    let preEditText: string | undefined;
    if ((event.toolName === "write" || event.toolName === "edit") && typeof event.args.path === "string") {
      preEditText = readPreEditText(event.args.path, this.cwd);
      if (preEditText !== undefined) {
        if (!this.preEditByToolCall.has(event.toolCallId) && this.preEditByToolCall.size >= MAX_PRE_EDIT_ENTRIES) {
          const oldestKey = this.preEditByToolCall.keys().next().value;
          if (oldestKey !== undefined) this.preEditByToolCall.delete(oldestKey);
        }
        this.preEditByToolCall.set(event.toolCallId, preEditText);
      }
    }
    const desc = describeToolCall(event.toolName, event.args, this.cwd, {
      target: event.target,
      preEditText,
      protocolVersion: this.getProtocolVersion?.() ?? 1,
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
    if (event.toolCallId) {
      this.preEditByToolCall.delete(event.toolCallId);
      this.openMcpToolCallIds.delete(event.toolCallId);
    }

    const desc = describeToolCall(event.toolName, event.args, this.cwd, {
      target: event.target,
      preEditText,
      omitDiff: event.isError,
      protocolVersion: this.getProtocolVersion?.() ?? 1,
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
        const promptTokens = this.ensurePromptTokens();
        const liveUsed = Math.min(
          contextLimit,
          this.cumulativeContextTokens +
            promptTokens +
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
        ? { output: clipped, exitCode: event.exitCode }
        : clipped;

    if (event.toolCallId) {
      const content = desc.content
        ? desc.content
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

  toModelConfigOption(protocolVersion = 1) {
    const idField = protocolVersion >= 2 ? { configId: "model" as const } : { id: "model" as const };
    return {
      ...idField,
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
    const active =
      this.interactionMode === "task"
        ? { id: "task", name: "Task Mode", description: "Cloud microVM + remote browser with Neon / Helium" }
        : { id: "chat", name: "Chat Mode", description: "Fast everyday coding with Neon / Helium" };
    return {
      currentModeId: this.interactionMode,
      availableModes: [active],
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
    this.disposed = true;
    this.cancel();
    this.activeTurn = null;
    this.activeTurnUuid = null;
    this.abortController = undefined;
    this.inFlightToolCalls = 0;
    this.pendingCompactionSummary = null;
    this.pendingModeHandoff = null;
    this.pendingHandoffReason = null;
    this.cleanupPendingImages();
    this.preEditByToolCall.clear();
    this.openMcpToolCallIds.clear();
    this.openNativeToolCalls.clear();
    this.activeSubagents.clear();
    this.conversationSlots.clear();
    this.codemodeStore.clear();
    this.permissionDecisions.clear();
    this.t3Tools = [];
    this.userDirectTools = [];
    this.extensionTools.length = 0;
    this.codemodeTool = null;
    this.getProtocolVersion = undefined;
    this.emitUpdate = undefined;
    this.askPermission = undefined;
    this.t3Proxy?.dispose();
    this.t3Proxy = null;
    this.userMcp.dispose();
    this.piBridge.dispose();
  }
}
