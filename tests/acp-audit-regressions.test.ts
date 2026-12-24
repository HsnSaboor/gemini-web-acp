import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContextHandoffBlock, isRollbackOrRewindHandoff, parseInboundHandoff } from "../src/acp/handoff.ts";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { matchReferencedSkills, type DiscoveredSkill } from "../src/acp/skills.ts";
import { extractPromptPayload } from "../src/acp/types.ts";
import { defaultConfig, loadAccounts, loadConfig } from "../src/config.ts";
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

      // Simulate restart into pinned model (mualim-pro) on same thread -> does NOT keep alsaboor1-pro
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
        params: { cwd: dir, threadId: "thr-inherit-1", model: "gemini-neon-high-jio" },
      });
      const sid3 = (out3.find((m) => m.id === 20)!.result as { sessionId: string }).sessionId;
      const s3 = acp3.getSession(sid3)!;
      expect(s3.assignedAccountId).toBe("mualim-pro");
      expect(s3.pendingModeHandoff).toEqual({ fromMode: "task", toMode: "chat" });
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
        params: { cwd: dir, threadId: "thr-inherit-1", model: "gemini-neon-high-jio" },
      });
      const sid4 = (out4.find((m) => m.id === 30)!.result as { sessionId: string }).sessionId;
      const s4 = acp4.getSession(sid4)!;
      expect(s4.assignedAccountId).toBe("mualim-pro");
      expect(s4.pendingHandoffReason).toBe("session_resume");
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

      // Set title, then clear it with "" -> SQLite must store null
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/set_title", params: { sessionId: sid, title: "Initial Title" } });
      expect(db.getSession(sid)?.title).toBe("Initial Title");
      await acp.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/set_title", params: { sessionId: sid, title: "" } });
      expect(db.getSession(sid)?.title).toBeNull();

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
});
