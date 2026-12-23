import { describe, expect, test } from "bun:test";
import { defaultAccounts, defaultConfig, resolveModelSpec } from "../src/config.ts";
import type { BrowserClient } from "../src/browser/ardia-client.ts";
import {
  buildDevmodePrompt,
  CHAT_MODE_PREAMBLE,
  classifyDomState,
  TASK_MODE_GUARDRAIL,
} from "../src/browser/devmode-driver.ts";
import { stableMarkdownPrefix, unwrapGeminiHref } from "../src/browser/markdown.ts";
import { AccountPool, normalizeDevmodeConversationUrl } from "../src/browser/pool.ts";
import { parseResetTimestampMs, parseUsageText } from "../src/browser/usage-scraper.ts";

class FakeBrowserClient implements BrowserClient {
  opened: Array<{ url: string; group: string }> = [];
  closed: string[] = [];
  liveTabs: Array<{ id: string; url: string }> = [];
  private seq = 1;
  async listTabs() { return this.liveTabs; }
  async listGroups() { return []; }
  async openTabInGroup(url: string, group: string) {
    this.opened.push({ url, group });
    const id = `tab-${this.seq++}`;
    return id;
  }
  async navigate() {}
  async holdTabs() {}
  async releaseTabs() {}
  async evalInTab<T>() { return null as T; }
  async closeTab(tabId: string) { this.closed.push(tabId); }
  dispose() {}
}

describe("browser pool, devmode driver & usage parser", () => {
  test("enforces pinned mualim-pro and LRU cap <= 5 tabs", async () => {
    const fake = new FakeBrowserClient();
    const cfg = defaultConfig();
    cfg.browser.max_concurrent_tabs = 2;
    const pool = new AccountPool(defaultAccounts().accounts, fake, cfg.browser);
    try {
      const neonPool = resolveModelSpec("gemini-neon-pool");
      const neonJio = resolveModelSpec("gemini-neon-jio");
      expect(pool.selectCandidates(neonPool).length).toBe(3);
      expect(pool.selectCandidates(neonJio).map((a) => a.id)).toEqual(["mualim-pro"]);

      const accounts = defaultAccounts().accounts;
      const tA = await pool.acquireTab(accounts[0]!, { sessionId: "sess-a" });
      const tB = await pool.acquireTab(accounts[0]!, { sessionId: "sess-b" });
      // Two concurrent sessions on the SAME account MUST get distinct tabs.
      expect(tA.tabId).not.toBe(tB.tabId);
      expect(pool.getActiveTabCount()).toBe(2);

      // Opening a 3rd session evicts the LRU tab to enforce cap <= 2.
      await pool.acquireTab(accounts[1]!, { sessionId: "sess-c" });
      expect(pool.getActiveTabCount()).toBe(2);
      expect(fake.closed.length).toBe(1);

      // Closing a single session tab leaves the other session alive.
      await pool.releaseSessionTab("sess-c");
      expect(pool.getActiveTabCount()).toBe(1);

      // Preferred account is promoted first when healthy.
      expect(pool.selectCandidates(neonPool, new Set(), "mughalistian-pro").map((a) => a.id)[0]).toBe("mughalistian-pro");

      // URL normalization rewrites /app/<id> to resumable /devmode/<id>?pageId=none.
      expect(
        normalizeDevmodeConversationUrl("https://gemini.google.com/u/1/app/454438828f81b023?pageId=none", 1),
      ).toBe("https://gemini.google.com/u/1/devmode/454438828f81b023?pageId=none");
      expect(normalizeDevmodeConversationUrl("https://gemini.google.com/u/1/devmode?pageId=none", 1)).toBeNull();

      pool.markCooldown("mualim-pro", "45m");
      expect(pool.selectCandidates(neonJio)).toEqual([]);
      expect(pool.selectCandidates(neonPool).map((a) => a.id)).toEqual(["alsaboor1-pro", "mughalistian-pro"]);
      expect(pool.clearCooldown("mualim-pro")).toBe(true);
      expect(pool.selectCandidates(neonJio).map((a) => a.id)).toEqual(["mualim-pro"]);
      pool.markCooldown("mualim-pro");

      // Closed cached tab is automatically detected and reopened.
      const tAlive = await pool.acquireTab(accounts[1]!, { sessionId: "sess-reopen" });
      fake.liveTabs = [{ id: "other-tab", url: "https://example.com" }];
      const tRecovered = await pool.acquireTab(accounts[1]!, { sessionId: "sess-reopen" });
      expect(tRecovered.tabId).not.toBe(tAlive.tabId);
    } finally {
      pool.dispose();
    }
  });

  test("builds distinct Chat vs Task optimized prompts with thinking level tag", () => {
    const chatT1 = buildDevmodePrompt({
      promptText: "Fix bug",
      sessionId: "sess-chat",
      appMention: "@GeminiACP",
      interactionMode: "chat",
      thinkingLevel: "high",
      isFirstTurn: true,
      includeTaskGuardrail: true,
    });
    expect(chatT1).toContain("mode=chat thinking=high");
    expect(chatT1).toContain(CHAT_MODE_PREAMBLE);
    expect(chatT1).toContain("NEVER Gemini Canvas");
    expect(chatT1).toContain("Google Drive/Workspace");
    expect(chatT1).toContain("preview_*");
    expect(chatT1).not.toContain(TASK_MODE_GUARDRAIL);

    const t1 = buildDevmodePrompt({
      promptText: "Run tests",
      sessionId: "sess-abc",
      appMention: "@GeminiACP",
      interactionMode: "task",
      thinkingLevel: "low",
      isFirstTurn: true,
      includeTaskGuardrail: true,
    });
    expect(t1).toContain("@GeminiACP");
    expect(t1).toContain("acp_session_id=sess-abc mode=task thinking=low");
    expect(t1).toContain(TASK_MODE_GUARDRAIL);

    const t2 = buildDevmodePrompt({
      promptText: "Follow-up",
      sessionId: "sess-abc",
      appMention: "@GeminiACP",
      interactionMode: "task",
      isFirstTurn: false,
      includeTaskGuardrail: true,
    });
    expect(t2).not.toContain("@GeminiACP");
    expect(t2).not.toContain(TASK_MODE_GUARDRAIL);
    expect(t2).not.toContain(CHAT_MODE_PREAMBLE);
  });

  test("classifies rate limits, silent downgrade, sandbox full, and MCP transport errors", () => {
    expect(classifyDomState("You reached your usage limit", "Neon", "Neon").rateLimited).toBe(true);
    expect(classifyDomState("ok", "Helium", "Neon").downgraded).toBe(true);
    // Task mode never flags a Neon downgrade even if model spec was Neon before /mode task.
    expect(classifyDomState("", "Auto", "Neon", { interactionMode: "task" }).downgraded).toBe(false);
    expect(classifyDomState("Task storage full — clear execution data", "Neon", "Neon").sandboxFull).toBe(true);
    expect(
      classifyDomState("Transport for env PROD not found in configuration", "Neon", "Neon").mcpTransportError,
    ).toBe(true);
  });

  test("never treats the assistant's own Markdown as a sandbox/system error", () => {
    const waveSummary =
      "Wave 2 Improvements\n\n| # | Improvement | Impact |\n| --- | --- | --- |\n| 1 | Native notices | Account rotation, Task sandbox-full, clear execution data alerts now render as native cards |";
    // Even if the Markdown mentions the exact error phrases, it must not abort the turn.
    expect(
      classifyDomState("", "Neon", "Neon", {
        responseText: waveSummary,
        interactionMode: "chat",
      }).sandboxFull,
    ).toBe(false);
    // Chat mode ignores sandbox detection entirely (chat has no Task sandbox).
    expect(
      classifyDomState("Task mode sandbox storage full — clear execution data", "Neon", "Neon", {
        responseText: "",
        interactionMode: "chat",
      }).sandboxFull,
    ).toBe(false);
    // A short, plain Task-mode error reply is still detected.
    expect(
      classifyDomState("", "Neon", "Neon", {
        responseText: "> Task mode sandbox storage full — clear execution data in Gemini Settings → Task settings.",
        interactionMode: "task",
      }).sandboxFull,
    ).toBe(true);
    // A normal multi-paragraph Task-mode answer that mentions storage is not an error.
    expect(
      classifyDomState("", "Neon", "Neon", {
        responseText: "Here is how to clean the sandbox storage.\n\n1. Open Settings\n2. Clear execution data\n3. Retry the task",
        interactionMode: "task",
      }).sandboxFull,
    ).toBe(false);
  });

  test("parses 5h and weekly /usage quota percentages", () => {
    const parsed = parseUsageText(
      "5-hour limit: 64.5% used\nResets at 2026-12-23T12:00:00Z\nWeekly limit: 22% used",
    );
    expect(parsed.length).toBe(2);
    expect(parsed[0]?.windowType).toBe("5h");
    expect(parsed[0]?.usedPercent).toBe(64.5);
    expect(parsed[0]?.remainingPercent).toBe(35.5);
    expect(parsed[1]?.windowType).toBe("weekly");
    expect(parsed[1]?.usedPercent).toBe(22);

    // Real December 2026 Gemini Web /usage layout
    const liveFormat = parseUsageText(
      "Usage limits\nPRO\nUpdated just now\nCurrent usage\ninfo\n16% used\nResets at 6:54 PM\nWeekly limit\nResets Dec 25 at 9:54 AM\n3% used",
    );
    expect(liveFormat.length).toBe(2);
    expect(liveFormat[0]?.windowType).toBe("5h");
    expect(liveFormat[0]?.usedPercent).toBe(16);
    expect(liveFormat[0]?.remainingPercent).toBe(84);
    expect(liveFormat[0]?.resetsAt).toBe("6:54 PM");
    expect(liveFormat[1]?.windowType).toBe("weekly");
    expect(liveFormat[1]?.usedPercent).toBe(3);
    expect(liveFormat[1]?.remainingPercent).toBe(97);
    expect(liveFormat[1]?.resetsAt).toBe("Dec 25 at 9:54 AM");

    // Human-readable reset timestamps resolve to real epoch ms for accurate cooldowns.
    const refNow = new Date(2026, 11, 23, 18, 0, 0).getTime(); // Dec 23, 2026 18:00 local
    expect(parseResetTimestampMs("2026-12-23T20:00:00Z", refNow)).toBe(Date.parse("2026-12-23T20:00:00Z"));
    expect(parseResetTimestampMs("2h 15m", refNow)).toBe(refNow + (2 * 60 + 15) * 60_000);
    expect(parseResetTimestampMs("6:54 PM", refNow)).toBe(new Date(2026, 11, 23, 18, 54, 0).getTime());
    expect(parseResetTimestampMs("17:30", refNow)).toBe(new Date(2026, 11, 24, 17, 30, 0).getTime());
    expect(parseResetTimestampMs("Dec 25 at 9:54 AM", refNow)).toBe(new Date(2026, 11, 25, 9, 54, 0).getTime());
    expect(parseResetTimestampMs("Jan 2 at 8:00 AM", refNow)).toBe(new Date(2027, 0, 2, 8, 0, 0).getTime());
    expect(parseResetTimestampMs("", refNow)).toBeNull();
  });

  test("stableMarkdownPrefix prevents splitting unclosed code fences mid-stream", () => {
    expect(stableMarkdownPrefix("# Title\n\n```ts\nconst a = 1;\n\nconst b = 2;", true)).toBe("");
    expect(stableMarkdownPrefix("# Title\n\nDone.\n\nPartial", true)).toBe("# Title\n\nDone.\n\n");
    expect(stableMarkdownPrefix("# Title\n\nFinal", false)).toBe("# Title\n\nFinal");
  });

  test("stableMarkdownPrefix keeps incomplete GFM tables out of streaming chunks", () => {
    expect(
      stableMarkdownPrefix("Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nNext", true),
    ).toBe("Intro\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n");
    // A table followed by blank line but with ragged columns is held back.
    expect(stableMarkdownPrefix("Intro\n\n| A | B |\n| --- |\n\nPartial", true)).toBe("Intro\n\n");
  });

  test("unwrapGeminiHref restores local file links, ~/ home paths, and redirect URLs", () => {
    expect(
      unwrapGeminiHref("https://www.google.com/search?q=/home/saboor/.local/bin/gemini-web-acp&authuser=1"),
    ).toBe("file:///home/saboor/.local/bin/gemini-web-acp");
    expect(
      unwrapGeminiHref("https://www.google.com/search?q=~/code/app.ts&authuser=1", "/home/saboor"),
    ).toBe("file:///home/saboor/code/app.ts");
    expect(
      unwrapGeminiHref("https://www.google.com/url?q=file:///tmp/report.md&sa=D"),
    ).toBe("file:///tmp/report.md");
    expect(
      unwrapGeminiHref("https://www.google.com/search?q=t3-thread://v2/env-1/thr-2&authuser=1"),
    ).toBe("t3-thread://v2/env-1/thr-2");
    expect(unwrapGeminiHref("https://example.com/a?q=/x")).toBe("https://example.com/a?q=/x");
    expect(unwrapGeminiHref("https://www.google.com/search?q=gemini+web+acp")).toBe(
      "https://www.google.com/search?q=gemini+web+acp",
    );
  });

  test("AccountPool strictly restricts free accounts to Helium only (never Neon)", () => {
    const client = new FakeBrowserClient();
    const accounts = [
      { id: "pro-1", profile: "pro", user_index: 0, tier: "pro" as const, models: ["gemini-neon", "gemini-helium"], priority: 1 },
      // Even if a free account misconfigures gemini-neon, pool must enforce Helium-only.
      { id: "free-1", profile: "free", user_index: 1, tier: "free" as const, models: ["gemini-neon", "gemini-helium"], priority: 1 },
    ];
    const pool = new AccountPool(accounts, client, defaultConfig().browser);
    try {
      const neonCandidates = pool.selectCandidates(resolveModelSpec("gemini-neon-pool"));
      expect(neonCandidates.map((a) => a.id)).toEqual(["pro-1"]);

      const heliumCandidates = pool.selectCandidates(resolveModelSpec("gemini-helium-pool"));
      expect(heliumCandidates.map((a) => a.id)).toEqual(["free-1"]);
    } finally {
      pool.dispose();
    }
  });
});
