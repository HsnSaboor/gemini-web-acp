import { describe, expect, test } from "bun:test";
import { defaultAccounts, defaultConfig } from "../src/config.ts";
import { AccountPool } from "../src/browser/pool.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import {
  formatAccountsList,
  formatAccountUsage,
  formatDailyStats,
  formatExport,
  formatSessionsList,
  formatWindowStats,
} from "../src/telemetry/cli-report.ts";
import { countJsonTokens, countTokens } from "../src/telemetry/tokenizer.ts";

describe("telemetry & rust wasm tokenizer", () => {
  test("counts tokens offline via Rust WASM SIMD o200k_base", () => {
    expect(countTokens("")).toBe(0);
    expect(countTokens("hello world")).toBe(2);
    expect(countJsonTokens({ a: 1, b: "hello world" })).toBeGreaterThan(2);
  });

  test("records turns, mcp_calls, quota snapshots, and aggregates daily + 5h windows", () => {
    const db = new TelemetryDB(":memory:");
    try {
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
        requested_model: "gemini-argon-task",
        observed_model: "Argon",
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
      db.recordMcpCall({
        turn_uuid: "t-1",
        tool_name: "read",
        target: "pi_sdk",
        arg_tokens: 20,
        result_tokens: 250,
        duration_ms: 12,
        is_error: false,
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
      expect(taskRow.rate_limit_hits).toBe(1);

      const windows = db.getWindowStats("jio-ai-pro", 5);
      expect(windows.length).toBe(2);

      const table = formatDailyStats(daily);
      expect(table).toContain("chat");
      expect(table).toContain("42.5");
      expect(formatWindowStats(windows)).toContain("window_start");

      const csv = formatExport(db.getExportRows("jio-ai-pro"), "csv");
      expect(csv).toContain("turn_uuid,created_at,account_id");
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
        model_id: "gemini-neon-pool",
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
      expect(formatAccountUsage(summaries, "table")).toContain("57.5%");
      expect(formatAccountUsage(summaries, "md")).toContain("| account | tier |");
      expect(formatAccountsList(summaries, "table")).toContain("gemini-neon");
      expect(JSON.parse(formatAccountUsage(summaries, "json")).length).toBe(2);

      // Session list formatter
      db.upsertSession({
        session_id: "sess-fmt-1",
        thread_id: "th-fmt",
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/devmode/abcdef1234567890?pageId=none",
        model_id: "gemini-neon-pool",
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
      const fakeBrowser = {
        listTabs: async () => [],
        listGroups: async () => [],
        openTabInGroup: async () => "t",
        navigate: async () => {},
        holdTabs: async () => {},
        releaseTabs: async () => {},
        evalInTab: async <T>() => null as T,
        closeTab: async () => {},
        dispose() {},
      };
      const pool = new AccountPool(defaultAccounts().accounts, fakeBrowser, defaultConfig().browser);
      expect(pool.hydrateCooldowns(exhausted)).toBe(1);
      expect(pool.isCoolingDown("mualim-pro")).toBe(true);
      expect(pool.isCoolingDown("alsaboor1-pro")).toBe(false);
      pool.dispose();
    } finally {
      db.close();
    }
  });
});
