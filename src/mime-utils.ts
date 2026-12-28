import { extname } from "node:path";

export const MIME_BY_EXT: Record<string, string> = {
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
  ".tex": "application/x-tex",
  ".zip": "application/zip",
  ".gz": "application/gzip",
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

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/x-icon": "ico",
  "image/tiff": "tiff",
  "image/heic": "heic",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/flac": "flac",
  "audio/aac": "aac",
  "audio/opus": "opus",
  "audio/webm": "webm",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/zip": "zip",
  "application/x-zip-compressed": "zip",
  "application/gzip": "gz",
  "application/x-gzip": "gz",
  "application/x-tex": "tex",
  "text/x-tex": "tex",
  "application/octet-stream": "bin",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "text/csv": "csv",
  "application/json": "json",
};

const IMAGE_EXTS: ReadonlySet<string> = new Set(
  Object.entries(MIME_BY_EXT)
    .filter(([, mime]) => mime.startsWith("image/"))
    .map(([ext]) => ext),
);

export const ALLOWED_ARTIFACT_EXTS: ReadonlySet<string> = new Set([
  ...IMAGE_EXTS,
  ".mp4",
  ".webm",
  ".mov",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".flac",
  ".aac",
  ".opus",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".csv",
  ".json",
  ".md",
  ".txt",
  ".html",
  ".tex",
  ".zip",
  ".gz",
]);

const MAX_ARTIFACT_FILENAME_LEN = 200;

export function isImageExt(extOrPath: string): boolean {
  const trimmed = extOrPath.trim().toLowerCase();
  if (!trimmed) return false;
  const ext = extname(trimmed) || (trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
  return IMAGE_EXTS.has(ext);
}

function sanitizeFilenameBase(raw: string): string | null {
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]/g, "");
  const parts = withoutControls.split(/[/\\]+/);
  let base = (parts[parts.length - 1] ?? "").trim();
  if (!base || base === "." || base === "..") return null;
  if (base.length > MAX_ARTIFACT_FILENAME_LEN) {
    const ext = extname(base);
    const keepExt = ext.length > 0 && ext.length <= 16 ? ext : "";
    const stem = base.slice(0, MAX_ARTIFACT_FILENAME_LEN - keepExt.length).trim();
    base = `${stem || "artifact"}${keepExt}`;
  }
  return base;
}

export function parseContentDispositionFilename(header: string | null | undefined): string | null {
  if (!header) return null;
  // Prefer RFC 5987 filename* (UTF-8''...) when present.
  const extMatch = /filename\*\s*=\s*([^;]+)/i.exec(header);
  if (extMatch) {
    let raw = extMatch[1]!.trim();
    const quoted = /^"(.*)"$/.exec(raw);
    if (quoted) raw = quoted[1]!;
    const utf8Prefix = /^[^']*''(.*)$/.exec(raw);
    const encoded = utf8Prefix ? utf8Prefix[1]! : raw;
    let decoded = encoded;
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      // Keep raw value if percent-encoding is malformed.
    }
    const safe = sanitizeFilenameBase(decoded);
    if (safe) return safe;
  }

  const plainMatch = /filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i.exec(header);
  if (plainMatch) {
    const raw = plainMatch[1] !== undefined ? plainMatch[1].replace(/\\(["\\])/g, "$1") : plainMatch[2]!;
    const safe = sanitizeFilenameBase(raw);
    if (safe) return safe;
  }
  return null;
}

function extFromMediaUrl(mediaUrl: string): string | null {
  let pathname = mediaUrl;
  try {
    pathname = new URL(mediaUrl).pathname;
  } catch {
    pathname = mediaUrl.split(/[?#]/)[0] ?? mediaUrl;
  }
  const ext = extname(pathname).toLowerCase();
  return ALLOWED_ARTIFACT_EXTS.has(ext) ? ext : null;
}

export function resolveArtifactFilename(opts: {
  contentDisposition?: string | null;
  filenameHint?: string | null;
  contentType?: string | null;
  mediaUrl: string;
  fallbackBase: string;
}): string {
  const mimeExtRaw = extForMime(opts.contentType, "");
  const mimeExt =
    mimeExtRaw && mimeExtRaw !== "bin" && ALLOWED_ARTIFACT_EXTS.has(`.${mimeExtRaw}`)
      ? `.${mimeExtRaw}`
      : null;
  const resolvedExt = mimeExt ?? extFromMediaUrl(opts.mediaUrl) ?? ".bin";

  const candidateName =
    parseContentDispositionFilename(opts.contentDisposition) ??
    (opts.filenameHint ? sanitizeFilenameBase(opts.filenameHint) : null);
  if (candidateName) {
    const cdExt = extname(candidateName).toLowerCase();
    if (cdExt && ALLOWED_ARTIFACT_EXTS.has(cdExt)) {
      return candidateName;
    }
    const stem = (cdExt ? candidateName.slice(0, -cdExt.length) : candidateName).trim();
    if (stem && stem !== "." && stem !== "..") {
      return sanitizeFilenameBase(`${stem}${resolvedExt}`) ?? `${opts.fallbackBase}${resolvedExt}`;
    }
  }

  return `${opts.fallbackBase}${resolvedExt}`;
}

export function normalizeMimeType(mime?: string | null): string {
  return (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export function mimeForFile(fileName: string, fallback = "application/octet-stream"): string {
  return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? fallback;
}

export function extForMime(mime?: string | null, fallback = "bin"): string {
  const base = normalizeMimeType(mime);
  return EXT_BY_MIME[base] ?? fallback;
}

/**
 * Strip optional `data:<mime>;base64,` URI prefix and return raw base64 + optional detected MIME.
 */
export function stripBase64DataUri(raw: string): { base64: string; mimeType?: string } {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(raw.trim());
  if (match) {
    return {
      mimeType: normalizeMimeType(match[1]),
      base64: match[2] ?? "",
    };
  }
  return { base64: raw };
}
