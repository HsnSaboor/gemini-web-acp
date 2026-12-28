import { appendFileSync, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { appendArtifactManifest, type ArtifactManifestEntry } from "../acp/artifact-format.ts";
import { logStderr, type AccountEntry } from "../config.ts";
import { normalizeMimeType, resolveArtifactFilename } from "../mime-utils.ts";
import { deepGet, jspbField } from "./channel.ts";
import type { GeminiHttpClient } from "./client.ts";
import { CUSTOM_MCP_EXTENSION_PREFIX } from "./custom-mcp.ts";

// Verified against live Gemini Web client bundles (`_.g8e`, `H8e`, `G8e`, `I8e`, `ugi`).
const NATIVE_MEDIA_HOST_RE =
  /^(?:(?:lh[3-6](?:-(?:tt|gm|d[a-gz]))?|lh7-(?:us|eu|rt|qw|xx|ty)|gz[01])\.(?:googleusercontent|google)\.com|lh[3-6]\.ggpht\.com|lh3-d[a-gz]\.sandbox\.google\.com|(?:work|contribution(?:-(?:autopush|staging|rt|qw))?)\.fife\.usercontent\.google\.com)$/i;

const NATIVE_MEDIA_PATH_RE = /^(?:\/u\/\d+)?\/(?:(?:rd-|ro-)?gg(?:-dl)?|gg-static)\//i;

const CONTRIBUTION_FILE_HOST_RE =
  /^(?:contribution(?:-(?:gemini|autopush(?:-qual)?))?(?:-(?:qw|rt))?|drive)\.usercontent\.(?:google|corp\.google)\.com$/i;

// Explicit allowlist for `?alr=yes` text/plain redirect hops (prevents SSRF / cookie leaks).
const ALLOWED_ALR_HOP_HOST_RE =
  /^(?:(?:[a-z0-9-]+\.)*(?:googleusercontent\.com|usercontent\.google\.com|ggpht\.com)|storage\.googleapis\.com)$/i;

const THOUGHT_SIGNATURE_RE = /(?:^|[/?&=])thought_signature_[^&/]*\.pb(?:$|[&#])/i;

const MAX_ALR_HOPS = 10;
const MAX_ALR_TEXT_BYTES = 8_192;
const ARTIFACT_DOWNLOAD_CONCURRENCY = 3;
const FRAME_DUMP_PATH = "/tmp/gemini-frames.jsonl";

export interface DiscoveredMedia {
  url: string;
  filenameHint?: string;
  mimeTypeHint?: string;
}

export type ConfirmCardKind =
  | "mcp"
  | "vm_internet"
  | "browser_consent"
  | "commerce"
  | "oauth"
  | "native_action";

export interface ConfirmCardInfo {
  kind: ConfirmCardKind;
  message: string;
  supportsTextConfirm?: boolean;
  header?: string;
  body?: string;
  origin?: string;
  authUrl?: string;
}

export function isThoughtSignatureArtifact(url: string, mimeType?: string | null, filename?: string | null): boolean {
  if (normalizeMimeType(mimeType) === "application/protobuf") return true;
  if (filename && /^thought_signature_.*\.pb$/i.test(filename.trim())) return true;
  return THOUGHT_SIGNATURE_RE.test(url);
}

/**
 * Rewrites Gemini Web audio stream URLs (`=m140`) to direct download (`=dv`) without `alr`,
 * matching client `kog` in `_.nog`.
 */
export function normalizeMediaDownloadUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.pathname.endsWith("=m140")) {
      u.pathname = `${u.pathname.slice(0, -5)}=dv`;
      u.searchParams.delete("alr");
      return u.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function isSupportedNativeMediaUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    return NATIVE_MEDIA_HOST_RE.test(u.hostname) && NATIVE_MEDIA_PATH_RE.test(u.pathname);
  } catch {
    return false;
  }
}

export function isSupportedContributionFileUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:") return false;
    return CONTRIBUTION_FILE_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

export function isSupportedArtifactUrl(rawUrl: string): boolean {
  return isSupportedNativeMediaUrl(rawUrl) || isSupportedContributionFileUrl(rawUrl);
}

export function isAllowedAlrHopUrl(rawUrl: string): boolean {
  if (isSupportedArtifactUrl(rawUrl)) return true;
  try {
    const u = new URL(rawUrl);
    return u.protocol === "https:" && ALLOWED_ALR_HOP_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

export function mergeDiscoveredMedia(target: Map<string, DiscoveredMedia>, item: DiscoveredMedia): void {
  const prev = target.get(item.url);
  if (!prev) {
    target.set(item.url, { ...item });
    return;
  }
  if (!prev.filenameHint && item.filenameHint) prev.filenameHint = item.filenameHint;
  if (!prev.mimeTypeHint && item.mimeTypeHint) prev.mimeTypeHint = item.mimeTypeHint;
}

/**
 * Collects all downloadable user media & VM file artifacts from a candidate JSPB node:
 * 1. Explicit File/Artifact cards at `candidate[12][34][i][1]["157"]` (`$Kd` -> `ZKd`)
 * 2. Generated image tuples at `candidate[12][7]` (extracting filename & MIME hints)
 * 3. VM `google:show_file` entries at `candidate[12]` field 59 (`jspbField(rich, 58)` -> extension key `"59"`)
 * 4. Recursive fallback over `candidate[12]` matching verified native media & contribution hosts
 * Always filters out internal `thought_signature_*.pb` (`application/protobuf`) blobs.
 */
export function collectCandidateMedia(candidate: unknown[]): DiscoveredMedia[] {
  const rich = deepGet(candidate, [12]);
  if (!Array.isArray(rich)) return [];

  const byUrl = new Map<string, DiscoveredMedia>();
  const add = (rawUrl: string, filenameHint?: string, mimeTypeHint?: string) => {
    if (!rawUrl || !isSupportedArtifactUrl(rawUrl)) return;
    if (isThoughtSignatureArtifact(rawUrl, mimeTypeHint, filenameHint)) return;
    const url = normalizeMediaDownloadUrl(rawUrl);
    mergeDiscoveredMedia(byUrl, {
      url,
      ...(filenameHint ? { filenameHint } : {}),
      ...(mimeTypeHint ? { mimeTypeHint } : {}),
    });
  };

  // 1. Explicit File / Artifact cards at candidate[12][34][i][1]["157"].
  const cards = jspbField(rich, 34);
  if (Array.isArray(cards)) {
    for (const raw of cards) {
      if (!Array.isArray(raw) || raw.length < 2) continue;
      const bundle = raw[1];
      if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) continue;
      const fileCard = (bundle as Record<string, unknown>)["157"];
      if (!Array.isArray(fileCard)) continue;
      const title = typeof fileCard[1] === "string" ? fileCard[1].trim() : undefined;
      const mimeType = typeof fileCard[4] === "string" ? fileCard[4].trim() : undefined;
      const url = typeof fileCard[5] === "string" ? fileCard[5].trim() : "";
      if (url) add(url, title, mimeType);
    }
  }

  // 2. Generated image tuples in candidate[12][7] carry filename at [2], URL at [3], MIME at [11].
  const walkGenerated = (node: unknown) => {
    if (!Array.isArray(node)) return;
    if (
      node.length >= 12 &&
      typeof node[2] === "string" &&
      typeof node[3] === "string" &&
      isSupportedArtifactUrl(node[3])
    ) {
      const mime = typeof node[11] === "string" ? node[11] : undefined;
      add(node[3], node[2], mime);
    }
    for (const el of node) {
      if (Array.isArray(el)) walkGenerated(el);
    }
  };
  if (rich[7]) walkGenerated(rich[7]);

  // 3. Explicit VM show_file entries at candidate[12] field 59 (0-based index 58 -> extension key "59").
  // Live shape: [[["[file-tag: name]", null, [null, 9, filename, ..., ["", url, ""], ..., mimeType]]]]
  const extractVmFileUrl = (slot: unknown): string | null => {
    if (typeof slot === "string") {
      const trimmed = slot.trim();
      return isSupportedArtifactUrl(trimmed) ? trimmed : null;
    }
    if (Array.isArray(slot)) {
      for (const el of slot) {
        if (typeof el === "string") {
          const trimmed = el.trim();
          if (isSupportedArtifactUrl(trimmed)) return trimmed;
        }
      }
    }
    return null;
  };
  const walkVmFiles = (node: unknown) => {
    if (!Array.isArray(node)) return;
    if (node.length >= 8 && typeof node[2] === "string") {
      const url = extractVmFileUrl(node[7]);
      if (url) {
        const filename = node[2].trim() || undefined;
        const mime = typeof node[11] === "string" ? node[11].trim() || undefined : undefined;
        add(url, filename, mime);
        return;
      }
    }
    for (const el of node) {
      if (Array.isArray(el)) walkVmFiles(el);
    }
  };
  const vmFiles = jspbField(rich, 58);
  if (vmFiles !== undefined) walkVmFiles(vmFiles);

  // 4. Recursive sweep of candidate[12] for any remaining media/file URLs (excluding protobuf blobs).
  const sweep = (node: unknown) => {
    if (typeof node === "string") {
      if (node.startsWith("https://")) add(node);
      return;
    }
    if (Array.isArray(node)) {
      // Skip protobuf tuple entries (`[null, 3, "thought_signature_...", ..., "application/protobuf"]`).
      if (
        node.length >= 12 &&
        typeof node[11] === "string" &&
        normalizeMimeType(node[11]) === "application/protobuf"
      ) {
        return;
      }
      for (const el of node) sweep(el);
    } else if (node && typeof node === "object") {
      for (const val of Object.values(node as Record<string, unknown>)) sweep(val);
    }
  };
  sweep(rich);

  return [...byUrl.values()];
}

function collectStringsShallow(node: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length > 32) return;
  if (typeof node === "string") {
    if (node.trim()) out.push(node.trim());
    return;
  }
  if (Array.isArray(node)) {
    for (const el of node) collectStringsShallow(el, out, depth + 1);
  }
}

const VM_INTERNET_RE =
  /\b(?:internet access|request_internet_access|outbound internet|vm network|sandbox network|network access|turn on internet|enable internet|connect to the internet)\b/i;

/**
 * Classifies confirmation cards inside `candidate[12][34]` with 100% browser parity:
 * - `"158"` -> Cloud Browser / web actuation consent (`browser_consent`)
 * - `"167"` -> Commerce / purchase confirmation (`commerce`)
 * - `"172"` -> OAuth / external authorization (`oauth`)
 * - `"154"` -> Tool / action confirmation, discriminated into `mcp`, `vm_internet`, or `native_action`
 * Note: `"157"` (file/artifact card) is non-blocking and intentionally ignored here.
 */
export function classifyConfirmCard(candidate: unknown[]): ConfirmCardInfo | null {
  const rich = deepGet(candidate, [12]);
  if (!Array.isArray(rich)) return null;
  const cards = jspbField(rich, 34);
  if (!Array.isArray(cards)) return null;

  for (const raw of cards) {
    if (!Array.isArray(raw) || raw.length < 2) continue;
    const wrapperMeta = raw[0];
    const bundle = raw[1];
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) continue;
    const obj = bundle as Record<string, unknown>;

    // "158": Cloud Browser / Web Actuation Consent (VKd -> YKd).
    if (Array.isArray(obj["158"])) {
      const card = obj["158"] as unknown[];
      const header = typeof card[1] === "string" ? card[1].trim() : "";
      const body = typeof card[2] === "string" ? card[2].trim() : "";
      const origin = typeof deepGet(card, [8, 3]) === "string" ? (deepGet(card, [8, 3]) as string).trim() : "";
      const detail = [header, body, origin ? `origin: ${origin}` : ""].filter(Boolean).join(" — ");
      return {
        kind: "browser_consent",
        supportsTextConfirm: false,
        header: header || undefined,
        body: body || undefined,
        origin: origin || undefined,
        message: `Gemini Cloud Browser requires your confirmation${detail ? ` (${detail})` : ""}.`,
      };
    }

    // "167": Commerce / Purchase Confirmation (qJd -> zJd).
    if (Array.isArray(obj["167"])) {
      const card = obj["167"] as unknown[];
      const header = typeof card[1] === "string" ? card[1].trim() : "";
      const body = typeof card[2] === "string" ? card[2].trim() : "";
      const detail = [header, body].filter(Boolean).join(": ");
      return {
        kind: "commerce",
        supportsTextConfirm: false,
        header: header || undefined,
        body: body || undefined,
        message: `Gemini Web requires confirming a purchase/commerce action${detail ? ` (${detail})` : ""}.`,
      };
    }

    // "172": OAuth / External Authorization (kJd -> mJd).
    if (Array.isArray(obj["172"])) {
      const card = obj["172"] as unknown[];
      const authUrl = typeof card[0] === "string" ? card[0].trim() : "";
      const header = typeof card[3] === "string" ? card[3].trim() : "";
      const body = typeof card[4] === "string" ? card[4].trim() : "";
      const detail = [header, body].filter(Boolean).join(": ");
      return {
        kind: "oauth",
        supportsTextConfirm: false,
        header: header || undefined,
        body: body || undefined,
        authUrl: authUrl || undefined,
        message: `Gemini Web requires external OAuth authorization${detail ? ` (${detail})` : ""}.`,
      };
    }

    // "154": Tool / Action Confirmation (UKd -> XKd).
    if (Array.isArray(obj["154"])) {
      const card = obj["154"] as unknown[];
      const header = typeof card[1] === "string" ? card[1].trim() : "";
      const body = typeof card[2] === "string" ? card[2].trim() : "";
      const metaStrings: string[] = [];
      collectStringsShallow(wrapperMeta, metaStrings);
      const buttonStrings: string[] = [];
      collectStringsShallow(card[6], buttonStrings);
      collectStringsShallow(card[8], buttonStrings);
      const actionStrings: string[] = [...buttonStrings];
      collectStringsShallow(card[7], actionStrings);

      const combinedText = `${header} ${body} ${metaStrings.join(" ")} ${actionStrings.join(" ")}`;
      const hasCustomMcpMeta = metaStrings.some((s) => s.startsWith(CUSTOM_MCP_EXTENSION_PREFIX));
      const hasBobbinAction = actionStrings.some((s) => s.startsWith("bobbin:"));
      const hasNonTextActionUri = buttonStrings.some((s) => /^(?:bobbin|https?|intent|action):/i.test(s));
      const isCustomMcpHeader = !hasBobbinAction && /\bGeminiACP\b/i.test(header);
      const isCustomMcp = hasCustomMcpMeta || isCustomMcpHeader;
      const isBobbinNative =
        !hasCustomMcpMeta && (hasBobbinAction || (metaStrings.length > 0 && !isCustomMcpHeader));

      let kind: ConfirmCardKind;
      if (!hasCustomMcpMeta && VM_INTERNET_RE.test(combinedText)) {
        kind = "vm_internet";
      } else if (isCustomMcp) {
        kind = "mcp";
      } else if (isBobbinNative) {
        kind = "native_action";
      } else {
        // Legacy/minimal "154" card with no wrapper metadata defaults to custom MCP for compatibility.
        kind = "mcp";
      }

      const supportsTextConfirm =
        (kind === "mcp" || kind === "vm_internet") && !hasBobbinAction && !hasNonTextActionUri;

      const detail = [header, body].filter(Boolean).join(": ");
      const label =
        kind === "vm_internet"
          ? "Gemini Cloud VM requires confirming outbound internet access"
          : kind === "native_action"
            ? "Gemini Web requires confirming a native action"
            : "Gemini Web requires confirming a custom app action";
      return {
        kind,
        supportsTextConfirm,
        header: header || undefined,
        body: body || undefined,
        message: `${label}${detail ? ` (${detail})` : ""}.`,
      };
    }
  }

  return null;
}

/**
 * Opt-in wire frame logger (`GEMINI_HTTP_DUMP_NON_TEXT=1`) for capturing non-text
 * candidate media/card structures without overhead in normal runs.
 */
export function maybeDumpNonTextFrame(candidate: unknown[]): void {
  if (process.env.GEMINI_HTTP_DUMP_NON_TEXT !== "1") return;
  const rich = deepGet(candidate, [12]);
  if (!Array.isArray(rich)) return;
  const media = collectCandidateMedia(candidate);
  const confirm = classifyConfirmCard(candidate);
  const cards = jspbField(rich, 34);
  const cardKeys: string[] = [];
  if (Array.isArray(cards)) {
    for (const raw of cards) {
      if (Array.isArray(raw) && raw[1] && typeof raw[1] === "object" && !Array.isArray(raw[1])) {
        cardKeys.push(...Object.keys(raw[1] as Record<string, unknown>));
      }
    }
  }
  if (media.length === 0 && !confirm && cardKeys.length === 0) return;
  try {
    appendFileSync(
      FRAME_DUMP_PATH,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        cardKeys,
        confirm,
        media: media.map((m) => ({
          host: (() => {
            try {
              return new URL(m.url).hostname;
            } catch {
              return "invalid";
            }
          })(),
          filenameHint: m.filenameHint ?? null,
          mimeTypeHint: m.mimeTypeHint ?? null,
        })),
      })}\n`,
      "utf8",
    );
  } catch {
    // Ignore debug dump I/O errors.
  }
}

export interface DownloadArtifactsOptions {
  client: GeminiHttpClient;
  account: AccountEntry;
  cwd: string;
  artifactDir: string;
  items: DiscoveredMedia[];
  maxBytes: number;
  stallTimeoutMs: number;
  sessionId?: string;
  signal?: AbortSignal;
}

function appendAlrParam(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (!u.searchParams.has("alr")) u.searchParams.set("alr", "yes");
    return u.toString();
  } catch {
    return rawUrl;
  }
}

/**
 * Multi-login Google cookies default to `authuser=0`; accounts at `user_index > 0`
 * (e.g. `/u/4/`) get HTTP 403 on `contribution.usercontent.google.com/download` and
 * `lh3.googleusercontent.com/gg/...` unless `authuser=<user_index>` is included.
 */
function appendAuthUserParam(rawUrl: string, userIndex?: number): string {
  if (typeof userIndex !== "number" || !Number.isInteger(userIndex) || userIndex <= 0) {
    return rawUrl;
  }
  try {
    const u = new URL(rawUrl);
    if (/^\/u\/\d+\//.test(u.pathname) || u.searchParams.has("authuser")) return rawUrl;
    u.searchParams.set("authuser", String(userIndex));
    return u.toString();
  } catch {
    return rawUrl;
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchWithAlrRedirects(params: {
  client: GeminiHttpClient;
  profile: string;
  userIndex?: number;
  initialUrl: string;
  controller: AbortController;
  stallTimeoutMs: number;
  skipAlr?: boolean;
  extraHeaders?: Record<string, string>;
}): Promise<{ res: Response; finalUrl: string } | null> {
  const { client, profile, userIndex, initialUrl, controller, stallTimeoutMs, skipAlr, extraHeaders } = params;
  const baseUrl = appendAuthUserParam(initialUrl, userIndex);
  const useAlr = !skipAlr && isSupportedNativeMediaUrl(baseUrl) && !baseUrl.includes("=dv");
  let currentUrl = useAlr ? appendAlrParam(baseUrl) : baseUrl;
  const seenUrls = new Set<string>([currentUrl]);
  let triedWithoutAlr = false;

  for (let hop = 0; hop < MAX_ALR_HOPS; hop += 1) {
    const hopTimer = setTimeout(() => {
      controller.abort(new Error(`artifact header/redirect timed out after ${stallTimeoutMs}ms`));
    }, stallTimeoutMs);
    hopTimer.unref?.();
    let res: Response;
    try {
      res = await client.request(profile, currentUrl, {
        method: "GET",
        redirect: "follow",
        headers: extraHeaders,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(hopTimer);
    }

    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      if (hop === 0 && useAlr && !triedWithoutAlr && (res.status === 400 || res.status === 404)) {
        triedWithoutAlr = true;
        currentUrl = baseUrl;
        seenUrls.add(currentUrl);
        continue;
      }
      logStderr(
        "gemini-http",
        `Artifact download HTTP ${res.status} on hop ${hop} (${(() => {
          try {
            return new URL(currentUrl).hostname;
          } catch {
            return "invalid-url";
          }
        })()})`,
      );
      return null;
    }

    const ct = normalizeMimeType(res.headers.get("content-type"));
    if (useAlr && !triedWithoutAlr && ct === "text/plain" && isSupportedNativeMediaUrl(currentUrl)) {
      const readTimer = setTimeout(() => {
        controller.abort(new Error(`artifact ALR body timed out after ${stallTimeoutMs}ms`));
      }, stallTimeoutMs);
      readTimer.unref?.();
      let bodyText: string | null = null;
      try {
        bodyText = await readBoundedText(res, MAX_ALR_TEXT_BYTES);
      } finally {
        clearTimeout(readTimer);
      }
      const nextUrl = bodyText?.trim() ?? "";
      if (nextUrl && isAllowedAlrHopUrl(nextUrl) && !seenUrls.has(nextUrl)) {
        seenUrls.add(nextUrl);
        currentUrl = nextUrl;
        continue;
      }
      logStderr(
        "gemini-http",
        `Artifact ALR redirect rejected on hop ${hop} (next=${nextUrl ? nextUrl.slice(0, 80) : "empty"})`,
      );
      return null;
    }
    return { res, finalUrl: currentUrl };
  }
  logStderr("gemini-http", `Artifact ALR redirect exceeded ${MAX_ALR_HOPS} hops`);
  return null;
}

async function streamBodyToFile(params: {
  res: Response;
  partPath: string;
  append: boolean;
  initialBytes: number;
  maxBytes: number;
  stallTimeoutMs: number;
  controller: AbortController;
}): Promise<number> {
  const { res, partPath, append, initialBytes, maxBytes, stallTimeoutMs, controller } = params;
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && initialBytes + declared > maxBytes) {
      res.body?.cancel().catch(() => {});
      throw new Error(`Artifact exceeds max_bytes limit (${initialBytes + declared} > ${maxBytes})`);
    }
  }

  let totalBytes = initialBytes;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error(`artifact download stalled for ${stallTimeoutMs}ms`));
    }, stallTimeoutMs);
    stallTimer.unref?.();
  };

  resetStall();
  const ws = createWriteStream(partPath, { flags: append ? "a" : "w" });
  const wsError = new Promise<never>((_, reject) => {
    ws.once("error", reject);
  });
  // Prevent unhandledRejection if ws errors outside an active race.
  wsError.catch(() => {});

  try {
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error(`Artifact exceeds max_bytes limit (${totalBytes} > ${maxBytes})`);
      }
      if (!ws.write(buf)) {
        await Promise.race([
          new Promise<void>((resolve) => ws.once("drain", resolve)),
          wsError,
        ]);
      }
    } else {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), wsError]);
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          resetStall();
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            reader.cancel().catch(() => {});
            throw new Error(`Artifact exceeds max_bytes limit (${totalBytes} > ${maxBytes})`);
          }
          if (!ws.write(value)) {
            await Promise.race([
              new Promise<void>((resolve) => ws.once("drain", resolve)),
              wsError,
            ]);
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    await Promise.race([
      new Promise<void>((resolve) => ws.end(() => resolve())),
      wsError,
    ]);
    return totalBytes;
  } catch (err) {
    ws.destroy();
    if (!ws.closed) {
      await new Promise<void>((resolve) => ws.once("close", resolve));
    }
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
  }
}

/**
 * Streams discovered artifacts to disk with:
 * - Authenticated `client.request()` (uTLS + rotating cookie jar, zero external binaries)
 * - `?alr=yes` `text/plain` Application-Level Redirect support (up to 10 hops, host-allowlisted)
 * - Atomic `.part` -> `renameSync` writes with chunk-reset stall timeout
 * - 1 automatic `Range` resume retry on transient mid-stream drops (with `Content-Range` check)
 * - Bounded concurrency (3 parallel downloads) + `maxBytes` guard + `manifest.jsonl`
 */
export async function downloadArtifactsStreamed(opts: DownloadArtifactsOptions): Promise<string[]> {
  if (opts.items.length === 0) return [];
  const dir = join(opts.cwd, opts.artifactDir);
  mkdirSync(dir, { recursive: true });

  const results: Array<{ path: string; entry: ArtifactManifestEntry } | null> = new Array(opts.items.length).fill(null);
  const usedNames = new Set<string>();
  const batchTs = Date.now();
  let nextIdx = 0;

  const reserveUniquePath = (baseFilename: string): string => {
    let candidate = baseFilename;
    let suffix = 2;
    while (usedNames.has(candidate.toLowerCase()) || existsSync(join(dir, candidate))) {
      const dot = baseFilename.lastIndexOf(".");
      candidate =
        dot > 0
          ? `${baseFilename.slice(0, dot)}-${suffix}${baseFilename.slice(dot)}`
          : `${baseFilename}-${suffix}`;
      suffix += 1;
    }
    usedNames.add(candidate.toLowerCase());
    return join(dir, candidate);
  };

  const downloadOne = async (idx: number): Promise<void> => {
    if (opts.signal?.aborted) return;
    const item = opts.items[idx]!;
    const fallbackBase = `gemini-${batchTs}-${idx + 1}`;
    const partPath = join(dir, `.${fallbackBase}-${process.pid}.part`);

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(opts.signal?.reason ?? new Error("artifact download aborted"));
    if (opts.signal) opts.signal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const fetched = await fetchWithAlrRedirects({
        client: opts.client,
        profile: opts.account.profile,
        userIndex: opts.account.user_index,
        initialUrl: item.url,
        controller,
        stallTimeoutMs: opts.stallTimeoutMs,
      });
      if (!fetched) return;

      const contentType = fetched.res.headers.get("content-type") ?? item.mimeTypeHint ?? null;
      const contentDisposition = fetched.res.headers.get("content-disposition");
      const finalName = resolveArtifactFilename({
        contentDisposition,
        filenameHint: item.filenameHint,
        contentType,
        mediaUrl: fetched.finalUrl,
        fallbackBase,
      });

      let bytes = 0;
      try {
        bytes = await streamBodyToFile({
          res: fetched.res,
          partPath,
          append: false,
          initialBytes: 0,
          maxBytes: opts.maxBytes,
          stallTimeoutMs: opts.stallTimeoutMs,
          controller,
        });
      } catch (firstErr) {
        // Attempt 1 Range resume if partial bytes were written and parent didn't cancel.
        const partialBytes = (() => {
          try {
            return statSync(partPath).size;
          } catch {
            return 0;
          }
        })();
        if (
          partialBytes > 0 &&
          partialBytes < opts.maxBytes &&
          !opts.signal?.aborted &&
          !String(firstErr).includes("max_bytes")
        ) {
          const resumeController = new AbortController();
          const onResumeAbort = () => resumeController.abort(opts.signal?.reason);
          if (opts.signal) opts.signal.addEventListener("abort", onResumeAbort, { once: true });
          try {
            const resumed = await fetchWithAlrRedirects({
              client: opts.client,
              profile: opts.account.profile,
              userIndex: opts.account.user_index,
              initialUrl: fetched.finalUrl,
              controller: resumeController,
              stallTimeoutMs: opts.stallTimeoutMs,
              skipAlr: true,
              extraHeaders: { Range: `bytes=${partialBytes}-` },
            });
            const contentRange = resumed?.res.headers.get("content-range") ?? "";
            if (
              resumed &&
              resumed.res.status === 206 &&
              (!contentRange || contentRange.startsWith(`bytes ${partialBytes}-`))
            ) {
              bytes = await streamBodyToFile({
                res: resumed.res,
                partPath,
                append: true,
                initialBytes: partialBytes,
                maxBytes: opts.maxBytes,
                stallTimeoutMs: opts.stallTimeoutMs,
                controller: resumeController,
              });
            } else {
              resumed?.res.body?.cancel().catch(() => {});
              throw firstErr;
            }
          } finally {
            if (opts.signal) opts.signal.removeEventListener("abort", onResumeAbort);
          }
        } else {
          throw firstErr;
        }
      }

      const finalPath = reserveUniquePath(finalName);
      renameSync(partPath, finalPath);
      results[idx] = {
        path: finalPath,
        entry: {
          file: finalPath,
          mimeType: normalizeMimeType(contentType) || undefined,
          bytes,
          sourceUrl: item.url,
          accountId: opts.account.id,
          sessionId: opts.sessionId,
        },
      };
    } catch (err) {
      try {
        unlinkSync(partPath);
      } catch {
        // Ignore cleanup errors.
      }
      logStderr("gemini-http", `Artifact download failed (${item.url}): ${String(err)}`);
    } finally {
      if (opts.signal) opts.signal.removeEventListener("abort", onParentAbort);
    }
  };

  const workerCount = Math.min(ARTIFACT_DOWNLOAD_CONCURRENCY, opts.items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= opts.items.length || opts.signal?.aborted) break;
        await downloadOne(idx);
      }
    }),
  );

  const savedPaths: string[] = [];
  const manifestEntries: ArtifactManifestEntry[] = [];
  for (const r of results) {
    if (!r) continue;
    savedPaths.push(r.path);
    manifestEntries.push(r.entry);
  }
  appendArtifactManifest(dir, manifestEntries);
  return savedPaths;
}
