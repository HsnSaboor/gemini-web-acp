import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ContentBlock,
  InitializeResponse,
  NewSessionResponse,
  PromptResponse,
  SessionUpdate,
  StopReason,
} from "@agentclientprotocol/sdk";
import { hashFileContent } from "../config.ts";
import type { AcpMcpServerEntry } from "../mcp/t3-proxy.ts";

export type { ContentBlock, InitializeResponse, NewSessionResponse, SessionUpdate, StopReason };

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export interface AcpUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  promptTokens?: number;
  mcpResultTokens?: number;
  mcpCallTokens?: number;
  textOutputTokens?: number;
}

/** Extends ACP PromptResponse with standard `usage` and `_meta` expected by T3 Code & ACP v2 clients. */
export interface AcpPromptResponseWithUsage extends PromptResponse {
  usage: AcpUsage;
  _meta?: Record<string, unknown>;
}

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers?: AcpMcpServerEntry[];
  model?: string;
  permissionMode?: "supervised" | "full-access" | string;
  delegationDepth?: number;
  threadId?: string;
}

export interface AcpPromptParams {
  sessionId: string;
  prompt: ContentBlock[];
}

export interface ExtractedPrompt {
  text: string;
  imagePaths: string[];
  docPaths: string[];
  tempFiles: string[];
}

const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/jpg": ".jpg",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/yaml": ".yaml",
  "application/json": ".json",
  "application/xml": ".xml",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "audio/m4a": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/flac": ".flac",
  "audio/aac": ".aac",
  "audio/opus": ".opus",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

function extForMime(mimeType: unknown): string {
  if (typeof mimeType !== "string" || !mimeType.trim()) return ".bin";
  const normalized = mimeType.split(";")[0]!.trim().toLowerCase();
  return MIME_EXT[normalized] ?? ".bin";
}

const IMAGE_VIDEO_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".svg", ".mp4", ".webm", ".mov"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"]);
const DOC_EXTS = new Set([
  ".txt", ".md", ".markdown", ".pdf", ".doc", ".docx", ".rtf", ".odt", ".pptx",
  ".csv", ".tsv", ".xls", ".xlsx", ".json", ".yaml", ".yml", ".xml", ".html", ".htm",
  ".zip", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs", ".java", ".kt",
  ".dart", ".c", ".cpp", ".h", ".hpp", ".cs", ".rb", ".php", ".sh", ".sql", ".css", ".scss",
]);

const ATTACHED_LINE_RE =
  /^\[Attached (?:image|file|video|audio) "[^"]*" is saved at:\s*([^\]]+?)(?:\s+\(text extracted to:[^\]]+\))?\]$/i;

const TRAILING_WRAPPER_BLOCK_RE =
  /(?:\s*(?:<runtime_info>[\s\S]*?<\/runtime_info>|<pull_request_linking>[\s\S]*?<\/pull_request_linking>|Untrusted captured-window data follows as JSON[\s\S]*?End untrusted captured-window data\.?))+\s*$/i;

function scanTrailingAttachmentLines(scope: string): string[] {
  const cleaned = scope.replace(TRAILING_WRAPPER_BLOCK_RE, "");
  const lines = cleaned.split(/\r?\n/);
  const found: string[] = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const match = trimmed.match(ATTACHED_LINE_RE);
    if (match?.[1]) {
      found.push(match[1]);
    } else {
      break;
    }
  }
  found.reverse();
  return found;
}

/**
 * Extracts only the real trailing `[Attached ... is saved at: <path>]` markers appended by T3 Code
 * immediately before or after `</user_request>` (or at the end of the text block), ignoring any
 * pasted transcripts or quoted attachment lines earlier in the prompt body.
 */
function extractTrailingAttachedPaths(text: string): string[] {
  const closeTag = "</user_request>";
  const closeIdx = text.toLowerCase().lastIndexOf(closeTag);
  if (closeIdx < 0) {
    return scanTrailingAttachmentLines(text);
  }
  const beforeClose = scanTrailingAttachmentLines(text.slice(0, closeIdx));
  const afterClose = scanTrailingAttachmentLines(text.slice(closeIdx + closeTag.length));
  return [...beforeClose, ...afterClose];
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Extracts prompt text plus categorized image/video and doc/code attachment paths. */
export function extractPromptPayload(blocks: ContentBlock[]): ExtractedPrompt {
  const parts: string[] = [];
  const imagePaths: string[] = [];
  const docPaths: string[] = [];
  const tempFiles: string[] = [];
  const seen = new Set<string>();
  // T3 Code sends BOTH a `[Attached image "x.png" is saved at: <path>]` text marker
  // AND a base64 image ContentBlock for the same attachment. Dedupe by content hash so
  // Gemini Web receives exactly one upload per distinct file.
  const seenHashes = new Set<string>();
  const pathHashes = new Map<string, string | null>();

  const hashPath = (path: string): string | null => {
    if (pathHashes.has(path)) return pathHashes.get(path) ?? null;
    const hash = hashFileContent(path);
    pathHashes.set(path, hash);
    return hash;
  };

  const pushPath = (p: string) => {
    const trimmed = p.trim();
    if (!trimmed || seen.has(trimmed)) return;
    try {
      if (!existsSync(trimmed) || !statSync(trimmed).isFile()) return;
    } catch {
      return;
    }
    seen.add(trimmed);
    const ext = extname(trimmed).toLowerCase();
    if (!IMAGE_VIDEO_EXTS.has(ext) && !AUDIO_EXTS.has(ext) && !DOC_EXTS.has(ext)) return;
    const hash = hashPath(trimmed);
    if (hash && seenHashes.has(hash)) return;
    if (hash) seenHashes.add(hash);
    if (IMAGE_VIDEO_EXTS.has(ext)) imagePaths.push(trimmed);
    else docPaths.push(trimmed);
    // Other binary formats (e.g. .apk) remain accessible via local path + pi bash tool.
  };

  const materializeBase64 = (data: string, mimeType: string, prefix: string): string | null => {
    const buffer = Buffer.from(data, "base64");
    const hash = sha256Hex(buffer);
    if (seenHashes.has(hash)) return null;
    const ext = extForMime(mimeType);
    const dir = join(tmpdir(), "gemini-web-acp-uploads");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
    writeFileSync(file, buffer);
    seenHashes.add(hash);
    pathHashes.set(file, hash);
    seen.add(file);
    tempFiles.push(file);
    return file;
  };

  const materialize = (data: string, mimeType: string, bucket: string[]): void => {
    const file = materializeBase64(data, mimeType, "att");
    if (file) bucket.push(file);
  };

  for (const b of blocks) {
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
      for (const attachedPath of extractTrailingAttachedPaths(b.text)) {
        pushPath(attachedPath);
      }
    } else if (b.type === "image" && typeof b.data === "string" && b.data.length > 0) {
      materialize(b.data, b.mimeType, imagePaths);
    } else if (b.type === "audio" && typeof b.data === "string" && b.data.length > 0) {
      const file = materializeBase64(b.data, b.mimeType, "aud");
      if (file) {
        docPaths.push(file);
        parts.push(`[Attached audio saved at: ${file}]`);
      }
    } else if (b.type === "resource_link" && b.uri) {
      if (b.uri.startsWith("file://")) {
        let filePath: string;
        try {
          filePath = fileURLToPath(b.uri);
        } catch {
          try {
            filePath = decodeURIComponent(b.uri.slice(7));
          } catch {
            filePath = b.uri.slice(7);
          }
        }
        pushPath(filePath);
        parts.push(`[resource: ${filePath}]`);
      } else {
        parts.push(`[resource: ${b.name ?? b.uri}]`);
      }
    } else if (b.type === "resource" && b.resource && typeof b.resource === "object") {
      if ("text" in b.resource && typeof b.resource.text === "string") {
        const uri = typeof b.resource.uri === "string" && b.resource.uri ? b.resource.uri : "";
        parts.push(uri ? `[resource: ${uri}]\n${b.resource.text}` : b.resource.text);
      } else if ("blob" in b.resource && typeof b.resource.blob === "string" && b.resource.blob.length > 0) {
        const mime = typeof b.resource.mimeType === "string" ? b.resource.mimeType : "application/octet-stream";
        const ext = extForMime(mime);
        const bucket = IMAGE_VIDEO_EXTS.has(ext) ? imagePaths : docPaths;
        materialize(b.resource.blob, mime, bucket);
        if (typeof b.resource.uri === "string" && b.resource.uri) {
          parts.push(`[resource: ${b.resource.uri}]`);
        }
      }
    }
  }
  return { text: parts.join("\n").trim(), imagePaths, docPaths, tempFiles };
}
