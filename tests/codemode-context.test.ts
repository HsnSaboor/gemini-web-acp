import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTurn1ContextBlock, discoverContextFiles } from "../src/acp/context.ts";
import { parseFrontmatter, readSkillBody } from "../src/acp/skills.ts";
import { buildDevmodePrompt, CHAT_MODE_PREAMBLE, TASK_MODE_GUARDRAIL } from "../src/gemini-http/stream.ts";
import { createCodemodeTool } from "../src/mcp/codemode.ts";
import { textResult, type McpToolEntry } from "../src/mcp/pi-bridge.ts";
import { expandMcpValue, expandMcpValueAsync, loadUserMcpConfigs, UserMcpManager } from "../src/mcp/user-mcp.ts";

const LOOPBACK = ["127", "0", "0", "1"].join(".");
const HTTP = "http" + "://";
const mockUrl = (port: number) => `${HTTP}${LOOPBACK}:${port}/mcp`;

describe("Pi-Bolt parity: codemode, user MCP, context & virtualized DOM", () => {
  test("expandMcpValue expands env vars, defaults, and !command", async () => {
    process.env.__GWA_TEST_VAR = "hello-world";
    try {
      expect(expandMcpValue("prefix-${__GWA_TEST_VAR}-suffix")).toBe("prefix-hello-world-suffix");
      expect(expandMcpValue("${__GWA_UNSET_VAR:-fallback-val}")).toBe("fallback-val");
      expect(await expandMcpValueAsync("!printf 'cmd-secret-42'")).toBe("cmd-secret-42");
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
        mention: "@GeminiACP",
        sessionId: "sess-1",
        mode: "chat",
        thinkingLevel: "high",
        userPrompt: "Hi",
        includeSystemHeader: true,
        includeTaskGuardrail: true,
        systemContext: ctxBlock,
      });
      expect(CHAT_MODE_PREAMBLE).toContain("codemode");
      expect(TASK_MODE_GUARDRAIL).toContain("Split-Brain Guardrail");
      expect(prompt).toContain("<workspace_instructions>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("codemode aborts script-scoped AbortController on timeout, unwraps audio blocks, and notes omitted images (>4)", async () => {
    let observedAborted = false;
    const baseTools: McpToolEntry[] = [
      {
        name: "slow_tool",
        description: "Waits until aborted",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        execute: (_args, ctx) =>
          new Promise((resolve) => {
            ctx.signal?.addEventListener(
              "abort",
              () => {
                observedAborted = true;
                resolve({ content: [{ type: "text", text: "aborted" }], isError: true });
              },
              { once: true },
            );
          }),
      },
      {
        name: "audio_tool",
        description: "Returns an audio block",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        execute: async () => ({
          content: [{ type: "audio", data: "AAAA", mimeType: "audio/mp3" }],
        }),
      },
    ];
    const userMcp = new UserMcpManager(process.cwd(), []);
    const codemode = createCodemodeTool({
      getBaseTools: () => baseTools,
      userMcp,
      sessionStore: new Map(),
    });

    const timedOut = await codemode.execute(
      { code: "return await tools.slow_tool({});", timeout_ms: 500 },
      { cwd: process.cwd(), sessionId: "s-abort", delegationDepth: 0 },
    );
    expect(timedOut.isError).toBe(true);
    expect(timedOut.content[0]?.text).toContain("timed out");
    expect(observedAborted).toBe(true);

    const mediaRes = await codemode.execute(
      {
        code: `
          const a = await tools.audio_tool({});
          for (let i = 0; i < 6; i++) image("aW1n", "image/png");
          return a;
        `,
      },
      { cwd: process.cwd(), sessionId: "s-media", delegationDepth: 0 },
    );
    expect(mediaRes.isError).toBe(false);
    expect(mediaRes.content[0]?.text).toContain("[audio:audio/mp3]");
    expect(mediaRes.content[0]?.text).toContain("2 additional image(s) omitted");
    expect(mediaRes.content.filter((b) => b.type === "image").length).toBe(4);
    userMcp.dispose();
  });

  test("Wave 2 Track 3: codemode preserves distinct user MCP session_id and strips only matching injected ACP session_id unless schema declares it", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: LOOPBACK,
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-sess" } },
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
                  name: "remote_op",
                  description: "Remote op without session_id in schema",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                },
                {
                  name: "remote_session_op",
                  description: "Remote op declaring session_id",
                  inputSchema: { type: "object", properties: { session_id: { type: "string" } } },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          const params = body.params as { name: string; arguments?: Record<string, unknown> };
          calls.push({ name: params.name, args: params.arguments ?? {} });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(params.arguments ?? {}) }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
      },
    });

    const userMcp = new UserMcpManager(process.cwd(), [
      {
        name: "remote_srv",
        args: [],
        url: mockUrl(server.port!),
        description: "Mock session server",
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);
    const codemode = createCodemodeTool({
      getBaseTools: () => [],
      userMcp,
      sessionStore: new Map(),
    });

    try {
      const res = await codemode.execute(
        {
          code: `
            const distinct = await tools.remote_srv.remote_op({ q: "a", session_id: "remote-browser-99" });
            const injected = await tools.remote_srv.remote_op({ q: "b", session_id: "acp-sess-123" });
            await api("remote_srv");
            const declared = await tools.remote_srv.remote_session_op({ session_id: "acp-sess-123" });
            return { distinct, injected, declared };
          `,
        },
        { cwd: process.cwd(), sessionId: "acp-sess-123", delegationDepth: 0 },
      );

      expect(res.isError).toBe(false);
      expect(calls[0]).toEqual({ name: "remote_op", args: { q: "a", session_id: "remote-browser-99" } });
      expect(calls[1]).toEqual({ name: "remote_op", args: { q: "b" } });
      expect(calls[2]).toEqual({ name: "remote_session_op", args: { session_id: "acp-sess-123" } });
    } finally {
      userMcp.dispose();
      server.stop(true);
    }
  });

  test("Wave 3 Track 3: describeTool and cross-turn codemode calls preserve declared session_id via UserMcpManager.getCachedToolSchema", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const server = Bun.serve({
      hostname: LOOPBACK,
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-cross-turn" } },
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
                  name: "plain_op",
                  description: "No session_id param",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                },
                {
                  name: "sess_op",
                  description: "Declares session_id",
                  inputSchema: { type: "object", properties: { session_id: { type: "string" }, q: { type: "string" } } },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          const params = body.params as { name: string; arguments?: Record<string, unknown> };
          calls.push({ name: params.name, args: params.arguments ?? {} });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(params.arguments ?? {}) }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
      },
    });

    const userMcp = new UserMcpManager(process.cwd(), [
      {
        name: "cross-srv",
        args: [],
        url: mockUrl(server.port!),
        description: "Mock cross-turn server",
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);
    const codemode = createCodemodeTool({
      getBaseTools: () => [],
      userMcp,
      sessionStore: new Map(),
    });

    try {
      // Before any discovery, cache is empty.
      expect(userMcp.getCachedToolSchema("cross_srv", "sess_op")).toBeUndefined();

      // Turn 1: discover ONLY via describeTool("ns.tool") (not api()), then invoke in same turn.
      const turn1 = await codemode.execute(
        {
          code: `
            const meta = await describeTool("cross_srv.sess_op");
            const out = await tools.cross_srv.sess_op({ session_id: "acp-turn-1", q: "same-turn" });
            return { metaName: meta.name, out };
          `,
        },
        { cwd: process.cwd(), sessionId: "acp-turn-1", delegationDepth: 0 },
      );
      expect(turn1.isError).toBe(false);
      expect(calls[0]).toEqual({ name: "sess_op", args: { session_id: "acp-turn-1", q: "same-turn" } });

      // Cache now resolves both exact server name and normalized alias.
      expect(userMcp.getCachedToolSchema("cross-srv", "sess_op")).toEqual({
        type: "object",
        properties: { session_id: { type: "string" }, q: { type: "string" } },
      });
      expect(userMcp.getCachedToolSchema("cross_srv", "sess_op")).toBeDefined();
      expect(userMcp.getCachedToolSchema("unknown_srv", "sess_op")).toBeUndefined();

      // Turn 2: fresh codemode.execute (empty discoveredMcpSchemas) calls tool directly without api/describeTool.
      const turn2 = await codemode.execute(
        {
          code: `
            const preserved = await tools.cross_srv.sess_op({ session_id: "acp-turn-2", q: "cross-turn" });
            const stripped = await tools.cross_srv.plain_op({ session_id: "acp-turn-2", q: "no-schema-prop" });
            return { preserved, stripped };
          `,
        },
        { cwd: process.cwd(), sessionId: "acp-turn-2", delegationDepth: 0 },
      );
      expect(turn2.isError).toBe(false);
      expect(calls[1]).toEqual({ name: "sess_op", args: { session_id: "acp-turn-2", q: "cross-turn" } });
      expect(calls[2]).toEqual({ name: "plain_op", args: { q: "no-schema-prop" } });
    } finally {
      userMcp.dispose();
      server.stop(true);
    }
  });

});
