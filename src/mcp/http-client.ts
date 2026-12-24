import { logStderr } from "../config.ts";

export interface StreamableHttpClientOptions {
  url: string;
  headers?: Record<string, string>;
  clientName?: string;
  clientVersion?: string;
  protocolVersion?: string;
  logTag?: string;
}

interface JsonRpcEnvelope<T = unknown> {
  jsonrpc?: string;
  id?: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Parses an SSE (`text/event-stream`) response body per Streamable HTTP MCP spec:
 * splits on blank lines, ignores non-`message` events, joins multi-line `data:` fields
 * with `\n`, and selects the JSON-RPC envelope matching `expectedId` (falling back to
 * the last JSON-RPC envelope when the server omits `id`).
 */
export function parseSseJsonRpcResponse<T>(text: string, expectedId: number | string): JsonRpcEnvelope<T> {
  const blocks = text.split(/\r?\n\r?\n/);
  let fallback: JsonRpcEnvelope<T> | null = null;
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventType = "message";
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(":")) continue; // SSE comment
      const colonIdx = rawLine.indexOf(":");
      if (colonIdx === -1) continue;
      const field = rawLine.slice(0, colonIdx).trim();
      let value = rawLine.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") {
        eventType = value.trim() || "message";
      } else if (field === "data") {
        dataLines.push(value);
      }
    }
    if (eventType !== "message" || dataLines.length === 0) continue;
    const rawData = dataLines.join("\n").trim();
    if (!rawData) continue;
    let parsed: JsonRpcEnvelope<T>;
    try {
      parsed = JSON.parse(rawData) as JsonRpcEnvelope<T>;
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object") {
      if (
        parsed.id === expectedId ||
        (parsed.id !== undefined && parsed.id !== null && String(parsed.id) === String(expectedId))
      ) {
        return parsed;
      }
      if ((parsed.id === undefined || parsed.id === null) && ("result" in parsed || "error" in parsed)) {
        fallback = parsed;
      }
    }
  }
  if (fallback) return fallback;
  throw new Error("Empty or unparseable SSE response from MCP endpoint");
}

const MCP_SESSION_EXPIRED_RE =
  /\b(?:unknown|invalid|expired|missing)\s+mcp\s+session|session\s+(?:not found|expired)/i;

const IDEMPOTENT_RETRY_METHODS = new Set([
  "initialize",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);

function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNRESET|ECONNREFUSED|socket|fetch failed|connection reset/i.test(msg);
}

export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

function combineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

/**
 * Shared Streamable HTTP MCP client (2025-06-18 / 2025-11-25) with:
 * - single-flight `initPromise` lock + monotonic `generation` guard
 * - full SSE event-block parser matching JSON-RPC `id`
 * - negotiated `protocolVersion` capture from both response body and header
 * - `AbortSignal` + timeout propagation
 * - single automatic re-init on expired session (404 / session error), never on 401/403
 */
export class StreamableHttpMcpClient {
  readonly url: string;
  private readonly staticHeaders: Record<string, string>;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly logTag: string;
  private nextId = 1;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private generation = 0;
  private sessionId: string | null = null;
  private protocolVersion: string;
  private disposed = false;

  constructor(opts: StreamableHttpClientOptions) {
    this.url = opts.url;
    const normalized: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      const lower = k.toLowerCase();
      if (lower === "mcp-session-id" || lower === "mcp-protocol-version") continue;
      normalized[lower] = v;
    }
    this.staticHeaders = normalized;
    this.clientName = opts.clientName ?? "gemini-web-acp";
    this.clientVersion = opts.clientVersion ?? "2.0.0";
    this.protocolVersion = opts.protocolVersion ?? "2025-06-18";
    this.logTag = opts.logTag ?? "mcp-http-client";
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.staticHeaders,
    };
    if (this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
    }
    if (this.initialized || this.sessionId) {
      h["mcp-protocol-version"] = this.protocolVersion;
    }
    return h;
  }

  private resetSession(expectedGen: number): void {
    if (this.generation !== expectedGen) return;
    this.generation += 1;
    this.initialized = false;
    this.initPromise = null;
    this.sessionId = null;
  }

  private async rawRpc<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
    retried = false,
  ): Promise<T> {
    if (this.disposed) {
      throw new Error(`MCP HTTP client (${this.url}) is disposed`);
    }
    const id = this.nextId++;
    const gen = this.generation;
    const hadSession = this.sessionId !== null;
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }),
        signal: combineSignal(timeoutMs, signal),
      });
    } catch (err) {
      if (!retried && !signal?.aborted && IDEMPOTENT_RETRY_METHODS.has(method) && isTransientNetworkError(err)) {
        logStderr(this.logTag, `Transient network error on ${method}; retrying once`);
        await Bun.sleep(150);
        if (signal?.aborted) throw err;
        return this.rawRpc<T>(method, params, timeoutMs, signal, true);
      }
      throw err;
    }

    if (this.generation === gen) {
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      const pver = res.headers.get("mcp-protocol-version");
      if (pver) this.protocolVersion = pver;
    }

    if (!res.ok) {
      const errBody = await res.text();
      if (res.status === 401 || res.status === 403) {
        throw new Error(`MCP authentication failed (HTTP ${res.status}): ${errBody.slice(0, 300)}`);
      }
      if (!retried && !signal?.aborted && IDEMPOTENT_RETRY_METHODS.has(method) && isTransientStatus(res.status)) {
        logStderr(this.logTag, `Transient HTTP ${res.status} on ${method}; retrying once`);
        await Bun.sleep(150);
        if (signal?.aborted) {
          throw new Error(`MCP HTTP ${res.status}: aborted during retry`);
        }
        return this.rawRpc<T>(method, params, timeoutMs, signal, true);
      }
      const sessionExpired =
        hadSession &&
        (res.status === 404 || (method !== "tools/call" && MCP_SESSION_EXPIRED_RE.test(errBody)));
      if (!retried && method !== "initialize" && sessionExpired) {
        logStderr(this.logTag, `MCP session expired (${res.status}); re-initializing`);
        this.resetSession(gen);
        await this.ensureInitialized(Math.min(timeoutMs, 10_000), signal);
        return this.rawRpc<T>(method, params, timeoutMs, signal, true);
      }
      throw new Error(`MCP HTTP ${res.status}: ${errBody.slice(0, 300)}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();
    let payload: JsonRpcEnvelope<T>;
    if (contentType.includes("text/event-stream")) {
      payload = parseSseJsonRpcResponse<T>(text, id);
    } else {
      try {
        payload = JSON.parse(text) as JsonRpcEnvelope<T>;
      } catch (err) {
        throw new Error(`Invalid JSON from MCP endpoint (${this.url}): ${String(err)} — body: ${text.slice(0, 200)}`);
      }
    }

    if (payload.error) {
      if (
        !retried &&
        method !== "initialize" &&
        method !== "tools/call" &&
        hadSession &&
        MCP_SESSION_EXPIRED_RE.test(payload.error.message)
      ) {
        logStderr(this.logTag, `MCP session error (${payload.error.message}); re-initializing`);
        this.resetSession(gen);
        await this.ensureInitialized(Math.min(timeoutMs, 10_000), signal);
        return this.rawRpc<T>(method, params, timeoutMs, signal, true);
      }
      throw new Error(`MCP error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result as T;
  }

  async ensureInitialized(timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      throw new Error(`MCP HTTP client (${this.url}) is disposed`);
    }
    if (this.initialized) return;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    if (this.initPromise) return raceWithSignal(this.initPromise, signal);
    const gen = this.generation;
    const promise = (async () => {
      const result = await this.rawRpc<{ protocolVersion?: string }>(
        "initialize",
        {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: this.clientName, version: this.clientVersion },
        },
        timeoutMs,
      );
      if (result && typeof result.protocolVersion === "string" && result.protocolVersion) {
        this.protocolVersion = result.protocolVersion;
      }
      if (this.disposed || this.generation !== gen) {
        throw new Error(
          this.disposed
            ? `MCP HTTP client (${this.url}) is disposed`
            : `MCP HTTP client (${this.url}) session reset during initialization`,
        );
      }
      await fetch(this.url, {
        method: "POST",
        headers: { ...this.buildHeaders(), "mcp-protocol-version": this.protocolVersion },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, 3_000)),
      }).catch(() => {});
      if (this.disposed || this.generation !== gen) {
        throw new Error(
          this.disposed
            ? `MCP HTTP client (${this.url}) is disposed`
            : `MCP HTTP client (${this.url}) session reset during initialization`,
        );
      }
      this.initialized = true;
    })().finally(() => {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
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
    await this.ensureInitialized(Math.min(timeoutMs, 10_000), signal);
    return this.rawRpc<T>(method, params, timeoutMs, signal);
  }

  dispose(): void {
    this.disposed = true;
    const activeSid = this.sessionId;
    const deleteHeaders = activeSid ? this.buildHeaders() : null;
    this.generation += 1;
    this.initialized = false;
    this.initPromise = null;
    this.sessionId = null;
    if (activeSid && deleteHeaders) {
      void fetch(this.url, {
        method: "DELETE",
        headers: deleteHeaders,
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
  }
}
