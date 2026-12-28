import { existsSync, readFileSync, statSync } from "node:fs";
import { resolveFsPath } from "../config.ts";
import { mimeForFile, stripBase64DataUri } from "../mime-utils.ts";
import { assertPathAllowed } from "./guard.ts";
import {
  normalizeNamespaceName,
  redactSecrets,
  textResult,
  type McpContentBlock,
  type McpToolEntry,
  type McpToolResult,
  type ToolExecContext,
} from "./result-utils.ts";
import type { UserMcpManager, UserMcpToolSpec } from "./user-mcp.ts";

type VmModule = typeof import("node:vm");
let vmPromise: Promise<VmModule> | null = null;
function loadVm(): Promise<VmModule> {
  if (!vmPromise) {
    vmPromise = import("node:vm").catch((err) => {
      vmPromise = null;
      throw err;
    });
  }
  return vmPromise;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_LOG_CHARS = MAX_OUTPUT_CHARS + 4096;
const MAX_IMAGE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_COLLECTED_IMAGES = 4;
const MAX_SESSION_STORE_ENTRIES = 256;

class ExitSignal {
  constructor(readonly value: unknown) {}
}

export interface CodemodeDeps {
  getBaseTools: () => McpToolEntry[];
  userMcp: UserMcpManager;
  sessionStore: Map<string, unknown>;
  allowlist?: string[];
}

function formatAny(val: unknown): string {
  if (typeof val === "string") return val;
  if (val === undefined) return "undefined";
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

interface ImageCollector {
  items: Array<{ data: string; mimeType: string }>;
  omitted: number;
  push(img: { data: string; mimeType: string }): void;
}

function createImageCollector(): ImageCollector {
  const items: Array<{ data: string; mimeType: string }> = [];
  const collector: ImageCollector = {
    items,
    omitted: 0,
    push(img) {
      if (items.length < MAX_COLLECTED_IMAGES) {
        items.push(img);
      } else {
        collector.omitted += 1;
      }
    },
  };
  return collector;
}

function unwrapToolResult(
  result: McpToolResult,
  collectedImages: ImageCollector,
  opts?: { preserveRawText?: boolean },
): unknown {
  const texts: string[] = [];
  const pendingImages: Array<{ data: string; mimeType: string }> = [];
  for (const b of result.content) {
    if (b.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
    } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      pendingImages.push({ data: b.data, mimeType: b.mimeType });
      texts.push(`[image:${b.mimeType}]`);
    } else if (b.type === "audio" && typeof b.mimeType === "string") {
      texts.push(`[audio:${b.mimeType}]`);
    } else if (
      b.type === "resource" &&
      b.resource &&
      typeof b.resource.blob === "string" &&
      String(b.resource.mimeType ?? "").startsWith("image/")
    ) {
      const { base64, mimeType: detectedMime } = stripBase64DataUri(b.resource.blob);
      const mime = detectedMime ?? String(b.resource.mimeType);
      pendingImages.push({ data: base64, mimeType: mime });
      texts.push(`[resource image: ${typeof b.resource.uri === "string" ? b.resource.uri : mime}]`);
    } else if (b.type === "resource" && b.resource) {
      texts.push(typeof b.resource.text === "string" ? b.resource.text : JSON.stringify(b.resource));
    } else if (b.type === "resource_link" && b.uri) {
      texts.push(`[resource:${b.uri}]`);
    }
  }
  const combined = texts.join("\n").trim();
  if (result.isError) {
    throw new Error(combined || "Tool call failed");
  }
  for (const img of pendingImages) {
    collectedImages.push(img);
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (
    !opts?.preserveRawText &&
    ((combined.startsWith("{") && combined.endsWith("}")) || (combined.startsWith("[") && combined.endsWith("]")))
  ) {
    try {
      return JSON.parse(combined);
    } catch {
      // Fall through to raw string.
    }
  }
  return combined;
}

function summarizeSchemaParams(schema: Record<string, unknown>): string {
  const props = schema.properties && typeof schema.properties === "object"
    ? (schema.properties as Record<string, { type?: string }>)
    : {};
  const req = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const keys = Object.keys(props);
  if (keys.length === 0) return "{}";
  const parts = keys.slice(0, 8).map((k) => `${k}${req.has(k) ? "" : "?"}: ${props[k]?.type ?? "any"}`);
  if (keys.length > 8) parts.push(`+${keys.length - 8} more`);
  return `{ ${parts.join(", ")} }`;
}

/**
 * Pi-Bolt-parity `codemode` MCP tool: executes short async JavaScript scripts in a `node:vm`
 * context with full access to local `pi` tools, T3 Code tools, and all configured
 * `~/.pi/agent/mcp.json` + `<cwd>/.pi/mcp.json` MCP servers (`search`, `n8n`, `android-pilot`, `sheet`, ...).
 *
 * Security model: `codemode` runs at the **same trust boundary as `bash`** (single-threaded
 * `node:vm` is a convenience/scoping layer, not an OS-level isolation boundary against hostile
 * code or runaway async microtask loops).
 */
export function createCodemodeTool(deps: CodemodeDeps): McpToolEntry {
  const configuredNs = deps.userMcp.getConfigs().map((c) => normalizeNamespaceName(c.name));
  const nsHint = configuredNs.length > 0 ? ` Configured MCP namespaces: ${configuredNs.join(", ")}.` : "";

  return {
    name: "codemode",
    description:
      `Run a short async JavaScript script to batch multiple tool calls in parallel, filter large outputs, or invoke configured Pi MCP servers.${nsHint} Globals: tools.<name>(args) for local/T3 tools, tools.<namespace>.<tool>(args) for MCP servers, api(ns?), searchTools(query), describeTool(name), describeNamespace(ns), ALL_TOOLS(), listResources(ns), listResourceTemplates(ns), readResource(ns, uri), store(k, v), load(k), text(val), image(pathOrB64, mime?), console.*, exit(val?). Return a value with \`return ...\`.`,
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Async JavaScript body (supports await and top-level return).",
        },
        timeout_ms: {
          type: "number",
          description: `Execution timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
        },
      },
      required: ["code"],
    },
    target: "codemode",
    destructive: false,
    async execute(args: Record<string, unknown>, ctx: ToolExecContext): Promise<McpToolResult> {
      const code = typeof args.code === "string" ? args.code : "";
      if (!code.trim()) return textResult("Error: 'code' is required", true);
      if (ctx.signal?.aborted) return textResult("codemode error: codemode aborted", true);

      const timeoutMs =
        typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
          ? Math.max(500, Math.min(MAX_TIMEOUT_MS, Math.floor(args.timeout_ms)))
          : DEFAULT_TIMEOUT_MS;

      const baseTools = deps.getBaseTools().filter((t) => t.name !== "codemode");
      const baseByName = new Map<string, McpToolEntry>(baseTools.map((t) => [t.name, t]));
      const logs: string[] = [];
      let logChars = 0;
      const appendLog = (line: string) => {
        if (logChars >= MAX_LOG_CHARS) return;
        const remaining = MAX_LOG_CHARS - logChars;
        const clipped = line.length > remaining ? line.slice(0, remaining) : line;
        logs.push(clipped);
        logChars += clipped.length + 1;
      };
      const collectedImages = createImageCollector();
      const scriptAbort = new AbortController();
      const scriptCtx: ToolExecContext = { ...ctx, signal: scriptAbort.signal };

      const discoveredMcpSchemas = new Map<string, Record<string, unknown>>();

      const stripInjectedSessionId = (
        toolArgs: Record<string, unknown>,
        schema?: Record<string, unknown>,
      ): Record<string, unknown> => {
        if (!("session_id" in toolArgs)) return toolArgs;
        if (!schema) {
          if (toolArgs.session_id !== ctx.sessionId) return toolArgs;
          const copy = { ...toolArgs };
          delete copy.session_id;
          return copy;
        }
        const props =
          schema.properties && typeof schema.properties === "object"
            ? (schema.properties as Record<string, unknown>)
            : undefined;
        if (props && "session_id" in props) return toolArgs;
        const copy = { ...toolArgs };
        delete copy.session_id;
        return copy;
      };

      const invokeBaseTool = async (tool: McpToolEntry, toolArgs: Record<string, unknown> = {}) => {
        if (scriptAbort.signal.aborted) throw new Error("Aborted");
        const cleanArgs = stripInjectedSessionId(toolArgs, tool.inputSchema);
        if (tool.destructive && ctx.requestPermission) {
          const ok = await ctx.requestPermission(tool.name, cleanArgs);
          if (scriptAbort.signal.aborted) throw new Error("Aborted");
          if (!ok) throw new Error(`Permission denied for '${tool.name}'`);
        }
        const res = await tool.execute(cleanArgs, scriptCtx);
        return unwrapToolResult(res, collectedImages, { preserveRawText: tool.name === "read" });
      };

      const invokeUserMcpTool = async (
        serverName: string,
        toolName: string,
        toolArgs: Record<string, unknown> = {},
      ) => {
        if (scriptAbort.signal.aborted) throw new Error("Aborted");
        const resolvedServer = deps.userMcp.resolveServerName(serverName) ?? serverName;
        const knownSchema =
          discoveredMcpSchemas.get(`${resolvedServer}\0${toolName}`) ??
          deps.userMcp.getCachedToolSchema(resolvedServer, toolName);
        const knownProps =
          knownSchema?.properties && typeof knownSchema.properties === "object"
            ? (knownSchema.properties as Record<string, unknown>)
            : undefined;
        // Preserve session_id if declared in a discovered or cached schema, or whenever it is distinct from ctx.sessionId.
        const cleanArgs =
          knownProps && "session_id" in knownProps
            ? toolArgs
            : stripInjectedSessionId(toolArgs);
        const res = await deps.userMcp.callTool(serverName, toolName, cleanArgs, {
          timeoutMs: Math.min(timeoutMs, MAX_TIMEOUT_MS),
          signal: scriptAbort.signal,
        });
        return unwrapToolResult(res, collectedImages);
      };

      const makeNamespaceProxy = (serverName: string) =>
        new Proxy(
          Object.create(null) as Record<string, unknown>,
          {
            get(_target, prop) {
              if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
              return (toolArgs?: Record<string, unknown>) =>
                invokeUserMcpTool(serverName, prop, toolArgs ?? {});
            },
          },
        );

      const toolsTarget = Object.assign(Object.create(null) as Record<string, unknown>, {
        call: async (name: string, toolArgs: Record<string, unknown> = {}) => {
          const direct = baseByName.get(name);
          if (direct) return invokeBaseTool(direct, toolArgs);
          const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
          if (mcpMatch?.[1] && mcpMatch[2]) {
            const resolved = deps.userMcp.resolveServerName(mcpMatch[1]);
            if (resolved) return invokeUserMcpTool(resolved, mcpMatch[2], toolArgs);
          }
          const dot = name.indexOf(".");
          if (dot > 0) {
            const ns = name.slice(0, dot);
            const tn = name.slice(dot + 1);
            return invokeUserMcpTool(ns, tn, toolArgs);
          }
          throw new Error(`Unknown tool '${name}'. Use api() or searchTools() to inspect available tools.`);
        },
      });

      const toolsProxy = new Proxy(
        toolsTarget,
        {
          get(target, prop) {
            if (typeof prop !== "string") return undefined;
            if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
            const direct = baseByName.get(prop);
            if (direct) {
              return (toolArgs?: Record<string, unknown>) => invokeBaseTool(direct, toolArgs ?? {});
            }
            // Pi-Bolt parity: support `tools.mcp__<server>__<tool>(args)` in addition to `tools.<server>.<tool>(args)`.
            const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(prop);
            if (mcpMatch?.[1] && mcpMatch[2]) {
              const resolved = deps.userMcp.resolveServerName(mcpMatch[1]);
              if (resolved) {
                return (toolArgs?: Record<string, unknown>) =>
                  invokeUserMcpTool(resolved, mcpMatch[2]!, toolArgs ?? {});
              }
            }
            const resolvedServer = deps.userMcp.resolveServerName(prop);
            if (resolvedServer) {
              return makeNamespaceProxy(resolvedServer);
            }
            // Support camelCase lookup for snake_case core/T3 tools (e.g. readFiles -> read_files).
            const snake = prop.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
            const snakeTool = baseByName.get(snake);
            if (snakeTool) {
              return (toolArgs?: Record<string, unknown>) => invokeBaseTool(snakeTool, toolArgs ?? {});
            }
            return undefined;
          },
        },
      );

      const listNamespaceToolsSafe = async (
        serverName: string,
      ): Promise<{ server: string; ok: boolean; tools: UserMcpToolSpec[]; error?: string }> => {
        try {
          const perServerTimeout = Math.min(15_000, Math.max(2_000, timeoutMs - 1_000));
          const list = await deps.userMcp.listTools(serverName, {
            timeoutMs: perServerTimeout,
            signal: scriptAbort.signal,
          });
          for (const spec of list) {
            discoveredMcpSchemas.set(`${serverName}\0${spec.name}`, spec.inputSchema);
          }
          return { server: serverName, ok: true, tools: list };
        } catch (err) {
          return { server: serverName, ok: false, tools: [], error: redactSecrets(String(err)) };
        }
      };

      const describeNamespace = async (ns: string) => {
        const lower = ns.toLowerCase();
        if (lower === "core" || lower === "pi" || lower === "local") {
          return baseTools
            .filter((t) => t.target === "pi_sdk" || t.target === "custom_ext")
            .map((t) => ({
              namespace: "core",
              name: t.name,
              params: summarizeSchemaParams(t.inputSchema),
              description: t.description.slice(0, 180),
            }));
        }
        if (lower === "t3" || lower === "t3-code" || lower === "t3_code") {
          return baseTools
            .filter((t) => t.target === "t3_mcp")
            .map((t) => ({
              namespace: "t3",
              name: t.name,
              params: summarizeSchemaParams(t.inputSchema),
              description: t.description.slice(0, 180),
            }));
        }
        const resolved = deps.userMcp.resolveServerName(ns);
        if (!resolved) {
          throw new Error(
            `Unknown namespace '${ns}'. Available: core, t3, ${deps.userMcp.getConfigs().map((c) => c.name).join(", ")}`,
          );
        }
        const res = await listNamespaceToolsSafe(resolved);
        if (!res.ok) return { namespace: resolved, status: "unavailable", error: res.error, tools: [] };
        return res.tools.map((t) => ({
          namespace: resolved,
          name: t.name,
          call: `tools.${normalizeNamespaceName(resolved)}.${t.name}`,
          params: summarizeSchemaParams(t.inputSchema),
          description: t.description.slice(0, 180),
        }));
      };

      const api = async (arg?: string | { query?: string; namespace?: string; limit?: number }) => {
        if (arg && typeof arg === "object") {
          if (typeof arg.query === "string") {
            return searchTools(arg.query, { namespace: arg.namespace, limit: arg.limit });
          }
          if (typeof arg.namespace === "string") {
            return describeNamespace(arg.namespace);
          }
        }
        if (typeof arg === "string" && arg.trim()) {
          const ref = arg.trim();
          const lower = ref.toLowerCase();
          if (
            lower === "core" ||
            lower === "pi" ||
            lower === "local" ||
            lower === "t3" ||
            lower === "t3-code" ||
            lower === "t3_code" ||
            deps.userMcp.resolveServerName(ref)
          ) {
            return describeNamespace(ref);
          }
          return describeTool(ref);
        }
        const mcpConfigs = deps.userMcp.getConfigs();
        const mcpResults = await Promise.all(
          mcpConfigs.map(async (c) => {
            const r = await listNamespaceToolsSafe(c.name);
            return {
              namespace: c.name,
              jsName: normalizeNamespaceName(c.name),
              description: c.description ?? "",
              status: r.ok ? "ready" : "unavailable",
              ...(r.error ? { error: r.error } : {}),
              toolCount: r.tools.length,
              tools: r.tools.map((t) => `${t.name}(${summarizeSchemaParams(t.inputSchema)})`),
            };
          }),
        );
        return {
          core: baseTools
            .filter((t) => t.target === "pi_sdk" || t.target === "custom_ext")
            .map((t) => `${t.name}(${summarizeSchemaParams(t.inputSchema)})`),
          t3: baseTools
            .filter((t) => t.target === "t3_mcp")
            .map((t) => t.name),
          mcpServers: mcpResults,
        };
      };

      const ALL_TOOLS = async () => {
        const out: Array<{ namespace: string; name: string; call: string; description: string }> = baseTools.map((t) => ({
          namespace: t.target === "t3_mcp" ? "t3" : "core",
          name: t.name,
          call: `tools.${t.name}`,
          description: t.description.slice(0, 160),
        }));
        const mcpResults = await Promise.all(
          deps.userMcp.getConfigs().map((c) => listNamespaceToolsSafe(c.name)),
        );
        for (const r of mcpResults) {
          for (const t of r.tools) {
            out.push({
              namespace: r.server,
              name: t.name,
              call: `tools.${normalizeNamespaceName(r.server)}.${t.name}`,
              description: t.description.slice(0, 160),
            });
          }
        }
        return out;
      };

      const searchTools = async (query: string, opts?: { namespace?: string; limit?: number }) => {
        const q = (query ?? "").trim().toLowerCase();
        const terms = q.split(/\s+/).filter(Boolean);
        const limit = Math.max(1, Math.min(50, opts?.limit ?? 15));
        const pool = opts?.namespace
          ? ((await describeNamespace(opts.namespace)) as Array<{
              namespace: string;
              name: string;
              description: string;
              call?: string;
            }>)
          : await ALL_TOOLS();
        const list = Array.isArray(pool) ? pool : [];
        if (terms.length === 0) return list.slice(0, limit);
        return list
          .map((item) => {
            const hay = `${item.namespace} ${item.name} ${item.description}`.toLowerCase();
            let score = 0;
            for (const term of terms) {
              if (item.name.toLowerCase().includes(term)) score += 3;
              else if (hay.includes(term)) score += 1;
            }
            return { item, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit)
          .map((x) => x.item);
      };

      const describeTool = async (toolRef: string) => {
        const direct = baseByName.get(toolRef);
        if (direct) {
          return {
            namespace: direct.target === "t3_mcp" ? "t3" : "core",
            name: direct.name,
            description: direct.description,
            inputSchema: direct.inputSchema,
          };
        }
        const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(toolRef);
        if (mcpMatch?.[1] && mcpMatch[2]) {
          const resolved = deps.userMcp.resolveServerName(mcpMatch[1]);
          if (resolved) {
            const r = await listNamespaceToolsSafe(resolved);
            if (!r.ok && r.error) throw new Error(r.error);
            const hit = r.tools.find((t) => t.name === mcpMatch[2]);
            if (hit) return { namespace: resolved, ...hit };
          }
        }
        const dot = toolRef.indexOf(".");
        if (dot > 0) {
          const ns = toolRef.slice(0, dot);
          const tn = toolRef.slice(dot + 1);
          const resolved = deps.userMcp.resolveServerName(ns);
          if (resolved) {
            const r = await listNamespaceToolsSafe(resolved);
            if (!r.ok && r.error) throw new Error(r.error);
            const hit = r.tools.find((t) => t.name === tn);
            if (hit) return { namespace: resolved, ...hit };
          }
        }
        // Fallback: scan configured MCP servers for bare tool name.
        for (const cfg of deps.userMcp.getConfigs()) {
          const r = await listNamespaceToolsSafe(cfg.name);
          const hit = r.tools.find((t) => t.name === toolRef);
          if (hit) return { namespace: cfg.name, ...hit };
        }
        throw new Error(`Tool '${toolRef}' not found`);
      };

      const textHelper = (val: unknown): string => {
        if (typeof val === "string") return val;
        if (val && typeof val === "object" && "content" in val && Array.isArray((val as { content: unknown }).content)) {
          return ((val as { content: Array<{ type?: string; text?: string }> }).content)
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text!)
            .join("\n");
        }
        return formatAny(val);
      };

      const imageHelper = (pathOrBase64: string, mimeType?: string): string => {
        if (!pathOrBase64) throw new Error("image() requires a file path or base64 data");
        let b64 = pathOrBase64;
        let mime = mimeType ?? "image/png";
        let fromFile = false;
        if (pathOrBase64.startsWith("data:")) {
          const m = /^data:([^;]+);base64,(.+)$/s.exec(pathOrBase64);
          if (!m?.[1] || !m[2]) {
            throw new Error("image() received malformed data URI (expected data:<mime>;base64,<data>)");
          }
          mime = m[1];
          b64 = m[2];
        } else if (!pathOrBase64.includes("\n") && pathOrBase64.length < 1024) {
          const maybePath = resolveFsPath(pathOrBase64, ctx.cwd);
          let fileExists = false;
          try {
            fileExists = existsSync(maybePath);
          } catch {
            fileExists = false;
          }
          if (fileExists) {
            assertPathAllowed(maybePath, ctx.cwd, deps.allowlist);
            const st = statSync(maybePath);
            if (!st.isFile()) {
              throw new Error(`Image path is not a file: ${pathOrBase64}`);
            }
            if (st.size > MAX_IMAGE_FILE_BYTES) {
              throw new Error(`Image file exceeds ${MAX_IMAGE_FILE_BYTES / (1024 * 1024)}MB limit: ${pathOrBase64}`);
            }
            b64 = readFileSync(maybePath).toString("base64");
            mime = mimeType ?? mimeForFile(maybePath, "image/png");
            fromFile = true;
          } else if (
            /^(?:\/|\.\.?\/|~\/)/.test(pathOrBase64) ||
            /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(pathOrBase64)
          ) {
            throw new Error(`Image file not found: ${pathOrBase64}`);
          }
        }
        if (!fromFile) {
          const trimmed = b64.trim();
          if (!trimmed || !/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) {
            throw new Error("image() expects a valid file path, data URI, or base64 string");
          }
          b64 = trimmed;
        }
        collectedImages.push({ data: b64, mimeType: mime });
        return `[queued image: ${mime}]`;
      };

      const sandboxConsole = Object.assign(Object.create(null) as Record<string, (...a: unknown[]) => void>, {
        log: (...a: unknown[]) => appendLog(a.map(formatAny).join(" ")),
        info: (...a: unknown[]) => appendLog(a.map(formatAny).join(" ")),
        warn: (...a: unknown[]) => appendLog("[warn] " + a.map(formatAny).join(" ")),
        error: (...a: unknown[]) => appendLog("[error] " + a.map(formatAny).join(" ")),
      });

      let finished = false;
      const activeScriptTimers = new Set<ReturnType<typeof setTimeout>>();
      const trackedSetTimeout = (fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
        if (finished) return 0 as unknown as ReturnType<typeof setTimeout>;
        const t = setTimeout(() => {
          activeScriptTimers.delete(t);
          if (!finished) {
            Promise.resolve()
              .then(() => fn(...rest))
              .catch((err) => {
                sandboxConsole.error(err instanceof Error ? err.message : String(err));
              });
          }
        }, ms);
        activeScriptTimers.add(t);
        return t;
      };
      const trackedClearTimeout = (t: ReturnType<typeof setTimeout>) => {
        activeScriptTimers.delete(t);
        clearTimeout(t);
      };

      const sandboxGlobals = Object.assign(Object.create(null) as Record<string, unknown>, {
        tools: toolsProxy,
        api,
        searchTools,
        describeTool,
        describeNamespace,
        ALL_TOOLS,
        listResources: (ns: string) => deps.userMcp.listResources(ns, 10_000, scriptAbort.signal),
        listResourceTemplates: (ns: string) => deps.userMcp.listResourceTemplates(ns, 10_000, scriptAbort.signal),
        readResource: (ns: string, uri: string) => deps.userMcp.readResource(ns, uri, 15_000, scriptAbort.signal),
        store: (key: string, value: unknown) => {
          const k = String(key);
          if (deps.sessionStore.has(k)) {
            deps.sessionStore.delete(k);
          } else if (deps.sessionStore.size >= MAX_SESSION_STORE_ENTRIES) {
            const oldestKey = deps.sessionStore.keys().next().value;
            if (oldestKey !== undefined) deps.sessionStore.delete(oldestKey);
          }
          deps.sessionStore.set(k, value);
          return value;
        },
        load: (key: string) => {
          const k = String(key);
          if (!deps.sessionStore.has(k)) return undefined;
          const value = deps.sessionStore.get(k);
          deps.sessionStore.delete(k);
          deps.sessionStore.set(k, value);
          return value;
        },
        text: textHelper,
        image: imageHelper,
        exit: (value?: unknown) => {
          throw new ExitSignal(value);
        },
        console: sandboxConsole,
        setTimeout: trackedSetTimeout,
        clearTimeout: trackedClearTimeout,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        Buffer,
      });
      const vm = await loadVm();
      const sandbox = vm.createContext(sandboxGlobals);

      const wrapped = `(async () => {\n${code}\n})()`;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      try {
        const script = new vm.Script(wrapped, { filename: "codemode.js" });
        const runPromise = Promise.resolve(script.runInContext(sandbox, { timeout: Math.min(timeoutMs, 10_000) }));
        // Swallow any late rejection if timeout/abort settles the outer promise first.
        runPromise.catch(() => {});

        const resultValue = await new Promise<unknown>((resolve, reject) => {
          timer = setTimeout(() => {
            scriptAbort.abort(new Error(`codemode timed out after ${timeoutMs}ms`));
            reject(new Error(`codemode timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          if (ctx.signal) {
            if (ctx.signal.aborted) {
              scriptAbort.abort(ctx.signal.reason);
              reject(new Error("codemode aborted"));
              return;
            }
            onAbort = () => {
              scriptAbort.abort(ctx.signal?.reason);
              reject(new Error("codemode aborted"));
            };
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          }
          runPromise.then(resolve, (err) => {
            if (err instanceof ExitSignal) resolve(err.value);
            else reject(err);
          });
        });

        const parts: string[] = [];
        if (logs.length > 0) {
          parts.push(logs.join("\n"));
        }
        if (resultValue !== undefined) {
          parts.push(typeof resultValue === "string" ? resultValue : formatAny(resultValue));
        }
        if (collectedImages.omitted > 0) {
          parts.push(`[note: ${collectedImages.omitted} additional image(s) omitted; max ${MAX_COLLECTED_IMAGES} per codemode call]`);
        }
        let body = redactSecrets(parts.join("\n\n").trim() || "(ok — no return value)");
        if (body.length > MAX_OUTPUT_CHARS) {
          body = `${body.slice(0, MAX_OUTPUT_CHARS)}\n...[codemode output truncated at ${MAX_OUTPUT_CHARS} chars]`;
        }
        const content: McpContentBlock[] = [{ type: "text", text: body }];
        for (const img of collectedImages.items) {
          content.push({ type: "image", data: img.data, mimeType: img.mimeType });
        }
        return { content, isError: false };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const logPrefix = logs.length > 0 ? `Logs before error:\n${logs.join("\n")}\n\n` : "";
        return textResult(redactSecrets(`${logPrefix}codemode error: ${msg}`), true);
      } finally {
        finished = true;
        if (!scriptAbort.signal.aborted) scriptAbort.abort();
        if (timer) clearTimeout(timer);
        for (const t of activeScriptTimers) clearTimeout(t);
        activeScriptTimers.clear();
        if (onAbort && ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
