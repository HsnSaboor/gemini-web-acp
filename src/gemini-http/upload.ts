import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { combineTimeoutSignal } from "../abort-utils.ts";
import type { AccountEntry } from "../config.ts";
import { mimeForFile } from "../mime-utils.ts";
import { perfLog } from "../perf.ts";
import { AuthExpiredError, detectAuthRedirect, type BootstrapCache, type WizGlobalData } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";
import { nextReqId, parseBatchexecuteResponse, type BatchExecuteFrame } from "./rpc.ts";

export { mimeForFile };

const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const SINGLE_SHOT_MAX_BYTES = 256 * 1024;
let singleShotUnsupported = false;

export function resetSingleShotCache(): void {
  singleShotUnsupported = false;
}

export interface UploadedAttachment {
  url: string;
  fileName: string;
  mimeType: string;
  fileId: string;
  attachmentType: number;
}

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "py", "go", "rs", "java", "dart", "c", "h",
  "cpp", "cc", "hpp", "cs", "sh", "bash", "zsh", "css", "scss", "html", "yml", "yaml", "toml",
  "xml", "sql", "md", "swift", "kt", "rb", "php", "lua", "vue", "svelte",
]);

export function attachmentTypeFor(mimeType: string, fileName: string): number {
  if (mimeType === "application/json") return 5;
  const ext = extname(fileName).replace(/^\./, "").toLowerCase();
  if (CODE_EXTENSIONS.has(ext)) return 16;
  if (mimeType === "application/pdf") return 11;
  if (mimeType.startsWith("image/")) return 1;
  if (mimeType.startsWith("video/")) return 2;
  if (mimeType.startsWith("text/")) return 3;
  if (mimeType.startsWith("audio/")) return 4;
  return 0;
}

function sanitizeResponseSnippet(raw: string, maxLen = 240): string {
  const collapsed = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!collapsed) return "<empty>";
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen)}...` : collapsed;
}

/**
 * The push.clients6.google.com finalize endpoint answers HTTP 200 with a bare
 * `/contrib_service/...` path while still labelling the response
 * `content-type: text/html`. The body is authoritative: a syntactically valid
 * upload path means the upload succeeded and must never be read as an auth
 * failure (doing so cooled pooled accounts and produced bogus
 * "No healthy pro accounts" errors).
 */
export function isUploadPathBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (!trimmed.startsWith("/")) return false;
  if (/\s/.test(trimmed)) return false;
  return !/</.test(trimmed);
}

function isHtmlBody(text: string): boolean {
  return /^\s*<(?:!doctype|html|head|body)\b/i.test(text);
}

function isHtmlLikeResponse(res: Response, text: string): boolean {
  // Body shape wins over the (unreliable) content type on Google upload hosts.
  if (isUploadPathBody(text)) return false;
  if (isHtmlBody(text)) return true;
  const ct = res.headers.get("content-type") ?? "";
  return /text\/html/i.test(ct);
}

export function isUploadAuthError(err: unknown): boolean {
  if (err instanceof AuthExpiredError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /HTTP (?:401|403)|auth\/HTML|auth redirect|Sign in|AuthExpired/i.test(msg);
}

/** Transient failures are retried with backoff and never cool an account down. */
export function isUploadTransientError(err: unknown): boolean {
  if (isUploadAuthError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/timed out after \d+ms|aborted|abort/i.test(msg)) return false;
  return /HTTP (?:429|5\d\d)|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|getaddrinfo|socket hang up|fetch failed|network error|other side closed/i.test(
    msg,
  );
}

function isUploadRetryableWithAuthRefresh(err: unknown): boolean {
  if (isUploadAuthError(err)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /ProcessFile response did not include an attachment ID/i.test(msg);
}

const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_BACKOFF_MS = [250, 800] as const;

function extractAttachmentIdFromPayload(
  payload: unknown,
  excluded: Set<string>,
): string | null {
  const isCandidateId = (val: unknown): val is string => {
    if (typeof val !== "string") return false;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length < 4 || excluded.has(trimmed)) return false;
    if (/^https?:\/\//i.test(trimmed)) return false;
    return true;
  };
  if (Array.isArray(payload)) {
    // Primary JSPB layout: payload[3][0]
    if (Array.isArray(payload[3]) && isCandidateId(payload[3][0])) return payload[3][0];
    if (Array.isArray(payload[3]) && Array.isArray(payload[3][0]) && isCandidateId(payload[3][0][0])) {
      return payload[3][0][0];
    }
    if (isCandidateId(payload[3])) return payload[3];
    // Alternate JSPB nesting observed across Gemini Web rollouts
    for (const idx of [0, 1, 2, 4]) {
      const slot = payload[idx];
      if (isCandidateId(slot)) return slot;
      if (Array.isArray(slot) && isCandidateId(slot[0])) return slot[0];
    }
  } else if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    for (const key of ["attachmentId", "attachment_id", "fileId", "file_id", "id"]) {
      if (isCandidateId(obj[key])) return obj[key];
    }
  }
  return null;
}

export function extractProcessFileAttachmentId(
  frames: BatchExecuteFrame[],
  rawText: string,
  excludeValues: string[] = [],
): { fileId: string | null; errorCode: number | null } {
  const excluded = new Set(["wrb.fr", "generic", "ProcessFile", ...excludeValues.filter(Boolean)]);
  let errorCode: number | null = null;
  for (const frame of frames) {
    if (frame.errorCode !== null && frame.errorCode !== undefined && errorCode === null) {
      errorCode = frame.errorCode;
    }
    const id = extractAttachmentIdFromPayload(frame.parsed, excluded);
    if (id) return { fileId: id, errorCode };
  }
  // Fallback: direct JSON response ONLY when the response is not already a wrb.fr batchexecute envelope.
  if (frames.length === 0) {
    const cleaned = rawText.replace(/^\)\]\}'\s*/, "").trim();
    if (cleaned.startsWith("[") || cleaned.startsWith("{")) {
      try {
        const parsed = JSON.parse(cleaned) as unknown;
        const id = extractAttachmentIdFromPayload(parsed, excluded);
        if (id) return { fileId: id, errorCode };
      } catch {
        // Ignore non-JSON bodies
      }
    }
  }
  return { fileId: null, errorCode };
}

async function uploadFile(params: {
  client: GeminiHttpClient;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  fileName: string;
  data: Buffer;
  mimeType: string;
  attempt: number;
  signal?: AbortSignal;
}): Promise<{ url: string; mimeType: string; singleShot: boolean }> {
  const pushUrl = params.wiz.uploadUrl || "https://push.clients6.google.com/upload/";
  const startUrlObj = new URL(pushUrl);
  if (params.account.user_index > 0) {
    startUrlObj.searchParams.set("authuser", String(params.account.user_index));
  }
  const startUrl = startUrlObj.toString();
  const uploadHeaders = {
    Origin: "https://gemini.google.com",
    Referer: "https://gemini.google.com/",
    "Sec-Fetch-Site": "same-site",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    "x-tenant-id": "bard-storage",
    ...(params.wiz.pushId ? { "push-id": params.wiz.pushId } : {}),
    ...(params.wiz.pctx ? { "x-client-pctx": params.wiz.pctx } : {}),
  };
  const bytes = params.data.length;

  // Attempt single-shot Scotty upload for small ASCII-named files (<256KB) to eliminate an HTTP RTT.
  // Automatically fall back to the 2-step resumable flow if the server doesn't return an upload path directly.
  const hasNonAsciiFileName = /[^\x20-\x7E]/.test(params.fileName);
  if (!singleShotUnsupported && bytes < SINGLE_SHOT_MAX_BYTES && !hasNonAsciiFileName) {
    const singleStartedAt = performance.now();
    try {
      const singleRes = await params.client.request(params.account.profile, startUrl, {
        method: "POST",
        extraHeaders: {
          ...uploadHeaders,
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "x-goog-upload-protocol": "resumable",
          "x-goog-upload-command": "start, upload, finalize",
          "x-goog-upload-offset": "0",
          "x-goog-upload-header-content-length": String(bytes),
          "x-goog-upload-header-content-type": params.mimeType,
          "x-goog-upload-file-name": params.fileName,
        },
        body: new Uint8Array(params.data),
        signal: params.signal,
      });
      const singleText = (await singleRes.text().catch(() => "")).trim();
      const singleElapsed = Math.round(performance.now() - singleStartedAt);
      if (
        singleRes.ok &&
        isUploadPathBody(singleText) &&
        !detectAuthRedirect(singleRes.url || startUrl, singleRes.status, singleText)
      ) {
        perfLog("upload_start", {
          account_id: params.account.id,
          attempt: params.attempt,
          bytes,
          single_shot: true,
          elapsed_ms: singleElapsed,
          ok: true,
        });
        return { url: singleText, mimeType: params.mimeType, singleShot: true };
      }
      if (singleRes.status === 401 || singleRes.status === 403) {
        perfLog("upload_start", {
          account_id: params.account.id,
          attempt: params.attempt,
          bytes,
          single_shot: true,
          elapsed_ms: singleElapsed,
          ok: false,
          status: singleRes.status,
        });
        throw new Error(`attachment upload start HTTP ${singleRes.status}: ${sanitizeResponseSnippet(singleText)}`);
      }
      if (singleRes.status === 400 || singleRes.status === 405 || singleRes.status === 501) {
        singleShotUnsupported = true;
      }
      perfLog("upload_start", {
        account_id: params.account.id,
        attempt: params.attempt,
        bytes,
        single_shot: true,
        elapsed_ms: singleElapsed,
        ok: false,
        status: singleRes.status,
      });
    } catch (err) {
      if (params.signal?.aborted || isUploadAuthError(err)) throw err;
      perfLog("upload_start", {
        account_id: params.account.id,
        attempt: params.attempt,
        bytes,
        single_shot: true,
        elapsed_ms: Math.round(performance.now() - singleStartedAt),
        ok: false,
      });
      // Fall through to 2-step upload.
    }
  }

  const startStartedAt = performance.now();
  const startRes = await params.client.request(params.account.profile, startUrl, {
    method: "POST",
    extraHeaders: {
      ...uploadHeaders,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(bytes),
    },
    body: `File name: ${params.fileName}`,
    signal: params.signal,
  });
  if (!startRes.ok) {
    perfLog("upload_start", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes,
      single_shot: false,
      elapsed_ms: Math.round(performance.now() - startStartedAt),
      ok: false,
      status: startRes.status,
    });
    const text = await startRes.text().catch(() => "");
    throw new Error(`attachment upload start HTTP ${startRes.status}: ${sanitizeResponseSnippet(text)}`);
  }
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    perfLog("upload_start", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes,
      single_shot: false,
      elapsed_ms: Math.round(performance.now() - startStartedAt),
      ok: false,
      status: startRes.status,
    });
    const body = await startRes.text().catch(() => "");
    if (detectAuthRedirect(startRes.url || startUrl, startRes.status, body) || isHtmlLikeResponse(startRes, body)) {
      throw new Error(
        `attachment upload start auth/HTML response (HTTP ${startRes.status}): ${sanitizeResponseSnippet(body)}`,
      );
    }
    throw new Error(
      `attachment upload did not return x-goog-upload-url (HTTP ${startRes.status}): ${sanitizeResponseSnippet(body)}`,
    );
  }
  await startRes.body?.cancel().catch(() => {});
  perfLog("upload_start", {
    account_id: params.account.id,
    attempt: params.attempt,
    bytes,
    single_shot: false,
    elapsed_ms: Math.round(performance.now() - startStartedAt),
    ok: true,
  });

  const finalizeStartedAt = performance.now();
  const finalRes = await params.client.request(params.account.profile, uploadUrl, {
    method: "POST",
    extraHeaders: {
      ...uploadHeaders,
      "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      "x-goog-upload-command": "upload, finalize",
      "x-goog-upload-offset": "0",
    },
    body: new Uint8Array(params.data),
    signal: params.signal,
  });
  const path = (await finalRes.text()).trim();
  const finalizeElapsed = Math.round(performance.now() - finalizeStartedAt);
  if (!finalRes.ok || !path) {
    perfLog("upload_finalize", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes,
      single_shot: false,
      elapsed_ms: finalizeElapsed,
      ok: false,
      status: finalRes.status,
    });
    throw new Error(
      `attachment upload finalize HTTP ${finalRes.status}: ${sanitizeResponseSnippet(path)}`,
    );
  }
  if (detectAuthRedirect(finalRes.url || uploadUrl, finalRes.status, path) || isHtmlLikeResponse(finalRes, path)) {
    perfLog("upload_finalize", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes,
      single_shot: false,
      elapsed_ms: finalizeElapsed,
      ok: false,
      status: finalRes.status,
    });
    throw new Error(
      `attachment upload finalize auth/HTML response (HTTP ${finalRes.status}): ${sanitizeResponseSnippet(path)}`,
    );
  }
  perfLog("upload_finalize", {
    account_id: params.account.id,
    attempt: params.attempt,
    bytes,
    single_shot: false,
    elapsed_ms: finalizeElapsed,
    ok: true,
  });
  return { url: path, mimeType: params.mimeType, singleShot: false };
}

async function processFile(params: {
  client: GeminiHttpClient;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  url: string;
  fileName: string;
  mimeType: string;
  attempt: number;
  bytes: number;
  singleShot: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  const startedAt = performance.now();
  const inner = JSON.stringify([
    [[params.url, null, 1, params.mimeType], params.fileName, null, null, null, null, null, null, [0]],
    null,
    1,
    [params.wiz.hl || "en"],
  ]);
  const outer = JSON.stringify([null, inner]);
  const qs = new URLSearchParams({
    bl: params.wiz.cfb2h,
    "f.sid": params.wiz.fdrfje,
    hl: params.wiz.hl || "en",
    _reqid: String(nextReqId()),
    rt: "c",
  });
  const url = `https://gemini.google.com/u/${params.account.user_index}/_/BardChatUi/data/assistant.lamda.BardFrontendService/ProcessFile?${qs.toString()}`;
  const body = new URLSearchParams({ "f.req": outer, at: params.wiz.snlm0e }).toString();
  const res = await params.client.request(params.account.profile, url, {
    method: "POST",
    extraHeaders: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Origin: "https://gemini.google.com",
      Referer: `https://gemini.google.com/u/${params.account.user_index}/app`,
      "X-Same-Domain": "1",
      "x-goog-ext-525001261-jspb": params.modelHeaderJson,
    },
    body,
    signal: params.signal,
  });
  const text = await res.text();
  const snippet = sanitizeResponseSnippet(text);
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (!res.ok) {
    perfLog("upload_process_file", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes: params.bytes,
      single_shot: params.singleShot,
      elapsed_ms: elapsedMs,
      ok: false,
      status: res.status,
    });
    throw new Error(`ProcessFile HTTP ${res.status}: ${snippet}`);
  }
  if (detectAuthRedirect(res.url || url, res.status, text) || isHtmlLikeResponse(res, text)) {
    perfLog("upload_process_file", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes: params.bytes,
      single_shot: params.singleShot,
      elapsed_ms: elapsedMs,
      ok: false,
      status: res.status,
    });
    throw new Error(`ProcessFile auth/HTML response (HTTP ${res.status}): ${snippet}`);
  }
  const frames = parseBatchexecuteResponse(text);
  const { fileId, errorCode } = extractProcessFileAttachmentId(frames, text, [
    params.fileName,
    params.mimeType,
    params.url,
  ]);
  if (fileId) {
    perfLog("upload_process_file", {
      account_id: params.account.id,
      attempt: params.attempt,
      bytes: params.bytes,
      single_shot: params.singleShot,
      elapsed_ms: elapsedMs,
      ok: true,
    });
    return fileId;
  }
  perfLog("upload_process_file", {
    account_id: params.account.id,
    attempt: params.attempt,
    bytes: params.bytes,
    single_shot: params.singleShot,
    elapsed_ms: elapsedMs,
    ok: false,
    error_code: errorCode,
  });
  const codePart = errorCode !== null ? ` errorCode=${errorCode}` : "";
  throw new Error(
    `ProcessFile response did not include an attachment ID (HTTP ${res.status}${codePart}): ${snippet}`,
  );
}

/** Upload an in-memory Buffer directly without touching disk. */
export async function uploadBuffer(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  data: Buffer;
  fileName: string;
  mimeType?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onWizRefreshed?: (wiz: WizGlobalData) => void;
}): Promise<UploadedAttachment> {
  const { data, fileName } = params;
  const mimeType = params.mimeType ?? mimeForFile(fileName);
  const timeoutMs = params.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  const attemptUpload = async (wiz: WizGlobalData, attempt: number): Promise<UploadedAttachment> => {
    const combined = combineTimeoutSignal(
      params.signal,
      timeoutMs,
      `attachment upload timed out after ${timeoutMs}ms`,
    );
    try {
      const uploaded = await uploadFile({
        client: params.client,
        wiz,
        account: params.account,
        fileName,
        data,
        mimeType,
        attempt,
        signal: combined.signal,
      });
      const fileId = await processFile({
        client: params.client,
        wiz,
        account: params.account,
        modelHeaderJson: params.modelHeaderJson,
        url: uploaded.url,
        fileName,
        mimeType: uploaded.mimeType,
        attempt,
        bytes: data.length,
        singleShot: uploaded.singleShot,
        signal: combined.signal,
      });
      return {
        url: uploaded.url,
        fileName,
        mimeType: uploaded.mimeType,
        fileId,
        attachmentType: attachmentTypeFor(uploaded.mimeType, fileName),
      };
    } finally {
      combined.cleanup();
    }
  };

  let wiz = params.wiz;
  let lastErr: unknown;
  for (let attempt = 0; attempt < UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await attemptUpload(wiz, attempt);
    } catch (err) {
      lastErr = err;
      if (params.signal?.aborted || attempt === UPLOAD_MAX_ATTEMPTS - 1) throw err;

      const authRefresh = isUploadRetryableWithAuthRefresh(err);
      if (!authRefresh && !isUploadTransientError(err)) throw err;

      if (authRefresh) {
        // Re-sync the cookie jar, then drop the stale WIZ snapshot that was
        // minted with the old session tokens before retrying the upload.
        try {
          await params.client.rotateCookies(params.account.profile, { syncArdia: true });
        } catch {
          // Best effort: a stale jar still gets the WIZ refresh below.
        }
        params.bootstrap.invalidate(params.account);
        wiz = await params.bootstrap.get(params.account, true);
        params.onWizRefreshed?.(wiz);
      } else {
        const delayMs = UPLOAD_BACKOFF_MS[attempt] ?? 800;
        await new Promise<void>((resolve, reject) => {
          if (params.signal?.aborted) {
            reject(params.signal.reason ?? new Error("upload aborted"));
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(params.signal?.reason ?? new Error("upload aborted"));
          };
          const timer = setTimeout(() => {
            params.signal?.removeEventListener("abort", onAbort);
            resolve();
          }, delayMs);
          timer.unref?.();
          params.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  }
  throw lastErr;
}

export async function uploadPath(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  filePath: string;
  data?: Buffer;
  mimeType?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onWizRefreshed?: (wiz: WizGlobalData) => void;
}): Promise<UploadedAttachment> {
  const data = params.data ?? (await readFile(params.filePath));
  const fileName = basename(params.filePath);
  return uploadBuffer({
    client: params.client,
    bootstrap: params.bootstrap,
    wiz: params.wiz,
    account: params.account,
    modelHeaderJson: params.modelHeaderJson,
    data,
    fileName,
    mimeType: params.mimeType,
    signal: params.signal,
    timeoutMs: params.timeoutMs,
    onWizRefreshed: params.onWizRefreshed,
  });
}

export function attachmentPayload(file: UploadedAttachment): unknown[] {
  return [
    [file.url, file.attachmentType, null, file.mimeType, file.fileId],
    file.fileName,
    null,
    null,
    null,
    null,
    null,
    null,
    [0],
  ];
}
