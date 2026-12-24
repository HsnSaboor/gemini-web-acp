import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { AccountEntry } from "../config.ts";
import { AuthExpiredError, detectAuthRedirect, type BootstrapCache, type WizGlobalData } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";
import { nextReqId, parseBatchexecuteResponse, type BatchExecuteFrame } from "./rpc.ts";

const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

export interface UploadedAttachment {
  url: string;
  fileName: string;
  mimeType: string;
  fileId: string;
  attachmentType: number;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".heic": "image/heic",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "application/xml",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/plain",
  ".jsx": "text/plain",
  ".mjs": "text/plain",
  ".cjs": "text/plain",
  ".py": "text/plain",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".java": "text/plain",
  ".dart": "text/plain",
  ".kt": "text/plain",
  ".c": "text/plain",
  ".h": "text/plain",
  ".cpp": "text/plain",
  ".cc": "text/plain",
  ".hpp": "text/plain",
  ".cs": "text/plain",
  ".rb": "text/plain",
  ".php": "text/plain",
  ".swift": "text/plain",
  ".lua": "text/plain",
  ".vue": "text/plain",
  ".svelte": "text/plain",
  ".toml": "text/plain",
  ".log": "text/plain",
  ".env": "text/plain",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".sql": "text/plain",
  ".css": "text/css",
  ".scss": "text/x-scss",
};

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "py", "go", "rs", "java", "dart", "c", "h",
  "cpp", "cc", "hpp", "cs", "sh", "bash", "zsh", "css", "scss", "html", "yml", "yaml", "toml",
  "xml", "sql", "md", "swift", "kt", "rb", "php", "lua", "vue", "svelte",
]);

export function mimeForFile(fileName: string): string {
  return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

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

function combineUploadSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal?.reason ?? new Error("upload aborted"));
  if (signal) {
    if (signal.aborted) onParentAbort();
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`attachment upload timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onParentAbort);
    },
  };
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
  return /HTTP (?:429|5\d\d)|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|network error|other side closed/i.test(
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
  signal?: AbortSignal;
}): Promise<{ url: string; mimeType: string }> {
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
  const startRes = await params.client.request(params.account.profile, startUrl, {
    method: "POST",
    extraHeaders: {
      ...uploadHeaders,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(params.data.length),
    },
    body: `File name: ${params.fileName}`,
    signal: params.signal,
  });
  if (!startRes.ok) {
    const text = await startRes.text().catch(() => "");
    throw new Error(`attachment upload start HTTP ${startRes.status}: ${sanitizeResponseSnippet(text)}`);
  }
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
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
  if (!finalRes.ok || !path) {
    throw new Error(
      `attachment upload finalize HTTP ${finalRes.status}: ${sanitizeResponseSnippet(path)}`,
    );
  }
  if (detectAuthRedirect(finalRes.url || uploadUrl, finalRes.status, path) || isHtmlLikeResponse(finalRes, path)) {
    throw new Error(
      `attachment upload finalize auth/HTML response (HTTP ${finalRes.status}): ${sanitizeResponseSnippet(path)}`,
    );
  }
  return { url: path, mimeType: params.mimeType };
}

async function processFile(params: {
  client: GeminiHttpClient;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  url: string;
  fileName: string;
  mimeType: string;
  signal?: AbortSignal;
}): Promise<string> {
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
  if (!res.ok) {
    throw new Error(`ProcessFile HTTP ${res.status}: ${snippet}`);
  }
  if (detectAuthRedirect(res.url || url, res.status, text) || isHtmlLikeResponse(res, text)) {
    throw new Error(`ProcessFile auth/HTML response (HTTP ${res.status}): ${snippet}`);
  }
  const frames = parseBatchexecuteResponse(text);
  const { fileId, errorCode } = extractProcessFileAttachmentId(frames, text, [
    params.fileName,
    params.mimeType,
    params.url,
  ]);
  if (fileId) return fileId;
  const codePart = errorCode !== null ? ` errorCode=${errorCode}` : "";
  throw new Error(
    `ProcessFile response did not include an attachment ID (HTTP ${res.status}${codePart}): ${snippet}`,
  );
}

export async function uploadPath(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  filePath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onWizRefreshed?: (wiz: WizGlobalData) => void;
}): Promise<UploadedAttachment> {
  const data = await readFile(params.filePath);
  const fileName = basename(params.filePath);
  const mimeType = mimeForFile(fileName);
  const timeoutMs = params.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  const attemptUpload = async (wiz: WizGlobalData): Promise<UploadedAttachment> => {
    const combined = combineUploadSignal(params.signal, timeoutMs);
    try {
      const uploaded = await uploadFile({
        client: params.client,
        wiz,
        account: params.account,
        fileName,
        data,
        mimeType,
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
      return await attemptUpload(wiz);
    } catch (err) {
      lastErr = err;
      if (params.signal?.aborted || attempt === UPLOAD_MAX_ATTEMPTS - 1) throw err;

      const authRefresh = isUploadRetryableWithAuthRefresh(err);
      if (!authRefresh && !isUploadTransientError(err)) throw err;

      if (authRefresh) {
        // Re-sync the cookie jar, then drop the stale WIZ snapshot that was
        // minted with the old session tokens before retrying the upload.
        try {
          await params.client.rotateCookies(params.account.profile);
        } catch {
          // Best effort: a stale jar still gets the WIZ refresh below.
        }
        params.bootstrap.invalidate(params.account);
        wiz = await params.bootstrap.get(params.account, true);
        params.onWizRefreshed?.(wiz);
      } else {
        await new Promise((resolve) => setTimeout(resolve, UPLOAD_BACKOFF_MS[attempt] ?? 800));
      }
    }
  }
  throw lastErr;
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
