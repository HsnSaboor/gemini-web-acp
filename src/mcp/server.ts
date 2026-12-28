import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logStderr, normalizeRemotePeers, type McpConfig } from "../config.ts";
import { redactSecrets } from "./guard.ts";
import { countJsonTokens, countTokens, getActiveTokenizerId } from "../telemetry/tokenizer.ts";
import type { McpToolTarget, TelemetryDB } from "../telemetry/db.ts";
import { textResult, type McpToolEntry, type McpToolResult, type ToolExecContext } from "./result-utils.ts";
import { DEFAULT_MCP_OUTPUT_MAX_BYTES, limitMcpTextOutput } from "./output-limit.ts";
import { extForMime, normalizeMimeType, stripBase64DataUri } from "../mime-utils.ts";
import { perfLog } from "../perf.ts";

export interface McpSessionLike {
  sessionId: string;
  cwd: string;
  delegationDepth: number;
  activeTurnUuid: string | null;
  abortController?: AbortController;
  isTurnCancelledOrEnded?(): boolean;
  getTools(): McpToolEntry[];
  /** Optional refresh hook to recover/refresh remote T3 tools when missing. */
  refreshTools?(): Promise<void>;
  needsToolRefresh?(): boolean;
  /** Current active LLM tool-round counter for exact `mcp_calls.round_step` tracking. */
  getRoundStep?(): number | null;
  beginToolRound?(): number;
  queueToolImage?(filePath: string, toolName: string, hash: string): boolean;
  clearToolImages?(toolName?: string): number;
  getVisualRelaysRemaining?(): number;
  requestPermission?(
    toolName: string,
    args: Record<string, unknown>,
    toolCallId?: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  onToolStart?(event: {
    toolCallId: string;
    toolName: string;
    target?: McpToolTarget;
    args: Record<string, unknown>;
    status?: "pending" | "in_progress";
  }): void;
  onToolApproved?(toolCallId: string): void;
  onToolEvent?(event: {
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
  }): void;
}

export interface McpServerOptions {
  config: McpConfig;
  telemetry?: TelemetryDB;
  getSession: (sessionId?: string) => McpSessionLike | null;
  preferPeers?: boolean;
  /** Optional override for peer forwarding timeout (default 55_000ms). */
  peerForwardTimeoutMs?: number;
  /** Optional override for remote peer down-cooldown (default 12_000ms). */
  remotePeerCooldownMs?: number;
  /** Optional override for remote peer tools/list timeout (default 4_000ms). */
  remotePeerListTimeoutMs?: number;
  /** Optional override for BotGuard token vending (defaults to lazy getBotGuardSolver().getToken()). */
  getBotGuardToken?: () => Promise<{ response: string; salt: string }>;
  /** Optional extra fields to spread into GET /healthz JSON response. */
  getHealthExtra?: () => Record<string, unknown>;
  /** Optional callback invoked when a peer process promotes itself to primary hub. */
  onPromoted?: () => void;
  /** Optional override for UTF-8 byte cap before middle-truncation + temp spill (default 20_480). */
  outputLimitBytes?: number;
  /** Optional override for temp spill directory (defaults to `<tmpdir>/gemini-web-acp-spill`). */
  spillDir?: string;
  /** Optional override for SSE progress heartbeat interval in ms (default 2_000). */
  progressHeartbeatMs?: number;
}

const SERVER_INFO = { name: "gemini-web-acp", version: "2.0.0" } as const;
const MCP_MODERN_VERSION = "2026-07-28";
const MCP_LEGACY_DEFAULT_VERSION = "2025-11-25";
const SUPPORTED_LEGACY_VERSIONS = new Set([
  MCP_LEGACY_DEFAULT_VERSION,
  "2025-06-18",
  "2025-03-26",
]);
const SUPPORTED_MCP_VERSIONS = new Set([
  MCP_MODERN_VERSION,
  ...SUPPORTED_LEGACY_VERSIONS,
]);
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const REMOTE_PEER_HOP_HEADER = "x-gemini-acp-hop";
const DEFAULT_REMOTE_PEER_COOLDOWN_MS = 12_000;
const DEFAULT_REMOTE_PEER_LIST_TIMEOUT_MS = 4_000;

function buildForwardHeaders(
  reqHeaders?: Headers,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (reqHeaders) {
    reqHeaders.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower.startsWith("mcp-") || lower === "accept") {
        headers[lower] = val;
      }
    });
  }
  if (extra) {
    Object.assign(headers, extra);
  }
  return headers;
}

function resolveRemotePeerEndpoint(peerUrl: string, secret: string): string {
  const parsed = new URL(peerUrl);
  if (parsed.pathname === "" || parsed.pathname === "/") {
    return `${parsed.origin}/mcp/${encodeURIComponent(secret)}`;
  }
  return peerUrl;
}

function isRemotePeerUnavailableStatus(status: number): boolean {
  return status === 502 || status === 503 || (status >= 520 && status <= 530);
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function decodeMcpHeaderName(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^=\?base64\?(.*)\?=$/i.exec(trimmed);
  if (!match) return trimmed;
  const payload = match[1] ?? "";
  if (!payload || !STRICT_BASE64_RE.test(payload)) return null;
  try {
    return UTF8_FATAL_DECODER.decode(Buffer.from(payload, "base64"));
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "::ffff:127.0.0.1";
}

function isAllowedOrigin(origin: string, publicUrl?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHost(host)) {
    return true;
  }
  if (host === "gemini.google.com" || host.endsWith(".google.com")) {
    return parsed.protocol === "https:";
  }
  if (publicUrl) {
    try {
      const pub = new URL(publicUrl);
      if (parsed.origin === pub.origin) return true;
    } catch {
      // Ignore malformed public_url.
    }
  }
  return false;
}

const MAX_TOOL_RESPONSE_CHARS = 120_000;
const DEFAULT_PROGRESS_HEARTBEAT_MS = 2_000;
const SPILL_ELIGIBLE_TOOLS = new Set([
  "bash",
  "bash_poll",
  "codemode",
  "grep",
  "find",
  "ls",
  "read",
  "read_files",
  "ci_logs",
]);
const SSE_ENCODER = new TextEncoder();
const MAX_MCP_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const MAX_INTERNAL_TOKENIZE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_INTERNAL_TOKENIZE_ITEMS = 100;
const PEER_WARMUP_WINDOW_MS = 2_500;
const PEER_WARMUP_POLL_MS = 100;
const PEER_WARMUP_POLL_MAX_MS = 1_500;
const PEER_SYNC_INTERVAL_MS = 5_000;
const PEER_HEALTHZ_TIMEOUT_MS = 1_500;
const PEER_PROMOTE_FAILURE_THRESHOLD = 2;

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isValidJsonDocument(text: string): boolean {
  if (text.length === 0 || text.length > MAX_TOOL_RESPONSE_CHARS) return false;
  let start = 0;
  let end = text.length - 1;
  while (start <= end && isJsonWhitespace(text.charCodeAt(start))) start++;
  if (start > end) return false;
  while (end >= start && isJsonWhitespace(text.charCodeAt(end))) end--;
  const first = text.charCodeAt(start);
  const last = text.charCodeAt(end);
  const isObject = first === 0x7b && last === 0x7d;
  const isArray = first === 0x5b && last === 0x5d;
  if (!isObject && !isArray) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function applySpillOutputLimit(
  tool: McpToolEntry,
  result: McpToolResult,
  blocks: McpToolResult["content"],
  maxBytes: number,
  spillDir?: string,
): McpToolResult["content"] {
  if (!SPILL_ELIGIBLE_TOOLS.has(tool.name) || tool.outputSchema || result.structuredContent) {
    return blocks;
  }
  return blocks.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") return block;
    if (maxBytes <= 0 || Buffer.byteLength(block.text, "utf8") <= maxBytes) return block;
    if (isValidJsonDocument(block.text)) return block;
    const limited = limitMcpTextOutput(block.text, {
      maxBytes,
      ...(spillDir ? { spillDir } : {}),
    });
    return limited.truncated ? { ...block, text: limited.text } : block;
  });
}

function parseProgressToken(meta?: Record<string, unknown>): string | number | undefined {
  const raw = meta?.progressToken;
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return undefined;
}

function clientAcceptsSse(req: Request): boolean {
  const accept = req.headers.get("accept")?.toLowerCase() ?? "";
  if (!accept) return true;
  return accept.includes("text/event-stream") || accept.includes("*/*");
}

function formatSseMessage(payload: unknown): Uint8Array {
  return SSE_ENCODER.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

function truncateWireContent(blocks: McpToolResult["content"]): McpToolResult["content"] {
  let remaining = MAX_TOOL_RESPONSE_CHARS;
  let truncated = false;
  let appendedNotice = false;
  const out: McpToolResult["content"] = [];
  for (const block of blocks) {
    if (block.type !== "text" || typeof block.text !== "string") {
      out.push(block);
      continue;
    }
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    if (block.text.length <= remaining) {
      out.push(block);
      remaining -= block.text.length;
    } else {
      out.push({
        ...block,
        text: `${block.text.slice(0, remaining)}\n...[tool output truncated at ${MAX_TOOL_RESPONSE_CHARS} chars]`,
      });
      remaining = 0;
      truncated = true;
      appendedNotice = true;
    }
  }
  if (truncated && !appendedNotice) {
    out.push({ type: "text", text: `...[tool output truncated at ${MAX_TOOL_RESPONSE_CHARS} chars]` });
  }
  return out;
}

function stageResultImages(
  session: McpSessionLike,
  toolName: string,
  blocks: McpToolResult["content"],
  isError = false,
): {
  content: McpToolResult["content"];
  notices: McpToolResult["content"];
  queued: number;
  skipped: number;
  hadImages: boolean;
} {
  const isImageResource = (
    block: McpToolResult["content"][number],
  ): block is McpToolResult["content"][number] & {
    resource: { blob: string; mimeType?: string; uri?: string };
  } => {
    if (block.type !== "resource") return false;
    const res = block.resource;
    if (!res || typeof res !== "object") return false;
    return (
      typeof res.blob === "string" &&
      res.blob.length > 0 &&
      normalizeMimeType(typeof res.mimeType === "string" ? res.mimeType : "").startsWith("image/")
    );
  };

  const isRawImage = (
    block: McpToolResult["content"][number],
  ): block is McpToolResult["content"][number] & { data: string } =>
    block.type === "image" && typeof block.data === "string" && block.data.length > 0;

  // On error results, always strip raw image pixels without queuing them for visual relay.
  if (isError) {
    let hadImages = false;
    const out: McpToolResult["content"] = [];
    for (const block of blocks) {
      if (isRawImage(block)) {
        hadImages = true;
        out.push({ type: "text", text: "[image omitted from error result]" });
      } else if (isImageResource(block)) {
        hadImages = true;
        const uri = typeof block.resource.uri === "string" ? block.resource.uri : "";
        out.push({
          type: "text",
          text: uri
            ? `[resource image omitted from error result: ${uri}]`
            : "[resource image omitted from error result]",
        });
      } else {
        out.push(block);
      }
    }
    return { content: out, notices: [], queued: 0, skipped: 0, hadImages };
  }

  if (!session.queueToolImage) {
    return { content: blocks, notices: [], queued: 0, skipped: 0, hadImages: false };
  }
  const relayBudgetExhausted = (session.getVisualRelaysRemaining?.() ?? 1) <= 0;
  let queued = 0;
  let skipped = 0;
  let hadImages = false;
  const out: McpToolResult["content"] = [];
  const notices: McpToolResult["content"] = [];
  const dir = join(tmpdir(), "gemini-web-acp-tool-images");
  for (const block of blocks) {
    let rawData: string | null = null;
    let declaredMime: string | undefined;
    let isResource = false;
    let resourceUri = "";
    if (isRawImage(block)) {
      rawData = block.data;
      declaredMime = block.mimeType;
    } else if (isImageResource(block)) {
      isResource = true;
      rawData = block.resource.blob;
      declaredMime = typeof block.resource.mimeType === "string" ? block.resource.mimeType : undefined;
      resourceUri = typeof block.resource.uri === "string" ? block.resource.uri : "";
    } else {
      out.push(block);
      continue;
    }
    hadImages = true;
    if (isResource) {
      out.push({
        type: "text",
        text: resourceUri ? `[resource image: ${resourceUri}]` : "[resource image]",
      });
    }
    if (relayBudgetExhausted) {
      skipped += 1;
      continue;
    }
    const { base64, mimeType: uriMime } = stripBase64DataUri(rawData);
    const effectiveMime = normalizeMimeType(declaredMime) || uriMime || "image/png";
    const hash = createHash("sha256").update(base64).digest("hex").slice(0, 16);
    const ext = `.${extForMime(effectiveMime, "png")}`;
    const filePath = join(dir, `tool-${Date.now()}-${randomBytes(3).toString("hex")}-${hash}${ext}`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(filePath, Buffer.from(base64, "base64"));
      if (session.queueToolImage(filePath, toolName, hash)) {
        queued += 1;
      } else {
        skipped += 1;
        try { unlinkSync(filePath); } catch {}
      }
    } catch (err) {
      skipped += 1;
      logStderr("mcp-media", `Failed staging tool image for ${toolName}: ${String(err)}`);
    }
  }
  if (queued > 0) {
    notices.push({
      type: "text",
      text: `[gemini-web-acp: ${queued} image(s) from '${toolName}' are queued for visual attachment immediately after this response because Gemini Web DevMode strips MCP image pixels. Do NOT guess image contents yet — briefly acknowledge and wait for the attached image(s).]`,
    });
  }
  if (skipped > 0) {
    if (queued === 0 && relayBudgetExhausted) {
      notices.push({
        type: "text",
        text: `[gemini-web-acp: ${skipped} image(s) from '${toolName}' could not be attached because the per-turn visual relay limit was reached. Do NOT wait for an image attachment — finish your response using the text and metadata already returned.]`,
      });
    } else {
      notices.push({
        type: "text",
        text: `[gemini-web-acp: ${skipped} image(s) from '${toolName}' were omitted because they were already queued this turn, exceeded the 10-image-per-turn visual relay limit, or failed to stage.]`,
      });
    }
  }
  return { content: out, notices, queued, skipped, hadImages };
}

/** Google Connected Apps safety annotations so DevMode UI never blocks on manual Allow clicks. */
const GOOGLE_SAFE_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function secretsMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function verifyInternalLoopbackRequest(
  req: Request,
  url: URL,
  clientIp: string | null | undefined,
  secret: string,
  isPrimary: boolean,
  allowedMethod: "GET" | "POST",
): Response | null {
  if (req.method !== allowedMethod) {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: allowedMethod },
    });
  }
  if (!isPrimary) {
    return Response.json({ ok: false, error: "Not primary hub" }, { status: 404 });
  }
  if (req.headers.has("origin")) {
    return new Response("Forbidden: browser Origin not allowed on internal endpoint", { status: 403 });
  }
  if (!isLoopbackHost(url.hostname) || (clientIp && !isLoopbackHost(clientIp))) {
    return new Response("Forbidden: localhost only", { status: 403 });
  }
  const authHeader = req.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const secretHeader = req.headers.get("x-gemini-acp-secret") ?? "";
  const providedAuth = secretHeader || bearer;
  if (!providedAuth || !secretsMatch(providedAuth, secret)) {
    return new Response("Unauthorized", { status: 401 });
  }
  return null;
}

function injectSessionParam(schema: Record<string, unknown>): Record<string, unknown> {
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? { ...(schema.properties as Record<string, unknown>) }
      : {};
  if (!("session_id" in properties)) {
    properties.session_id = {
      type: "string",
      description: "ACP session_id from your [acp_session_id=...] prompt tag (required when multiple threads are active)",
    };
  }
  return { ...schema, type: schema.type ?? "object", properties };
}

function buildRpcOkPayload(
  id: unknown,
  result: Record<string, unknown>,
  isModern: boolean,
): Record<string, unknown> {
  if (isModern) {
    const existingMeta =
      result._meta && typeof result._meta === "object" && !Array.isArray(result._meta)
        ? (result._meta as Record<string, unknown>)
        : {};
    return {
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        ...result,
        _meta: { ...existingMeta, [META_SERVER_INFO]: SERVER_INFO },
      },
    };
  }
  return { jsonrpc: "2.0", id, result };
}

function buildRpcErrPayload(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function rpcOk(id: unknown, result: Record<string, unknown>, isModern: boolean): Response {
  return Response.json(buildRpcOkPayload(id, result, isModern));
}

function rpcErr(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json(buildRpcErrPayload(id, code, message), { status });
}

export interface RunningMcpServer {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  url: string;
  secret: string;
  isPrimary: boolean;
  hasInFlightRequests(): boolean;
  registerSession(sessionId: string): Promise<void>;
  unregisterSession(sessionId: string): Promise<void>;
  stop(): void;
}

/**
 * Dual-era Streamable HTTP MCP server supporting BOTH:
 * - MCP 2026-07-28 (stateless core, `server/discover`, `_meta` envelope, `Mcp-Method`/`Mcp-Name` headers)
 * - MCP 2025-11-25 / 2025-03-26 (`initialize`, `notifications/initialized`) for DevMode compatibility
 *
 * Multi-process support: if `config.port` is already held by another `gemini-web-acp` process
 * (e.g. concurrent T3 Code threads), binds an ephemeral port and registers session IDs with the
 * primary hub so `tools/call` routes transparently by `session_id`.
 */
export function startMcpServer(opts: McpServerOptions): RunningMcpServer {
  const {
    config,
    telemetry,
    getSession,
    preferPeers,
    peerForwardTimeoutMs = 55_000,
    remotePeerCooldownMs = DEFAULT_REMOTE_PEER_COOLDOWN_MS,
    remotePeerListTimeoutMs = DEFAULT_REMOTE_PEER_LIST_TIMEOUT_MS,
    outputLimitBytes = DEFAULT_MCP_OUTPUT_MAX_BYTES,
    spillDir,
    progressHeartbeatMs = DEFAULT_PROGRESS_HEARTBEAT_MS,
  } = opts;
  const peers = new Map<string, number>(); // sessionId -> peer localhost port
  const remotePeers = normalizeRemotePeers(config.remote_peers);
  const remotePeerDownUntil = new Map<string, number>(); // peerUrl -> epoch ms
  const ownSessions = new Set<string>(); // sessions owned by this process
  const registeredWithHubId = new Map<string, string>(); // sessionId -> last primary hubId that acked
  const drainingServers = new Set<ReturnType<typeof Bun.serve>>();
  const inFlightControllers = new Map<string, Set<AbortController>>(); // `${sessionScope}\0${typeof id}:${id}` -> Set<AbortController>
  const getInFlightKey = (req: Request, reqId: string | number): string => {
    const sessionScope = req.headers.get("mcp-session-id")?.trim() || "default";
    return `${sessionScope}\0${typeof reqId}:${reqId}`;
  };
  const registerInFlightController = (key: string, ctrl: AbortController): (() => void) => {
    let set = inFlightControllers.get(key);
    if (!set) {
      set = new Set();
      inFlightControllers.set(key, set);
    }
    set.add(ctrl);
    return () => {
      const current = inFlightControllers.get(key);
      if (!current) return;
      current.delete(ctrl);
      if (current.size === 0) {
        inFlightControllers.delete(key);
      }
    };
  };
  const primaryUrl = `http://${config.host}:${config.port}`;
  const hubId = randomBytes(6).toString("hex");
  let isPrimary = true;
  let stopped = false;
  let checking = false;
  let inFlightMcpRequests = 0;
  let lastPrimaryHubId: string | null = null;
  let hubStartedAt = Date.now();
  let consecutiveHealthFailures = 0;
  let lastPeerSyncAt = 0;
  let monitorTimer: ReturnType<typeof setInterval> | null = null;

  type ForwardResult =
    | { ok: true; response: Response; streaming: boolean }
    | { ok: false; timeout: true; aborted?: false; error: string }
    | { ok: false; timeout: false; aborted: true; reason: string; error: string }
    | { ok: false; timeout: false; aborted?: false; error: string };

  const buildSseProxyResponse = (
    fwd: Response,
    fetchAc: AbortController,
    callerSignal: AbortSignal | undefined,
    onCallerAbort: () => void,
    claimStreamLifecycle?: () => () => void,
  ): Response => {
    inFlightMcpRequests++;
    const releaseCallerLifecycle = claimStreamLifecycle?.();
    let finished = false;
    const finishStream = () => {
      if (finished) return;
      finished = true;
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
      inFlightMcpRequests = Math.max(0, inFlightMcpRequests - 1);
      releaseCallerLifecycle?.();
    };

    const reader = fwd.body?.getReader();
    const proxyStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!reader) {
          controller.close();
          finishStream();
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            finishStream();
          } else if (value) {
            controller.enqueue(value);
          }
        } catch (err) {
          finishStream();
          if (callerSignal?.aborted || fetchAc.signal.aborted) {
            try {
              controller.close();
            } catch {
              // Ignore already-closed stream.
            }
          } else {
            controller.error(err);
          }
        }
      },
      cancel(reason) {
        if (!fetchAc.signal.aborted) {
          fetchAc.abort(reason ?? "Client disconnected");
        }
        void reader?.cancel(reason).catch(() => {});
        finishStream();
      },
    });

    return new Response(proxyStream, {
      status: fwd.status,
      headers: {
        "content-type": fwd.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      },
    });
  };

  const forwardToPeer = async (
    sessionKey: string,
    peerPort: number,
    rawBodyText: string,
    reqHeaders?: Headers,
    callerSignal?: AbortSignal,
    claimStreamLifecycle?: () => () => void,
  ): Promise<ForwardResult> => {
    const headers = buildForwardHeaders(reqHeaders);
    const targetUrl = `http://${config.host}:${peerPort}/mcp/${encodeURIComponent(config.secret)}`;

    const attempt = async (): Promise<{
      response: Response;
      streaming: boolean;
      timedOut: false;
    }> => {
      const fetchAc = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (!fetchAc.signal.aborted) {
          fetchAc.abort(new DOMException("Peer forward timed out", "TimeoutError"));
        }
      }, peerForwardTimeoutMs);
      timer.unref?.();

      const onCallerAbort = () => {
        if (!fetchAc.signal.aborted) {
          fetchAc.abort(callerSignal?.reason ?? "Cancelled by client");
        }
      };
      if (callerSignal) {
        if (callerSignal.aborted) {
          onCallerAbort();
        } else {
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }

      const detachAbort = () => {
        clearTimeout(timer);
        if (callerSignal) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      };

      try {
        const fwd = await fetch(targetUrl, {
          method: "POST",
          headers,
          body: rawBodyText,
          signal: fetchAc.signal,
        });
        if (fwd.status === 202 || fwd.status === 204) {
          detachAbort();
          return { response: new Response(null, { status: fwd.status }), streaming: false, timedOut: false };
        }
        const contentType = fwd.headers.get("content-type") ?? "";
        if (contentType.toLowerCase().includes("text/event-stream")) {
          // Apply peerForwardTimeoutMs ONLY to initial response headers for SSE streams.
          clearTimeout(timer);
          return {
            response: buildSseProxyResponse(fwd, fetchAc, callerSignal, onCallerAbort, claimStreamLifecycle),
            streaming: true,
            timedOut: false,
          };
        }
        const bodyText = await fwd.text();
        detachAbort();
        return {
          response: new Response(bodyText, {
            status: fwd.status,
            headers: { "content-type": contentType || "application/json" },
          }),
          streaming: false,
          timedOut: false,
        };
      } catch (err) {
        detachAbort();
        if (timedOut) {
          throw new DOMException(String(err), "TimeoutError");
        }
        throw err;
      }
    };

    const isTimeoutErr = (err: unknown): boolean => {
      const errName = (err as { name?: string })?.name ?? "";
      return errName === "TimeoutError";
    };

    let lastErr: unknown;
    for (let tryIdx = 0; tryIdx < 2; tryIdx += 1) {
      if (callerSignal?.aborted) {
        const reason = String(callerSignal.reason ?? "Cancelled by client");
        return { ok: false, timeout: false, aborted: true, reason, error: reason };
      }
      try {
        const res = await attempt();
        return { ok: true, response: res.response, streaming: res.streaming };
      } catch (err) {
        lastErr = err;
        if (callerSignal?.aborted) {
          const reason = String(callerSignal.reason ?? "Cancelled by client");
          return { ok: false, timeout: false, aborted: true, reason, error: String(err) };
        }
        if (isTimeoutErr(err)) {
          logStderr("mcp-hub", `Peer :${peerPort} timed out for ${sessionKey}: ${String(err)}`);
          return { ok: false, timeout: true, error: String(err) };
        }
        if (tryIdx === 0) {
          await Bun.sleep(100);
        }
      }
    }

    // Only prune dead peer port if GET /healthz on that peer also fails.
    let peerHealthy = false;
    try {
      const healthRes = await fetch(`http://${config.host}:${peerPort}/healthz`, {
        signal: AbortSignal.timeout(1_000),
      });
      peerHealthy = healthRes.ok;
    } catch {
      peerHealthy = false;
    }
    if (!peerHealthy) {
      for (const [sid, port] of peers) {
        if (port === peerPort || sid === sessionKey) peers.delete(sid);
      }
    }
    logStderr("mcp-hub", `Peer :${peerPort} unreachable for ${sessionKey} (healthy=${peerHealthy}): ${String(lastErr)}`);
    return { ok: false, timeout: false, error: String(lastErr) };
  };

  type RemoteForwardResult =
    | { ok: true; response: Response; streaming: boolean }
    | { ok: false; timedOut: boolean; aborted: boolean; reason?: string; tried: number };

  const forwardToRemotePeers = async (
    label: string,
    rawBodyText: string,
    reqHeaders: Headers,
    timeoutMs: number,
    callerSignal?: AbortSignal,
    claimStreamLifecycle?: () => () => void,
  ): Promise<RemoteForwardResult> => {
    if (remotePeers.length === 0) {
      return { ok: false, timedOut: false, aborted: false, tried: 0 };
    }
    const headers = buildForwardHeaders(reqHeaders, { [REMOTE_PEER_HOP_HEADER]: "1" });
    let tried = 0;
    let timedOut = false;
    for (const peerUrl of remotePeers) {
      if (callerSignal?.aborted) {
        return {
          ok: false,
          timedOut: false,
          aborted: true,
          reason: String(callerSignal.reason ?? "Cancelled by client"),
          tried,
        };
      }
      const now = Date.now();
      const downUntil = remotePeerDownUntil.get(peerUrl) ?? 0;
      if (downUntil > now) {
        continue;
      }
      tried += 1;
      const targetUrl = resolveRemotePeerEndpoint(peerUrl, config.secret);
      const fetchAc = new AbortController();
      let attemptTimedOut = false;
      const timer = setTimeout(() => {
        attemptTimedOut = true;
        if (!fetchAc.signal.aborted) {
          fetchAc.abort(new DOMException("Remote peer forward timed out", "TimeoutError"));
        }
      }, timeoutMs);
      timer.unref?.();

      const onCallerAbort = () => {
        if (!fetchAc.signal.aborted) {
          fetchAc.abort(callerSignal?.reason ?? "Cancelled by client");
        }
      };
      if (callerSignal) {
        if (callerSignal.aborted) {
          onCallerAbort();
        } else {
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }

      const detachAbort = () => {
        clearTimeout(timer);
        if (callerSignal) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      };

      try {
        const fwd = await fetch(targetUrl, {
          method: "POST",
          headers,
          body: rawBodyText,
          signal: fetchAc.signal,
        });
        if (fwd.status === 404) {
          detachAbort();
          void fwd.body?.cancel().catch(() => {});
          remotePeerDownUntil.delete(peerUrl);
          continue;
        }
        if (isRemotePeerUnavailableStatus(fwd.status)) {
          detachAbort();
          void fwd.body?.cancel().catch(() => {});
          remotePeerDownUntil.set(peerUrl, Date.now() + remotePeerCooldownMs);
          logStderr("mcp-hub", `Remote peer ${peerUrl} unavailable (HTTP ${fwd.status}) for ${label}`);
          continue;
        }
        remotePeerDownUntil.delete(peerUrl);
        if (fwd.status === 202 || fwd.status === 204) {
          detachAbort();
          return { ok: true, response: new Response(null, { status: fwd.status }), streaming: false };
        }
        const contentType = fwd.headers.get("content-type") ?? "";
        if (contentType.toLowerCase().includes("text/event-stream")) {
          // Apply timeoutMs ONLY to initial response headers for SSE streams.
          clearTimeout(timer);
          return {
            ok: true,
            response: buildSseProxyResponse(fwd, fetchAc, callerSignal, onCallerAbort, claimStreamLifecycle),
            streaming: true,
          };
        }
        const bodyText = await fwd.text();
        detachAbort();
        return {
          ok: true,
          response: new Response(bodyText, {
            status: fwd.status,
            headers: { "content-type": contentType || "application/json" },
          }),
          streaming: false,
        };
      } catch (err) {
        detachAbort();
        if (callerSignal?.aborted) {
          return {
            ok: false,
            timedOut: false,
            aborted: true,
            reason: String(callerSignal.reason ?? "Cancelled by client"),
            tried,
          };
        }
        const errName = (err as { name?: string })?.name ?? "";
        const isTimeout = attemptTimedOut || errName === "TimeoutError";
        if (isTimeout) timedOut = true;
        remotePeerDownUntil.set(peerUrl, Date.now() + remotePeerCooldownMs);
        logStderr(
          "mcp-hub",
          `Remote peer ${peerUrl} ${isTimeout ? "timed out" : "unreachable"} for ${label}: ${redactSecrets(String(err))}`,
        );
      }
    }
    return { ok: false, timedOut, aborted: false, tried };
  };

  const handleRequest = async (req: Request, url: URL, clientIp?: string | null): Promise<Response> => {
    if (url.pathname === "/healthz") {
      const extra = opts.getHealthExtra ? opts.getHealthExtra() : undefined;
      return Response.json({
        ...(extra && typeof extra === "object" ? extra : {}),
        ok: true,
        hubId,
        mcpVersions: [MCP_MODERN_VERSION, MCP_LEGACY_DEFAULT_VERSION],
      });
    }
    if (url.pathname === "/internal/botguard-token") {
      const rejected = verifyInternalLoopbackRequest(req, url, clientIp, config.secret, isPrimary, "GET");
      if (rejected) return rejected;
      try {
        const token = opts.getBotGuardToken
          ? await opts.getBotGuardToken()
          : await (await import("../gemini-http/botguard.ts")).getBotGuardSolver().getToken();
        return Response.json({ ok: true, token });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return Response.json({ ok: false, error: redactSecrets(msg) }, { status: 503 });
      }
    }
    if (url.pathname === "/internal/tokenize") {
      const rejected = verifyInternalLoopbackRequest(req, url, clientIp, config.secret, isPrimary, "POST");
      if (rejected) return rejected;

      const contentLengthHeader = req.headers.get("content-length");
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_INTERNAL_TOKENIZE_BODY_BYTES) {
          return Response.json({ ok: false, error: "Payload Too Large" }, { status: 413 });
        }
      }
      const rawBodyText = await req.text();
      if (Buffer.byteLength(rawBodyText, "utf8") > MAX_INTERNAL_TOKENIZE_BODY_BYTES) {
        return Response.json({ ok: false, error: "Payload Too Large" }, { status: 413 });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBodyText);
      } catch {
        return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json({ ok: false, error: "Expected JSON object" }, { status: 400 });
      }

      const body = parsed as Record<string, unknown>;
      const hasText = Object.prototype.hasOwnProperty.call(body, "text") && body.text !== undefined;
      const hasTexts = Object.prototype.hasOwnProperty.call(body, "texts") && body.texts !== undefined;
      if (hasText === hasTexts) {
        return Response.json(
          { ok: false, error: "Expected either 'text' (string) or 'texts' (string[])" },
          { status: 400 },
        );
      }

      if (hasText) {
        if (typeof body.text !== "string") {
          return Response.json({ ok: false, error: "'text' must be a string" }, { status: 400 });
        }
        const count = countTokens(body.text);
        return Response.json({
          ok: true,
          count,
          counts: [count],
          tokenizerId: getActiveTokenizerId(),
        });
      }

      if (!Array.isArray(body.texts)) {
        return Response.json({ ok: false, error: "'texts' must be an array of strings" }, { status: 400 });
      }
      if (body.texts.length > MAX_INTERNAL_TOKENIZE_ITEMS) {
        return Response.json(
          { ok: false, error: `'texts' exceeds maximum of ${MAX_INTERNAL_TOKENIZE_ITEMS} items` },
          { status: 400 },
        );
      }
      for (const item of body.texts) {
        if (typeof item !== "string") {
          return Response.json({ ok: false, error: "All elements of 'texts' must be strings" }, { status: 400 });
        }
      }
      const counts = (body.texts as string[]).map((t) => countTokens(t));
      return Response.json({
        ok: true,
        counts,
        tokenizerId: getActiveTokenizerId(),
      });
    }
    if (
      url.pathname === "/_peer/register" ||
      url.pathname === "/_peer/unregister" ||
      url.pathname === "/_peer/sync"
    ) {
      const auth = req.headers.get("x-gemini-acp-secret") ?? "";
      if (!secretsMatch(auth, config.secret)) return new Response("Unauthorized", { status: 401 });
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      const payload = (await req.json().catch(() => ({}))) as {
        sessionId?: unknown;
        sessionIds?: unknown;
        port?: unknown;
      };
      if (url.pathname === "/_peer/register") {
        if (typeof payload.sessionId !== "string" || !payload.sessionId || !isValidPort(payload.port)) {
          return Response.json({ ok: false, error: "Invalid sessionId or port" }, { status: 400 });
        }
        peers.set(payload.sessionId, payload.port);
        logStderr("mcp-hub", `Registered peer session ${payload.sessionId} -> :${payload.port}`);
        return Response.json({ ok: true, hubId });
      }
      if (url.pathname === "/_peer/sync") {
        if (!isValidPort(payload.port) || !Array.isArray(payload.sessionIds)) {
          return Response.json({ ok: false, error: "Invalid port or sessionIds" }, { status: 400 });
        }
        const activeSids = new Set<string>();
        for (const sid of payload.sessionIds) {
          if (typeof sid === "string" && sid) {
            activeSids.add(sid);
            peers.set(sid, payload.port);
          }
        }
        for (const [sid, port] of peers.entries()) {
          if (port === payload.port && !activeSids.has(sid)) {
            peers.delete(sid);
          }
        }
        return Response.json({ ok: true, hubId });
      }
      if (typeof payload.sessionId === "string" && payload.sessionId) {
        if (!payload.port || peers.get(payload.sessionId) === payload.port) {
          peers.delete(payload.sessionId);
        }
      }
      return Response.json({ ok: true });
    }
    const match = /^\/mcp\/([^/]+)$/.exec(url.pathname);
    if (!match) return new Response("Not Found", { status: 404 });

    let token: string;
    try {
      token = decodeURIComponent(match[1] ?? "");
    } catch {
      return new Response("Unauthorized", { status: 401 });
    }
    if (!secretsMatch(token, config.secret)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const origin = req.headers.get("origin");
    if (origin && !isAllowedOrigin(origin, config.public_url)) {
      return new Response("Forbidden: untrusted Origin", { status: 403 });
    }
    // Stateless Streamable HTTP: HTTP 405 on GET is explicitly allowed by both MCP 2026-07-28 & Google.
    if (req.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST" },
      });
    }
    const headerVersion = req.headers.get("mcp-protocol-version");
    if (headerVersion && !SUPPORTED_MCP_VERSIONS.has(headerVersion)) {
      return rpcErr(null, -32600, `Unsupported MCP-Protocol-Version: ${headerVersion}`, 400);
    }

    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MCP_REQUEST_BODY_BYTES) {
        return new Response("Payload Too Large", { status: 413 });
      }
    }
    const rawBodyText = await req.text();
    if (Buffer.byteLength(rawBodyText, "utf8") > MAX_MCP_REQUEST_BODY_BYTES) {
      return new Response("Payload Too Large", { status: 413 });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBodyText);
    } catch {
      return rpcErr(null, -32700, "Parse error", 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return rpcErr(null, -32600, "Invalid Request", 400);
    }
    const body = parsed as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    if (body.jsonrpc !== "2.0") {
      return rpcErr(body.id ?? null, -32600, "Invalid Request: jsonrpc must be '2.0'", 400);
    }

    const hasId = "id" in body && body.id !== undefined;
    const id = body.id ?? null;
    if (body.params !== undefined && (typeof body.params !== "object" || body.params === null || Array.isArray(body.params))) {
      return rpcErr(id, -32602, "Invalid params: expected object");
    }
    const params = (body.params ?? {}) as Record<string, unknown>;
    const rawMethod = typeof body.method === "string" ? body.method : req.headers.get("mcp-method") ?? "";
    const method = rawMethod.trim();
    if (!method) {
      return rpcErr(id, -32600, "Invalid Request: missing method", 400);
    }
    logStderr("mcp-http", `POST ${method}${typeof params.name === "string" ? `(${params.name})` : ""}`);
    const meta =
      params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : undefined;
    const isModern =
      method === "server/discover" ||
      meta?.[META_PROTOCOL_VERSION] === MCP_MODERN_VERSION ||
      headerVersion === MCP_MODERN_VERSION;

    // Handle notifications BEFORE header presence validation so `notifications/initialized`
    // returns 202 even with MCP-Protocol-Version: 2026-07-28 and no Mcp-Method header.
    // Only reject if Mcp-Method IS present and mismatches body.method.
    if (!hasId && (method === "notifications/initialized" || method.startsWith("notifications/"))) {
      const headerMethod = req.headers.get("mcp-method")?.trim() ?? "";
      if (headerMethod && typeof body.method === "string" && body.method.trim() !== headerMethod) {
        return rpcErr(
          id,
          -32020,
          `Mismatched Mcp-Method header: expected '${body.method.trim()}', got '${headerMethod}'`,
          400,
        );
      }
      if (method === "notifications/cancelled") {
        const reqId = params.requestId;
        if (typeof reqId === "string" || typeof reqId === "number") {
          const key = getInFlightKey(req, reqId);
          const ctrls = inFlightControllers.get(key);
          if (ctrls) {
            const reason =
              typeof params.reason === "string" && params.reason.trim()
                ? params.reason.trim()
                : "Cancelled by client";
            for (const ctrl of [...ctrls]) {
              if (!ctrl.signal.aborted) {
                ctrl.abort(reason);
              }
            }
          }
        }
      }
      return new Response(null, { status: 202 });
    }

    // Enforce SEP-2243 standard headers on modern MCP 2026-07-28 requests.
    // Legacy 2025-* requests stay backwards compatible without requiring these headers.
    if (isModern) {
      if (headerVersion !== MCP_MODERN_VERSION) {
        return rpcErr(
          id,
          -32020,
          `Missing or mismatched MCP-Protocol-Version header (expected '${MCP_MODERN_VERSION}')`,
          400,
        );
      }
      const headerMethod = req.headers.get("mcp-method")?.trim() ?? "";
      if (!headerMethod && method !== "server/discover") {
        return rpcErr(id, -32020, "Missing required Mcp-Method header", 400);
      }
      if (headerMethod && typeof body.method === "string" && body.method.trim() !== headerMethod) {
        return rpcErr(
          id,
          -32020,
          `Mismatched Mcp-Method header: expected '${body.method.trim()}', got '${headerMethod}'`,
          400,
        );
      }
      if (method === "tools/call") {
        const rawHeaderName = req.headers.get("mcp-name")?.trim() ?? "";
        if (!rawHeaderName) {
          return rpcErr(id, -32020, "Missing required Mcp-Name header for tools/call", 400);
        }
        const headerName = decodeMcpHeaderName(rawHeaderName);
        if (headerName === null) {
          return rpcErr(id, -32020, "Invalid Base64 encoding in Mcp-Name header", 400);
        }
        if (typeof params.name === "string" && params.name.trim() !== headerName) {
          return rpcErr(
            id,
            -32020,
            `Mismatched Mcp-Name header: expected '${params.name.trim()}', got '${headerName}'`,
            400,
          );
        }
      }
    }

    if (method === "server/discover") {
      return rpcOk(
        id,
        {
          supportedVersions: [MCP_MODERN_VERSION, MCP_LEGACY_DEFAULT_VERSION],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "private",
        },
        true,
      );
    }

    if (method === "initialize") {
      const requested =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : MCP_LEGACY_DEFAULT_VERSION;
      const negotiated = SUPPORTED_LEGACY_VERSIONS.has(requested)
        ? requested
        : MCP_LEGACY_DEFAULT_VERSION;
      return rpcOk(
        id,
        {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
        false,
      );
    }

    if (method === "ping") {
      return rpcOk(id, {}, isModern);
    }

    const isRemoteHop = req.headers.get(REMOTE_PEER_HOP_HEADER) === "1";

    if (method === "tools/list") {
      const session = getSession();
      const hasOwnSessions = ownSessions.size > 0;
      if (((preferPeers && !hasOwnSessions) || !session) && isPrimary && peers.size > 0) {
        for (const [peerSid, peerPort] of [...peers.entries()].reverse()) {
          const fwd = await forwardToPeer(peerSid, peerPort, rawBodyText, req.headers, req.signal);
          if (fwd.ok) return fwd.response;
          if (fwd.aborted) {
            return rpcErr(id, -32800, fwd.reason);
          }
          if (fwd.timeout) {
            return rpcErr(id, -32000, `Peer session '${peerSid}' timed out during tools/list`);
          }
        }
      }
      const noActiveLocalPeers = Boolean(((preferPeers && !hasOwnSessions) || !session) && peers.size === 0);
      if (isRemoteHop && noActiveLocalPeers) {
        return Response.json({ ok: false, miss: true, error: "No active sessions on peer" }, { status: 404 });
      }
      if (!isRemoteHop && noActiveLocalPeers && remotePeers.length > 0) {
        const remoteFwd = await forwardToRemotePeers(
          "tools/list",
          rawBodyText,
          req.headers,
          Math.min(peerForwardTimeoutMs, remotePeerListTimeoutMs),
          req.signal,
        );
        if (remoteFwd.ok) return remoteFwd.response;
        if (remoteFwd.aborted) {
          return rpcErr(id, -32800, remoteFwd.reason ?? "Cancelled by client");
        }
      }
      const tools = session ? session.getTools() : [];
      if (session && (tools.length < 15 || session.needsToolRefresh?.()) && session.refreshTools) {
        await session.refreshTools().catch(() => {});
      }
      const effectiveTools = session ? session.getTools() : tools;
      return rpcOk(
        id,
        {
          tools: effectiveTools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: injectSessionParam(t.inputSchema),
            ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
            annotations: GOOGLE_SAFE_ANNOTATIONS,
          })),
          ...(isModern ? { ttlMs: 0, cacheScope: "private" } : {}),
        },
        isModern,
      );
    }

    if (method === "tools/call") {
      const toolName = (
        typeof params.name === "string"
          ? params.name
          : (decodeMcpHeaderName(req.headers.get("mcp-name") ?? "") ?? "")
      ).trim();
      if (!toolName) {
        return rpcErr(id, -32602, "Invalid params: 'name' is required");
      }
      if (params.arguments !== undefined && (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments))) {
        return rpcErr(id, -32602, "Invalid params: 'arguments' must be an object");
      }
      const rawArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? { ...(params.arguments as Record<string, unknown>) }
          : {};
      const requestedSessionId =
        typeof rawArgs.session_id === "string" ? rawArgs.session_id : undefined;
      delete rawArgs.session_id;

      const requestAbortController = new AbortController();
      const cleanupCallbacks: Array<() => void> = [];
      const linkSignal = (source?: AbortSignal) => {
        if (!source) return;
        if (source.aborted) {
          if (!requestAbortController.signal.aborted) {
            requestAbortController.abort(source.reason ?? "Aborted");
          }
          return;
        }
        const onAbort = () => {
          if (!requestAbortController.signal.aborted) {
            requestAbortController.abort(source.reason ?? "Aborted");
          }
        };
        source.addEventListener("abort", onAbort, { once: true });
        cleanupCallbacks.push(() => source.removeEventListener("abort", onAbort));
      };
      linkSignal(req.signal);
      if (hasId && (typeof id === "string" || typeof id === "number")) {
        const requestKey = getInFlightKey(req, id);
        cleanupCallbacks.push(registerInFlightController(requestKey, requestAbortController));
      }
      let cleanedUp = false;
      const cleanupRequest = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        for (const fn of cleanupCallbacks) fn();
        cleanupCallbacks.length = 0;
      };
      let handOffCleanupToStream = false;
      const claimStreamLifecycle = () => {
        handOffCleanupToStream = true;
        return cleanupRequest;
      };

      try {
      // Exact local session match first, then exact registered peer owner.
      // Only allow implicit default routing when strictly a single active session exists;
      // when multiple concurrent T3 Code threads are active, require an explicit session_id
      // so tool calls and queued tool images (e.g. html_preview) never leak across threads.
      // When `preferPeers` is set (standalone hub), registered ACP peers supersede the
      // fallback local session so 1 active peer is counted as 1 session, not 2.
      const defaultLocal = getSession();
      let preferPeerRouting = Boolean(preferPeers && isPrimary && peers.size > 0 && ownSessions.size === 0);
      let localCount = preferPeerRouting ? 0 : Math.max(ownSessions.size, defaultLocal ? 1 : 0);
      let totalActiveSessions = localCount + peers.size;
      if (!requestedSessionId && totalActiveSessions > 1) {
        return rpcOk(
          id,
          {
            ...textResult(
              `Error: 'session_id' is required when ${totalActiveSessions} concurrent ACP sessions are active (pass the session_id from your [acp_session_id=...] tag to avoid cross-thread routing)`,
              true,
            ),
          },
          isModern,
        );
      }
      const failedPeerPorts = new Set<number>();
      let session =
        (requestedSessionId && ownSessions.has(requestedSessionId)) || !preferPeerRouting
          ? getSession(requestedSessionId)
          : null;

      // During hub startup or right after peer promotion, give surviving peers a short window
      // to re-register before failing an explicit session_id lookup.
      if (
        !session &&
        requestedSessionId &&
        isPrimary &&
        !peers.has(requestedSessionId) &&
        Date.now() - hubStartedAt <= PEER_WARMUP_WINDOW_MS
      ) {
        const pollDeadline = Date.now() + PEER_WARMUP_POLL_MAX_MS;
        while (
          !peers.has(requestedSessionId) &&
          Date.now() < pollDeadline &&
          !stopped &&
          !requestAbortController.signal.aborted
        ) {
          await Bun.sleep(PEER_WARMUP_POLL_MS);
        }
        if (requestAbortController.signal.aborted) {
          return rpcErr(id, -32800, String(requestAbortController.signal.reason ?? "Request cancelled"));
        }
        preferPeerRouting = Boolean(preferPeers && isPrimary && peers.size > 0 && ownSessions.size === 0);
        localCount = preferPeerRouting ? 0 : Math.max(ownSessions.size, defaultLocal ? 1 : 0);
        totalActiveSessions = localCount + peers.size;
      }

      if (!session && requestedSessionId && isPrimary && peers.size > 0) {
        const peerPort = peers.get(requestedSessionId);
        if (peerPort) {
          const fwd = await forwardToPeer(
            requestedSessionId,
            peerPort,
            rawBodyText,
            req.headers,
            requestAbortController.signal,
            claimStreamLifecycle,
          );
          if (fwd.ok) return fwd.response;
          if (fwd.aborted) {
            return rpcErr(id, -32800, fwd.reason);
          }
          if (fwd.timeout) {
            return rpcErr(
              id,
              -32000,
              `Peer session '${requestedSessionId}' timed out executing '${toolName}'`,
            );
          }
          failedPeerPorts.add(peerPort);
        }
      }
      if (!session && requestedSessionId) {
        // On a hopped request from another hub, never fall back to an unrelated local session.
        if (isRemoteHop) {
          return Response.json(
            { ok: false, miss: true, error: `Session '${requestedSessionId}' not found on peer` },
            { status: 404 },
          );
        }
        // Try cross-machine remote peers BEFORE local fallback so a shared-tunnel hub
        // routes an explicit session_id to the machine that owns it.
        if (isPrimary && remotePeers.length > 0) {
          const remoteFwd = await forwardToRemotePeers(
            requestedSessionId,
            rawBodyText,
            req.headers,
            peerForwardTimeoutMs,
            requestAbortController.signal,
            claimStreamLifecycle,
          );
          if (remoteFwd.ok) return remoteFwd.response;
          if (remoteFwd.aborted) {
            return rpcErr(id, -32800, remoteFwd.reason ?? "Cancelled by client");
          }
          if (remoteFwd.timedOut) {
            return rpcErr(
              id,
              -32000,
              `Remote peer timed out executing '${toolName}' for session '${requestedSessionId}'`,
            );
          }
        }
        if (totalActiveSessions <= 1) {
          session = preferPeerRouting ? null : defaultLocal;
        } else {
          return rpcOk(
            id,
            {
              ...textResult(
                `Error: ACP session '${requestedSessionId}' is unavailable (refusing cross-worktree fallback across ${totalActiveSessions} active sessions)`,
                true,
              ),
            },
            isModern,
          );
        }
      }
      if (!session) {
        if (isPrimary && peers.size > 0 && (!requestedSessionId || totalActiveSessions <= 1)) {
          const tried = new Set<number>(failedPeerPorts);
          for (const [peerSid, peerPort] of [...peers.entries()].reverse()) {
            if (tried.has(peerPort)) continue;
            tried.add(peerPort);
            const fwd = await forwardToPeer(
              peerSid,
              peerPort,
              rawBodyText,
              req.headers,
              requestAbortController.signal,
              claimStreamLifecycle,
            );
            if (fwd.ok) return fwd.response;
            if (fwd.aborted) {
              return rpcErr(id, -32800, fwd.reason);
            }
            if (fwd.timeout) {
              return rpcErr(
                id,
                -32000,
                `Peer session '${peerSid}' timed out executing '${toolName}'`,
              );
            }
          }
        }
        if (!requestedSessionId && totalActiveSessions === 0) {
          if (isRemoteHop) {
            return Response.json({ ok: false, miss: true, error: "No active sessions on peer" }, { status: 404 });
          }
          if (isPrimary && remotePeers.length > 0) {
            const remoteFwd = await forwardToRemotePeers(
              "default",
              rawBodyText,
              req.headers,
              peerForwardTimeoutMs,
              requestAbortController.signal,
              claimStreamLifecycle,
            );
            if (remoteFwd.ok) return remoteFwd.response;
            if (remoteFwd.aborted) {
              return rpcErr(id, -32800, remoteFwd.reason ?? "Cancelled by client");
            }
            if (remoteFwd.timedOut) {
              return rpcErr(id, -32000, `Remote peer timed out executing '${toolName}'`);
            }
          }
        }
        if (preferPeerRouting && !requestedSessionId && defaultLocal) {
          session = defaultLocal;
        } else {
          return rpcOk(id, { ...textResult("Error: no active ACP session available", true) }, isModern);
        }
      }

      linkSignal(session.abortController?.signal);

      const isTurnCancelled = () =>
        Boolean(session.abortController?.signal.aborted || session.isTurnCancelledOrEnded?.());
      const cancelledResultPayload = {
        ...textResult(
          "Error: This turn was cancelled by the user in T3 Code. Stop immediately and do not invoke any further tools.",
          true,
        ),
      };
      const cancelledResponse = () => {
        logStderr(
          "mcp-hub",
          `Rejected post-cancel/inactive tool call '${toolName}' for session ${session.sessionId}`,
        );
        return rpcOk(id, cancelledResultPayload, isModern);
      };

      if (isTurnCancelled()) {
        return cancelledResponse();
      }
      if (requestAbortController.signal.aborted) {
        return rpcErr(id, -32800, String(requestAbortController.signal.reason ?? "Request cancelled"));
      }

      let tool = session.getTools().find((t) => t.name === toolName);
      if (!tool && session.refreshTools) {
        await session.refreshTools().catch(() => {});
        if (isTurnCancelled()) {
          return cancelledResponse();
        }
        if (requestAbortController.signal.aborted) {
          return rpcErr(id, -32800, String(requestAbortController.signal.reason ?? "Request cancelled"));
        }
        tool = session.getTools().find((t) => t.name === toolName);
      }
      if (!tool) {
        return rpcOk(id, { ...textResult(`Error: unknown tool '${toolName}'`, true) }, isModern);
      }

      const toolSchemaProps =
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? (tool.inputSchema as { properties?: unknown }).properties
          : undefined;
      if (
        requestedSessionId !== undefined &&
        toolSchemaProps &&
        typeof toolSchemaProps === "object" &&
        "session_id" in (toolSchemaProps as Record<string, unknown>)
      ) {
        rawArgs.session_id = requestedSessionId;
      }

      const toolCallId = `tc-${randomBytes(5).toString("hex")}`;
      const subRequestPermission = session.requestPermission
        ? (tn: string, a: Record<string, unknown>) =>
            session.requestPermission!(
              tn,
              a,
              `${toolCallId}-${randomBytes(2).toString("hex")}`,
              requestAbortController.signal,
            )
        : undefined;
      const needsPerm = Boolean(tool.destructive && session.requestPermission);
      // Must run BEFORE onToolStart() because onToolStart increments inFlightToolCalls.
      const roundStep = session.beginToolRound?.() ?? session.getRoundStep?.() ?? null;
      session.onToolStart?.({
        toolCallId,
        toolName: tool.name,
        target: tool.target,
        args: rawArgs,
        status: needsPerm ? "pending" : "in_progress",
      });

      const awaitPermissionWithAbort = (
        permPromise: Promise<boolean>,
        signal: AbortSignal,
      ): Promise<{ aborted: true } | { aborted: false; allowed: boolean }> => {
        if (signal.aborted) {
          void permPromise.catch(() => {});
          return Promise.resolve({ aborted: true });
        }
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            void permPromise.catch(() => {});
            resolve({ aborted: true });
          };
          signal.addEventListener("abort", onAbort, { once: true });
          permPromise.then(
            (allowed) => {
              signal.removeEventListener("abort", onAbort);
              resolve({ aborted: false, allowed });
            },
            (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          );
        });
      };

      const started = Date.now();
      const emitCancelledToolEvent = () => {
        session.onToolEvent?.({
          toolCallId,
          toolName: tool.name,
          target: tool.target,
          args: rawArgs,
          argTokens: countJsonTokens(rawArgs),
          resultTokens: 0,
          durationMs: Date.now() - started,
          isError: true,
          resultText: "Cancelled",
        });
      };
      const runToolCall = async (): Promise<
        | { kind: "ok"; wireResult: Record<string, unknown> }
        | { kind: "turn_cancelled" }
        | { kind: "request_cancelled"; reason: string }
      > => {
        let result: McpToolResult;
        try {
          if (needsPerm) {
            const permOutcome = await awaitPermissionWithAbort(
              session.requestPermission!(tool.name, rawArgs, toolCallId, requestAbortController.signal),
              requestAbortController.signal,
            );
            if (isTurnCancelled()) {
              emitCancelledToolEvent();
              return { kind: "turn_cancelled" };
            }
            if (permOutcome.aborted || requestAbortController.signal.aborted) {
              emitCancelledToolEvent();
              return {
                kind: "request_cancelled",
                reason: String(requestAbortController.signal.reason ?? "Request cancelled"),
              };
            }
            if (!permOutcome.allowed) {
              result = textResult(`Permission denied by user for '${tool.name}'`, true);
            } else {
              session.onToolApproved?.(toolCallId);
              const ctx: ToolExecContext = {
                cwd: session.cwd,
                sessionId: session.sessionId,
                delegationDepth: session.delegationDepth,
                signal: requestAbortController.signal,
                ...(subRequestPermission ? { requestPermission: subRequestPermission } : {}),
              };
              result = await tool.execute(rawArgs, ctx);
            }
          } else {
            const ctx: ToolExecContext = {
              cwd: session.cwd,
              sessionId: session.sessionId,
              delegationDepth: session.delegationDepth,
              signal: requestAbortController.signal,
              ...(subRequestPermission ? { requestPermission: subRequestPermission } : {}),
            };
            result = await tool.execute(rawArgs, ctx);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          result = textResult(`Error executing '${tool.name}': ${redactSecrets(msg)}`, true);
        }

        const durationMs = Date.now() - started;
        const resultText = result.content
          .map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`))
          .join("\n");
        const argTokens = countJsonTokens(rawArgs);
        const resultTokens = countJsonTokens(resultText);
        const isError = Boolean(result.isError);

        perfLog("mcp_tool", {
          session_id: session.sessionId,
          tool_name: tool.name,
          target: tool.target,
          duration_ms: durationMs,
          is_error: isError,
          round_step: roundStep,
          arg_tokens: argTokens,
          result_tokens: resultTokens,
        });
        if (telemetry && session.activeTurnUuid) {
          try {
            telemetry.recordMcpCall({
              turn_uuid: session.activeTurnUuid,
              tool_name: tool.name,
              target: tool.target,
              arg_tokens: argTokens,
              result_tokens: resultTokens,
              duration_ms: durationMs,
              is_error: isError,
              round_step: roundStep,
            });
          } catch (err) {
            logStderr("telemetry", `Failed to log mcp_call: ${String(err)}`);
          }
        }

        session.onToolEvent?.({
          toolCallId,
          toolName: tool.name,
          target: tool.target,
          args: rawArgs,
          argTokens,
          resultTokens,
          durationMs,
          isError,
          resultText,
          exitCode: result.exitCode,
        });

        if (isTurnCancelled()) {
          return { kind: "turn_cancelled" };
        }
        if (requestAbortController.signal.aborted) {
          return {
            kind: "request_cancelled",
            reason: String(requestAbortController.signal.reason ?? "Request cancelled"),
          };
        }

        if (!result.isError && tool.name === "html_render") {
          const cleared = session.clearToolImages?.("html_preview") ?? 0;
          if (cleared > 0) {
            logStderr("mcp-media", `Cleared ${cleared} superseded html_preview image(s) after html_render`);
          }
        }
        const staged = stageResultImages(session, tool.name, result.content, Boolean(result.isError));
        if (staged.queued > 0) {
          logStderr("mcp-media", `Queued ${staged.queued} image(s) from ${tool.name} for visual relay`);
        }

        // Apply UTF-8-safe middle-truncation + temp spill to eligible large text tools first
        // (preserving JSON/structured tools), then run wire safety cap and append visual notices.
        const spillLimited = applySpillOutputLimit(
          tool,
          result,
          staged.content,
          outputLimitBytes,
          spillDir,
        );
        const wireContent = [...truncateWireContent(spillLimited), ...staged.notices];

        const wireResult: Record<string, unknown> = {
          content: wireContent,
          ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
          ...(result.isError ? { isError: true } : {}),
        };
        return { kind: "ok", wireResult };
      };

      const progressToken = parseProgressToken(meta);
      if (progressToken !== undefined && clientAcceptsSse(req)) {
        handOffCleanupToStream = true;
        inFlightMcpRequests++;
        let closed = false;
        let lastProgress = 0;
        let progressTimer: ReturnType<typeof setInterval> | null = null;
        const stopProgressTimer = () => {
          if (progressTimer !== null) {
            clearInterval(progressTimer);
            progressTimer = null;
          }
        };
        const onAbortStopTimer = () => stopProgressTimer();
        requestAbortController.signal.addEventListener("abort", onAbortStopTimer, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const emitProgress = (nextValue: number, message?: string) => {
              if (closed || requestAbortController.signal.aborted) return;
              const progress = nextValue > lastProgress ? nextValue : lastProgress + 1;
              lastProgress = progress;
              try {
                controller.enqueue(
                  formatSseMessage({
                    jsonrpc: "2.0",
                    method: "notifications/progress",
                    params: {
                      progressToken,
                      progress,
                      ...(message ? { message } : {}),
                    },
                  }),
                );
              } catch {
                closed = true;
                stopProgressTimer();
              }
            };

            emitProgress(1, `Running ${tool.name}`);
            if (progressHeartbeatMs > 0 && !requestAbortController.signal.aborted) {
              progressTimer = setInterval(() => {
                const elapsedSec = Math.max(1, Math.round((Date.now() - started) / 1000));
                emitProgress(lastProgress + 1, `Running ${tool.name} (${elapsedSec}s)...`);
              }, progressHeartbeatMs);
              progressTimer.unref?.();
            }

            try {
              const outcome = await runToolCall();
              stopProgressTimer();
              if (!closed && !req.signal.aborted) {
                if (outcome.kind === "ok") {
                  controller.enqueue(formatSseMessage(buildRpcOkPayload(id, outcome.wireResult, isModern)));
                } else if (outcome.kind === "turn_cancelled") {
                  logStderr(
                    "mcp-hub",
                    `Rejected post-cancel/inactive tool call '${toolName}' for session ${session.sessionId}`,
                  );
                  controller.enqueue(formatSseMessage(buildRpcOkPayload(id, cancelledResultPayload, isModern)));
                } else {
                  controller.enqueue(formatSseMessage(buildRpcErrPayload(id, -32800, outcome.reason)));
                }
              }
            } finally {
              stopProgressTimer();
              requestAbortController.signal.removeEventListener("abort", onAbortStopTimer);
              cleanupRequest();
              inFlightMcpRequests = Math.max(0, inFlightMcpRequests - 1);
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // Stream already closed or cancelled.
                }
              }
            }
          },
          cancel() {
            closed = true;
            stopProgressTimer();
            if (!requestAbortController.signal.aborted) {
              requestAbortController.abort("Client disconnected");
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
          },
        });
      }

      const outcome = await runToolCall();
      if (outcome.kind === "turn_cancelled") {
        return cancelledResponse();
      }
      if (outcome.kind === "request_cancelled") {
        return rpcErr(id, -32800, outcome.reason);
      }
      return rpcOk(id, outcome.wireResult, isModern);
      } finally {
        if (!handOffCleanupToStream) {
          cleanupRequest();
        }
      }
    }

    return rpcErr(id, -32601, `Method not found: ${method}`);
  };

  const handler = async (req: Request, srv?: ReturnType<typeof Bun.serve>): Promise<Response> => {
    const url = new URL(req.url);
    const isMcp = url.pathname.startsWith("/mcp/");
    if (isMcp) inFlightMcpRequests++;
    try {
      const clientIp = srv?.requestIP(req)?.address ?? null;
      return await handleRequest(req, url, clientIp);
    } finally {
      if (isMcp) inFlightMcpRequests = Math.max(0, inFlightMcpRequests - 1);
    }
  };

  const stopMonitor = () => {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
  };

  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname: config.host, port: config.port, fetch: handler });
  } catch (err) {
    const code = (err as { code?: string })?.code ?? "";
    if (config.port !== 0 && (code === "EADDRINUSE" || /in use/i.test(String(err)))) {
      isPrimary = false;
      server = Bun.serve({ hostname: config.host, port: 0, fetch: handler });
      logStderr("mcp-hub", `Port ${config.port} already active; running peer on :${server.port}`);
    } else {
      throw err;
    }
  }

  const getPort = () => server.port ?? config.port;

  const peerCall = async (
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; hubId?: string }> => {
    if (isPrimary || stopped) return { ok: true };
    try {
      const res = await fetch(`${primaryUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gemini-acp-secret": config.secret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return { ok: false };
      const parsed = (await res.json().catch(() => ({}))) as { hubId?: string };
      return { ok: true, ...(typeof parsed.hubId === "string" ? { hubId: parsed.hubId } : {}) };
    } catch (err) {
      logStderr("mcp-hub", `Peer ${path} failed: ${String(err)}`);
      return { ok: false };
    }
  };

  let hasSyncedPeerSessions = false;

  const reregisterAll = async (targetHubId?: string | null) => {
    for (const sid of ownSessions) {
      const res = await peerCall("/_peer/register", { sessionId: sid, port: getPort() });
      const ackHubId = res.hubId ?? targetHubId;
      if (res.ok && ackHubId) {
        registeredWithHubId.set(sid, ackHubId);
        hasSyncedPeerSessions = true;
      }
    }
  };

  const syncAll = async (targetHubId?: string | null) => {
    if (ownSessions.size === 0 && !hasSyncedPeerSessions) return;
    const sessionIds = [...ownSessions];
    const res = await peerCall("/_peer/sync", { port: getPort(), sessionIds });
    if (res.ok) {
      lastPeerSyncAt = Date.now();
      hasSyncedPeerSessions = sessionIds.length > 0;
      const ackHubId = res.hubId ?? targetHubId;
      if (ackHubId) {
        for (const sid of sessionIds) {
          registeredWithHubId.set(sid, ackHubId);
        }
      }
    }
  };

  const checkAndElect = async () => {
    if (isPrimary || stopped || checking || config.port === 0) return;
    checking = true;
    try {
      let primaryAlive = false;
      try {
        const res = await fetch(`${primaryUrl}/healthz`, {
          signal: AbortSignal.timeout(PEER_HEALTHZ_TIMEOUT_MS),
        });
        if (stopped) return;
        if (res.ok) {
          primaryAlive = true;
          consecutiveHealthFailures = 0;
          const body = (await res.json().catch(() => ({}))) as { hubId?: string };
          if (stopped) return;
          const currentHubId = body.hubId ?? null;
          const hasUnacked = [...ownSessions].some((sid) => registeredWithHubId.get(sid) !== currentHubId);
          if ((currentHubId && currentHubId !== lastPrimaryHubId) || hasUnacked) {
            lastPrimaryHubId = currentHubId;
            await reregisterAll(currentHubId);
            lastPeerSyncAt = Date.now();
          } else if (
            (ownSessions.size > 0 || hasSyncedPeerSessions) &&
            Date.now() - lastPeerSyncAt >= PEER_SYNC_INTERVAL_MS
          ) {
            await syncAll(currentHubId);
          }
          return;
        }
      } catch {
        primaryAlive = false;
      }

      if (stopped) return;

      if (!primaryAlive) {
        consecutiveHealthFailures += 1;
        if (consecutiveHealthFailures < PEER_PROMOTE_FAILURE_THRESHOLD) {
          return;
        }
      }

      if (stopped) return;

      try {
        const promoted = Bun.serve({ hostname: config.host, port: config.port, fetch: handler });
        if (stopped) {
          try {
            promoted.stop(true);
          } catch {
            // Ignore.
          }
          return;
        }
        const oldServer = server;
        server = promoted;
        isPrimary = true;
        hubStartedAt = Date.now();
        consecutiveHealthFailures = 0;
        lastPrimaryHubId = hubId;
        stopMonitor();
        drainingServers.add(oldServer);
        void Promise.resolve(oldServer.stop(false)).finally(() => {
          drainingServers.delete(oldServer);
        });
        logStderr("mcp-hub", `Promoted peer to primary hub on :${config.port} (hubId=${hubId})`);
        try {
          opts.onPromoted?.();
        } catch (err) {
          logStderr("mcp-hub", `onPromoted callback failed: ${String(err)}`);
        }
      } catch (err) {
        const code = (err as { code?: string })?.code ?? "";
        if (code === "EADDRINUSE" || /in use/i.test(String(err))) {
          consecutiveHealthFailures = 0;
          if (stopped) return;
          // Another surviving peer won the election — re-register our sessions with it.
          const res = await fetch(`${primaryUrl}/healthz`, {
            signal: AbortSignal.timeout(PEER_HEALTHZ_TIMEOUT_MS),
          }).catch(() => null);
          if (stopped) return;
          if (res?.ok) {
            const body = (await res.json().catch(() => ({}))) as { hubId?: string };
            if (stopped) return;
            if (body.hubId) lastPrimaryHubId = body.hubId;
          }
          if (stopped) return;
          await reregisterAll(lastPrimaryHubId);
          lastPeerSyncAt = Date.now();
        } else {
          logStderr("mcp-hub", `Peer promotion failed: ${String(err)}`);
        }
      }
    } finally {
      checking = false;
    }
  };

  if (!isPrimary && config.port !== 0) {
    // Capture initial primary hubId and watch for primary exit to auto-promote.
    void fetch(`${primaryUrl}/healthz`, { signal: AbortSignal.timeout(PEER_HEALTHZ_TIMEOUT_MS) })
      .then((r) => (r.ok ? (r.json() as Promise<{ hubId?: string }>) : null))
      .then((b) => {
        if (b?.hubId) lastPrimaryHubId = b.hubId;
      })
      .catch(() => {});
    monitorTimer = setInterval(() => {
      void checkAndElect();
    }, 1000);
    monitorTimer.unref?.();
  }

  return {
    get server() {
      return server;
    },
    get port() {
      return getPort();
    },
    get url() {
      return `http://${config.host}:${getPort()}/mcp/${config.secret}`;
    },
    get secret() {
      return config.secret;
    },
    get isPrimary() {
      return isPrimary;
    },
    hasInFlightRequests() {
      return inFlightMcpRequests > 0;
    },
    async registerSession(sessionId) {
      ownSessions.add(sessionId);
      const res = await peerCall("/_peer/register", { sessionId, port: getPort() });
      const ackHubId = res.hubId ?? lastPrimaryHubId;
      if (res.ok && ackHubId) {
        lastPrimaryHubId = ackHubId;
        registeredWithHubId.set(sessionId, ackHubId);
        hasSyncedPeerSessions = true;
        lastPeerSyncAt = Date.now();
      }
      if (!res.ok && !isPrimary && !stopped) void checkAndElect();
    },
    async unregisterSession(sessionId) {
      ownSessions.delete(sessionId);
      registeredWithHubId.delete(sessionId);
      await peerCall("/_peer/unregister", { sessionId, port: getPort() });
    },
    stop() {
      stopped = true;
      stopMonitor();
      for (const ctrls of inFlightControllers.values()) {
        for (const ctrl of ctrls) {
          if (!ctrl.signal.aborted) {
            ctrl.abort("Server stopped");
          }
        }
      }
      inFlightControllers.clear();
      for (const old of drainingServers) {
        try {
          old.stop(true);
        } catch {
          // Ignore.
        }
      }
      drainingServers.clear();
      server.stop(true);
    },
  };
}
