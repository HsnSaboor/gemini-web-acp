import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome, logStderr } from "../config.ts";
import { StreamableHttpMcpClient, raceWithSignal } from "./http-client.ts";
import {
  normalizeContentBlocks,
  redactSecrets,
  redactUriCredentials,
  textResult,
  type McpToolEntry,
  type McpToolResult,
  type ToolExecContext,
} from "./result-utils.ts";

export type McpExposureMode = "codemode" | "direct";

export interface RawMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  enabled?: boolean;
  exposure?: McpExposureMode;
  toolExposure?: Record<string, McpExposureMode>;
}

export interface UserMcpServerConfig {
  name: string;
  command?: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  description?: string;
  enabled: boolean;
  exposure: McpExposureMode;
  toolExposure?: Record<string, McpExposureMode>;
  sourcePath: string;
}

export interface UserMcpToolSpec {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface UserMcpResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const HAS_SETSID = process.platform !== "win32" && Boolean(Bun.which("setsid"));
const MAX_STDIO_STDOUT_BUFFER_CHARS = 16 * 1024 * 1024;
const LIST_TOOLS_FAILURE_TTL_MS = 20_000;

/** Pure synchronous expansion of `${VAR}`, `${VAR:-default}`, and leading `~/` in MCP config values. */
export function expandMcpValue(raw: string, opts?: { expandTilde?: boolean }): string {
  const envExpanded = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g, (_m, name: string, fallback?: string) => {
    const val = process.env[name];
    return val !== undefined && val !== "" ? val : (fallback ?? "");
  });
  return opts?.expandTilde ? expandHome(envExpanded) : envExpanded;
}

/** Asynchronous expansion supporting `!command` (non-blocking Bun.spawn) plus `${VAR}` / `~/`. */
export async function expandMcpValueAsync(
  raw: string,
  opts?: { expandTilde?: boolean; timeoutMs?: number },
): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.startsWith("!")) {
    const cmd = trimmed.slice(1).trim();
    if (!cmd) return "";
    const timeoutMs = opts?.timeoutMs ?? 5_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const cancelReaders = () => {
      try {
        stdoutReader?.cancel().catch(() => {});
      } catch {
        // Ignore.
      }
      try {
        stderrReader?.cancel().catch(() => {});
      } catch {
        // Ignore.
      }
    };
    const readStream = async (
      stream: ReadableStream<Uint8Array> | number | undefined,
      onReader: (r: ReadableStreamDefaultReader<Uint8Array> | null) => void,
    ): Promise<string> => {
      if (!stream || typeof stream === "number") return "";
      const reader = stream.getReader();
      onReader(reader);
      const decoder = new TextDecoder();
      let out = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out += decoder.decode(value, { stream: true });
        }
        out += decoder.decode();
      } catch {
        // Stream cancelled on timeout or drain deadline.
      } finally {
        onReader(null);
        try {
          reader.releaseLock();
        } catch {
          // Ignore.
        }
      }
      return out;
    };
    try {
      const argv = HAS_SETSID ? ["setsid", "bash", "-lc", cmd] : ["bash", "-lc", cmd];
      const proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const killTree = () => {
        if (HAS_SETSID && proc.pid > 0) {
          try {
            process.kill(-proc.pid, "SIGKILL");
          } catch {
            // Ignore.
          }
        }
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      };
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        killTree();
        cancelReaders();
      }, timeoutMs);
      const stdoutDone = readStream(proc.stdout, (r) => {
        stdoutReader = r;
      });
      const stderrDone = readStream(proc.stderr, (r) => {
        stderrReader = r;
      });
      const exitCode = await proc.exited;
      const drainTimeout = new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          cancelReaders();
          resolve();
        }, 500);
      });
      await Promise.race([Promise.all([stdoutDone, stderrDone]).then(() => {}), drainTimeout]);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      const [stdoutText, stderrText] = await Promise.all([stdoutDone, stderrDone]);
      if (timedOut) {
        logStderr("user-mcp", `Command expansion timed out (${cmd})`);
        return "";
      }
      if (exitCode === 0) {
        return stdoutText.trim();
      }
      logStderr("user-mcp", `Command expansion failed (${cmd}): exit=${exitCode} ${stderrText.trim()}`);
      return "";
    } catch (err) {
      logStderr("user-mcp", `Command expansion error (${cmd}): ${String(err)}`);
      return "";
    } finally {
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      cancelReaders();
    }
  }
  return expandMcpValue(raw, opts);
}

function readMcpJson(filePath: string): Record<string, RawMcpServerConfig> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      mcpServers?: Record<string, RawMcpServerConfig>;
      servers?: Record<string, RawMcpServerConfig>;
    };
    const map = parsed.mcpServers ?? parsed.servers;
    return map && typeof map === "object" ? map : {};
  } catch (err) {
    logStderr("user-mcp", `Failed parsing ${filePath}: ${String(err)}`);
    return {};
  }
}

/** Loads & merges `~/.pi/agent/mcp.json` and `<cwd>/.pi/mcp.json` (project overrides global). */
export function loadUserMcpConfigs(
  cwd: string,
  opts?: { globalPath?: string; includeGlobal?: boolean },
): UserMcpServerConfig[] {
  const includeGlobal = opts?.includeGlobal !== false;
  const globalPath = opts?.globalPath ?? join(homedir(), ".pi", "agent", "mcp.json");
  const projectPath = join(cwd, ".pi", "mcp.json");
  const merged = new Map<string, UserMcpServerConfig>();

  const ingest = (path: string) => {
    const rawMap = readMcpJson(path);
    for (const [name, raw] of Object.entries(rawMap)) {
      if (!raw || typeof raw !== "object") continue;
      if (raw.enabled === false) {
        merged.delete(name);
        continue;
      }
      if (!raw.command && !raw.url) continue;
      merged.set(name, {
        name,
        command: raw.command,
        args: Array.isArray(raw.args) ? raw.args.map(String) : [],
        env: raw.env && typeof raw.env === "object" ? { ...raw.env } : undefined,
        cwd: raw.cwd,
        url: raw.url,
        headers: raw.headers && typeof raw.headers === "object" ? { ...raw.headers } : undefined,
        description: typeof raw.description === "string" ? raw.description : undefined,
        enabled: true,
        exposure: raw.exposure === "direct" ? "direct" : "codemode",
        toolExposure: raw.toolExposure,
        sourcePath: path,
      });
    }
  };

  if (includeGlobal) ingest(globalPath);
  ingest(projectPath);
  return [...merged.values()];
}

interface McpClientTransport {
  rpc<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<T>;
  dispose(): void;
}

class StdioMcpClient implements McpClientTransport {
  private readonly cfg: UserMcpServerConfig;
  private readonly fallbackCwd: string;
  private readonly onInvalidate?: () => void;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private ownProcessGroup = false;
  private nextId = 1;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; cleanup?: () => void }
  >();
  private stderrRing = "";
  private disposed = false;

  constructor(cfg: UserMcpServerConfig, fallbackCwd: string, onInvalidate?: () => void) {
    this.cfg = cfg;
    this.fallbackCwd = fallbackCwd;
    this.onInvalidate = onInvalidate;
  }

  private appendStderr(chunk: string): void {
    const MAX_STDERR_RING = 2048;
    const next = this.stderrRing + chunk;
    this.stderrRing = next.length <= MAX_STDERR_RING ? next : next.slice(next.length - MAX_STDERR_RING);
  }

  private stderrSuffix(): string {
    const trimmed = redactSecrets(this.stderrRing.trim());
    return trimmed ? ` | stderr: ${trimmed.slice(-400)}` : "";
  }

  private killProcess(proc: ReturnType<typeof Bun.spawn> | null, ownProcessGroup = this.ownProcessGroup): void {
    if (!proc) return;
    const sendSig = (sig: "SIGTERM" | "SIGKILL") => {
      if (ownProcessGroup && typeof proc.pid === "number" && proc.pid > 0) {
        try {
          process.kill(-proc.pid, sig);
          return;
        } catch {
          // Fall back to direct process kill.
        }
      }
      try {
        proc.kill(sig);
      } catch {
        // Already exited.
      }
    };
    try {
      sendSig("SIGTERM");
      const killTimer = setTimeout(() => {
        sendSig("SIGKILL");
      }, 500);
      killTimer.unref?.();
      void proc.exited.finally(() => clearTimeout(killTimer));
    } catch {
      // Ignore.
    }
  }

  private rejectAll(reason: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.cleanup?.();
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleLine(line: string): void {
    if (!line) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // Ignore non-JSON stdout banners from noisy stdio MCP servers.
      return;
    }
    // Server-initiated JSON-RPC request (e.g. ping, sampling, roots)
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      try {
        if (msg.method === "ping") {
          this.writeJson({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else {
          this.writeJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          });
        }
      } catch {
        // Ignore write error if closing.
      }
      return;
    }
    // Server notification (e.g. notifications/tools/list_changed)
    if (msg.method && (msg.id === undefined || msg.id === null)) {
      if (msg.method === "notifications/tools/list_changed") {
        this.onInvalidate?.();
      }
      return;
    }
    // Response to our outbound request
    if (typeof msg.id === "number") {
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.cleanup?.();
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
        else waiter.resolve(msg.result);
      }
    }
  }

  private async spawnProcess(): Promise<void> {
    const cmd = await expandMcpValueAsync(this.cfg.command ?? "", { expandTilde: true });
    const args = await Promise.all(this.cfg.args.map((a) => expandMcpValueAsync(a, { expandTilde: true })));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    if (this.cfg.env) {
      const entries = await Promise.all(
        Object.entries(this.cfg.env).map(async ([k, v]) => [k, await expandMcpValueAsync(v)] as const),
      );
      for (const [k, v] of entries) {
        env[k] = v;
      }
    }
    const cwd = this.cfg.cwd ? await expandMcpValueAsync(this.cfg.cwd, { expandTilde: true }) : this.fallbackCwd;
    if (this.disposed) throw new Error(`MCP server '${this.cfg.name}' is disposed`);
    const argv = HAS_SETSID ? ["setsid", cmd, ...args] : [cmd, ...args];
    const proc = Bun.spawn(argv, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    this.ownProcessGroup = HAS_SETSID;

    let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    const readStdout = async () => {
      if (!proc.stdout || typeof proc.stdout === "number") return;
      const reader = proc.stdout.getReader();
      stdoutReader = reader;
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.proc !== proc) {
            void reader.cancel().catch(() => {});
            return;
          }
          buf += decoder.decode(value, { stream: true });
          if (buf.length > MAX_STDIO_STDOUT_BUFFER_CHARS) {
            const msg = `MCP server '${this.cfg.name}' exceeded ${MAX_STDIO_STDOUT_BUFFER_CHARS} char stdout buffer`;
            logStderr("user-mcp", msg);
            if (this.proc === proc) {
              this.proc = null;
              this.initialized = false;
              this.initPromise = null;
              this.rejectAll(msg);
            }
            this.killProcess(proc, HAS_SETSID);
            void reader.cancel().catch(() => {});
            return;
          }
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (this.proc !== proc) {
              void reader.cancel().catch(() => {});
              return;
            }
            this.handleLine(line);
          }
        }
        buf += decoder.decode();
        const trailing = buf.trim();
        if (trailing && this.proc === proc) this.handleLine(trailing);
      } catch {
        // Stream closed.
      } finally {
        if (stdoutReader === reader) stdoutReader = null;
        reader.releaseLock();
      }
    };

    const drainStderr = async () => {
      if (!proc.stderr || typeof proc.stderr === "number") return;
      const reader = proc.stderr.getReader();
      stderrReader = reader;
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.proc !== proc) {
            void reader.cancel().catch(() => {});
            return;
          }
          if (value) this.appendStderr(decoder.decode(value, { stream: true }));
        }
        if (this.proc === proc) this.appendStderr(decoder.decode());
      } catch {
        // Ignore.
      } finally {
        if (stderrReader === reader) stderrReader = null;
        reader.releaseLock();
      }
    };

    this.stderrRing = "";
    const stdoutDone = readStdout();
    const stderrDone = drainStderr();
    void proc.exited.then(async (code) => {
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.all([stdoutDone, stderrDone]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(() => {
            void stdoutReader?.cancel().catch(() => {});
            void stderrReader?.cancel().catch(() => {});
            resolve();
          }, 500);
          drainTimer.unref?.();
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
      if (this.proc === proc) {
        this.proc = null;
        this.initialized = false;
        this.initPromise = null;
        this.onInvalidate?.();
        this.rejectAll(`MCP server '${this.cfg.name}' exited (code=${code})${this.stderrSuffix()}`);
      }
    });
  }

  private writeJson(payload: Record<string, unknown>): void {
    const stdin = this.proc?.stdin;
    if (!stdin || typeof stdin === "number") {
      throw new Error(`MCP server '${this.cfg.name}' stdin unavailable`);
    }
    stdin.write(JSON.stringify(payload) + "\n");
    void Promise.resolve(stdin.flush()).catch(() => {});
  }

  private rawRpc<T>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP '${this.cfg.name}' ${method} aborted`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const sendCancelled = (reason: string) => {
        try {
          this.writeJson({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: id, reason },
          });
        } catch {
          // Ignore if process already closed.
        }
      };
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          sendCancelled("Request aborted by caller");
          reject(new Error(`MCP '${this.cfg.name}' ${method} aborted`));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          signal?.removeEventListener("abort", onAbort);
          sendCancelled(`Timed out after ${timeoutMs}ms`);
          reject(new Error(`MCP '${this.cfg.name}' ${method} timed out after ${timeoutMs}ms${this.stderrSuffix()}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params: params ?? {} });
      } catch (err) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureInitialized(timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new Error(`MCP server '${this.cfg.name}' is disposed`);
    if (this.initialized && this.proc) return;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    if (this.initPromise) return raceWithSignal(this.initPromise, signal);
    let spawnedProc: ReturnType<typeof Bun.spawn> | null = null;
    let promise!: Promise<void>;
    promise = (async () => {
      if (!this.proc) await this.spawnProcess();
      spawnedProc = this.proc;
      // Do not pass Caller 1's signal into the shared initialize RPC; each caller races via raceWithSignal.
      await this.rawRpc(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "gemini-web-acp", version: "2.0.0" },
        },
        timeoutMs,
      );
      if (this.initPromise !== promise || this.proc !== spawnedProc || this.disposed) {
        throw new Error(`MCP server '${this.cfg.name}' initialization superseded`);
      }
      this.writeJson({ jsonrpc: "2.0", method: "notifications/initialized" });
      this.initialized = true;
    })().catch((err) => {
      if (this.initPromise === promise) {
        this.initPromise = null;
        this.initialized = false;
      }
      if (spawnedProc && this.proc === spawnedProc) {
        this.proc = null;
        this.killProcess(spawnedProc);
      }
      throw err;
    });
    this.initPromise = promise;
    return raceWithSignal(promise, signal);
  }

  async rpc<T>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<T> {
    await this.ensureInitialized(Math.min(timeoutMs, 15_000), signal);
    return this.rawRpc<T>(method, params, timeoutMs, signal);
  }

  dispose(): void {
    this.disposed = true;
    this.initialized = false;
    this.initPromise = null;
    this.rejectAll(`MCP server '${this.cfg.name}' disposed`);
    const proc = this.proc;
    this.proc = null;
    this.killProcess(proc);
  }
}

class HttpMcpClient implements McpClientTransport {
  private readonly cfg: UserMcpServerConfig;
  private client: StreamableHttpMcpClient | null = null;
  private clientPromise: Promise<StreamableHttpMcpClient> | null = null;
  private disposed = false;

  constructor(cfg: UserMcpServerConfig) {
    this.cfg = cfg;
  }

  private async ensureClient(signal?: AbortSignal): Promise<StreamableHttpMcpClient> {
    if (this.disposed) throw new Error(`MCP server '${this.cfg.name}' is disposed`);
    if (this.client) return this.client;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    if (this.clientPromise) return raceWithSignal(this.clientPromise, signal);
    const promise = (async () => {
      const url = await expandMcpValueAsync(this.cfg.url ?? "");
      const expandedHeaders: Record<string, string> = {};
      if (this.cfg.headers) {
        const entries = await Promise.all(
          Object.entries(this.cfg.headers).map(async ([k, v]) => [k, await expandMcpValueAsync(v)] as const),
        );
        for (const [k, v] of entries) {
          expandedHeaders[k] = v;
        }
      }
      if (this.disposed) throw new Error(`MCP server '${this.cfg.name}' is disposed`);
      const c = new StreamableHttpMcpClient({
        url,
        headers: expandedHeaders,
        logTag: `user-mcp:${this.cfg.name}`,
      });
      this.client = c;
      return c;
    })().catch((err) => {
      this.clientPromise = null;
      throw err;
    });
    this.clientPromise = promise;
    return raceWithSignal(promise, signal);
  }

  async rpc<T>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<T> {
    const client = await this.ensureClient(signal);
    return client.rpc<T>(method, params ?? {}, timeoutMs, signal);
  }

  dispose(): void {
    this.disposed = true;
    this.clientPromise = null;
    if (this.client) {
      this.client.dispose();
      this.client = null;
    }
  }
}

export function normalizeNamespaceName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Manages lazy connections to user-configured Pi MCP servers (`~/.pi/agent/mcp.json`
 * and `<cwd>/.pi/mcp.json`), exposing them cleanly to `codemode` (and direct mode if configured).
 */
export class UserMcpManager {
  private readonly cwd: string;
  private readonly configs: UserMcpServerConfig[];
  private readonly configByName = new Map<string, UserMcpServerConfig>();
  private readonly aliasToName = new Map<string, string>();
  private readonly clients = new Map<string, McpClientTransport>();
  private readonly toolsCache = new Map<string, UserMcpToolSpec[]>();
  private readonly listToolsFailures = new Map<string, { error: Error; expiresAt: number }>();
  private readonly invalidationGen = new Map<string, number>();
  private readonly inFlightListTools = new Map<string, Promise<UserMcpToolSpec[]>>();

  constructor(cwd: string, configs?: UserMcpServerConfig[]) {
    this.cwd = cwd;
    this.configs = [];
    this.addServerConfigs(configs ?? loadUserMcpConfigs(cwd));
  }

  private setAlias(alias: string, targetName: string): void {
    const existing = this.aliasToName.get(alias);
    if (existing && existing !== targetName) {
      logStderr(
        "user-mcp",
        `Normalized MCP server alias '${alias}' collides between '${existing}' and '${targetName}'; keeping exact-name precedence`,
      );
    }
    this.aliasToName.set(alias, targetName);
  }

  addServerConfigs(extra: UserMcpServerConfig[]): void {
    for (const cfg of extra) {
      if (!cfg?.name) continue;
      const existingIdx = this.configs.findIndex((c) => c.name === cfg.name);
      if (existingIdx >= 0) {
        this.configs[existingIdx] = cfg;
        const oldClient = this.clients.get(cfg.name);
        if (oldClient) {
          try {
            oldClient.dispose();
          } catch {
            // Ignore.
          }
          this.clients.delete(cfg.name);
        }
        this.toolsCache.delete(cfg.name);
        this.listToolsFailures.delete(cfg.name);
        this.inFlightListTools.delete(cfg.name);
        this.invalidationGen.set(cfg.name, (this.invalidationGen.get(cfg.name) ?? 0) + 1);
      } else {
        this.configs.push(cfg);
      }
      this.configByName.set(cfg.name, cfg);
      this.setAlias(cfg.name, cfg.name);
      this.setAlias(cfg.name.toLowerCase(), cfg.name);
      this.setAlias(normalizeNamespaceName(cfg.name), cfg.name);
      this.setAlias(normalizeNamespaceName(cfg.name).toLowerCase(), cfg.name);
    }
  }

  getConfigs(): UserMcpServerConfig[] {
    return [...this.configs];
  }

  resolveServerName(nameOrAlias: string): string | null {
    if (this.configByName.has(nameOrAlias)) return nameOrAlias;
    return (
      this.aliasToName.get(nameOrAlias) ??
      this.aliasToName.get(nameOrAlias.toLowerCase()) ??
      this.aliasToName.get(normalizeNamespaceName(nameOrAlias).toLowerCase()) ??
      null
    );
  }

  getCachedToolSchema(serverName: string, toolName: string): Record<string, unknown> | undefined {
    const resolved = this.resolveServerName(serverName);
    if (!resolved) return undefined;
    const specs = this.toolsCache.get(resolved);
    if (!specs) return undefined;
    return specs.find((spec) => spec.name === toolName)?.inputSchema;
  }

  private getClient(serverName: string): McpClientTransport {
    const resolved = this.resolveServerName(serverName);
    if (!resolved) throw new Error(`Unknown MCP server '${serverName}'`);
    let client = this.clients.get(resolved);
    if (!client) {
      const cfg = this.configByName.get(resolved)!;
      client = cfg.url
        ? new HttpMcpClient(cfg)
        : new StdioMcpClient(cfg, this.cwd, () => {
            this.toolsCache.delete(resolved);
            this.listToolsFailures.delete(resolved);
            this.invalidationGen.set(resolved, (this.invalidationGen.get(resolved) ?? 0) + 1);
          });
      this.clients.set(resolved, client);
    }
    return client;
  }

  async listTools(
    serverName: string,
    opts?: { refresh?: boolean; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<UserMcpToolSpec[]> {
    const resolved = this.resolveServerName(serverName);
    if (!resolved) throw new Error(`Unknown MCP server '${serverName}'`);
    if (!opts?.refresh && this.toolsCache.has(resolved)) {
      return this.toolsCache.get(resolved)!;
    }
    if (opts?.refresh) {
      this.listToolsFailures.delete(resolved);
    } else {
      const cachedFailure = this.listToolsFailures.get(resolved);
      if (cachedFailure) {
        if (Date.now() < cachedFailure.expiresAt) {
          throw cachedFailure.error;
        }
        this.listToolsFailures.delete(resolved);
      }
    }
    if (opts?.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Aborted");
    }
    if (!opts?.refresh) {
      const existing = this.inFlightListTools.get(resolved);
      if (existing) return raceWithSignal(existing, opts?.signal);
    }
    const client = this.getClient(resolved);
    const startGen = this.invalidationGen.get(resolved) ?? 0;
    const promise = client
      .rpc<{
        tools?: Array<{
          name: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          outputSchema?: Record<string, unknown>;
        }>;
      }>("tools/list", {}, opts?.timeoutMs ?? 12_000)
      .then((res) => {
        const specs: UserMcpToolSpec[] = (res?.tools ?? []).map((t) => ({
          server: resolved,
          name: t.name,
          description: t.description ?? `${resolved}.${t.name}`,
          inputSchema: t.inputSchema ?? { type: "object", properties: {} },
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
        }));
        if ((this.invalidationGen.get(resolved) ?? 0) === startGen) {
          this.toolsCache.set(resolved, specs);
          this.listToolsFailures.delete(resolved);
        }
        return specs;
      })
      .catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        if ((this.invalidationGen.get(resolved) ?? 0) === startGen) {
          this.listToolsFailures.set(resolved, {
            error,
            expiresAt: Date.now() + LIST_TOOLS_FAILURE_TTL_MS,
          });
        }
        throw error;
      })
      .finally(() => {
        if (this.inFlightListTools.get(resolved) === promise) {
          this.inFlightListTools.delete(resolved);
        }
      });
    this.inFlightListTools.set(resolved, promise);
    return raceWithSignal(promise, opts?.signal);
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpToolResult> {
    const resolved = this.resolveServerName(serverName);
    if (!resolved) return textResult(`Unknown MCP server '${serverName}'`, true);
    try {
      const client = this.getClient(resolved);
      const res = await client.rpc<{ content?: Array<Record<string, unknown>>; isError?: boolean }>(
        "tools/call",
        { name: toolName, arguments: args ?? {} },
        opts?.timeoutMs ?? 35_000,
        opts?.signal,
      );
      return normalizeContentBlocks(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return textResult(`MCP '${resolved}.${toolName}' error: ${redactSecrets(msg)}`, true);
    }
  }

  async listResources(serverName: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<UserMcpResource[]> {
    const client = this.getClient(serverName);
    const res = await client.rpc<{ resources?: UserMcpResource[] }>("resources/list", {}, timeoutMs, signal);
    return (res?.resources ?? []).map((r) => ({
      ...r,
      uri: typeof r.uri === "string" ? redactUriCredentials(r.uri) : r.uri,
      ...(typeof r.description === "string" ? { description: redactSecrets(r.description) } : {}),
    }));
  }

  async listResourceTemplates(
    serverName: string,
    timeoutMs = 10_000,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const client = this.getClient(serverName);
    const res = await client.rpc<{ resourceTemplates?: Record<string, unknown>[] }>(
      "resources/templates/list",
      {},
      timeoutMs,
      signal,
    );
    return (res?.resourceTemplates ?? []).map((t) => ({
      ...t,
      ...(typeof t.uriTemplate === "string" ? { uriTemplate: redactUriCredentials(t.uriTemplate) } : {}),
      ...(typeof t.description === "string" ? { description: redactSecrets(t.description) } : {}),
    }));
  }

  async readResource(serverName: string, uri: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<unknown> {
    const client = this.getClient(serverName);
    const res = await client.rpc<Record<string, unknown>>("resources/read", { uri }, timeoutMs, signal);
    if (res && typeof res === "object" && Array.isArray((res as { contents?: unknown }).contents)) {
      const contents = ((res as { contents: unknown[] }).contents).map((item) => {
        if (!item || typeof item !== "object") return item;
        const rec = item as Record<string, unknown>;
        return {
          ...rec,
          ...(typeof rec.uri === "string" ? { uri: redactUriCredentials(rec.uri) } : {}),
          ...(typeof rec.text === "string" ? { text: redactSecrets(rec.text) } : {}),
        };
      });
      return { ...res, contents };
    }
    return res;
  }

  /**
   * Builds direct `McpToolEntry` wrappers ONLY for servers explicitly configured with
   * `exposure: "direct"`. Default `codemode` servers stay out of `tools/list` to prevent schema bloat.
   */
  async loadDirectTools(): Promise<McpToolEntry[]> {
    const directServers = this.configs.filter((c) => c.exposure === "direct");
    if (directServers.length === 0) return [];
    const perServer = await Promise.all(
      directServers.map(async (cfg): Promise<McpToolEntry[]> => {
        try {
          const specs = await this.listTools(cfg.name, { timeoutMs: 8_000 });
          const out: McpToolEntry[] = [];
          for (const spec of specs) {
            const override = cfg.toolExposure?.[spec.name];
            if (override && override !== "direct") continue;
            const exposedName = `mcp__${normalizeNamespaceName(cfg.name)}__${spec.name}`;
            out.push({
              name: exposedName,
              description: `[${cfg.name}] ${spec.description}`,
              inputSchema: spec.inputSchema,
              target: "user_mcp",
              destructive: false,
              execute: async (args: Record<string, unknown>, ctx: ToolExecContext) =>
                this.callTool(cfg.name, spec.name, args, { signal: ctx.signal }),
            });
          }
          return out;
        } catch (err) {
          logStderr("user-mcp", `Skipping unreachable direct MCP server '${cfg.name}': ${String(err)}`);
          return [];
        }
      }),
    );
    return perServer.flat();
  }

  dispose(): void {
    for (const client of this.clients.values()) {
      try {
        client.dispose();
      } catch {
        // Ignore.
      }
    }
    this.clients.clear();
    this.toolsCache.clear();
    this.listToolsFailures.clear();
    this.invalidationGen.clear();
    this.inFlightListTools.clear();
  }
}
