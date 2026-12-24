import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContextHandoffBlock,
  buildModeTransitionNote,
  deriveSessionTitle,
  isMeaningfulGeminiTitle,
  parseInboundHandoff,
} from "../src/acp/handoff.ts";
import { AcpServer, type PromptExecutor, type PromptTurnResult } from "../src/acp/server.ts";
import { SessionContext } from "../src/acp/session.ts";
import type { BrowserClient } from "../src/browser/ardia-client.ts";
import { DevmodeDriver } from "../src/browser/devmode-driver.ts";
import { AccountPool } from "../src/browser/pool.ts";
import { defaultConfig, type AccountEntry } from "../src/config.ts";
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
    const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-pool", config: cfg });
    session.hasSentFirstTurn = true;
    session.conversationUrl = "https://gemini.google.com/u/1/devmode/abcdef1234567890?pageId=none";
    session.assignedTabId = "tab-old";
    session.appliedTabState = {
      tabId: "tab-old",
      accountId: "pro-a",
      mode: "chat",
      expectedBadge: "Neon",
      observedBadge: "Neon",
      thinking: "medium",
      mention: "@GeminiACP",
    };
    session.setMode("task");
    expect(session.interactionMode).toBe("task");
    expect(session.conversationUrl).toBeNull();
    expect(session.assignedTabId).toBeNull();
    expect(session.appliedTabState).toBeNull();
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
    expect(promptRes.usage.cachedReadTokens).toBe(0);
    expect(promptRes.usage.cachedWriteTokens).toBe(0);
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

  test("DevmodeDriver injects <context_handoff> on pool account failover and <mode_transition> on chat <-> task switch", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const accounts: AccountEntry[] = [
      { id: "pro-a", tier: "pro", profile: "default", user_index: 1, priority: 1, models: ["gemini-neon", "gemini-argon-task"] },
      { id: "pro-b", tier: "pro", profile: "default", user_index: 2, priority: 2, models: ["gemini-neon", "gemini-argon-task"] },
    ];

    const submittedPrompts: string[] = [];
    let submitCount = 0;
    let pollCount = 0;

    const fakeClient: BrowserClient = {
      async listTabs() {
        return [];
      },
      async listGroups() {
        return [];
      },
      async navigate() {},
      async holdTabs() {},
      async releaseTabs() {},
      dispose() {},
      async openTabInGroup(_url, _group, _profile) {
        return `tab-${submitCount + 1}`;
      },
      async closeTab() {},
      async evalInTab<T>(_tabId: string, expr: string): Promise<T> {
        if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
        if (expr.includes("Open mode picker") && expr.includes("hasBadge")) return { clicked: false, hasBadge: true, badge: "Neon" } as T;
        if (expr.includes("appliedThinking")) return { badge: "Neon", appliedThinking: "medium" } as T;
        if (expr.includes("Developer Mode") && expr.includes("tools")) {
          return (expr.includes("ACTIVE") ? "ACTIVE:99/99" : 99) as T;
        }
        if (expr.includes("modalState")) {
          return { modalState: "NONE", stopEnabled: false, stopDisabled: false, busyIndicator: false } as T;
        }
        if (expr.includes("editor.focus()")) {
          // Extract the embedded prompt string from `const text = "...";`
          const m = /const text = ("(?:[^"\\]|\\.)*");/.exec(expr);
          if (m?.[1]) submittedPrompts.push(JSON.parse(m[1]) as string);
          submitCount += 1;
          pollCount = 0;
          return { prevCount: 0, prevUserQueryCount: 0, prevLastTextLen: 0, prevLastSig: "" } as T;
        }
        if (expr.includes("MODAL_CONFIRMED")) return { state: "CLICKED" } as T;
        if (expr.includes("uqNow > prevUqs") || expr.includes("findSend")) return true as T;
        if (expr.includes("window.__gwaToMd")) {
          pollCount += 1;
          // On attempt 1 (pro-a), simulate rate limit so pool rotates to pro-b!
          if (submitCount === 1) {
            return {
              count: 1,
              freshCount: 1,
              text: "You've reached your usage limit for now.",
              thoughtText: "",
              generating: false,
              hasCompletedActions: true,
              hasArtifacts: false,
              userQueryCount: 1,
              lastAllTextLen: 38,
              lastAllSig: "38:You",
              alertText: "You've reached your usage limit for now.",
              badge: "Neon",
            } as T;
          }
          return {
            count: 1,
            freshCount: 1,
            text: "Continued seamlessly on Pro B!",
            thoughtText: "",
            generating: false,
            hasCompletedActions: true,
            hasArtifacts: false,
            userQueryCount: 1,
            lastAllTextLen: 30,
            lastAllSig: "30:Con",
            alertText: "",
            badge: "Neon",
          } as T;
        }
        if (expr.includes("conversations-list") && expr.includes("location.href")) {
          return "https://gemini.google.com/u/2/devmode/fedcba9876543210?pageId=none" as T;
        }
        if (expr.includes("conversation-title-text")) {
          return ["Seamless Failover Thread"] as T;
        }
        if (expr.includes("document.body?.innerText") || expr.includes("document.body.innerText")) {
          return {
            url: "https://gemini.google.com/u/1/usage",
            text: "5-hour limit 100% used\nResets in 2 hours\nWeekly limit 40% used",
          } as T;
        }
        if (expr.includes("prompt") && expr.includes("Boolean(editor)")) return true as T;
        if (expr.includes("querySelectorAll('model-response")) return 0 as T;
        return null as T;
      },
    };

    const pool = new AccountPool(accounts, fakeClient, cfg.browser);
    const driver = new DevmodeDriver(fakeClient, pool, cfg, db);

    const session = await SessionContext.create({
      cwd: dir,
      modelId: "gemini-neon-pool",
      config: cfg,
    });
    // Simulate a session that already had Turn 1 on pro-a
    session.hasSentFirstTurn = true;
    session.assignedAccountId = "pro-a";
    session.conversationUrl = "https://gemini.google.com/u/1/devmode/1111222233334444?pageId=none";
    session.title = "Existing Pool Thread";

    const history = [
      { session_id: session.sessionId, role: "user" as const, content: "Inspect src/acp/server.ts", interaction_mode: "chat" as const },
      { session_id: session.sessionId, role: "assistant" as const, content: "Inspected server.ts and found 3 issues.", tool_summary: "read(server.ts)", interaction_mode: "chat" as const },
    ];

    const res = await driver.runTurn({
      session,
      promptText: "Now apply the fix",
      getHandoffContext: () => history,
      onChunk: () => {},
      onNotice: () => {},
      signal: new AbortController().signal,
    });

    expect(res.status).toBe("ok");
    expect(res.accountId).toBe("pro-b");
    expect(res.conversationTitle).toBe("Seamless Failover Thread");
    expect(submittedPrompts.length).toBe(2);
    // Attempt 2 on pro-b MUST include the <context_handoff reason="account_failover"> block!
    expect(submittedPrompts[1]).toContain('<context_handoff reason="account_failover"');
    expect(submittedPrompts[1]).toContain('from_account="pro-a"');
    expect(submittedPrompts[1]).toContain('to_account="pro-b"');
    expect(submittedPrompts[1]).toContain("Inspected server.ts and found 3 issues.");

    // Verify mode transition note helper too
    const note = buildModeTransitionNote("chat", "task");
    expect(note).toContain('<mode_transition from="chat" to="task">');
    const block = buildContextHandoffBlock({
      reason: "mode_switch",
      cwd: dir,
      fromMode: "task",
      toMode: "chat",
      history,
    });
    expect(block).toContain('reason="mode_switch"');
    expect(block).toContain("read(server.ts)");

    session.dispose();
    db.close();
  });

  test("DevmodeDriver auto-confirms 'Cancel response generation?' modal and completes synchronous submit cleanly", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const accounts: AccountEntry[] = [
      { id: "pro-a", tier: "pro", profile: "default", user_index: 1, priority: 1, models: ["gemini-neon"] },
    ];

    let sendStepCalls = 0;
    const events: string[] = [];
    const fakeClient: BrowserClient = {
      async listTabs() { return []; },
      async listGroups() { return []; },
      async navigate() {},
      async holdTabs() {},
      async releaseTabs() {},
      dispose() {},
      async openTabInGroup() { return "tab-modal"; },
      async closeTab() {},
      async evalInTab<T>(_tabId: string, expr: string): Promise<T> {
        // Every browser eval must be syntactically valid JS (catches broken regex/escapes).
        new Function("return (" + expr + ")");
        if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
        if (expr.includes("Open mode picker") && expr.includes("hasBadge")) return { clicked: false, hasBadge: true, badge: "Neon" } as T;
        if (expr.includes("appliedThinking")) return { badge: "Neon", appliedThinking: "medium" } as T;
        if (expr.includes("Developer Mode") && expr.includes("tools")) return (expr.includes("ACTIVE") ? "ACTIVE:99/99" : 99) as T;
        if (expr.includes("modalState")) {
          events.push("idle-check");
          return { modalState: "NONE", stopEnabled: false, stopDisabled: false, busyIndicator: false } as T;
        }
        if (expr.includes("editor.focus()")) {
          events.push("inject-text");
          return { prevCount: 0, prevUserQueryCount: 0, prevLastTextLen: 0, prevLastSig: "" } as T;
        }
        if (expr.includes("MODAL_CONFIRMED")) {
          sendStepCalls += 1;
          if (sendStepCalls === 1) {
            events.push("modal-confirmed");
            return { state: "MODAL_CONFIRMED" } as T;
          }
          events.push("send-clicked");
          return { state: "CLICKED" } as T;
        }
        if (expr.includes("uqNow > prevUqs")) {
          events.push("verified");
          return true as T;
        }
        if (expr.includes("window.__gwaToMd")) {
          return {
            count: 1,
            freshCount: 1,
            text: "Recovered past cancel modal cleanly!",
            thoughtText: "",
            generating: false,
            hasCompletedActions: true,
            hasArtifacts: false,
            userQueryCount: 1,
            lastAllTextLen: 36,
            lastAllSig: "36:Rec",
            alertText: "",
            badge: "Neon",
          } as T;
        }
        if (expr.includes("conversations-list") && expr.includes("location.href")) {
          return "https://gemini.google.com/u/1/devmode/1122334455667788?pageId=none" as T;
        }
        if (expr.includes("conversation-title-text")) return ["Cancel Modal Recovery"] as T;
        if (expr.includes("Boolean(editor)")) return true as T;
        return null as T;
      },
    };

    const pool = new AccountPool(accounts, fakeClient, cfg.browser);
    const driver = new DevmodeDriver(fakeClient, pool, cfg, db);
    const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-pool", config: cfg });

    const res = await driver.runTurn({
      session,
      promptText: "Hello after modal",
      onChunk: () => {},
      onNotice: () => {},
      signal: new AbortController().signal,
    });

    expect(res.status).toBe("ok");
    expect(res.text).toBe("Recovered past cancel modal cleanly!");
    expect(events).toContain("idle-check");
    expect(events).toContain("inject-text");
    expect(events).toContain("modal-confirmed");
    expect(events).toContain("send-clicked");
    expect(events).toContain("verified");

    session.dispose();
    db.close();
  });

  test("DevmodeDriver streams Task/Chat thought step summaries (including non-prefix updates) and waits for UPLOADING attachments before Send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-thoughts-upload-"));
    const db = new TelemetryDB(join(dir, "telemetry.db"));
    const cfg = defaultConfig();
    const accounts: AccountEntry[] = [
      {
        id: "pro-a",
        profile: "Profile 2",
        user_index: 1,
        tier: "pro",
        priority: 1,
        models: ["gemini-neon", "gemini-helium", "gemini-argon-task"],
      },
    ];

    let sendCalls = 0;
    let streamCalls = 0;
    const thoughts: string[] = [];
    const fakeClient: BrowserClient = {
      listTabs: async () => [],
      listGroups: async () => [],
      navigate: async () => {},
      holdTabs: async () => {},
      releaseTabs: async () => {},
      dispose: () => {},
      openTabInGroup: async () => "tab-thought",
      closeTab: async () => {},
      evalInTab: async <T>(_tabId: string, expr: string): Promise<T> => {
        if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
        if (expr.includes("targetMode") && expr.includes("hasBadge")) return { clicked: false, hasBadge: true, badge: "Argon" } as T;
        if (expr.includes("Open mode picker") && !expr.includes("window.__gwaToMd")) return "Argon" as T;
        if (expr.includes("Developer Mode") && expr.includes("tools")) return (expr.includes("ACTIVE") ? "ACTIVE:99/99" : 99) as T;
        if (expr.includes("modalState")) return { modalState: "NONE", stopEnabled: false, stopDisabled: false, busyIndicator: false } as T;
        if (expr.includes("editor.focus()")) {
          return { prevCount: 0, prevUserQueryCount: 0, prevLastTextLen: 0, prevLastSig: "" } as T;
        }
        if (expr.includes("UPLOADING")) {
          sendCalls += 1;
          if (sendCalls <= 2) return { state: "UPLOADING" } as T;
          return { state: "CLICKED" } as T;
        }
        if (expr.includes("uqNow > prevUqs")) return true as T;
        if (expr.includes("window.__gwaToMd")) {
          streamCalls += 1;
          if (streamCalls === 1) {
            return {
              count: 1,
              freshCount: 1,
              text: "",
              thoughtText: "Inspecting src/browser/devmode-driver.ts for your development setup",
              generating: true,
              hasCompletedActions: false,
              hasArtifacts: false,
              userQueryCount: 1,
              lastAllTextLen: 0,
              lastAllSig: "",
              alertText: "",
              badge: "Argon",
            } as T;
          }
          if (streamCalls === 2) {
            // Simulate Gemini collapsing the first step and showing a new step (non-prefix update!)
            return {
              count: 1,
              freshCount: 1,
              text: "",
              thoughtText: "Tracing devmode-driver.ts to debug test timeouts around editor text injection",
              generating: true,
              hasCompletedActions: false,
              hasArtifacts: false,
              userQueryCount: 1,
              lastAllTextLen: 0,
              lastAllSig: "",
              alertText: "",
              badge: "Argon",
            } as T;
          }
          return {
            count: 1,
            freshCount: 1,
            text: "All Task Mode steps completed.",
            thoughtText: "Tracing devmode-driver.ts to debug test timeouts around editor text injection\nPutting together your repository status update",
            generating: false,
            hasCompletedActions: true,
            hasArtifacts: false,
            userQueryCount: 1,
            lastAllTextLen: 30,
            lastAllSig: "30:All",
            alertText: "",
            badge: "Argon",
          } as T;
        }
        if (expr.includes("conversations-list") && expr.includes("location.href")) {
          return { url: "https://gemini.google.com/u/1/devmode/8911aa5906bbbcc2?pageId=none", opened: false } as T;
        }
        if (expr.includes("conversation-title-text")) return ["Task Mode Steps"] as T;
        if (expr.includes("Boolean(editor)")) return true as T;
        return null as T;
      },
    };

    const pool = new AccountPool(accounts, fakeClient, cfg.browser);
    const driver = new DevmodeDriver(fakeClient, pool, cfg, db);
    const session = await SessionContext.create({ cwd: dir, modelId: "gemini-argon-task-pool", config: cfg });

    const res = await driver.runTurn({
      session,
      promptText: "Inspect devmode driver",
      onChunk: () => {},
      onThought: (delta) => thoughts.push(delta),
      onNotice: () => {},
      signal: new AbortController().signal,
    });

    expect(res.status).toBe("ok");
    expect(sendCalls).toBe(3); // 2x UPLOADING + 1x CLICKED
    const combinedThoughts = thoughts.join("");
    expect(combinedThoughts).toContain("Inspecting src/browser/devmode-driver.ts");
    expect(combinedThoughts).toContain("Tracing devmode-driver.ts to debug test timeouts");
    expect(combinedThoughts).toContain("Putting together your repository status update");
    // Ensure no duplicate emission of the second step
    expect(combinedThoughts.split("Tracing devmode-driver.ts").length - 1).toBe(1);

    session.dispose();
    db.close();
  });

  test("chat -> task -> chat reuses cached Chat conversation with ONLY missed Task delta (no duplicate Gemini chat)", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const accounts: AccountEntry[] = [
      { id: "pro-a", tier: "pro", profile: "default", user_index: 1, priority: 1, models: ["gemini-neon", "gemini-argon-task"] },
    ];

    const chatUrl = "https://gemini.google.com/u/1/devmode/aaaa1111bbbb2222?pageId=none";
    const taskUrl = "https://gemini.google.com/u/1/devmode/cccc3333dddd4444?pageId=none";
    const navigatedUrls: string[] = [];
    const submittedPrompts: string[] = [];
    let turnIndex = 0;

    const fakeClient: BrowserClient = {
      async listTabs() { return [{ id: "tab-1", url: chatUrl, title: "Gemini" }]; },
      async listGroups() { return []; },
      async openTabInGroup(url) {
        navigatedUrls.push(`open:${url}`);
        return "tab-1";
      },
      async navigate(_tabId, url) {
        navigatedUrls.push(`nav:${url}`);
      },
      async holdTabs() {},
      async releaseTabs() {},
      async closeTab() {},
      dispose() {},
      async evalInTab<T>(_tabId: string, expr: string): Promise<T> {
        if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
        if (expr.includes("Open mode picker") && expr.includes("hasBadge")) {
          return { clicked: false, hasBadge: true, badge: turnIndex === 2 ? "Argon" : "Neon" } as T;
        }
        if (expr.includes("Developer Mode") && expr.includes("tools")) {
          return (expr.includes("ACTIVE") ? "ACTIVE:99/99" : 99) as T;
        }
        if (expr.includes("modalState")) {
          return { modalState: "NONE", stopEnabled: false, stopDisabled: false, busyIndicator: false } as T;
        }
        if (expr.includes("editor.focus()")) {
          const m = /const text = ("(?:[^"\\]|\\.)*");/.exec(expr);
          if (m?.[1]) submittedPrompts.push(JSON.parse(m[1]) as string);
          return { prevCount: 0, prevUserQueryCount: 0, prevLastTextLen: 0, prevLastSig: "" } as T;
        }
        if (expr.includes("MODAL_CONFIRMED")) return { state: "CLICKED" } as T;
        if (expr.includes("uqNow > prevUqs")) return true as T;
        if (expr.includes("window.__gwaToMd")) {
          const reply =
            turnIndex === 1
              ? "Chat turn 1 done."
              : turnIndex === 2
                ? "Task turn 2 found bug in pool.ts."
                : "Chat turn 3 continued with delta!";
          return {
            count: 1,
            freshCount: 1,
            text: reply,
            thoughtText: "",
            generating: false,
            hasCompletedActions: true,
            hasArtifacts: false,
            userQueryCount: 1,
            lastAllTextLen: reply.length,
            lastAllSig: `${reply.length}:${reply.slice(0, 10)}`,
            alertText: "",
            badge: turnIndex === 2 ? "Argon" : "Neon",
          } as T;
        }
        if (expr.includes("conversations-list") && expr.includes("location.href")) {
          return { url: turnIndex === 2 ? taskUrl : chatUrl, opened: false } as T;
        }
        if (expr.includes("conversation-title-text")) return ["Mode Ping-Pong Test"] as T;
        if (expr.includes("Boolean(editor)")) return true as T;
        if (expr.includes("querySelectorAll('model-response")) return 0 as T;
        return null as T;
      },
    };

    const pool = new AccountPool(accounts, fakeClient, cfg.browser);
    const driver = new DevmodeDriver(fakeClient, pool, cfg, db);
    const emitted: Array<Record<string, unknown>> = [];
    const server = new AcpServer({
      config: cfg,
      telemetry: db,
      executor: driver,
      writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>),
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
    const sid = (emitted.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;

    // Turn 1: Chat mode -> opens fresh C1
    turnIndex = 1;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "Chat turn 1 question" }] },
    });
    const sess = server.getSession(sid)!;
    expect(sess.getSlot("pro-a", "chat")?.conversationUrl).toBe(chatUrl);

    // Switch to Task mode -> C1 is preserved in slot, no Task slot yet
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_mode",
      params: { sessionId: sid, modeId: "task" },
    });
    expect(sess.getSlot("pro-a", "chat")?.conversationUrl).toBe(chatUrl);
    expect(sess.conversationUrl).toBeNull();

    // Turn 2: Task mode -> opens fresh T1 with full <context_handoff reason="mode_switch">
    turnIndex = 2;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "Run deep task check" }] },
    });
    expect(sess.getSlot("pro-a", "task")?.conversationUrl).toBe(taskUrl);
    expect(submittedPrompts[1]).toContain('<context_handoff reason="mode_switch"');
    expect(submittedPrompts[1]).toContain("Chat turn 1 done.");

    // Switch BACK to Chat mode -> restores C1 immediately!
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_mode",
      params: { sessionId: sid, modeId: "chat" },
    });
    expect(sess.conversationUrl).toBe(chatUrl);

    // Turn 3: Chat mode -> MUST reuse C1 (warm cache hit) and inject ONLY the missed Task delta!
    turnIndex = 3;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "Apply the fix in chat" }] },
    });
    expect(navigatedUrls).toContain(`nav:${chatUrl}`);
    expect(submittedPrompts[2]).toContain('<context_handoff reason="mode_return"');
    expect(submittedPrompts[2]).toContain("Task turn 2 found bug in pool.ts.");
    // Must NOT duplicate Chat turn 1 which is already in C1's server-side cache!
    expect(submittedPrompts[2]).not.toContain("Chat turn 1 done.");
    // Must NOT send Turn-1 preamble (@GeminiACP) when resuming C1!
    expect(submittedPrompts[2]).not.toContain("SYSTEM RULE (Chat Mode");

    pool.dispose();
    db.close();
  }, 15_000);

  test("cancelled Turn 1 preserves conversationUrl and partial turn history; cross-harness return reuses cached chat while rollback opens fresh chat", async () => {
    const dir = makeTempDir();
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    const emitted: Array<Record<string, unknown>> = [];
    const seenCalls: Array<{ sessionId: string; conversationUrl: string | null; promptText: string; hasSentFirstTurn: boolean; historyLen: number }> = [];

    const existingUrl = "https://gemini.google.com/u/1/devmode/9999aaaabbbbcccc?pageId=none";
    let callNum = 0;
    const executor: PromptExecutor = {
      async runTurn(params): Promise<PromptTurnResult> {
        callNum += 1;
        seenCalls.push({
          sessionId: params.session.sessionId,
          conversationUrl: params.session.conversationUrl,
          promptText: params.promptText,
          hasSentFirstTurn: params.session.hasSentFirstTurn,
          historyLen: params.getHandoffContext?.().length ?? 0,
        });
        if (callNum === 1) {
          // Simulate Turn 1 stopped mid-turn after submitting to Gemini
          params.onChunk("Partial work before stop");
          return {
            text: "Partial work before stop",
            accountId: "pro-a",
            accountTier: "pro",
            status: "cancelled",
            conversationUrl: existingUrl,
            submittedToGemini: true,
          };
        }
        params.onChunk("Done");
        return {
          text: "Done",
          accountId: "pro-a",
          accountTier: "pro",
          status: "ok",
          conversationUrl: params.session.conversationUrl ?? existingUrl,
          submittedToGemini: true,
        };
      },
    };

    const server = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => emitted.push(JSON.parse(line) as Record<string, unknown>),
    });

    const threadId = "thread-pi-gemini-roundtrip";
    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir, threadId } });
    const sid1 = (emitted.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;

    // Turn 1 gets cancelled mid-flight -> MUST persist conversationUrl, hasSentFirstTurn, and partial history!
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: sid1, prompt: [{ type: "text", text: "Start investigating" }] },
    });
    const s1 = server.getSession(sid1)!;
    expect(s1.conversationUrl).toBe(existingUrl);
    expect(s1.hasSentFirstTurn).toBe(true);
    expect(s1.getSlot("pro-a", "chat")?.conversationUrl).toBe(existingUrl);
    expect(db.getSessionMessages(sid1).length).toBe(2);

    // Turn 2 on same session after cancel -> stays in SAME Gemini chat!
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: sid1, prompt: [{ type: "text", text: "Continue after stop" }] },
    });
    expect(seenCalls[1]?.conversationUrl).toBe(existingUrl);
    expect(seenCalls[1]?.hasSentFirstTurn).toBe(true);

    // Close session 1 (user switched from gemini-acp -> pi on the same T3 thread)
    await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/close", params: { sessionId: sid1 } });

    // User switches BACK pi -> gemini-acp on the SAME threadId -> inherits cached chat!
    await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "session/new", params: { cwd: dir, threadId } });
    const sid2 = (emitted.find((m) => m.id === 5)?.result as { sessionId: string }).sessionId;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: {
        sessionId: sid2,
        prompt: [{
          type: "text",
          text: "Context handoff (full_thread_summary):\nPi updated README.md and ran tests.\n\nUser message:\nFinish the release",
        }],
      },
    });
    expect(seenCalls[2]?.conversationUrl).toBe(existingUrl);
    expect(seenCalls[2]?.promptText).toContain('<context_handoff reason="harness_return"');
    expect(seenCalls[2]?.promptText).toContain("Pi updated README.md");

    // Close session 2 and simulate T3 ROLLBACK on the same threadId -> MUST clear inherited slots & open fresh chat!
    await server.handleMessage({ jsonrpc: "2.0", id: 7, method: "session/close", params: { sessionId: sid2 } });
    await server.handleMessage({ jsonrpc: "2.0", id: 8, method: "session/new", params: { cwd: dir, threadId } });
    const sid3 = (emitted.find((m) => m.id === 8)?.result as { sessionId: string }).sessionId;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 9,
      method: "session/prompt",
      params: {
        sessionId: sid3,
        prompt: [{
          type: "text",
          text: "Context handoff (rollback):\nRewound to turn 1.\n\nUser message:\nTake a different approach",
        }],
      },
    });
    expect(seenCalls[3]?.conversationUrl).toBeNull();
    expect(seenCalls[3]?.hasSentFirstTurn).toBe(false);

    db.close();
  });

  test("DevmodeDriver suppresses trailing agent_thought_chunk after message streaming starts so T3 never splits final Markdown tables", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-no-split-"));
    const db = new TelemetryDB(join(dir, "telemetry.db"));
    const cfg = defaultConfig("test-secret");
    const accounts = [
      { id: "pro-a", profile: "pro", user_index: 1, tier: "pro" as const, models: ["gemini-neon", "gemini-argon-task"], priority: 1 },
    ];
    let poll = 0;
    const mockClient: BrowserClient = {
      async listTabs() { return []; },
      async listGroups() { return []; },
      async openTabInGroup() { return "tab-nosplit"; },
      async navigate() {},
      async holdTabs() {},
      async releaseTabs() {},
      async closeTab() {},
      dispose() {},
      async evalInTab<T>(_tabId: string, expr: string): Promise<T> {
        if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
        if (expr.includes("Open mode picker") && expr.includes("hasBadge")) {
          return { clicked: false, hasBadge: true, badge: "Argon" } as T;
        }
        if (expr.includes("Developer Mode") && expr.includes("tools")) {
          return (expr.includes("ACTIVE") ? "ACTIVE:99/99" : 99) as T;
        }
        if (expr.includes("modalState")) {
          return { modalState: "NONE", stopEnabled: false, stopDisabled: false, busyIndicator: false } as T;
        }
        if (expr.includes("editor.focus()")) {
          return { prevCount: 0, prevUserQueryCount: 0, prevLastTextLen: 0, prevLastSig: "" } as T;
        }
        if (expr.includes("MODAL_CONFIRMED")) return { state: "CLICKED" } as T;
        if (expr.includes("uqNow > prevUqs")) return true as T;
        if (expr.includes("window.__gwaToMd")) {
          poll += 1;
          if (poll === 1) {
            return {
              count: 1,
              freshCount: 1,
              text: "",
              thoughtText: "Drafting summary table",
              generating: true,
              hasCompletedActions: false,
              hasArtifacts: false,
              userQueryCount: 1,
              lastAllTextLen: 0,
              lastAllSig: "0::",
              alertText: "",
              badge: "Argon",
              sendReady: false,
            } as T;
          }
          if (poll === 2) {
            return {
              count: 1,
              freshCount: 1,
              text: "### 1. Summary\n\n| # | Session |\n| --- | --- |\n| 1 | a |\n| 2 | b |",
              thoughtText: "Drafting summary table",
              generating: false,
              hasCompletedActions: false,
              hasArtifacts: false,
              userQueryCount: 1,
              lastAllTextLen: 60,
              lastAllSig: "60:a:b",
              alertText: "",
              badge: "Argon",
              sendReady: false,
            } as T;
          }
          return {
            count: 1,
            freshCount: 1,
            text: "### 1. Summary\n\n| # | Session |\n| --- | --- |\n| 1 | a |\n| 2 | b |\n| 3 | c |\n| 4 | d |\n\n### 2. Done",
            thoughtText: "Drafting summary table\nComplete",
            generating: false,
            hasCompletedActions: true,
            hasArtifacts: false,
            userQueryCount: 1,
            lastAllTextLen: 100,
            lastAllSig: "100:a:d",
            alertText: "",
            badge: "Argon",
            sendReady: true,
          } as T;
        }
        if (expr.includes("conversations-list") && expr.includes("location.href")) {
          return { url: "https://gemini.google.com/u/1/devmode/nosplit123456?pageId=none", opened: false } as T;
        }
        if (expr.includes("conversation-title-text")) return ["No Split Title"] as T;
        if (expr.includes("Boolean(editor)")) return true as T;
        if (expr.includes("querySelectorAll('model-response")) return 0 as T;
        return null as T;
      },
    };

    const pool = new AccountPool(accounts, mockClient, cfg.browser);
    const driver = new DevmodeDriver(mockClient, pool, cfg, db);
    const session = await SessionContext.create({ cwd: dir, modelId: "gemini-argon-task-pool", config: cfg });
    const events: Array<{ type: "thought" | "chunk"; text: string }> = [];

    const res = await driver.runTurn({
      session,
      promptText: "Show summary table",
      signal: new AbortController().signal,
      onChunk: (d) => events.push({ type: "chunk", text: d }),
      onThought: (d) => events.push({ type: "thought", text: d }),
      onNotice: () => {},
    });

    expect(res.status).toBe("ok");
    const firstChunkIdx = events.findIndex((e) => e.type === "chunk");
    expect(firstChunkIdx).toBeGreaterThanOrEqual(0);
    // ZERO thought events after the first message chunk!
    const thoughtsAfterChunk = events.slice(firstChunkIdx + 1).filter((e) => e.type === "thought");
    expect(thoughtsAfterChunk).toEqual([]);
    // Full concatenated chunks equal the exact unbroken Markdown table!
    const fullStreamed = events.filter((e) => e.type === "chunk").map((e) => e.text).join("");
    expect(fullStreamed).toBe(
      "### 1. Summary\n\n| # | Session |\n| --- | --- |\n| 1 | a |\n| 2 | b |\n| 3 | c |\n| 4 | d |\n\n### 2. Done",
    );
    db.close();
  });
});
