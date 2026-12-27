import { combineTimeoutSignal } from "../abort-utils.ts";
import { logStderr } from "../config.ts";
import type { BootstrapCache, WizGlobalData } from "./bootstrap.ts";
import { computeMultiSapisidAuth, type GeminiHttpClient, type StoredCookie } from "./client.ts";
import { encodeJSPBBase64 } from "./jspb.ts";
import { buildModelExtensionHeader, CLIENT_ID, isTransientSocketError, patchCalibratedModelHeader } from "./rpc.ts";

export const CHANNEL_URL = "https://geminiweb-pa.clients6.google.com/v1/processSession";
export const CHANNEL_COMMITTED = "response_committed";
const CHANNEL_END_MESSAGE: unknown[] = [null, null, null, [1]];
const MAX_CONSECUTIVE_EMPTY_EOFS = 3;
export const DEFAULT_CHANNEL_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_CHANNEL_MAX_IDLE_TIMEOUTS = 2;
export const DEFAULT_CHANNEL_REQUEST_TIMEOUT_MS = 30_000;

export interface ChannelRecord {
  kind: "payload" | "end" | "bard_error" | "status_error";
  payload?: unknown[];
  bardCode?: number;
  error?: string;
  httpStatus?: number;
}

export interface ChannelFrameResult {
  items: Array<{ id: number; content: unknown }>;
  records: ChannelRecord[];
  rest: string;
  done: boolean;
  transportClose?: boolean;
}

function randomInt(max: number): number {
  return Math.floor(Math.random() * max);
}

function zx(): string {
  const limit = 2 ** 31;
  const mixed = Math.abs(((randomInt(limit) | 0) ^ (Date.now() & 0xffffffff)) | 0);
  return `${randomInt(limit).toString(36)}${mixed.toString(36)}`;
}

function commas(lines: string[]): string {
  return lines.map((line) => `\r\n${line}`).join("");
}

export function deepGet(value: unknown, path: number[]): unknown {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return undefined;
    cur = cur[index];
  }
  return cur;
}

export function jspbField(container: unknown, index: number): unknown {
  if (!Array.isArray(container) || container.length === 0) return undefined;
  const direct = container[index];
  if (direct !== null && direct !== undefined && !(Array.isArray(direct) && direct.length === 0)) {
    if (!(typeof direct === "object" && !Array.isArray(direct))) return direct;
  }
  const bundle = container[container.length - 1];
  if (bundle && typeof bundle === "object" && !Array.isArray(bundle)) {
    const value = (bundle as Record<string, unknown>)[String(index + 1)];
    if (value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)) {
      return value;
    }
  }
  return undefined;
}

export function jspbString(container: unknown, index: number): string | null {
  const value = jspbField(container, index);
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseChannelStatus(status: unknown): ChannelRecord {
  const bardCode = deepGet(status, [0, 0, 2, 0, 1, 0]);
  const code = deepGet(status, [0, 0, 0]);
  const message = deepGet(status, [0, 0, 1]);
  if (typeof bardCode === "number") {
    const rawDetail = (() => {
      try {
        return JSON.stringify(status).slice(0, 300);
      } catch {
        return "";
      }
    })();
    const detail = typeof message === "string" && message ? `${message} (${rawDetail})` : rawDetail;
    return { kind: "bard_error", bardCode, ...(detail ? { error: detail } : {}) };
  }
  if (code === 3) {
    return {
      kind: "status_error",
      httpStatus: 400,
      error: `processSession rejected the request (status 3): ${typeof message === "string" ? message : ""}`,
    };
  }
  if (code === 16) {
    return {
      kind: "status_error",
      httpStatus: 401,
      error: `processSession session is signed out (status 16): ${typeof message === "string" ? message : ""}`,
    };
  }
  return { kind: "status_error", error: `processSession upstream status: ${JSON.stringify(status)}` };
}

export type ChannelCloseReason = "none" | "committed" | "end_frame" | "transport_close" | "aborted";

export function parseChannelContent(content: unknown): {
  records: ChannelRecord[];
  done: boolean;
  transportClose?: boolean;
} {
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const envelope = content as Record<string, unknown>;
    if (envelope.__sm__ && typeof envelope.__sm__ === "object") {
      const status = (envelope.__sm__ as Record<string, unknown>).status;
      return { records: [parseChannelStatus(status)], done: false };
    }
    return { records: [], done: false };
  }
  if (!Array.isArray(content)) return { records: [], done: false };
  const tag = content[0];
  if (tag === "noop") return { records: [], done: false };
  if (tag === "close") return { records: [], done: true, transportClose: true };
  const message = tag;
  if (
    Array.isArray(message) &&
    message.length === 4 &&
    message[1] === null &&
    Array.isArray(message[3])
  ) {
    return { records: [{ kind: "end" }], done: true };
  }
  const items = deepGet(message, [1, 6]);
  if (!Array.isArray(items)) return { records: [], done: false };
  const records: ChannelRecord[] = [];
  let done = false;
  for (const item of items) {
    const payload = deepGet(item, [3, 3]);
    if (!Array.isArray(payload)) continue;
    records.push({ kind: "payload", payload });
    const token = jspbString(payload, 25);
    if (token === CHANNEL_COMMITTED) {
      records.push({ kind: "end", payload });
    } else if (token) {
      records.push({ kind: "end", payload });
      done = true;
    }
  }
  return { records, done };
}

export function drainChannelFrames(buffer: string): ChannelFrameResult {
  let pos = 0;
  const len = buffer.length;
  const items: Array<{ id: number; content: unknown }> = [];
  const records: ChannelRecord[] = [];
  let done = false;
  let transportClose = false;
  while (pos < len) {
    while (pos < len) {
      const code = buffer.charCodeAt(pos);
      if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
        pos += 1;
      } else {
        break;
      }
    }
    if (pos >= len) break;

    if (buffer.startsWith(")]}'", pos)) {
      const nl = buffer.indexOf("\n", pos);
      pos = nl >= 0 ? nl + 1 : len;
      continue;
    }

    const numStart = pos;
    while (pos < len) {
      const code = buffer.charCodeAt(pos);
      if (code >= 48 && code <= 57) pos += 1;
      else break;
    }
    if (pos === numStart) {
      // Always skip complete non-digit lines so unexpected server chatter cannot wedge the parser.
      const nl = buffer.indexOf("\n", numStart);
      if (nl >= 0) {
        pos = nl + 1;
        continue;
      }
      pos = numStart;
      break;
    }

    let bodyStart = pos;
    while (bodyStart < len) {
      const code = buffer.charCodeAt(bodyStart);
      if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
        bodyStart += 1;
      } else {
        break;
      }
    }
    if (bodyStart >= len) {
      pos = numStart;
      break;
    }

    if (buffer[bodyStart] !== "[" && buffer[bodyStart] !== "{") {
      const nl = buffer.indexOf("\n", bodyStart);
      if (nl >= 0) {
        pos = nl + 1;
        continue;
      }
      pos = numStart;
      break;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIndex = -1;
    for (let i = bodyStart; i < len; i += 1) {
      const ch = buffer[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") {
        depth -= 1;
        if (depth === 0) {
          endIndex = i + 1;
          break;
        }
      }
    }
    if (endIndex < 0) {
      pos = numStart;
      break;
    }
    const raw = buffer.slice(bodyStart, endIndex);
    pos = endIndex;
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!Array.isArray(frame)) continue;
    for (const rawItem of frame) {
      if (!Array.isArray(rawItem) || rawItem.length < 2) continue;
      const id = Number(rawItem[0]);
      const parsed = parseChannelContent(rawItem[1]);
      if (Number.isFinite(id)) items.push({ id, content: rawItem[1] });
      if (parsed.records.length > 0) records.push(...parsed.records);
      if (parsed.done) done = true;
      if (parsed.transportClose) transportClose = true;
    }
  }
  return { items, records, rest: pos > 0 ? buffer.slice(pos) : buffer, done, transportClose };
}

export function parseChannelFrameItems(buffer: string): {
  records: ChannelRecord[];
  items: Array<{ id: number; content: unknown }>;
  rest: string;
  done: boolean;
  transportClose?: boolean;
} {
  return drainChannelFrames(buffer);
}

export class ProcessSessionChannel {
  private gsessionid = "";
  private sid = "";
  private rid = 0;
  private ofs = 0;
  private aid = 0;
  private ended = false;
  private closeReason: ChannelCloseReason = "none";

  getCloseReason(): ChannelCloseReason {
    return this.closeReason;
  }

  constructor(
    private readonly client: GeminiHttpClient,
    private readonly bootstrap: BootstrapCache,
    private readonly wiz: WizGlobalData,
    private readonly account: { id: string; profile: string; user_index: number; tier: "pro" | "free" },
    private readonly params: {
      modelHash: string;
      modelMode: number;
      thinkingLevel: "low" | "medium" | "high";
      requestId: string;
      taskMode?: boolean;
      calibrationHeader?: string;
      idleTimeoutMs?: number;
      maxConsecutiveIdleTimeouts?: number;
      requestTimeoutMs?: number;
    },
  ) {}

  private channelAuthHeaders(): string {
    const cookies: StoredCookie[] = this.client.loadProfileCookies(this.account.profile);
    const auth = computeMultiSapisidAuth(cookies, "https://gemini.google.com");
    let modelHeader: unknown[] | null = null;
    if (this.params.calibrationHeader) {
      modelHeader = patchCalibratedModelHeader(this.params.calibrationHeader, {
        modelHash: this.params.modelHash,
        modelMode: this.params.modelMode,
        thinkingLevel: this.params.thinkingLevel,
        taskMode: this.params.taskMode,
      });
    }
    if (!modelHeader) {
      const modelHeaderJson = buildModelExtensionHeader({
        modelHash: this.params.modelHash,
        thinkingLevel: this.params.thinkingLevel,
        tierCode: this.account.tier === "pro" ? 2 : 1,
        language: this.wiz.hl || "en",
        buildLabel: this.wiz.cfb2h,
        modelMode: this.params.modelMode,
        clientId: CLIENT_ID,
        taskMode: this.params.taskMode,
      });
      const parsed = JSON.parse(modelHeaderJson) as unknown;
      modelHeader = Array.isArray(parsed) ? parsed : [];
    }
    const lines: string[] = [];
    if (auth) lines.push(`Authorization:${auth}`);
    lines.push(`X-Goog-AuthUser:${this.account.user_index}`);
    lines.push(`X-Goog-Api-Key:${this.wiz.apiKey ?? ""}`);
    lines.push(`X-Server-Token:${this.wiz.serverToken ?? ""}`);
    lines.push(`x-goog-ext-525001261-bin:${encodeJSPBBase64(modelHeader)}`);
    lines.push(`x-goog-ext-73010989-bin:${encodeJSPBBase64([0])}`);
    lines.push(`x-goog-ext-525005358-bin:${encodeJSPBBase64([this.params.requestId, 1])}`);
    lines.push(`x-goog-ext-73010990-bin:${encodeJSPBBase64([0, 0, 0])}`);
    lines.push("X-WebChannel-Content-Type:application/json+protobuf");
    return commas(lines).slice(2);
  }

  private async request(method: string, query: string, body: string | undefined, beacon = false, signal?: AbortSignal): Promise<Response> {
    const extraHeaders: Record<string, string> = {
      Accept: "*/*",
      Origin: "https://gemini.google.com",
      Referer: "https://gemini.google.com/",
      "Sec-Fetch-Site": "same-site",
      "Sec-Fetch-Dest": "empty",
    };
    if (beacon) {
      extraHeaders["Content-Type"] = "text/plain;charset=UTF-8";
      extraHeaders["Sec-Fetch-Mode"] = "no-cors";
      extraHeaders.Priority = "u=4, i";
    } else {
      if (method === "POST") extraHeaders["Content-Type"] = "application/x-www-form-urlencoded";
      extraHeaders["Sec-Fetch-Mode"] = "cors";
      extraHeaders.Priority = "u=1, i";
    }
    return this.client.request(this.account.profile, `${CHANNEL_URL}?${query}`, {
      method,
      extraHeaders,
      body,
      signal,
    });
  }

  async open(signal?: AbortSignal): Promise<void> {
    let lastBody = "";
    let lastStatus = 0;
    const reqTimeout = this.params.requestTimeoutMs ?? DEFAULT_CHANNEL_REQUEST_TIMEOUT_MS;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rid = randomInt(100000);
      const headers = this.channelAuthHeaders();
      const query =
        `VER=8&authuser=${this.account.user_index}&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid` +
        `&${encodeURIComponent("$httpHeaders")}=${encodeURIComponent(headers)}&zx=${zx()}&t=1`;
      const combined = combineTimeoutSignal(
        signal,
        reqTimeout,
        `processSession request timed out after ${reqTimeout}ms`,
      );
      let res: Response;
      let text: string;
      try {
        res = await this.request("POST", query, "count=0", false, combined.signal);
        text = await res.text();
      } catch (err) {
        if (attempt === 0 && !signal?.aborted && isTransientSocketError(err)) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 150);
            t.unref?.();
            if (signal) {
              const onAbort = () => {
                clearTimeout(t);
                resolve();
              };
              signal.addEventListener("abort", onAbort, { once: true });
            }
          });
          continue;
        }
        throw err;
      } finally {
        combined.cleanup();
      }
      const gsessionid = res.headers.get("x-http-session-id") ?? "";
      lastStatus = res.status;
      lastBody = text;
      if (!res.ok) {
        throw new Error(`processSession handshake failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const match = /\["c","([^"]+)"/.exec(text);
      if (match?.[1] && gsessionid) {
        this.gsessionid = gsessionid;
        this.sid = match[1];
        this.rid = rid + 1;
        return;
      }
    }
    throw new Error(`processSession handshake missing session id (HTTP ${lastStatus}): ${lastBody.slice(0, 200)}`);
  }

  async send(messages: unknown[], signal?: AbortSignal): Promise<void> {
    const bodyParts = [`count=${messages.length}`, `ofs=${this.ofs}`];
    for (let i = 0; i < messages.length; i += 1) {
      bodyParts.push(`req${i}___data__=${encodeURIComponent(JSON.stringify(messages[i]))}`);
    }
    const query =
      `VER=8&authuser=${this.account.user_index}&gsessionid=${encodeURIComponent(this.gsessionid)}&SID=${encodeURIComponent(this.sid)}` +
      `&RID=${this.rid}&AID=${this.aid}&zx=${zx()}&t=1`;
    this.rid += 1;
    this.ofs += messages.length;
    const sendTimeout = this.params.requestTimeoutMs ?? DEFAULT_CHANNEL_REQUEST_TIMEOUT_MS;
    const combined = combineTimeoutSignal(
      signal,
      sendTimeout,
      `processSession request timed out after ${sendTimeout}ms`,
    );
    let res: Response;
    try {
      res = await this.request("POST", query, bodyParts.join("&"), false, combined.signal);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`processSession send failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      await res.body?.cancel().catch(() => {});
    } finally {
      combined.cleanup();
    }
  }

  async end(signal?: AbortSignal): Promise<void> {
    if (this.ended || !this.gsessionid || !this.sid) return;
    this.ended = true;
    try {
      await this.send([CHANNEL_END_MESSAGE], signal);
    } catch (err) {
      logStderr("gemini-http", `processSession end failed: ${String(err)}`);
    }
  }

  async terminate(): Promise<void> {
    if (!this.gsessionid || !this.sid) return;
    const combined = combineTimeoutSignal(undefined, 5_000, "processSession request timed out after 5000ms");
    try {
      const query =
        `VER=8&authuser=${this.account.user_index}&gsessionid=${encodeURIComponent(this.gsessionid)}&SID=${encodeURIComponent(this.sid)}` +
        `&RID=${this.rid}&TYPE=terminate&zx=${zx()}`;
      this.rid += 1;
      const res = await this.request("POST", query, "", true, combined.signal);
      await res.body?.cancel().catch(() => {});
    } catch {
      // best effort
    } finally {
      combined.cleanup();
    }
  }

  async readRecords(
    onRecord: (record: ChannelRecord) => boolean | void | Promise<boolean | void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const idleTimeoutMs = this.params.idleTimeoutMs ?? DEFAULT_CHANNEL_IDLE_TIMEOUT_MS;
    const maxIdleTimeouts = this.params.maxConsecutiveIdleTimeouts ?? DEFAULT_CHANNEL_MAX_IDLE_TIMEOUTS;
    let consecutiveEmptyEofs = 0;
    let consecutiveIdleTimeouts = 0;
    let consecutiveSocketErrors = 0;
    const maxSocketErrors = 2;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
      }
      const query =
        `gsessionid=${encodeURIComponent(this.gsessionid)}&VER=8&authuser=${this.account.user_index}&RID=rpc` +
        `&SID=${encodeURIComponent(this.sid)}&AID=${this.aid}&CI=0&TYPE=xmlhttp&zx=${zx()}&t=1`;
      const pollController = new AbortController();
      let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      let readerDone = false;
      let timedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdleTimer = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const armIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          timedOut = true;
          pollController.abort(new Error(`processSession idle timeout after ${idleTimeoutMs}ms`));
          if (activeReader) void activeReader.cancel().catch(() => {});
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };
      const onAbort = () => {
        clearIdleTimer();
        pollController.abort(signal?.reason ?? new Error("processSession aborted"));
        if (activeReader) void activeReader.cancel().catch(() => {});
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      let receivedAnyFrame = false;
      let receivedAnyBytes = false;
      const startAid = this.aid;
      try {
        armIdleTimer();
        const res = await this.request("GET", query, undefined, false, pollController.signal);
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`processSession receive failed: HTTP ${res.status} ${text.slice(0, 200)}`);
        }
        const reader = res.body?.getReader();
        if (!reader) throw new Error("processSession response had no body");
        activeReader = reader;
        if (signal?.aborted) {
          void reader.cancel().catch(() => {});
          throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
        }
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          armIdleTimer();
          const { done, value } = await reader.read();
          if (done) {
            readerDone = true;
            break;
          }
          if (value && value.byteLength > 0) {
            receivedAnyBytes = true;
            consecutiveIdleTimeouts = 0;
          }
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseChannelFrameItems(buffer);
          buffer = parsed.rest;
          if (parsed.items.length > 0 || parsed.records.length > 0) {
            receivedAnyFrame = true;
            consecutiveIdleTimeouts = 0;
          }
          for (const item of parsed.items) this.aid = Math.max(this.aid, item.id);
          for (const record of parsed.records) {
            const keepReading = await onRecord(record);
            if (keepReading === false) {
              this.closeReason = "aborted";
              return;
            }
            if (record.kind === "payload") {
              const token = jspbString(record.payload, 25);
              if (token === CHANNEL_COMMITTED) {
                this.closeReason = "committed";
                await this.end(signal);
              }
            }
          }
          if (parsed.done) {
            if (this.closeReason === "none") {
              this.closeReason = parsed.transportClose ? "transport_close" : "end_frame";
            }
            return;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const parsed = parseChannelFrameItems(buffer);
          if (parsed.items.length > 0 || parsed.records.length > 0) {
            receivedAnyFrame = true;
            consecutiveIdleTimeouts = 0;
          }
          for (const item of parsed.items) this.aid = Math.max(this.aid, item.id);
          for (const record of parsed.records) {
            const keepReading = await onRecord(record);
            if (keepReading === false) {
              this.closeReason = "aborted";
              return;
            }
            if (record.kind === "payload") {
              const token = jspbString(record.payload, 25);
              if (token === CHANNEL_COMMITTED) {
                this.closeReason = "committed";
                await this.end(signal);
              }
            }
          }
          if (parsed.done) {
            if (this.closeReason === "none") {
              this.closeReason = parsed.transportClose ? "transport_close" : "end_frame";
            }
            return;
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
        }
        if (!timedOut) {
          if (isTransientSocketError(err)) {
            if (this.aid > startAid) consecutiveSocketErrors = 0;
            if (consecutiveSocketErrors < maxSocketErrors) {
              consecutiveSocketErrors += 1;
              logStderr(
                "gemini-http",
                `processSession transient socket error (${consecutiveSocketErrors}/${maxSocketErrors}) — reconnecting long-poll at AID=${this.aid}: ${String(err)}`,
              );
              continue;
            }
          }
          throw err;
        }
      } finally {
        clearIdleTimer();
        if (activeReader && !readerDone) {
          void activeReader.cancel().catch(() => {});
        }
        activeReader = null;
        if (signal) signal.removeEventListener("abort", onAbort);
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
      }
      if (timedOut) {
        if (this.ended) return;
        consecutiveIdleTimeouts += 1;
        if (consecutiveIdleTimeouts >= maxIdleTimeouts) {
          const totalSec = Math.round((idleTimeoutMs * consecutiveIdleTimeouts) / 1000);
          throw new Error(`processSession stream stalled (no frames received for ${totalSec}s)`);
        }
        logStderr(
          "gemini-http",
          `processSession idle timeout (${consecutiveIdleTimeouts}/${maxIdleTimeouts}, ${idleTimeoutMs}ms) — reconnecting long-poll at AID=${this.aid}`,
        );
        continue;
      }
      if (receivedAnyFrame || receivedAnyBytes) {
        consecutiveEmptyEofs = 0;
        consecutiveSocketErrors = 0;
      } else {
        if (this.ended) return;
        consecutiveEmptyEofs += 1;
        if (consecutiveEmptyEofs >= MAX_CONSECUTIVE_EMPTY_EOFS) {
          throw new Error(
            `processSession stream closed after ${consecutiveEmptyEofs} consecutive empty responses`,
          );
        }
      }
    }
  }
}
