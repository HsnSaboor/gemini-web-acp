import { logStderr } from "../config.ts";
import { redactSecrets } from "./guard.ts";
import { normalizeContentBlocks, textResult, type McpToolEntry, type McpToolResult } from "./pi-bridge.ts";

const RECURSION_GUARDED_TOOLS = new Set([
  "delegate_task",
  "t3_thread_launch",
  "create_threads",
]);

/** Keep blocking T3 wait calls comfortably under Google DevMode's ~60s MCP HTTP deadline. */
const MAX_DEVMODE_WAIT_MS = 35_000;

export interface T3EndpointConfig {
  url: string;
  authorization?: string;
  maxDelegationDepth?: number;
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

interface ListedRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** HTTP MCP proxy forwarding selected orchestration tools to T3_ACP_MCP_ENDPOINT. */
export class T3McpProxy {
  readonly url: string;
  readonly authorization?: string;
  readonly maxDelegationDepth: number;
  private nextId = 1;
  private cachedTools: McpToolEntry[] = [];
  private initialized = false;
  private sessionId: string | null = null;
  private protocolVersion = "2025-06-18";

  constructor(config: T3EndpointConfig) {
    this.url = config.url;
    this.authorization = config.authorization;
    this.maxDelegationDepth = config.maxDelegationDepth ?? 2;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.authorization) {
      h.authorization = this.authorization.startsWith("Bearer ")
        ? this.authorization
        : `Bearer ${this.authorization}`;
    }
    if (this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
      h["mcp-protocol-version"] = this.protocolVersion;
    }
    return h;
  }

  private async rpc<T>(method: string, params?: Record<string, unknown>, retried = false): Promise<T> {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const pver = res.headers.get("mcp-protocol-version");
    if (pver) this.protocolVersion = pver;
    if (!res.ok) {
      const errBody = await res.text();
      if (!retried && method !== "initialize" && this.sessionId && (res.status === 404 || /session/i.test(errBody))) {
        logStderr("t3-proxy", `T3 MCP session expired (${res.status}); re-initializing`);
        this.initialized = false;
        this.sessionId = null;
        await this.initialize();
        return this.rpc<T>(method, params, true);
      }
      throw new Error(`T3 MCP HTTP ${res.status}: ${errBody}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let payload: JsonRpcResponse<T>;
    if (contentType.includes("text/event-stream")) {
      const dataLine = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean)
        .at(-1);
      if (!dataLine) throw new Error("Empty SSE response from T3 MCP endpoint");
      payload = JSON.parse(dataLine) as JsonRpcResponse<T>;
    } else {
      payload = JSON.parse(text) as JsonRpcResponse<T>;
    }
    if (payload.error) {
      if (!retried && method !== "initialize" && this.sessionId && /session/i.test(payload.error.message)) {
        logStderr("t3-proxy", `T3 MCP session error (${payload.error.message}); re-initializing`);
        this.initialized = false;
        this.sessionId = null;
        await this.initialize();
        return this.rpc<T>(method, params, true);
      }
      throw new Error(`T3 MCP error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result as T;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: "gemini-web-acp", version: "0.1.0" },
    });
    // Notify server per Streamable HTTP 2025-06-18 lifecycle before tools/list.
    await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }).catch(() => {});
    this.initialized = true;
  }

  async listTools(refresh = false): Promise<McpToolEntry[]> {
    if (!refresh && this.cachedTools.length > 0) return this.cachedTools;
    try {
      await this.initialize();
      const res = await this.rpc<{ tools?: ListedRemoteTool[] }>("tools/list", {});
      // Forward ALL T3 Code MCP tools (html_render, html_preview, preview_*, device_*, threads, etc.).
      const remoteTools = res.tools ?? [];
      this.cachedTools = remoteTools.map((t) => ({
        name: t.name,
        description: t.description ?? `T3 Code orchestration tool: ${t.name}`,
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        target: "t3_mcp",
        destructive: RECURSION_GUARDED_TOOLS.has(t.name),
        execute: (args, ctx) => this.callTool(t.name, args, ctx.delegationDepth),
      }));
    } catch (err) {
      logStderr("t3-proxy", `Failed to list T3 MCP tools: ${String(err)}`);
    }
    return this.cachedTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    delegationDepth: number,
  ): Promise<McpToolResult> {
    if (RECURSION_GUARDED_TOOLS.has(name) && delegationDepth >= this.maxDelegationDepth) {
      return textResult(
        `Recursion guard: '${name}' blocked at delegationDepth=${delegationDepth} (max=${this.maxDelegationDepth})`,
        true,
      );
    }
    const callArgs = { ...args };
    if (name === "t3_thread_wait" || (name === "delegate_task" && callArgs.mode === "wait")) {
      const requested = typeof callArgs.timeoutMs === "number" && Number.isFinite(callArgs.timeoutMs)
        ? callArgs.timeoutMs
        : MAX_DEVMODE_WAIT_MS;
      callArgs.timeoutMs = Math.max(1000, Math.min(requested, MAX_DEVMODE_WAIT_MS));
    }
    try {
      await this.initialize();
      const res = await this.rpc<{ content?: Array<Record<string, unknown>>; isError?: boolean }>(
        "tools/call",
        { name, arguments: callArgs },
      );
      let content = normalizeContentBlocks(res).content;

      // Compact orchestrator_capabilities to save Gemini quota:
      // - Always prune disabled providers with no runnable models (`!canRunChildTask && models.length === 0`)
      // - When unfiltered (no `search`), also collapse verbose per-model option schemas into a compact summary.
      if (name === "orchestrator_capabilities" && content[0]?.text) {
        try {
          const parsed = JSON.parse(content[0].text) as {
            providers?: Array<{
              providerInstanceId?: string;
              driverKind?: string;
              displayName?: string;
              canRunChildTask?: boolean;
              models?: Array<{ id?: string }>;
            }>;
            [k: string]: unknown;
          };
          if (Array.isArray(parsed.providers)) {
            const activeProviders = parsed.providers.filter(
              (p) => p.canRunChildTask !== false || (p.models?.length ?? 0) > 0,
            );
            if (!args.search && content[0].text.length > 2000) {
              content = [
                {
                  type: "text",
                  text: JSON.stringify({
                    note: "Compacted summary (disabled providers omitted). Call orchestrator_capabilities with {search:'<provider>'} for full model options.",
                    providerCount: activeProviders.length,
                    providers: activeProviders.map((p) => ({
                      id: p.providerInstanceId,
                      driver: p.driverKind,
                      name: p.displayName,
                      canRunChildTask: p.canRunChildTask,
                      modelCount: p.models?.length ?? 0,
                      sampleModels: (p.models ?? []).slice(0, 3).map((m) => m.id),
                    })),
                  }),
                },
              ];
            } else if (activeProviders.length < parsed.providers.length) {
              content = [
                {
                  type: "text",
                  text: JSON.stringify({
                    ...parsed,
                    providers: activeProviders,
                  }),
                },
              ];
            }
          }
        } catch {
          // Leave raw text untouched if JSON shape changes.
        }
      }
      return { content, isError: Boolean(res.isError) };
    } catch (err) {
      return textResult(`T3 proxy error calling '${name}': ${redactSecrets(String(err))}`, true);
    }
  }
}

export interface AcpMcpServerEntry {
  name?: string;
  url?: string;
  headers?: Array<{ name: string; value: string }> | Record<string, string>;
}

/** Resolves T3_ACP_MCP_ENDPOINT from ACP session/new mcpServers or env vars. */
export function resolveT3Endpoint(
  mcpServers?: AcpMcpServerEntry[],
  maxDelegationDepth = 2,
): T3EndpointConfig | null {
  const entry = mcpServers?.find((s) => s.name === "t3-code" && typeof s.url === "string");
  if (entry?.url) {
    let authorization: string | undefined;
    if (Array.isArray(entry.headers)) {
      authorization = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value;
    } else if (entry.headers && typeof entry.headers === "object") {
      for (const [k, v] of Object.entries(entry.headers)) {
        if (k.toLowerCase() === "authorization") authorization = v;
      }
    }
    return {
      url: entry.url,
      authorization: authorization ?? process.env.T3_ACP_MCP_AUTHORIZATION,
      maxDelegationDepth,
    };
  }
  const envUrl = process.env.T3_ACP_MCP_ENDPOINT;
  if (envUrl) {
    return {
      url: envUrl,
      authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
      maxDelegationDepth,
    };
  }
  return null;
}
