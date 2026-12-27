import type { AccountEntry, ThinkingLevel } from "../config.ts";
import type { BootstrapCache, WizGlobalData } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";

export const CLIENT_ID: string = globalThis.crypto?.randomUUID?.().toUpperCase() ?? "00000000-0000-4000-8000-000000000000";

export interface BatchExecuteFrame {
  rpcId: string;
  payloadJson: string | null;
  parsed: unknown;
  errorCode?: number | null;
}

export interface ParsedUsageWindow {
  windowType: "5h" | "weekly" | "daily_aux";
  windowCode: number;
  usedPercent: number;
  remainingPercent: number;
  remainingUnits: number | null;
  totalUnits: number | null;
  resetsAt: string | null;
}

export interface ParsedUsageResult {
  tierCode: number | null;
  isLimited: boolean;
  windows: ParsedUsageWindow[];
  rawJson: string;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  tag: string | null;
  description: string | null;
  mode: number | null;
}

export interface ModelCatalogFullResult {
  models: ModelCatalogEntry[];
  accountStatusCode: number | null;
  accountStatusReason: string | null;
  tierCode: number | null;
}

export const ACCOUNT_STATUS_REASONS: Record<number, string> = {
  1014: "Access temporarily restricted",
  1016: "Session signed out or expired",
  1021: "Account access denied",
  1033: "Account failed trust verification",
  1040: "Terms of service acceptance required in Gemini Web",
  1042: "Updated terms of service require re-acceptance in Gemini Web",
  1054: "Blocked by parent or guardian",
  1057: "Requires parent or guardian approval",
  1060: "Gemini is unavailable in this country or region",
};

export const THINKING_LEVEL_SLOT: Record<ThinkingLevel, number> = {
  low: 1,
  medium: 4,
  high: 2,
};

const CLIENT_FEATURES = [4, 33, 22, 5, 6, 8, 16, 19, 20, 38, 41, 43, 52];

export function patchCalibratedModelHeader(
  rawHeaderJson: string,
  params: { modelHash: string; modelMode: number; thinkingLevel: ThinkingLevel; taskMode?: boolean },
): unknown[] | null {
  try {
    const parsed = JSON.parse(rawHeaderJson) as unknown;
    if (!Array.isArray(parsed)) return null;
    const patched = [...parsed];
    while (patched.length <= 15) patched.push(null);
    patched[4] = params.modelHash;
    patched[14] = params.modelMode;
    patched[15] = params.taskMode ? 1 : (THINKING_LEVEL_SLOT[params.thinkingLevel] ?? 2);
    return patched;
  } catch {
    return null;
  }
}

export function buildModelExtensionHeader(params: {
  modelHash: string;
  thinkingLevel: ThinkingLevel;
  tierCode?: number | null;
  language?: string;
  buildLabel?: string;
  modelMode?: number | null;
  timezone?: string;
  clientId?: string | null;
  taskMode?: boolean;
}): string {
  const tz = params.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const nowMs = Date.now();
  const sec = Math.floor(nowMs / 1000);
  const nanos = (nowMs % 1000) * 1_000_000;
  const timing: unknown[] = [[], [sec, nanos], tz];
  const header: unknown[] = [
    1,
    null,
    null,
    null,
    params.modelHash,
    null,
    params.language ?? "en",
    0,
    CLIENT_FEATURES,
    null,
    null,
    params.tierCode ?? null,
    null,
    null,
    params.modelMode ?? null,
    params.taskMode ? 1 : (THINKING_LEVEL_SLOT[params.thinkingLevel] ?? 2),
    params.clientId ?? CLIENT_ID,
    params.buildLabel ? [params.buildLabel, null, null, null, [3]] : null,
    null,
    timing,
  ];
  while (header.length < 27) header.push(null);
  header.push(tz);
  header.push([1]);
  return JSON.stringify(header);
}

export interface AccountPrefsResult {
  defaultModelId: string | null;
  tierTags: string[];
}

export function parseResetTimestampMs(raw: string | null | undefined, referenceMs = Date.now()): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length === 10 ? num * 1000 : num;
  }
  const isoMs = Date.parse(trimmed);
  if (Number.isFinite(isoMs)) return isoMs;

  const relMatch = /in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i.exec(
    trimmed,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = Number(relMatch[1] ?? 0);
    const hours = Number(relMatch[2] ?? 0);
    const mins = Number(relMatch[3] ?? 0);
    return referenceMs + ((days * 24 + hours) * 60 + mins) * 60 * 1000;
  }

  const timeMatch = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(trimmed);
  if (timeMatch) {
    let hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2] ?? 0);
    const ampm = timeMatch[3]!.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    const d = new Date(referenceMs);
    d.setHours(hour, minute, 0, 0);
    if (d.getTime() <= referenceMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}

export function parseBatchexecuteResponse(rawText: string): BatchExecuteFrame[] {
  const cleaned = rawText.replace(/^\)\]\}'\s*/, "");
  const frames: BatchExecuteFrame[] = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("[")) continue;
    let outer: unknown;
    try {
      outer = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!Array.isArray(outer)) continue;
    for (const item of outer) {
      if (!Array.isArray(item) || item[0] !== "wrb.fr") continue;
      const rpcId = typeof item[1] === "string" ? item[1] : "";
      const payloadJson = typeof item[2] === "string" ? item[2] : null;
      const errorCode =
        Array.isArray(item[5]) && typeof item[5][0] === "number" ? item[5][0] : null;
      let parsed: unknown = null;
      if (payloadJson) {
        try {
          parsed = JSON.parse(payloadJson);
        } catch {
          parsed = null;
        }
      }
      frames.push({ rpcId, payloadJson, parsed, errorCode });
    }
  }
  return frames;
}

// Live jSf9Qc payload shape:
// [tierCode, [[remainingUnits, usedFraction, windowCode, [[resetEpochSec, resetNanos]], null, null, totalUnits], ...], isLimited]
export function parseUsageRpcPayload(rawInnerJson: string): ParsedUsageResult {
  const parsed = JSON.parse(rawInnerJson) as unknown;
  if (!Array.isArray(parsed)) {
    return { tierCode: null, isLimited: false, windows: [], rawJson: rawInnerJson };
  }
  const tierCode = typeof parsed[0] === "number" ? parsed[0] : null;
  const rows = Array.isArray(parsed[1]) ? (parsed[1] as unknown[]) : [];
  const isLimited = Boolean(parsed[2]);
  const windows: ParsedUsageWindow[] = [];

  for (const entry of rows) {
    if (!Array.isArray(entry)) continue;
    const remainingUnits = typeof entry[0] === "number" ? entry[0] : null;
    const usedFraction = typeof entry[1] === "number" ? entry[1] : null;
    const windowCode = typeof entry[2] === "number" ? entry[2] : -1;
    const totalUnits = typeof entry[6] === "number" ? entry[6] : null;

    let resetsAt: string | null = null;
    const resetArr = entry[3];
    if (Array.isArray(resetArr) && Array.isArray(resetArr[0]) && typeof resetArr[0][0] === "number") {
      resetsAt = new Date(resetArr[0][0] * 1000).toISOString();
    } else if (Array.isArray(resetArr) && typeof resetArr[0] === "number") {
      resetsAt = new Date(resetArr[0] * 1000).toISOString();
    }

    const windowType: ParsedUsageWindow["windowType"] | null =
      windowCode === 1 ? "5h" : windowCode === 2 ? "weekly" : windowCode === 6 ? "daily_aux" : null;
    if (!windowType) continue;

    let usedPercent: number;
    if (usedFraction !== null && Number.isFinite(usedFraction)) {
      usedPercent = Math.max(0, Math.min(100, Number((usedFraction * 100).toFixed(2))));
    } else if (remainingUnits !== null && totalUnits !== null && totalUnits > 0) {
      usedPercent = Math.max(0, Math.min(100, Number((((totalUnits - remainingUnits) / totalUnits) * 100).toFixed(2))));
    } else {
      continue;
    }
    const remainingPercent = Math.max(0, Math.min(100, Number((100 - usedPercent).toFixed(2))));
    windows.push({
      windowType,
      windowCode,
      usedPercent,
      remainingPercent,
      remainingUnits,
      totalUnits,
      resetsAt,
    });
  }

  return { tierCode, isLimited, windows, rawJson: rawInnerJson };
}

export function parseModelCatalogFull(rawInnerJson: string): ModelCatalogFullResult {
  const parsed = JSON.parse(rawInnerJson) as unknown;
  if (!Array.isArray(parsed)) {
    return { models: [], accountStatusCode: null, accountStatusReason: null, tierCode: null };
  }
  const list = Array.isArray(parsed[15]) ? (parsed[15] as unknown[]) : [];
  const models: ModelCatalogEntry[] = [];
  for (const item of list) {
    if (!Array.isArray(item)) continue;
    const id = typeof item[0] === "string" ? item[0] : "";
    const name = typeof item[1] === "string" ? item[1] : "";
    if (!id || !name) continue;
    const description =
      typeof item[11] === "string" && item[11].trim()
        ? item[11]
        : typeof item[2] === "string"
          ? item[2]
          : null;
    const tag =
      typeof item[16] === "string" && item[16].trim()
        ? item[16]
        : typeof item[4] === "string" && item[4].trim()
          ? item[4]
          : typeof item[3] === "string"
            ? item[3]
            : null;
    const mode =
      typeof item[17] === "number"
        ? item[17]
        : typeof item[5] === "number"
          ? item[5]
          : null;
    models.push({ id, name, tag, description, mode });
  }
  const statusRaw = parsed?.[14];
  const accountStatusCode = typeof statusRaw === "number" && statusRaw !== 0 ? statusRaw : null;
  const accountStatusReason = accountStatusCode !== null ? (ACCOUNT_STATUS_REASONS[accountStatusCode] ?? null) : null;

  const attrs = Array.isArray(parsed?.[16]) ? (parsed[16] as unknown[]) : [];
  const caps = Array.isArray(parsed?.[17]) ? (parsed[17] as unknown[]) : [];
  const hasNum = (arr: unknown[], target: number) => arr.some((v) => v === target);
  let tierCode: number | null = null;
  if (attrs.length > 0 || caps.length > 0) {
    if (hasNum(attrs, 16) || hasNum(caps, 106)) tierCode = 3;
    else if (hasNum(caps, 198)) tierCode = 6;
    else if (hasNum(attrs, 8) || (hasNum(caps, 19) && !hasNum(caps, 106))) tierCode = 2;
    else if (hasNum(caps, 115)) tierCode = 4;
    else tierCode = 1;
  }

  return { models, accountStatusCode, accountStatusReason, tierCode };
}

export function parseAccountPrefsPayload(rawInnerJson: string): AccountPrefsResult {
  const parsed = JSON.parse(rawInnerJson) as unknown;
  const flat: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") flat.push(node);
    else if (Array.isArray(node)) {
      for (const x of node) walk(x);
    }
  };
  walk(parsed);
  const defaultModelId = flat.find((s) => /^[0-9a-f]{16}$/i.test(s)) ?? null;
  const tierTags = [...new Set(flat.filter((s) => /(?:Neon|Helium|Flash|Pro)\d/i.test(s)))];
  return { defaultModelId, tierTags };
}

export function parseWarningsPayload(rawInnerJson: string): string[] {
  const parsed = JSON.parse(rawInnerJson) as unknown;
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string" && node.trim().length > 0) out.push(node.trim());
    else if (Array.isArray(node)) {
      for (const x of node) walk(x);
    }
  };
  walk(parsed);
  return out;
}

export function isTransientSocketError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === "AbortError") return false;
  const code =
    typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "EAI_AGAIN" ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/\babort(?:ed)?\b/i.test(msg)) return false;
  return /ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|getaddrinfo|socket hang up|socket connection was closed|fetch failed/i.test(
    msg,
  );
}

let reqIdCounter = Math.floor(100_000 + Math.random() * 800_000);

export function nextReqId(): number {
  reqIdCounter += 100_000;
  if (reqIdCounter > 999_999) reqIdCounter = 100_000 + (reqIdCounter % 900_000);
  return reqIdCounter;
}

export async function callBatchExecute(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  rpcId: string;
  reqPayloadJson?: string;
  sourcePath?: string;
  wiz?: WizGlobalData;
  clientExtension?: string;
  extraHeaders?: Record<string, string>;
}): Promise<BatchExecuteFrame> {
  const executeOnce = async (wiz: WizGlobalData) => {
    const sourcePath = params.sourcePath ?? `/u/${params.account.user_index}/app`;
    const qs = new URLSearchParams({
      rpcids: params.rpcId,
      "source-path": sourcePath,
      bl: wiz.cfb2h,
      "f.sid": wiz.fdrfje,
      hl: wiz.hl,
      _reqid: String(nextReqId()),
      rt: "c",
    });
    const url = `https://gemini.google.com/u/${params.account.user_index}/_/BardChatUi/data/batchexecute?${qs.toString()}`;
    const fReq = JSON.stringify([[[params.rpcId, params.reqPayloadJson ?? "[]", null, "generic"]]]);
    const body = new URLSearchParams({ "f.req": fReq, at: wiz.snlm0e }).toString();

    const res = await params.client.request(params.account.profile, url, {
      method: "POST",
      extraHeaders: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Origin: "https://gemini.google.com",
        Referer: `https://gemini.google.com${sourcePath}`,
        "X-Same-Domain": "1",
        ...(params.clientExtension !== undefined
          ? { "x-goog-ext-73010989-jspb": params.clientExtension }
          : {}),
        ...(params.extraHeaders ?? {}),
      },
      includeSapisidAuth: true,
      body,
    });
    const text = await res.text();
    return { res, text };
  };

  let wiz = params.wiz ?? (await params.bootstrap.get(params.account));
  let res: Response;
  let text: string;
  try {
    ({ res, text } = await executeOnce(wiz));
  } catch (err) {
    if (!isTransientSocketError(err)) throw err;
    await new Promise((r) => setTimeout(r, 150));
    ({ res, text } = await executeOnce(wiz));
  }

  // Refresh stale cookies + SNlM0e/f.sid/bl on 401/403 (when caller didn't pin wiz), or retry once on transient 502/503/504.
  if (!res.ok && (res.status === 401 || res.status === 403) && !params.wiz) {
    try {
      await params.client.rotateCookies(params.account.profile);
    } catch {
      // best effort
    }
    params.bootstrap.invalidate(params.account);
    wiz = await params.bootstrap.get(params.account, true);
    ({ res, text } = await executeOnce(wiz));
  } else if (!res.ok && (res.status === 502 || res.status === 503 || res.status === 504)) {
    await new Promise((r) => setTimeout(r, 250));
    ({ res, text } = await executeOnce(wiz));
  }

  if (!res.ok) {
    throw new Error(`batchexecute ${params.rpcId} HTTP ${res.status} for ${params.account.id}`);
  }
  const frames = parseBatchexecuteResponse(text);
  const frame = frames.find((f) => f.rpcId === params.rpcId) ?? frames[0];
  if (!frame || !frame.payloadJson) {
    const codeSuffix = frame?.errorCode !== null && frame?.errorCode !== undefined
      ? ` (errorCode=${frame.errorCode})`
      : "";
    throw new Error(`batchexecute ${params.rpcId} returned empty payload${codeSuffix} for ${params.account.id}`);
  }
  return frame;
}

export async function fetchAccountUsage(
  client: GeminiHttpClient,
  bootstrap: BootstrapCache,
  account: Pick<AccountEntry, "id" | "profile" | "user_index">,
): Promise<ParsedUsageResult> {
  const frame = await callBatchExecute({
    client,
    bootstrap,
    account,
    rpcId: "jSf9Qc",
    reqPayloadJson: "[]",
    sourcePath: `/u/${account.user_index}/usage`,
  });
  return parseUsageRpcPayload(frame.payloadJson!);
}

export interface ConversationLatestTurn {
  cid: string;
  rid: string;
  rcid: string;
  text: string;
}

/**
 * Parse the latest turn from a `hNvQHb` (conversation read) batchexecute payload.
 * Live wire shape:
 *   parsed[0] = turns[] (newest first)
 *   turns[0][0] = [cid, rid]
 *   turns[0][3][0][0] = [rcid, [text, ...], ...]
 */
export function parseConversationLatestTurn(rawPayloadJson: string): ConversationLatestTurn | null {
  try {
    const parsed = JSON.parse(rawPayloadJson) as unknown;
    if (!Array.isArray(parsed)) return null;
    const turns = parsed[0];
    if (!Array.isArray(turns) || turns.length === 0) return null;
    const latest = turns[0];
    if (!Array.isArray(latest)) return null;
    const header = latest[0];
    const cid = Array.isArray(header) && typeof header[0] === "string" ? header[0] : "";
    const rid = Array.isArray(header) && typeof header[1] === "string" ? header[1] : "";
    const candidatesWrapper = latest[3];
    const candidates = Array.isArray(candidatesWrapper) ? candidatesWrapper[0] : null;
    const firstCandidate = Array.isArray(candidates) ? candidates[0] : null;
    const rcid = Array.isArray(firstCandidate) && typeof firstCandidate[0] === "string" ? firstCandidate[0] : "";
    const textParts = Array.isArray(firstCandidate) ? firstCandidate[1] : null;
    const text =
      Array.isArray(textParts)
        ? textParts.filter((p): p is string => typeof p === "string").join("\n").trim()
        : typeof textParts === "string"
          ? textParts.trim()
          : "";
    if (!cid && !rid && !rcid && !text) return null;
    return { cid, rid, rcid, text };
  } catch {
    return null;
  }
}

/**
 * Fetch the latest turn of a Gemini Web conversation via `hNvQHb` batchexecute.
 * Used to recover the final assistant reply when Google's WebChannel transport closes
 * (~14.7m SID lifetime) while the backend Task continues running asynchronously.
 */
export async function fetchConversationLatestTurn(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  cid: string;
  wiz?: WizGlobalData;
}): Promise<ConversationLatestTurn | null> {
  const normalizedCid = params.cid.startsWith("c_") ? params.cid : `c_${params.cid}`;
  const bareCid = normalizedCid.replace(/^c_/, "");
  try {
    const frame = await callBatchExecute({
      client: params.client,
      bootstrap: params.bootstrap,
      account: params.account,
      wiz: params.wiz,
      rpcId: "hNvQHb",
      sourcePath: `/u/${params.account.user_index}/app/${bareCid}`,
      reqPayloadJson: JSON.stringify([normalizedCid, 3, null, 1, [1], [4, 52, 12], null, 1]),
    });
    if (!frame.payloadJson) return null;
    return parseConversationLatestTurn(frame.payloadJson);
  } catch {
    return null;
  }
}
