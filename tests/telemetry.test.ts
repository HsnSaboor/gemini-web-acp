import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAccounts, defaultConfig } from "../src/config.ts";
import { BootstrapCache } from "../src/gemini-http/bootstrap.ts";
import { GeminiHttpClient } from "../src/gemini-http/client.ts";
import { GeminiHttpPool } from "../src/gemini-http/pool.ts";
import {
  batchMcpCalls,
  computeTurnAccounting,
  KV_CACHE_TTL_MS,
  normalizeObservedModel,
} from "../src/telemetry/accounting.ts";
import {
  computeAccountUsageTotals,
  fmtTokens,
  formatAccountsList,
  formatAccountUsage,
  formatDailyStats,
  formatExport,
  formatSessionsList,
  formatTelemetryAudit,
  formatUsageBreakdown,
  formatWindowStats,
  normalizeLegacyAccountDisplay,
  parseSinceFlag,
} from "../src/telemetry/cli-report.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import { countJsonTokens, countTokens, getActiveTokenizerId } from "../src/telemetry/tokenizer.ts";

describe("Gemma 4 262k tokenizer", () => {
  test("loads bundled gemma4-262k kitoken deterministically with fast micro-benchmark", () => {
    const id = getActiveTokenizerId();
    expect(["gemma4-262k-sp-ffi", "gemma4-262k-kitoken"]).toContain(id);

    expect(countTokens("")).toBe(0);
    expect(countTokens(null)).toBe(0);
    expect(countTokens(undefined)).toBe(0);

    const sample = "The quick brown fox jumps over the lazy dog. function fib(n) { return n <= 1 ? n : fib(n - 1) + fib(n - 2); }";
    const first = countTokens(sample);
    const second = countTokens(sample);
    expect(first).toBeGreaterThan(15);
    expect(second).toBe(first);
    expect(countJsonTokens({ a: 1, b: "hello world" })).toBeGreaterThan(2);

    // Micro-benchmark: 100 tokenizations should complete well under 500ms once warmed
    const t0 = performance.now();
    for (let i = 0; i < 100; i += 1) {
      expect(countTokens(sample)).toBe(first);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(500);
  });
});

describe("Wave 1 DB & CLI report regression fixes", () => {
  test("P0 #1: getSessionMessages returns the MOST RECENT N rows in chronological order", () => {
    const db = new TelemetryDB(":memory:");
    try {
      for (let i = 1; i <= 5; i += 1) {
        db.recordSessionMessage({
          session_id: "sess-p0",
          role: i % 2 === 1 ? "user" : "assistant",
          content: `msg-${i}`,
        });
      }
      const recent3 = db.getSessionMessages("sess-p0", 3);
      expect(recent3.map((m) => m.content)).toEqual(["msg-3", "msg-4", "msg-5"]);
      expect(recent3[0]!.id!).toBeLessThan(recent3[1]!.id!);
      expect(recent3[1]!.id!).toBeLessThan(recent3[2]!.id!);
    } finally {
      db.close();
    }
  });

  test("P1 #2: upsertConversationSlot preserves cursors on same URL and resets on new URL", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.upsertConversationSlot({
        session_id: "sess-p1",
        account_id: "acc-1",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/app/aaa111",
        last_synced_message_id: 5,
        cursor_rid: "r_111",
        cursor_rcid: "rc_111",
      });

      // Same URL with null cursors -> preserves existing cursors
      db.upsertConversationSlot({
        session_id: "sess-p1",
        account_id: "acc-1",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/app/aaa111",
        last_synced_message_id: 7,
        cursor_rid: null,
        cursor_rcid: null,
      });
      let slot = db.getConversationSlots("sess-p1")[0]!;
      expect(slot.cursor_rid).toBe("r_111");
      expect(slot.cursor_rcid).toBe("rc_111");
      expect(slot.last_synced_message_id).toBe(7);

      // Different URL with null cursors -> MUST NOT leak old cursors across conversations
      db.upsertConversationSlot({
        session_id: "sess-p1",
        account_id: "acc-1",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/app/bbb222",
        last_synced_message_id: 8,
        cursor_rid: null,
        cursor_rcid: null,
      });
      slot = db.getConversationSlots("sess-p1")[0]!;
      expect(slot.conversation_url).toBe("https://gemini.google.com/app/bbb222");
      expect(slot.cursor_rid).toBeNull();
      expect(slot.cursor_rcid).toBeNull();
    } finally {
      db.close();
    }
  });

  test("P1 #8: replaceSessionMessages atomically replaces history with single summary", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordSessionMessage({ session_id: "sess-compact", role: "user", content: "old 1" });
      db.recordSessionMessage({ session_id: "sess-compact", role: "assistant", content: "old 2" });
      db.recordSessionMessage({ session_id: "sess-other", role: "user", content: "untouched" });

      db.replaceSessionMessages("sess-compact", "Compacted summary of turns 1..2");

      const compacted = db.getSessionMessages("sess-compact", 50);
      expect(compacted.length).toBe(1);
      expect(compacted[0]!.content).toBe("Compacted summary of turns 1..2");
      expect(compacted[0]!.tool_summary).toBe("compacted_summary");
      expect(db.getSessionMessages("sess-other", 50).length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("P2 #20: getDailyStats daily_quota CTE filters to window_type = '5h' only", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "t-q1",
        session_id: "s-q1",
        account_id: "acc-q",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon",
        prompt_tokens: 100,
        mcp_result_tokens: 0,
        total_input_tokens: 100,
        text_output_tokens: 50,
        mcp_call_tokens: 0,
        total_output_tokens: 50,
        mcp_call_count: 0,
        latency_ms: 1500,
        status: "ok",
      });
      db.recordQuotaSnapshot({
        account_id: "acc-q",
        window_type: "5h",
        used_percent: 25.0,
        remaining_percent: 75.0,
        resets_at: null,
        trigger_reason: "session_end",
      });
      // Higher weekly snapshot must NOT pollute peak_usage_pct!
      db.recordQuotaSnapshot({
        account_id: "acc-q",
        window_type: "weekly",
        used_percent: 91.5,
        remaining_percent: 8.5,
        resets_at: null,
        trigger_reason: "session_end",
      });

      const daily = db.getDailyStats("acc-q");
      expect(daily.length).toBe(1);
      expect(daily[0]!.peak_usage_pct).toBe(25.0);
    } finally {
      db.close();
    }
  });

  test("Micro #29: cli-report collapses newlines and escapes pipes in Markdown", () => {
    const md = formatAccountUsage(
      [
        {
          account_id: "acct|pipe\nnewline",
          tier: "pro",
          user_index: 0,
          priority: 1,
          models: ["gemini-neon"],
          turns: 1,
          llm_steps: 2,
          total_input_tokens: 100,
          total_output_tokens: 50,
          total_tokens: 150,
          fresh_input_tokens: 100,
          cached_input_tokens: 0,
          cache_hit_rate: 0,
          estimated_thinking_tokens: 100,
          total_effective_tokens: 250,
          estimated_api_cost_usd: 0.0025,
          rate_limit_hits: 0,
          downgraded_turns: 0,
          cumulative_5h_burned_pct: 10,
          cumulative_weekly_burned_pct: 5,
          last_turn_at: null,
          five_hour_used_pct: 10,
          five_hour_remaining_pct: 90,
          five_hour_resets_at: null,
          weekly_used_pct: 5,
          weekly_remaining_pct: 95,
          weekly_resets_at: null,
          quota_captured_at: null,
        },
      ],
      "md",
    );
    expect(md).toContain("acct\\|pipe newline");
    expect(md).toContain("| **TOTAL** |");
    expect(md.split("\n").length).toBe(4);

    const sessTable = formatSessionsList(
      [
        {
          session_id: "s-1",
          thread_id: null,
          account_id: "a-1",
          conversation_url: null,
          model_id: "gemini-neon",
          interaction_mode: "chat",
          thinking_level: "high",
          cwd: "/tmp",
          title: "line1\nline2\tline3",
          has_sent_first_turn: true,
        },
      ],
      "table",
    );
    expect(sessTable).toContain("line1 line2 line3");
    expect(sessTable.split("\n").length).toBe(3);
  });
});

describe("S-Tier accounting engine", () => {
  test("normalizeObservedModel strips newlines, rejects prompt-echo garbage, normalizes canonical names", () => {
    expect(normalizeObservedModel("Neon\n", "gemini-helium")).toBe("gemini-4-neon");
    expect(normalizeObservedModel("Helium", "gemini-neon")).toBe("gemini-4-helium");
    expect(normalizeObservedModel("gemini-4-carbon", "gemini-neon")).toBe("gemini-4-carbon");
    // Prompt-echo garbage (spaces, brackets, >80 chars) -> falls back to requestedModel
    expect(normalizeObservedModel("Here is [your] response about Neon", "gemini-helium")).toBe(
      "gemini-4-helium",
    );
    expect(normalizeObservedModel("a".repeat(85), "gemini-carbon")).toBe("gemini-4-carbon");
    expect(normalizeObservedModel("gemini(4)[neon]", "gemini-helium")).toBe("gemini-4-helium");
    expect(normalizeObservedModel(null, "gemini-task-pro-pool")).toBe("gemini-4-neon");
  });

  test("parallel mcp_calls within 1.5s window are batched into 1 LLM step (no double-counting)", () => {
    const baseMs = Date.parse("2026-12-24T10:00:00.000Z");
    // 3 parallel tool calls starting within 400ms of each other
    const parallelBatches = batchMcpCalls([
      { arg_tokens: 30, result_tokens: 200, duration_ms: 500, created_at_ms: baseMs + 500 },
      { arg_tokens: 40, result_tokens: 300, duration_ms: 800, created_at_ms: baseMs + 1000 },
      { arg_tokens: 50, result_tokens: 400, duration_ms: 600, created_at_ms: baseMs + 1000 },
    ]);
    expect(parallelBatches.length).toBe(1);
    expect(parallelBatches[0]!.argTokens).toBe(120);
    expect(parallelBatches[0]!.resultTokens).toBe(900);
    expect(parallelBatches[0]!.maxDurationMs).toBe(800);

    // 2 sequential tool rounds separated by 3 seconds
    const seqBatches = batchMcpCalls([
      { arg_tokens: 30, result_tokens: 200, duration_ms: 500, created_at_ms: baseMs + 500 },
      { arg_tokens: 40, result_tokens: 300, duration_ms: 500, created_at_ms: baseMs + 3500 },
    ]);
    expect(seqBatches.length).toBe(2);

    // Explicit round_step grouping overrides timestamps
    const explicitBatches = batchMcpCalls([
      { arg_tokens: 10, result_tokens: 100, duration_ms: 50, round_step: 1 },
      { arg_tokens: 20, result_tokens: 150, duration_ms: 80, round_step: 1 },
      { arg_tokens: 30, result_tokens: 200, duration_ms: 40, round_step: 2 },
    ]);
    expect(explicitBatches.length).toBe(2);
    expect(explicitBatches[0]!.argTokens).toBe(30);
    expect(explicitBatches[1]!.argTokens).toBe(30);

    // Verify KV-cache accounting: parallel batch has llm_step_count = 2 (NOT 4!)
    const parallelAcct = computeTurnAccounting({
      observed_model: "Neon",
      requested_model: "gemini-neon",
      thinking_level: "none",
      prompt_tokens: 5000,
      mcp_result_tokens: 900,
      text_output_tokens: 100,
      mcp_call_tokens: 120,
      mcp_call_count: 3,
      latency_ms: 5000,
      created_at_ms: baseMs + 5000,
      mcp_calls: [
        { arg_tokens: 30, result_tokens: 200, duration_ms: 500, created_at_ms: baseMs + 500 },
        { arg_tokens: 40, result_tokens: 300, duration_ms: 800, created_at_ms: baseMs + 1000 },
        { arg_tokens: 50, result_tokens: 400, duration_ms: 600, created_at_ms: baseMs + 1000 },
      ],
    });
    expect(parallelAcct.llm_step_count).toBe(2);
    // Step 0: fresh=5000, cached=0, ctx -> 5000 + 120 = 5120 (>= 4096 implicit cache min)
    // Step 1: cached=5120, fresh=900, ctx -> 5120 + 900 + 100 = 6120
    expect(parallelAcct.fresh_input_tokens).toBe(5900);
    expect(parallelAcct.cached_input_tokens).toBe(5120);
    expect(parallelAcct.context_tokens_after).toBe(6120);
  });

  test("KV-cache warm vs cold 300s TTL across consecutive turns", () => {
    const t1End = Date.parse("2026-12-24T10:00:00.000Z");
    const r1 = computeTurnAccounting({
      observed_model: "Neon",
      thinking_level: "none",
      prompt_tokens: 5000,
      mcp_result_tokens: 0,
      text_output_tokens: 200,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 2000,
      created_at_ms: t1End,
    });
    expect(r1.cache_warm).toBe(false);
    expect(r1.context_tokens_after).toBe(5200);

    // Turn 2 starts 60s later (within 300s TTL, >= 4096 min) -> WARM
    const r2Warm = computeTurnAccounting(
      {
        observed_model: "Neon",
        thinking_level: "none",
        prompt_tokens: 300,
        mcp_result_tokens: 0,
        text_output_tokens: 100,
        mcp_call_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 2000,
        created_at_ms: t1End + 62_000,
      },
      r1.next_kv_state,
    );
    expect(r2Warm.cache_warm).toBe(true);
    expect(r2Warm.cached_input_tokens).toBe(5200);
    expect(r2Warm.fresh_input_tokens).toBe(300);
    expect(r2Warm.cache_hit_rate).toBeCloseTo(5200 / 5500, 4);

    // Turn 3 starts 305s after Turn 2 (> 300s TTL) -> COLD
    const r3Cold = computeTurnAccounting(
      {
        observed_model: "Neon",
        thinking_level: "none",
        prompt_tokens: 300,
        mcp_result_tokens: 0,
        text_output_tokens: 100,
        mcp_call_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 2000,
        created_at_ms: r2Warm.next_kv_state.lastTurnEndMs! + KV_CACHE_TTL_MS + 7_000,
      },
      r2Warm.next_kv_state,
    );
    expect(r3Cold.cache_warm).toBe(false);
    expect(r3Cold.cached_input_tokens).toBe(0);
    expect(r3Cold.fresh_input_tokens).toBe(r2Warm.context_tokens_after + 300);
  });

  test("hidden thinking uses effort ratio when latency permits, and clamps when latency is tight", () => {
    // Neon high ratio = 2.35; 1000 visible output -> 2350 thinking; 3350 total / 110 tps = 30.45s + 1.2s TTFT
    const unclamped = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 1000,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 35_000, // (35s - 1.2s) * 110 tps = 3718 >= 3350 -> not clamped
    });
    expect(unclamped.thinking_estimation_method).toBe("effort_ratio");
    expect(unclamped.estimated_thinking_tokens).toBe(2350);
    expect(unclamped.thinking_ratio_used).toBe(2.35);
    expect(unclamped.total_effective_output_tokens).toBe(3350);

    // Tight latency: (15s - 1.2s) * 110 tps = 1518 max total gen -> 518 max thinking
    const clamped = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 1000,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 15_000,
    });
    expect(clamped.thinking_estimation_method).toBe("latency_clamped");
    expect(clamped.estimated_thinking_tokens).toBe(518);
    expect(clamped.thinking_ratio_used).toBeCloseTo(0.518, 4);

    // Helium API pricing check: fresh $1.50/M, cached $0.075/M, output/thinking $7.50/M
    const helium = computeTurnAccounting({
      observed_model: "gemini-4-helium",
      thinking_level: "medium", // 0.7 ratio
      prompt_tokens: 1_000_000,
      mcp_result_tokens: 0,
      text_output_tokens: 100_000,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 0,
    });
    expect(helium.estimated_thinking_tokens).toBe(70_000);
    expect(helium.cost_fresh_input_usd).toBeCloseTo(1.5, 6);
    expect(helium.cost_output_usd).toBeCloseTo(0.75, 6);
    expect(helium.cost_thinking_usd).toBeCloseTo(0.525, 6);
    expect(helium.estimated_api_cost_usd).toBeCloseTo(2.775, 6);
  });

  test("idempotent backfillTelemetry recomputes historical turns accurately", () => {
    const db = new TelemetryDB(":memory:");
    try {
      // Simulate legacy raw rows with garbage observed_model and zeroed S-tier columns
      db.db.exec(`
        INSERT INTO turns (
          turn_uuid, session_id, account_id, account_tier, interaction_mode, thinking_level,
          requested_model, observed_model, prompt_tokens, mcp_result_tokens, total_input_tokens,
          text_output_tokens, mcp_call_tokens, total_output_tokens, mcp_call_count, latency_ms,
          status, created_at
        ) VALUES
        ('bt-1', 's-bf', 'acc-1', 'pro', 'task', 'high', 'gemini-neon', 'prompt echo [garbage] here',
          5000, 0, 5000, 200, 0, 200, 0, 15000, 'ok', '2026-12-24T09:00:00.000Z'),
        ('bt-2', 's-bf', 'acc-1', 'pro', 'task', 'high', 'gemini-neon', 'Neon',
          400, 0, 400, 100, 0, 100, 0, 10000, 'ok', '2026-12-24T09:01:00.000Z');
      `);

      const accountsMap = new Map([["acc-1", { billing_kind: "subscription_pro" }]]);
      const res1 = db.backfillTelemetry(accountsMap);
      expect(res1.updated).toBe(2);
      expect(res1.sessions).toBe(1);

      const rows1 = db.getExportRows("acc-1");
      expect(rows1[0]!.observed_model).toBe("gemini-4-neon");
      expect(rows1[0]!.account_billing_kind).toBe("subscription_pro");
      expect(rows1[0]!.cache_warm).toBe(0);
      expect(rows1[1]!.cache_warm).toBe(1);
      expect(rows1[1]!.cached_input_tokens).toBe(5200);
      expect(rows1[1]!.estimated_thinking_tokens).toBe(235);

      // Second run must be completely idempotent
      const res2 = db.backfillTelemetry(accountsMap);
      expect(res2.updated).toBe(2);
      const rows2 = db.getExportRows("acc-1");
      expect(rows2).toEqual(rows1);

      // Wave 8 Track 2: backfillTelemetry preserves persisted account_billing_kind when accountsMap is omitted
      db.db.exec(`UPDATE turns SET account_billing_kind = 'paid_pro' WHERE turn_uuid = 'bt-1'`);
      db.backfillTelemetry();
      const rows3 = db.getExportRows("acc-1");
      expect(rows3[0]!.account_billing_kind).toBe("paid_pro");
    } finally {
      db.close();
    }
  });
});

describe("end-to-end telemetry DB, reports, timezone & pool cooldown", () => {
  test("records turns, mcp_calls, quota snapshots, aggregates daily/window/tz, and formats reports", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordMcpCall({
        turn_uuid: "t-1",
        tool_name: "read",
        target: "pi_sdk",
        arg_tokens: 20,
        result_tokens: 250,
        duration_ms: 12,
        is_error: false,
        round_step: 1,
      });
      db.recordTurn({
        turn_uuid: "t-1",
        session_id: "s-1",
        thread_id: "th-1",
        account_id: "jio-ai-pro",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 100,
        mcp_result_tokens: 250,
        total_input_tokens: 350,
        text_output_tokens: 80,
        mcp_call_tokens: 20,
        total_output_tokens: 100,
        mcp_call_count: 1,
        latency_ms: 1200,
        status: "ok",
      });
      db.recordTurn({
        turn_uuid: "t-2",
        session_id: "s-1",
        account_id: "jio-ai-pro",
        account_tier: "pro",
        interaction_mode: "task",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 200,
        mcp_result_tokens: 500,
        total_input_tokens: 700,
        text_output_tokens: 150,
        mcp_call_tokens: 50,
        total_output_tokens: 200,
        mcp_call_count: 2,
        latency_ms: 4500,
        status: "rate_limited",
      });
      db.recordQuotaSnapshot({
        account_id: "jio-ai-pro",
        window_type: "5h",
        used_percent: 42.5,
        remaining_percent: 57.5,
        resets_at: null,
        trigger_reason: "session_end",
      });

      const daily = db.getDailyStats("jio-ai-pro");
      expect(daily.length).toBe(2);
      const chatRow = daily.find((r) => r.interaction_mode === "chat")!;
      const taskRow = daily.find((r) => r.interaction_mode === "task")!;
      expect(chatRow.total_tokens).toBe(450);
      expect(chatRow.peak_usage_pct).toBe(42.5);
      expect(chatRow.estimated_api_cost_usd).toBeGreaterThan(0);
      expect(taskRow.rate_limit_hits).toBe(1);

      const dailyPkt = db.getDailyStats("jio-ai-pro", "Asia/Karachi");
      expect(dailyPkt.length).toBe(2);

      const windows = db.getWindowStats("jio-ai-pro", 5);
      expect(windows.length).toBe(2);

      const table = formatDailyStats(daily);
      expect(table).toContain("chat");
      expect(table).toContain("42.5");
      expect(table).toContain("cache_%");
      expect(table).toContain("api_cost");
      expect(formatWindowStats(windows)).toContain("window_start");

      const csv = formatExport(db.getExportRows("jio-ai-pro"), "csv");
      expect(csv).toContain("turn_uuid,created_at,account_id");
      expect(csv).toContain("tokenizer_id");
      expect(csv).toContain("estimated_api_cost_usd");
      expect(csv).toContain("t-1");
      expect(csv).toContain("t-2");

      const json = JSON.parse(formatExport(db.getExportRows("jio-ai-pro"), "json")) as unknown[];
      expect(json.length).toBe(2);

      // Persistent sessions CRUD
      db.upsertSession({
        session_id: "sess-persist-1",
        thread_id: "thread-abc",
        account_id: "pro-2",
        conversation_url: "https://gemini.google.com/u/1/devmode/454438828f81b023?pageId=none",
        model_id: "gemini-neon-high-pool",
        interaction_mode: "chat",
        thinking_level: "high",
        cwd: "/tmp/proj",
        title: "My thread",
        has_sent_first_turn: true,
      });
      const loaded = db.getSession("sess-persist-1");
      expect(loaded?.conversation_url).toBe("https://gemini.google.com/u/1/devmode/454438828f81b023?pageId=none");
      expect(loaded?.thinking_level).toBe("high");
      expect(loaded?.has_sent_first_turn).toBe(true);
      expect(db.findSessionByThreadId("thread-abc")?.session_id).toBe("sess-persist-1");
      expect(db.listSessions("/tmp/proj").length).toBe(1);
      expect(db.listSessions("/other").length).toBe(0);
      expect(db.deleteSession("sess-persist-1")).toBe(true);
      expect(db.getSession("sess-persist-1")).toBeNull();

      // Per-account usage summaries & formatters
      const summaries = db.getAccountUsageSummaries([
        { id: "jio-ai-pro", profile: "pro", user_index: 1, tier: "pro", models: ["gemini-neon"], priority: 1 },
        { id: "unused-acc", profile: "free", user_index: 0, tier: "free", models: ["gemini-helium"], priority: 10 },
      ]);
      expect(summaries.length).toBe(2);
      expect(summaries[0]?.five_hour_remaining_pct).toBe(57.5);
      expect(summaries[0]?.turns).toBe(2);
      expect(summaries[1]?.five_hour_remaining_pct).toBeNull();
      expect(formatAccountUsage(summaries, "table", "Asia/Karachi")).toContain("57.5%");
      expect(formatAccountUsage(summaries, "md")).toContain("| account | tier |");
      expect(formatAccountsList(summaries, "table")).toContain("gemini-neon");
      const parsedUsageJson = JSON.parse(formatAccountUsage(summaries, "json")) as {
        accounts: unknown[];
        totals: { turns: number; total_effective_tokens: number };
      };
      expect(parsedUsageJson.accounts.length).toBe(2);
      expect(parsedUsageJson.totals.turns).toBe(2);

      // Session list formatter
      db.upsertSession({
        session_id: "sess-fmt-1",
        thread_id: "th-fmt",
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/devmode/abcdef1234567890?pageId=none",
        model_id: "gemini-neon-high-pool",
        interaction_mode: "chat",
        thinking_level: "high",
        cwd: "/tmp/proj",
        title: "Fmt Test",
        has_sent_first_turn: true,
      });
      const sessTable = formatSessionsList(db.listSessions("/tmp/proj"), "table");
      expect(sessTable).toContain("sess-fmt-1");
      expect(sessTable).toContain("abcdef123456");

      // Persistent cooldown hydration from recent 5h exhaustion snapshots
      db.recordQuotaSnapshot({
        account_id: "mualim-pro",
        window_type: "5h",
        used_percent: 100,
        remaining_percent: 0,
        resets_at: new Date(Date.now() + 3600_000).toISOString(),
        trigger_reason: "rate_limit",
      });
      const exhausted = db.getRecentExhaustedAccounts();
      expect(exhausted.map((e) => e.account_id)).toEqual(["mualim-pro"]);
      const httpClient = new GeminiHttpClient();
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, defaultConfig().gemini_http);
      pool.hydrateCooldowns(exhausted);
      expect(pool.isCooledDown("mualim-pro")).toBe(true);
      expect(pool.isCooledDown("alsaboor1-pro")).toBe(false);
      pool.dispose();
    } finally {
      db.close();
    }
  });

  test("Wave 2 Track 2: KV-cache isolates chat/task modes and failed zero-output turns; streamed thoughtTokens are not double-counted", () => {
    // Finding 5: streamed thoughtTokens must not be double-counted in estimated_thinking_tokens or API cost.
    // 1000 visible text + 500 streamed thoughts = 1500 total_output_tokens.
    // Neon high baseRatio = 2.35 -> rawThinking = 2350 (on 1000 visible, NOT 1500).
    // Additional hidden thinking = 2350 - 500 = 1850; total_effective_output_tokens = 1500 + 1850 = 3350.
    const withThoughts = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 1000,
      mcp_call_tokens: 0,
      total_output_tokens: 1500,
      mcp_call_count: 0,
      latency_ms: 35_000,
    });
    expect(withThoughts.estimated_thinking_tokens).toBe(1850);
    expect(withThoughts.total_effective_output_tokens).toBe(3350);
    // Cost check: output(1500 @ $15/M = 0.0225) + thinking(1850 @ $15/M = 0.02775) = 0.05025 (matches 3350 @ $15/M)
    expect(withThoughts.cost_output_usd).toBeCloseTo(0.0225, 6);
    expect(withThoughts.cost_thinking_usd).toBeCloseTo(0.02775, 6);

    // When streamed thoughts already exceed rawThinking, estimated_thinking_tokens must clamp to 0.
    const allStreamed = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 1000,
      mcp_call_tokens: 0,
      total_output_tokens: 4000, // 3000 streamed thoughts > 2350 rawThinking
      mcp_call_count: 0,
      latency_ms: 40_000,
    });
    expect(allStreamed.estimated_thinking_tokens).toBe(0);
    expect(allStreamed.thinking_estimation_method).toBe("none");
    expect(allStreamed.total_effective_output_tokens).toBe(4000);
    expect(allStreamed.cost_thinking_usd).toBe(0);

    // Implicit-cache 4,096 min threshold: below 4,096 bills at freshInput
    const belowMin = computeTurnAccounting(
      {
        observed_model: "gemini-4-neon",
        thinking_level: "none",
        prompt_tokens: 300,
        mcp_result_tokens: 0,
        text_output_tokens: 100,
        mcp_call_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 2000,
        created_at_ms: Date.parse("2026-12-25T10:00:00.000Z"),
      },
      { contextTokens: 4000, lastTurnEndMs: Date.parse("2026-12-25T09:59:00.000Z") },
    );
    expect(belowMin.cache_warm).toBe(false);
    expect(belowMin.cached_input_tokens).toBe(0);
    expect(belowMin.fresh_input_tokens).toBe(4300);

    // Jan 12, 2027 cache-write pricing switch ($3.75/M Neon vs $3.00/M pre-Jan 12)
    const preJan12 = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "none",
      prompt_tokens: 1_000_000,
      mcp_result_tokens: 0,
      text_output_tokens: 0,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 0,
      created_at: "2026-12-25T00:00:00Z",
    });
    expect(preJan12.cost_cache_write_usd).toBe(0);
    expect(preJan12.cost_fresh_input_usd).toBeCloseTo(3.0, 6);

    const postJan12 = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "none",
      prompt_tokens: 1_000_000,
      mcp_result_tokens: 0,
      text_output_tokens: 0,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 0,
      created_at: "2027-01-12T00:00:00Z",
    });
    expect(postJan12.cost_cache_write_usd).toBeCloseTo(3.75, 6);
    expect(postJan12.cost_fresh_input_usd).toBe(0);

    // Silent model downgrade flag (gemini-neon -> gemini-4-helium)
    const downgraded = computeTurnAccounting({
      requested_model: "gemini-neon",
      observed_model: "gemini-4-helium",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 100,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 2000,
    });
    expect(downgraded.was_downgraded).toBe(true);

    // Tool-argument-aware thinking bounds vs uncapped AA High 2.35x
    const toolHeavy = computeTurnAccounting({
      observed_model: "gemini-4-neon",
      thinking_level: "high",
      prompt_tokens: 500,
      mcp_result_tokens: 0,
      text_output_tokens: 100,
      mcp_call_tokens: 1000,
      mcp_call_count: 1,
      latency_ms: 50_000,
    });
    expect(toolHeavy.thinking_estimation_method).toBe("tool_aware_ratio");
    expect(toolHeavy.thinking_low_tokens).toBe(Math.round(1000 * 0.65 + 100 * 2.35));
    expect(toolHeavy.thinking_high_tokens).toBe(Math.round(1100 * 2.35));
    expect(toolHeavy.thinking_high_tokens).toBeGreaterThan(toolHeavy.thinking_low_tokens);

    // Reset-safe quota calibration for both 5h and weekly windows
    const calDb = new TelemetryDB(":memory:");
    try {
      const snaps = [
        { account_id: "mualim-pro", window_type: "weekly" as const, used_percent: 20.0, remaining_percent: 80.0, resets_at: null, trigger_reason: "manual" as const },
        { account_id: "mualim-pro", window_type: "weekly" as const, used_percent: 25.19, remaining_percent: 74.81, resets_at: null, trigger_reason: "manual" as const },
        { account_id: "mualim-pro", window_type: "weekly" as const, used_percent: 1.37, remaining_percent: 98.63, resets_at: null, trigger_reason: "manual" as const },
        { account_id: "mualim-pro", window_type: "weekly" as const, used_percent: 2.0, remaining_percent: 98.0, resets_at: null, trigger_reason: "manual" as const },
      ];
      for (const s of snaps) calDb.recordQuotaSnapshot(s);
      const cal = calDb.getQuotaCalibration("mualim-pro");
      const wk = cal.find((c) => c.window_type === "weekly")!;
      expect(wk.resets_detected).toBe(1);
      // (25.19 - 20.0) + 1.37 + (2.0 - 1.37) = 7.19
      expect(wk.monotonic_delta_pct).toBeCloseTo(7.19, 2);
    } finally {
      calDb.close();
    }

    // Finding 4: KV-cache accounting isolates chat vs task and ignores failed zero-output turns (both live recordTurn & backfillTelemetry).
    const db = new TelemetryDB(":memory:");
    try {
      // Turn 1: ok chat turn (context -> 1000 + 200 = 1200)
      db.recordTurn({
        turn_uuid: "kv-chat-1",
        session_id: "s-kv",
        account_id: "acc-1",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 1000,
        mcp_result_tokens: 0,
        total_input_tokens: 1000,
        text_output_tokens: 200,
        mcp_call_tokens: 0,
        total_output_tokens: 200,
        mcp_call_count: 0,
        latency_ms: 2000,
        status: "ok",
        created_at: "2026-12-24T10:00:00.000Z",
      });
      // Turn 2: failed zero-output chat turn (must NOT advance context_tokens_after or bill cached/fresh input)
      db.recordTurn({
        turn_uuid: "kv-chat-err",
        session_id: "s-kv",
        account_id: "acc-1",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 500,
        mcp_result_tokens: 0,
        total_input_tokens: 500,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 1000,
        status: "error",
        created_at: "2026-12-24T10:00:30.000Z",
      });
      // Turn 3: ok chat retry (must see context_tokens_before = 1200, NOT 1700!)
      db.recordTurn({
        turn_uuid: "kv-chat-2",
        session_id: "s-kv",
        account_id: "acc-1",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 500,
        mcp_result_tokens: 0,
        total_input_tokens: 500,
        text_output_tokens: 100,
        mcp_call_tokens: 0,
        total_output_tokens: 100,
        mcp_call_count: 0,
        latency_ms: 2000,
        status: "ok",
        created_at: "2026-12-24T10:01:00.000Z",
      });
      // Turn 4: ok task turn on same session_id + account_id (must start cold at context_tokens_before = 0!)
      db.recordTurn({
        turn_uuid: "kv-task-1",
        session_id: "s-kv",
        account_id: "acc-1",
        account_tier: "pro",
        interaction_mode: "task",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "Neon",
        prompt_tokens: 400,
        mcp_result_tokens: 0,
        total_input_tokens: 400,
        text_output_tokens: 100,
        mcp_call_tokens: 0,
        total_output_tokens: 100,
        mcp_call_count: 0,
        latency_ms: 2000,
        status: "ok",
        created_at: "2026-12-24T10:01:30.000Z",
      });

      const verifyRows = () => {
        const rows = db.getExportRows("acc-1");
        const byId = new Map(rows.map((r) => [r.turn_uuid, r]));
        const errRow = byId.get("kv-chat-err")!;
        expect(errRow.context_tokens_before).toBe(1200);
        expect(errRow.context_tokens_after).toBe(1200);
        expect(errRow.fresh_input_tokens).toBe(0);
        expect(errRow.cached_input_tokens).toBe(0);
        expect(errRow.estimated_api_cost_usd).toBe(0);

        const retryRow = byId.get("kv-chat-2")!;
        expect(retryRow.context_tokens_before).toBe(1200);
        // Below 4,096 implicit cache minimum, prior context bills at freshInput
        expect(retryRow.cached_input_tokens).toBe(0);
        expect(retryRow.fresh_input_tokens).toBe(1700);
        expect(retryRow.cache_warm).toBe(0);

        const taskRow = byId.get("kv-task-1")!;
        expect(taskRow.context_tokens_before).toBe(0);
        expect(taskRow.cached_input_tokens).toBe(0);
        expect(taskRow.fresh_input_tokens).toBe(400);
        expect(taskRow.cache_warm).toBe(0);
      };

      verifyRows();
      // Backfill must produce the exact same KV-cache accounting.
      const bf = db.backfillTelemetry();
      expect(bf.updated).toBe(4);
      expect(bf.sessions).toBe(2); // (acc-1, s-kv, chat) and (acc-1, s-kv, task)
      verifyRows();
    } finally {
      db.close();
    }
  });
});

describe("Wave 2C Pool, Cookie Safety & Telemetry fixes", () => {
  test("getSensitivityBreakdown does not double-count post-Jan-12 rows or charge sub-4096 contexts", () => {
    const db = new TelemetryDB(":memory:");
    try {
      // Pre-Jan-12 row with fresh >= 4096: should project cache-write addon (10000 / 1M * $0.75 = $0.0075)
      db.recordTurn({
        turn_uuid: "s-pre-big",
        session_id: "s-sens",
        account_id: "acc-sens",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "gemini-4-neon",
        prompt_tokens: 1_000_000,
        mcp_result_tokens: 0,
        total_input_tokens: 1_000_000,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 0,
        status: "ok",
        created_at: "2026-12-25T00:00:00Z",
      });
      // Pre-Jan-12 row with fresh < 4096: should NOT get cache-write surcharge
      db.recordTurn({
        turn_uuid: "s-pre-small",
        session_id: "s-sens-2",
        account_id: "acc-sens-small",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "gemini-4-neon",
        prompt_tokens: 2_000,
        mcp_result_tokens: 0,
        total_input_tokens: 2_000,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 0,
        status: "ok",
        created_at: "2026-12-25T00:00:00Z",
      });
      // Post-Jan-12 row: already billed with cost_cache_write_usd = $3.75; must NOT double-count!
      db.recordTurn({
        turn_uuid: "s-post",
        session_id: "s-sens-3",
        account_id: "acc-sens-post",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "gemini-4-neon",
        prompt_tokens: 1_000_000,
        mcp_result_tokens: 0,
        total_input_tokens: 1_000_000,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 0,
        status: "ok",
        created_at: "2027-01-12T00:00:00Z",
      });

      const preBig = db.getSensitivityBreakdown("acc-sens");
      expect(preBig.current_db.api_cost_usd).toBeCloseTo(3.0, 2);
      expect(preBig.jan12_cache_write.cache_write_addon_usd).toBeCloseTo(0.75, 2);
      expect(preBig.jan12_cache_write.projected_total_usd).toBeCloseTo(3.75, 2);

      const preSmall = db.getSensitivityBreakdown("acc-sens-small");
      expect(preSmall.jan12_cache_write.cache_write_addon_usd).toBe(0);
      expect(preSmall.jan12_cache_write.projected_total_usd).toBe(preSmall.current_db.api_cost_usd);

      const post = db.getSensitivityBreakdown("acc-sens-post");
      expect(post.current_db.api_cost_usd).toBeCloseTo(3.75, 2);
      expect(post.jan12_cache_write.cache_write_addon_usd).toBe(0);
      expect(post.jan12_cache_write.projected_total_usd).toBeCloseTo(3.75, 2);

      const rendered = formatUsageBreakdown(preBig, [], "table");
      expect(rendered).toContain("uncapped (AA High)");
      expect(rendered).not.toContain("AA High 2.35x");
      expect(rendered).toContain("downgraded(tier)");
    } finally {
      db.close();
    }
  });

  test("was_downgraded detects any tier downgrade (Carbon->Neon, Carbon->Helium, Neon->Helium)", () => {
    const cToN = computeTurnAccounting({
      requested_model: "gemini-carbon",
      observed_model: "gemini-4-neon",
      prompt_tokens: 100,
      mcp_result_tokens: 0,
      text_output_tokens: 50,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 1000,
    });
    expect(cToN.was_downgraded).toBe(true);

    const cToH = computeTurnAccounting({
      requested_model: "gemini-carbon",
      observed_model: "gemini-4-helium",
      prompt_tokens: 100,
      mcp_result_tokens: 0,
      text_output_tokens: 50,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 1000,
    });
    expect(cToH.was_downgraded).toBe(true);

    const hToN = computeTurnAccounting({
      requested_model: "gemini-helium",
      observed_model: "gemini-4-neon",
      prompt_tokens: 100,
      mcp_result_tokens: 0,
      text_output_tokens: 50,
      mcp_call_tokens: 0,
      mcp_call_count: 0,
      latency_ms: 1000,
    });
    expect(hToN.was_downgraded).toBe(false);
  });

  test("getQuotaCalibration detects resets via resets_at changes even when drop <= 15%", () => {
    const db = new TelemetryDB(":memory:");
    try {
      const r1 = "2026-12-25T15:00:00.000Z";
      const r2 = "2026-12-25T20:00:00.000Z";
      db.recordQuotaSnapshot({
        account_id: "cal-resets",
        window_type: "5h",
        used_percent: 12.0,
        remaining_percent: 88.0,
        resets_at: r1,
        trigger_reason: "manual",
      });
      // Drop from 12% to 2% (<= 15%!) with a shifted resets_at -> MUST detect reset!
      db.recordQuotaSnapshot({
        account_id: "cal-resets",
        window_type: "5h",
        used_percent: 2.0,
        remaining_percent: 98.0,
        resets_at: r2,
        trigger_reason: "manual",
      });
      const cal = db.getQuotaCalibration("cal-resets");
      expect(cal.length).toBe(1);
      expect(cal[0]!.resets_detected).toBe(1);
      expect(cal[0]!.monotonic_delta_pct).toBeCloseTo(2.0, 2);
    } finally {
      db.close();
    }
  });

  test("weekly exhaustion hydrates cooldowns (keeping longest until) and selectCandidates breaks ties by weeklyUsedPct", () => {
    const db = new TelemetryDB(":memory:");
    const httpClient = new GeminiHttpClient();
    const bootstrap = new BootstrapCache(httpClient);
    const accounts = [
      { id: "acc-a", profile: "p1", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 1 },
      { id: "acc-b", profile: "p2", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 2 },
      { id: "acc-wk", profile: "p3", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 3 },
    ];
    const pool = new GeminiHttpPool(accounts, httpClient, bootstrap, defaultConfig().gemini_http);
    try {
      const weeklyReset = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
      const fiveHourReset = new Date(Date.now() + 2 * 3600_000).toISOString();
      // Weekly exhausted BEFORE 5h row; hydrateCooldowns must keep the longer weekly reset!
      db.recordQuotaSnapshot({
        account_id: "acc-wk",
        window_type: "weekly",
        used_percent: 100,
        remaining_percent: 0,
        resets_at: weeklyReset,
        trigger_reason: "rate_limit",
      });
      db.recordQuotaSnapshot({
        account_id: "acc-wk",
        window_type: "5h",
        used_percent: 100,
        remaining_percent: 0,
        resets_at: fiveHourReset,
        trigger_reason: "rate_limit",
      });
      const exhausted = db.getRecentExhaustedAccounts();
      expect(exhausted.filter((e) => e.account_id === "acc-wk").length).toBe(2);
      pool.hydrateCooldowns(exhausted);
      expect(pool.isCooledDown("acc-wk")).toBe(true);
      expect(pool.getCooldownUntil("acc-wk")).toBe(Date.parse(weeklyReset));

      // Tie-break by weeklyUsedPct when 5h usage is equal
      pool.updateQuotaCache("acc-a", {
        isLimited: false,
        tierCode: null,
        rawJson: "{}",
        windows: [
          { windowType: "5h", windowCode: 1, usedPercent: 10, remainingPercent: 90, remainingUnits: null, totalUnits: null, resetsAt: fiveHourReset },
          { windowType: "weekly", windowCode: 2, usedPercent: 80, remainingPercent: 20, remainingUnits: null, totalUnits: null, resetsAt: weeklyReset },
        ],
      });
      pool.updateQuotaCache("acc-b", {
        isLimited: false,
        tierCode: null,
        rawJson: "{}",
        windows: [
          { windowType: "5h", windowCode: 1, usedPercent: 10, remainingPercent: 90, remainingUnits: null, totalUnits: null, resetsAt: fiveHourReset },
          { windowType: "weekly", windowCode: 2, usedPercent: 15, remainingPercent: 85, remainingUnits: null, totalUnits: null, resetsAt: weeklyReset },
        ],
      });
      const candidates = pool.selectCandidates({
        id: "gemini-neon-high-pool",
        name: "Gemini Neon Chat",
        description: "Test",
        interactionMode: "chat",
        defaultThinking: "high",
        tier: "pro",
        accountModel: "gemini-neon",
        observedBadge: "Neon",
      });
      expect(candidates.map((c) => c.id)).toEqual(["acc-b", "acc-a"]);
    } finally {
      pool.dispose();
      db.close();
    }
  });
});

describe("Wave 6C Telemetry P0 fix, Cross-Process Pool Coordination & Jan-12/Calibration", () => {
  test("P0: getRecentExhaustedAccounts never locks out healthy or null-remaining weekly rows", () => {
    const db = new TelemetryDB(":memory:");
    try {
      const future = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
      // Healthy weekly row with trigger_reason='rate_limit' -> MUST NOT be returned
      db.recordQuotaSnapshot({
        account_id: "wk-healthy",
        window_type: "weekly",
        used_percent: 25,
        remaining_percent: 75,
        resets_at: future,
        trigger_reason: "rate_limit",
      });
      // Null-remaining weekly row with trigger_reason='rate_limit' -> MUST NOT be returned
      db.recordQuotaSnapshot({
        account_id: "wk-null",
        window_type: "weekly",
        used_percent: null,
        remaining_percent: null,
        resets_at: future,
        trigger_reason: "rate_limit",
      });
      // Null-remaining 5h row with trigger_reason='rate_limit' -> MUST be returned
      db.recordQuotaSnapshot({
        account_id: "h5-null",
        window_type: "5h",
        used_percent: null,
        remaining_percent: null,
        resets_at: new Date(Date.now() + 3600_000).toISOString(),
        trigger_reason: "rate_limit",
      });
      // Exhausted weekly row (remaining <= 1) -> MUST be returned
      db.recordQuotaSnapshot({
        account_id: "wk-empty",
        window_type: "weekly",
        used_percent: 99.5,
        remaining_percent: 0.5,
        resets_at: future,
        trigger_reason: "session_end",
      });

      const exhausted = db.getRecentExhaustedAccounts().map((r) => r.account_id).sort();
      expect(exhausted).toEqual(["h5-null", "wk-empty"]);
    } finally {
      db.close();
    }
  });

  test("P1: getQuotaCalibration treats resets_at rollover as reset even when used_percent rises and preserves resets_at across nulls", () => {
    const db = new TelemetryDB(":memory:");
    try {
      const r1 = "2026-12-25T10:00:00.000Z";
      const r2 = "2026-12-25T15:00:00.000Z";
      db.recordQuotaSnapshot({
        account_id: "cal-roll",
        window_type: "5h",
        used_percent: 5,
        remaining_percent: 95,
        resets_at: r1,
        trigger_reason: "manual",
      });
      // Null resets_at in between must NOT erase prevResetsAtMs/prevResetsAtRaw
      db.recordQuotaSnapshot({
        account_id: "cal-roll",
        window_type: "5h",
        used_percent: 7,
        remaining_percent: 93,
        resets_at: null,
        trigger_reason: "manual",
      });
      // Reset timestamp jumped +5h AND used_percent increased (7 -> 10) -> standalone reset!
      db.recordQuotaSnapshot({
        account_id: "cal-roll",
        window_type: "5h",
        used_percent: 10,
        remaining_percent: 90,
        resets_at: r2,
        trigger_reason: "manual",
      });

      const cal = db.getQuotaCalibration("cal-roll");
      expect(cal.length).toBe(1);
      expect(cal[0]!.resets_detected).toBe(1);
      // (7 - 5) + 10 = 12
      expect(cal[0]!.monotonic_delta_pct).toBeCloseTo(12, 2);
    } finally {
      db.close();
    }
  });

  test("P1: migrateSchema upgrades legacy idx_quota_account_window_captured missing id", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.db.exec(`
        DROP INDEX idx_quota_account_window_captured;
        CREATE INDEX idx_quota_account_window_captured ON quota_snapshots(account_id, window_type, captured_at DESC);
      `);
      // Re-run migrateSchema via private access
      (db as unknown as { migrateSchema: () => void }).migrateSchema();
      const cols = db.db
        .prepare("PRAGMA index_info(idx_quota_account_window_captured)")
        .all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "id")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("P1: Jan-12 sensitivity includes warm turns (<4096 fresh) and post-Jan-12 cost_cache_write_usd in low/high bounds", () => {
    const db = new TelemetryDB(":memory:");
    try {
      // Pre-Jan-12 warm turns each with fresh=2000 (<4096) -> total 20,000 fresh -> 20000/1M * 0.75 = $0.015 (rounds to $0.02)
      for (let i = 0; i < 10; i += 1) {
        db.recordTurn({
          turn_uuid: `w6c-warm-${i}`,
          session_id: `s-w6c-warm-${i}`,
          account_id: "acc-warm",
          account_tier: "pro",
          interaction_mode: "chat",
          thinking_level: "none",
          requested_model: "gemini-neon",
          observed_model: "gemini-4-neon",
          prompt_tokens: 2_000,
          mcp_result_tokens: 0,
          total_input_tokens: 2_000,
          text_output_tokens: 0,
          mcp_call_tokens: 0,
          total_output_tokens: 0,
          mcp_call_count: 0,
          latency_ms: 0,
          status: "ok",
          cache_warm: 1,
          created_at: "2026-12-25T00:00:00Z",
        });
      }
      const warm = db.getSensitivityBreakdown("acc-warm");
      expect(warm.jan12_cache_write.cache_write_addon_usd).toBeCloseTo(0.01, 2);

      // Post-Jan-12 row -> low and high must include cost_cache_write_usd ($3.75, not $3.00!)
      db.recordTurn({
        turn_uuid: "w6c-post",
        session_id: "s-w6c-post",
        account_id: "acc-post-lh",
        account_tier: "pro",
        interaction_mode: "chat",
        thinking_level: "none",
        requested_model: "gemini-neon",
        observed_model: "gemini-4-neon",
        prompt_tokens: 1_000_000,
        mcp_result_tokens: 0,
        total_input_tokens: 1_000_000,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 0,
        status: "ok",
        created_at: "2027-01-12T00:00:00Z",
      });
      const post = db.getSensitivityBreakdown("acc-post-lh");
      expect(post.low_tool_aware.api_cost_usd).toBeCloseTo(3.75, 2);
      expect(post.uncapped_aa_high.api_cost_usd).toBeCloseTo(3.75, 2);

      // Markdown format for formatUsageBreakdown + 5 new columns in formatExport
      const md = formatUsageBreakdown(post, [], "md");
      expect(md).toContain("| scenario | thinking_tok | eff_tok | api_cost |");
      const csv = formatExport(db.getExportRows("acc-post-lh"), "csv");
      for (const col of [
        "cost_cache_write_usd",
        "was_downgraded",
        "context_overflow",
        "thinking_low_tokens",
        "thinking_high_tokens",
      ]) {
        expect(csv.split("\n")[0]).toContain(col);
      }
    } finally {
      db.close();
    }
  });

  test("cross-process RR cursor, pool cooldowns, scoped clearPoolCooldown, and 10% banding", () => {
    const db = new TelemetryDB(":memory:");
    const httpClient = new GeminiHttpClient();
    const bootstrap = new BootstrapCache(httpClient);
    const accounts = [
      { id: "pro-a", profile: "p1", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 1 },
      { id: "pro-b", profile: "p2", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 2 },
      { id: "pro-c", profile: "p3", user_index: 0, tier: "pro" as const, models: ["gemini-neon"], priority: 3 },
    ];
    const modelSpec = {
      id: "gemini-neon-high-pool" as const,
      name: "Gemini Neon Chat",
      description: "Test",
      interactionMode: "chat" as const,
      defaultThinking: "high" as const,
      tier: "pro" as const,
      accountModel: "gemini-neon" as const,
      observedBadge: "Neon" as const,
    };

    // Seed recent quota snapshots in DB: pro-a=11%, pro-b=18% (same 10% band), pro-c=25% (next band)
    db.recordQuotaSnapshot({
      account_id: "pro-a",
      window_type: "5h",
      used_percent: 11,
      remaining_percent: 89,
      resets_at: new Date(Date.now() + 3600_000).toISOString(),
      trigger_reason: "manual",
    });
    db.recordQuotaSnapshot({
      account_id: "pro-b",
      window_type: "5h",
      used_percent: 18,
      remaining_percent: 82,
      resets_at: new Date(Date.now() + 3600_000).toISOString(),
      trigger_reason: "manual",
    });
    db.recordQuotaSnapshot({
      account_id: "pro-c",
      window_type: "5h",
      used_percent: 25,
      remaining_percent: 75,
      resets_at: new Date(Date.now() + 3600_000).toISOString(),
      trigger_reason: "manual",
    });

    const pool1 = new GeminiHttpPool(accounts, httpClient, bootstrap, defaultConfig().gemini_http, db);
    const pool2 = new GeminiHttpPool(accounts, httpClient, bootstrap, defaultConfig().gemini_http, db);
    try {
      // Both pools seeded quotaCache from DB snapshots; pro-a & pro-b rotate in band 10 before pro-c (band 20)
      const first = pool1.selectCandidates(modelSpec).map((a) => a.id);
      const second = pool2.selectCandidates(modelSpec).map((a) => a.id);
      expect(first[2]).toBe("pro-c");
      expect(second[2]).toBe("pro-c");
      expect(new Set([first[0], second[0]])).toEqual(new Set(["pro-a", "pro-b"]));

      // Cooldown set in pool1 is visible in pool2
      pool1.markRateLimited("pro-a", new Date(Date.now() + 60_000).toISOString());
      expect(pool2.isCooledDown("pro-a")).toBe(true);

      // Healthy quota poll clears rate_limit cooldown
      pool2.updateQuotaCache("pro-a", {
        isLimited: false,
        tierCode: null,
        rawJson: "{}",
        windows: [
          {
            windowType: "5h",
            windowCode: 1,
            usedPercent: 10,
            remainingPercent: 90,
            remainingUnits: null,
            totalUnits: null,
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      });
      expect(pool1.isCooledDown("pro-a")).toBe(false);

      // Non-rate_limit cooldown ('auth') must NOT be cleared by healthy quota poll
      pool1.markAuthFailed("pro-b", 60_000);
      pool2.updateQuotaCache("pro-b", {
        isLimited: false,
        tierCode: null,
        rawJson: "{}",
        windows: [
          {
            windowType: "5h",
            windowCode: 1,
            usedPercent: 10,
            remainingPercent: 90,
            remainingUnits: null,
            totalUnits: null,
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      });
      expect(pool2.isCooledDown("pro-b")).toBe(true);
    } finally {
      pool1.dispose();
      pool2.dispose();
      db.close();
    }
  });
});

describe("S-Tier Usage CLI, Reset-Safe Quota Burn, Backfill Hygiene & T3 Audit", () => {
  test("includes legacy accounts by default, reconciles 100% with DB totals, and renders TOTAL footer", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "t-active-1",
        session_id: "s-1",
        account_id: "mualim-pro",
        account_tier: "pro",
        account_billing_kind: "subscription_pro",
        interaction_mode: "task",
        thinking_level: "high",
        requested_model: "gemini-neon-high-pool",
        observed_model: "gemini-neon",
        prompt_tokens: 1000,
        mcp_result_tokens: 500,
        total_input_tokens: 1500,
        text_output_tokens: 400,
        mcp_call_tokens: 200,
        total_output_tokens: 600,
        mcp_call_count: 2,
        llm_step_count: 3,
        fresh_input_tokens: 1500,
        cached_input_tokens: 4500,
        estimated_thinking_tokens: 2000,
        total_effective_tokens: 8600,
        estimated_api_cost_usd: 0.05,
        status: "ok",
        latency_ms: 4200,
      });
      db.recordTurn({
        turn_uuid: "t-legacy-pro2",
        session_id: "s-2",
        account_id: "pro-2",
        account_tier: "pro",
        account_billing_kind: "paid_pro",
        interaction_mode: "chat",
        thinking_level: "high",
        requested_model: "gemini-neon-high-pool",
        observed_model: "gemini-helium",
        was_downgraded: true,
        prompt_tokens: 500,
        mcp_result_tokens: 0,
        total_input_tokens: 500,
        text_output_tokens: 300,
        mcp_call_tokens: 0,
        total_output_tokens: 300,
        mcp_call_count: 0,
        llm_step_count: 1,
        fresh_input_tokens: 500,
        cached_input_tokens: 0,
        estimated_thinking_tokens: 600,
        total_effective_tokens: 1400,
        estimated_api_cost_usd: 0.01,
        status: "ok",
        latency_ms: 1200,
      });
      db.recordTurn({
        turn_uuid: "t-legacy-none",
        session_id: "s-3",
        account_id: "none",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon-high-pool",
        prompt_tokens: 0,
        mcp_result_tokens: 0,
        total_input_tokens: 0,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        llm_step_count: 1,
        fresh_input_tokens: 0,
        cached_input_tokens: 0,
        total_effective_tokens: 0,
        estimated_api_cost_usd: 0,
        status: "rate_limited",
        latency_ms: 50,
      });

      const configured = [
        { id: "mualim-pro", profile: "pro", user_index: 4, tier: "pro" as const, models: ["gemini-neon"], priority: 1 },
      ];

      // Default includeLegacy = true includes pro-2 and none
      const allSummaries = db.getAccountUsageSummaries(configured);
      expect(allSummaries.map((r) => r.account_id)).toEqual(["mualim-pro", "none", "pro-2"]);
      const totals = computeAccountUsageTotals(allSummaries);
      expect(totals.turns).toBe(3);
      expect(totals.llm_steps).toBe(5);
      expect(totals.total_effective_tokens).toBe(10000);
      expect(totals.estimated_api_cost_usd).toBeCloseTo(0.06, 6);
      expect(totals.rate_limit_hits).toBe(1);
      expect(totals.downgraded_turns).toBe(1);
      // Weighted cache hit rate: 4500 / (1500 + 500 + 4500) = 4500 / 6500
      expect(totals.cache_hit_rate).toBeCloseTo(4500 / 6500, 6);

      // includeLegacy = false excludes legacy accounts
      const activeOnly = db.getAccountUsageSummaries(configured, { includeLegacy: false });
      expect(activeOnly.map((r) => r.account_id)).toEqual(["mualim-pro"]);

      // Legacy display names & TOTAL footer in table, md, json
      expect(normalizeLegacyAccountDisplay("pro-2", true)).toBe("pro-2 (legacy)");
      expect(normalizeLegacyAccountDisplay("none", true)).toBe("none (pre-route)");
      expect(fmtTokens(326_800_000, true)).toBe("326.8M");
      expect(fmtTokens(326_800_000, false)).toBe("326800000");

      const tableOut = formatAccountUsage(allSummaries, "table", "Asia/Karachi", { compact: true });
      expect(tableOut).toContain("pro-2 (legacy)");
      expect(tableOut).toContain("none (pre-route)");
      expect(tableOut).toContain("TOTAL");
      expect(tableOut).toContain("10.0K");

      const rawTableOut = formatAccountUsage(allSummaries, "table", "Asia/Karachi", { compact: false });
      expect(rawTableOut).toContain("10000");

      const mdOut = formatAccountUsage(allSummaries, "md");
      expect(mdOut).toContain("| **TOTAL** |");

      const jsonOut = JSON.parse(formatAccountUsage(allSummaries, "json")) as {
        accounts: Array<{ account_id: string; total_effective_tokens: number }>;
        totals: { turns: number; total_effective_tokens: number; downgraded_turns: number };
      };
      expect(jsonOut.accounts.length).toBe(3);
      expect(jsonOut.totals.turns).toBe(3);
      expect(jsonOut.totals.total_effective_tokens).toBe(10000);
      expect(jsonOut.totals.downgraded_turns).toBe(1);
    } finally {
      db.close();
    }
  });

  test("parseSinceFlag supports relative durations, today, ISO timestamps, and rejects invalid inputs", () => {
    const fixedNow = Date.parse("2026-12-27T12:00:00.000Z");
    expect(parseSinceFlag("24h", fixedNow, "UTC")).toBe("2026-12-26T12:00:00.000Z");
    expect(parseSinceFlag("7d", fixedNow, "UTC")).toBe("2026-12-20T12:00:00.000Z");
    expect(parseSinceFlag("today", fixedNow, "UTC")).toBe("2026-12-27T00:00:00.000Z");
    expect(parseSinceFlag("2026-12-01", fixedNow, "UTC")).toBe("2026-12-01T00:00:00.000Z");
    expect(() => parseSinceFlag("not-a-date", fixedNow, "UTC")).toThrow();
  });

  test("getCumulativeQuotaBurn accumulates reset-safe quota deltas across window resets", () => {
    const db = new TelemetryDB(":memory:");
    try {
      const snaps = [10, 45, 60, 5, 30]; // +35, +15, reset->5 (+5), +25 => 80% burned
      for (const pct of snaps) {
        db.recordQuotaSnapshot({
          account_id: "mualim-pro",
          window_type: "5h",
          used_percent: pct,
          remaining_percent: 100 - pct,
          resets_at: null,
          trigger_reason: "manual",
        });
      }
      const burn = db.getCumulativeQuotaBurn(undefined, "mualim-pro");
      expect(burn.length).toBe(1);
      expect(burn[0]!.window_type).toBe("5h");
      expect(burn[0]!.burned_pct).toBeCloseTo(80, 2);
      expect(burn[0]!.resets_detected).toBe(1);
      expect(burn[0]!.snapshots).toBe(5);
    } finally {
      db.close();
    }
  });

  test("getUsageBreakdownDetail & formatUsageBreakdown render all 4 S-tier sections", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "bd-1",
        session_id: "s-bd",
        account_id: "mualim-pro",
        account_tier: "pro",
        interaction_mode: "task",
        thinking_level: "high",
        requested_model: "gemini-neon-high-pool",
        observed_model: "gemini-neon",
        prompt_tokens: 2000,
        mcp_result_tokens: 1000,
        total_input_tokens: 3000,
        text_output_tokens: 800,
        mcp_call_tokens: 400,
        total_output_tokens: 1200,
        mcp_call_count: 2,
        llm_step_count: 3,
        fresh_input_tokens: 3000,
        cached_input_tokens: 9000,
        estimated_thinking_tokens: 2500,
        thinking_low_tokens: 1500,
        thinking_high_tokens: 4000,
        total_effective_tokens: 15700,
        estimated_api_cost_usd: 0.12,
        status: "ok",
        latency_ms: 5000,
      });
      db.recordMcpCall({
        turn_uuid: "bd-1",
        tool_name: "bash",
        target: "pi_sdk",
        arg_tokens: 200,
        result_tokens: 500,
        duration_ms: 100,
        is_error: false,
        round_step: 1,
      });
      db.recordMcpCall({
        turn_uuid: "bd-1",
        tool_name: "read",
        target: "pi_sdk",
        arg_tokens: 200,
        result_tokens: 500,
        duration_ms: 50,
        is_error: true,
        round_step: 2,
      });
      db.recordQuotaSnapshot({
        account_id: "mualim-pro",
        window_type: "5h",
        used_percent: 10,
        remaining_percent: 90,
        resets_at: null,
        trigger_reason: "session_start",
      });
      db.recordQuotaSnapshot({
        account_id: "mualim-pro",
        window_type: "5h",
        used_percent: 20,
        remaining_percent: 80,
        resets_at: null,
        trigger_reason: "session_end",
      });

      const breakdown = db.getSensitivityBreakdown();
      const calibration = db.getQuotaCalibration();
      const detail = db.getUsageBreakdownDetail();
      expect(detail.tokens.text_output).toBe(800);
      expect(detail.tokens.mcp_call_output).toBe(400);
      expect(detail.mcp.total_calls).toBe(2);
      expect(detail.mcp.error_calls).toBe(1);
      expect(detail.mcp.error_rate).toBeCloseTo(0.5, 4);

      const rendered = formatUsageBreakdown(breakdown, calibration, "table", detail);
      expect(rendered).toContain("1. Token & Cost Split:");
      expect(rendered).toContain("2. Model & Downgrade Split:");
      expect(rendered).toContain("3. Cumulative Quota Burn & Realized Yield:");
      expect(rendered).toContain("4. Turn Status, Latency & MCP Tool Health:");
      expect(rendered).toContain("errors=1 (50.0%)");
    } finally {
      db.close();
    }
  });

  test("backfillTelemetry normalizes paid_pro -> subscription_pro when accountsMap is provided and preserves free", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "bf-pro",
        session_id: "s-bf",
        account_id: "mualim-pro",
        account_tier: "pro",
        account_billing_kind: "paid_pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon-high-pool",
        prompt_tokens: 100,
        mcp_result_tokens: 0,
        total_input_tokens: 100,
        text_output_tokens: 50,
        mcp_call_tokens: 0,
        total_output_tokens: 50,
        mcp_call_count: 0,
        status: "ok",
        latency_ms: 500,
      });
      db.recordTurn({
        turn_uuid: "bf-free",
        session_id: "s-bf",
        account_id: "saboor-free",
        account_tier: "free",
        account_billing_kind: "free",
        interaction_mode: "chat",
        requested_model: "gemini-helium-low-pool",
        prompt_tokens: 100,
        mcp_result_tokens: 0,
        total_input_tokens: 100,
        text_output_tokens: 50,
        mcp_call_tokens: 0,
        total_output_tokens: 50,
        mcp_call_count: 0,
        status: "ok",
        latency_ms: 500,
      });

      const accountsMap = new Map<string, { billing_kind?: string }>([
        ["mualim-pro", { billing_kind: "subscription_pro" }],
        ["saboor-free", { billing_kind: "free" }],
      ]);
      const res = db.backfillTelemetry(accountsMap);
      expect(res.updated).toBe(2);

      const rows = db.getExportRows();
      const proRow = rows.find((r) => r.turn_uuid === "bf-pro");
      const freeRow = rows.find((r) => r.turn_uuid === "bf-free");
      expect(proRow?.account_billing_kind).toBe("subscription_pro");
      expect(freeRow?.account_billing_kind).toBe("free");
    } finally {
      db.close();
    }
  });

  test("updateTurnQuotaDeltas patches non-negative quota deltas onto a recorded turn", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "qd-1",
        session_id: "s-qd",
        account_id: "mualim-pro",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon-high-pool",
        prompt_tokens: 100,
        mcp_result_tokens: 0,
        total_input_tokens: 100,
        text_output_tokens: 50,
        mcp_call_tokens: 0,
        total_output_tokens: 50,
        mcp_call_count: 0,
        status: "ok",
        latency_ms: 500,
      });
      db.updateTurnQuotaDeltas("qd-1", 2.5, 0.5);
      const row = db.getExportRows()[0];
      expect(row?.usage_5h_delta_pct).toBe(2.5);
      expect(row?.usage_weekly_delta_pct).toBe(0.5);

      // Negative values are ignored and never overwrite positive deltas
      db.updateTurnQuotaDeltas("qd-1", -4, -1);
      const preserved = db.getExportRows()[0];
      expect(preserved?.usage_5h_delta_pct).toBe(2.5);
      expect(preserved?.usage_weekly_delta_pct).toBe(0.5);
    } finally {
      db.close();
    }
  });

  test("auditAgainstT3 cross-checks T3 projection runs and flags telemetry integrity issues", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "gemini-acp-audit-"));
    const t3Path = join(tmpDir, "statev2.sqlite");
    const db = new TelemetryDB(":memory:");
    try {
      const t3 = new Database(t3Path);
      t3.exec(`
        CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY,
          thread_id TEXT,
          provider TEXT,
          status TEXT
        );
        INSERT INTO orchestration_v2_projection_runs VALUES
          ('r1', 'th1', 'gemini-web-acp', 'completed'),
          ('r2', 'th1', 'gemini-web-acp', 'failed'),
          ('r3', 'th2', 'other-provider', 'completed');
      `);
      t3.close();

      db.recordTurn({
        turn_uuid: "aud-1",
        session_id: "s-aud",
        thread_id: "th1",
        account_id: "mualim-pro",
        account_tier: "pro",
        account_billing_kind: "paid_pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon-high-pool",
        prompt_tokens: 0,
        mcp_result_tokens: 0,
        total_input_tokens: 0,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        total_effective_tokens: 0,
        usage_5h_delta_pct: -2,
        status: "ok",
        latency_ms: 100,
      });
      db.recordMcpCall({
        turn_uuid: "aud-1",
        tool_name: "bash",
        target: "pi_sdk",
        arg_tokens: 10,
        result_tokens: 20,
        duration_ms: 50,
        is_error: false,
      });

      const report = db.auditAgainstT3(t3Path);
      expect(report.t3_db_found).toBe(true);
      expect(report.t3_total_runs).toBe(2);
      expect(report.t3_total_threads).toBe(1);
      expect(report.matched_threads).toBe(1);
      expect(report.matched_turns).toBe(1);
      expect(report.integrity.ok_zero_effective_tokens).toBe(1);
      expect(report.integrity.mcp_calls_missing_round_step).toBe(1);
      expect(report.integrity.negative_5h_deltas).toBe(1);
      expect(report.integrity.split_billing_accounts.length).toBe(0);

      const formatted = formatTelemetryAudit(report, "table");
      expect(formatted).toContain("T3 Code Parity Audit:");
      expect(formatted).toContain("ok_turns_zero_effective_tokens");
      const jsonFormatted = JSON.parse(formatTelemetryAudit(report, "json")) as { t3_total_runs: number };
      expect(jsonFormatted.t3_total_runs).toBe(2);
    } finally {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("gemini-web-acp usage --help and -h print subcommand flags and exit 0", () => {
    for (const flag of ["--help", "-h"]) {
      const proc = Bun.spawnSync(["bun", "run", "src/index.ts", "usage", flag], {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const out = proc.stdout.toString();
      expect(out).toContain("--account");
      expect(out).toContain("--live");
      expect(out).toContain("--breakdown");
      expect(out).toContain("--since");
      expect(out).toContain("--format");
      expect(out).toContain("--tz");
    }
  });
});

