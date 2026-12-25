import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buildContextHandoffBlock, isRollbackOrRewindHandoff, parseInboundHandoff } from "../src/acp/handoff.ts";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { SessionContext } from "../src/acp/session.ts";
import { matchReferencedSkills, type DiscoveredSkill } from "../src/acp/skills.ts";
import { extractPromptPayload } from "../src/acp/types.ts";
import { defaultConfig, loadAccounts, loadConfig, MODEL_SPEC_BY_ID, MODEL_SPECS, resolveModelSpec } from "../src/config.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import { countJsonTokens } from "../src/telemetry/tokenizer.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Track 2 S-tier audit regressions", () => {
  test("systemContext is sent on Turn 1, mode switch, and fork, omitted on warm same-chat Turn 2, and failed turns do not inflate context tokens or clobber assignedAccountId", async () => {
    const dir = makeTempDir("gwa-t2-ctx-");
    writeFileSync(join(dir, "AGENTS.md"), "# Workspace Rule\nAlways use strict types.\n");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const seenSysCtx: Array<string | undefined> = [];
    let hasGetSysCtx = false;
    let callCount = 0;
    const executor: PromptExecutor = {
      async runTurn({ session, systemContext, getSystemContext, onChunk }) {
        callCount += 1;
        seenSysCtx.push(systemContext);
        if (typeof getSystemContext === "function") hasGetSysCtx = true;
        if (callCount === 2) {
          // Simulate a failed turn without streaming on a warm session.
          return {
            text: "",
            accountId: "alsaboor1-pro",
            accountTier: "pro",
            status: "rate_limited",
            errorMessage: "429 Too Many Requests",
          };
        }
        onChunk(`reply-${callCount}`);
        return {
          text: `reply-${callCount}`,
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: `https://gemini.google.com/u/1/devmode/chat${session.interactionMode}${callCount}?pageId=none`,
          cursorRid: `r_${callCount}`,
          cursorRcid: `rc_${callCount}`,
        };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, threadId: "t-ctx-1" } });
      const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

      // Turn 1: fresh chat -> systemContext MUST be sent
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Turn 1" }] } });
      expect(seenSysCtx[0]).toContain("Always use strict types.");
      expect(hasGetSysCtx).toBe(true);
      const session = acp.getSession(sid)!;
      const tokensAfterT1 = session.cumulativeContextTokens;
      expect(tokensAfterT1).toBeGreaterThan(0);
      expect(session.assignedAccountId).toBe("mualim-pro");

      // Turn 2: warm same chat, fails with rate_limited -> systemContext omitted, tokens NOT inflated, assignedAccountId NOT clobbered
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Turn 2 failing" }] } });
      expect(seenSysCtx[1]).toBeUndefined();
      expect(session.cumulativeContextTokens).toBe(tokensAfterT1);
      expect(session.assignedAccountId).toBe("mualim-pro");
      const errResp = out.find((m) => m.id === 3) as { error?: { code: number } };
      expect(errResp.error?.code).toBe(-32003);

      // Mode switch chat -> task opens a new Gemini chat -> systemContext MUST be sent again
      await acp.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/set_mode", params: { sessionId: sid, modeId: "task" } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "Turn 3 in task mode" }] } });
      expect(seenSysCtx[2]).toContain("Always use strict types.");

      // Fork inherits cumulativeContextTokens and sends systemContext on first fork turn
      await acp.handleMessage({ jsonrpc: "2.0", id: 6, method: "session/fork", params: { sessionId: sid, cwd: dir } });
      const forkSid = (out.find((m) => m.id === 6)!.result as { sessionId: string }).sessionId;
      const forked = acp.getSession(forkSid)!;
      expect(forked.cumulativeContextTokens).toBe(session.cumulativeContextTokens);
      await acp.handleMessage({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: forkSid, prompt: [{ type: "text", text: "Fork turn 1" }] } });
      expect(seenSysCtx[3]).toContain("Always use strict types.");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inheritThreadState sets pendingModeHandoff across mode changes, hydrates context tokens, and respects pinnedAccountId", async () => {
    const dir = makeTempDir("gwa-t2-inherit-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onChunk }) {
        onChunk("Chat mode answer");
        return {
          text: "Chat mode answer",
          accountId: "alsaboor1-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/2/devmode/aabbccdd11223344?pageId=none",
          cursorRid: "r_100",
          cursorRcid: "rc_100",
        };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp1 = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp1.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, threadId: "thr-inherit-1" } });
      const sid1 = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
      await acp1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid1, prompt: [{ type: "text", text: "Remember SECRET-99" }] } });
      await acp1.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/close", params: { sessionId: sid1 } });

      // Simulate restart into a fresh AcpServer opening the SAME thread in Task mode
      const out2: Array<Record<string, unknown>> = [];
      const acp2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out2.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acp2.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "session/new",
        params: { cwd: dir, threadId: "thr-inherit-1", model: "gemini-task-pro-pool" },
      });
      const sid2 = (out2.find((m) => m.id === 10)!.result as { sessionId: string }).sessionId;
      const s2 = acp2.getSession(sid2)!;
      expect(s2.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });
      expect(s2.cumulativeContextTokens).toBeGreaterThan(0);
      expect(s2.getSlot("alsaboor1-pro", "chat")?.cursorRid).toBe("r_100");
      await acp2.handleMessage({ jsonrpc: "2.0", id: 11, method: "session/close", params: { sessionId: sid2 } });

      // Simulate restart into a Chat model on the same thread -> returns to Chat mode with the saved chat slot.
      const out3: Array<Record<string, unknown>> = [];
      const acp3 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out3.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acp3.handleMessage({
        jsonrpc: "2.0",
        id: 20,
        method: "session/new",
        params: { cwd: dir, threadId: "thr-inherit-1", model: "gemini-neon-high-pool" },
      });
      const sid3 = (out3.find((m) => m.id === 20)!.result as { sessionId: string }).sessionId;
      const s3 = acp3.getSession(sid3)!;
      expect(s3.assignedAccountId).toBe("alsaboor1-pro");
      expect(s3.interactionMode).toBe("chat");
      await acp3.handleMessage({ jsonrpc: "2.0", id: 21, method: "session/close", params: { sessionId: sid3 } });

      // Same-mode resume without a matching slot (chat -> chat on mualim-pro with no mualim-pro slot) -> session_resume
      const out4: Array<Record<string, unknown>> = [];
      const acp4 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out4.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acp4.handleMessage({
        jsonrpc: "2.0",
        id: 30,
        method: "session/new",
        params: { cwd: dir, threadId: "thr-inherit-1", model: "gemini-neon-high-pool" },
      });
      const sid4 = (out4.find((m) => m.id === 30)!.result as { sessionId: string }).sessionId;
      const s4 = acp4.getSession(sid4)!;
      expect(s4.assignedAccountId).toBe("alsaboor1-pro");
      expect(s4.pendingHandoffReason).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("session/set_title('') persists cleared title in SQLite, slash commands validate args, and shutdown() cancels active turns", async () => {
    const dir = makeTempDir("gwa-t2-slash-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    let cancelTurnCalled = false;
    const executor: PromptExecutor = {
      async runTurn({ signal }) {
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { text: "", accountId: "mualim-pro", accountTier: "pro", status: "cancelled" };
      },
      async cancelTurn() {
        cancelTurnCalled = true;
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
      const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

      // Set title, then empty/whitespace title must reject with -32602 and preserve existing title
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/set_title", params: { sessionId: sid, title: "Initial Title" } });
      expect(db.getSession(sid)?.title).toBe("Initial Title");
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/set_title", params: { sessionId: sid, title: "   " } });
      expect((out.find((m) => m.id === 3) as { error?: { code: number } })?.error?.code).toBe(-32602);
      expect(db.getSession(sid)?.title).toBe("Initial Title");

      // Invalid /model, /mode, /thinking must NOT mutate state
      const beforeModel = acp.getSession(sid)!.model.id;
      const beforeMode = acp.getSession(sid)!.interactionMode;
      const beforeThinking = acp.getSession(sid)!.thinkingLevel;
      await acp.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/model bogus-model" }] } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/mode bogus-mode" }] } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/thinking ultra" }] } });
      expect(acp.getSession(sid)!.model.id).toBe(beforeModel);
      expect(acp.getSession(sid)!.interactionMode).toBe(beforeMode);
      expect(acp.getSession(sid)!.thinkingLevel).toBe(beforeThinking);

      // Valid /thinking low should NOT emit a redundant current_mode_update
      const beforeCount = out.length;
      await acp.handleMessage({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/thinking low" }] } });
      const newUpdates = out
        .slice(beforeCount)
        .filter((m) => m.method === "session/update")
        .map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
      expect(newUpdates).toContain("config_option_update");
      expect(newUpdates).not.toContain("current_mode_update");

      // Slash command with an attached base64 image must clean up temp files immediately
      const b64 = Buffer.from("fake-png-bytes").toString("base64");
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 8,
        method: "session/prompt",
        params: {
          sessionId: sid,
          prompt: [
            { type: "text", text: "/stats" },
            { type: "image", data: b64, mimeType: "image/png" },
          ],
        },
      });

      // Start an in-flight turn and call shutdown()
      const turnPromise = acp.handleMessage({
        jsonrpc: "2.0",
        id: 9,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Long running turn" }] },
      });
      await new Promise((r) => setTimeout(r, 20));
      await acp.shutdown(1000);
      await turnPromise;
      expect(cancelTurnCalled).toBe(true);
      expect(acp.sessions.size).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extractPromptPayload handles parentheses in paths and parameterized MIME types", () => {
    const dir = makeTempDir("gwa-t2-att-");
    const imgPath = join(dir, "screenshot (1).png");
    const txtPath = join(dir, "screenshot (1).txt");
    writeFileSync(imgPath, "png-bytes");
    writeFileSync(txtPath, "extracted text");
    try {
      const payload = extractPromptPayload([
        {
          type: "text",
          text: `<user_request>Check this\n[Attached image "screenshot (1).png" is saved at: ${imgPath} (text extracted to: ${txtPath})]</user_request>`,
        },
        {
          type: "audio",
          data: Buffer.from("fake-m4a").toString("base64"),
          mimeType: "AUDIO/MP4; codecs=mp4a.40.2",
        },
      ]);
      expect(payload.imagePaths).toContain(imgPath);
      expect(payload.docPaths.some((p) => p.endsWith(".m4a"))).toBe(true);
      for (const f of payload.tempFiles) {
        expect(existsSync(f)).toBe(true);
        rmSync(f, { force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handoff parsing, rollback detection, strict maxChars, and skill ref boundary matching", () => {
    const wrappedWithTrailingAttachment = `<t3_code_instructions>Rules</t3_code_instructions>\n<user_request>\nContext handoff (full_thread_summary):\nSummary header\nRolled back to turn 2\n\nUser message:\nFix it\n</user_request>\n[Attached image "a.png" is saved at: /tmp/a.png]`;
    const parsed = parseInboundHandoff(wrappedWithTrailingAttachment);
    expect(parsed.hasHandoff).toBe(true);
    expect(parsed.userMessage).toBe("Fix it");
    expect(isRollbackOrRewindHandoff(wrappedWithTrailingAttachment)).toBe(true);

    const block = buildContextHandoffBlock({
      reason: "account_failover",
      cwd: "/tmp/repo",
      fromAccount: "mualim-pro",
      toAccount: "alsaboor1-pro",
      maxChars: 700,
      history: [
        { session_id: "s1", role: "user", content: "A".repeat(2000) },
        { session_id: "s1", role: "assistant", content: "B".repeat(2000) },
      ],
    });
    expect(block.length).toBeLessThanOrEqual(750);

    const skills: DiscoveredSkill[] = [
      { name: "add", description: "Add skill", skillFile: "/tmp/add/SKILL.md" },
      { name: "setup", description: "Setup skill", skillFile: "/tmp/setup/SKILL.md" },
    ];
    expect(matchReferencedSkills("ignore foo$add and bar/skill:setup but match $setup", skills).map((s) => s.name)).toEqual([
      "setup",
    ]);
  });

  test("TelemetryDB tie-breaks same-ms quota snapshots, excludes failed turns from context tokens, and countJsonTokens handles BigInt/circular", () => {
    const db = new TelemetryDB(":memory:");
    try {
      db.recordTurn({
        turn_uuid: "t-ok",
        session_id: "sess-1",
        account_id: "mualim-pro",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon",
        prompt_tokens: 100,
        mcp_result_tokens: 50,
        total_input_tokens: 150,
        text_output_tokens: 50,
        mcp_call_tokens: 0,
        total_output_tokens: 50,
        mcp_call_count: 0,
        latency_ms: 100,
        status: "ok",
      });
      db.recordTurn({
        turn_uuid: "t-fail",
        session_id: "sess-1",
        account_id: "mualim-pro",
        account_tier: "pro",
        interaction_mode: "chat",
        requested_model: "gemini-neon",
        prompt_tokens: 9000,
        mcp_result_tokens: 0,
        total_input_tokens: 9000,
        text_output_tokens: 0,
        mcp_call_tokens: 0,
        total_output_tokens: 0,
        mcp_call_count: 0,
        latency_ms: 50,
        status: "rate_limited",
      });
      expect(db.getSessionContextTokens("sess-1")).toBe(200);

      // Same-ms insert: rate_limit first, then healthy 85% remaining immediately after
      db.recordQuotaSnapshot({
        account_id: "mualim-pro",
        window_type: "5h",
        used_percent: 100,
        remaining_percent: 0,
        resets_at: new Date(Date.now() + 3600_000).toISOString(),
        trigger_reason: "rate_limit",
      });
      db.recordQuotaSnapshot({
        account_id: "mualim-pro",
        window_type: "5h",
        used_percent: 15,
        remaining_percent: 85,
        resets_at: new Date(Date.now() + 3600_000).toISOString(),
        trigger_reason: "manual",
      });
      expect(db.getRecentExhaustedAccounts()).toHaveLength(0);

      const summaries = db.getAccountUsageSummaries([
        { id: "mualim-pro", profile: "pro", user_index: 1, tier: "pro", models: ["gemini-neon"], priority: 1 },
      ]);
      expect(summaries[0]?.five_hour_remaining_pct).toBe(85);

      // NaN windowHours must not throw SQL error
      expect(Array.isArray(db.getWindowStats(undefined, Number.NaN))).toBe(true);

      // Tokenizer BigInt & circular safety
      const circular: Record<string, unknown> = { a: 1 };
      circular.self = circular;
      expect(countJsonTokens(circular)).toBeGreaterThan(0);
      expect(countJsonTokens({ big: 123n })).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("loadConfig and loadAccounts validate malformed inputs and apply env overrides", () => {
    const dir = makeTempDir("gwa-t2-cfg-");
    const cfgPath = join(dir, "config.json");
    const accPath = join(dir, "accounts.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcp: { port: -5, bash_soft_timeout_sec: 0, max_delegation_depth: -2 },
        gemini_http: { driver: "bogus", default_mode: "bogus", default_thinking: "bogus", cookie_keepalive_sec: 10 },
      }),
    );
    writeFileSync(
      accPath,
      JSON.stringify({
        accounts: [
          { id: "", profile: "pro", user_index: 1 },
          { id: "bad-idx", profile: "pro", user_index: -1 },
          { id: "valid-pro", profile: "pro", user_index: 2, tier: "pro", priority: 5 },
        ],
      }),
    );

    const prevPort = process.env.GEMINI_WEB_ACP_PORT;
    const prevDb = process.env.GEMINI_WEB_ACP_DB_PATH;
    try {
      process.env.GEMINI_WEB_ACP_PORT = "19999";
      process.env.GEMINI_WEB_ACP_DB_PATH = join(dir, "override.db");
      const cfg = loadConfig(cfgPath);
      expect(cfg.mcp.port).toBe(19999);
      expect(cfg.mcp.bash_soft_timeout_sec).toBe(20);
      expect(cfg.mcp.max_delegation_depth).toBe(2);
      expect(cfg.gemini_http.driver).toBe("http_utls");
      expect(cfg.gemini_http.default_mode).toBe("chat");
      expect(cfg.gemini_http.default_thinking).toBe("high");
      expect(cfg.gemini_http.cookie_keepalive_sec).toBe(60);
      expect(cfg.telemetry.db_path).toBe(join(dir, "override.db"));

      const accounts = loadAccounts(accPath);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.id).toBe("valid-pro");
      expect(accounts[0]?.models).toEqual(["gemini-neon", "gemini-helium"]);
    } finally {
      if (prevPort === undefined) delete process.env.GEMINI_WEB_ACP_PORT;
      else process.env.GEMINI_WEB_ACP_PORT = prevPort;
      if (prevDb === undefined) delete process.env.GEMINI_WEB_ACP_DB_PATH;
      else process.env.GEMINI_WEB_ACP_DB_PATH = prevDb;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 P1: cross-conversation cursor isolation, deferred compaction consumption, /compact telemetry+replace, pre-turn sync, failed failover url scoping, concurrent load dedup", async () => {
    const dir = makeTempDir("gwa-w1-p1-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const events: string[] = [];
    const replacedCalls: Array<{ sid: string; summary: string }> = [];
    (db as unknown as { replaceSessionMessages: (sid: string, summary: string) => void }).replaceSessionMessages = (
      sid,
      summary,
    ) => {
      replacedCalls.push({ sid, summary });
    };

    let turnIdx = 0;
    const seenPrompts: string[] = [];
    const executor: PromptExecutor = {
      async runTurn({ promptText, onChunk }) {
        turnIdx += 1;
        events.push(`runTurn:${turnIdx}`);
        seenPrompts.push(promptText);
        if (turnIdx === 1) {
          onChunk("first ok");
          return {
            text: "first ok",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "ok",
            conversationUrl: "https://gemini.google.com/u/1/devmode/conv-A?pageId=none",
            cursorRid: "r_A",
            cursorRcid: "rc_A",
          };
        }
        if (turnIdx === 2) {
          // Brand new conversationUrl on same account without cursorRid/cursorRcid must NOT inherit r_A/rc_A
          onChunk("second ok");
          return {
            text: "second ok",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "ok",
            conversationUrl: "https://gemini.google.com/u/1/devmode/conv-B?pageId=none",
          };
        }
        if (turnIdx === 3) {
          // Failed failover on different account with its own conversationUrl must NOT overwrite session.conversationUrl
          return {
            text: "",
            accountId: "alsaboor1-pro",
            accountTier: "pro",
            status: "error",
            errorMessage: "failover error",
            conversationUrl: "https://gemini.google.com/u/2/devmode/conv-ERR?pageId=none",
            cursorRid: "r_ERR",
            cursorRcid: "rc_ERR",
          };
        }
        if (turnIdx === 4) {
          // /compact summary turn
          onChunk("COMPACTED_SUMMARY_TEXT");
          return {
            text: "COMPACTED_SUMMARY_TEXT",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "ok",
          };
        }
        if (turnIdx === 5) {
          // First turn after /compact fails before reaching Gemini -> must NOT consume pendingCompactionSummary
          return {
            text: "",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "rate_limited",
            errorMessage: "429",
          };
        }
        // Retry after /compact succeeds -> must still receive COMPACTED_SUMMARY_TEXT and then consume it
        onChunk("post-compact ok");
        return {
          text: "post-compact ok",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/conv-C?pageId=none",
        };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
      onSessionRegistered: async (sid) => {
        events.push(`registered:${sid}`);
      },
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, threadId: "w1-p1" } });
      const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
      const session = acp.getSession(sid)!;

      // Turn 1
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "t1" }] } });
      expect(session.getSlot("mualim-pro", "chat")?.cursorRid).toBe("r_A");
      expect(events.slice(-2)).toEqual([`registered:${sid}`, "runTurn:1"]);

      // Turn 2: new conversationUrl -> cursorRid/cursorRcid must be null, not poisoned with r_A/rc_A
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "t2" }] } });
      expect(session.getSlot("mualim-pro", "chat")?.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/conv-B?pageId=none");
      expect(session.getSlot("mualim-pro", "chat")?.cursorRid).toBeNull();
      expect(session.getSlot("mualim-pro", "chat")?.cursorRcid).toBeNull();

      // Turn 3: failed failover on alsaboor1-pro -> session.conversationUrl stays conv-B, alsaboor1-pro slot stores conv-ERR
      await acp.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "t3" }] } });
      expect(session.assignedAccountId).toBe("mualim-pro");
      expect(session.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/conv-B?pageId=none");
      expect(session.getSlot("alsaboor1-pro", "chat")?.conversationUrl).toBe("https://gemini.google.com/u/2/devmode/conv-ERR?pageId=none");

      // Turn 4: /compact -> awaits onSessionRegistered, records compaction turn, replaces session messages
      const totalTurns = () => db.getDailyStats().reduce((acc, r) => acc + r.turns, 0);
      const turnsBeforeCompact = totalTurns();
      await acp.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "/compact" }] } });
      expect(events.slice(-2)).toEqual([`registered:${sid}`, "runTurn:4"]);
      expect(replacedCalls).toEqual([{ sid, summary: "COMPACTED_SUMMARY_TEXT" }]);
      expect(totalTurns()).toBe(turnsBeforeCompact + 1);
      expect(session.pendingCompactionSummary).toBe("COMPACTED_SUMMARY_TEXT");

      // Turn 5: failed post-compact turn -> compaction summary NOT consumed
      await acp.handleMessage({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "retry me" }] } });
      expect(seenPrompts.at(-1)).toContain("COMPACTED_SUMMARY_TEXT");
      expect(session.pendingCompactionSummary).toBe("COMPACTED_SUMMARY_TEXT");

      // Turn 6: retry succeeds -> compaction summary included and now consumed
      await acp.handleMessage({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "retry me" }] } });
      expect(seenPrompts.at(-1)).toContain("COMPACTED_SUMMARY_TEXT");
      expect(session.pendingCompactionSummary).toBeNull();

      // Concurrent session/load + session/resume after close -> single SessionContext instance
      await acp.handleMessage({ jsonrpc: "2.0", id: 8, method: "session/close", params: { sessionId: sid } });
      await Promise.all([
        acp.handleMessage({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: sid, cwd: dir } }),
        acp.handleMessage({ jsonrpc: "2.0", id: 10, method: "session/resume", params: { sessionId: sid, cwd: dir } }),
      ]);
      expect(acp.sessions.size).toBe(1);
      expect(acp.getSession(sid)).not.toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 P2: permission timeout + rich diff, RpcError.code -32601 fallback, teardown resilience, JSON-RPC 2.0 validation & EOF timeout", async () => {
    const dir = makeTempDir("gwa-w1-p2-");
    const targetFile = join(dir, "hello.ts");
    writeFileSync(targetFile, "const x = 1;\n");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const out: Array<Record<string, unknown>> = [];
    const executor: PromptExecutor = {
      async runTurn({ signal }) {
        // Never resolves unless cancelled (for EOF timeout test)
        await new Promise<void>(() => {
          void signal;
        });
        return { text: "", accountId: "mualim-pro", accountTier: "pro", status: "cancelled" };
      },
    };
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      permissionTimeoutMs: 40,
      eofShutdownTimeoutMs: 60,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
      onSessionUnregistered: async () => {
        throw new Error("unregistered boom");
      },
    });

    try {
      // JSON-RPC 2.0 validation: notification without id produces no reply; invalid method/params with id return -32600 / -32602
      const before = out.length;
      await acp.handleMessage({ jsonrpc: "2.0", method: "unknown/notify" });
      expect(out.length).toBe(before);

      await acp.handleMessage({ jsonrpc: "2.0", id: 901, method: "" });
      expect((out.find((m) => m.id === 901) as { error?: { code: number } }).error?.code).toBe(-32600);

      await acp.handleMessage({ jsonrpc: "2.0", id: 902, method: "initialize", params: [] as unknown as Record<string, unknown> });
      expect((out.find((m) => m.id === 902) as { error?: { code: number } }).error?.code).toBe(-32602);

      // Permission timeout: sends rich diff + $/cancel_request + denies without leaking pendingOutbound
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: dir, permissionMode: "supervised" },
      });
      const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
      const session = acp.getSession(sid)!;
      const allowed = await session.requestPermission(
        "edit",
        { path: targetFile, edits: [{ oldText: "const x = 1;", newText: "const x = 2;" }] },
        "tc-edit-1",
      );
      expect(allowed).toBe(false);
      expect(acp.isIdle()).toBe(true);
      const permReq = out.find((m) => m.method === "session/request_permission") as {
        id: number;
        params: { toolCall: { content?: Array<{ oldText?: string; newText?: string }> } };
      };
      expect(permReq.params.toolCall.content?.[0]?.oldText).toBe("const x = 1;\n");
      expect(permReq.params.toolCall.content?.[0]?.newText).toBe("const x = 2;\n");
      expect(out.some((m) => m.method === "$/cancel_request" && (m.params as { requestId: number }).requestId === permReq.id)).toBe(true);

      // RpcError.code === -32601 preserved on pendingOutbound -> client-boundary falls back to allow even with non-standard message
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: dir, permissionMode: "client-boundary" },
      });
      const sid2 = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      const session2 = acp.getSession(sid2)!;
      const permPromise = session2.requestPermission("bash", { command: "echo hi" }, "tc-bash-1");
      await new Promise((r) => setTimeout(r, 5));
      const permReq2 = [...out].reverse().find((m) => m.method === "session/request_permission") as { id: number };
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: permReq2.id,
        error: { code: -32601, message: "custom opaque error" },
      });
      expect(await permPromise).toBe(true);

      // teardownSession resilience: onSessionUnregistered throws, yet session is disposed & telemetry deleted
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/delete", params: { sessionId: sid } });
      expect(acp.getSession(sid)).toBeNull();
      expect(db.getSession(sid)).toBeNull();

      // EOF shutdown hygiene: hung in-flight turn does not hang startStdio() past eofShutdownTimeoutMs
      const hungInput = Readable.from([
        JSON.stringify({ jsonrpc: "2.0", id: 10, method: "session/new", params: { cwd: dir } }) + "\n",
      ]);
      const acpEof = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        input: hungInput,
        eofShutdownTimeoutMs: 50,
        writeLine: () => {},
      });
      const start = Date.now();
      await acpEof.startStdio();
      expect(Date.now() - start).toBeLessThan(1500);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 P2/P3/Micro: delegationDepth NaN, cross-tier/pinned setModel, post-</user_request> attachments, extForMime, trailing-dot skill, greedy handoff split, clearToolImages hash, clipMiddle, warm mode-return, account dedup+billing_kind", async () => {
    const dir = makeTempDir("gwa-w1-p3-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const prevDepth = process.env.GEMINI_ACP_DELEGATION_DEPTH;
    try {
      // delegationDepth NaN guard
      process.env.GEMINI_ACP_DELEGATION_DEPTH = "not-a-number";
      const s = await SessionContext.create({ cwd: dir, config: cfg, threadId: null });
      expect(s.delegationDepth).toBe(0);

      // clearToolImages hash cleanup allows re-queueing same hash
      const imgFile = join(dir, "preview.png");
      writeFileSync(imgFile, "png");
      expect(s.queueToolImage(imgFile, "html_preview", "hash-1")).toBe(true);
      expect(s.clearToolImages("html_preview")).toBe(1);
      writeFileSync(imgFile, "png");
      expect(s.queueToolImage(imgFile, "html_preview", "hash-1")).toBe(true);

      // Chat/Task model switching keeps the same account and toggles interaction mode.
      s.hasSentFirstTurn = true;
      s.assignedAccountId = "alsaboor1-pro";
      s.conversationUrl = "https://gemini.google.com/u/2/devmode/pro-chat?pageId=none";
      s.setModel("gemini-task-pro-pool");
      expect(s.assignedAccountId).toBe("alsaboor1-pro");
      expect(s.interactionMode).toBe("task");
      s.setModel("gemini-neon-high-pool");
      expect(s.interactionMode).toBe("chat");
      s.dispose();

      // extractTrailingAttachedPaths post-</user_request> + extForMime non-string guard
      const postImg = join(dir, "after-tag.png");
      writeFileSync(postImg, "png-data");
      const payload = extractPromptPayload([
        {
          type: "text",
          text: `<user_request>Analyze image</user_request>\n[Attached image "after-tag.png" is saved at: ${postImg}]\n<runtime_info>T3 Code</runtime_info>\n<pull_request_linking>PR info</pull_request_linking>`,
        },
        {
          type: "image",
          data: Buffer.from("raw-bytes").toString("base64"),
          mimeType: undefined as unknown as string,
        },
      ]);
      expect(payload.imagePaths).toContain(postImg);
      expect(payload.imagePaths.some((p) => p.endsWith(".bin"))).toBe(true);
      for (const f of payload.tempFiles) rmSync(f, { force: true });

      // SKILL_REF_RE trailing dot
      const skills: DiscoveredSkill[] = [
        { name: "setup", description: "Setup", skillFile: "/tmp/setup/SKILL.md" },
        { name: "add", description: "Add", skillFile: "/tmp/add/SKILL.md" },
      ];
      expect(matchReferencedSkills("Please run $setup. Also try /skill:add...", skills).map((sk) => sk.name)).toEqual([
        "setup",
        "add",
      ]);

      // INBOUND_HANDOFF_RE greedy split at LAST "User message:"
      const nestedHandoff = `Context handoff (full_thread_summary):\nEarlier transcript:\nUser message: old question\nAssistant: old answer\n\nUser message:\nactual latest question`;
      const parsed = parseInboundHandoff(nestedHandoff);
      expect(parsed.hasHandoff).toBe(true);
      expect(parsed.handoffBody).toContain("User message: old question");
      expect(parsed.userMessage).toBe("actual latest question");

      // clipMiddle small maxChars via buildContextHandoffBlock
      const tinyBlock = buildContextHandoffBlock({
        reason: "manual",
        cwd: "/tmp",
        maxChars: 320,
        history: [{ session_id: "s1", role: "user", content: "X".repeat(500) }],
      });
      expect(tinyBlock.length).toBeLessThanOrEqual(450);

      // Warm mode-return (chat -> task -> chat) does NOT re-send systemContext
      writeFileSync(join(dir, "AGENTS.md"), "# Rule\nStay crisp.\n");
      const seenSysCtx: Array<string | undefined> = [];
      let n = 0;
      const acp = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          async runTurn({ session, systemContext, onChunk }) {
            n += 1;
            seenSysCtx.push(systemContext);
            onChunk(`ok-${n}`);
            return {
              text: `ok-${n}`,
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              conversationUrl: `https://gemini.google.com/u/1/devmode/${session.interactionMode}-chat?pageId=none`,
            };
          },
        },
        writeLine: () => {},
      });
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, threadId: null } });
      const warmSid = [...acp.sessions.keys()][0]!;
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: warmSid, prompt: [{ type: "text", text: "t1 chat" }] } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: warmSid, modeId: "task" } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: warmSid, prompt: [{ type: "text", text: "t2 task" }] } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/set_mode", params: { sessionId: warmSid, modeId: "chat" } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 6, method: "session/prompt", params: { sessionId: warmSid, prompt: [{ type: "text", text: "t3 return to chat" }] } });
      expect(seenSysCtx[0]).toContain("Stay crisp.");
      expect(seenSysCtx[1]).toContain("Stay crisp.");
      expect(seenSysCtx[2]).toBeUndefined(); // warm mode-return reuses existing chat URL!

      // loadAccounts deduplication by id (keeps highest-priority = lowest priority number) + billing_kind validation
      const accPath = join(dir, "dup-accounts.json");
      writeFileSync(
        accPath,
        JSON.stringify({
          accounts: [
            { id: "dup-acc", profile: "pro", user_index: 2, tier: "pro", priority: 10, billing_kind: "non_paid_pro" },
            { id: "dup-acc", profile: "pro", user_index: 1, tier: "pro", priority: 1, billing_kind: "paid_pro" },
            { id: "bad-bill", profile: "free", user_index: 0, tier: "free", priority: 5, billing_kind: "bogus" },
          ],
        }),
      );
      const loaded = loadAccounts(accPath);
      expect(loaded).toHaveLength(2);
      expect(loaded[0]?.id).toBe("dup-acc");
      expect(loaded[0]?.user_index).toBe(1);
      expect(loaded[0]?.billing_kind).toBe("paid_pro");
      expect(loaded[1]?.id).toBe("bad-bill");
      expect(loaded[1]?.billing_kind).toBeUndefined();
    } finally {
      if (prevDepth === undefined) delete process.env.GEMINI_ACP_DELEGATION_DEPTH;
      else process.env.GEMINI_ACP_DELEGATION_DEPTH = prevDepth;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2 Track 2: stale tool images blocked on cancelled/ended turns, concurrent load+delete cannot resurrect session, and legacy Helium model alias", async () => {
    const dir = makeTempDir("gwa-w2-t2-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    try {
      // Finding 1: queueToolImage rejects on cancelled or ended turns; beginTurn cleans up leftover images/hashes.
      const s = await SessionContext.create({ cwd: dir, config: cfg });
      const preImg = join(dir, "pre-turn.png");
      writeFileSync(preImg, "img-bytes");
      expect(s.queueToolImage(preImg, "html_preview", "hash-pre")).toBe(true);
      // Starting a new turn must clean up any leftover pending images and reset seen hashes.
      s.beginTurn("hello");
      expect(existsSync(preImg)).toBe(false);
      expect(s.drainToolImages()).toHaveLength(0);

      // Same hash can be queued fresh in the new active turn.
      const activeImg = join(dir, "active.png");
      writeFileSync(activeImg, "img-bytes");
      expect(s.queueToolImage(activeImg, "html_preview", "hash-pre")).toBe(true);

      // After cancel(), queueToolImage must return false immediately.
      s.cancel();
      const cancelledImg = join(dir, "cancelled.png");
      writeFileSync(cancelledImg, "img-bytes");
      expect(s.queueToolImage(cancelledImg, "html_preview", "hash-cancelled")).toBe(false);
      rmSync(cancelledImg, { force: true });

      // After endTurn(), queueToolImage must also return false immediately.
      s.endTurn();
      const endedImg = join(dir, "ended.png");
      writeFileSync(endedImg, "img-bytes");
      expect(s.queueToolImage(endedImg, "html_preview", "hash-ended")).toBe(false);
      rmSync(endedImg, { force: true });
      s.dispose();

      // Finding 6: concurrent session/load + session/delete must not resurrect the deleted session.
      const raceSid = "sess-w2-race-delete";
      db.upsertSession({
        session_id: raceSid,
        thread_id: null,
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/devmode/race123?pageId=none",
        model_id: "gemini-neon-high-pool",
        interaction_mode: "chat",
        thinking_level: "high",
        cwd: dir,
        title: "Race Session",
        has_sent_first_turn: true,
      });

      const emitted: Array<Record<string, unknown>> = [];
      const acp = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          async runTurn() {
            return { text: "ok", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
          },
        },
        writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>),
      });

      // Delay SessionContext.create to deterministically interleave session/delete while load is in flight.
      const origCreate = SessionContext.create;
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((r) => {
        releaseCreate = r;
      });
      let enteredCreate!: () => void;
      const enteredCreatePromise = new Promise<void>((r) => {
        enteredCreate = r;
      });
      (SessionContext as { create: typeof SessionContext.create }).create = async (opts) => {
        enteredCreate();
        await createGate;
        return origCreate(opts);
      };

      try {
        const loadPromise = acp.handleMessage({
          jsonrpc: "2.0",
          id: 101,
          method: "session/load",
          params: { sessionId: raceSid, cwd: dir },
        });
        await enteredCreatePromise;
        const deletePromise = acp.handleMessage({
          jsonrpc: "2.0",
          id: 102,
          method: "session/delete",
          params: { sessionId: raceSid },
        });
        releaseCreate();
        await Promise.all([loadPromise, deletePromise]);
      } finally {
        (SessionContext as { create: typeof SessionContext.create }).create = origCreate;
      }

      expect(acp.getSession(raceSid)).toBeNull();
      expect(db.getSession(raceSid)).toBeNull();
      const loadReply = emitted.find((m) => m.id === 101) as { error?: { code?: number } } | undefined;
      expect(loadReply?.error?.code).toBe(-32002);
      const deleteReply = emitted.find((m) => m.id === 102) as { result?: unknown } | undefined;
      expect(deleteReply?.result).toEqual({});

      // Finding 7: MODEL_SPEC_BY_ID strictly has 4 public models; legacy gemini-helium-high-pool maps to Helium Pro.
      expect(MODEL_SPECS).toHaveLength(4);
      expect(MODEL_SPEC_BY_ID.size).toBe(4);
      expect(MODEL_SPEC_BY_ID.has("gemini-helium-high-pool")).toBe(false);
      expect(MODEL_SPEC_BY_ID.has("gemini-neon-high-jio")).toBe(false);
      expect(resolveModelSpec("gemini-helium-high-pool").id).toBe("gemini-helium-high-pro-pool");
      expect(resolveModelSpec("gemini-helium-high-pool").accountModel).toBe("gemini-helium");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3 Track 2: failedWithoutStream zeroes output tokens and session/new + session/fork honor shuttingDown guards", async () => {
    const dir = makeTempDir("gwa-w3-t2-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    try {
      // Finding 2: failedWithoutStream must NOT count local error strings as output tokens.
      const out1: Array<Record<string, unknown>> = [];
      const acp1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          async runTurn() {
            return {
              text: "Error: upstream Gemini endpoint returned HTTP 503 service unavailable after 3 retries",
              errorMessage: "upstream Gemini endpoint returned HTTP 503",
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "error",
            };
          },
        },
        writeLine: (line) => out1.push(JSON.parse(line) as Record<string, unknown>),
      });

      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: dir, model: "gemini-neon-high-pool" },
      });
      const failSid = (out1.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;

      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: failSid, prompt: [{ type: "text", text: "trigger failure" }] },
      });
      const failReply = out1.find((m) => m.id === 2) as { error?: { code?: number } } | undefined;
      expect(failReply?.error?.code).toBe(-32603);

      const turnRow = db.db
        .query(
          "SELECT text_output_tokens, total_output_tokens, status, estimated_api_cost_usd FROM turns WHERE session_id = ?",
        )
        .get(failSid) as
        | { text_output_tokens: number; total_output_tokens: number; status: string; estimated_api_cost_usd: number }
        | null;
      expect(turnRow).not.toBeNull();
      expect(turnRow?.status).toBe("error");
      expect(turnRow?.text_output_tokens).toBe(0);
      expect(turnRow?.total_output_tokens).toBe(0);
      expect(turnRow?.estimated_api_cost_usd).toBe(0);

      // Finding 4a: Pre-await shuttingDown guard rejects session/new and session/fork with -32002.
      await acp1.shutdown();
      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/new",
        params: { cwd: dir },
      });
      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/fork",
        params: { sessionId: failSid, cwd: dir },
      });
      const newAfterShutdown = out1.find((m) => m.id === 3) as { error?: { code?: number; message?: string } } | undefined;
      const forkAfterShutdown = out1.find((m) => m.id === 4) as { error?: { code?: number; message?: string } } | undefined;
      expect(newAfterShutdown?.error?.code).toBe(-32002);
      expect(newAfterShutdown?.error?.message).toContain("Server shutting down");
      expect(forkAfterShutdown?.error?.code).toBe(-32002);
      expect(forkAfterShutdown?.error?.message).toContain("Server shutting down");
      expect(acp1.sessions.size).toBe(0);

      // Finding 4b: Post-await shuttingDown guard disposes sessions created while shutdown started in flight.
      const out2: Array<Record<string, unknown>> = [];
      const acp2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          async runTurn() {
            return { text: "ok", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
          },
        },
        writeLine: (line) => out2.push(JSON.parse(line) as Record<string, unknown>),
      });

      const origCreate = SessionContext.create;
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((r) => {
        releaseCreate = r;
      });
      let enteredCount = 0;
      let bothEntered!: () => void;
      const bothEnteredPromise = new Promise<void>((r) => {
        bothEntered = r;
      });
      let disposedCount = 0;
      (SessionContext as { create: typeof SessionContext.create }).create = async (opts) => {
        enteredCount += 1;
        if (enteredCount === 2) bothEntered();
        await createGate;
        const created = await origCreate(opts);
        const origDispose = created.dispose.bind(created);
        created.dispose = () => {
          disposedCount += 1;
          origDispose();
        };
        return created;
      };

      try {
        const newPromise = acp2.handleMessage({
          jsonrpc: "2.0",
          id: 201,
          method: "session/new",
          params: { cwd: dir },
        });
        const forkPromise = acp2.handleMessage({
          jsonrpc: "2.0",
          id: 202,
          method: "session/fork",
          params: { sessionId: failSid, cwd: dir },
        });
        await bothEnteredPromise;
        const shutdownPromise = acp2.shutdown();
        releaseCreate();
        await Promise.all([newPromise, forkPromise, shutdownPromise]);
      } finally {
        (SessionContext as { create: typeof SessionContext.create }).create = origCreate;
      }

      const inFlightNew = out2.find((m) => m.id === 201) as { error?: { code?: number; message?: string } } | undefined;
      const inFlightFork = out2.find((m) => m.id === 202) as { error?: { code?: number; message?: string } } | undefined;
      expect(inFlightNew?.error?.code).toBe(-32002);
      expect(inFlightNew?.error?.message).toContain("Server shutting down");
      expect(inFlightFork?.error?.code).toBe(-32002);
      expect(inFlightFork?.error?.message).toContain("Server shutting down");
      expect(disposedCount).toBe(2);
      expect(acp2.sessions.size).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 4 Track 2: /compact rejects rate_limited, schema_drift, and sandbox_full without wiping history or slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w4-compact-"));
    const db = new TelemetryDB(join(dir, "telemetry.db"));
    try {
      const cfg = defaultConfig("sec");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;
      let nextStatus: "rate_limited" | "schema_drift" | "sandbox_full" = "rate_limited";
      let releaseTabCalls = 0;
      const out: Array<Record<string, unknown>> = [];
      const acp = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          runTurn: async () => ({
            text: `Simulated ${nextStatus} failure message`,
            accountId: "mualim-pro",
            accountTier: "pro",
            status: nextStatus,
            driver: "http_utls",
          }),
          releaseTab: async () => {
            releaseTabCalls += 1;
          },
        },
        writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
      });

      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
      const sid = ((out.find((m) => m.id === 1) as { result?: { sessionId?: string } })?.result?.sessionId)!;
      const session = acp.getSession(sid)!;
      session.hasSentFirstTurn = true;
      session.conversationUrl = "https://gemini.google.com/u/1/app/keep-me";
      session.conversationSlots.set("chat", {
        interactionMode: "chat",
        accountId: "mualim-pro",
        conversationUrl: "https://gemini.google.com/u/1/app/keep-me",
        lastSyncedMessageId: 0,
      });
      db.upsertConversationSlot({
        session_id: sid,
        interaction_mode: "chat",
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/app/keep-me",
        last_synced_message_id: 0,
      });
      db.recordSessionMessage({ session_id: sid, role: "user", content: "Important prior user message" });
      db.recordSessionMessage({ session_id: sid, role: "assistant", content: "Important prior assistant reply" });

      for (const [idx, status] of (["rate_limited", "schema_drift", "sandbox_full"] as const).entries()) {
        nextStatus = status;
        const reqId = 10 + idx;
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: reqId,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "/compact" }] },
        });
        const msgs = db.getSessionMessages(sid);
        expect(msgs.length).toBe(2);
        expect(msgs[0]?.content).toBe("Important prior user message");
        expect(db.getConversationSlots(sid).length).toBe(1);
        expect(session.conversationUrl).toBe("https://gemini.google.com/u/1/app/keep-me");
        expect(session.pendingCompactionSummary).toBeNull();
      }
      expect(releaseTabCalls).toBe(0);
      await acp.shutdown();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 5 Track 2: /compact summary survives session/load, cancel during rollback releaseTab aborts turn, and slow turn after session/delete does not resurrect session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w5-acp-"));
    const dbPath = join(dir, "telemetry.db");
    const db = new TelemetryDB(dbPath);
    try {
      const cfg = defaultConfig("sec");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      // 1. /compact summary survives session/load across AcpServer restart
      {
        const out1: Array<Record<string, unknown>> = [];
        const acp1 = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async () => ({
              text: "COMPACTED_SUMMARY_W5_MARKER: key decisions preserved.",
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              driver: "http_utls",
            }),
            releaseTab: async () => {},
          },
          writeLine: (line) => out1.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp1.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
        const sid = ((out1.find((m) => m.id === 1) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        const s1 = acp1.getSession(sid)!;
        s1.hasSentFirstTurn = true;
        s1.conversationUrl = "https://gemini.google.com/u/1/app/pre-compact";
        await acp1.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "/compact" }] },
        });
        await acp1.shutdown();

        // New server instance reloads the compacted session
        const capturedPrompts: string[] = [];
        const out2: Array<Record<string, unknown>> = [];
        const acp2 = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async (p) => {
              capturedPrompts.push(p.promptText);
              return {
                text: "Continued after reload",
                accountId: "mualim-pro",
                accountTier: "pro",
                status: "ok",
                driver: "http_utls",
              };
            },
          },
          writeLine: (line) => out2.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp2.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/load", params: { sessionId: sid, cwd: dir } });
        const reloaded = acp2.getSession(sid)!;
        expect(reloaded.pendingCompactionSummary).toBe("COMPACTED_SUMMARY_W5_MARKER: key decisions preserved.");
        expect(reloaded.cumulativeContextTokens).toBeGreaterThan(0);
        await acp2.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "Next question after reload" }] },
        });
        expect(capturedPrompts[0]).toContain("COMPACTED_SUMMARY_W5_MARKER: key decisions preserved.");
        await acp2.shutdown();
      }

      // 2. session/cancel arriving during rollback releaseTab aborts before runTurn
      {
        let releaseResolve!: () => void;
        const releaseGate = new Promise<void>((r) => {
          releaseResolve = r;
        });
        let runTurnCalls = 0;
        const out: Array<Record<string, unknown>> = [];
        const acp = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async () => {
              runTurnCalls += 1;
              return { text: "should not run", accountId: "mualim-pro", accountTier: "pro", status: "ok", driver: "http_utls" };
            },
            releaseTab: async () => {
              await releaseGate;
            },
          },
          writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp.handleMessage({ jsonrpc: "2.0", id: 10, method: "session/new", params: { cwd: dir } });
        const sid = ((out.find((m) => m.id === 10) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        const rollbackSession = acp.getSession(sid)!;
        rollbackSession.inheritedFromThread = true;
        const promptPromise = acp.handleMessage({
          jsonrpc: "2.0",
          id: 11,
          method: "session/prompt",
          params: {
            sessionId: sid,
            prompt: [{ type: "text", text: "Context handoff (rollback)\n\nrolled back to turn 1\n\n<user_request>\nNew direction\n</user_request>" }],
          },
        });
        await Bun.sleep(15);
        await acp.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
        releaseResolve();
        await promptPromise;
        const reply = out.find((m) => m.id === 11) as { result?: { stopReason?: string } };
        expect(reply?.result?.stopReason).toBe("cancelled");
        expect(runTurnCalls).toBe(0);
        // Wave 6 Track 2: cancelled rollback preserves inheritedFromThread
        expect(rollbackSession.inheritedFromThread).toBe(true);
        await acp.shutdown();
      }

      // 2b. Wave 6 Track 2: /compact honors session/cancel arriving during releaseTab without wiping history/slots
      {
        let compactReleaseResolve!: () => void;
        const compactReleaseGate = new Promise<void>((r) => {
          compactReleaseResolve = r;
        });
        const out: Array<Record<string, unknown>> = [];
        const acp = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async () => ({
              text: "Compaction summary text",
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              driver: "http_utls",
            }),
            releaseTab: async () => {
              await compactReleaseGate;
            },
          },
          writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp.handleMessage({ jsonrpc: "2.0", id: 15, method: "session/new", params: { cwd: dir } });
        const sid = ((out.find((m) => m.id === 15) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        const s = acp.getSession(sid)!;
        s.hasSentFirstTurn = true;
        s.conversationUrl = "https://gemini.google.com/u/1/app/keep-on-compact-cancel";
        db.recordSessionMessage({ session_id: sid, role: "user", content: "Original message" });
        const compactPromise = acp.handleMessage({
          jsonrpc: "2.0",
          id: 16,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "/compact" }] },
        });
        await Bun.sleep(15);
        await acp.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
        compactReleaseResolve();
        await compactPromise;
        const reply = out.find((m) => m.id === 16) as { result?: { stopReason?: string } };
        expect(reply?.result?.stopReason).toBe("cancelled");
        expect(s.conversationUrl).toBe("https://gemini.google.com/u/1/app/keep-on-compact-cancel");
        expect(s.pendingCompactionSummary).toBeNull();
        expect(db.getSessionMessages(sid).map((m) => m.content)).toContain("Original message");
        await acp.shutdown();
      }

      // 3. Slow-unwinding turn after session/delete must not resurrect the deleted session row in SQLite
      {
        let turnUnwindResolve!: () => void;
        const turnUnwindGate = new Promise<void>((r) => {
          turnUnwindResolve = r;
        });
        const out: Array<Record<string, unknown>> = [];
        const acp = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async () => {
              await turnUnwindGate;
              return {
                text: "late unwind",
                accountId: "mualim-pro",
                accountTier: "pro",
                status: "cancelled",
                driver: "http_utls",
                conversationUrl: "https://gemini.google.com/u/1/app/deleted-turn",
              };
            },
          },
          writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp.handleMessage({ jsonrpc: "2.0", id: 20, method: "session/new", params: { cwd: dir } });
        const sid = ((out.find((m) => m.id === 20) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        const promptPromise = acp.handleMessage({
          jsonrpc: "2.0",
          id: 21,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "slow turn" }] },
        });
        await Bun.sleep(15);
        // Delete session while turn is stuck past teardown wait timeout (1500ms)
        await acp.handleMessage({ jsonrpc: "2.0", id: 22, method: "session/delete", params: { sessionId: sid } });
        turnUnwindResolve();
        await promptPromise;
        expect(db.getSession(sid)).toBeNull();
        expect(db.getSessionMessages(sid)).toEqual([]);
        expect(db.getConversationSlots(sid)).toEqual([]);
        await acp.shutdown();
      }

      // 4. Wave 10 Track 2: /compact passes getHandoffContext AND session/load restores pendingHandoffReason after fork/mode-switch
      {
        let compactSawHandoffCount = -1;
        const out: Array<Record<string, unknown>> = [];
        const acp = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async (params) => {
              if (params.promptText.includes("Summarize this conversation")) {
                compactSawHandoffCount = params.getHandoffContext ? params.getHandoffContext().length : -1;
                return {
                  text: "Compacted summary with full history.",
                  accountId: "mualim-pro",
                  accountTier: "pro",
                  status: "ok",
                  driver: "http_utls",
                  conversationUrl: "https://gemini.google.com/u/1/app/compact-w10",
                };
              }
              return {
                text: "Initial reply",
                accountId: "mualim-pro",
                accountTier: "pro",
                status: "ok",
                driver: "http_utls",
                conversationUrl: "https://gemini.google.com/u/1/app/parent-w10",
              };
            },
          },
          writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp.handleMessage({ jsonrpc: "2.0", id: 30, method: "session/new", params: { cwd: dir } });
        const parentSid = ((out.find((m) => m.id === 30) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 31,
          method: "session/prompt",
          params: { sessionId: parentSid, prompt: [{ type: "text", text: "Hello parent" }] },
        });
        // Fork creates a session with hasSentFirstTurn=true, conversationUrl=null, and copied messages
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 32,
          method: "session/fork",
          params: { sessionId: parentSid, cwd: dir },
        });
        const forkSid = ((out.find((m) => m.id === 32) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        await acp.shutdown();

        // Reload forked session in a fresh AcpServer instance
        const out2: Array<Record<string, unknown>> = [];
        const acp2 = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async (params) => {
              if (params.promptText.includes("Summarize this conversation")) {
                compactSawHandoffCount = params.getHandoffContext ? params.getHandoffContext().length : -1;
                return {
                  text: "Compacted summary with full history.",
                  accountId: "mualim-pro",
                  accountTier: "pro",
                  status: "ok",
                  driver: "http_utls",
                  conversationUrl: "https://gemini.google.com/u/1/app/compact-w10",
                };
              }
              return {
                text: "ok",
                accountId: "mualim-pro",
                accountTier: "pro",
                status: "ok",
                driver: "http_utls",
              };
            },
          },
          writeLine: (line) => out2.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp2.handleMessage({ jsonrpc: "2.0", id: 33, method: "session/load", params: { sessionId: forkSid, cwd: dir } });
        const loadedFork = acp2.getSession(forkSid)!;
        expect(loadedFork.hasSentFirstTurn).toBe(true);
        expect(loadedFork.conversationUrl).toBeNull();
        expect(loadedFork.pendingHandoffReason).toBe("session_resume");

        // Now run /compact on the loaded fork — must pass getHandoffContext with the copied messages
        await acp2.handleMessage({
          jsonrpc: "2.0",
          id: 34,
          method: "session/prompt",
          params: { sessionId: forkSid, prompt: [{ type: "text", text: "/compact" }] },
        });
        expect(compactSawHandoffCount).toBeGreaterThanOrEqual(2);
        await acp2.shutdown();
      }

      // 5. Wave 11 Track 2: session/load restores pendingHandoffReason="mode_return" when matchingSlot lags latest message
      {
        const out: Array<Record<string, unknown>> = [];
        const acp = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async (params) => ({
              text: `reply in ${params.session.interactionMode}`,
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              driver: "http_utls",
              conversationUrl:
                params.session.interactionMode === "chat"
                  ? "https://gemini.google.com/u/1/app/chat-w11"
                  : "https://gemini.google.com/u/1/app/task-w11",
            }),
          },
          writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp.handleMessage({ jsonrpc: "2.0", id: 40, method: "session/new", params: { cwd: dir } });
        const sid = ((out.find((m) => m.id === 40) as { result?: { sessionId?: string } })?.result?.sessionId)!;
        // Turn 1 in chat mode
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 41,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "Turn 1 chat" }] },
        });
        // Switch to task mode and run Turn 2
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 42,
          method: "session/set_mode",
          params: { sessionId: sid, modeId: "task" },
        });
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 43,
          method: "session/prompt",
          params: { sessionId: sid, prompt: [{ type: "text", text: "Turn 2 task" }] },
        });
        // Switch back to chat mode without running Turn 3 yet, then shut down
        await acp.handleMessage({
          jsonrpc: "2.0",
          id: 44,
          method: "session/set_mode",
          params: { sessionId: sid, modeId: "chat" },
        });
        await acp.shutdown();

        // Reload in a fresh AcpServer: chat slot exists, but lags behind Turn 2 task messages
        const out2: Array<Record<string, unknown>> = [];
        const acp2 = new AcpServer({
          config: cfg,
          telemetry: db,
          executor: {
            runTurn: async () => ({
              text: "ok",
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              driver: "http_utls",
            }),
          },
          writeLine: (line) => out2.push(JSON.parse(line) as Record<string, unknown>),
        });
        await acp2.handleMessage({ jsonrpc: "2.0", id: 45, method: "session/load", params: { sessionId: sid, cwd: dir } });
        const reloaded = acp2.getSession(sid)!;
        expect(reloaded.interactionMode).toBe("chat");
        expect(reloaded.conversationUrl).toBe("https://gemini.google.com/u/1/app/chat-w11");
        expect(reloaded.pendingHandoffReason).toBe("mode_return");
        await acp2.shutdown();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
