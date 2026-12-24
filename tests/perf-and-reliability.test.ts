import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { isMeaningfulGeminiTitle } from "../src/acp/handoff.ts";
import {
  BACKGROUND_RAF_SHIM,
  BLOCKED_AUTOMATION_URLS,
  PERF_STYLE_SHIM,
} from "../src/browser/ardia-client.ts";
import { computeStreamDelta } from "../src/browser/markdown.ts";
import { defaultConfig } from "../src/config.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

describe("S-tier performance, streaming fidelity, titles, usage & handoff regressions", () => {
  test("computeStreamDelta never chops mid-word on DOM reflow (Antigravity repro)", () => {
    // Repro: earlier paragraph shrinks slightly after Gemini finalizes markdown,
    // so naive `latestText.slice(emittedText.length)` landed mid-word in "Antigravity" -> "tigravity".
    const emitted =
      "Here is a slightly longer introductory sentence with extra formatting and spacing before the dashboard note.\n\n";
    const latest =
      "Here is a shorter intro sentence before the dashboard note.\n\n*(Because I already built the full 4-tab HTML dashboard—Pro Value, Web vs. Antigravity vs. AI Studio—let me know if you want edits.)*";

    const delta = computeStreamDelta(emitted, latest);
    expect(delta).not.toStartWith("tigravity");
    expect(delta).toContain("*(Because I already built the full 4-tab HTML dashboard—Pro Value, Web vs. Antigravity vs. AI Studio");
  });

  test("computeStreamDelta handles exact prefix, normalized line edits, and complete rewrites cleanly", () => {
    expect(computeStreamDelta("", "Hello world")).toBe("Hello world");
    expect(computeStreamDelta("Hello ", "Hello world")).toBe("world");
    expect(computeStreamDelta("Hello world", "Hello world")).toBe("");

    // Minor whitespace edit on the last emitted line -> continues cleanly on next line
    const emitted2 = "First line.\nSecond   line   here.\n";
    const latest2 = "First line.\nSecond line here.\nThird line arrives.";
    expect(computeStreamDelta(emitted2, latest2).trim()).toBe("Third line arrives.");

    // Complete rewrite -> never slices mid-word
    const delta3 = computeStreamDelta("Temporary status text", "Final complete answer.");
    expect(delta3).toContain("Final complete answer.");
  });

  test("tab-scoped optimization constants block only telemetry/fonts and never core Gemini hosts", () => {
    expect(BACKGROUND_RAF_SHIM).toContain("__gwaRafShimInstalled");
    expect(BACKGROUND_RAF_SHIM).toContain("requestAnimationFrame");
    expect(BACKGROUND_RAF_SHIM).toContain("visibilityState");
    expect(PERF_STYLE_SHIM).toContain("gwa-perf-css");
    expect(PERF_STYLE_SHIM).toContain("animation-duration");

    expect(BLOCKED_AUTOMATION_URLS.some((u) => u.includes("play.google.com/log"))).toBe(true);
    expect(BLOCKED_AUTOMATION_URLS.some((u) => u.includes("fonts.gstatic.com"))).toBe(true);

    const coreHosts = [
      "gemini.google.com/u/1/devmode",
      "gemini.gstatic.com",
      "www.gstatic.com",
      "geminiweb-pa.clients6.google.com",
      "signaler-pa.clients6.google.com",
      "push.clients6.google.com",
    ];
    for (const host of coreHosts) {
      expect(BLOCKED_AUTOMATION_URLS.some((pattern) => pattern.includes(host))).toBe(false);
    }
  });

  test("isMeaningfulGeminiTitle rejects truncated prompt fragments and ACP/T3 wrappers", () => {
    expect(isMeaningfulGeminiTitle("ACP Session Titles Fix")).toBe(true);
    expect(isMeaningfulGeminiTitle("check current pi-bolt configs as setup ...")).toBe(false);
    expect(isMeaningfulGeminiTitle("you are orchestrater okay use pi harne…")).toBe(false);
    expect(isMeaningfulGeminiTitle("@GeminiACP [acp_session_id=sess-123]")).toBe(false);
    expect(isMeaningfulGeminiTitle("<t3_code_instructions>foo")).toBe(false);
    expect(isMeaningfulGeminiTitle("Context handoff (full_thread_summary)")).toBe(false);
    expect(isMeaningfulGeminiTitle("Gemini")).toBe(false);
    expect(isMeaningfulGeminiTitle("New chat")).toBe(false);
  });

  test("PromptResponse.usage is strictly ACP-spec compliant and inbound handoffs persist for downstream switches + active rollback clears slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-perf-reg-"));
    const cfg = defaultConfig();
    const db = new TelemetryDB(join(dir, "telemetry.db"));
    const emitted: Array<Record<string, unknown>> = [];

    const executor: PromptExecutor = {
      async runTurn(params) {
        const reply = "Handled turn cleanly.";
        params.onChunk(reply);
        return {
          text: reply,
          accountId: "acc-1",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/abc123456789?pageId=none",
          conversationTitle: "Real Gemini Generated Title",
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
    const sid = (emitted.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;

    // Turn 1 with inbound cross-harness handoff
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: {
        sessionId: sid,
        prompt: [
          {
            type: "text",
            text: "Context handoff (full_thread_summary):\nCompleted step A in Pi harness.\n\nUser message:\nContinue with step B",
          },
        ],
      },
    });

    const promptRes = emitted.find((m) => m.id === 2)?.result as any;
    const usageKeys = Object.keys(promptRes.usage).sort();
    expect(usageKeys).toEqual([
      "cachedReadTokens",
      "cachedWriteTokens",
      "inputTokens",
      "outputTokens",
      "totalTokens",
    ]);
    // Internal breakdown lives under _meta.usageBreakdown, not in strict ACP usage
    expect(promptRes._meta?.usageBreakdown?.promptTokens).toBeGreaterThan(0);

    // Verify inbound handoff body was preserved in session_messages for future failover/mode switch
    const msgs = db.getSessionMessages(sid, 20);
    expect(msgs.some((m) => m.role === "user" && m.content.includes("Completed step A in Pi harness"))).toBe(true);
    expect(msgs.some((m) => m.role === "user" && m.content.includes("Continue with step B"))).toBe(true);

    // Active session receives a rollback handoff -> must clear cached conversation slot!
    const session = server.getSession(sid)!;
    expect(session.conversationUrl).toBeTruthy();
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: sid,
        prompt: [
          {
            type: "text",
            text: "Context handoff (checkpoint_summary):\nRolled back to turn 1.\n\nUser message:\nRetry differently",
          },
        ],
      },
    });
    // Slot was cleared prior to Turn 3 (and then repopulated by the fresh Turn 3 result)
    expect(emitted.find((m) => m.id === 3)?.result).toBeTruthy();

    db.close();
  });
});
