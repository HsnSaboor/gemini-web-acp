import { logStderr } from "../config.ts";
import { redactSecrets } from "./guard.ts";
import { StreamableHttpMcpClient } from "./http-client.ts";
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
  headers?: Record<string, string>;
  maxDelegationDepth?: number;
}

interface ListedRemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

/** HTTP MCP proxy forwarding selected orchestration tools to T3_ACP_MCP_ENDPOINT. */
export class T3McpProxy {
  readonly url: string;
  readonly authorization?: string;
  readonly maxDelegationDepth: number;
  private cachedTools: McpToolEntry[] = [];
  private readonly client: StreamableHttpMcpClient;

  constructor(config: T3EndpointConfig) {
    this.url = config.url;
    this.authorization = config.authorization;
    this.maxDelegationDepth = config.maxDelegationDepth ?? 2;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(config.headers ?? {})) {
      if (this.authorization && k.toLowerCase() === "authorization") continue;
      headers[k] = v;
    }
    if (this.authorization) {
      headers.authorization = /^[A-Za-z]+\s+\S/.test(this.authorization)
        ? this.authorization
        : `Bearer ${this.authorization}`;
    }
    this.client = new StreamableHttpMcpClient({
      url: this.url,
      headers,
      logTag: "t3-proxy",
    });
  }

  dispose(): void {
    this.client.dispose();
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await this.client.ensureInitialized(10_000, signal);
  }

  async listTools(refresh = false): Promise<McpToolEntry[]> {
    if (!refresh && this.cachedTools.length > 0) return this.cachedTools;
    try {
      const res = await this.client.rpc<{ tools?: ListedRemoteTool[] }>("tools/list", {}, 15_000);
      // Forward ALL T3 Code MCP tools (html_render, html_preview, preview_*, device_*, threads, etc.).
      const remoteTools = res.tools ?? [];
      this.cachedTools = remoteTools.map((t) => ({
        name: t.name,
        description: t.description ?? `T3 Code orchestration tool: ${t.name}`,
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        ...(t.outputSchema && t.name !== "orchestrator_capabilities" ? { outputSchema: t.outputSchema } : {}),
        target: "t3_mcp",
        destructive: RECURSION_GUARDED_TOOLS.has(t.name),
        execute: (args, ctx) => this.callTool(t.name, args, ctx.delegationDepth, ctx.signal),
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
    signal?: AbortSignal,
  ): Promise<McpToolResult> {
    const guardedTarget =
      RECURSION_GUARDED_TOOLS.has(name)
        ? name
        : name === "tool_call" && typeof args.name === "string" && RECURSION_GUARDED_TOOLS.has(args.name)
          ? args.name
          : null;
    if (guardedTarget && delegationDepth >= this.maxDelegationDepth) {
      return textResult(
        `Recursion guard: '${guardedTarget}' blocked at delegationDepth=${delegationDepth} (max=${this.maxDelegationDepth})`,
        true,
      );
    }
    const callArgs = { ...args };
    const clampTimeout = (target: Record<string, unknown>) => {
      const requested = typeof target.timeoutMs === "number" && Number.isFinite(target.timeoutMs)
        ? target.timeoutMs
        : MAX_DEVMODE_WAIT_MS;
      target.timeoutMs = Math.max(1000, Math.min(requested, MAX_DEVMODE_WAIT_MS));
    };
    const isBlockingWait = (toolName: string, toolArgs: Record<string, unknown>) =>
      toolName === "t3_thread_wait" ||
      toolName === "t3_background_wait" ||
      (toolName === "delegate_task" && toolArgs.mode === "wait");

    if (isBlockingWait(name, callArgs)) {
      clampTimeout(callArgs);
    } else if (
      name === "tool_call" &&
      typeof callArgs.name === "string" &&
      callArgs.arguments &&
      typeof callArgs.arguments === "object" &&
      !Array.isArray(callArgs.arguments)
    ) {
      const nestedArgs = { ...(callArgs.arguments as Record<string, unknown>) };
      if (isBlockingWait(callArgs.name, nestedArgs)) {
        clampTimeout(nestedArgs);
        callArgs.arguments = nestedArgs;
      }
    }
    try {
      const res = await this.client.rpc<{
        content?: Array<Record<string, unknown>>;
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      }>(
        "tools/call",
        { name, arguments: callArgs },
        45_000,
        signal,
      );
      const normalized = normalizeContentBlocks(res);
      let content = normalized.content;
      let structuredContent = normalized.structuredContent;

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
              const compacted = {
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
              };
              content = [{ type: "text", text: JSON.stringify(compacted) }];
              structuredContent = undefined;
            } else if (activeProviders.length < parsed.providers.length) {
              const filtered = { ...parsed, providers: activeProviders };
              content = [{ type: "text", text: JSON.stringify(filtered) }];
              structuredContent = undefined;
            }
          }
        } catch {
          // Leave raw text untouched if JSON shape changes.
        }
      }
      return {
        content,
        isError: Boolean(res.isError),
        ...(structuredContent ? { structuredContent } : {}),
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const clean = raw.replace(/^Error:\s*/i, "");
      return textResult(`T3 proxy error calling '${name}': ${redactSecrets(clean)}`, true);
    }
  }
}

export interface AcpMcpServerEntry {
  name?: string;
  url?: string;
  command?: string;
  args?: string[];
  headers?: Array<{ name: string; value: string }> | Record<string, string>;
  env?: Array<{ name: string; value: string }> | Record<string, string>;
}

function readEnvVarFromEntry(entry: AcpMcpServerEntry, key: string): string | undefined {
  if (Array.isArray(entry.env)) {
    return entry.env.find((e) => e.name === key)?.value;
  }
  if (entry.env && typeof entry.env === "object") {
    return entry.env[key];
  }
  return undefined;
}

/** Resolves T3_ACP_MCP_ENDPOINT from ACP session/new mcpServers (HTTP or stdio env) or process.env. */
export function resolveT3Endpoint(
  mcpServers?: AcpMcpServerEntry[],
  maxDelegationDepth = 2,
): T3EndpointConfig | null {
  // 1. Direct HTTP MCP server entry (`type: "http"` / `url`)
  const httpEntry = mcpServers?.find((s) => s.name === "t3-code" && typeof s.url === "string" && s.url);
  if (httpEntry?.url) {
    let authorization: string | undefined;
    const extraHeaders: Record<string, string> = {};
    if (Array.isArray(httpEntry.headers)) {
      for (const h of httpEntry.headers) {
        if (h.name.toLowerCase() === "authorization") authorization = h.value;
        else extraHeaders[h.name] = h.value;
      }
    } else if (httpEntry.headers && typeof httpEntry.headers === "object") {
      for (const [k, v] of Object.entries(httpEntry.headers)) {
        if (k.toLowerCase() === "authorization") authorization = v;
        else extraHeaders[k] = v;
      }
    }
    const hasExposureHeader = Object.keys(extraHeaders).some(
      (k) => k.toLowerCase() === "x-t3-mcp-tool-exposure",
    );
    if (!hasExposureHeader && process.env.T3_ACP_MCP_TOOL_EXPOSURE) {
      extraHeaders["X-T3-Mcp-Tool-Exposure"] = process.env.T3_ACP_MCP_TOOL_EXPOSURE;
    }
    return {
      url: httpEntry.url,
      authorization: authorization ?? process.env.T3_ACP_MCP_AUTHORIZATION,
      ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
      maxDelegationDepth,
    };
  }
  // 2. Stdio bridge entry (`provider-acp-registry` sets `mcpOverHttp: false` and passes
  //    per-thread T3_ACP_MCP_ENDPOINT + T3_ACP_MCP_AUTHORIZATION inside `env`).
  const stdioEntry = mcpServers?.find((s) => s.name === "t3-code" && s.env);
  if (stdioEntry) {
    const stdioUrl = readEnvVarFromEntry(stdioEntry, "T3_ACP_MCP_ENDPOINT");
    if (stdioUrl) {
      const exposure =
        readEnvVarFromEntry(stdioEntry, "T3_ACP_MCP_TOOL_EXPOSURE") ??
        process.env.T3_ACP_MCP_TOOL_EXPOSURE;
      return {
        url: stdioUrl,
        authorization:
          readEnvVarFromEntry(stdioEntry, "T3_ACP_MCP_AUTHORIZATION") ??
          process.env.T3_ACP_MCP_AUTHORIZATION,
        ...(exposure ? { headers: { "X-T3-Mcp-Tool-Exposure": exposure } } : {}),
        maxDelegationDepth,
      };
    }
  }
  // 3. Fallback to process environment.
  const envUrl = process.env.T3_ACP_MCP_ENDPOINT;
  if (envUrl) {
    const exposure = process.env.T3_ACP_MCP_TOOL_EXPOSURE;
    return {
      url: envUrl,
      authorization: process.env.T3_ACP_MCP_AUTHORIZATION,
      ...(exposure ? { headers: { "X-T3-Mcp-Tool-Exposure": exposure } } : {}),
      maxDelegationDepth,
    };
  }
  return null;
}
