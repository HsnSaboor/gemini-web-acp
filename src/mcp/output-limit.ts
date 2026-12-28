import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Default max UTF-8 byte budget for model-facing MCP text outputs (20 KiB). */
export const DEFAULT_MCP_OUTPUT_MAX_BYTES = 20_480;

/** Default directory where truncated full outputs are spilled for offset/limit reads. */
export const DEFAULT_SPILL_DIR = join(tmpdir(), "gemini-web-acp-spill");

/** Default maximum age of spill files before lazy pruning (2 hours). */
export const DEFAULT_SPILL_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/** Default maximum number of spill files kept in the spill directory. */
export const DEFAULT_SPILL_MAX_FILES = 100;

/** Default minimum interval between lazy prune scans per spill directory (60 seconds). */
export const DEFAULT_SPILL_PRUNE_INTERVAL_MS = 60_000;

const lastPruneAtByDir = new Map<string, number>();

export interface LimitMcpTextOutputOptions {
  /** Max UTF-8 bytes kept inline (head + tail). Defaults to 20,480 bytes (20 KiB). */
  maxBytes?: number;
  /** Directory for full-output spill files. Defaults to `<tmpdir>/gemini-web-acp-spill`. */
  spillDir?: string;
  /** Max age in ms before a spill file is lazily pruned. Defaults to 2 hours. */
  spillMaxAgeMs?: number;
  /** Max spill files retained in `spillDir`. Defaults to 100. */
  spillMaxFiles?: number;
  /** Disable writing a spill file (still performs UTF-8-safe middle truncation). */
  disableSpill?: boolean;
  /** Bypass the 60s per-directory prune throttle (useful in tests). */
  forcePrune?: boolean;
}

export interface LimitMcpTextOutputResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
  omittedChars: number;
  spillPath?: string;
}

/** Returns true if `index` is at a UTF-8 code-point boundary (not a 10xxxxxx continuation byte). */
function isUtf8Boundary(buf: Buffer, index: number): boolean {
  return index <= 0 || index >= buf.length || (buf[index]! & 0xc0) !== 0x80;
}

/** Counts Unicode scalar values (code points) in `buf[start..end)` with zero heap allocations. */
function countUtf8CodePoints(buf: Buffer, start: number, end: number): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    if ((buf[i]! & 0xc0) !== 0x80) count++;
  }
  return count;
}

/**
 * Lazily prunes spill files older than `maxAgeMs` or exceeding `maxFiles` (oldest first).
 * Throttled to at most once per 60s per `spillDir` unless `forcePrune: true` is passed.
 * Best-effort: never throws so cleanup races cannot fail tool calls.
 */
export function pruneSpillDir(
  spillDir: string,
  maxAgeMs = DEFAULT_SPILL_MAX_AGE_MS,
  maxFiles = DEFAULT_SPILL_MAX_FILES,
  nowMs = Date.now(),
  keepPath?: string,
  opts?: { forcePrune?: boolean } | boolean,
): number {
  const forcePrune = typeof opts === "boolean" ? opts : Boolean(opts?.forcePrune);
  if (!forcePrune) {
    const lastPrune = lastPruneAtByDir.get(spillDir);
    if (lastPrune !== undefined && nowMs - lastPrune < DEFAULT_SPILL_PRUNE_INTERVAL_MS) {
      return 0;
    }
  }
  lastPruneAtByDir.set(spillDir, nowMs);

  let removed = 0;
  try {
    const names = readdirSync(spillDir);
    const entries: Array<{ path: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith(".txt")) continue;
      const fullPath = join(spillDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        if (fullPath !== keepPath && maxAgeMs >= 0 && nowMs - st.mtimeMs > maxAgeMs) {
          try {
            unlinkSync(fullPath);
            removed++;
          } catch {
            // Ignore concurrent deletion.
          }
        } else {
          entries.push({ path: fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore ENOENT / stat races.
      }
    }
    if (maxFiles >= 0 && entries.length > maxFiles) {
      entries.sort((a, b) => {
        if (a.path === keepPath) return 1;
        if (b.path === keepPath) return -1;
        return a.mtimeMs - b.mtimeMs;
      });
      const excess = entries.length - maxFiles;
      for (let i = 0; i < excess; i++) {
        if (entries[i]!.path === keepPath) continue;
        try {
          unlinkSync(entries[i]!.path);
          removed++;
        } catch {
          // Ignore concurrent deletion.
        }
      }
    }
  } catch {
    // Directory may not exist yet or be inaccessible; never fail caller.
  }
  return removed;
}

/**
 * UTF-8-safe middle-truncation with bounded temp-file spilling for large MCP text outputs.
 *
 * - Fast path: when `Buffer.byteLength(text, "utf8") <= maxBytes`, returns `text` unchanged
 *   with zero Buffer allocation and zero disk I/O.
 * - Over cap: writes full UTF-8 bytes once to `<spillDir>/<ts>-<rand>.txt`, lazily prunes
 *   stale/excess spill files, and returns `head + marker + tail` split strictly on UTF-8
 *   code-point boundaries (never splitting multi-byte sequences or UTF-16 surrogate pairs).
 */
export function limitMcpTextOutput(
  text: string,
  opts?: LimitMcpTextOutputOptions,
): LimitMcpTextOutputResult {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MCP_OUTPUT_MAX_BYTES;
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (maxBytes <= 0 || originalBytes <= maxBytes) {
    return {
      text,
      truncated: false,
      originalBytes,
      omittedChars: 0,
    };
  }

  const buf = Buffer.from(text, "utf8");
  const headBudget = Math.floor(maxBytes / 2);
  const tailBudget = maxBytes - headBudget;

  let headEnd = headBudget;
  while (headEnd > 0 && !isUtf8Boundary(buf, headEnd)) headEnd--;

  let tailStart = buf.length - tailBudget;
  while (tailStart < buf.length && !isUtf8Boundary(buf, tailStart)) tailStart++;

  const head = buf.subarray(0, headEnd).toString("utf8");
  const tail = buf.subarray(tailStart).toString("utf8");
  const omittedChars = countUtf8CodePoints(buf, headEnd, tailStart);

  let spillPath: string | undefined;
  if (!opts?.disableSpill) {
    const spillDir = opts?.spillDir ?? DEFAULT_SPILL_DIR;
    const spillMaxAgeMs = opts?.spillMaxAgeMs ?? DEFAULT_SPILL_MAX_AGE_MS;
    const spillMaxFiles = opts?.spillMaxFiles ?? DEFAULT_SPILL_MAX_FILES;
    try {
      mkdirSync(spillDir, { recursive: true, mode: 0o700 });
      let writtenPath: string | undefined;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = join(spillDir, `${Date.now()}-${randomBytes(4).toString("hex")}.txt`);
        try {
          writeFileSync(candidate, buf, { mode: 0o600, flag: "wx" });
          writtenPath = candidate;
          break;
        } catch (err) {
          if ((err as { code?: string })?.code === "EEXIST") continue;
          throw err;
        }
      }
      if (writtenPath) {
        spillPath = writtenPath;
        pruneSpillDir(
          spillDir,
          spillMaxAgeMs,
          spillMaxFiles,
          Date.now(),
          writtenPath,
          { forcePrune: opts?.forcePrune },
        );
      }
    } catch {
      spillPath = undefined;
    }
  }

  const marker = spillPath
    ? `\n\n… [${omittedChars} chars truncated — full output saved to ${spillPath} (read with offset/limit)] …\n\n`
    : `\n\n… [${omittedChars} chars truncated] …\n\n`;

  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    originalBytes: buf.length,
    omittedChars,
    ...(spillPath ? { spillPath } : {}),
  };
}
