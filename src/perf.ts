import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const PERF_LOG_PATH =
  process.env.GEMINI_WEB_ACP_PERF_LOG ??
  join(homedir(), ".local", "share", "gemini-web-acp", "perf.jsonl");

let dirReady = false;

/**
 * Appends one structured performance event to the local JSONL perf log.
 * Never throws: performance telemetry must not affect the ACP request path.
 */
export function perfLog(kind: string, data: Record<string, unknown> = {}): void {
  try {
    if (!dirReady) {
      mkdirSync(dirname(PERF_LOG_PATH), { recursive: true });
      dirReady = true;
    }
    const event = {
      ts: new Date().toISOString(),
      process_uptime_ms: Math.round(process.uptime() * 1_000),
      kind,
      ...data,
    };
    appendFileSync(PERF_LOG_PATH, `${JSON.stringify(event)}\n`, "utf8");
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
