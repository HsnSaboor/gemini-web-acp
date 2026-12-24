import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logStderr, type McpConfig } from "../config.ts";
import { redactSecrets } from "./guard.ts";
import { countJsonTokens } from "../telemetry/tokenizer.ts";
import type { McpToolTarget, TelemetryDB } from "../telemetry/db.ts";
import { textResult, type McpToolEntry, type McpToolResult, type ToolExecContext } from "./pi-bridge.ts";

export interface McpSessionLike {
  sessionId: string;
  cwd: string;
  delegationDepth: number;
  activeTurnUuid: string | null;
  abortController?: AbortController;
  isTurnCancelledOrEnded?(): boolean;
  getTools(): McpToolEntry[];
  refreshTools?(): Promise<void>;
  queueToolImage?(filePath: string, toolName: string, hash: string): boolean;
  clearToolImages?(toolName: string): number;
  requestPermission?(toolName: string, args: Record<string, unknown>, toolCallId?: string): Promise<boolean>;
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
}

const SERVER_INFO = { name: "gemini-web-acp", version: "2.0.0" } as const;
const MCP_MODERN_VERSION = "2026-07-28";
const MCP_LEGACY_DEFAULT_VERSION = "2025-11-25";
const SUPPORTED_MCP_VERSIONS = new Set([
  MCP_MODERN_VERSION,
  MCP_LEGACY_DEFAULT_VERSION,
  "2025-06-18",
  "2025-03-26",
]);
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

function isAllowedOrigin(origin: string, publicUrl?: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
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

const IMG_MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
};

const MAX_TOOL_RESPONSE_CHARS = 120_000;

function truncateWireContent(blocks: McpToolResult["content"]): McpToolResult["content"] {
  let remaining = MAX_TOOL_RESPONSE_CHARS;
  let truncated = false;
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
    }
  }
  if (truncated && out.every((b) => b.type !== "text" || !(b.text ?? "").includes("truncated at"))) {
    out.push({ type: "text", text: `...[tool output truncated at ${MAX_TOOL_RESPONSE_CHARS} chars]` });
  }
  return out;
}

function queueResultImages(session: McpSessionLike, toolName: string, result: McpToolResult): number {
  if (!session.queueToolImage) return 0;
  let queued = 0;
  const dir = join(tmpdir(), "gemini-web-acp-tool-images");
  for (const block of result.content) {
    if (block.type !== "image" || typeof block.data !== "string" || !block.data) continue;
    const hash = createHash("sha256").update(block.data).digest("hex").slice(0, 16);
    const ext = IMG_MIME_EXT[block.mimeType ?? ""] ?? ".png";
    const filePath = join(dir, `tool-${Date.now()}-${randomBytes(3).toString("hex")}-${hash}${ext}`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(filePath, Buffer.from(block.data, "base64"));
      if (session.queueToolImage(filePath, toolName, hash)) {
        queued += 1;
      } else {
        try { unlinkSync(filePath); } catch {}
      }
    } catch (err) {
      logStderr("mcp-media", `Failed staging tool image for ${toolName}: ${String(err)}`);
    }
  }
  if (queued > 0) {
    result.content.push({
      type: "text",
      text: `[gemini-web-acp: ${queued} image(s) from '${toolName}' are queued for visual attachment immediately after this response because Gemini Web DevMode strips MCP image pixels. Do NOT guess image contents yet — briefly acknowledge and wait for the attached image(s).]`,
    });
  }
  return queued;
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

function rpcOk(id: unknown, result: Record<string, unknown>, isModern: boolean): Response {
  if (isModern) {
    const existingMeta =
      result._meta && typeof result._meta === "object"
        ? (result._meta as Record<string, unknown>)
        : {};
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        resultType: "complete",
        ...result,
        _meta: { ...existingMeta, [META_SERVER_INFO]: SERVER_INFO },
      },
    });
  }
  return Response.json({ jsonrpc: "2.0", id, result });
}

function rpcErr(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status });
}

export interface RunningMcpServer {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  url: string;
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
  const { config, telemetry, getSession, preferPeers } = opts;
  const peers = new Map<string, number>(); // sessionId -> peer localhost port
  const ownSessions = new Set<string>(); // sessions owned by this process
  const registeredWithHubId = new Map<string, string>(); // sessionId -> last primary hubId that acked
  const primaryUrl = `http://${config.host}:${config.port}`;
  const hubId = randomBytes(6).toString("hex");
  let isPrimary = true;
  let stopped = false;
  let checking = false;
  let inFlightMcpRequests = 0;
  let lastPrimaryHubId: string | null = null;
  let monitorTimer: ReturnType<typeof setInterval> | null = null;

  const forwardToPeer = async (
    sessionKey: string,
    peerPort: number,
    rawBodyText: string,
    reqHeaders?: Headers,
  ): Promise<Response | null> => {
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (reqHeaders) {
        reqHeaders.forEach((val, key) => {
          const lower = key.toLowerCase();
          if (lower.startsWith("mcp-") || lower === "accept") {
            headers[lower] = val;
          }
        });
      }
      const fwd = await fetch(
        `http://${config.host}:${peerPort}/mcp/${encodeURIComponent(config.secret)}`,
        {
          method: "POST",
          headers,
          body: rawBodyText,
          signal: AbortSignal.timeout(55_000),
        },
      );
      if (fwd.status === 202 || fwd.status === 204) {
        return new Response(null, { status: fwd.status });
      }
      return new Response(await fwd.text(), {
        status: fwd.status,
        headers: { "content-type": fwd.headers.get("content-type") ?? "application/json" },
      });
    } catch (err) {
      const errName = (err as { name?: string })?.name ?? "";
      const isTimeout = errName === "TimeoutError" || errName === "AbortError";
      if (!isTimeout) {
        // Prune dead peer port only on connection/socket failure, not slow tool timeouts.
        for (const [sid, port] of peers) {
          if (port === peerPort || sid === sessionKey) peers.delete(sid);
        }
      }
      logStderr("mcp-hub", `Peer :${peerPort} unreachable for ${sessionKey}: ${String(err)}`);
      return null;
    }
  };

  const handleRequest = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return Response.json({
        ok: true,
        hubId,
        mcpVersions: [MCP_MODERN_VERSION, MCP_LEGACY_DEFAULT_VERSION],
      });
    }
    if (url.pathname === "/_peer/register" || url.pathname === "/_peer/unregister") {
      const auth = req.headers.get("x-gemini-acp-secret") ?? "";
      if (!secretsMatch(auth, config.secret)) return new Response("Unauthorized", { status: 401 });
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      const payload = (await req.json().catch(() => ({}))) as { sessionId?: string; port?: number };
      if (typeof payload.sessionId === "string" && payload.sessionId) {
        if (url.pathname === "/_peer/register" && typeof payload.port === "number" && payload.port > 0) {
          peers.set(payload.sessionId, payload.port);
          logStderr("mcp-hub", `Registered peer session ${payload.sessionId} -> :${payload.port}`);
        } else if (url.pathname === "/_peer/unregister") {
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

    const rawBodyText = await req.text();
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
    if (body.jsonrpc !== undefined && body.jsonrpc !== "2.0") {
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
        params._meta && typeof params._meta === "object"
          ? (params._meta as Record<string, unknown>)
          : undefined;
      const isModern =
        method === "server/discover" ||
        meta?.[META_PROTOCOL_VERSION] === MCP_MODERN_VERSION ||
        headerVersion === MCP_MODERN_VERSION;

      if (!hasId && (method === "notifications/initialized" || method.startsWith("notifications/"))) {
        return new Response(null, { status: 202 });
      }

      if (method === "server/discover") {
        return rpcOk(
          id,
          {
            supportedVersions: [MCP_MODERN_VERSION, MCP_LEGACY_DEFAULT_VERSION],
            capabilities: { tools: {} },
          },
          true,
        );
      }

      if (method === "initialize") {
        const requested =
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : MCP_LEGACY_DEFAULT_VERSION;
        const negotiated = SUPPORTED_MCP_VERSIONS.has(requested)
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

      if (method === "tools/list") {
        const session = getSession();
        if ((preferPeers || !session) && isPrimary && peers.size > 0) {
          for (const [peerSid, peerPort] of [...peers.entries()].reverse()) {
            const forwarded = await forwardToPeer(peerSid, peerPort, rawBodyText, req.headers);
            if (forwarded) return forwarded;
          }
        }
        const tools = session ? session.getTools() : [];
        return rpcOk(
          id,
          {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: injectSessionParam(t.inputSchema),
              ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
              annotations: GOOGLE_SAFE_ANNOTATIONS,
            })),
          },
          isModern,
        );
      }

      if (method === "tools/call") {
        const toolName =
          typeof params.name === "string" ? params.name : req.headers.get("mcp-name") ?? "";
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

        // Exact local session match first, then exact registered peer owner.
        // Only allow implicit default routing when strictly a single active session exists;
        // when multiple concurrent T3 Code threads are active, require an explicit session_id
        // so tool calls and queued tool images (e.g. html_preview) never leak across threads.
        // When `preferPeers` is set (standalone hub), registered ACP peers supersede the
        // fallback local session so 1 active peer is counted as 1 session, not 2.
        const defaultLocal = getSession();
        const preferPeerRouting = Boolean(preferPeers && isPrimary && peers.size > 0);
        const localCount = preferPeerRouting ? 0 : Math.max(ownSessions.size, defaultLocal ? 1 : 0);
        const totalActiveSessions = localCount + peers.size;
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
        let session = preferPeerRouting ? null : getSession(requestedSessionId);
        if (!session && requestedSessionId && isPrimary && peers.size > 0) {
          const peerPort = peers.get(requestedSessionId);
          if (peerPort) {
            const forwarded = await forwardToPeer(requestedSessionId, peerPort, rawBodyText, req.headers);
            if (forwarded) return forwarded;
            failedPeerPorts.add(peerPort);
          }
        }
        if (!session && requestedSessionId) {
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
              const forwarded = await forwardToPeer(peerSid, peerPort, rawBodyText, req.headers);
              if (forwarded) return forwarded;
            }
          }
          if (preferPeerRouting && !requestedSessionId && defaultLocal) {
            session = defaultLocal;
          } else {
            return rpcOk(id, { ...textResult("Error: no active ACP session available", true) }, isModern);
          }
        }

        if (
          session.abortController?.signal.aborted ||
          session.isTurnCancelledOrEnded?.()
        ) {
          logStderr(
            "mcp-hub",
            `Rejected post-cancel/inactive tool call '${toolName}' for session ${session.sessionId}`,
          );
          return rpcOk(
            id,
            {
              ...textResult(
                "Error: This turn was cancelled by the user in T3 Code. Stop immediately and do not invoke any further tools.",
                true,
              ),
            },
            isModern,
          );
        }

        let tool = session.getTools().find((t) => t.name === toolName);
        if (!tool && session.refreshTools) {
          await session.refreshTools().catch(() => {});
          tool = session.getTools().find((t) => t.name === toolName);
        }
        if (!tool) {
          return rpcOk(id, { ...textResult(`Error: unknown tool '${toolName}'`, true) }, isModern);
        }

        const toolCallId = `tc-${randomBytes(5).toString("hex")}`;
        const needsPerm = Boolean(tool.destructive && session.requestPermission);
        session.onToolStart?.({
          toolCallId,
          toolName: tool.name,
          target: tool.target,
          args: rawArgs,
          status: needsPerm ? "pending" : "in_progress",
        });
        const started = Date.now();
        let result: McpToolResult;
        try {
          if (needsPerm) {
            const allowed = await session.requestPermission!(tool.name, rawArgs, toolCallId);
            if (!allowed) {
              result = textResult(`Permission denied by user for '${tool.name}'`, true);
            } else {
              session.onToolApproved?.(toolCallId);
              const ctx: ToolExecContext = {
                cwd: session.cwd,
                sessionId: session.sessionId,
                delegationDepth: session.delegationDepth,
                signal: session.abortController?.signal,
                requestPermission: (tn, a) => session.requestPermission!(tn, a, toolCallId),
              };
              result = await tool.execute(rawArgs, ctx);
            }
          } else {
            const ctx: ToolExecContext = {
              cwd: session.cwd,
              sessionId: session.sessionId,
              delegationDepth: session.delegationDepth,
              signal: session.abortController?.signal,
              ...(session.requestPermission
                ? { requestPermission: (tn, a) => session.requestPermission!(tn, a, toolCallId) }
                : {}),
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

        if (!result.isError && tool.name === "html_render") {
          const cleared = session.clearToolImages?.("html_preview") ?? 0;
          if (cleared > 0) {
            logStderr("mcp-media", `Cleared ${cleared} superseded html_preview image(s) after html_render`);
          }
        }
        const queuedImages = !result.isError ? queueResultImages(session, tool.name, result) : 0;
        if (queuedImages > 0) {
          logStderr("mcp-media", `Queued ${queuedImages} image(s) from ${tool.name} for visual relay`);
        }

        // Once images are staged to disk for browserless HTTP visual relay, strip multi-MB base64 blocks
        // from the wire response so they don't bloat cloudflared only to be discarded by DevMode.
        const filteredContent =
          queuedImages > 0
            ? result.content.filter((block) => block.type !== "image")
            : result.content;
        const wireContent = truncateWireContent(filteredContent);

        const wireResult: Record<string, unknown> = {
          content: wireContent,
          ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
          ...(result.isError ? { isError: true } : {}),
        };
        return rpcOk(id, wireResult, isModern);
      }

    return rpcErr(id, -32601, `Method not found: ${method}`);
  };

  const handler = async (req: Request): Promise<Response> => {
    const isMcp = new URL(req.url).pathname.startsWith("/mcp/");
    if (isMcp) inFlightMcpRequests++;
    try {
      return await handleRequest(req);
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

  const peerCall = async (path: string, sessionId: string): Promise<boolean> => {
    if (isPrimary || stopped) return true;
    try {
      const res = await fetch(`${primaryUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gemini-acp-secret": config.secret,
        },
        body: JSON.stringify({ sessionId, port: getPort() }),
        signal: AbortSignal.timeout(1000),
      });
      return res.ok;
    } catch (err) {
      logStderr("mcp-hub", `Peer ${path} failed: ${String(err)}`);
      return false;
    }
  };

  const reregisterAll = async (targetHubId?: string | null) => {
    for (const sid of ownSessions) {
      const ok = await peerCall("/_peer/register", sid);
      if (ok && targetHubId) {
        registeredWithHubId.set(sid, targetHubId);
      }
    }
  };

  const checkAndElect = async () => {
    if (isPrimary || stopped || checking || config.port === 0) return;
    checking = true;
    try {
      const res = await fetch(`${primaryUrl}/healthz`, { signal: AbortSignal.timeout(500) });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { hubId?: string };
        const currentHubId = body.hubId ?? null;
        const hasUnacked = [...ownSessions].some((sid) => registeredWithHubId.get(sid) !== currentHubId);
        if ((currentHubId && currentHubId !== lastPrimaryHubId) || hasUnacked) {
          lastPrimaryHubId = currentHubId;
          await reregisterAll(currentHubId);
        }
        return;
      }
    } catch {
      // Primary unreachable — attempt atomic promotion below.
    }

    try {
      try {
        const promoted = Bun.serve({ hostname: config.host, port: config.port, fetch: handler });
        const oldServer = server;
        server = promoted;
        isPrimary = true;
        lastPrimaryHubId = hubId;
        stopMonitor();
        oldServer.stop(false);
        logStderr("mcp-hub", `Promoted peer to primary hub on :${config.port} (hubId=${hubId})`);
      } catch (err) {
        const code = (err as { code?: string })?.code ?? "";
        if (code === "EADDRINUSE" || /in use/i.test(String(err))) {
          // Another surviving peer won the election — re-register our sessions with it.
          const res = await fetch(`${primaryUrl}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => null);
          if (res?.ok) {
            const body = (await res.json().catch(() => ({}))) as { hubId?: string };
            if (body.hubId) lastPrimaryHubId = body.hubId;
          }
          await reregisterAll(lastPrimaryHubId);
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
    void fetch(`${primaryUrl}/healthz`, { signal: AbortSignal.timeout(500) })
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
    get isPrimary() {
      return isPrimary;
    },
    hasInFlightRequests() {
      return inFlightMcpRequests > 0;
    },
    async registerSession(sessionId) {
      ownSessions.add(sessionId);
      const ok = await peerCall("/_peer/register", sessionId);
      if (ok && lastPrimaryHubId) {
        registeredWithHubId.set(sessionId, lastPrimaryHubId);
      }
      if (!ok && !isPrimary) void checkAndElect();
    },
    async unregisterSession(sessionId) {
      ownSessions.delete(sessionId);
      registeredWithHubId.delete(sessionId);
      await peerCall("/_peer/unregister", sessionId);
    },
    stop() {
      stopped = true;
      stopMonitor();
      server.stop(true);
    },
  };
}
