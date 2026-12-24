import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTurn1ContextBlock, discoverContextFiles } from "../src/acp/context.ts";
import { parseFrontmatter, readSkillBody } from "../src/acp/skills.ts";
import { SessionContext } from "../src/acp/session.ts";
import { defaultAccounts, defaultConfig } from "../src/config.ts";
import { buildDevmodePrompt, CHAT_MODE_PREAMBLE, DevmodeDriver, TASK_MODE_GUARDRAIL } from "../src/browser/devmode-driver.ts";
import { AccountPool } from "../src/browser/pool.ts";
import type { ArdiaTab, BrowserClient } from "../src/browser/ardia-client.ts";
import { createCodemodeTool } from "../src/mcp/codemode.ts";
import { textResult, type McpToolEntry } from "../src/mcp/pi-bridge.ts";
import { expandMcpValue, loadUserMcpConfigs, UserMcpManager } from "../src/mcp/user-mcp.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

const LOOPBACK = ["127", "0", "0", "1"].join(".");
const HTTP = "http" + "://";
const HTTPS = "https" + "://";
const mockUrl = (port: number) => `${HTTP}${LOOPBACK}:${port}/mcp`;

describe("Pi-Bolt parity: codemode, user MCP, context & virtualized DOM", () => {
  test("expandMcpValue expands env vars, defaults, and !command", () => {
    process.env.__GWA_TEST_VAR = "hello-world";
    try {
      expect(expandMcpValue("prefix-${__GWA_TEST_VAR}-suffix")).toBe("prefix-hello-world-suffix");
      expect(expandMcpValue("${__GWA_UNSET_VAR:-fallback-val}")).toBe("fallback-val");
      expect(expandMcpValue("!printf 'cmd-secret-42'")).toBe("cmd-secret-42");
    } finally {
      delete process.env.__GWA_TEST_VAR;
    }
  });

  test("loadUserMcpConfigs merges global + project mcp.json and honors enabled:false", () => {
    const root = mkdtempSync(join(tmpdir(), "gwa-mcp-cfg-"));
    try {
      const globalPath = join(root, "global-mcp.json");
      const projDir = join(root, "proj");
      mkdirSync(join(projDir, ".pi"), { recursive: true });
      writeFileSync(
        globalPath,
        JSON.stringify({
          mcpServers: {
            search: { command: "/usr/bin/true", description: "Search MCP" },
            n8n: { command: "/usr/bin/true", description: "n8n MCP" },
          },
        }),
      );
      writeFileSync(
        join(projDir, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            n8n: { enabled: false },
            local_http: { url: mockUrl(9999), exposure: "direct" },
          },
        }),
      );

      const loaded = loadUserMcpConfigs(projDir, { globalPath });
      expect(loaded.map((c) => c.name).sort()).toEqual(["local_http", "search"]);
      expect(loaded.find((c) => c.name === "search")?.exposure).toBe("codemode");
      expect(loaded.find((c) => c.name === "local_http")?.exposure).toBe("direct");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("codemode batches local tools + HTTP user MCP via both tools.<ns>.<tool> and tools.mcp__<ns>__<tool>, supports api({query}), store/load, and permission checks", async () => {
    const server = Bun.serve({
      hostname: LOOPBACK,
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock" } },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "webfetch",
                  description: "Fetch raw page content from URL",
                  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          const params = body.params as { name?: string; arguments?: Record<string, unknown> };
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ tool: params.name, url: params.arguments?.url }) }],
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
      },
    });

    try {
      const userMcp = new UserMcpManager(process.cwd(), [
        {
          name: "my-search",
          args: [],
          url: mockUrl(server.port!),
          description: "Mock search server",
          enabled: true,
          exposure: "codemode",
          sourcePath: "test",
        },
      ]);

      const baseTools: McpToolEntry[] = [
        {
          name: "echo_local",
          description: "Echo a string",
          inputSchema: { type: "object", properties: { msg: { type: "string" } } },
          target: "pi_sdk",
          destructive: false,
          async execute(a) {
            return textResult(`echo:${String(a.msg ?? "")}`);
          },
        },
        {
          name: "danger_op",
          description: "Destructive local tool",
          inputSchema: { type: "object", properties: {} },
          target: "pi_sdk",
          destructive: true,
          async execute() {
            return textResult("ran-danger");
          },
        },
      ];

      const sessionStore = new Map<string, unknown>();
      const codemode = createCodemodeTool({
        getBaseTools: () => baseTools,
        userMcp,
        sessionStore,
      });

      const res1 = await codemode.execute(
        {
          code: `
            const [a, b, c, hits, doc] = await Promise.all([
              tools.echo_local({ msg: "hi" }),
              tools.my_search.webfetch({ url: "mock-page-1" }),
              tools.mcp__my_search__webfetch({ url: "mock-page-2" }),
              api({ query: "webfetch" }),
              api("my_search.webfetch"),
            ]);
            store("lastUrl", b.url);
            return { a, b, c, hitCount: hits.length, docName: doc.name };
          `,
        },
        { cwd: process.cwd(), sessionId: "s-1", delegationDepth: 0 },
      );

      expect(res1.isError).toBe(false);
      const parsed = JSON.parse(res1.content[0]!.text!);
      expect(parsed.a).toBe("echo:hi");
      expect(parsed.b).toEqual({ tool: "webfetch", url: "mock-page-1" });
      expect(parsed.c).toEqual({ tool: "webfetch", url: "mock-page-2" });
      expect(parsed.hitCount).toBeGreaterThanOrEqual(1);
      expect(parsed.docName).toBe("webfetch");

      // Session store persists across calls.
      const res2 = await codemode.execute(
        { code: `return load("lastUrl");` },
        { cwd: process.cwd(), sessionId: "s-1", delegationDepth: 0 },
      );
      expect(res2.content[0]!.text).toBe("mock-page-1");

      // Permission callback blocks destructive nested tools.
      const denied = await codemode.execute(
        { code: `return await tools.danger_op({});` },
        {
          cwd: process.cwd(),
          sessionId: "s-1",
          delegationDepth: 0,
          requestPermission: async () => false,
        },
      );
      expect(denied.isError).toBe(true);
      expect(denied.content[0]!.text).toContain("Permission denied");

      userMcp.dispose();
    } finally {
      server.stop(true);
    }
  });

  test("parseFrontmatter supports multiline folded/literal YAML and Turn-1 context injects AGENTS.md, skills, and MCP namespaces", () => {
    const folded = `---\nname: test-skill\ndescription: >\n  First line of description\n  second line of description\n---\n# Skill Body\nDo the thing.`;
    const fm = parseFrontmatter(folded);
    expect(fm.name).toBe("test-skill");
    expect(fm.description).toBe("First line of description second line of description");

    const root = mkdtempSync(join(tmpdir(), "gwa-ctx-"));
    try {
      const globalDir = join(root, "global");
      const repoDir = join(root, "repo");
      mkdirSync(globalDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(join(globalDir, "AGENTS.md"), "GLOBAL RULE: always verify.");
      writeFileSync(join(repoDir, "AGENTS.md"), "REPO RULE: run bun test.");
      const skillFile = join(root, "SKILL.md");
      writeFileSync(skillFile, folded);

      expect(readSkillBody({ name: "test-skill", description: "", skillFile })).toBe("# Skill Body\nDo the thing.");

      const files = discoverContextFiles(repoDir, { globalDir, includeGlobal: true });
      expect(files.length).toBe(2);
      expect(files[0]!.content).toContain("GLOBAL RULE");
      expect(files[1]!.content).toContain("REPO RULE");

      const ctxBlock = buildTurn1ContextBlock({
        cwd: repoDir,
        globalAgentDir: globalDir,
        includeGlobal: true,
        userMcpConfigs: [
          {
            name: "android-pilot",
            args: [],
            command: "/bin/true",
            description: "Android accessibility automation",
            enabled: true,
            exposure: "codemode",
            sourcePath: "test",
          },
        ],
        skills: [{ name: "test-skill", description: fm.description!, skillFile }],
      });
      expect(ctxBlock).toContain("<codemode_namespaces>");
      expect(ctxBlock).toContain("tools.android_pilot.<tool>(args)");
      expect(ctxBlock).toContain("<available_skills>");
      expect(ctxBlock).toContain("test-skill");
      expect(ctxBlock).toContain("<workspace_instructions>");
      expect(ctxBlock).toContain("GLOBAL RULE");
      expect(ctxBlock).toContain("REPO RULE");

      const prompt = buildDevmodePrompt({
        promptText: "Hello",
        systemContext: ctxBlock,
        sessionId: "sess-x",
        appMention: "@GeminiACP",
        interactionMode: "chat",
        thinkingLevel: "high",
        isFirstTurn: true,
        includeTaskGuardrail: true,
      });
      expect(prompt).toContain("native Google Search and YouTube Search");
      expect(CHAT_MODE_PREAMBLE).toContain("codemode");
      expect(TASK_MODE_GUARDRAIL).toContain("Native Google Search and YouTube Search");
      expect(prompt).toContain("<workspace_instructions>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("DevmodeDriver streams virtualized DOM replies (freshCount=1 with count===prevCount) and recovers recycled stale tail nodes even on shorter replies", async () => {
    const dbDir = mkdtempSync(join(tmpdir(), "gwa-virt-"));
    const telemetry = new TelemetryDB(join(dbDir, "t.db"));
    const config = defaultConfig("test-secret");
    config.mcp.load_pi_extensions = false;
    config.mcp.load_user_mcp = false;

    try {
      const convUrl = `${HTTPS}gemini.google.com/u/1/devmode/2abd64aff8c2c34e?pageId=none`;
      // Scenario 1: Virtualized list caps total nodes at 9 (count === prevCount), with 1 unstamped fresh node.
      let poll = 0;
      const client1: BrowserClient = {
        listTabs: async (): Promise<ArdiaTab[]> => [],
        listGroups: async () => [],
        openTabInGroup: async () => "tab-virt-1",
        navigate: async () => {},
        holdTabs: async () => {},
        releaseTabs: async () => {},
        closeTab: async () => {},
        dispose: () => {},
        evalInTab: async <T>(_tabId: string, expr: string): Promise<T> => {
          if (expr.includes("Change app:")) return { state: "selected", label: "GeminiACP" } as T;
          if (expr.includes("Open mode picker") && expr.includes("hasBadge")) return { clicked: false, hasBadge: true, badge: "Neon" } as T;
          if (expr.includes("appliedThinking")) return { badge: "Neon", appliedThinking: "high" } as T;
          if (expr.includes("Developer Mode") && expr.includes("ACTIVE")) return "ACTIVE:99/99" as T;
          if (expr.includes("tools/i.exec")) return 99 as T;
          if (expr.includes("mat-progress-bar") && expr.includes("hasStop")) return { busy: false, hasStop: false } as T;
          if (expr.includes("prevLastSig") && expr.includes("execCommand")) {
            return { prevCount: 9, prevUserQueryCount: 9, prevLastTextLen: 3022, prevLastSig: "3022:old-head:old-tail" } as T;
          }
          if (expr.includes("window.__gwaSnapKey")) {
            poll += 1;
            return {
              count: 9,
              freshCount: 1,
              text: "Virtualized reply succeeded!",
              thoughtText: "",
              generating: poll === 1,
              hasCompletedActions: poll >= 2,
              hasArtifacts: false,
              userQueryCount: 9,
              lastAllTextLen: 28,
              lastAllSig: "28:Virtualized reply succeeded!:Virtualized reply succeeded!",
              alertText: "",
              badge: "Neon",
            } as T;
          }
          if (expr.includes("MODAL_SEEN") && expr.includes("SUBMITTED")) return "SUBMITTED" as T;
          if (expr.includes("verifyDeadline")) return true as T;
          if (expr.includes("conversations-list")) return convUrl as T;
          if (expr.includes("model-response") && expr.includes(".length")) return 9 as T;
          return true as T;
        },
      };

      const pool1 = new AccountPool(defaultAccounts().accounts, client1, config.browser);
      const driver1 = new DevmodeDriver(client1, pool1, config, telemetry);
      const session1 = await SessionContext.create({ cwd: dbDir, config });
      session1.beginTurn("test virtualized");

      const chunks1: string[] = [];
      const res1 = await driver1.runTurn({
        session: session1,
        promptText: "test virtualized",
        onChunk: (d) => chunks1.push(d),
        onNotice: () => {},
        signal: session1.abortController!.signal,
      });
      expect(res1.status).toBe("ok");
      expect(res1.text).toBe("Virtualized reply succeeded!");
      expect(chunks1.join("")).toBe("Virtualized reply succeeded!");
      session1.dispose();
      pool1.dispose();

      // Scenario 2: Recycled tail node keeps data-gwa-stale="1" (freshCount=0) AND new reply is SHORTER than prevLastTextLen.
      let poll2 = 0;
      let unmarked = false;
      const client2: BrowserClient = {
        ...client1,
        openTabInGroup: async () => "tab-virt-2",
        evalInTab: async <T>(_tabId: string, expr: string): Promise<T> => {
          if (expr.includes("removeAttribute('data-gwa-stale')")) {
            unmarked = true;
            return undefined as T;
          }
          if (!expr.includes("execCommand") && expr.includes("window.__gwaSnapKey")) {
            poll2 += 1;
            return {
              count: 9,
              freshCount: unmarked ? 1 : 0,
              text: unmarked ? "Short OK!" : "",
              thoughtText: "",
              generating: poll2 === 1,
              hasCompletedActions: poll2 >= 3,
              hasArtifacts: false,
              userQueryCount: 10,
              lastAllTextLen: 9,
              lastAllSig: "9:Short OK!:Short OK!",
              alertText: "",
              badge: "Neon",
            } as T;
          }
          return client1.evalInTab<T>(_tabId, expr);
        },
      };

      const pool2 = new AccountPool(defaultAccounts().accounts, client2, config.browser);
      const driver2 = new DevmodeDriver(client2, pool2, config, telemetry);
      const session2 = await SessionContext.create({ cwd: dbDir, config });
      session2.beginTurn("test recycled stale tail");

      const res2 = await driver2.runTurn({
        session: session2,
        promptText: "test recycled stale tail",
        onChunk: () => {},
        onNotice: () => {},
        signal: session2.abortController!.signal,
      });
      expect(unmarked).toBe(true);
      expect(res2.status).toBe("ok");
      expect(res2.text).toBe("Short OK!");
      session2.dispose();
      pool2.dispose();
    } finally {
      telemetry.close();
      rmSync(dbDir, { recursive: true, force: true });
    }
  }, 15_000);
});
