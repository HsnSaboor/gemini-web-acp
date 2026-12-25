import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { SessionContext } from "../src/acp/session.ts";
import { maybeRotatePerfLog, perfLog } from "../src/perf.ts";
import { formatPerfSummary } from "../src/telemetry/cli-report.ts";

describe("perf log test isolation and async write", () => {
  test("writes to explicit GEMINI_WEB_ACP_PERF_LOG without blocking", async () => {
    const tmp = join(tmpdir(), `gemini-web-acp-perf-test-${Date.now()}.jsonl`);
    const prev = process.env.GEMINI_WEB_ACP_PERF_LOG;
    process.env.GEMINI_WEB_ACP_PERF_LOG = tmp;
    try {
      perfLog("unit_test_event", { ok: true });
      await new Promise((r) => setTimeout(r, 50));
      expect(existsSync(tmp)).toBe(true);
      const text = readFileSync(tmp, "utf8").trim();
      const parsed = JSON.parse(text) as { kind: string; ok: boolean };
      expect(parsed.kind).toBe("unit_test_event");
      expect(parsed.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_WEB_ACP_PERF_LOG;
      else process.env.GEMINI_WEB_ACP_PERF_LOG = prev;
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup
      }
    }
  });

  test("does not append to default live perf.jsonl during bun test", async () => {
    const prev = process.env.GEMINI_WEB_ACP_PERF_LOG;
    delete process.env.GEMINI_WEB_ACP_PERF_LOG;
    const livePath = join(process.env.HOME ?? "", ".local", "share", "gemini-web-acp", "perf.jsonl");
    const beforeSize = existsSync(livePath) ? statSync(livePath).size : -1;
    try {
      perfLog("should_not_write_to_live", { check: 1 });
      await new Promise((r) => setTimeout(r, 30));
      const afterSize = existsSync(livePath) ? statSync(livePath).size : -1;
      expect(afterSize).toBe(beforeSize);
    } finally {
      if (prev !== undefined) process.env.GEMINI_WEB_ACP_PERF_LOG = prev;
    }
  });
});

describe("SessionContext.beginToolRound DevMode batching", () => {
  test("groups back-to-back sequential calls within 1.5s into the same round_step", async () => {
    const session = await SessionContext.create({
      cwd: process.cwd(),
      config: defaultConfig(),
      modelId: "gemini-task-pro-pool",
    });
    try {
      session.beginTurn("test parallel round");
      expect(session.beginToolRound()).toBe(0);
      session.onToolStart({ toolCallId: "tc-1", toolName: "ls", args: {} });
      session.activeTurn!.mcpCallCount = 1;
      session.inFlightToolCalls = 0;
      session.lastToolFinishedAt = Date.now() - 200; // 200ms ago (same DevMode batch)
      expect(session.beginToolRound()).toBe(0);

      // After a >= 1.5s gap (new LLM inference round), roundStep increments.
      session.lastToolFinishedAt = Date.now() - 2_000;
      expect(session.beginToolRound()).toBe(1);
    } finally {
      await session.dispose();
    }
  });
});

describe("Wave 6C perf rotation and formatPerfSummary", () => {
  test("maybeRotatePerfLog rotates file to .1 when size >= maxBytes", () => {
    const tmp = join(tmpdir(), `gemini-web-acp-rotate-${Date.now()}.jsonl`);
    try {
      writeFileSync(tmp, "x".repeat(256), "utf8");
      expect(maybeRotatePerfLog(tmp, 1024)).toBe(false);
      expect(maybeRotatePerfLog(tmp, 128)).toBe(true);
      expect(existsSync(tmp)).toBe(false);
      expect(existsSync(`${tmp}.1`)).toBe(true);
      expect(statSync(`${tmp}.1`).size).toBe(256);
    } finally {
      rmSync(tmp, { force: true });
      rmSync(`${tmp}.1`, { force: true });
    }
  });

  test("formatPerfSummary computes phase percentiles and top-3 slowest MCP tools", () => {
    const tmp = join(tmpdir(), `gemini-web-acp-summary-${Date.now()}.jsonl`);
    try {
      const lines = [
        JSON.stringify({ kind: "acp_startup", phase: "acp_ready", elapsed_ms: 120 }),
        JSON.stringify({ kind: "acp_startup", phase: "acp_ready", elapsed_ms: 200 }),
        JSON.stringify({ kind: "acp_startup", phase: "acp_ready", elapsed_ms: 150 }),
        JSON.stringify({ kind: "botguard", elapsed_ms: 40 }),
        JSON.stringify({ kind: "mcp_tool", tool_name: "bash", elapsed_ms: 900 }),
        JSON.stringify({ kind: "mcp_tool", tool_name: "read", elapsed_ms: 50 }),
        JSON.stringify({ kind: "mcp_tool", tool_name: "grep", elapsed_ms: 300 }),
        JSON.stringify({ kind: "mcp_tool", tool_name: "edit", elapsed_ms: 120 }),
        JSON.stringify({ kind: "turn_complete", elapsed_ms: 2500 }),
      ];
      writeFileSync(tmp, lines.join("\n") + "\n", "utf8");

      const table = formatPerfSummary(tmp);
      expect(table).toContain("acp_ready");
      expect(table).toContain("botguard");
      expect(table).toContain("turn_complete");
      expect(table).toContain("Top 3 Slowest MCP Tools:");
      expect(table).toContain("bash");
      expect(table).toContain("grep");
      expect(table).toContain("edit");

      const json = JSON.parse(formatPerfSummary(tmp, { json: true })) as {
        phases: Array<{ phase: string; count: number; p50_ms: number; p90_ms: number; max_ms: number; last_ms: number }>;
        slowest_mcp_tools: Array<{ tool: string; max_ms: number }>;
      };
      const ready = json.phases.find((p) => p.phase === "acp_ready")!;
      expect(ready).toEqual({
        phase: "acp_ready",
        count: 3,
        p50_ms: 150,
        p90_ms: 200,
        max_ms: 200,
        last_ms: 150,
      });
      expect(json.slowest_mcp_tools.map((t) => t.tool)).toEqual(["bash", "grep", "edit"]);

      const last3 = JSON.parse(formatPerfSummary(tmp, { last: 3, json: true })) as {
        events_scanned: number;
      };
      expect(last3.events_scanned).toBe(3);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
});
