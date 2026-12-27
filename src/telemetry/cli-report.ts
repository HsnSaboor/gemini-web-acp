import { existsSync, readFileSync } from "node:fs";
import type {
  AccountUsageSummary,
  DailyStatsRow,
  ExportRow,
  QuotaCalibrationRow,
  SensitivityBreakdown,
  SessionRecord,
  TelemetryAuditReport,
  UsageBreakdownDetail,
  WindowStatsRow,
} from "./db.ts";

export interface AccountUsageTotals {
  turns: number;
  llm_steps: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  fresh_input_tokens: number;
  cached_input_tokens: number;
  cache_hit_rate: number;
  estimated_thinking_tokens: number;
  total_effective_tokens: number;
  estimated_api_cost_usd: number;
  rate_limit_hits: number;
  downgraded_turns: number;
  cumulative_5h_burned_pct: number;
  cumulative_weekly_burned_pct: number;
}

export function parseSinceFlag(
  raw: string,
  nowMs = Date.now(),
  timeZone?: string,
): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "today") {
    if (!timeZone || timeZone === "UTC") {
      const d = new Date(nowMs);
      return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
    }
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(nowMs));
    const y = Number(parts.find((p) => p.type === "year")?.value ?? "1970");
    const m = Number(parts.find((p) => p.type === "month")?.value ?? "01");
    const d = Number(parts.find((p) => p.type === "day")?.value ?? "01");
    // Find UTC instant matching local midnight in timeZone.
    const approxUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
    const offsetProbe = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "shortOffset",
    }).formatToParts(new Date(approxUtc));
    const tzPart = offsetProbe.find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    const offMatch = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/i.exec(tzPart);
    let offsetMs = 0;
    if (offMatch) {
      const sign = offMatch[1] === "-" ? -1 : 1;
      const hrs = Number(offMatch[2] ?? "0");
      const mins = Number(offMatch[3] ?? "0");
      offsetMs = sign * (hrs * 60 + mins) * 60_000;
    }
    return new Date(approxUtc - offsetMs).toISOString();
  }
  const rel = /^(\d+)([mhdw])$/i.exec(lower);
  if (rel) {
    const qty = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 7 * 86_400_000;
    if (Number.isFinite(qty) && qty > 0) {
      return new Date(nowMs - qty * mult).toISOString();
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  throw new Error(
    `Invalid --since value: "${raw}" (expected ISO timestamp/date, "today", or duration like 24h, 7d, 30d)`,
  );
}

export function normalizeLegacyAccountDisplay(accountId: string, isLegacy = false): string {
  if (accountId === "pro-2") return "pro-2 (legacy)";
  if (accountId === "none") return "none (pre-route)";
  return isLegacy ? `${accountId} (legacy)` : accountId;
}

export function fmtTokens(n: number | null | undefined, compact = true): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "0";
  const v = Math.round(n);
  if (!compact) return String(v);
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

export function computeAccountUsageTotals(rows: AccountUsageSummary[]): AccountUsageTotals {
  let turns = 0;
  let llmSteps = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalTokens = 0;
  let freshInput = 0;
  let cachedInput = 0;
  let estThinking = 0;
  let totalEff = 0;
  let apiCost = 0;
  let rateLimits = 0;
  let downgraded = 0;
  let burned5h = 0;
  let burnedWeekly = 0;

  for (const r of rows) {
    turns += r.turns ?? 0;
    llmSteps += r.llm_steps ?? 0;
    totalInput += r.total_input_tokens ?? 0;
    totalOutput += r.total_output_tokens ?? 0;
    totalTokens += r.total_tokens ?? 0;
    freshInput += r.fresh_input_tokens ?? 0;
    cachedInput += r.cached_input_tokens ?? 0;
    estThinking += r.estimated_thinking_tokens ?? 0;
    totalEff += r.total_effective_tokens ?? r.total_tokens ?? 0;
    apiCost += r.estimated_api_cost_usd ?? 0;
    rateLimits += r.rate_limit_hits ?? 0;
    downgraded += r.downgraded_turns ?? 0;
    burned5h += r.cumulative_5h_burned_pct ?? 0;
    burnedWeekly += r.cumulative_weekly_burned_pct ?? 0;
  }

  return {
    turns,
    llm_steps: llmSteps,
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_tokens: totalTokens,
    fresh_input_tokens: freshInput,
    cached_input_tokens: cachedInput,
    cache_hit_rate: freshInput + cachedInput > 0 ? cachedInput / (freshInput + cachedInput) : 0,
    estimated_thinking_tokens: estThinking,
    total_effective_tokens: totalEff,
    estimated_api_cost_usd: Math.round(apiCost * 1_000_000) / 1_000_000,
    rate_limit_hits: rateLimits,
    downgraded_turns: downgraded,
    cumulative_5h_burned_pct: Math.round(burned5h * 100) / 100,
    cumulative_weekly_burned_pct: Math.round(burnedWeekly * 100) / 100,
  };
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

function formatTableWithFooter(
  headers: string[],
  rows: string[][],
  footer: string[] | null,
  numericCols: Set<number>,
): string {
  const cleanHeaders = headers.map(sanitizeCell);
  const cleanRows = rows.map((r) => r.map((cell) => sanitizeCell(cell ?? "")));
  const cleanFooter = footer ? footer.map((cell) => sanitizeCell(cell ?? "")) : null;
  const allRows = cleanFooter ? [...cleanRows, cleanFooter] : cleanRows;
  const widths = cleanHeaders.map((h, i) =>
    Math.max(h.length, ...allRows.map((r) => (r[i] ?? "").length)),
  );
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const head = cleanHeaders.map((h, i) => pad(h, widths[i]!, numericCols.has(i))).join(" | ");
  const body = cleanRows.map((r) =>
    r.map((cell, i) => pad(cell, widths[i]!, numericCols.has(i))).join(" | "),
  );
  const lines = [head, sep, ...body];
  if (cleanFooter) {
    lines.push(sep);
    lines.push(
      cleanFooter.map((cell, i) => pad(cell, widths[i]!, numericCols.has(i))).join(" | "),
    );
  }
  return lines.join("\n");
}

export function formatAccountUsage(
  rows: AccountUsageSummary[],
  format: "table" | "json" | "md" = "table",
  timeZone?: string,
  opts?: { compact?: boolean },
): string {
  const totals = computeAccountUsageTotals(rows);
  if (format === "json") {
    return JSON.stringify({ accounts: rows, totals }, null, 2);
  }
  if (rows.length === 0) return "No matching accounts configured.";
  const compact = opts?.compact ?? true;
  const headers = [
    "account",
    "tier",
    "/u/X",
    "5h_rem",
    "5h_reset",
    "wk_rem",
    "turns",
    "steps",
    "eff_tok",
    "cache_%",
    "api_cost",
    "429s",
    "dg",
  ];
  const cells = rows.map((r) => [
    normalizeLegacyAccountDisplay(r.account_id, Boolean(r.is_legacy)),
    r.tier,
    r.user_index >= 0 ? `/u/${r.user_index}` : "-",
    fmtPct(r.five_hour_remaining_pct),
    fmtReset(r.five_hour_resets_at, timeZone),
    fmtPct(r.weekly_remaining_pct),
    String(r.turns),
    String(r.llm_steps ?? 0),
    fmtTokens(r.total_effective_tokens ?? r.total_tokens, compact),
    fmtCacheHit(r.cache_hit_rate),
    fmtUsd(r.estimated_api_cost_usd),
    String(r.rate_limit_hits),
    String(r.downgraded_turns ?? 0),
  ]);
  const footer = [
    format === "md" ? "**TOTAL**" : "TOTAL",
    "-",
    "-",
    "-",
    "-",
    "-",
    String(totals.turns),
    String(totals.llm_steps),
    fmtTokens(totals.total_effective_tokens, compact),
    fmtCacheHit(totals.cache_hit_rate),
    fmtUsd(totals.estimated_api_cost_usd),
    String(totals.rate_limit_hits),
    String(totals.downgraded_turns),
  ];
  if (format === "md") {
    const line = (vals: string[]) => `| ${vals.map(escapeMarkdownCell).join(" | ")} |`;
    return [
      line(headers),
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...cells.map(line),
      line(footer),
    ].join("\n");
  }
  return formatTableWithFooter(headers, cells, footer, new Set([3, 5, 6, 7, 8, 9, 10, 11, 12]));
}

export function formatUsageBreakdown(
  breakdown: SensitivityBreakdown,
  calibration: QuotaCalibrationRow[],
  format: "table" | "json" | "md" = "table",
  detail?: UsageBreakdownDetail,
  opts?: { compact?: boolean },
): string {
  if (format === "json") {
    return JSON.stringify(
      { breakdown, calibration, ...(detail ? { detail } : {}) },
      null,
      2,
    );
  }
  const compact = opts?.compact ?? true;
  const renderTable = (
    headers: string[],
    rows: string[][],
    numericCols: Set<number>,
    footer?: string[] | null,
  ) => {
    if (format === "md") {
      const line = (vals: string[]) => `| ${vals.map(escapeMarkdownCell).join(" | ")} |`;
      const out = [
        line(headers),
        `| ${headers.map(() => "---").join(" | ")} |`,
        ...rows.map(line),
      ];
      if (footer) out.push(line(footer));
      return out.join("\n");
    }
    return formatTableWithFooter(headers, rows, footer ?? null, numericCols);
  };
  const heading = (title: string) => (format === "md" ? `### ${title}` : `${title}:`);
  const lines: string[] = [];

  if (detail) {
    // 1. Token & Cost Split
    lines.push(heading("1. Token & Cost Split"));
    const totalTok = Math.max(1, detail.tokens.total_effective);
    const tokRows: string[][] = [
      [
        "fresh_input",
        fmtTokens(detail.tokens.fresh_input, compact),
        `${((detail.tokens.fresh_input / totalTok) * 100).toFixed(1)}%`,
        fmtUsd(detail.costs.fresh_input_usd),
      ],
      [
        "cached_input",
        fmtTokens(detail.tokens.cached_input, compact),
        `${((detail.tokens.cached_input / totalTok) * 100).toFixed(1)}%`,
        fmtUsd(detail.costs.cached_input_usd),
      ],
      [
        "cache_write",
        fmtTokens(detail.tokens.cache_write_eligible, compact),
        "-",
        fmtUsd(detail.costs.cache_write_usd),
      ],
      [
        "visible_output (total)",
        fmtTokens(detail.tokens.visible_output, compact),
        `${((detail.tokens.visible_output / totalTok) * 100).toFixed(1)}%`,
        fmtUsd(detail.costs.output_usd),
      ],
      [
        "  text_output",
        fmtTokens(detail.tokens.text_output, compact),
        "-",
        "-",
      ],
      [
        "  tool_args (mcp_call)",
        fmtTokens(detail.tokens.mcp_call_output, compact),
        "-",
        "-",
      ],
      [
        "est_thinking",
        fmtTokens(detail.tokens.estimated_thinking, compact),
        `${((detail.tokens.estimated_thinking / totalTok) * 100).toFixed(1)}%`,
        fmtUsd(detail.costs.thinking_usd),
      ],
      [
        "  thinking_band (low..high)",
        `${fmtTokens(detail.tokens.thinking_low, compact)}..${fmtTokens(detail.tokens.thinking_high, compact)}`,
        "-",
        "-",
      ],
    ];
    lines.push(
      renderTable(
        ["component", "tokens", "share", "api_cost"],
        tokRows,
        new Set([1, 2, 3]),
        [
          format === "md" ? "**TOTAL**" : "TOTAL",
          fmtTokens(detail.tokens.total_effective, compact),
          "100.0%",
          fmtUsd(detail.costs.total_usd),
        ],
      ),
    );
    lines.push("");

    // 2. Model & Downgrade Split
    if (detail.by_model.length > 0) {
      lines.push(heading("2. Model & Downgrade Split"));
      lines.push(
        renderTable(
          ["requested -> observed", "mode", "turns", "steps", "eff_tok", "api_cost", "downgraded"],
          detail.by_model.map((m) => [
            `${m.requested_model} -> ${m.observed_model}`,
            m.interaction_mode,
            String(m.turns),
            String(m.llm_steps),
            fmtTokens(m.total_effective_tokens, compact),
            fmtUsd(m.estimated_api_cost_usd),
            String(m.downgraded_turns),
          ]),
          new Set([2, 3, 4, 5, 6]),
        ),
      );
      lines.push("");
    }

    // 3. Cumulative Reset-Safe Quota Burn & Realized Yield
    if (detail.quota_burn.length > 0) {
      lines.push(heading("3. Cumulative Quota Burn & Realized Yield"));
      const tot5h = detail.quota_burn.reduce((s, r) => s + r.burned_5h_pct, 0);
      const totWk = detail.quota_burn.reduce((s, r) => s + r.burned_weekly_pct, 0);
      const totR5 = detail.quota_burn.reduce((s, r) => s + r.resets_5h, 0);
      const totTurns = detail.quota_burn.reduce((s, r) => s + r.turns, 0);
      const totEff = detail.quota_burn.reduce((s, r) => s + r.total_effective_tokens, 0);
      const totCost = detail.quota_burn.reduce((s, r) => s + r.estimated_api_cost_usd, 0);
      const totUsdPer100 = tot5h > 0 ? totCost / (tot5h / 100) : null;
      const totTokPer100 = tot5h > 0 ? totEff / (tot5h / 100) : null;
      lines.push(
        renderTable(
          ["account", "5h_burn", "resets", "wk_burn", "turns", "eff_tok", "api_cost", "$/100%_5h", "tok/100%_5h"],
          detail.quota_burn.map((q) => [
            normalizeLegacyAccountDisplay(q.account_id),
            `${q.burned_5h_pct.toFixed(1)}%`,
            String(q.resets_5h),
            `${q.burned_weekly_pct.toFixed(1)}%`,
            String(q.turns),
            fmtTokens(q.total_effective_tokens, compact),
            fmtUsd(q.estimated_api_cost_usd),
            q.usd_per_100pct_5h !== null ? fmtUsd(q.usd_per_100pct_5h) : "-",
            q.eff_tokens_per_100pct_5h !== null ? fmtTokens(q.eff_tokens_per_100pct_5h, compact) : "-",
          ]),
          new Set([1, 2, 3, 4, 5, 6, 7, 8]),
          [
            format === "md" ? "**TOTAL**" : "TOTAL",
            `${tot5h.toFixed(1)}%`,
            String(totR5),
            `${totWk.toFixed(1)}%`,
            String(totTurns),
            fmtTokens(totEff, compact),
            fmtUsd(totCost),
            totUsdPer100 !== null ? fmtUsd(totUsdPer100) : "-",
            totTokPer100 !== null ? fmtTokens(totTokPer100, compact) : "-",
          ],
        ),
      );
      lines.push("");
    }

    // 4. Turn Status, Latency Percentiles & MCP Tool Health
    lines.push(heading("4. Turn Status, Latency & MCP Tool Health"));
    const statusLine = detail.by_status.map((s) => `${s.status}=${s.turns}`).join(", ") || "none";
    const fmtLat = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`);
    lines.push(`Statuses: ${statusLine}`);
    lines.push(
      `Latency (n=${detail.latency_ms.count}): p50=${fmtLat(detail.latency_ms.p50)}, p95=${fmtLat(detail.latency_ms.p95)}`,
    );
    lines.push(
      `MCP calls: total=${detail.mcp.total_calls}, errors=${detail.mcp.error_calls} (${(detail.mcp.error_rate * 100).toFixed(1)}%)`,
    );
    lines.push("");
  }

  lines.push(heading("Sensitivity Breakdown"));
  lines.push(
    renderTable(
      ["scenario", "thinking_tok", "eff_tok", "api_cost"],
      [
        [
          "low (tool-aware)",
          fmtTokens(breakdown.low_tool_aware.thinking_tokens, compact),
          fmtTokens(breakdown.low_tool_aware.effective_tokens, compact),
          fmtUsd(breakdown.low_tool_aware.api_cost_usd),
        ],
        [
          "current (DB model)",
          fmtTokens(breakdown.current_db.thinking_tokens, compact),
          fmtTokens(breakdown.current_db.effective_tokens, compact),
          fmtUsd(breakdown.current_db.api_cost_usd),
        ],
        [
          "uncapped (AA High)",
          fmtTokens(breakdown.uncapped_aa_high.thinking_tokens, compact),
          fmtTokens(breakdown.uncapped_aa_high.effective_tokens, compact),
          fmtUsd(breakdown.uncapped_aa_high.api_cost_usd),
        ],
        [
          "jan12_cache_write (proj.)",
          fmtTokens(breakdown.current_db.thinking_tokens, compact),
          fmtTokens(breakdown.current_db.effective_tokens, compact),
          `${fmtUsd(breakdown.jan12_cache_write.projected_total_usd)} (+${fmtUsd(breakdown.jan12_cache_write.cache_write_addon_usd)})`,
        ],
      ],
      new Set([1, 2, 3]),
    ),
  );
  lines.push(
    `Flags: turns=${breakdown.turns}, downgraded(tier)=${breakdown.downgraded_turns}, context_overflow(>1M)=${breakdown.context_overflow_turns}`,
  );
  if (calibration.length > 0 && !detail) {
    lines.push("");
    lines.push(heading("Quota Calibration (reset-safe monotonic positive deltas)"));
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

export function formatTelemetryAudit(
  report: TelemetryAuditReport,
  format: "table" | "json" = "table",
): string {
  if (format === "json") return JSON.stringify(report, null, 2);
  const lines: string[] = [];
  lines.push("T3 Code Parity Audit:");
  if (!report.t3_db_found) {
    lines.push(`  T3 DB: not found at ${report.t3_db_path}`);
  } else {
    lines.push(
      formatTable(
        ["metric", "value"],
        [
          ["t3_db_path", report.t3_db_path],
          ["t3_threads (gemini-web-acp)", String(report.t3_total_threads)],
          ["t3_runs (gemini-web-acp)", String(report.t3_total_runs)],
          ["t3_completed_threads", String(report.t3_completed_threads)],
          ["matched_telemetry_threads", String(report.matched_threads)],
          ["matched_telemetry_turns", String(report.matched_turns)],
          ["unlogged_completed_threads", String(report.unlogged_completed_threads.length)],
          ["direct_cli_turns (thread_id IS NULL)", String(report.direct_cli_turns)],
        ],
        new Set([1]),
      ),
    );
    if (report.unlogged_completed_threads.length > 0) {
      lines.push(
        `  Unlogged completed thread IDs: ${report.unlogged_completed_threads.slice(0, 10).join(", ")}${report.unlogged_completed_threads.length > 10 ? ` (+${report.unlogged_completed_threads.length - 10} more)` : ""}`,
      );
    }
  }
  lines.push("");
  lines.push("Telemetry DB Integrity Checks:");
  const i = report.integrity;
  const checks: Array<[string, number, string]> = [
    ["ok_turns_zero_effective_tokens", i.ok_zero_effective_tokens, i.ok_zero_effective_tokens === 0 ? "OK" : "WARN"],
    ["mcp_calls_missing_round_step", i.mcp_calls_missing_round_step, i.mcp_calls_missing_round_step === 0 ? "OK" : "WARN"],
    ["negative_5h_deltas", i.negative_5h_deltas, i.negative_5h_deltas === 0 ? "OK" : "WARN"],
    ["negative_weekly_deltas", i.negative_weekly_deltas, i.negative_weekly_deltas === 0 ? "OK" : "WARN"],
    [
      "split_billing_accounts",
      i.split_billing_accounts.length,
      i.split_billing_accounts.length === 0 ? "OK" : "WARN",
    ],
  ];
  lines.push(
    formatTable(
      ["check", "count", "status"],
      checks.map(([name, cnt, st]) => [name, String(cnt), st]),
      new Set([1]),
    ),
  );
  if (i.split_billing_accounts.length > 0) {
    for (const s of i.split_billing_accounts) {
      lines.push(`  Split billing kinds on ${s.account_id}: ${s.kinds.join(", ")}`);
    }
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
