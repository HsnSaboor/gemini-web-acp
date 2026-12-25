import { appendFile, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_PERF_LOG_PATH = join(homedir(), ".local", "share", "gemini-web-acp", "perf.jsonl");
const MAX_PERF_LOG_BYTES = 5 * 1024 * 1024;
const ROTATE_CHECK_INTERVAL = 100;

export function resolvePerfLogPath(): string | null {
  const explicit = process.env.GEMINI_WEB_ACP_PERF_LOG?.trim();
  if (explicit) return explicit;
  // Never pollute the live perf log when running under `bun test`.
  if (
    process.env.NODE_ENV === "test" ||
    process.env.BUN_ENV === "test" ||
    process.argv.some((a) => a === "test" || a.endsWith(".test.ts"))
  ) {
    return null;
  }
  return DEFAULT_PERF_LOG_PATH;
}

let dirReadyFor: string | null = null;
let writeCount = 0;

export function maybeRotatePerfLog(path: string, maxBytes = MAX_PERF_LOG_BYTES): boolean {
  try {
    const st = statSync(path);
    if (st.size >= maxBytes) {
      renameSync(path, `${path}.1`);
      return true;
    }
  } catch {
    // ignore missing file or rotation errors
  }
  return false;
}

/**
 * Appends one structured performance event to the local JSONL perf log asynchronously.
 * Never throws or blocks the event loop on the ACP request path.
 */
export function perfLog(kind: string, data: Record<string, unknown> = {}): void {
  const path = resolvePerfLogPath();
  if (!path) return;
  try {
    if (dirReadyFor !== path) {
      mkdirSync(dirname(path), { recursive: true });
      dirReadyFor = path;
    }
    writeCount += 1;
    if (writeCount % ROTATE_CHECK_INTERVAL === 0) {
      maybeRotatePerfLog(path);
    }
    const event = {
      ts: new Date().toISOString(),
      process_uptime_ms: Math.round(process.uptime() * 1_000),
      kind,
      ...data,
    };
    appendFile(path, `${JSON.stringify(event)}\n`, "utf8", () => {
      // ignore diagnostics write failures
    });
  } catch {
    // ignore diagnostics failures
  }
}

export interface PerfTrace {
  mark(phase: string, extra?: Record<string, unknown>): number;
  elapsedMs(): number;
}

export function newPerfTrace(kind: string, base: Record<string, unknown> = {}): PerfTrace {
  const startedAt = performance.now();
  return {
    mark(phase: string, extra: Record<string, unknown> = {}): number {
      const elapsed = Math.round(performance.now() - startedAt);
      perfLog(kind, { ...base, phase, elapsed_ms: elapsed, ...extra });
      return elapsed;
    },
    elapsedMs(): number {
      return Math.round(performance.now() - startedAt);
    },
  };
}
