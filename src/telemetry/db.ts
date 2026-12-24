import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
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

export type TurnStatus =
  | "ok"
  | "downgraded"
  | "rate_limited"
  | "sandbox_full"
  | "schema_drift"
  | "error"
  | "cancelled";

export type McpToolTarget = "pi_sdk" | "t3_mcp" | "custom_ext" | "user_mcp" | "codemode";
export type QuotaTriggerReason = "session_start" | "session_end" | "rate_limit" | "manual";

export interface TurnRecord {
  turn_uuid: string;
  session_id: string;
  thread_id?: string | null;
  account_id: string;
  account_tier: AccountTier;
  driver?: DriverMode;
  interaction_mode: InteractionMode;
  thinking_level?: ThinkingLevel;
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
}

export interface McpCallRecord {
  turn_uuid: string;
  tool_name: string;
  target: McpToolTarget;
  arg_tokens: number;
  result_tokens: number;
  duration_ms: number;
  is_error: boolean;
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
}

export interface WindowStatsRow {
  window_start: string;
  interaction_mode: InteractionMode;
  turns: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  rate_limit_hits: number;
}

export interface AccountUsageSummary {
  account_id: string;
  tier: AccountTier;
  user_index: number;
  priority: number;
  models: string[];
  turns: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  rate_limit_hits: number;
  last_turn_at: string | null;
  five_hour_used_pct: number | null;
  five_hour_remaining_pct: number | null;
  five_hour_resets_at: string | null;
  weekly_used_pct: number | null;
  weekly_remaining_pct: number | null;
  weekly_resets_at: string | null;
  quota_captured_at: string | null;
}

export interface ExportRow {
  turn_uuid: string;
  created_at: string;
  account_id: string;
  account_tier: string;
  driver: string;
  interaction_mode: string;
  thinking_level: string;
  requested_model: string;
  observed_model: string | null;
  prompt_tokens: number;
  mcp_result_tokens: number;
  total_input_tokens: number;
  text_output_tokens: number;
  mcp_call_tokens: number;
  total_output_tokens: number;
  mcp_call_count: number;
  latency_ms: number;
  usage_5h_delta_pct: number | null;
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
  updated_at?: string;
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
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_turns_account_created ON turns(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_mode_created ON turns(interaction_mode, created_at);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);

CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_uuid TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target TEXT NOT NULL,
  arg_tokens INTEGER NOT NULL,
  result_tokens INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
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
  captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_quota_account_captured ON quota_snapshots(account_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_quota_account_window_captured ON quota_snapshots(account_id, window_type, captured_at DESC);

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
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (session_id, account_id, interaction_mode)
);

CREATE INDEX IF NOT EXISTS idx_session_conversations_session ON session_conversations(session_id);
`;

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

  constructor(dbPath = DEFAULT_DB_PATH) {
    const resolved = dbPath === ":memory:" ? dbPath : expandHome(dbPath);
    if (resolved !== ":memory:") {
      mkdirSync(dirname(resolved), { recursive: true });
    }
    this.db = new Database(resolved);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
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

    this.getSessionTokensStmt = this.db.prepare(`
      SELECT COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS used
      FROM turns
      WHERE session_id = $session_id
        AND status IN ('ok', 'downgraded', 'cancelled')
    `);

    this.insertTurnStmt = this.db.prepare(`
      INSERT INTO turns (
        turn_uuid, session_id, thread_id, account_id, account_tier,
        driver, interaction_mode, thinking_level, requested_model, observed_model,
        prompt_tokens, mcp_result_tokens, total_input_tokens,
        text_output_tokens, mcp_call_tokens, total_output_tokens,
        mcp_call_count, latency_ms, usage_5h_delta_pct, status
      ) VALUES (
        $turn_uuid, $session_id, $thread_id, $account_id, $account_tier,
        $driver, $interaction_mode, $thinking_level, $requested_model, $observed_model,
        $prompt_tokens, $mcp_result_tokens, $total_input_tokens,
        $text_output_tokens, $mcp_call_tokens, $total_output_tokens,
        $mcp_call_count, $latency_ms, $usage_5h_delta_pct, $status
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
        status = excluded.status
    `);

    this.insertMcpCallStmt = this.db.prepare(`
      INSERT INTO mcp_calls (
        turn_uuid, tool_name, target, arg_tokens, result_tokens, duration_ms, is_error
      ) VALUES (
        $turn_uuid, $tool_name, $target, $arg_tokens, $result_tokens, $duration_ms, $is_error
      )
    `);

    this.insertQuotaStmt = this.db.prepare(`
      INSERT INTO quota_snapshots (
        account_id, window_type, used_percent, remaining_percent, resets_at, raw_json, source_rpc, trigger_reason
      ) VALUES (
        $account_id, $window_type, $used_percent, $remaining_percent, $resets_at, $raw_json, $source_rpc, $trigger_reason
      )
    `);

    this.insertSessionMessageStmt = this.db.prepare(`
      INSERT INTO session_messages (
        session_id, turn_uuid, role, content, tool_summary, model_id, account_id, interaction_mode
      ) VALUES (
        $session_id, $turn_uuid, $role, $content, $tool_summary, $model_id, $account_id, $interaction_mode
      )
    `);

    this.getSessionMessagesStmt = this.db.prepare(`
      SELECT id, session_id, turn_uuid, role, content, tool_summary, model_id, account_id, interaction_mode, created_at
      FROM session_messages
      WHERE session_id = $session_id
      ORDER BY id ASC
      LIMIT $limit
    `);

    this.deleteSessionMessagesStmt = this.db.prepare(`
      DELETE FROM session_messages WHERE session_id = $session_id
    `);

    this.upsertConversationSlotStmt = this.db.prepare(`
      INSERT INTO session_conversations (
        session_id, account_id, interaction_mode, conversation_url, last_synced_message_id, cursor_rid, cursor_rcid, updated_at
      ) VALUES (
        $session_id, $account_id, $interaction_mode, $conversation_url, $last_synced_message_id, $cursor_rid, $cursor_rcid,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      )
      ON CONFLICT(session_id, account_id, interaction_mode) DO UPDATE SET
        conversation_url = excluded.conversation_url,
        last_synced_message_id = excluded.last_synced_message_id,
        cursor_rid = COALESCE(excluded.cursor_rid, session_conversations.cursor_rid),
        cursor_rcid = COALESCE(excluded.cursor_rcid, session_conversations.cursor_rcid),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `);

    this.getConversationSlotsStmt = this.db.prepare(`
      SELECT session_id, account_id, interaction_mode, conversation_url, last_synced_message_id, cursor_rid, cursor_rcid, updated_at
      FROM session_conversations
      WHERE session_id = $session_id
      ORDER BY updated_at DESC
    `);

    this.deleteConversationSlotsStmt = this.db.prepare(`
      DELETE FROM session_conversations WHERE session_id = $session_id
    `);
  }

  private migrateSchema(): void {
    const addColIfMissing = (table: string, col: string, ddl: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      }
    };
    addColIfMissing("turns", "driver", "TEXT NOT NULL DEFAULT 'http_utls'");
    addColIfMissing("turns", "thinking_level", "TEXT NOT NULL DEFAULT 'high'");
    addColIfMissing("turns", "usage_5h_delta_pct", "REAL");
    addColIfMissing("quota_snapshots", "source_rpc", "TEXT DEFAULT 'jSf9Qc'");
    addColIfMissing("session_conversations", "cursor_rid", "TEXT");
    addColIfMissing("session_conversations", "cursor_rcid", "TEXT");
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

  /**
   * Finds the most recent session for `threadId` that actually has a saved Gemini
   * conversation URL, conversation slot, or recorded history (falling back to the
   * latest session row). Used when T3 Code creates a fresh ACP session on the same
   * thread (e.g. `pi -> gemini -> pi -> gemini` or restart).
   */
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
    const row = this.db
      .prepare(sql)
      .get(cwd ? { $thread_id: threadId, $cwd: cwd } : { $thread_id: threadId }) as Record<string, unknown> | null;
    return this.mapSessionRow(row);
  }

  listSessions(cwd?: string, limit = 100, offset = 0): SessionRecord[] {
    const safeOffset = Math.max(0, Math.floor(offset));
    const sql = cwd
      ? `SELECT * FROM sessions WHERE cwd = $cwd ORDER BY updated_at DESC LIMIT $limit OFFSET $offset`
      : `SELECT * FROM sessions ORDER BY updated_at DESC LIMIT $limit OFFSET $offset`;
    const rows = this.db.prepare(sql).all(
      cwd ? { $cwd: cwd, $limit: limit, $offset: safeOffset } : { $limit: limit, $offset: safeOffset },
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapSessionRow(r)!).filter(Boolean);
  }

  updateSessionTitle(sessionId: string, title: string | null): boolean {
    const info = this.db
      .prepare(
        `UPDATE sessions SET title = $title, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_id = $session_id`,
      )
      .run({ $session_id: sessionId, $title: title });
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

  upsertConversationSlot(slot: Omit<ConversationSlotRecord, "updated_at">): void {
    this.upsertConversationSlotStmt.run({
      $session_id: slot.session_id,
      $account_id: slot.account_id,
      $interaction_mode: slot.interaction_mode,
      $conversation_url: slot.conversation_url,
      $last_synced_message_id: Math.max(0, Math.floor(slot.last_synced_message_id)),
      $cursor_rid: slot.cursor_rid ?? null,
      $cursor_rcid: slot.cursor_rcid ?? null,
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
      updated_at: r.updated_at == null ? undefined : String(r.updated_at),
    }));
  }

  deleteConversationSlots(sessionId: string): void {
    this.deleteConversationSlotsStmt.run({ $session_id: sessionId });
  }

  /**
   * Copies recorded messages from `fromSessionId` into `toSessionId`, returning a
   * map from old message IDs to newly inserted message IDs so inherited conversation
   * slots keep exact `last_synced_message_id` watermarks for delta handoffs.
   */
  copySessionMessages(fromSessionId: string, toSessionId: string, limit = 100): Map<number, number> {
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

  /**
   * Returns accounts whose latest 5h quota snapshot shows exhaustion (`remaining_percent <= 1`
   * or `trigger_reason = 'rate_limit'`) within the last 5 hours so AccountPool avoids retrying
   * already-exhausted accounts across process restarts.
   */
  getRecentExhaustedAccounts(): Array<{ account_id: string; resets_at: string | null; captured_at: string }> {
    const sql = `
      SELECT q.account_id, q.resets_at, q.captured_at, q.remaining_percent, q.trigger_reason
      FROM quota_snapshots q
      INNER JOIN (
        SELECT account_id, MAX(id) AS max_id
        FROM quota_snapshots
        WHERE window_type = '5h'
        GROUP BY account_id
      ) latest ON latest.max_id = q.id
      WHERE q.window_type = '5h'
        AND (q.trigger_reason = 'rate_limit' OR (q.remaining_percent IS NOT NULL AND q.remaining_percent <= 1))
        AND datetime(q.captured_at) >= datetime('now', '-5 hours')
    `;
    const rows = this.db.prepare(sql).all() as Array<{
      account_id: string;
      resets_at: string | null;
      captured_at: string;
    }>;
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

  recordTurn(turn: TurnRecord): void {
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
      $observed_model: turn.observed_model ?? null,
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
    });
  }

  getDailyStats(accountId?: string): DailyStatsRow[] {
    const where = accountId ? "WHERE t.account_id = $account_id" : "";
    const quotaWhere = accountId ? "WHERE account_id = $account_id" : "";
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
        SUM(t.usage_5h_delta_pct) AS usage_5h_delta_sum
      FROM turns t
      LEFT JOIN daily_quota dq ON dq.day = substr(t.created_at, 1, 10)
      ${where}
      GROUP BY day, t.interaction_mode
      ORDER BY day DESC, t.interaction_mode ASC
    `;
    return this.db.prepare(sql).all(accountId ? { $account_id: accountId } : {}) as DailyStatsRow[];
  }

  /** Aggregates token burn in 5-hour buckets. */
  getWindowStats(accountId?: string, windowHours = 5): WindowStatsRow[] {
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
        SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limit_hits
      FROM turns
      ${where}
      GROUP BY window_start, interaction_mode
      ORDER BY window_start DESC, interaction_mode ASC
    `;
    return this.db.prepare(sql).all(accountId ? { $account_id: accountId } : {}) as WindowStatsRow[];
  }

  getAccountUsageSummaries(accounts: AccountEntry[], filterAccountId?: string): AccountUsageSummary[] {
    const selected = filterAccountId
      ? accounts.filter((a) => a.id === filterAccountId)
      : accounts;
    const aggStmt = this.db.prepare(`
      SELECT
        COUNT(*) AS turns,
        COALESCE(SUM(total_input_tokens), 0) AS total_input_tokens,
        COALESCE(SUM(total_output_tokens), 0) AS total_output_tokens,
        COALESCE(SUM(total_input_tokens + total_output_tokens), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END), 0) AS rate_limit_hits,
        MAX(created_at) AS last_turn_at
      FROM turns
      WHERE account_id = $account_id
    `);
    const snapStmt = this.db.prepare(`
      SELECT used_percent, remaining_percent, resets_at, captured_at
      FROM quota_snapshots
      WHERE account_id = $account_id AND window_type = $window_type
      ORDER BY captured_at DESC, id DESC
      LIMIT 1
    `);
    return selected.map((a) => {
      const agg = aggStmt.get({ $account_id: a.id }) as {
        turns: number;
        total_input_tokens: number;
        total_output_tokens: number;
        total_tokens: number;
        rate_limit_hits: number;
        last_turn_at: string | null;
      };
      const w5 = snapStmt.get({ $account_id: a.id, $window_type: "5h" }) as {
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
      } | null;
      const ww = snapStmt.get({ $account_id: a.id, $window_type: "weekly" }) as {
        used_percent: number | null;
        remaining_percent: number | null;
        resets_at: string | null;
        captured_at: string;
      } | null;
      const capturedAt = [w5?.captured_at, ww?.captured_at].filter(Boolean).sort().at(-1) ?? null;
      return {
        account_id: a.id,
        tier: a.tier,
        user_index: a.user_index,
        priority: a.priority,
        models: a.models,
        turns: agg.turns ?? 0,
        total_input_tokens: agg.total_input_tokens ?? 0,
        total_output_tokens: agg.total_output_tokens ?? 0,
        total_tokens: agg.total_tokens ?? 0,
        rate_limit_hits: agg.rate_limit_hits ?? 0,
        last_turn_at: agg.last_turn_at ?? null,
        five_hour_used_pct: w5?.used_percent ?? null,
        five_hour_remaining_pct: w5?.remaining_percent ?? null,
        five_hour_resets_at: w5?.resets_at ?? null,
        weekly_used_pct: ww?.used_percent ?? null,
        weekly_remaining_pct: ww?.remaining_percent ?? null,
        weekly_resets_at: ww?.resets_at ?? null,
        quota_captured_at: capturedAt,
      };
    });
  }

  getExportRows(accountId?: string): ExportRow[] {
    const where = accountId ? "WHERE t.account_id = $account_id" : "";
    const sql = `
      SELECT
        t.turn_uuid,
        t.created_at,
        t.account_id,
        t.account_tier,
        t.driver,
        t.interaction_mode,
        t.thinking_level,
        t.requested_model,
        t.observed_model,
        t.prompt_tokens,
        t.mcp_result_tokens,
        t.total_input_tokens,
        t.text_output_tokens,
        t.mcp_call_tokens,
        t.total_output_tokens,
        t.mcp_call_count,
        t.latency_ms,
        t.usage_5h_delta_pct,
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
    return this.db.prepare(sql).all(accountId ? { $account_id: accountId } : {}) as ExportRow[];
  }

  close(): void {
    this.db.close();
  }
}
