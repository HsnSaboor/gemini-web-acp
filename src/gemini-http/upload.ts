import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import type { AccountEntry } from "../config.ts";
import type { BootstrapCache, WizGlobalData } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";
import { nextReqId, parseBatchexecuteResponse } from "./rpc.ts";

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
  const ext = extname(fileName).replace(/^\./, "").toLowerCase();
  if (CODE_EXTENSIONS.has(ext)) return 16;
  if (mimeType === "application/json") return 5;
  if (mimeType === "application/pdf") return 11;
  if (mimeType.startsWith("image/")) return 1;
  if (mimeType.startsWith("video/")) return 2;
  if (mimeType.startsWith("text/")) return 3;
  if (mimeType.startsWith("audio/")) return 4;
  return 0;
}

async function uploadFile(params: {
  client: GeminiHttpClient;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  fileName: string;
  data: Buffer;
  mimeType: string;
}): Promise<{ url: string; mimeType: string }> {
  const pushUrl = params.wiz.uploadUrl || "https://push.clients6.google.com/upload/";
  const startUrl = params.account.user_index > 0 ? `${pushUrl}?authuser=${params.account.user_index}` : pushUrl;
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
  });
  if (!startRes.ok) {
    const text = await startRes.text().catch(() => "");
    throw new Error(`attachment upload start HTTP ${startRes.status}: ${text.slice(0, 160)}`);
  }
  await startRes.body?.cancel().catch(() => {});
  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("attachment upload did not return x-goog-upload-url");

  const finalRes = await params.client.request(params.account.profile, uploadUrl, {
    method: "POST",
    extraHeaders: {
      ...uploadHeaders,
      "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
      "x-goog-upload-command": "upload, finalize",
      "x-goog-upload-offset": "0",
    },
    body: new Uint8Array(params.data),
  });
  const path = (await finalRes.text()).trim();
  if (!finalRes.ok || !path) {
    throw new Error(`attachment upload finalize HTTP ${finalRes.status}`);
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
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ProcessFile HTTP ${res.status}: ${text.slice(0, 160)}`);
  const frames = parseBatchexecuteResponse(text);
  for (const frame of frames) {
    const payload = frame.parsed;
    if (Array.isArray(payload) && Array.isArray(payload[3]) && typeof payload[3][0] === "string") {
      return payload[3][0];
    }
  }
  throw new Error("ProcessFile response did not include an attachment ID");
}

export async function uploadPath(params: {
  client: GeminiHttpClient;
  bootstrap: BootstrapCache;
  wiz: WizGlobalData;
  account: Pick<AccountEntry, "id" | "profile" | "user_index">;
  modelHeaderJson: string;
  filePath: string;
}): Promise<UploadedAttachment> {
  const data = readFileSync(params.filePath);
  const fileName = basename(params.filePath);
  const mimeType = mimeForFile(fileName);
  const uploaded = await uploadFile({
    client: params.client,
    wiz: params.wiz,
    account: params.account,
    fileName,
    data,
    mimeType,
  });
  const fileId = await processFile({
    client: params.client,
    wiz: params.wiz,
    account: params.account,
    modelHeaderJson: params.modelHeaderJson,
    url: uploaded.url,
    fileName,
    mimeType: uploaded.mimeType,
  });
  return {
    url: uploaded.url,
    fileName,
    mimeType: uploaded.mimeType,
    fileId,
    attachmentType: attachmentTypeFor(uploaded.mimeType, fileName),
  };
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
