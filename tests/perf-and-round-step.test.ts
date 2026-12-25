import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { SessionContext } from "../src/acp/session.ts";
import { perfLog } from "../src/perf.ts";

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
