import { existsSync, readFileSync } from "node:fs";
import type {
  AccountUsageSummary,
  DailyStatsRow,
  ExportRow,
  QuotaCalibrationRow,
  SensitivityBreakdown,
  SessionRecord,
  WindowStatsRow,
} from "./db.ts";

export function normalizeLegacyAccountDisplay(accountId: string): string {
  return accountId === "pro-2" ? "pro-2 (legacy)" : accountId;
}

function sanitizeCell(val: string): string {
  return val.replace(/\s+/g, " ").trim();
}

function escapeMarkdownCell(val: string): string {
  return sanitizeCell(val).replaceAll("|", "\\|");
}

function pad(val: string, width: number, right = false): string {
  return right ? val.padStart(width) : val.padEnd(width);
}

function formatTable(headers: string[], rows: string[][], numericCols: Set<number>): string {
  const cleanHeaders = headers.map(sanitizeCell);
  const cleanRows = rows.map((r) => r.map((cell) => sanitizeCell(cell ?? "")));
  const widths = cleanHeaders.map((h, i) =>
    Math.max(h.length, ...cleanRows.map((r) => (r[i] ?? "").length)),
  );
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const head = cleanHeaders.map((h, i) => pad(h, widths[i]!, numericCols.has(i))).join(" | ");
  const body = cleanRows.map((r) =>
    r.map((cell, i) => pad(cell, widths[i]!, numericCols.has(i))).join(" | "),
  );
  return [head, sep, ...body].join("\n");
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function fmtCacheHit(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "-";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "-";
  return `$${usd.toFixed(usd >= 1 ? 2 : 4)}`;
}

export function formatDailyStats(rows: DailyStatsRow[]): string {
  if (rows.length === 0) return "No turns recorded yet.";
  return formatTable(
    [
      "date",
      "mode",
      "turns",
      "input_tok",
      "output_tok",
      "think_tok",
      "eff_tok",
      "cache_%",
      "api_cost",
      "5h_delta",
      "pct/1M",
      "peak_%",
      "429s",
    ],
    rows.map((r) => {
      const delta = r.usage_5h_delta_sum;
      const pctPerM =
        delta !== null && delta !== undefined && r.total_tokens > 0
          ? ((delta / r.total_tokens) * 1_000_000).toFixed(2)
          : "-";
      return [
        r.day,
        r.interaction_mode,
        String(r.turns),
        String(r.total_input_tokens),
        String(r.total_output_tokens),
        String(r.estimated_thinking_tokens ?? 0),
        String(r.total_effective_tokens ?? r.total_tokens),
        fmtCacheHit(r.cache_hit_rate),
        fmtUsd(r.estimated_api_cost_usd),
        delta !== null && delta !== undefined ? `${delta.toFixed(2)}%` : "-",
        pctPerM,
        r.peak_usage_pct !== null ? r.peak_usage_pct.toFixed(1) : "-",
        String(r.rate_limit_hits),
      ];
    }),
    new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  );
}

export function formatWindowStats(rows: WindowStatsRow[]): string {
  if (rows.length === 0) return "No turns recorded yet.";
  return formatTable(
    [
      "window_start",
      "mode",
      "turns",
      "input_tok",
      "output_tok",
      "think_tok",
      "eff_tok",
      "cache_%",
      "api_cost",
      "429s",
    ],
    rows.map((r) => [
      r.window_start,
      r.interaction_mode,
      String(r.turns),
      String(r.total_input_tokens),
      String(r.total_output_tokens),
      String(r.estimated_thinking_tokens ?? 0),
      String(r.total_effective_tokens ?? r.total_tokens),
      fmtCacheHit(r.cache_hit_rate),
      fmtUsd(r.estimated_api_cost_usd),
      String(r.rate_limit_hits),
    ]),
    new Set([2, 3, 4, 5, 6, 7, 8, 9]),
  );
}

function fmtPct(rem: number | null): string {
  return rem !== null ? `${rem.toFixed(1)}%` : "-";
}

function fmtReset(ts: string | null, timeZone?: string): string {
  if (!ts) return "-";
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return sanitizeCell(ts).slice(0, 19);
  if (!timeZone || timeZone === "UTC") {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  const hh = parts.find((p) => p.type === "hour")?.value ?? "00";
  const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${y}-${m}-${d} ${hh === "24" ? "00" : hh}:${mm}`;
}

export function formatAccountUsage(
  rows: AccountUsageSummary[],
  format: "table" | "json" | "md" = "table",
  timeZone?: string,
): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No matching accounts configured.";
  const headers = [
    "account",
    "tier",
    "/u/X",
    "5h_rem",
    "5h_reset",
    "wk_rem",
    "turns",
    "eff_tok",
    "cache_%",
    "api_cost",
    "429s",
  ];
  const cells = rows.map((r) => [
    r.account_id,
    r.tier,
    `/u/${r.user_index}`,
    fmtPct(r.five_hour_remaining_pct),
    fmtReset(r.five_hour_resets_at, timeZone),
    fmtPct(r.weekly_remaining_pct),
    String(r.turns),
    String(r.total_effective_tokens ?? r.total_tokens),
    fmtCacheHit(r.cache_hit_rate),
    fmtUsd(r.estimated_api_cost_usd),
    String(r.rate_limit_hits),
  ]);
  if (format === "md") {
    const line = (vals: string[]) => `| ${vals.map(escapeMarkdownCell).join(" | ")} |`;
    return [line(headers), `| ${headers.map(() => "---").join(" | ")} |`, ...cells.map(line)].join(
      "\n",
    );
  }
  return formatTable(headers, cells, new Set([3, 5, 6, 7, 8, 9, 10]));
}

export function formatUsageBreakdown(
  breakdown: SensitivityBreakdown,
  calibration: QuotaCalibrationRow[],
  format: "table" | "json" | "md" = "table",
): string {
  if (format === "json") {
    return JSON.stringify({ breakdown, calibration }, null, 2);
  }
  const renderTable = (headers: string[], rows: string[][], numericCols: Set<number>) => {
    if (format === "md") {
      const line = (vals: string[]) => `| ${vals.map(escapeMarkdownCell).join(" | ")} |`;
      return [line(headers), `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map(line)].join(
        "\n",
      );
    }
    return formatTable(headers, rows, numericCols);
  };
  const lines: string[] = [];
  lines.push(format === "md" ? "### Sensitivity Breakdown" : "Sensitivity Breakdown:");
  lines.push(
    renderTable(
      ["scenario", "thinking_tok", "eff_tok", "api_cost"],
      [
        [
          "low (tool-aware)",
          String(breakdown.low_tool_aware.thinking_tokens),
          String(breakdown.low_tool_aware.effective_tokens),
          fmtUsd(breakdown.low_tool_aware.api_cost_usd),
        ],
        [
          "current (DB model)",
          String(breakdown.current_db.thinking_tokens),
          String(breakdown.current_db.effective_tokens),
          fmtUsd(breakdown.current_db.api_cost_usd),
        ],
        [
          "uncapped (AA High)",
          String(breakdown.uncapped_aa_high.thinking_tokens),
          String(breakdown.uncapped_aa_high.effective_tokens),
          fmtUsd(breakdown.uncapped_aa_high.api_cost_usd),
        ],
        [
          "jan12_cache_write (proj.)",
          String(breakdown.current_db.thinking_tokens),
          String(breakdown.current_db.effective_tokens),
          `${fmtUsd(breakdown.jan12_cache_write.projected_total_usd)} (+${fmtUsd(breakdown.jan12_cache_write.cache_write_addon_usd)})`,
        ],
      ],
      new Set([1, 2, 3]),
    ),
  );
  lines.push(
    `Flags: turns=${breakdown.turns}, downgraded(tier)=${breakdown.downgraded_turns}, context_overflow(>1M)=${breakdown.context_overflow_turns}`,
  );
  if (calibration.length > 0) {
    lines.push("");
    lines.push(
      format === "md"
        ? "### Quota Calibration (reset-safe monotonic positive deltas)"
        : "Quota Calibration (reset-safe monotonic positive deltas):",
    );
    lines.push(
      renderTable(
        ["account", "window", "snaps", "resets", "mono_delta_%", "used_%", "rem_%"],
        calibration.map((c) => [
          normalizeLegacyAccountDisplay(c.account_id),
          c.window_type,
          String(c.snapshots),
          String(c.resets_detected),
          `${c.monotonic_delta_pct.toFixed(2)}%`,
          fmtPct(c.latest_used_pct),
          fmtPct(c.latest_remaining_pct),
        ]),
        new Set([2, 3, 4, 5, 6]),
      ),
    );
  }
  return lines.join("\n");
}

export function formatAccountsList(
  rows: AccountUsageSummary[],
  format: "table" | "json" = "table",
): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No accounts configured.";
  return formatTable(
    ["prio", "account", "tier", "/u/X", "models", "5h_rem", "turns", "eff_tok", "api_cost"],
    rows.map((r) => [
      String(r.priority),
      r.account_id,
      r.tier,
      `/u/${r.user_index}`,
      r.models.join(","),
      fmtPct(r.five_hour_remaining_pct),
      String(r.turns),
      String(r.total_effective_tokens ?? r.total_tokens),
      fmtUsd(r.estimated_api_cost_usd),
    ]),
    new Set([0, 5, 6, 7, 8]),
  );
}

export function formatSessionsList(
  rows: SessionRecord[],
  format: "table" | "json" = "table",
): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No persisted sessions.";
  return formatTable(
    ["session_id", "account", "model", "mode", "think", "updated", "chat_id", "title"],
    rows.map((r) => {
      const m = /\/(?:app|devmode)\/([a-f0-9]{8,})/i.exec(r.conversation_url ?? "");
      return [
        r.session_id,
        r.account_id ?? "-",
        r.model_id,
        r.interaction_mode,
        r.thinking_level,
        r.updated_at ? r.updated_at.replace("T", " ").slice(0, 16) + "Z" : "-",
        m?.[1]?.slice(0, 12) ?? "-",
        sanitizeCell(r.title ?? "").slice(0, 36) || "-",
      ];
    }),
    new Set(),
  );
}

export function formatExport(rows: ExportRow[], format: "csv" | "json"): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  const cols: (keyof ExportRow)[] = [
    "turn_uuid",
    "created_at",
    "account_id",
    "account_tier",
    "account_billing_kind",
    "driver",
    "interaction_mode",
    "thinking_level",
    "requested_model",
    "observed_model",
    "tokenizer_id",
    "llm_step_count",
    "context_tokens_before",
    "context_tokens_after",
    "prompt_tokens",
    "mcp_result_tokens",
    "total_input_tokens",
    "fresh_input_tokens",
    "cached_input_tokens",
    "cache_hit_rate",
    "cache_warm",
    "text_output_tokens",
    "mcp_call_tokens",
    "total_output_tokens",
    "estimated_thinking_tokens",
    "thinking_ratio_used",
    "thinking_estimation_method",
    "total_effective_output_tokens",
    "total_effective_tokens",
    "cost_cached_input_usd",
    "cost_fresh_input_usd",
    "cost_cache_write_usd",
    "cost_output_usd",
    "cost_thinking_usd",
    "estimated_api_cost_usd",
    "mcp_call_count",
    "latency_ms",
    "usage_5h_delta_pct",
    "usage_weekly_delta_pct",
    "was_downgraded",
    "context_overflow",
    "thinking_low_tokens",
    "thinking_high_tokens",
    "status",
    "latest_5h_used_pct",
  ];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => csvEscape(r[c])).join(","));
  }
  return lines.join("\n");
}

const PERF_PHASES = [
  "acp_ready",
  "bootstrap",
  "custom-app",
  "task-onboard",
  "upload",
  "botguard",
  "channel-open-ready",
  "channel-send",
  "first-thought-frame",
  "first-frame",
  "turn_complete",
  "mcp_tool",
] as const;

export interface PerfPhaseStats {
  phase: string;
  count: number;
  p50_ms: number;
  p90_ms: number;
  max_ms: number;
  last_ms: number;
}

export interface PerfSummaryResult {
  log_path: string;
  events_scanned: number;
  phases: PerfPhaseStats[];
  slowest_mcp_tools: Array<{
    tool: string;
    count: number;
    p50_ms: number;
    p90_ms: number;
    max_ms: number;
    last_ms: number;
  }>;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function computeStats(values: number[]): { count: number; p50_ms: number; p90_ms: number; max_ms: number; last_ms: number } {
  const last = values[values.length - 1] ?? 0;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50_ms: Math.round(percentile(sorted, 50)),
    p90_ms: Math.round(percentile(sorted, 90)),
    max_ms: Math.round(sorted[sorted.length - 1] ?? 0),
    last_ms: Math.round(last),
  };
}

export function formatPerfSummary(
  logPath: string,
  opts: { last?: number; json?: boolean } = {},
): string {
  const empty: PerfSummaryResult = {
    log_path: logPath,
    events_scanned: 0,
    phases: [],
    slowest_mcp_tools: [],
  };
  if (!existsSync(logPath)) {
    return opts.json ? JSON.stringify(empty, null, 2) : `No perf log found at ${logPath}.`;
  }

  let rawLines: string[];
  try {
    rawLines = readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
  } catch {
    return opts.json ? JSON.stringify(empty, null, 2) : `Unable to read perf log at ${logPath}.`;
  }

  if (opts.last !== undefined && Number.isFinite(opts.last) && opts.last > 0) {
    rawLines = rawLines.slice(-Math.floor(opts.last));
  }

  const phaseSet = new Set<string>(PERF_PHASES);
  const byPhase = new Map<string, number[]>();
  const byTool = new Map<string, number[]>();
  let scanned = 0;

  for (const line of rawLines) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    scanned += 1;
    const msRaw =
      typeof ev.elapsed_ms === "number"
        ? ev.elapsed_ms
        : typeof ev.duration_ms === "number"
          ? ev.duration_ms
          : null;
    if (msRaw === null || !Number.isFinite(msRaw) || msRaw < 0) continue;

    const kind = typeof ev.kind === "string" ? ev.kind : "";
    const phase = typeof ev.phase === "string" ? ev.phase : "";
    const matchedPhase = phaseSet.has(phase) ? phase : phaseSet.has(kind) ? kind : null;
    if (matchedPhase) {
      const list = byPhase.get(matchedPhase) ?? [];
      list.push(msRaw);
      byPhase.set(matchedPhase, list);
    }

    if (kind === "mcp_tool" || phase === "mcp_tool") {
      const toolName =
        (typeof ev.tool_name === "string" && ev.tool_name) ||
        (typeof ev.tool === "string" && ev.tool) ||
        (typeof ev.name === "string" && ev.name) ||
        "unknown";
      const list = byTool.get(toolName) ?? [];
      list.push(msRaw);
      byTool.set(toolName, list);
    }
  }

  const phases: PerfPhaseStats[] = [];
  for (const name of PERF_PHASES) {
    const vals = byPhase.get(name);
    if (!vals || vals.length === 0) continue;
    phases.push({ phase: name, ...computeStats(vals) });
  }

  const slowestMcpTools = [...byTool.entries()]
    .map(([tool, vals]) => ({ tool, ...computeStats(vals) }))
    .sort((a, b) => b.max_ms - a.max_ms || b.p90_ms - a.p90_ms || b.last_ms - a.last_ms)
    .slice(0, 3);

  const summary: PerfSummaryResult = {
    log_path: logPath,
    events_scanned: scanned,
    phases,
    slowest_mcp_tools: slowestMcpTools,
  };

  if (opts.json) return JSON.stringify(summary, null, 2);
  if (phases.length === 0 && slowestMcpTools.length === 0) {
    return `No timed perf events found in ${logPath} (${scanned} event(s) scanned).`;
  }

  const lines: string[] = [];
  lines.push(
    formatTable(
      ["phase", "count", "p50_ms", "p90_ms", "max_ms", "last_ms"],
      phases.map((p) => [
        p.phase,
        String(p.count),
        String(p.p50_ms),
        String(p.p90_ms),
        String(p.max_ms),
        String(p.last_ms),
      ]),
      new Set([1, 2, 3, 4, 5]),
    ),
  );
  if (slowestMcpTools.length > 0) {
    lines.push("");
    lines.push("Top 3 Slowest MCP Tools:");
    lines.push(
      formatTable(
        ["tool", "count", "p50_ms", "p90_ms", "max_ms", "last_ms"],
        slowestMcpTools.map((t) => [
          t.tool,
          String(t.count),
          String(t.p50_ms),
          String(t.p90_ms),
          String(t.max_ms),
          String(t.last_ms),
        ]),
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }
  return lines.join("\n");
}
