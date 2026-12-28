import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionHistoryMessage } from "../acp/handoff.ts";
import { parseResetTimestampMs } from "../gemini-http/rpc.ts";
import {
  DEFAULT_DB_PATH,
  expandHome,
  type AccountEntry,
  type AccountTier,
  type DriverMode,
  type InteractionMode,
  type ThinkingLevel,
} from "../config.ts";
import {
  computeTurnAccounting,
  IMPLICIT_CACHE_MIN_TOKENS,
  MODEL_PRICING_USD_PER_M,
  type CanonicalModelId,
  type McpCallForAccounting,
  type SessionKvState,
  type ThinkingEstimationMethod,
} from "./accounting.ts";

export type TurnStatus =
  | "ok"
  | "downgraded"
  | "rate_limited"
  | "sandbox_full"
  | "schema_drift"
  | "error"
  | "cancelled";

export type McpToolTarget = "pi_sdk" | "t3_mcp" | "custom_ext" | "user_mcp" | "codemode";
export type QuotaTriggerReason =
  | "session_start"
  | "session_end"
  | "rate_limit"
  | "manual"
  | "account_failover"
  | "heavy_turn";

export interface TurnRecord {
  turn_uuid: string;
  session_id: string;
  thread_id?: string | null;
  account_id: string;
  account_tier: AccountTier;
  driver?: DriverMode;
  interaction_mode: InteractionMode;
  thinking_level?: ThinkingLevel | string;
  requested_model: string;
  observed_model?: string | null;
  prompt_tokens: number;
  mcp_result_tokens: number;
  total_input_tokens: number;
  text_output_tokens: number;
  mcp_call_tokens: number;
  total_output_tokens: number;
  mcp_call_count: number;
  latency_ms: number;
  usage_5h_delta_pct?: number | null;
  status: TurnStatus;
  created_at?: string;
  // Optional S-tier telemetry fields (auto-computed on recordTurn if omitted)
  tokenizer_id?: string;
  account_billing_kind?: string;
  llm_step_count?: number;
  context_tokens_before?: number;
  context_tokens_after?: number;
  fresh_input_tokens?: number;
  cached_input_tokens?: number;
  cache_hit_rate?: number;
  cache_warm?: boolean | number;
  estimated_thinking_tokens?: number;
  thinking_ratio_used?: number;
  thinking_estimation_method?: ThinkingEstimationMethod;
  total_effective_output_tokens?: number;
  total_effective_tokens?: number;
  cost_cached_input_usd?: number;
  cost_fresh_input_usd?: number;
  cost_cache_write_usd?: number;
  cost_output_usd?: number;
  cost_thinking_usd?: number;
  estimated_api_cost_usd?: number;
  usage_weekly_delta_pct?: number | null;
  was_downgraded?: boolean | number;
  context_overflow?: boolean | number;
  thinking_low_tokens?: number;
  thinking_high_tokens?: number;
}

export interface McpCallRecord {
  turn_uuid: string;
  tool_name: string;
  target: McpToolTarget;
  arg_tokens: number;
  result_tokens: number;
  duration_ms: number;
  is_error: boolean;
  round_step?: number | null;
  created_at?: string;
}

export interface QuotaSnapshotRecord {
  account_id: string;
  window_type: "5h" | "weekly";
  used_percent: number | null;
  remaining_percent: number | null;
  resets_at: string | null;
  raw_json?: string | null;
  source_rpc?: string | null;
  trigger_reason: QuotaTriggerReason;
  trigger_detail?: string | null;
}

export interface RateLimitEventRow {
  captured_at: string;
  account_id: string;
  window_type: string;
  remaining_percent: number | null;
  trigger_detail: string | null;
}

export interface DailyStatsRow {
  day: string;
  interaction_mode: InteractionMode;
  turns: number;
  prompt_tokens: number;
  mcp_result_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  mcp_calls: number;
  rate_limit_hits: number;
  peak_usage_pct: number | null;
  usage_5h_delta_sum: number | null;
  fresh_input_tokens: number;
  cached_input_tokens: number;
  cache_hit_rate: number;
  estimated_thinking_tokens: number;
  total_effective_tokens: number;
  estimated_api_cost_usd: number;
}

export interface WindowStatsRow {
  window_start: string;
  interaction_mode: InteractionMode;
  turns: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  rate_limit_hits: number;
  fresh_input_tokens: number;
  cached_input_tokens: number;
  cache_hit_rate: number;
  estimated_thinking_tokens: number;
  total_effective_tokens: number;
  estimated_api_cost_usd: number;
}

export interface AccountUsageSummary {
  account_id: string;
  tier: AccountTier;
  user_index: number;
  priority: number;
  models: string[];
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
  last_turn_at: string | null;
  five_hour_used_pct: number | null;
  five_hour_remaining_pct: number | null;
  five_hour_resets_at: string | null;
  weekly_used_pct: number | null;
  weekly_remaining_pct: number | null;
  weekly_resets_at: string | null;
  quota_captured_at: string | null;
  is_legacy?: boolean;
}

export interface AccountUsageSummaryOptions {
  accountId?: string;
  includeLegacy?: boolean;
  sinceIso?: string;
}

export interface CumulativeQuotaBurnRow {
  account_id: string;
  window_type: "5h" | "weekly";
  snapshots: number;
  resets_detected: number;
  burned_pct: number;
  latest_used_pct: number | null;
  latest_remaining_pct: number | null;
  latest_resets_at: string | null;
}

export interface UsageBreakdownDetail {
  turns: number;
  llm_steps: number;
  downgraded_turns: number;
  context_overflow_turns: number;
  tokens: {
    fresh_input: number;
    cached_input: number;
    cache_write_eligible: number;
    text_output: number;
    mcp_call_output: number;
    visible_output: number;
    estimated_thinking: number;
    thinking_low: number;
    thinking_high: number;
    total_effective: number;
  };
  costs: {
    fresh_input_usd: number;
    cached_input_usd: number;
    cache_write_usd: number;
    output_usd: number;
    thinking_usd: number;
    total_usd: number;
  };
  by_model: Array<{
    requested_model: string;
    observed_model: string;
    interaction_mode: string;
    turns: number;
    llm_steps: number;
    total_effective_tokens: number;
    estimated_api_cost_usd: number;
    downgraded_turns: number;
  }>;
  by_status: Array<{
    status: string;
    turns: number;
  }>;
  latency_ms: {
    count: number;
    p50: number;
    p95: number;
  };
  mcp: {
    total_calls: number;
    error_calls: number;
    error_rate: number;
  };
  quota_burn: Array<{
    account_id: string;
    burned_5h_pct: number;
    burned_weekly_pct: number;
    resets_5h: number;
    resets_weekly: number;
    turns: number;
    total_effective_tokens: number;
    estimated_api_cost_usd: number;
    usd_per_100pct_5h: number | null;
    eff_tokens_per_100pct_5h: number | null;
  }>;
}

export interface TelemetryAuditReport {
  t3_db_path: string;
  t3_db_found: boolean;
  t3_total_threads: number;
  t3_total_runs: number;
  t3_completed_threads: number;
  matched_threads: number;
  matched_turns: number;
  unlogged_completed_threads: string[];
  direct_cli_turns: number;
  integrity: {
    ok_zero_effective_tokens: number;
    mcp_calls_missing_round_step: number;
    negative_5h_deltas: number;
    negative_weekly_deltas: number;
    split_billing_accounts: Array<{ account_id: string; kinds: string[] }>;
  };
}

export interface ExportRow {
  turn_uuid: string;
  created_at: string;
  account_id: string;
  account_tier: string;
  account_billing_kind: string | null;
  driver: string;
  interaction_mode: string;
  thinking_level: string;
  requested_model: string;
  observed_model: string | null;
  tokenizer_id: string | null;
  llm_step_count: number;
  context_tokens_before: number;
  context_tokens_after: number;
  prompt_tokens: number;
  mcp_result_tokens: number;
  total_input_tokens: number;
  fresh_input_tokens: number;
  cached_input_tokens: number;
  cache_hit_rate: number;
  cache_warm: number;
  text_output_tokens: number;
  mcp_call_tokens: number;
  total_output_tokens: number;
  estimated_thinking_tokens: number;
  thinking_ratio_used: number;
  thinking_estimation_method: string;
  total_effective_output_tokens: number;
  total_effective_tokens: number;
  cost_cached_input_usd: number;
  cost_fresh_input_usd: number;
  cost_cache_write_usd: number;
  cost_output_usd: number;
  cost_thinking_usd: number;
  estimated_api_cost_usd: number;
  mcp_call_count: number;
  latency_ms: number;
  usage_5h_delta_pct: number | null;
  usage_weekly_delta_pct: number | null;
  was_downgraded: number;
  context_overflow: number;
  thinking_low_tokens: number;
  thinking_high_tokens: number;
  status: string;
  latest_5h_used_pct: number | null;
}

export interface SessionRecord {
  session_id: string;
  thread_id: string | null;
  account_id: string | null;
  conversation_url: string | null;
  model_id: string;
  interaction_mode: InteractionMode;
  thinking_level: string;
  cwd: string;
  title: string | null;
  has_sent_first_turn: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface ConversationSlotRecord {
  session_id: string;
  account_id: string;
  interaction_mode: InteractionMode;
  conversation_url: string;
  last_synced_message_id: number;
  cursor_rid?: string | null;
  cursor_rcid?: string | null;
  control_token?: string | null;
  updated_at?: string;
}

export interface BackfillResult {
  updated: number;
  sessions: number;
}

export interface QuotaCalibrationRow {
  account_id: string;
  window_type: "5h" | "weekly";
  snapshots: number;
  resets_detected: number;
  monotonic_delta_pct: number;
  latest_used_pct: number | null;
  latest_remaining_pct: number | null;
}

export interface SensitivityBreakdown {
  turns: number;
  downgraded_turns: number;
  context_overflow_turns: number;
  low_tool_aware: { thinking_tokens: number; effective_tokens: number; api_cost_usd: number };
  current_db: { thinking_tokens: number; effective_tokens: number; api_cost_usd: number };
  uncapped_aa_high: { thinking_tokens: number; effective_tokens: number; api_cost_usd: number };
  jan12_cache_write: { cache_write_addon_usd: number; projected_total_usd: number };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  thread_id TEXT,
  account_id TEXT,
  conversation_url TEXT,
  model_id TEXT NOT NULL,
  interaction_mode TEXT NOT NULL DEFAULT 'chat',
  thinking_level TEXT NOT NULL DEFAULT 'high',
  cwd TEXT NOT NULL,
  title TEXT,
  has_sent_first_turn INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_thread ON sessions(thread_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT UNIQUE NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT,
  account_id TEXT NOT NULL,
  account_tier TEXT NOT NULL,
  driver TEXT NOT NULL DEFAULT 'http_utls',
  interaction_mode TEXT NOT NULL DEFAULT 'chat',
  thinking_level TEXT NOT NULL DEFAULT 'high',
  requested_model TEXT NOT NULL,
  observed_model TEXT,
  prompt_tokens INTEGER NOT NULL,
  mcp_result_tokens INTEGER NOT NULL,
  total_input_tokens INTEGER NOT NULL,
  text_output_tokens INTEGER NOT NULL,
  mcp_call_tokens INTEGER NOT NULL,
  total_output_tokens INTEGER NOT NULL,
  mcp_call_count INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  usage_5h_delta_pct REAL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  tokenizer_id TEXT,
  account_billing_kind TEXT,
  llm_step_count INTEGER NOT NULL DEFAULT 1,
  context_tokens_before INTEGER NOT NULL DEFAULT 0,
  context_tokens_after INTEGER NOT NULL DEFAULT 0,
  fresh_input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_hit_rate REAL NOT NULL DEFAULT 0,
  cache_warm INTEGER NOT NULL DEFAULT 0,
  estimated_thinking_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_ratio_used REAL NOT NULL DEFAULT 0,
  thinking_estimation_method TEXT NOT NULL DEFAULT 'none',
  total_effective_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_effective_tokens INTEGER NOT NULL DEFAULT 0,
  cost_cached_input_usd REAL NOT NULL DEFAULT 0,
  cost_fresh_input_usd REAL NOT NULL DEFAULT 0,
  cost_cache_write_usd REAL NOT NULL DEFAULT 0,
  cost_output_usd REAL NOT NULL DEFAULT 0,
  cost_thinking_usd REAL NOT NULL DEFAULT 0,
  estimated_api_cost_usd REAL NOT NULL DEFAULT 0,
  usage_weekly_delta_pct REAL,
  was_downgraded INTEGER NOT NULL DEFAULT 0,
  context_overflow INTEGER NOT NULL DEFAULT 0,
  thinking_low_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_high_tokens INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_turns_account_created ON turns(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_mode_created ON turns(interaction_mode, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_turns_kv_lookup ON turns(account_id, session_id, interaction_mode, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target TEXT NOT NULL,
  arg_tokens INTEGER NOT NULL,
  result_tokens INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  round_step INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_calls_turn ON mcp_calls(turn_uuid);

CREATE TABLE IF NOT EXISTS quota_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  window_type TEXT NOT NULL,
  used_percent REAL,
  remaining_percent REAL,
  resets_at TEXT,
  raw_json TEXT,
  source_rpc TEXT DEFAULT 'jSf9Qc',
  trigger_reason TEXT NOT NULL,
  trigger_detail TEXT,
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_quota_account_captured ON quota_snapshots(account_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_quota_account_window_captured ON quota_snapshots(account_id, window_type, captured_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS session_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  turn_uuid TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_summary TEXT,
  model_id TEXT,
  account_id TEXT,
  interaction_mode TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_session_messages_session ON session_messages(session_id, id);

CREATE TABLE IF NOT EXISTS session_conversations (
  session_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  interaction_mode TEXT NOT NULL,
  conversation_url TEXT NOT NULL,
  last_synced_message_id INTEGER NOT NULL DEFAULT 0,
  cursor_rid TEXT,
  cursor_rcid TEXT,
  control_token TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (session_id, account_id, interaction_mode)
);

CREATE INDEX IF NOT EXISTS idx_session_conversations_session ON session_conversations(session_id);

CREATE TABLE IF NOT EXISTS pool_rr_state (
  rr_key TEXT PRIMARY KEY,
  cursor INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pool_cooldowns (
  account_id TEXT PRIMARY KEY,
  until_ms INTEGER NOT NULL,
  reason TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

function formatDateInTz(isoTimestamp: string, timeZone: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp.slice(0, 10);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

function formatWindowInTz(isoTimestamp: string, timeZone: string): string {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return isoTimestamp;
  if (timeZone === "UTC") return isoTimestamp;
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

export class TelemetryDB {
  readonly db: Database;
  private readonly upsertSessionStmt;
  private readonly getSessionStmt;
  private readonly findSessionByThreadStmt;
  private readonly deleteSessionStmt;
  private readonly getSessionTokensStmt;
  private readonly insertTurnStmt;
  private readonly insertMcpCallStmt;
  private readonly insertQuotaStmt;
  private readonly insertSessionMessageStmt;
  private readonly getSessionMessagesStmt;
  private readonly deleteSessionMessagesStmt;
  private readonly upsertConversationSlotStmt;
  private readonly getConversationSlotsStmt;
  private readonly deleteConversationSlotsStmt;
  private readonly getPrevTurnKvStmt;
  private readonly getMcpCallsForTurnStmt;
  private readonly updateSessionTitleStmt;
  private readonly accountAggStmt;
  private readonly accountSnapStmt;

  constructor(dbPath = DEFAULT_DB_PATH) {
    const resolved = dbPath === ":memory:" ? dbPath : expandHome(dbPath);
    if (resolved !== ":memory:") {
      mkdirSync(dirname(resolved), { recursive: true });
    }
    this.db = new Database(resolved);
    this.db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -2000; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 0; PRAGMA wal_autocheckpoint = 1000;",
    );
    this.db.exec(SCHEMA_SQL);
    this.migrateSchema();

    this.upsertSessionStmt = this.db.prepare(`
      INSERT INTO sessions (
        session_id, thread_id, account_id, conversation_url,
        model_id, interaction_mode, thinking_level, cwd, title,
        has_sent_first_turn, updated_at
      ) VALUES (
        $session_id, $thread_id, $account_id, $conversation_url,
        $model_id, $interaction_mode, $thinking_level, $cwd, $title,
        $has_sent_first_turn, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      )
      ON CONFLICT(session_id) DO UPDATE SET
        thread_id = COALESCE(excluded.thread_id, sessions.thread_id),
        account_id = excluded.account_id,
        conversation_url = excluded.conversation_url,
        model_id = excluded.model_id,
        interaction_mode = excluded.interaction_mode,
        thinking_level = excluded.thinking_level,
        cwd = excluded.cwd,
        title = COALESCE(excluded.title, sessions.title),
        has_sent_first_turn = excluded.has_sent_first_turn,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `);

    this.getSessionStmt = this.db.prepare(`
      SELECT * FROM sessions WHERE session_id = $session_id LIMIT 1
    `);

    this.findSessionByThreadStmt = this.db.prepare(`
      SELECT * FROM sessions WHERE thread_id = $thread_id ORDER BY updated_at DESC LIMIT 1
    `);

    this.deleteSessionStmt = this.db.prepare(`
      DELETE FROM sessions WHERE session_id = $session_id
    `);

    this.updateSessionTitleStmt = this.db.prepare(`
      UPDATE sessions SET title = $title, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE session_id = $session_id
    `);

    this.getSessionTokensStmt = this.db.prepare(`
      SELECT COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS used
      FROM turns
      WHERE session_id = $session_id
        AND status IN ('ok', 'downgraded', 'cancelled')
    `);

    this.getPrevTurnKvStmt = this.db.prepare(`
      SELECT context_tokens_after, total_input_tokens, total_output_tokens, created_at
      FROM turns
      WHERE account_id = $account_id
        AND session_id = $session_id
        AND interaction_mode = $interaction_mode
        AND status IN ('ok', 'downgraded', 'cancelled')
        AND turn_uuid != $turn_uuid
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `);

    this.getMcpCallsForTurnStmt = this.db.prepare(`
      SELECT arg_tokens, result_tokens, duration_ms, created_at, round_step
      FROM mcp_calls
      WHERE turn_uuid = $turn_uuid
      ORDER BY id ASC
    `);

    this.insertTurnStmt = this.db.prepare(`
      INSERT INTO turns (
        turn_uuid, session_id, thread_id, account_id, account_tier,
        driver, interaction_mode, thinking_level, requested_model, observed_model,
        prompt_tokens, mcp_result_tokens, total_input_tokens,
        text_output_tokens, mcp_call_tokens, total_output_tokens,
        mcp_call_count, latency_ms, usage_5h_delta_pct, status, created_at,
        tokenizer_id, account_billing_kind, llm_step_count,
        context_tokens_before, context_tokens_after,
        fresh_input_tokens, cached_input_tokens, cache_hit_rate, cache_warm,
        estimated_thinking_tokens, thinking_ratio_used, thinking_estimation_method,
        total_effective_output_tokens, total_effective_tokens,
        cost_cached_input_usd, cost_fresh_input_usd, cost_cache_write_usd, cost_output_usd,
        cost_thinking_usd, estimated_api_cost_usd, usage_weekly_delta_pct,
        was_downgraded, context_overflow, thinking_low_tokens, thinking_high_tokens
      ) VALUES (
        $turn_uuid, $session_id, $thread_id, $account_id, $account_tier,
        $driver, $interaction_mode, $thinking_level, $requested_model, $observed_model,
        $prompt_tokens, $mcp_result_tokens, $total_input_tokens,
        $text_output_tokens, $mcp_call_tokens, $total_output_tokens,
        $mcp_call_count, $latency_ms, $usage_5h_delta_pct, $status,
        COALESCE($created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        $tokenizer_id, $account_billing_kind, $llm_step_count,
        $context_tokens_before, $context_tokens_after,
        $fresh_input_tokens, $cached_input_tokens, $cache_hit_rate, $cache_warm,
        $estimated_thinking_tokens, $thinking_ratio_used, $thinking_estimation_method,
        $total_effective_output_tokens, $total_effective_tokens,
        $cost_cached_input_usd, $cost_fresh_input_usd, $cost_cache_write_usd, $cost_output_usd,
        $cost_thinking_usd, $estimated_api_cost_usd, $usage_weekly_delta_pct,
        $was_downgraded, $context_overflow, $thinking_low_tokens, $thinking_high_tokens
      )
      ON CONFLICT(turn_uuid) DO UPDATE SET
        driver = excluded.driver,
        thinking_level = excluded.thinking_level,
        observed_model = excluded.observed_model,
        mcp_result_tokens = excluded.mcp_result_tokens,
        total_input_tokens = excluded.total_input_tokens,
        text_output_tokens = excluded.text_output_tokens,
        mcp_call_tokens = excluded.mcp_call_tokens,
        total_output_tokens = excluded.total_output_tokens,
        mcp_call_count = excluded.mcp_call_count,
        latency_ms = excluded.latency_ms,
        usage_5h_delta_pct = excluded.usage_5h_delta_pct,
        status = excluded.status,
        tokenizer_id = excluded.tokenizer_id,
        account_billing_kind = excluded.account_billing_kind,
        llm_step_count = excluded.llm_step_count,
        context_tokens_before = excluded.context_tokens_before,
        context_tokens_after = excluded.context_tokens_after,
        fresh_input_tokens = excluded.fresh_input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_hit_rate = excluded.cache_hit_rate,
        cache_warm = excluded.cache_warm,
        estimated_thinking_tokens = excluded.estimated_thinking_tokens,
        thinking_ratio_used = excluded.thinking_ratio_used,
        thinking_estimation_method = excluded.thinking_estimation_method,
        total_effective_output_tokens = excluded.total_effective_output_tokens,
        total_effective_tokens = excluded.total_effective_tokens,
        cost_cached_input_usd = excluded.cost_cached_input_usd,
        cost_fresh_input_usd = excluded.cost_fresh_input_usd,
        cost_cache_write_usd = excluded.cost_cache_write_usd,
        cost_output_usd = excluded.cost_output_usd,
        cost_thinking_usd = excluded.cost_thinking_usd,
        estimated_api_cost_usd = excluded.estimated_api_cost_usd,
        usage_weekly_delta_pct = COALESCE(excluded.usage_weekly_delta_pct, turns.usage_weekly_delta_pct),
        was_downgraded = excluded.was_downgraded,
        context_overflow = excluded.context_overflow,
        thinking_low_tokens = excluded.thinking_low_tokens,
        thinking_high_tokens = excluded.thinking_high_tokens
    `);

    this.insertMcpCallStmt = this.db.prepare(`
      INSERT INTO mcp_calls (
        turn_uuid, tool_name, target, arg_tokens, result_tokens, duration_ms, is_error, round_step, created_at
      ) VALUES (
        $turn_uuid, $tool_name, $target, $arg_tokens, $result_tokens, $duration_ms, $is_error, $round_step,
        COALESCE($created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )
    `);

    this.insertQuotaStmt = this.db.prepare(`
      INSERT INTO quota_snapshots (
        account_id, window_type, used_percent, remaining_percent, resets_at, raw_json, source_rpc, trigger_reason, trigger_detail
      ) VALUES (
        $account_id, $window_type, $used_percent, $remaining_percent, $resets_at, $raw_json, $source_rpc, $trigger_reason, $trigger_detail
      )
    `);

    this.insertSessionMessageStmt = this.db.prepare(`
      INSERT INTO session_messages (
        session_id, turn_uuid, role, content, tool_summary, model_id, account_id, interaction_mode
      ) VALUES (
        $session_id, $turn_uuid, $role, $content, $tool_summary, $model_id, $account_id, $interaction_mode
      )
    `);

    // P0 #1: Return the most recent $limit rows in chronological order.
    this.getSessionMessagesStmt = this.db.prepare(`
      SELECT * FROM (
        SELECT id, session_id, turn_uuid, role, content, tool_summary, model_id, account_id, interaction_mode, created_at
        FROM session_messages
        WHERE session_id = $session_id
        ORDER BY id DESC
        LIMIT $limit
      ) ORDER BY id ASC
    `);

    this.deleteSessionMessagesStmt = this.db.prepare(`
      DELETE FROM session_messages WHERE session_id = $session_id
    `);

    // P1 #2: Only preserve existing cursor_rid/cursor_rcid/control_token when conversation_url is unchanged.
    this.upsertConversationSlotStmt = this.db.prepare(`
      INSERT INTO session_conversations (
        session_id, account_id, interaction_mode, conversation_url, last_synced_message_id, cursor_rid, cursor_rcid, control_token, updated_at
      ) VALUES (
        $session_id, $account_id, $interaction_mode, $conversation_url, $last_synced_message_id, $cursor_rid, $cursor_rcid, $control_token,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      )
      ON CONFLICT(session_id, account_id, interaction_mode) DO UPDATE SET
        conversation_url = excluded.conversation_url,
        last_synced_message_id = excluded.last_synced_message_id,
        cursor_rid = CASE
          WHEN excluded.conversation_url = session_conversations.conversation_url
            THEN COALESCE(excluded.cursor_rid, session_conversations.cursor_rid)
          ELSE excluded.cursor_rid
        END,
        cursor_rcid = CASE
          WHEN excluded.conversation_url = session_conversations.conversation_url
            THEN COALESCE(excluded.cursor_rcid, session_conversations.cursor_rcid)
          ELSE excluded.cursor_rcid
        END,
        control_token = CASE
          WHEN excluded.conversation_url = session_conversations.conversation_url
            THEN COALESCE(excluded.control_token, session_conversations.control_token)
          ELSE excluded.control_token
        END,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `);

    this.getConversationSlotsStmt = this.db.prepare(`
      SELECT session_id, account_id, interaction_mode, conversation_url, last_synced_message_id, cursor_rid, cursor_rcid, control_token, updated_at
      FROM session_conversations
      WHERE session_id = $session_id
      ORDER BY updated_at DESC
    `);

    this.deleteConversationSlotsStmt = this.db.prepare(`
      DELETE FROM session_conversations WHERE session_id = $session_id
    `);

    this.accountAggStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS turns,
        COALESCE(SUM(llm_step_count), 0) AS llm_steps,
        COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
        COALESCE(SUM(total_output_tokens), 0) AS total_output_tokens,
        COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS total_tokens,
        COALESCE(SUM(fresh_input_tokens), 0) AS fresh_input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(estimated_thinking_tokens), 0) AS estimated_thinking_tokens,
        COALESCE(SUM(total_effective_tokens), 0) AS total_effective_tokens,
        COALESCE(SUM(estimated_api_cost_usd), 0) AS estimated_api_cost_usd,
        COALESCE(SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END), 0) AS rate_limit_hits,
        COALESCE(SUM(CASE WHEN was_downgraded != 0 THEN 1 ELSE 0 END), 0) AS downgraded_turns,
        MAX(created_at) AS last_turn_at
      FROM turns
      WHERE account_id = $account_id
    `);

    this.accountSnapStmt = this.db.prepare(`
      SELECT used_percent, remaining_percent, resets_at, captured_at
      FROM quota_snapshots
      WHERE account_id = $account_id AND window_type = $window_type
      ORDER BY captured_at DESC, id DESC
      LIMIT 1
    `);
  }

  private migrateSchema(): void {
    const tableColsCache = new Map<string, Set<string>>();
    const addColIfMissing = (table: string, col: string, ddl: string) => {
      let cols = tableColsCache.get(table);
      if (!cols) {
        const stmt = this.db.prepare(`PRAGMA table_info(${table})`);
        try {
          const rows = stmt.all() as Array<{ name: string }>;
          cols = new Set(rows.map((r) => r.name));
          tableColsCache.set(table, cols);
        } finally {
          stmt.finalize();
        }
      }
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
        cols.add(col);
      }
    };

    // Wave 1 & prior columns
    addColIfMissing("turns", "driver", "TEXT NOT NULL DEFAULT 'http_utls'");
    addColIfMissing("turns", "thinking_level", "TEXT NOT NULL DEFAULT 'high'");
    addColIfMissing("turns", "usage_5h_delta_pct", "REAL");
    addColIfMissing("quota_snapshots", "source_rpc", "TEXT DEFAULT 'jSf9Qc'");
    addColIfMissing("quota_snapshots", "trigger_detail", "TEXT");
    addColIfMissing("session_conversations", "cursor_rid", "TEXT");
    addColIfMissing("session_conversations", "cursor_rcid", "TEXT");
    addColIfMissing("session_conversations", "control_token", "TEXT");

    // S-Tier Telemetry: 20 new columns on turns + round_step on mcp_calls
    addColIfMissing("turns", "tokenizer_id", "TEXT");
    addColIfMissing("turns", "account_billing_kind", "TEXT");
    addColIfMissing("turns", "llm_step_count", "INTEGER NOT NULL DEFAULT 1");
    addColIfMissing("turns", "context_tokens_before", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "context_tokens_after", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "fresh_input_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cached_input_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cache_hit_rate", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cache_warm", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "estimated_thinking_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "thinking_ratio_used", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "thinking_estimation_method", "TEXT NOT NULL DEFAULT 'none'");
    addColIfMissing("turns", "total_effective_output_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "total_effective_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cost_cached_input_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cost_fresh_input_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cost_output_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "cost_thinking_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "estimated_api_cost_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "usage_weekly_delta_pct", "REAL");
    addColIfMissing("turns", "cost_cache_write_usd", "REAL NOT NULL DEFAULT 0");
    addColIfMissing("turns", "was_downgraded", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "context_overflow", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "thinking_low_tokens", "INTEGER NOT NULL DEFAULT 0");
    addColIfMissing("turns", "thinking_high_tokens", "INTEGER NOT NULL DEFAULT 0");

    addColIfMissing("mcp_calls", "round_step", "INTEGER");

    const idxStmt = this.db.prepare("PRAGMA index_info(idx_quota_account_window_captured)");
    try {
      const idxCols = idxStmt.all() as Array<{ name: string }>;
      if (!idxCols.some((c) => c.name === "id")) {
        this.db.exec(`
          DROP INDEX IF EXISTS idx_quota_account_window_captured;
          CREATE INDEX idx_quota_account_window_captured ON quota_snapshots(account_id, window_type, captured_at DESC, id DESC);
        `);
      }
    } finally {
      idxStmt.finalize();
    }
  }

  private mapSessionRow(row: Record<string, unknown> | null): SessionRecord | null {
    if (!row) return null;
    return {
      session_id: String(row.session_id),
      thread_id: row.thread_id == null ? null : String(row.thread_id),
      account_id: row.account_id == null ? null : String(row.account_id),
      conversation_url: row.conversation_url == null ? null : String(row.conversation_url),
      model_id: String(row.model_id),
      interaction_mode: row.interaction_mode === "task" ? "task" : "chat",
      thinking_level: String(row.thinking_level ?? "high"),
      cwd: String(row.cwd),
      title: row.title == null ? null : String(row.title),
      has_sent_first_turn: Boolean(row.has_sent_first_turn),
      created_at: row.created_at == null ? undefined : String(row.created_at),
      updated_at: row.updated_at == null ? undefined : String(row.updated_at),
    };
  }

  upsertSession(rec: SessionRecord): void {
    this.upsertSessionStmt.run({
      $session_id: rec.session_id,
      $thread_id: rec.thread_id ?? null,
      $account_id: rec.account_id ?? null,
      $conversation_url: rec.conversation_url ?? null,
      $model_id: rec.model_id,
      $interaction_mode: rec.interaction_mode,
      $thinking_level: rec.thinking_level,
      $cwd: rec.cwd,
      $title: rec.title ?? null,
      $has_sent_first_turn: rec.has_sent_first_turn ? 1 : 0,
    });
  }

  getSession(sessionId: string): SessionRecord | null {
    const row = this.getSessionStmt.get({ $session_id: sessionId }) as Record<string, unknown> | null;
    return this.mapSessionRow(row);
  }

  findSessionByThreadId(threadId: string): SessionRecord | null {
    const row = this.findSessionByThreadStmt.get({ $thread_id: threadId }) as Record<string, unknown> | null;
    return this.mapSessionRow(row);
  }

  findLatestReusableSessionByThreadId(threadId: string, cwd?: string): SessionRecord | null {
    const sql = cwd
      ? `
        SELECT s.*
        FROM sessions s
        WHERE s.thread_id = $thread_id
          AND s.cwd = $cwd
          AND (
            s.conversation_url IS NOT NULL
            OR EXISTS (SELECT 1 FROM session_conversations sc WHERE sc.session_id = s.session_id)
            OR EXISTS (SELECT 1 FROM session_messages sm WHERE sm.session_id = s.session_id)
          )
        ORDER BY s.updated_at DESC
        LIMIT 1
      `
      : `
        SELECT s.*
        FROM sessions s
        WHERE s.thread_id = $thread_id
          AND (
            s.conversation_url IS NOT NULL
            OR EXISTS (SELECT 1 FROM session_conversations sc WHERE sc.session_id = s.session_id)
            OR EXISTS (SELECT 1 FROM session_messages sm WHERE sm.session_id = s.session_id)
          )
        ORDER BY s.updated_at DESC
        LIMIT 1
      `;
    const stmt = this.db.prepare(sql);
    try {
      const row = stmt.get(
        cwd ? { $thread_id: threadId, $cwd: cwd } : { $thread_id: threadId },
      ) as Record<string, unknown> | null;
      return this.mapSessionRow(row);
    } finally {
      stmt.finalize();
    }
  }

  listSessions(cwd?: string, limit = 100, offset = 0): SessionRecord[] {
    const safeOffset = Math.max(0, Math.floor(offset));
    const sql = cwd
      ? `SELECT * FROM sessions WHERE cwd = $cwd ORDER BY updated_at DESC LIMIT $limit OFFSET $offset`
      : `SELECT * FROM sessions ORDER BY updated_at DESC LIMIT $limit OFFSET $offset`;
    const stmt = this.db.prepare(sql);
    try {
      const rows = stmt.all(
        cwd ? { $cwd: cwd, $limit: limit, $offset: safeOffset } : { $limit: limit, $offset: safeOffset },
      ) as Record<string, unknown>[];
      return rows.map((r) => this.mapSessionRow(r)!).filter(Boolean);
    } finally {
      stmt.finalize();
    }
  }

  updateSessionTitle(sessionId: string, title: string | null): boolean {
    const info = this.updateSessionTitleStmt.run({ $session_id: sessionId, $title: title });
    return info.changes > 0;
  }

  deleteSession(sessionId: string): boolean {
    return this.db.transaction(() => {
      this.deleteSessionMessagesStmt.run({ $session_id: sessionId });
      this.deleteConversationSlotsStmt.run({ $session_id: sessionId });
      const info = this.deleteSessionStmt.run({ $session_id: sessionId });
      return info.changes > 0;
    })();
  }

  recordSessionMessage(msg: Omit<SessionHistoryMessage, "id" | "created_at">): number {
    const info = this.insertSessionMessageStmt.run({
      $session_id: msg.session_id,
      $turn_uuid: msg.turn_uuid ?? null,
      $role: msg.role,
      $content: msg.content,
      $tool_summary: msg.tool_summary ?? null,
      $model_id: msg.model_id ?? null,
      $account_id: msg.account_id ?? null,
      $interaction_mode: msg.interaction_mode ?? null,
    });
    return Number(info.lastInsertRowid ?? 0);
  }

  clearSessionMessages(sessionId: string): void {
    this.deleteSessionMessagesStmt.run({ $session_id: sessionId });
  }

  /**
   * P1 #8 support: atomically replaces all session_messages for `sessionId`
   * with a single compacted summary message inside a transaction.
   */
  replaceSessionMessages(sessionId: string, summaryText: string): void {
    this.db.transaction(() => {
      this.deleteSessionMessagesStmt.run({ $session_id: sessionId });
      if (summaryText.trim().length > 0) {
        this.insertSessionMessageStmt.run({
          $session_id: sessionId,
          $turn_uuid: null,
          $role: "assistant",
          $content: summaryText,
          $tool_summary: "compacted_summary",
          $model_id: null,
          $account_id: null,
          $interaction_mode: null,
        });
      }
    })();
  }

  upsertConversationSlot(slot: Omit<ConversationSlotRecord, "updated_at">): void {
    this.upsertConversationSlotStmt.run({
      $session_id: slot.session_id,
      $account_id: slot.account_id,
      $interaction_mode: slot.interaction_mode,
      $conversation_url: slot.conversation_url,
      $last_synced_message_id: Math.max(0, Math.floor(slot.last_synced_message_id)),
      $cursor_rid: slot.cursor_rid ?? null,
      $cursor_rcid: slot.cursor_rcid ?? null,
      $control_token: slot.control_token ?? null,
    });
  }

  getConversationSlots(sessionId: string): ConversationSlotRecord[] {
    const rows = this.getConversationSlotsStmt.all({ $session_id: sessionId }) as Record<string, unknown>[];
    return rows.map((r) => ({
      session_id: String(r.session_id),
      account_id: String(r.account_id),
      interaction_mode: r.interaction_mode === "task" ? "task" : "chat",
      conversation_url: String(r.conversation_url),
      last_synced_message_id: Number(r.last_synced_message_id ?? 0),
      cursor_rid: r.cursor_rid == null ? null : String(r.cursor_rid),
      cursor_rcid: r.cursor_rcid == null ? null : String(r.cursor_rcid),
      control_token: r.control_token == null ? null : String(r.control_token),
      updated_at: r.updated_at == null ? undefined : String(r.updated_at),
    }));
  }

  deleteConversationSlots(sessionId: string): void {
    this.deleteConversationSlotsStmt.run({ $session_id: sessionId });
  }

  /**
   * P3 #26: Wrapped in a transaction. Copies recorded messages from `fromSessionId`
   * into `toSessionId`, returning a map from old message IDs to newly inserted IDs.
   */
  copySessionMessages(fromSessionId: string, toSessionId: string, limit = 100): Map<number, number> {
    return this.db.transaction(() => {
      const idMap = new Map<number, number>();
      const history = this.getSessionMessages(fromSessionId, limit);
      for (const entry of history) {
        if (!entry.content.trim()) continue;
        const newId = this.recordSessionMessage({
          session_id: toSessionId,
          turn_uuid: entry.turn_uuid ?? null,
          role: entry.role,
          content: entry.content,
          tool_summary: entry.tool_summary ?? null,
          model_id: entry.model_id ?? null,
          account_id: entry.account_id ?? null,
          interaction_mode: entry.interaction_mode ?? null,
        });
        if (typeof entry.id === "number" && newId > 0) {
          idMap.set(entry.id, newId);
        }
      }
      return idMap;
    })();
  }

  getSessionMessages(sessionId: string, limit = 100): SessionHistoryMessage[] {
    const rows = this.getSessionMessagesStmt.all({
      $session_id: sessionId,
      $limit: limit,
    }) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      session_id: String(r.session_id),
      turn_uuid: r.turn_uuid == null ? null : String(r.turn_uuid),
      role: r.role === "assistant" ? "assistant" : "user",
      content: String(r.content ?? ""),
      tool_summary: r.tool_summary == null ? null : String(r.tool_summary),
      model_id: r.model_id == null ? null : String(r.model_id),
      account_id: r.account_id == null ? null : String(r.account_id),
      interaction_mode:
        r.interaction_mode === "task" ? "task" : r.interaction_mode === "chat" ? "chat" : null,
      created_at: r.created_at == null ? undefined : String(r.created_at),
    }));
  }

  getSessionContextTokens(sessionId: string, maxTokens = 1_048_576): number {
    const row = this.getSessionTokensStmt.get({ $session_id: sessionId }) as { used?: number } | null;
    return Math.min(maxTokens, Math.max(0, Math.floor(row?.used ?? 0)));
  }

  getRecentExhaustedAccounts(): Array<{ account_id: string; window_type: "5h" | "weekly"; resets_at: string | null; captured_at: string }> {
    const sql = `
      SELECT q.account_id, q.window_type, q.resets_at, q.captured_at, q.remaining_percent, q.trigger_reason
      FROM quota_snapshots q
      INNER JOIN (
        SELECT account_id, window_type, MAX(id) AS max_id
        FROM quota_snapshots
        WHERE window_type IN ('5h', 'weekly')
        GROUP BY account_id, window_type
      ) latest ON latest.max_id = q.id
      WHERE q.window_type IN ('5h', 'weekly')
        AND ((q.remaining_percent IS NOT NULL AND q.remaining_percent <= 1) OR (q.remaining_percent IS NULL AND q.trigger_reason = 'rate_limit' AND q.window_type = '5h'))
        AND (
          (q.window_type = '5h' AND datetime(q.captured_at) >= datetime('now', '-5 hours'))
          OR (q.window_type = 'weekly' AND datetime(q.captured_at) >= datetime('now', '-7 days'))
        )
    `;
    const stmt = this.db.prepare(sql);
    let rows: Array<{
      account_id: string;
      window_type: "5h" | "weekly";
      resets_at: string | null;
      captured_at: string;
    }>;
    try {
      rows = stmt.all() as typeof rows;
    } finally {
      stmt.finalize();
    }
    const now = Date.now();
    return rows.filter((r) => {
      const capMs = Date.parse(r.captured_at);
      if (r.resets_at) {
        const parsed = parseResetTimestampMs(r.resets_at, Number.isFinite(capMs) ? capMs : now);
        if (parsed !== null) return parsed > now;
      }
      return Number.isFinite(capMs) ? now - capMs < 30 * 60 * 1000 : false;
    });
  }

  private static isKvAdvancingStatus(status: string): boolean {
    return status === "ok" || status === "downgraded" || status === "cancelled";
  }

  private static isFailedZeroOutputTurn(status: string, totalOutputTokens: number): boolean {
    return !TelemetryDB.isKvAdvancingStatus(status) && Math.max(0, Math.floor(totalOutputTokens)) === 0;
  }

  recordTurn(turn: TurnRecord): void {
    const prevRow = this.getPrevTurnKvStmt.get({
      $account_id: turn.account_id,
      $session_id: turn.session_id,
      $interaction_mode: turn.interaction_mode,
      $turn_uuid: turn.turn_uuid,
    }) as {
      context_tokens_after: number | null;
      total_input_tokens: number;
      total_output_tokens: number;
      created_at: string;
    } | null;

    const prevState: SessionKvState = prevRow
      ? {
          contextTokens:
            prevRow.context_tokens_after && prevRow.context_tokens_after > 0
              ? prevRow.context_tokens_after
              : Math.max(0, (prevRow.total_input_tokens ?? 0) + (prevRow.total_output_tokens ?? 0)),
          lastTurnEndMs: Number.isFinite(Date.parse(prevRow.created_at))
            ? Date.parse(prevRow.created_at)
            : null,
        }
      : { contextTokens: 0, lastTurnEndMs: null };

    const mcpCalls = this.getMcpCallsForTurnStmt.all({
      $turn_uuid: turn.turn_uuid,
    }) as McpCallForAccounting[];

    const createdAtIso = turn.created_at ?? new Date().toISOString();
    const rawAcct = computeTurnAccounting(
      {
        observed_model: turn.observed_model,
        requested_model: turn.requested_model,
        account_tier: turn.account_tier,
        account_billing_kind: turn.account_billing_kind,
        thinking_level: turn.thinking_level ?? "high",
        prompt_tokens: turn.prompt_tokens,
        mcp_result_tokens: turn.mcp_result_tokens,
        text_output_tokens: turn.text_output_tokens,
        mcp_call_tokens: turn.mcp_call_tokens,
        total_output_tokens: turn.total_output_tokens,
        mcp_call_count: turn.mcp_call_count,
        latency_ms: turn.latency_ms,
        created_at: createdAtIso,
        usage_weekly_delta_pct: turn.usage_weekly_delta_pct,
        tokenizer_id: turn.tokenizer_id,
        mcp_calls: mcpCalls,
      },
      prevState,
    );
    const failedZeroOutput = TelemetryDB.isFailedZeroOutputTurn(turn.status, turn.total_output_tokens);
    const acct = failedZeroOutput
      ? {
          ...rawAcct,
          context_tokens_before: prevState.contextTokens,
          context_tokens_after: prevState.contextTokens,
          fresh_input_tokens: 0,
          cached_input_tokens: 0,
          cache_hit_rate: 0,
          cache_warm: false,
          estimated_thinking_tokens: 0,
          thinking_ratio_used: 0,
          thinking_estimation_method: "none" as const,
          total_effective_output_tokens: 0,
          total_effective_tokens: 0,
          cost_cached_input_usd: 0,
          cost_fresh_input_usd: 0,
          cost_cache_write_usd: 0,
          cost_output_usd: 0,
          cost_thinking_usd: 0,
          estimated_api_cost_usd: 0,
          thinking_low_tokens: 0,
          thinking_high_tokens: 0,
          context_overflow: false,
          next_kv_state: prevState,
        }
      : rawAcct;

    const cacheWarmInt =
      turn.cache_warm !== undefined ? (turn.cache_warm ? 1 : 0) : acct.cache_warm ? 1 : 0;
    const wasDowngradedInt =
      turn.was_downgraded !== undefined ? (turn.was_downgraded ? 1 : 0) : acct.was_downgraded ? 1 : 0;
    const contextOverflowInt =
      turn.context_overflow !== undefined ? (turn.context_overflow ? 1 : 0) : acct.context_overflow ? 1 : 0;

    this.insertTurnStmt.run({
      $turn_uuid: turn.turn_uuid,
      $session_id: turn.session_id,
      $thread_id: turn.thread_id ?? null,
      $account_id: turn.account_id,
      $account_tier: turn.account_tier,
      $driver: turn.driver ?? "http_utls",
      $interaction_mode: turn.interaction_mode,
      $thinking_level: turn.thinking_level ?? "high",
      $requested_model: turn.requested_model,
      $observed_model: acct.canonical_model,
      $prompt_tokens: turn.prompt_tokens,
      $mcp_result_tokens: turn.mcp_result_tokens,
      $total_input_tokens: turn.total_input_tokens,
      $text_output_tokens: turn.text_output_tokens,
      $mcp_call_tokens: turn.mcp_call_tokens,
      $total_output_tokens: turn.total_output_tokens,
      $mcp_call_count: turn.mcp_call_count,
      $latency_ms: turn.latency_ms,
      $usage_5h_delta_pct: turn.usage_5h_delta_pct ?? null,
      $status: turn.status,
      $created_at: turn.created_at ?? null,
      $tokenizer_id: turn.tokenizer_id ?? acct.tokenizer_id,
      $account_billing_kind: turn.account_billing_kind ?? acct.account_billing_kind,
      $llm_step_count: turn.llm_step_count ?? acct.llm_step_count,
      $context_tokens_before: turn.context_tokens_before ?? acct.context_tokens_before,
      $context_tokens_after: turn.context_tokens_after ?? acct.context_tokens_after,
      $fresh_input_tokens: turn.fresh_input_tokens ?? acct.fresh_input_tokens,
      $cached_input_tokens: turn.cached_input_tokens ?? acct.cached_input_tokens,
      $cache_hit_rate: turn.cache_hit_rate ?? acct.cache_hit_rate,
      $cache_warm: cacheWarmInt,
      $estimated_thinking_tokens: turn.estimated_thinking_tokens ?? acct.estimated_thinking_tokens,
      $thinking_ratio_used: turn.thinking_ratio_used ?? acct.thinking_ratio_used,
      $thinking_estimation_method: turn.thinking_estimation_method ?? acct.thinking_estimation_method,
      $total_effective_output_tokens:
        turn.total_effective_output_tokens ?? acct.total_effective_output_tokens,
      $total_effective_tokens: turn.total_effective_tokens ?? acct.total_effective_tokens,
      $cost_cached_input_usd: turn.cost_cached_input_usd ?? acct.cost_cached_input_usd,
      $cost_fresh_input_usd: turn.cost_fresh_input_usd ?? acct.cost_fresh_input_usd,
      $cost_cache_write_usd: turn.cost_cache_write_usd ?? acct.cost_cache_write_usd,
      $cost_output_usd: turn.cost_output_usd ?? acct.cost_output_usd,
      $cost_thinking_usd: turn.cost_thinking_usd ?? acct.cost_thinking_usd,
      $estimated_api_cost_usd: turn.estimated_api_cost_usd ?? acct.estimated_api_cost_usd,
      $usage_weekly_delta_pct: turn.usage_weekly_delta_pct ?? acct.usage_weekly_delta_pct,
      $was_downgraded: wasDowngradedInt,
      $context_overflow: contextOverflowInt,
      $thinking_low_tokens: turn.thinking_low_tokens ?? acct.thinking_low_tokens,
      $thinking_high_tokens: turn.thinking_high_tokens ?? acct.thinking_high_tokens,
    });
  }

  recordMcpCall(call: McpCallRecord): void {
    this.insertMcpCallStmt.run({
      $turn_uuid: call.turn_uuid,
      $tool_name: call.tool_name,
      $target: call.target,
      $arg_tokens: call.arg_tokens,
      $result_tokens: call.result_tokens,
      $duration_ms: call.duration_ms,
      $is_error: call.is_error ? 1 : 0,
      $round_step: call.round_step ?? null,
      $created_at: call.created_at ?? null,
    });
  }

  recordQuotaSnapshot(snap: QuotaSnapshotRecord): void {
    this.insertQuotaStmt.run({
      $account_id: snap.account_id,
      $window_type: snap.window_type,
      $used_percent: snap.used_percent,
      $remaining_percent: snap.remaining_percent,
      $resets_at: snap.resets_at,
      $raw_json: snap.raw_json ?? null,
      $source_rpc: snap.source_rpc ?? "jSf9Qc",
      $trigger_reason: snap.trigger_reason,
      $trigger_detail: snap.trigger_detail ?? null,
    });
  }

  getRecentRateLimitEvents(limit = 15): RateLimitEventRow[] {
    return this.db
      .prepare(`
        SELECT captured_at, account_id, window_type, remaining_percent, trigger_detail
        FROM quota_snapshots
        WHERE trigger_reason = 'rate_limit'
        ORDER BY id DESC
        LIMIT $limit
      `)
      .all({ $limit: limit }) as RateLimitEventRow[];
  }

  /**
   * Idempotently recomputes all 20 S-tier telemetry fields for every historical turn
   * in chronological order per `(account_id, session_id)` inside a single transaction.
   */
  backfillTelemetry(accountsMap?: Map<string, { billing_kind?: string }>): BackfillResult {
    return this.db.transaction(() => {
      const turnsStmt = this.db.prepare(`
        SELECT
          id, turn_uuid, session_id, account_id, account_tier, account_billing_kind, interaction_mode, thinking_level,
          requested_model, observed_model, prompt_tokens, mcp_result_tokens,
          text_output_tokens, mcp_call_tokens, total_output_tokens, mcp_call_count,
          latency_ms, status, created_at, usage_weekly_delta_pct, tokenizer_id
        FROM turns
        ORDER BY created_at ASC, id ASC
      `);
      const callsStmt = this.db.prepare(`
        SELECT turn_uuid, arg_tokens, result_tokens, duration_ms, created_at, round_step
        FROM mcp_calls
        ORDER BY id ASC
      `);
      const updateStmt = this.db.prepare(`
        UPDATE turns SET
          observed_model = $observed_model,
          tokenizer_id = $tokenizer_id,
          account_billing_kind = $account_billing_kind,
          llm_step_count = $llm_step_count,
          context_tokens_before = $context_tokens_before,
          context_tokens_after = $context_tokens_after,
          fresh_input_tokens = $fresh_input_tokens,
          cached_input_tokens = $cached_input_tokens,
          cache_hit_rate = $cache_hit_rate,
          cache_warm = $cache_warm,
          estimated_thinking_tokens = $estimated_thinking_tokens,
          thinking_ratio_used = $thinking_ratio_used,
          thinking_estimation_method = $thinking_estimation_method,
          total_effective_output_tokens = $total_effective_output_tokens,
          total_effective_tokens = $total_effective_tokens,
          cost_cached_input_usd = $cost_cached_input_usd,
          cost_fresh_input_usd = $cost_fresh_input_usd,
          cost_cache_write_usd = $cost_cache_write_usd,
          cost_output_usd = $cost_output_usd,
          cost_thinking_usd = $cost_thinking_usd,
          estimated_api_cost_usd = $estimated_api_cost_usd,
          usage_weekly_delta_pct = $usage_weekly_delta_pct,
          was_downgraded = $was_downgraded,
          context_overflow = $context_overflow,
          thinking_low_tokens = $thinking_low_tokens,
          thinking_high_tokens = $thinking_high_tokens
        WHERE id = $id
      `);

      try {
        const allTurns = turnsStmt.all() as Array<{
          id: number;
          turn_uuid: string;
          session_id: string;
          account_id: string;
          account_tier: AccountTier;
          account_billing_kind: string | null;
          interaction_mode: InteractionMode;
          thinking_level: string;
          requested_model: string;
          observed_model: string | null;
          prompt_tokens: number;
          mcp_result_tokens: number;
          text_output_tokens: number;
          mcp_call_tokens: number;
          total_output_tokens: number;
          mcp_call_count: number;
          latency_ms: number;
          status: string;
          created_at: string;
          usage_weekly_delta_pct: number | null;
          tokenizer_id: string | null;
        }>;
        const allCalls = callsStmt.all() as Array<McpCallForAccounting & { turn_uuid: string }>;

        const callsByTurn = new Map<string, McpCallForAccounting[]>();
        for (const c of allCalls) {
          const list = callsByTurn.get(c.turn_uuid) ?? [];
          list.push(c);
          callsByTurn.set(c.turn_uuid, list);
        }

        const kvBySession = new Map<string, SessionKvState>();
        let updated = 0;

        for (const t of allTurns) {
          const kvKey = `${t.account_id}\0${t.session_id}\0${t.interaction_mode}`;
          const prevState = kvBySession.get(kvKey) ?? { contextTokens: 0, lastTurnEndMs: null };
          const billingKindOverride =
            accountsMap?.get(t.account_id)?.billing_kind ??
            (accountsMap && t.account_billing_kind === "paid_pro"
              ? "subscription_pro"
              : undefined);

          const rawAcct = computeTurnAccounting(
            {
              observed_model: t.observed_model,
              requested_model: t.requested_model,
              account_tier: t.account_tier,
              account_billing_kind: billingKindOverride ?? t.account_billing_kind ?? undefined,
              thinking_level: t.thinking_level,
              prompt_tokens: t.prompt_tokens,
              mcp_result_tokens: t.mcp_result_tokens,
              text_output_tokens: t.text_output_tokens,
              mcp_call_tokens: t.mcp_call_tokens,
              total_output_tokens: t.total_output_tokens,
              mcp_call_count: t.mcp_call_count,
              latency_ms: t.latency_ms,
              created_at: t.created_at,
              usage_weekly_delta_pct: t.usage_weekly_delta_pct,
              tokenizer_id: t.tokenizer_id ?? undefined,
              mcp_calls: callsByTurn.get(t.turn_uuid) ?? [],
            },
            prevState,
          );

          const failedZeroOutput = TelemetryDB.isFailedZeroOutputTurn(t.status, t.total_output_tokens);
          const acct = failedZeroOutput
            ? {
                ...rawAcct,
                context_tokens_before: prevState.contextTokens,
                context_tokens_after: prevState.contextTokens,
                fresh_input_tokens: 0,
                cached_input_tokens: 0,
                cache_hit_rate: 0,
                cache_warm: false,
                estimated_thinking_tokens: 0,
                thinking_ratio_used: 0,
                thinking_estimation_method: "none" as const,
                total_effective_output_tokens: 0,
                total_effective_tokens: 0,
                cost_cached_input_usd: 0,
                cost_fresh_input_usd: 0,
                cost_cache_write_usd: 0,
                cost_output_usd: 0,
                cost_thinking_usd: 0,
                estimated_api_cost_usd: 0,
                thinking_low_tokens: 0,
                thinking_high_tokens: 0,
                context_overflow: false,
                next_kv_state: prevState,
              }
            : rawAcct;

          if (TelemetryDB.isKvAdvancingStatus(t.status)) {
            kvBySession.set(kvKey, acct.next_kv_state);
          } else if (!kvBySession.has(kvKey)) {
            kvBySession.set(kvKey, prevState);
          }

          updateStmt.run({
            $id: t.id,
            $observed_model: acct.canonical_model,
            $tokenizer_id: acct.tokenizer_id,
            $account_billing_kind: acct.account_billing_kind,
            $llm_step_count: acct.llm_step_count,
            $context_tokens_before: acct.context_tokens_before,
            $context_tokens_after: acct.context_tokens_after,
            $fresh_input_tokens: acct.fresh_input_tokens,
            $cached_input_tokens: acct.cached_input_tokens,
            $cache_hit_rate: acct.cache_hit_rate,
            $cache_warm: acct.cache_warm ? 1 : 0,
            $estimated_thinking_tokens: acct.estimated_thinking_tokens,
            $thinking_ratio_used: acct.thinking_ratio_used,
            $thinking_estimation_method: acct.thinking_estimation_method,
            $total_effective_output_tokens: acct.total_effective_output_tokens,
            $total_effective_tokens: acct.total_effective_tokens,
            $cost_cached_input_usd: acct.cost_cached_input_usd,
            $cost_fresh_input_usd: acct.cost_fresh_input_usd,
            $cost_cache_write_usd: acct.cost_cache_write_usd,
            $cost_output_usd: acct.cost_output_usd,
            $cost_thinking_usd: acct.cost_thinking_usd,
            $estimated_api_cost_usd: acct.estimated_api_cost_usd,
            $usage_weekly_delta_pct: acct.usage_weekly_delta_pct,
            $was_downgraded: acct.was_downgraded ? 1 : 0,
            $context_overflow: acct.context_overflow ? 1 : 0,
            $thinking_low_tokens: acct.thinking_low_tokens,
            $thinking_high_tokens: acct.thinking_high_tokens,
          });
          updated += 1;
        }

        return { updated, sessions: kvBySession.size };
      } finally {
        turnsStmt.finalize();
        callsStmt.finalize();
        updateStmt.finalize();
      }
    })();
  }

  getDailyStats(accountId?: string, timeZone?: string): DailyStatsRow[] {
    if (timeZone && timeZone !== "UTC") {
      return this.getDailyStatsInTimeZone(accountId, timeZone);
    }
    const where = accountId ? "WHERE t.account_id = $account_id" : "";
    // P2 #20: Filter daily_quota CTE to 5h window_type only (plus account_id when filtered).
    const quotaWhere = accountId
      ? "WHERE window_type = '5h' AND account_id = $account_id"
      : "WHERE window_type = '5h'";
    const sql = `
      WITH daily_quota AS (
        SELECT substr(captured_at, 1, 10) AS day, MAX(used_percent) AS peak_usage_pct
        FROM quota_snapshots
        ${quotaWhere}
        GROUP BY day
      )
      SELECT
        substr(t.created_at, 1, 10) AS day,
        t.interaction_mode,
        COUNT(*) AS turns,
        SUM(t.prompt_tokens) AS prompt_tokens,
        SUM(t.mcp_result_tokens) AS mcp_result_tokens,
        SUM(t.total_input_tokens) AS total_input_tokens,
        SUM(t.total_output_tokens) AS total_output_tokens,
        SUM(t.total_input_tokens + t.total_output_tokens) AS total_tokens,
        SUM(t.mcp_call_count) AS mcp_calls,
        SUM(CASE WHEN t.status = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limit_hits,
        dq.peak_usage_pct,
        SUM(t.usage_5h_delta_pct) AS usage_5h_delta_sum,
        COALESCE(SUM(t.fresh_input_tokens), 0) AS fresh_input_tokens,
        COALESCE(SUM(t.cached_input_tokens), 0) AS cached_input_tokens,
        CASE
          WHEN COALESCE(SUM(t.fresh_input_tokens + t.cached_input_tokens), 0) > 0
            THEN CAST(COALESCE(SUM(t.cached_input_tokens), 0) AS REAL) / SUM(t.fresh_input_tokens + t.cached_input_tokens)
          ELSE 0
        END AS cache_hit_rate,
        COALESCE(SUM(t.estimated_thinking_tokens), 0) AS estimated_thinking_tokens,
        COALESCE(SUM(t.total_effective_tokens), 0) AS total_effective_tokens,
        COALESCE(SUM(t.estimated_api_cost_usd), 0) AS estimated_api_cost_usd
      FROM turns t
      LEFT JOIN daily_quota dq ON dq.day = substr(t.created_at, 1, 10)
      ${where}
      GROUP BY day, t.interaction_mode
      ORDER BY day DESC, t.interaction_mode ASC
    `;
    const stmt = this.db.prepare(sql);
    try {
      return stmt.all(accountId ? { $account_id: accountId } : {}) as DailyStatsRow[];
    } finally {
      stmt.finalize();
    }
  }

  private getDailyStatsInTimeZone(accountId: string | undefined, timeZone: string): DailyStatsRow[] {
    const turnWhere = accountId ? "WHERE account_id = $account_id" : "";
    const quotaWhere = accountId
      ? "WHERE window_type = '5h' AND account_id = $account_id"
      : "WHERE window_type = '5h'";
    const turnsStmt = this.db.prepare(`
      SELECT
        created_at, interaction_mode, prompt_tokens, mcp_result_tokens,
        total_input_tokens, total_output_tokens, mcp_call_count, status,
        usage_5h_delta_pct, fresh_input_tokens, cached_input_tokens,
        estimated_thinking_tokens, total_effective_tokens, estimated_api_cost_usd
      FROM turns
      ${turnWhere}
    `);
    const quotaStmt = this.db.prepare(`
      SELECT captured_at, used_percent
      FROM quota_snapshots
      ${quotaWhere}
    `);
    try {
      const params: Record<string, string> = accountId ? { $account_id: accountId } : {};
      const quotaRows = quotaStmt.all(params) as Array<{ captured_at: string; used_percent: number | null }>;
      const peakByDay = new Map<string, number>();
      for (const q of quotaRows) {
        if (q.used_percent === null || q.used_percent === undefined) continue;
        const day = formatDateInTz(q.captured_at, timeZone);
        const cur = peakByDay.get(day);
        if (cur === undefined || q.used_percent > cur) {
          peakByDay.set(day, q.used_percent);
        }
      }

      const turnRows = turnsStmt.all(params) as Array<{
        created_at: string;
        interaction_mode: InteractionMode;
        prompt_tokens: number;
        mcp_result_tokens: number;
        total_input_tokens: number;
        total_output_tokens: number;
        mcp_call_count: number;
        status: string;
        usage_5h_delta_pct: number | null;
        fresh_input_tokens: number;
        cached_input_tokens: number;
        estimated_thinking_tokens: number;
        total_effective_tokens: number;
        estimated_api_cost_usd: number;
      }>;

      const buckets = new Map<string, DailyStatsRow>();
      for (const t of turnRows) {
        const day = formatDateInTz(t.created_at, timeZone);
        const key = `${day}\0${t.interaction_mode}`;
        let row = buckets.get(key);
        if (!row) {
          row = {
            day,
            interaction_mode: t.interaction_mode,
            turns: 0,
            prompt_tokens: 0,
            mcp_result_tokens: 0,
            total_input_tokens: 0,
            total_output_tokens: 0,
            total_tokens: 0,
            mcp_calls: 0,
            rate_limit_hits: 0,
            peak_usage_pct: peakByDay.get(day) ?? null,
            usage_5h_delta_sum: null,
            fresh_input_tokens: 0,
            cached_input_tokens: 0,
            cache_hit_rate: 0,
            estimated_thinking_tokens: 0,
            total_effective_tokens: 0,
            estimated_api_cost_usd: 0,
          };
          buckets.set(key, row);
        }
        row.turns += 1;
        row.prompt_tokens += t.prompt_tokens;
        row.mcp_result_tokens += t.mcp_result_tokens;
        row.total_input_tokens += t.total_input_tokens;
        row.total_output_tokens += t.total_output_tokens;
        row.total_tokens += t.total_input_tokens + t.total_output_tokens;
        row.mcp_calls += t.mcp_call_count;
        if (t.status === "rate_limited") row.rate_limit_hits += 1;
        if (t.usage_5h_delta_pct !== null && t.usage_5h_delta_pct !== undefined) {
          row.usage_5h_delta_sum = (row.usage_5h_delta_sum ?? 0) + t.usage_5h_delta_pct;
        }
        row.fresh_input_tokens += t.fresh_input_tokens ?? 0;
        row.cached_input_tokens += t.cached_input_tokens ?? 0;
        row.estimated_thinking_tokens += t.estimated_thinking_tokens ?? 0;
        row.total_effective_tokens += t.total_effective_tokens ?? 0;
        row.estimated_api_cost_usd += t.estimated_api_cost_usd ?? 0;
      }

      const result: DailyStatsRow[] = [];
      for (const r of buckets.values()) {
        const denom = r.fresh_input_tokens + r.cached_input_tokens;
        r.cache_hit_rate = denom > 0 ? r.cached_input_tokens / denom : 0;
        result.push(r);
      }
      result.sort((a, b) =>
        a.day !== b.day
          ? b.day.localeCompare(a.day)
          : a.interaction_mode.localeCompare(b.interaction_mode),
      );
      return result;
    } finally {
      turnsStmt.finalize();
      quotaStmt.finalize();
    }
  }

  /** Aggregates token burn in N-hour buckets (default 5h). */
  getWindowStats(accountId?: string, windowHours = 5, timeZone?: string): WindowStatsRow[] {
    const safeHours = Number.isFinite(windowHours) ? Math.max(1, Math.floor(windowHours)) : 5;
    const seconds = safeHours * 3600;
    const where = accountId ? "WHERE account_id = $account_id" : "";
    const sql = `
      SELECT
        strftime('%Y-%m-%dT%H:00:00Z', (CAST(strftime('%s', created_at) AS INTEGER) / ${seconds}) * ${seconds}, 'unixepoch') AS window_start,
        interaction_mode,
        COUNT(*) AS turns,
        SUM(total_input_tokens) AS total_input_tokens,
        SUM(total_output_tokens) AS total_output_tokens,
        SUM(total_input_tokens + total_output_tokens) AS total_tokens,
        SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limit_hits,
        COALESCE(SUM(fresh_input_tokens), 0) AS fresh_input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        CASE
          WHEN COALESCE(SUM(fresh_input_tokens + cached_input_tokens), 0) > 0
            THEN CAST(COALESCE(SUM(cached_input_tokens), 0) AS REAL) / SUM(fresh_input_tokens + cached_input_tokens)
          ELSE 0
        END AS cache_hit_rate,
        COALESCE(SUM(estimated_thinking_tokens), 0) AS estimated_thinking_tokens,
        COALESCE(SUM(total_effective_tokens), 0) AS total_effective_tokens,
        COALESCE(SUM(estimated_api_cost_usd), 0) AS estimated_api_cost_usd
      FROM turns
      ${where}
      GROUP BY window_start, interaction_mode
      ORDER BY window_start DESC, interaction_mode ASC
    `;
    const stmt = this.db.prepare(sql);
    try {
      const rows = stmt.all(accountId ? { $account_id: accountId } : {}) as WindowStatsRow[];
      if (timeZone && timeZone !== "UTC") {
        return rows.map((r) => ({
          ...r,
          window_start: formatWindowInTz(r.window_start, timeZone),
        }));
      }
      return rows;
    } finally {
      stmt.finalize();
    }
  }

  updateTurnQuotaDeltas(
    turnUuid: string,
    delta5h: number | null,
    deltaWeekly: number | null,
  ): boolean {
    const clean5h =
      typeof delta5h === "number" && Number.isFinite(delta5h) && delta5h >= 0
        ? Math.round(delta5h * 100) / 100
        : null;
    const cleanWeekly =
      typeof deltaWeekly === "number" && Number.isFinite(deltaWeekly) && deltaWeekly >= 0
        ? Math.round(deltaWeekly * 100) / 100
        : null;
    if (clean5h === null && cleanWeekly === null) return false;
    const stmt = this.db.prepare(`
      UPDATE turns
      SET
        usage_5h_delta_pct = COALESCE($d5h, usage_5h_delta_pct),
        usage_weekly_delta_pct = COALESCE($dwk, usage_weekly_delta_pct)
      WHERE turn_uuid = $turn_uuid
    `);
    try {
      const info = stmt.run({
        $turn_uuid: turnUuid,
        $d5h: clean5h,
        $dwk: cleanWeekly,
      });
      return info.changes > 0;
    } finally {
      stmt.finalize();
    }
  }

  getAccountUsageSummaries(
    accounts: AccountEntry[],
    opts?: string | AccountUsageSummaryOptions,
  ): AccountUsageSummary[] {
    const options: AccountUsageSummaryOptions =
      typeof opts === "string" ? { accountId: opts } : (opts ?? {});
    const filterAccountId = options.accountId;
    const includeLegacy = options.includeLegacy ?? true;
    const sinceIso = options.sinceIso;

    const configuredIds = new Set(accounts.map((a) => a.id));
    const burnRows = this.getCumulativeQuotaBurn(sinceIso, filterAccountId);
    const burnByKey = new Map<string, CumulativeQuotaBurnRow>();
    for (const row of burnRows) {
      burnByKey.set(`${row.account_id}::${row.window_type}`, row);
    }

    const queryAgg = (accountId: string) => {
      if (!sinceIso) {
        return this.accountAggStmt.get({ $account_id: accountId }) as {
          turns: number;
          llm_steps: number;
          total_input_tokens: number;
          total_output_tokens: number;
          total_tokens: number;
          fresh_input_tokens: number;
          cached_input_tokens: number;
          estimated_thinking_tokens: number;
          total_effective_tokens: number;
          estimated_api_cost_usd: number;
          rate_limit_hits: number;
          downgraded_turns: number;
          last_turn_at: string | null;
        };
      }
      const stmt = this.db.prepare(`
        SELECT
          COUNT(*) AS turns,
          COALESCE(SUM(llm_step_count), 0) AS llm_steps,
          COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
          COALESCE(SUM(total_output_tokens), 0) AS total_output_tokens,
          COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS total_tokens,
          COALESCE(SUM(fresh_input_tokens), 0) AS fresh_input_tokens,
          COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
          COALESCE(SUM(estimated_thinking_tokens), 0) AS estimated_thinking_tokens,
          COALESCE(SUM(total_effective_tokens), 0) AS total_effective_tokens,
          COALESCE(SUM(estimated_api_cost_usd), 0) AS estimated_api_cost_usd,
          COALESCE(SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END), 0) AS rate_limit_hits,
          COALESCE(SUM(CASE WHEN was_downgraded != 0 THEN 1 ELSE 0 END), 0) AS downgraded_turns,
          MAX(created_at) AS last_turn_at
        FROM turns
        WHERE account_id = $account_id AND created_at >= $since
      `);
      try {
        return stmt.get({ $account_id: accountId, $since: sinceIso }) as {
          turns: number;
          llm_steps: number;
          total_input_tokens: number;
          total_output_tokens: number;
          total_tokens: number;
          fresh_input_tokens: number;
          cached_input_tokens: number;
          estimated_thinking_tokens: number;
          total_effective_tokens: number;
          estimated_api_cost_usd: number;
          rate_limit_hits: number;
          downgraded_turns: number;
          last_turn_at: string | null;
        };
      } finally {
        stmt.finalize();
      }
    };

    const buildSummary = (a: {
      id: string;
      tier: AccountTier;
      user_index: number;
      priority: number;
      models: string[];
      is_legacy?: boolean;
    }): AccountUsageSummary => {
      const agg = queryAgg(a.id);
      const w5 = this.accountSnapStmt.get({ $account_id: a.id, $window_type: "5h" }) as {
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
      } | null;
      const ww = this.accountSnapStmt.get({ $account_id: a.id, $window_type: "weekly" }) as {
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
      } | null;
      const capturedAt = [w5?.captured_at, ww?.captured_at].filter(Boolean).sort().at(-1) ?? null;
      const freshIn = agg.fresh_input_tokens ?? 0;
      const cachedIn = agg.cached_input_tokens ?? 0;
      const hitRate = freshIn + cachedIn > 0 ? cachedIn / (freshIn + cachedIn) : 0;
      const b5 = burnByKey.get(`${a.id}::5h`);
      const bw = burnByKey.get(`${a.id}::weekly`);
      return {
        account_id: a.id,
        tier: a.tier,
        user_index: a.user_index,
        priority: a.priority,
        models: a.models,
        turns: agg.turns ?? 0,
        llm_steps: agg.llm_steps ?? 0,
        total_input_tokens: agg.total_input_tokens ?? 0,
        total_output_tokens: agg.total_output_tokens ?? 0,
        total_tokens: agg.total_tokens ?? 0,
        fresh_input_tokens: freshIn,
        cached_input_tokens: cachedIn,
        cache_hit_rate: hitRate,
        estimated_thinking_tokens: agg.estimated_thinking_tokens ?? 0,
        total_effective_tokens: agg.total_effective_tokens ?? 0,
        estimated_api_cost_usd: agg.estimated_api_cost_usd ?? 0,
        rate_limit_hits: agg.rate_limit_hits ?? 0,
        downgraded_turns: agg.downgraded_turns ?? 0,
        cumulative_5h_burned_pct: b5?.burned_pct ?? 0,
        cumulative_weekly_burned_pct: bw?.burned_pct ?? 0,
        last_turn_at: agg.last_turn_at ?? null,
        five_hour_used_pct: w5?.used_percent ?? null,
        five_hour_remaining_pct: w5?.remaining_percent ?? null,
        five_hour_resets_at: w5?.resets_at ?? null,
        weekly_used_pct: ww?.used_percent ?? null,
        weekly_remaining_pct: ww?.remaining_percent ?? null,
        weekly_resets_at: ww?.resets_at ?? null,
        quota_captured_at: capturedAt,
        ...(a.is_legacy ? { is_legacy: true } : {}),
      };
    };

    const selectedConfigured = filterAccountId
      ? accounts.filter((a) => a.id === filterAccountId)
      : accounts;
    const results = selectedConfigured.map((a) => buildSummary(a));

    if (includeLegacy || (filterAccountId && !configuredIds.has(filterAccountId))) {
      const legacyClauses: string[] = [];
      const legacyParams: Record<string, string> = {};
      if (filterAccountId) {
        legacyClauses.push("account_id = $account_id");
        legacyParams.$account_id = filterAccountId;
      }
      if (sinceIso) {
        legacyClauses.push("created_at >= $since");
        legacyParams.$since = sinceIso;
      }
      const legacyWhere = legacyClauses.length > 0 ? `WHERE ${legacyClauses.join(" AND ")}` : "";
      const legacyStmt = this.db.prepare(`
        SELECT account_id, MAX(account_tier) AS tier, COUNT(*) AS turns
        FROM turns
        ${legacyWhere}
        GROUP BY account_id
        ORDER BY turns DESC, account_id ASC
      `);
      try {
        const dbAccounts = legacyStmt.all(legacyParams) as Array<{
          account_id: string;
          tier: string | null;
          turns: number;
        }>;
        for (const row of dbAccounts) {
          if (configuredIds.has(row.account_id)) continue;
          const tier: AccountTier = row.tier === "pro" ? "pro" : "free";
          results.push(
            buildSummary({
              id: row.account_id,
              tier,
              user_index: -1,
              priority: 999,
              models: [],
              is_legacy: true,
            }),
          );
        }
      } finally {
        legacyStmt.finalize();
      }
    }

    return results;
  }

  getExportRows(accountId?: string): ExportRow[] {
    const where = accountId ? "WHERE t.account_id = $account_id" : "";
    const sql = `
      SELECT
        t.turn_uuid,
        t.created_at,
        t.account_id,
        t.account_tier,
        t.account_billing_kind,
        t.driver,
        t.interaction_mode,
        t.thinking_level,
        t.requested_model,
        t.observed_model,
        t.tokenizer_id,
        t.llm_step_count,
        t.context_tokens_before,
        t.context_tokens_after,
        t.prompt_tokens,
        t.mcp_result_tokens,
        t.total_input_tokens,
        t.fresh_input_tokens,
        t.cached_input_tokens,
        t.cache_hit_rate,
        t.cache_warm,
        t.text_output_tokens,
        t.mcp_call_tokens,
        t.total_output_tokens,
        t.estimated_thinking_tokens,
        t.thinking_ratio_used,
        t.thinking_estimation_method,
        t.total_effective_output_tokens,
        t.total_effective_tokens,
        t.cost_cached_input_usd,
        t.cost_fresh_input_usd,
        t.cost_cache_write_usd,
        t.cost_output_usd,
        t.cost_thinking_usd,
        t.estimated_api_cost_usd,
        t.mcp_call_count,
        t.latency_ms,
        t.usage_5h_delta_pct,
        t.usage_weekly_delta_pct,
        t.was_downgraded,
        t.context_overflow,
        t.thinking_low_tokens,
        t.thinking_high_tokens,
        t.status,
        (
          SELECT q.used_percent
          FROM quota_snapshots q
          WHERE q.account_id = t.account_id
            AND q.window_type = '5h'
            AND q.captured_at <= t.created_at
          ORDER BY q.captured_at DESC, q.id DESC
          LIMIT 1
        ) AS latest_5h_used_pct
      FROM turns t
      ${where}
      ORDER BY t.created_at ASC
    `;
    const stmt = this.db.prepare(sql);
    try {
      return stmt.all(accountId ? { $account_id: accountId } : {}) as ExportRow[];
    } finally {
      stmt.finalize();
    }
  }

  /**
   * Computes reset-safe cumulative 5h and weekly % burned directly from `quota_snapshots`.
   * Sums positive `used_percent` deltas within the same `resets_at` window, and adds
   * `used_percent` whenever `resets_at` advances or `used_percent` drops by > `resetThresholdPct`.
   */
  getCumulativeQuotaBurn(
    sinceIso?: string,
    accountId?: string,
    resetThresholdPct = 15,
  ): CumulativeQuotaBurnRow[] {
    const clauses: string[] = ["window_type IN ('5h', 'weekly')"];
    const params: Record<string, string> = {};
    if (accountId) {
      clauses.push("account_id = $account_id");
      params.$account_id = accountId;
    }
    if (sinceIso) {
      clauses.push("captured_at >= $since");
      params.$since = sinceIso;
    }
    const stmt = this.db.prepare(`
      SELECT account_id, window_type, used_percent, remaining_percent, resets_at, captured_at, id
      FROM quota_snapshots
      WHERE ${clauses.join(" AND ")}
      ORDER BY account_id ASC, window_type ASC, captured_at ASC, id ASC
    `);
    try {
      const rows = stmt.all(params) as Array<{
        account_id: string;
        window_type: "5h" | "weekly";
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
        id: number;
      }>;
      const groups = new Map<
        string,
        CumulativeQuotaBurnRow & {
          prevUsed: number | null;
          prevResetsAtMs: number | null;
          prevResetsAtRaw: string | null;
        }
      >();
      for (const r of rows) {
        const key = `${r.account_id}\0${r.window_type}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            account_id: r.account_id,
            window_type: r.window_type,
            snapshots: 0,
            resets_detected: 0,
            burned_pct: 0,
            latest_used_pct: null,
            latest_remaining_pct: null,
            latest_resets_at: null,
            prevUsed: null,
            prevResetsAtMs: null,
            prevResetsAtRaw: null,
          };
          groups.set(key, g);
        }
        g.snapshots += 1;
        g.latest_used_pct = r.used_percent;
        g.latest_remaining_pct = r.remaining_percent;
        if (r.resets_at !== null) {
          g.latest_resets_at = r.resets_at;
        }
        const capMs = Date.parse(r.captured_at);
        const currResetMs = parseResetTimestampMs(
          r.resets_at,
          Number.isFinite(capMs) ? capMs : Date.now(),
        );
        const resetAdvanced =
          currResetMs !== null && g.prevResetsAtMs !== null
            ? currResetMs > g.prevResetsAtMs + 60_000
            : false;
        const resetsAtChanged =
          currResetMs !== null && g.prevResetsAtMs !== null
            ? Math.abs(currResetMs - g.prevResetsAtMs) > 60_000
            : Boolean(r.resets_at && g.prevResetsAtRaw && r.resets_at !== g.prevResetsAtRaw);
        if (r.used_percent !== null && Number.isFinite(r.used_percent)) {
          if (g.prevUsed !== null) {
            if (
              g.prevUsed - r.used_percent > resetThresholdPct ||
              resetAdvanced ||
              (resetsAtChanged && r.used_percent < g.prevUsed)
            ) {
              g.resets_detected += 1;
              g.burned_pct += Math.max(0, r.used_percent);
            } else if (r.used_percent > g.prevUsed) {
              g.burned_pct += r.used_percent - g.prevUsed;
            }
          }
          g.prevUsed = r.used_percent;
        }
        if (r.resets_at !== null) {
          g.prevResetsAtMs = currResetMs;
          g.prevResetsAtRaw = r.resets_at;
        }
      }
      return [...groups.values()].map(
        ({ prevUsed: _, prevResetsAtMs: __, prevResetsAtRaw: ___, ...row }) => ({
          ...row,
          burned_pct: Math.round(row.burned_pct * 100) / 100,
        }),
      );
    } finally {
      stmt.finalize();
    }
  }

  /**
   * Computes reset-safe monotonic positive deltas across `5h` and `weekly` quota snapshots.
   * A drop exceeding `resetThresholdPct` (default 15%) is treated as a new quota window reset.
   */
  getQuotaCalibration(
    accountId?: string,
    resetThresholdPct = 15,
    sinceIso?: string,
  ): QuotaCalibrationRow[] {
    return this.getCumulativeQuotaBurn(sinceIso, accountId, resetThresholdPct).map((r) => ({
      account_id: r.account_id,
      window_type: r.window_type,
      snapshots: r.snapshots,
      resets_detected: r.resets_detected,
      monotonic_delta_pct: r.burned_pct,
      latest_used_pct: r.latest_used_pct,
      latest_remaining_pct: r.latest_remaining_pct,
    }));
  }

  getSensitivityBreakdown(accountId?: string, sinceIso?: string): SensitivityBreakdown {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (accountId) {
      clauses.push("account_id = $account_id");
      params.$account_id = accountId;
    }
    if (sinceIso) {
      clauses.push("created_at >= $since");
      params.$since = sinceIso;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = this.db.prepare(`
      SELECT
        observed_model,
        fresh_input_tokens,
        cached_input_tokens,
        cache_warm,
        total_output_tokens,
        estimated_thinking_tokens,
        thinking_low_tokens,
        thinking_high_tokens,
        total_effective_tokens,
        cost_fresh_input_usd,
        cost_cache_write_usd,
        cost_cached_input_usd,
        cost_output_usd,
        estimated_api_cost_usd,
        was_downgraded,
        context_overflow
      FROM turns
      ${where}
    `);
    try {
      const rows = stmt.all(params) as Array<{
        observed_model: string | null;
        fresh_input_tokens: number;
        cached_input_tokens: number;
        cache_warm: number;
        total_output_tokens: number;
        estimated_thinking_tokens: number;
        thinking_low_tokens: number;
        thinking_high_tokens: number;
        total_effective_tokens: number;
        cost_fresh_input_usd: number;
        cost_cache_write_usd: number;
        cost_cached_input_usd: number;
        cost_output_usd: number;
        estimated_api_cost_usd: number;
        was_downgraded: number;
        context_overflow: number;
      }>;
      let downgradedTurns = 0;
      let overflowTurns = 0;
      let lowThink = 0;
      let lowEff = 0;
      let lowCost = 0;
      let curThink = 0;
      let curEff = 0;
      let curCost = 0;
      let highThink = 0;
      let highEff = 0;
      let highCost = 0;
      let cacheWriteAddon = 0;

      for (const r of rows) {
        const model = (
          r.observed_model === "gemini-4-helium" || r.observed_model === "gemini-4-carbon"
            ? r.observed_model
            : "gemini-4-neon"
        ) as CanonicalModelId;
        const rates = MODEL_PRICING_USD_PER_M[model];
        const fresh = Math.max(0, r.fresh_input_tokens ?? 0);
        const cached = Math.max(0, r.cached_input_tokens ?? 0);
        const out = Math.max(0, r.total_output_tokens ?? 0);
        const lt = Math.max(0, r.thinking_low_tokens ?? r.estimated_thinking_tokens ?? 0);
        const ct = Math.max(0, r.estimated_thinking_tokens ?? 0);
        const ht = Math.max(0, r.thinking_high_tokens ?? r.estimated_thinking_tokens ?? 0);

        const isPostJan12Row = (r.cost_cache_write_usd ?? 0) > 0;
        const baseIoCost = isPostJan12Row
          ? (r.cost_fresh_input_usd ?? 0) +
            (r.cost_cache_write_usd ?? 0) +
            (r.cost_cached_input_usd ?? 0) +
            (r.cost_output_usd ?? 0)
          : (fresh / 1_000_000) * rates.freshInput +
            (cached / 1_000_000) * rates.cachedInput +
            (out / 1_000_000) * rates.output;

        if (r.was_downgraded) downgradedTurns += 1;
        if (r.context_overflow) overflowTurns += 1;

        lowThink += lt;
        lowEff += fresh + cached + out + lt;
        lowCost += baseIoCost + (lt / 1_000_000) * rates.thinking;

        curThink += ct;
        curEff += r.total_effective_tokens ?? fresh + cached + out + ct;
        curCost += r.estimated_api_cost_usd ?? baseIoCost + (ct / 1_000_000) * rates.thinking;

        highThink += ht;
        highEff += fresh + cached + out + ht;
        highCost += baseIoCost + (ht / 1_000_000) * rates.thinking;

        // Only project cache-write surcharge on pre-Jan-12 rows (where cost_cache_write_usd == 0)
        // for warm turns or fresh contexts meeting Google's 4,096-token implicit cache minimum.
        if (
          rates.cacheWrite !== null &&
          !isPostJan12Row &&
          (r.cache_warm === 1 || fresh >= IMPLICIT_CACHE_MIN_TOKENS)
        ) {
          cacheWriteAddon += (fresh / 1_000_000) * Math.max(0, rates.cacheWrite - rates.freshInput);
        }
      }

      const round2 = (v: number) => Math.round(v * 100) / 100;
      return {
        turns: rows.length,
        downgraded_turns: downgradedTurns,
        context_overflow_turns: overflowTurns,
        low_tool_aware: { thinking_tokens: lowThink, effective_tokens: lowEff, api_cost_usd: round2(lowCost) },
        current_db: { thinking_tokens: curThink, effective_tokens: curEff, api_cost_usd: round2(curCost) },
        uncapped_aa_high: { thinking_tokens: highThink, effective_tokens: highEff, api_cost_usd: round2(highCost) },
        jan12_cache_write: {
          cache_write_addon_usd: round2(cacheWriteAddon),
          projected_total_usd: round2(curCost + cacheWriteAddon),
        },
      };
    } finally {
      stmt.finalize();
    }
  }

  claimNextRrOffset(rrKey: string, modulo: number): number {
    if (!Number.isFinite(modulo) || modulo <= 1) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO pool_rr_state (rr_key, cursor, updated_at)
      VALUES ($rr_key, 1, $now_ms)
      ON CONFLICT(rr_key) DO UPDATE SET
        cursor = cursor + 1,
        updated_at = excluded.updated_at
      RETURNING cursor - 1 AS offset
    `);
    try {
      const row = stmt.get({ $rr_key: rrKey, $now_ms: Date.now() }) as { offset: number } | null;
      const raw = row?.offset ?? 0;
      return ((raw % modulo) + modulo) % modulo;
    } finally {
      stmt.finalize();
    }
  }

  setPoolCooldown(accountId: string, untilMs: number, reason: string): void {
    const stmt = this.db.prepare(`
      INSERT INTO pool_cooldowns (account_id, until_ms, reason, updated_at)
      VALUES ($account_id, $until_ms, $reason, $now_ms)
      ON CONFLICT(account_id) DO UPDATE SET
        until_ms = excluded.until_ms,
        reason = excluded.reason,
        updated_at = excluded.updated_at
    `);
    try {
      stmt.run({
        $account_id: accountId,
        $until_ms: untilMs,
        $reason: reason,
        $now_ms: Date.now(),
      });
    } finally {
      stmt.finalize();
    }
  }

  clearPoolCooldown(accountId: string, expectedReason?: string): boolean {
    const sql = expectedReason
      ? `DELETE FROM pool_cooldowns WHERE account_id = $account_id AND reason = $reason`
      : `DELETE FROM pool_cooldowns WHERE account_id = $account_id`;
    const stmt = this.db.prepare(sql);
    try {
      const info = stmt.run(
        expectedReason
          ? { $account_id: accountId, $reason: expectedReason }
          : { $account_id: accountId },
      );
      return info.changes > 0;
    } finally {
      stmt.finalize();
    }
  }

  getActivePoolCooldowns(
    nowMs = Date.now(),
  ): Array<{ account_id: string; until_ms: number; reason: string }> {
    const stmt = this.db.prepare(`
      SELECT account_id, until_ms, reason
      FROM pool_cooldowns
      WHERE until_ms > $now_ms
    `);
    try {
      return stmt.all({ $now_ms: nowMs }) as Array<{
        account_id: string;
        until_ms: number;
        reason: string;
      }>;
    } finally {
      stmt.finalize();
    }
  }

  getRecentQuotaSnapshots(
    maxAge5hMs = 5 * 60 * 60 * 1000,
    maxAgeWeeklyMs = 7 * 24 * 60 * 60 * 1000,
  ): Array<{
    account_id: string;
    window_type: "5h" | "weekly";
    used_percent: number | null;
    remaining_percent: number | null;
    resets_at: string | null;
    captured_at: string;
  }> {
    const now = Date.now();
    const stmt = this.db.prepare(`
      SELECT q.account_id, q.window_type, q.used_percent, q.remaining_percent, q.resets_at, q.captured_at
      FROM quota_snapshots q
      INNER JOIN (
        SELECT account_id, window_type, MAX(id) AS max_id
        FROM quota_snapshots
        WHERE window_type IN ('5h', 'weekly')
        GROUP BY account_id, window_type
      ) latest ON latest.max_id = q.id
    `);
    try {
      const rows = stmt.all() as Array<{
        account_id: string;
        window_type: "5h" | "weekly";
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
      }>;
      return rows.filter((r) => {
        const capMs = Date.parse(r.captured_at);
        if (!Number.isFinite(capMs)) return false;
        const maxAge = r.window_type === "5h" ? maxAge5hMs : maxAgeWeeklyMs;
        return now - capMs <= maxAge;
      });
    } finally {
      stmt.finalize();
    }
  }

  getUsageBreakdownDetail(accountId?: string, sinceIso?: string): UsageBreakdownDetail {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (accountId) {
      clauses.push("account_id = $account_id");
      params.$account_id = accountId;
    }
    if (sinceIso) {
      clauses.push("created_at >= $since");
      params.$since = sinceIso;
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const aggStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS turns,
        COALESCE(SUM(llm_step_count), 0) AS llm_steps,
        COALESCE(SUM(CASE WHEN was_downgraded != 0 THEN 1 ELSE 0 END), 0) AS downgraded_turns,
        COALESCE(SUM(CASE WHEN context_overflow != 0 THEN 1 ELSE 0 END), 0) AS context_overflow_turns,
        COALESCE(SUM(fresh_input_tokens), 0) AS fresh_input,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input,
        COALESCE(SUM(CASE WHEN cache_warm = 1 OR fresh_input_tokens >= ${IMPLICIT_CACHE_MIN_TOKENS} THEN fresh_input_tokens ELSE 0 END), 0) AS cache_write_eligible,
        COALESCE(SUM(text_output_tokens), 0) AS text_output,
        COALESCE(SUM(mcp_call_tokens), 0) AS mcp_call_output,
        COALESCE(SUM(total_output_tokens), 0) AS total_output,
        COALESCE(SUM(estimated_thinking_tokens), 0) AS estimated_thinking,
        COALESCE(SUM(thinking_low_tokens), 0) AS thinking_low,
        COALESCE(SUM(thinking_high_tokens), 0) AS thinking_high,
        COALESCE(SUM(total_effective_tokens), 0) AS total_effective,
        COALESCE(SUM(cost_fresh_input_usd), 0) AS fresh_input_usd,
        COALESCE(SUM(cost_cached_input_usd), 0) AS cached_input_usd,
        COALESCE(SUM(cost_cache_write_usd), 0) AS cache_write_usd,
        COALESCE(SUM(cost_output_usd), 0) AS output_usd,
        COALESCE(SUM(cost_thinking_usd), 0) AS thinking_usd,
        COALESCE(SUM(estimated_api_cost_usd), 0) AS total_usd
      FROM turns
      ${where}
    `);

    const modelStmt = this.db.prepare(`
      SELECT
        requested_model,
        COALESCE(observed_model, 'unknown') AS observed_model,
        interaction_mode,
        COUNT(*) AS turns,
        COALESCE(SUM(llm_step_count), 0) AS llm_steps,
        COALESCE(SUM(total_effective_tokens), 0) AS total_effective_tokens,
        COALESCE(SUM(estimated_api_cost_usd), 0) AS estimated_api_cost_usd,
        COALESCE(SUM(CASE WHEN was_downgraded != 0 THEN 1 ELSE 0 END), 0) AS downgraded_turns
      FROM turns
      ${where}
      GROUP BY requested_model, observed_model, interaction_mode
      ORDER BY turns DESC, total_effective_tokens DESC
    `);

    const statusStmt = this.db.prepare(`
      SELECT status, COUNT(*) AS turns
      FROM turns
      ${where}
      GROUP BY status
      ORDER BY turns DESC, status ASC
    `);

    const latencyStmt = this.db.prepare(`
      SELECT latency_ms
      FROM turns
      ${where ? `${where} AND latency_ms > 0` : "WHERE latency_ms > 0"}
      ORDER BY latency_ms ASC
    `);

    const mcpClauses: string[] = [];
    if (accountId) mcpClauses.push("t.account_id = $account_id");
    if (sinceIso) mcpClauses.push("t.created_at >= $since");
    const mcpWhere = mcpClauses.length > 0 ? `WHERE ${mcpClauses.join(" AND ")}` : "";
    const mcpStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS total_calls,
        COALESCE(SUM(CASE WHEN m.is_error != 0 THEN 1 ELSE 0 END), 0) AS error_calls
      FROM mcp_calls m
      INNER JOIN turns t ON t.turn_uuid = m.turn_uuid
      ${mcpWhere}
    `);

    const acctTurnStmt = this.db.prepare(`
      SELECT
        account_id,
        COUNT(*) AS turns,
        COALESCE(SUM(total_effective_tokens), 0) AS total_effective_tokens,
        COALESCE(SUM(estimated_api_cost_usd), 0) AS estimated_api_cost_usd
      FROM turns
      ${where}
      GROUP BY account_id
      ORDER BY estimated_api_cost_usd DESC, account_id ASC
    `);

    try {
      const agg = aggStmt.get(params) as {
        turns: number;
        llm_steps: number;
        downgraded_turns: number;
        context_overflow_turns: number;
        fresh_input: number;
        cached_input: number;
        cache_write_eligible: number;
        text_output: number;
        mcp_call_output: number;
        total_output: number;
        estimated_thinking: number;
        thinking_low: number;
        thinking_high: number;
        total_effective: number;
        fresh_input_usd: number;
        cached_input_usd: number;
        cache_write_usd: number;
        output_usd: number;
        thinking_usd: number;
        total_usd: number;
      };
      const byModel = modelStmt.all(params) as UsageBreakdownDetail["by_model"];
      const byStatus = statusStmt.all(params) as UsageBreakdownDetail["by_status"];
      const latencies = (latencyStmt.all(params) as Array<{ latency_ms: number }>).map(
        (r) => r.latency_ms,
      );
      const percentile = (sorted: number[], p: number): number => {
        if (sorted.length === 0) return 0;
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
        return Math.round(sorted[idx]!);
      };
      const mcp = mcpStmt.get(params) as { total_calls: number; error_calls: number };

      const burnRows = this.getCumulativeQuotaBurn(sinceIso, accountId);
      const burnByAccount = new Map<
        string,
        { burned5h: number; burnedWk: number; resets5h: number; resetsWk: number }
      >();
      for (const b of burnRows) {
        const entry = burnByAccount.get(b.account_id) ?? {
          burned5h: 0,
          burnedWk: 0,
          resets5h: 0,
          resetsWk: 0,
        };
        if (b.window_type === "5h") {
          entry.burned5h = b.burned_pct;
          entry.resets5h = b.resets_detected;
        } else {
          entry.burnedWk = b.burned_pct;
          entry.resetsWk = b.resets_detected;
        }
        burnByAccount.set(b.account_id, entry);
      }

      const acctTurns = acctTurnStmt.all(params) as Array<{
        account_id: string;
        turns: number;
        total_effective_tokens: number;
        estimated_api_cost_usd: number;
      }>;
      const acctTurnMap = new Map(acctTurns.map((r) => [r.account_id, r]));
      const allAccountIds = new Set([...acctTurnMap.keys(), ...burnByAccount.keys()]);
      const quotaBurn: UsageBreakdownDetail["quota_burn"] = [];
      for (const aid of allAccountIds) {
        const b = burnByAccount.get(aid) ?? { burned5h: 0, burnedWk: 0, resets5h: 0, resetsWk: 0 };
        const t = acctTurnMap.get(aid) ?? {
          account_id: aid,
          turns: 0,
          total_effective_tokens: 0,
          estimated_api_cost_usd: 0,
        };
        const usdPer100 =
          b.burned5h > 0
            ? Math.round((t.estimated_api_cost_usd / (b.burned5h / 100)) * 100) / 100
            : null;
        const tokPer100 =
          b.burned5h > 0
            ? Math.round(t.total_effective_tokens / (b.burned5h / 100))
            : null;
        quotaBurn.push({
          account_id: aid,
          burned_5h_pct: b.burned5h,
          burned_weekly_pct: b.burnedWk,
          resets_5h: b.resets5h,
          resets_weekly: b.resetsWk,
          turns: t.turns,
          total_effective_tokens: t.total_effective_tokens,
          estimated_api_cost_usd: Math.round(t.estimated_api_cost_usd * 100) / 100,
          usd_per_100pct_5h: usdPer100,
          eff_tokens_per_100pct_5h: tokPer100,
        });
      }
      quotaBurn.sort((a, b) => b.estimated_api_cost_usd - a.estimated_api_cost_usd);

      const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
      const visibleOutput = (agg.text_output ?? 0) + (agg.mcp_call_output ?? 0);
      return {
        turns: agg.turns ?? 0,
        llm_steps: agg.llm_steps ?? 0,
        downgraded_turns: agg.downgraded_turns ?? 0,
        context_overflow_turns: agg.context_overflow_turns ?? 0,
        tokens: {
          fresh_input: agg.fresh_input ?? 0,
          cached_input: agg.cached_input ?? 0,
          cache_write_eligible: agg.cache_write_eligible ?? 0,
          text_output: agg.text_output ?? 0,
          mcp_call_output: agg.mcp_call_output ?? 0,
          visible_output: visibleOutput > 0 ? visibleOutput : (agg.total_output ?? 0),
          estimated_thinking: agg.estimated_thinking ?? 0,
          thinking_low: agg.thinking_low ?? 0,
          thinking_high: agg.thinking_high ?? 0,
          total_effective: agg.total_effective ?? 0,
        },
        costs: {
          fresh_input_usd: round4(agg.fresh_input_usd ?? 0),
          cached_input_usd: round4(agg.cached_input_usd ?? 0),
          cache_write_usd: round4(agg.cache_write_usd ?? 0),
          output_usd: round4(agg.output_usd ?? 0),
          thinking_usd: round4(agg.thinking_usd ?? 0),
          total_usd: round4(agg.total_usd ?? 0),
        },
        by_model: byModel,
        by_status: byStatus,
        latency_ms: {
          count: latencies.length,
          p50: percentile(latencies, 0.5),
          p95: percentile(latencies, 0.95),
        },
        mcp: {
          total_calls: mcp.total_calls ?? 0,
          error_calls: mcp.error_calls ?? 0,
          error_rate: mcp.total_calls > 0 ? (mcp.error_calls ?? 0) / mcp.total_calls : 0,
        },
        quota_burn: quotaBurn,
      };
    } finally {
      aggStmt.finalize();
      modelStmt.finalize();
      statusStmt.finalize();
      latencyStmt.finalize();
      mcpStmt.finalize();
      acctTurnStmt.finalize();
    }
  }

  /**
   * Cross-checks T3 Code's `orchestration_v2_projection_runs` (opened strictly read-only)
   * against `telemetry.db` and runs internal telemetry integrity checks.
   */
  auditAgainstT3(t3DbPath: string): TelemetryAuditReport {
    const resolvedT3 = expandHome(t3DbPath);
    const t3Found = existsSync(resolvedT3);

    const directCliTurns = (
      this.db.prepare(`SELECT COUNT(*) AS cnt FROM turns WHERE thread_id IS NULL`).get() as {
        cnt: number;
      }
    ).cnt;

    const okZeroEff = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM turns WHERE status = 'ok' AND total_effective_tokens = 0`)
        .get() as { cnt: number }
    ).cnt;

    const missingRoundStep = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM mcp_calls WHERE round_step IS NULL`)
        .get() as { cnt: number }
    ).cnt;

    const neg5h = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM turns WHERE usage_5h_delta_pct < 0`)
        .get() as { cnt: number }
    ).cnt;

    const negWeekly = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM turns WHERE usage_weekly_delta_pct < 0`)
        .get() as { cnt: number }
    ).cnt;

    const billingRows = this.db
      .prepare(
        `SELECT account_id, account_billing_kind
         FROM turns
         WHERE account_billing_kind IS NOT NULL
         GROUP BY account_id, account_billing_kind
         ORDER BY account_id ASC, account_billing_kind ASC`,
      )
      .all() as Array<{ account_id: string; account_billing_kind: string }>;
    const kindsByAcct = new Map<string, string[]>();
    for (const r of billingRows) {
      const list = kindsByAcct.get(r.account_id) ?? [];
      list.push(r.account_billing_kind);
      kindsByAcct.set(r.account_id, list);
    }
    const splitBillingAccounts = [...kindsByAcct.entries()]
      .filter(([, kinds]) => kinds.length > 1)
      .map(([account_id, kinds]) => ({ account_id, kinds }));

    const telemetryThreadRows = this.db
      .prepare(
        `SELECT thread_id, COUNT(*) AS turns
         FROM turns
         WHERE thread_id IS NOT NULL
         GROUP BY thread_id`,
      )
      .all() as Array<{ thread_id: string; turns: number }>;
    const telemetryThreads = new Map(telemetryThreadRows.map((r) => [r.thread_id, r.turns]));

    let t3TotalThreads = 0;
    let t3TotalRuns = 0;
    let t3CompletedThreads = 0;
    let matchedThreads = 0;
    let matchedTurns = 0;
    const unloggedCompletedThreads: string[] = [];

    if (t3Found) {
      const t3Db = new Database(resolvedT3, { readonly: true });
      try {
        const hasTable = t3Db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_projection_runs'`,
          )
          .get();
        if (hasTable) {
          const runs = t3Db
            .prepare(
              `SELECT thread_id, status
               FROM orchestration_v2_projection_runs
               WHERE provider = 'gemini-web-acp'`,
            )
            .all() as Array<{ thread_id: string; status: string }>;
          t3TotalRuns = runs.length;
          const allT3Threads = new Set<string>();
          const completedT3Threads = new Set<string>();
          for (const r of runs) {
            if (!r.thread_id) continue;
            allT3Threads.add(r.thread_id);
            if (r.status === "completed") {
              completedT3Threads.add(r.thread_id);
            }
          }
          t3TotalThreads = allT3Threads.size;
          t3CompletedThreads = completedT3Threads.size;
          for (const tid of allT3Threads) {
            const turnCount = telemetryThreads.get(tid);
            if (turnCount !== undefined) {
              matchedThreads += 1;
              matchedTurns += turnCount;
            }
          }
          for (const tid of completedT3Threads) {
            if (!telemetryThreads.has(tid)) {
              unloggedCompletedThreads.push(tid);
            }
          }
          unloggedCompletedThreads.sort();
        }
      } finally {
        t3Db.close();
      }
    }

    return {
      t3_db_path: resolvedT3,
      t3_db_found: t3Found,
      t3_total_threads: t3TotalThreads,
      t3_total_runs: t3TotalRuns,
      t3_completed_threads: t3CompletedThreads,
      matched_threads: matchedThreads,
      matched_turns: matchedTurns,
      unlogged_completed_threads: unloggedCompletedThreads,
      direct_cli_turns: directCliTurns,
      integrity: {
        ok_zero_effective_tokens: okZeroEff,
        mcp_calls_missing_round_step: missingRoundStep,
        negative_5h_deltas: neg5h,
        negative_weekly_deltas: negWeekly,
        split_billing_accounts: splitBillingAccounts,
      },
    };
  }

  close(): void {
    this.db.close();
  }
}
