import { logStderr } from "../config.ts";
import type { BootstrapCache, WizGlobalData } from "./bootstrap.ts";
import { computeMultiSapisidAuth, type GeminiHttpClient, type StoredCookie } from "./client.ts";
import { encodeJSPBBase64 } from "./jspb.ts";
import { buildModelExtensionHeader, nextReqId } from "./rpc.ts";

export const CHANNEL_URL = "https://geminiweb-pa.clients6.google.com/v1/processSession";
export const CHANNEL_COMMITTED = "response_committed";
const CHANNEL_END_MESSAGE: unknown[] = [null, null, null, [1]];
const MAX_CONSECUTIVE_EMPTY_EOFS = 3;

export interface ChannelRecord {
  kind: "payload" | "end" | "bard_error" | "status_error";
  payload?: unknown[];
  bardCode?: number;
  error?: string;
  httpStatus?: number;
}

export interface ChannelFrameResult {
  items: Array<{ id: number; content: unknown }>;
  rest: string;
  done?: boolean;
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

function deepGet(value: unknown, path: number[]): unknown {
  let cur: unknown = value;
  for (const index of path) {
    if (!Array.isArray(cur) || index < 0 || index >= cur.length) return undefined;
    cur = cur[index];
  }
  return cur;
}

function jspbField(container: unknown, index: number): unknown {
  if (!Array.isArray(container) || container.length === 0) return undefined;
  const direct = container[index];
  if (direct !== null && direct !== undefined && !(Array.isArray(direct) && direct.length === 0)) {
    return direct;
  }
  const bundle = container[container.length - 1];
  if (bundle && typeof bundle === "object" && !Array.isArray(bundle)) {
    return (bundle as Record<string, unknown>)[String(index + 1)];
  }
  return undefined;
}

function jspbString(container: unknown, index: number): string | null {
  const value = jspbField(container, index);
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseChannelStatus(status: unknown): ChannelRecord {
  const bardCode = deepGet(status, [0, 0, 2, 0, 1, 0]);
  if (typeof bardCode === "number") return { kind: "bard_error", bardCode };
  const code = deepGet(status, [0, 0, 0]);
  const message = deepGet(status, [0, 0, 1]);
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

export function parseChannelContent(content: unknown): { records: ChannelRecord[]; done: boolean } {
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
  if (tag === "close") return { records: [], done: true };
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
  let done = false;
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
      if (parsed.done) done = true;
    }
  }
  return { items, rest: pos > 0 ? buffer.slice(pos) : buffer, done };
}

export function parseChannelFrameItems(buffer: string): {
  records: ChannelRecord[];
  items: Array<{ id: number; content: unknown }>;
  rest: string;
  done: boolean;
} {
  const result = drainChannelFrames(buffer);
  const records: ChannelRecord[] = [];
  let done = Boolean(result.done);
  for (const item of result.items) {
    const parsed = parseChannelContent(item.content);
    records.push(...parsed.records);
    if (parsed.done) done = true;
  }
  return { records, items: result.items, rest: result.rest, done };
}

export class ProcessSessionChannel {
  private gsessionid = "";
  private sid = "";
  private rid = 0;
  private ofs = 0;
  private aid = 0;
  private ended = false;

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
      calibrationHeader?: string;
    },
  ) {}

  private channelAuthHeaders(): string {
    const cookies: StoredCookie[] = this.client.loadProfileCookies(this.account.profile);
    const auth = computeMultiSapisidAuth(cookies, "https://gemini.google.com");
    const modelHeaderJson = this.params.calibrationHeader
      ? JSON.stringify([
          1,
          null,
          null,
          null,
          this.params.modelHash,
          null,
          this.wiz.hl || "en",
          0,
          [4, 33, 22, 5, 6, 8, 16, 19, 20, 38, 41, 43, 52],
          null,
          null,
          this.account.tier === "pro" ? 2 : 1,
          null,
          null,
          this.params.modelMode,
          { low: 1, medium: 4, high: 2 }[this.params.thinkingLevel] ?? 2,
          null,
          this.wiz.cfb2h ? [this.wiz.cfb2h] : null,
        ])
      : buildModelExtensionHeader({
          modelHash: this.params.modelHash,
          thinkingLevel: this.params.thinkingLevel,
          tierCode: this.account.tier === "pro" ? 2 : 1,
          language: this.wiz.hl || "en",
          buildLabel: this.wiz.cfb2h,
          modelMode: this.params.modelMode,
        });
    const modelHeader = Array.isArray(JSON.parse(modelHeaderJson)) ? (JSON.parse(modelHeaderJson) as unknown[]) : [];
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rid = randomInt(100000);
      const headers = this.channelAuthHeaders();
      const query =
        `VER=8&RID=${rid}&CVER=22&X-HTTP-Session-Id=gsessionid` +
        `&${encodeURIComponent("$httpHeaders")}=${encodeURIComponent(headers)}&zx=${zx()}&t=1`;
      const res = await this.request("POST", query, "count=0", false, signal);
      const gsessionid = res.headers.get("x-http-session-id") ?? "";
      const text = await res.text();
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
      `VER=8&gsessionid=${encodeURIComponent(this.gsessionid)}&SID=${encodeURIComponent(this.sid)}` +
      `&RID=${this.rid}&AID=${this.aid}&zx=${zx()}&t=1`;
    this.rid += 1;
    this.ofs += messages.length;
    const res = await this.request("POST", query, bodyParts.join("&"), false, signal);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`processSession send failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    await res.body?.cancel().catch(() => {});
  }

  async end(signal?: AbortSignal): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    try {
      await this.send([CHANNEL_END_MESSAGE], signal);
    } catch (err) {
      logStderr("gemini-http", `processSession end failed: ${String(err)}`);
    }
  }

  async terminate(): Promise<void> {
    try {
      const query =
        `VER=8&gsessionid=${encodeURIComponent(this.gsessionid)}&SID=${encodeURIComponent(this.sid)}` +
        `&RID=${this.rid}&TYPE=terminate&zx=${zx()}`;
      this.rid += 1;
      const res = await this.request("POST", query, "", true);
      await res.body?.cancel().catch(() => {});
    } catch {
      // best effort
    }
  }

  async readRecords(
    onRecord: (record: ChannelRecord) => void | Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    let consecutiveEmptyEofs = 0;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
      }
      const query =
        `gsessionid=${encodeURIComponent(this.gsessionid)}&VER=8&RID=rpc` +
        `&SID=${encodeURIComponent(this.sid)}&AID=${this.aid}&CI=0&TYPE=xmlhttp&zx=${zx()}&t=1`;
      const res = await this.request("GET", query, undefined, false, signal);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`processSession receive failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const reader = res.body?.getReader();
      if (!reader) throw new Error("processSession response had no body");
      const onAbort = () => {
        void reader.cancel().catch(() => {});
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      let receivedAnyFrame = false;
      try {
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseChannelFrameItems(buffer);
          buffer = parsed.rest;
          if (parsed.items.length > 0 || parsed.records.length > 0) {
            receivedAnyFrame = true;
          }
          for (const item of parsed.items) this.aid = Math.max(this.aid, item.id);
          for (const record of parsed.records) {
            await onRecord(record);
            if (record.kind === "payload") {
              const token = jspbString(record.payload, 25);
              if (token === CHANNEL_COMMITTED) await this.end(signal);
            }
          }
          if (parsed.done) return;
        }
        if (buffer.trim()) {
          const parsed = parseChannelFrameItems(buffer);
          if (parsed.items.length > 0 || parsed.records.length > 0) {
            receivedAnyFrame = true;
          }
          for (const item of parsed.items) this.aid = Math.max(this.aid, item.id);
          for (const record of parsed.records) await onRecord(record);
          if (parsed.done) return;
        }
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("processSession aborted");
      }
      if (receivedAnyFrame) {
        consecutiveEmptyEofs = 0;
      } else {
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
