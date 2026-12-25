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
  const lines: string[] = [];
  lines.push("Sensitivity Breakdown:");
  lines.push(
    formatTable(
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
          "uncapped (AA High 2.35x)",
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
    `Flags: turns=${breakdown.turns}, downgraded(neon->helium)=${breakdown.downgraded_turns}, context_overflow(>1M)=${breakdown.context_overflow_turns}`,
  );
  if (calibration.length > 0) {
    lines.push("");
    lines.push("Quota Calibration (reset-safe monotonic positive deltas):");
    lines.push(
      formatTable(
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
    "cost_output_usd",
    "cost_thinking_usd",
    "estimated_api_cost_usd",
    "mcp_call_count",
    "latency_ms",
    "usage_5h_delta_pct",
    "usage_weekly_delta_pct",
    "status",
    "latest_5h_used_pct",
  ];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => csvEscape(r[c])).join(","));
  }
  return lines.join("\n");
}
