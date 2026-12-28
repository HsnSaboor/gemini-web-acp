import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isImageExt } from "../mime-utils.ts";

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

const INLINE_VIDEO_EXTS: ReadonlySet<string> = new Set([
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".m4v",
  ".ogv",
  ".avi",
  ".m2t",
  ".m2ts",
]);

const INLINE_AUDIO_EXTS: ReadonlySet<string> = new Set([
  ".mp3",
  ".wav",
  ".ogg",
  ".oga",
  ".flac",
  ".aac",
  ".m4a",
  ".opus",
  ".aiff",
  ".weba",
]);

/**
 * Returns true if the file extension or path is rendered inline by T3 Code
 * using Markdown image syntax `![alt](href)` (images, video, and audio).
 */
export function isInlineMediaExt(extOrPath: string): boolean {
  if (isImageExt(extOrPath)) return true;
  const trimmed = extOrPath.trim().toLowerCase();
  if (!trimmed) return false;
  const ext = extname(trimmed) || (trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
  return INLINE_VIDEO_EXTS.has(ext) || INLINE_AUDIO_EXTS.has(ext);
}

export interface ArtifactManifestEntry {
  file: string;
  mimeType?: string;
  bytes?: number;
  sourceUrl?: string;
  accountId?: string;
  sessionId?: string;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const formatted = value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, "");
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}

function toDisplayPath(cwd: string, filePath: string): { absPath: string; displayPath: string } {
  const absCwd = resolve(cwd);
  const absPath = isAbsolute(filePath) ? filePath : resolve(absCwd, filePath);
  const rel = relative(absCwd, absPath);
  const isInsideCwd =
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !isAbsolute(rel);
  const displayPath = isInsideCwd ? rel.split(sep).join("/").replace(/\\/g, "/") : absPath;
  return { absPath, displayPath };
}

function safeFileSize(filePath: string): number | null {
  try {
    return statSync(filePath).size;
  } catch {
    return null;
  }
}

export function formatArtifactsMarkdown(cwd: string, artifactPaths: string[]): string {
  if (artifactPaths.length === 0) {
    return "";
  }
  const lines = artifactPaths.map((artifactPath) => {
    const { absPath, displayPath } = toDisplayPath(cwd, artifactPath);
    const safeName = basename(absPath).replace(/[\\[\]]/g, "\\$&");
    const safeHref = displayPath.replace(/[\s()<>]/g, (c) =>
      c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c),
    );
    if (isInlineMediaExt(absPath)) {
      return `![${safeName}](${safeHref})`;
    }
    const size = safeFileSize(absPath);
    return size !== null ? `- [${safeName}](${safeHref}) (${formatBytes(size)})` : `- [${safeName}](${safeHref})`;
  });
  return `\n\nSaved artifacts:\n${lines.join("\n")}\n`;
}

export function appendArtifactManifest(dir: string, entries: ArtifactManifestEntry[]): void {
  if (entries.length === 0) {
    return;
  }
  try {
    mkdirSync(dir, { recursive: true });
    const timestamp = new Date().toISOString();
    const lines = entries.map((entry) => JSON.stringify({ timestamp, ...entry }));
    appendFileSync(join(dir, "manifest.jsonl"), `${lines.join("\n")}\n`, "utf8");
  } catch {
    // Best-effort manifest logging must never break a turn.
  }
}
