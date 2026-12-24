import type { AccountUsageSummary, DailyStatsRow, ExportRow, SessionRecord, WindowStatsRow } from "./db.ts";

function pad(val: string, width: number, right = false): string {
  return right ? val.padStart(width) : val.padEnd(width);
}

function formatTable(headers: string[], rows: string[][], numericCols: Set<number>): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const head = headers.map((h, i) => pad(h, widths[i]!, numericCols.has(i))).join(" | ");
  const body = rows.map((r) =>
    r.map((cell, i) => pad(cell, widths[i]!, numericCols.has(i))).join(" | "),
  );
  return [head, sep, ...body].join("\n");
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function formatDailyStats(rows: DailyStatsRow[]): string {
  if (rows.length === 0) return "No turns recorded yet.";
  return formatTable(
    ["date", "mode", "turns", "input_tok", "output_tok", "total_tok", "5h_delta", "pct/1M", "peak_%", "429s"],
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
        String(r.total_tokens),
        delta !== null && delta !== undefined ? `${delta.toFixed(2)}%` : "-",
        pctPerM,
        r.peak_usage_pct !== null ? r.peak_usage_pct.toFixed(1) : "-",
        String(r.rate_limit_hits),
      ];
    }),
    new Set([2, 3, 4, 5, 6, 7, 8, 9]),
  );
}

export function formatWindowStats(rows: WindowStatsRow[]): string {
  if (rows.length === 0) return "No turns recorded yet.";
  return formatTable(
    ["window_start", "mode", "turns", "input_tok", "output_tok", "total_tok", "429s"],
    rows.map((r) => [
      r.window_start,
      r.interaction_mode,
      String(r.turns),
      String(r.total_input_tokens),
      String(r.total_output_tokens),
      String(r.total_tokens),
      String(r.rate_limit_hits),
    ]),
    new Set([2, 3, 4, 5, 6]),
  );
}

function fmtPct(rem: number | null): string {
  return rem !== null ? `${rem.toFixed(1)}%` : "-";
}

function fmtReset(ts: string | null): string {
  if (!ts) return "-";
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return ts.slice(0, 19);
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

export function formatAccountUsage(
  rows: AccountUsageSummary[],
  format: "table" | "json" | "md" = "table",
): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No matching accounts configured.";
  const headers = ["account", "tier", "/u/X", "5h_rem", "5h_reset", "wk_rem", "turns", "total_tok", "429s"];
  const cells = rows.map((r) => [
    r.account_id,
    r.tier,
    `/u/${r.user_index}`,
    fmtPct(r.five_hour_remaining_pct),
    fmtReset(r.five_hour_resets_at),
    fmtPct(r.weekly_remaining_pct),
    String(r.turns),
    String(r.total_tokens),
    String(r.rate_limit_hits),
  ]);
  if (format === "md") {
    const line = (vals: string[]) => `| ${vals.join(" | ")} |`;
    return [line(headers), line(headers.map(() => "---")), ...cells.map(line)].join("\n");
  }
  return formatTable(headers, cells, new Set([3, 5, 6, 7, 8]));
}

export function formatAccountsList(rows: AccountUsageSummary[], format: "table" | "json" = "table"): string {
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (rows.length === 0) return "No accounts configured.";
  return formatTable(
    ["prio", "account", "tier", "/u/X", "models", "5h_rem", "turns", "total_tok"],
    rows.map((r) => [
      String(r.priority),
      r.account_id,
      r.tier,
      `/u/${r.user_index}`,
      r.models.join(","),
      fmtPct(r.five_hour_remaining_pct),
      String(r.turns),
      String(r.total_tokens),
    ]),
    new Set([0, 5, 6, 7]),
  );
}

export function formatSessionsList(rows: SessionRecord[], format: "table" | "json" = "table"): string {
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
        (r.title ?? "").slice(0, 36) || "-",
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
    "driver",
    "interaction_mode",
    "thinking_level",
    "requested_model",
    "observed_model",
    "prompt_tokens",
    "mcp_result_tokens",
    "total_input_tokens",
    "text_output_tokens",
    "mcp_call_tokens",
    "total_output_tokens",
    "mcp_call_count",
    "latency_ms",
    "usage_5h_delta_pct",
    "status",
    "latest_5h_used_pct",
  ];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => csvEscape(r[c])).join(","));
  }
  return lines.join("\n");
}
