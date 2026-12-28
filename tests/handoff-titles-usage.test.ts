import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContextHandoffBlock,
  deriveSessionTitle,
  isMeaningfulGeminiTitle,
  parseInboundHandoff,
} from "../src/acp/handoff.ts";
import { AcpServer, type PromptExecutor, type PromptTurnResult } from "../src/acp/server.ts";
import { SessionContext } from "../src/acp/session.ts";
import { defaultConfig, loadConfig } from "../src/config.ts";
import {
  extForMime,
  isImageExt,
  isSafeArtifactExt,
  mimeForFile,
  parseContentDispositionFilename,
  resolveArtifactFilename,
} from "../src/mime-utils.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "gwa-handoff-test-"));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("T3 Code ACP integration: titles, usage, handoffs, and modal recovery", () => {
  test("parseInboundHandoff and deriveSessionTitle strip T3 wrappers, attachments, and handoff preambles", () => {
    const t3Handoff = `Context handoff (full_thread_summary):
We were debugging the SQLite pool failover logic in src/browser/pool.ts.

User message:
<t3_code_instructions>Some huge system instructions</t3_code_instructions>
go okay please fix the token usage dashboard [Image: image.png; ref=image_123] and session titles`;

    const parsed = parseInboundHandoff(t3Handoff);
    expect(parsed.hasHandoff).toBe(true);
    expect(parsed.handoffKind).toBe("full_thread_summary");
    expect(parsed.handoffBody).toContain("SQLite pool failover");
    expect(parsed.userMessage).toContain("fix the token usage dashboard");

    const title = deriveSessionTitle(t3Handoff);
    expect(title).not.toBeNull();
    expect(title!).not.toContain("Context handoff");
    expect(title!).not.toContain("t3_code_instructions");
    expect(title!).not.toContain("Image:");
    expect(title!.startsWith("Fix the token usage dashboard")).toBe(true);
    expect(title!.length).toBeLessThanOrEqual(60);

    expect(isMeaningfulGeminiTitle("Gemini")).toBe(false);
    expect(isMeaningfulGeminiTitle("New chat")).toBe(false);
    expect(isMeaningfulGeminiTitle("Developer Mode")).toBe(false);
    expect(isMeaningfulGeminiTitle("Fix T3 Code ACP Titles & Usage")).toBe(true);

    // Real T3 Code prompt wrapping: <t3_code_instructions> + <user_request>.
    const t3Wrapped = `<t3_code_instructions>\n<any>\n</t3_code_instructions>\n\n<user_request>\ncontinue as we faced same timeout again also we will not fork t3code\n</user_request>\n\n<runtime_info>You are running in T3 Code</runtime_info>`;
    const cleanTitle = deriveSessionTitle(t3Wrapped);
    expect(cleanTitle).not.toBeNull();
    expect(cleanTitle!).not.toContain("<user_request>");
    expect(cleanTitle!).not.toContain("t3_code_instructions");
    expect(cleanTitle!.startsWith("Continue as we faced same timeout")).toBe(true);
  });

  test("SessionContext chat <-> task mode switch clears conversationUrl for a fresh Chat/Task handoff", async () => {
    const dir = makeTempDir();
    const cfg = defaultConfig();
    const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
    session.hasSentFirstTurn = true;
    session.conversationUrl = "https://gemini.google.com/u/1/devmode/abcdef1234567890?pageId=none";
    session.setMode("task");
    expect(session.interactionMode).toBe("task");
    expect(session.conversationUrl).toBeNull();
    expect(session.consumePendingModeHandoff()).toEqual({ fromMode: "chat", toMode: "task" });
    session.dispose();
  });

  test("AcpServer emits session_info_update, locks client titles, returns ACP v2 usage + _meta, serves /handoff, and replays history on session/load", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const emitted: Array<Record<string, unknown>> = [];

    let turnNum = 0;
    const executor: PromptExecutor = {
      async runTurn(params): Promise<PromptTurnResult> {
        turnNum += 1;
        const reply = turnNum === 1 ? "Fixed session titles in server.ts." : "Also verified token usage.";
        params.onChunk(reply);
        return {
          text: reply,
          accountId: "acc-1",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/abcdef1234567890?pageId=none",
          conversationTitle: turnNum === 1 ? "ACP Session Titles Fix" : "Overwritten Gemini Title",
        };
      },
    };

    const server = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>),
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
    const newRes = emitted.find((m) => m.id === 1)?.result as { sessionId: string };
    const sid = newRes.sessionId;
    expect(sid).toBeTruthy();

    // Turn 1: should derive immediate title, then upgrade to Gemini's meaningful title,
    // emit ACP v2 usage + _meta.usage + usage_update with cost, and persist messages.
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: {
        sessionId: sid,
        prompt: [{ type: "text", text: "please fix session titles and token usage in t3code" }],
      },
    });

    const infoUpdates = emitted.filter(
      (m) => m.method === "session/update" && (m.params as any)?.update?.sessionUpdate === "session_info_update",
    );
    // Turn 1 must NOT emit a truncated first-prompt session_info_update before Gemini
    // generates its real title; only the meaningful Gemini title is emitted.
    expect(infoUpdates.length).toBe(1);
    expect((infoUpdates.at(-1)?.params as any).update.title).toBe("ACP Session Titles Fix");

    const promptRes = emitted.find((m) => m.id === 2)?.result as any;
    expect(promptRes.stopReason).toBe("end_turn");
    expect(promptRes.usage.inputTokens).toBeGreaterThan(0);
    expect(promptRes.usage.outputTokens).toBeGreaterThan(0);
    expect(promptRes.usage.totalTokens).toBe(promptRes.usage.inputTokens + promptRes.usage.outputTokens);
    expect(promptRes.usage.cachedReadTokens).toBeUndefined();
    expect(promptRes.usage.cachedWriteTokens).toBeUndefined();
    expect(promptRes._meta?.usage?.totalTokens).toBe(promptRes.usage.totalTokens);

    const usageUpdates = emitted.filter(
      (m) => m.method === "session/update" && (m.params as any)?.update?.sessionUpdate === "usage_update",
    );
    expect(usageUpdates.length).toBeGreaterThanOrEqual(1);
    expect((usageUpdates.at(-1)?.params as any).update.cost).toEqual({ amount: 0, currency: "USD" });

    // Lock title explicitly via session/set_title; Turn 2 must NOT overwrite it.
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_title",
      params: { sessionId: sid, title: "My Custom Locked Title" },
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "verify token usage now" }] },
    });
    expect(server.getSession(sid)?.title).toBe("My Custom Locked Title");

    // /handoff should return a structured <context_handoff> block with recorded turns.
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "/handoff" }] },
    });
    const handoffChunks = emitted
      .filter((m) => m.method === "session/update" && (m.params as any)?.update?.sessionUpdate === "agent_message_chunk")
      .map((m) => String((m.params as any).update.content?.text ?? ""));
    expect(handoffChunks.some((t) => t.includes("<context_handoff reason=\"manual\"") && t.includes("Fixed session titles"))).toBe(true);

    // Reload session in a fresh AcpServer instance -> session/load must replay history + title!
    const emitted2: Array<Record<string, unknown>> = [];
    const server2 = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => emitted2.push(JSON.parse(line) as Record<string, unknown>),
    });
    await server2.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "session/load",
      params: { sessionId: sid, cwd: dir },
    });
    const replayedTypes = emitted2
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as any)?.update?.sessionUpdate);
    expect(replayedTypes).toContain("session_info_update");
    expect(replayedTypes).toContain("user_message_chunk");
    expect(replayedTypes).toContain("agent_message_chunk");
    expect(replayedTypes).toContain("usage_update");

    db.close();
  });

  test("session/fork copies conversation history for independent Gemini chat handoff and keeps ACP fork context", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const emitted: Array<Record<string, unknown>> = [];
    let seenForkHistory: number = 0;
    const executor: PromptExecutor = {
      async runTurn(params): Promise<PromptTurnResult> {
        if (params.promptText.includes("fork prompt")) {
          seenForkHistory = params.getHandoffContext?.().length ?? 0;
        }
        params.onThought?.("Inspecting files...");
        params.onChunk("OK");
        return { text: "OK", accountId: "acc-1", accountTier: "pro", status: "ok" };
      },
    };
    const server = new AcpServer({ config: cfg, telemetry: db, executor, writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>) });
    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
    const sid = (emitted.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;
    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: sid, prompt: [{ type: "text", text: "first turn" }] } });
    await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/fork", params: { sessionId: sid, cwd: dir } });
    const forkRes = emitted.find((m) => m.id === 3)?.result as { sessionId: string };
    expect(forkRes.sessionId).toBeTruthy();
    expect(forkRes.sessionId).not.toBe(sid);
    await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: forkRes.sessionId, prompt: [{ type: "text", text: "fork prompt" }] } });
    expect(seenForkHistory).toBeGreaterThanOrEqual(2);
    db.close();
  });

  test("Task mode rejects thinking changes, hides thinking, and reloads with locked title", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    const emitted: Array<Record<string, unknown>> = [];
    const executor: PromptExecutor = {
      async runTurn(params): Promise<PromptTurnResult> {
        params.onChunk("Done in task mode");
        return {
          text: "Done in task mode",
          accountId: "acc-1",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/1122334455667788?pageId=none",
          conversationTitle: "Should Not Overwrite Reloaded Title",
        };
      },
    };
    const server = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>),
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, model: "gemini-task-pro-pool" } });
    const sid = (emitted.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;
    expect(server.getSession(sid)?.interactionMode).toBe("task");

    // Task mode must not accept thinking changes and must not expose a thinking option.
    expect(server.getSession(sid)?.toConfigOptions().some((o) => o.id === "thinking")).toBe(false);
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "thinking", value: "low" },
    });
    const errorResp = emitted.find((m) => m.id === 2) as { error?: { code?: number; message?: string } } | undefined;
    expect(errorResp?.error?.code).toBe(-32602);
    expect(server.getSession(sid)?.thinkingLevel).toBe("high");
    expect(db.getSession(sid)?.thinking_level).toBe("high");
    expect(db.getSession(sid)?.interaction_mode).toBe("task");

    // Set explicit title, close, and reload in a fresh AcpServer
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_title",
      params: { sessionId: sid, title: "Task Mode Locked Title" },
    });
    await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId: sid } });

    const emitted2: Array<Record<string, unknown>> = [];
    const server2 = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => emitted2.push(JSON.parse(line) as Record<string, unknown>),
    });
    await server2.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/resume", params: { sessionId: sid, cwd: dir } });
    const resumed = server2.getSession(sid)!;
    expect(resumed.interactionMode).toBe("task");
    expect(resumed.thinkingLevel).toBe("high");
    expect(resumed.titleLockedByClient).toBe(true);

    // Subsequent prompt must NOT overwrite the reloaded title with Gemini's conversationTitle
    await server2.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "follow up" }] },
    });
    expect(server2.getSession(sid)?.title).toBe("Task Mode Locked Title");
    db.close();
  });

  test("Wave 2 Track 2: session/load across mode change resolves target-mode URL & handoff; rollback clears handoff state, context tokens, and session_messages", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const chatSid = "sess-w2-mode-load";
    db.upsertSession({
      session_id: chatSid,
      thread_id: null,
      account_id: "mualim-pro",
      conversation_url: "https://gemini.google.com/u/1/devmode/chat-only-url?pageId=none",
      model_id: "gemini-neon-high-pool",
      interaction_mode: "chat",
      thinking_level: "high",
      cwd: dir,
      title: "Chat Saved Session",
      has_sent_first_turn: true,
    });
    db.recordSessionMessage({
      session_id: chatSid,
      role: "user",
      content: "pre-rollback question",
      model_id: "gemini-neon-high-pool",
      account_id: "mualim-pro",
      interaction_mode: "chat",
    });
    db.recordSessionMessage({
      session_id: chatSid,
      role: "assistant",
      content: "pre-rollback answer",
      model_id: "gemini-neon-high-pool",
      account_id: "mualim-pro",
      interaction_mode: "chat",
    });

    const seenOnRollback: {
      pendingModeHandoff: unknown;
      pendingHandoffReason: unknown;
      cumulativeContextTokens: number;
      historyLen: number;
      conversationUrl: string | null;
    } = {
      pendingModeHandoff: "unset",
      pendingHandoffReason: "unset",
      cumulativeContextTokens: -1,
      historyLen: -1,
      conversationUrl: "unset",
    };

    const server = new AcpServer({
      config: cfg,
      telemetry: db,
      executor: {
        async runTurn({ session, getHandoffContext, onChunk }) {
          seenOnRollback.pendingModeHandoff = session.pendingModeHandoff;
          seenOnRollback.pendingHandoffReason = session.pendingHandoffReason;
          seenOnRollback.cumulativeContextTokens = session.cumulativeContextTokens;
          seenOnRollback.historyLen = getHandoffContext?.().length ?? 0;
          seenOnRollback.conversationUrl = session.conversationUrl;
          onChunk("Fresh post-rollback reply");
          return {
            text: "Fresh post-rollback reply",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "ok",
            conversationUrl: "https://gemini.google.com/u/1/devmode/post-rollback-url?pageId=none",
          };
        },
      },
      writeLine: () => {},
    });

    // Finding 2: Loading a saved chat session with a task model must NOT keep the chat URL and must set pendingModeHandoff.
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "session/resume",
      params: { sessionId: chatSid, cwd: dir, model: "gemini-task-pro-pool" },
    });
    const resumed = server.getSession(chatSid)!;
    expect(resumed.interactionMode).toBe("task");
    expect(resumed.conversationUrl).toBeNull();
    expect(resumed.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });
    expect(resumed.getSlot("mualim-pro", "chat")?.conversationUrl).toBe(
      "https://gemini.google.com/u/1/devmode/chat-only-url?pageId=none",
    );

    // Also verify when a target-mode slot DOES exist, session/load resolves it AND still sets pendingModeHandoff
    // so any turns executed in the prior mode after the target slot's watermark are handed off.
    const bothSid = "sess-w2-both-slots";
    db.upsertSession({
      session_id: bothSid,
      thread_id: null,
      account_id: "mualim-pro",
      conversation_url: "https://gemini.google.com/u/1/devmode/chat-slot-url?pageId=none",
      model_id: "gemini-neon-high-pool",
      interaction_mode: "chat",
      thinking_level: "high",
      cwd: dir,
      title: "Both Slots",
      has_sent_first_turn: true,
    });
    db.upsertConversationSlot({
      session_id: bothSid,
      account_id: "mualim-pro",
      interaction_mode: "chat",
      conversation_url: "https://gemini.google.com/u/1/devmode/chat-slot-url?pageId=none",
      last_synced_message_id: 1,
    });
    db.upsertConversationSlot({
      session_id: bothSid,
      account_id: "mualim-pro",
      interaction_mode: "task",
      conversation_url: "https://gemini.google.com/u/1/devmode/task-slot-url?pageId=none",
      last_synced_message_id: 1,
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId: bothSid, cwd: dir, model: "gemini-task-pro-pool" },
    });
    const bothLoaded = server.getSession(bothSid)!;
    expect(bothLoaded.interactionMode).toBe("task");
    expect(bothLoaded.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/task-slot-url?pageId=none");
    expect(bothLoaded.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });

    // Finding 3: Rollback/rewind handoff clears pendingModeHandoff, pendingHandoffReason, cumulativeContextTokens, and session_messages.
    resumed.pendingHandoffReason = "account_failover";
    resumed.cumulativeContextTokens = 12345;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: chatSid,
        prompt: [
          {
            type: "text",
            text: "Context handoff (checkpoint_rollback):\nRolled back to earlier turn.\n\nUser message:\nStart fresh from here",
          },
        ],
      },
    });
    expect(seenOnRollback.pendingModeHandoff).toBeNull();
    expect(seenOnRollback.pendingHandoffReason).toBeNull();
    expect(seenOnRollback.cumulativeContextTokens).toBe(0);
    expect(seenOnRollback.historyLen).toBe(0);
    expect(seenOnRollback.conversationUrl).toBeNull();
    // Only the new post-rollback messages should exist in session_messages now.
    const postMsgs = db.getSessionMessages(chatSid, 100);
    expect(postMsgs.some((m) => m.content.includes("pre-rollback"))).toBe(false);
    expect(postMsgs.some((m) => m.content.includes("Start fresh from here"))).toBe(true);

    db.close();
  });

  test("Wave 3 Track 2: rollback releases driver tab + clears pendingCompactionSummary, and cross-mode resume/inheritThreadState sets pendingModeHandoff even with existing target slot", async () => {
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    const dir = mkdtempSync(join(tmpdir(), "gwa-w3-t2-handoff-"));

    try {
      const events: string[] = [];
      let seenPromptText = "";
      let seenCompactionSummary: string | null = "unset";
      const out: Array<Record<string, unknown>> = [];

      const server = new AcpServer({
        config: cfg,
        telemetry: db,
        executor: {
          async releaseTab(session) {
            events.push(`releaseTab:${session.sessionId}`);
          },
          async runTurn({ session, promptText, onChunk }) {
            events.push(`runTurn:${session.sessionId}`);
            seenPromptText = promptText;
            seenCompactionSummary = session.pendingCompactionSummary;
            onChunk("Post-rollback fresh reply");
            return {
              text: "Post-rollback fresh reply",
              accountId: "mualim-pro",
              accountTier: "pro",
              status: "ok",
              conversationUrl: "https://gemini.google.com/u/1/devmode/w3-fresh?pageId=none",
            };
          },
        },
        writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
      });

      // 1. Rollback on active session must call releaseTab and consume pendingCompactionSummary.
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: dir, model: "gemini-neon-high-pool" },
      });
      const activeSid = (out.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;
      const activeSession = server.getSession(activeSid)!;
      activeSession.resetForCompaction("STALE_FUTURE_COMPACTION_SUMMARY");
      expect(activeSession.pendingCompactionSummary).toBe("STALE_FUTURE_COMPACTION_SUMMARY");

      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: {
          sessionId: activeSid,
          prompt: [
            {
              type: "text",
              text: "Context handoff (checkpoint_rollback):\nRewound to checkpoint 1.\n\nUser message:\nContinue cleanly",
            },
          ],
        },
      });
      expect(events).toEqual([`releaseTab:${activeSid}`, `runTurn:${activeSid}`]);
      expect(seenCompactionSummary).toBeNull();
      expect(activeSession.pendingCompactionSummary).toBeNull();
      expect(seenPromptText).not.toContain("STALE_FUTURE_COMPACTION_SUMMARY");
      expect(seenPromptText).not.toContain("[Compacted conversation context");

      // 2. Cross-mode session/resume with an existing target-mode slot must still set pendingModeHandoff.
      const resumeSid = "sess-w3-resume-both-slots";
      db.upsertSession({
        session_id: resumeSid,
        thread_id: null,
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/devmode/chat-slot?pageId=none",
        model_id: "gemini-neon-high-pool",
        interaction_mode: "chat",
        thinking_level: "high",
        cwd: dir,
        title: "Resume Both Slots",
        has_sent_first_turn: true,
      });
      db.upsertConversationSlot({
        session_id: resumeSid,
        account_id: "mualim-pro",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/u/1/devmode/chat-slot?pageId=none",
        last_synced_message_id: 2,
      });
      db.upsertConversationSlot({
        session_id: resumeSid,
        account_id: "mualim-pro",
        interaction_mode: "task",
        conversation_url: "https://gemini.google.com/u/1/devmode/task-slot?pageId=none",
        last_synced_message_id: 1,
      });
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/resume",
        params: { sessionId: resumeSid, cwd: dir, model: "gemini-task-pro-pool" },
      });
      const resumedBoth = server.getSession(resumeSid)!;
      expect(resumedBoth.interactionMode).toBe("task");
      expect(resumedBoth.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/task-slot?pageId=none");
      expect(resumedBoth.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });

      // 3. Cross-mode inheritThreadState with an existing target-mode slot must still set pendingModeHandoff.
      const priorSid = "sess-w3-inherit-prior";
      const threadId = "thread-w3-mode-return";
      db.upsertSession({
        session_id: priorSid,
        thread_id: threadId,
        account_id: "mualim-pro",
        conversation_url: "https://gemini.google.com/u/1/devmode/thread-chat-slot?pageId=none",
        model_id: "gemini-neon-high-pool",
        interaction_mode: "chat",
        thinking_level: "high",
        cwd: dir,
        title: "Prior Thread Session",
        has_sent_first_turn: true,
      });
      const m1 = db.recordSessionMessage({
        session_id: priorSid,
        role: "user",
        content: "Turn 1 in task mode",
        model_id: "gemini-task-pro-pool",
        account_id: "mualim-pro",
        interaction_mode: "task",
      });
      const m2 = db.recordSessionMessage({
        session_id: priorSid,
        role: "assistant",
        content: "Turn 2 in chat mode",
        model_id: "gemini-neon-high-pool",
        account_id: "mualim-pro",
        interaction_mode: "chat",
      });
      db.upsertConversationSlot({
        session_id: priorSid,
        account_id: "mualim-pro",
        interaction_mode: "task",
        conversation_url: "https://gemini.google.com/u/1/devmode/thread-task-slot?pageId=none",
        last_synced_message_id: m1,
      });
      db.upsertConversationSlot({
        session_id: priorSid,
        account_id: "mualim-pro",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/u/1/devmode/thread-chat-slot?pageId=none",
        last_synced_message_id: m2,
      });

      await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/new",
        params: { cwd: dir, model: "gemini-task-pro-pool", threadId },
      });
      const inheritedSid = (out.find((m) => m.id === 4)?.result as { sessionId: string }).sessionId;
      const inherited = server.getSession(inheritedSid)!;
      expect(inherited.interactionMode).toBe("task");
      expect(inherited.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/thread-task-slot?pageId=none");
      expect(inherited.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });
      expect(inherited.pendingHandoffReason).toBeNull();
    } finally {
      db.close();
    }
  });

  test("buildContextHandoffBlock appends Cloud VM isolation note only when rotating across different accounts", () => {
    const history = [
      {
        session_id: "sess-vm-note",
        role: "user" as const,
        content: "Create report.pdf in the sandbox",
        interaction_mode: "task" as const,
      },
      {
        session_id: "sess-vm-note",
        role: "assistant" as const,
        content: "Saved report.pdf",
        interaction_mode: "task" as const,
      },
    ];

    const failover = buildContextHandoffBlock({
      reason: "account_failover",
      cwd: "/tmp/proj",
      fromAccount: "mualim-pro",
      toAccount: "alsaboor1-pro",
      history,
    });
    expect(failover).toContain(
      "Cloud VM note: /working_dir is isolated per Google account; files from mualim-pro's VM are not mounted here — re-fetch or use local .gemini-artifacts/.",
    );

    const sameAccount = buildContextHandoffBlock({
      reason: "mode_switch",
      cwd: "/tmp/proj",
      fromAccount: "mualim-pro",
      toAccount: "mualim-pro",
      fromMode: "chat",
      toMode: "task",
      history,
    });
    expect(sameAccount).not.toContain("Cloud VM note:");

    const missingAccount = buildContextHandoffBlock({
      reason: "session_resume",
      cwd: "/tmp/proj",
      fromAccount: "mualim-pro",
      history,
    });
    expect(missingAccount).not.toContain("Cloud VM note:");
  });

  test("mime-utils helpers: parseContentDispositionFilename, resolveArtifactFilename, isImageExt, and archive/Office/LaTeX maps", () => {
    expect(mimeForFile("archive.zip")).toBe("application/zip");
    expect(mimeForFile("bundle.gz")).toBe("application/gzip");
    expect(mimeForFile("paper.tex")).toBe("application/x-tex");

    expect(
      extForMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ).toBe("docx");
    expect(
      extForMime("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ).toBe("xlsx");
    expect(
      extForMime("application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ).toBe("pptx");
    expect(extForMime("application/zip")).toBe("zip");
    expect(extForMime("application/x-zip-compressed")).toBe("zip");
    expect(extForMime("application/gzip")).toBe("gz");
    expect(extForMime("application/x-gzip")).toBe("gz");
    expect(extForMime("application/x-tex")).toBe("tex");
    expect(extForMime("text/x-tex")).toBe("tex");
    expect(extForMime("application/octet-stream")).toBe("bin");

    expect(isSafeArtifactExt(".pdf")).toBe(true);
    expect(isSafeArtifactExt(".parquet")).toBe(true);
    expect(isSafeArtifactExt(".sqlite")).toBe(true);
    expect(isSafeArtifactExt(".7z")).toBe(true);
    expect(isSafeArtifactExt(".c++")).toBe(true);
    expect(isSafeArtifactExt(".bad ext")).toBe(false);
    expect(isSafeArtifactExt("")).toBe(false);

    expect(isImageExt(".png")).toBe(true);
    expect(isImageExt("jpg")).toBe(true);
    expect(isImageExt("WEBP")).toBe(true);
    expect(isImageExt("/tmp/dir/photo.HEIC")).toBe(true);
    expect(isImageExt("report.pdf")).toBe(false);
    expect(isImageExt(".bin")).toBe(false);
    expect(isImageExt("")).toBe(false);

    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.txt"; filename*=UTF-8''my%20report%20%E2%9C%93.pdf`,
      ),
    ).toBe("my report ✓.pdf");
    expect(
      parseContentDispositionFilename(`attachment; filename="../dir/sub\\secret\u0007.docx"`),
    ).toBe("secret.docx");
    expect(parseContentDispositionFilename(`inline; filename=notes.md`)).toBe("notes.md");
    expect(parseContentDispositionFilename(`attachment; filename=".."`)).toBeNull();
    expect(parseContentDispositionFilename(null)).toBeNull();

    expect(
      resolveArtifactFilename({
        contentDisposition: `attachment; filename="quarterly.xlsx"`,
        contentType: "application/octet-stream",
        mediaUrl: "https://example.com/download?id=1",
        fallbackBase: "artifact_1",
      }),
    ).toBe("quarterly.xlsx");
    expect(
      resolveArtifactFilename({
        contentDisposition: null,
        contentType: "application/octet-stream",
        mediaUrl: "https://example.com/files/archive.zip?sig=abc",
        fallbackBase: "artifact_2",
      }),
    ).toBe("artifact_2.zip");
    expect(
      resolveArtifactFilename({
        contentDisposition: `attachment; filename="dataset.parquet"`,
        contentType: "application/octet-stream",
        mediaUrl: "https://example.com/blob",
        fallbackBase: "artifact_3",
      }),
    ).toBe("dataset.parquet");
    expect(
      resolveArtifactFilename({
        contentDisposition: `attachment; filename="bundle.tar.gz"`,
        contentType: "application/gzip",
        mediaUrl: "https://example.com/blob",
        fallbackBase: "artifact_3b",
      }),
    ).toBe("bundle.tar.gz");
    expect(
      resolveArtifactFilename({
        contentDisposition: `attachment; filename="draft.bad ext"`,
        contentType: "application/pdf",
        mediaUrl: "https://example.com/blob",
        fallbackBase: "artifact_3c",
      }),
    ).toBe("draft.pdf");
    expect(
      resolveArtifactFilename({
        contentDisposition: null,
        contentType: "application/octet-stream",
        mediaUrl: "https://example.com/blob",
        fallbackBase: "artifact_4",
      }),
    ).toBe("artifact_4.bin");
  });

  test("config defaults and loadConfig clamping for artifact_max_bytes and artifact_stall_timeout_ms", () => {
    const def = defaultConfig();
    expect(def.gemini_http.artifact_max_bytes).toBe(262_144_000);
    expect(def.gemini_http.artifact_stall_timeout_ms).toBe(30_000);

    const dir = makeTempDir();
    const lowPath = join(dir, "low.json");
    writeFileSync(
      lowPath,
      JSON.stringify({
        gemini_http: {
          artifact_max_bytes: 512,
          artifact_stall_timeout_ms: 100,
        },
      }),
    );
    const lowCfg = loadConfig(lowPath);
    expect(lowCfg.gemini_http.artifact_max_bytes).toBe(1_048_576);
    expect(lowCfg.gemini_http.artifact_stall_timeout_ms).toBe(5_000);

    const customPath = join(dir, "custom.json");
    writeFileSync(
      customPath,
      JSON.stringify({
        gemini_http: {
          artifact_max_bytes: 10 * 1024 * 1024,
          artifact_stall_timeout_ms: 45_000,
        },
      }),
    );
    const customCfg = loadConfig(customPath);
    expect(customCfg.gemini_http.artifact_max_bytes).toBe(10 * 1024 * 1024);
    expect(customCfg.gemini_http.artifact_stall_timeout_ms).toBe(45_000);
  });

});
