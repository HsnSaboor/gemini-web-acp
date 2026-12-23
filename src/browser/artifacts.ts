import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { logStderr } from "../config.ts";
import type { BrowserClient } from "./ardia-client.ts";

export interface RawArtifactCandidate {
  kind: "canvas" | "image" | "audio" | "video";
  content?: string;
  url?: string;
  mimeType?: string;
  filenameHint?: string;
}

const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "text/html": ".html",
  "text/plain": ".txt",
};

/** Max raw binary bytes pulled back over Ardia's 1 MiB JSON-line socket (~680 KB -> ~906 KB base64). */
const MAX_INTAB_MEDIA_BYTES = 680 * 1024;

const EXTRACT_ARTIFACTS_EXPR = `(() => {
  const items = [];
  const all = [...document.querySelectorAll('model-response, [data-message-author-role="model"]')];
  const fresh = all.filter((n) => !n.hasAttribute('data-gwa-stale'));
  const root = fresh.length ? fresh[fresh.length - 1] : null;
  if (!root) return items;
  for (const el of root.querySelectorAll('code-immersive-panel, [data-test-id="canvas-content"]')) {
    const text = (el.innerText || '').trim();
    if (text) items.push({ kind: 'canvas', content: text, mimeType: /<html/i.test(text) ? 'text/html' : 'text/plain' });
  }
  for (const img of root.querySelectorAll('img[src^="http"], img[src^="blob:"]')) {
    if (img.naturalWidth >= 256 || img.width >= 256) items.push({ kind: 'image', url: img.src });
  }
  for (const media of root.querySelectorAll('video source[src], video[src], audio source[src], audio[src]')) {
    const src = media.getAttribute('src');
    if (src && !src.startsWith('data:')) {
      const isAudio = Boolean(media.closest('audio')) || media.tagName.toLowerCase() === 'audio';
      items.push({ kind: isAudio ? 'audio' : 'video', url: src });
    }
  }
  return items;
})()`;

function pickExtension(c: RawArtifactCandidate, contentType?: string | null): string {
  const ct = contentType?.split(";")[0]?.trim().toLowerCase();
  if (ct && MIME_EXT[ct]) return MIME_EXT[ct]!;
  if (c.filenameHint) {
    const e = extname(c.filenameHint);
    if (e) return e;
  }
  if (c.mimeType && MIME_EXT[c.mimeType]) return MIME_EXT[c.mimeType]!;
  if (c.url) {
    try {
      const e = extname(new URL(c.url).pathname);
      if (e && e.length <= 5) return e;
    } catch {
      // Ignore malformed URL.
    }
  }
  return c.kind === "canvas" ? ".txt" : c.kind === "image" ? ".png" : c.kind === "audio" ? ".mp3" : ".mp4";
}

function isExpectedMediaMime(kind: RawArtifactCandidate["kind"], contentType: string | null): boolean {
  if (!contentType) return true;
  const ct = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct.startsWith("text/html") || ct.startsWith("application/xhtml")) return false;
  if (kind === "image") return ct.startsWith("image/") || ct === "application/octet-stream";
  if (kind === "audio") return ct.startsWith("audio/") || ct === "application/octet-stream";
  if (kind === "video") return ct.startsWith("video/") || ct === "application/octet-stream";
  return true;
}

async function fetchMediaInTab(
  client: BrowserClient,
  tabId: string,
  url: string,
): Promise<{ buf: Buffer; mimeType: string | null } | null> {
  const expr = `(async () => {
    const res = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > ${MAX_INTAB_MEDIA_BYTES}) return null;
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(fr.error || new Error('FileReader failed'));
      fr.readAsDataURL(blob);
    });
    const idx = dataUrl.indexOf(',');
    if (idx < 0) return null;
    return { base64: dataUrl.slice(idx + 1), mimeType: blob.type || res.headers.get('content-type') || null };
  })()`;
  try {
    const out = await client.evalInTab<{ base64: string; mimeType: string | null } | null>(tabId, expr, {
      timeoutMs: 15_000,
      awaitPromise: true,
    });
    if (!out?.base64) return null;
    return { buf: Buffer.from(out.base64, "base64"), mimeType: out.mimeType };
  } catch {
    return null;
  }
}

/** Captures Canvas blocks & generated media into <cwd>/<artifactDir>/ without overflowing Ardia's 1 MiB socket. */
export async function captureArtifacts(
  client: BrowserClient,
  tabId: string,
  cwd: string,
  artifactDir: string,
  turnId: string,
): Promise<string[]> {
  let candidates: RawArtifactCandidate[] = [];
  try {
    candidates =
      (await client.evalInTab<RawArtifactCandidate[]>(tabId, EXTRACT_ARTIFACTS_EXPR, { timeoutMs: 8000 })) ?? [];
  } catch (err) {
    logStderr("artifacts", `DOM artifact scan failed: ${String(err)}`);
    return [];
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const dir = join(cwd, artifactDir);
  let dirCreated = false;
  const writeArtifact = (filename: string, data: Buffer | string): string => {
    if (!dirCreated) {
      mkdirSync(dir, { recursive: true });
      dirCreated = true;
    }
    const outPath = join(dir, filename);
    if (typeof data === "string") writeFileSync(outPath, data, "utf8");
    else writeFileSync(outPath, data);
    return outPath;
  };

  const saved: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    try {
      if (c.kind === "canvas" && c.content) {
        saved.push(writeArtifact(`${turnId}-${i}${pickExtension(c)}`, c.content));
      } else if (c.url) {
        let fetched: { buf: Buffer; mimeType: string | null } | null = null;
        if (/^https?:\/\//.test(c.url)) {
          try {
            const res = await fetch(c.url, { signal: AbortSignal.timeout(15_000) });
            const ct = res.headers.get("content-type");
            if (res.ok && isExpectedMediaMime(c.kind, ct)) {
              fetched = { buf: Buffer.from(await res.arrayBuffer()), mimeType: ct };
            }
          } catch {
            // Fall through to cookie-authenticated in-tab fetch below.
          }
        }
        if (!fetched && (/^blob:/.test(c.url) || /^https?:\/\//.test(c.url))) {
          const inTab = await fetchMediaInTab(client, tabId, c.url);
          if (inTab && isExpectedMediaMime(c.kind, inTab.mimeType)) {
            fetched = inTab;
          }
        }
        if (fetched && fetched.buf.byteLength > 0) {
          saved.push(writeArtifact(`${turnId}-${i}${pickExtension(c, fetched.mimeType)}`, fetched.buf));
        }
      }
    } catch (err) {
      logStderr("artifacts", `Failed saving artifact #${i}: ${String(err)}`);
    }
  }
  return saved;
}
