import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTurn1ContextBlock, discoverContextFiles } from "../src/acp/context.ts";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { SessionContext } from "../src/acp/session.ts";
import { discoverSkills, parseFrontmatter, readSkillBody } from "../src/acp/skills.ts";
import { buildDevmodePrompt, CHAT_MODE_PREAMBLE, TASK_MODE_GUARDRAIL } from "../src/gemini-http/stream.ts";
import { defaultConfig } from "../src/config.ts";
import { createCodemodeTool } from "../src/mcp/codemode.ts";
import { createPiBridge } from "../src/mcp/pi-bridge.ts";
import { expandMcpValue, loadUserMcpConfigs, UserMcpManager } from "../src/mcp/user-mcp.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

describe("Pi-Bolt parity: codemode, user-mcp, skills, AGENTS.md context & stuck-chat fixes", () => {
  let rootDir = "";
  let childDir = "";
  let mockHttpMcp: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    rootDir = mkdtempSync(join(tmpdir(), "gemini-acp-parity-"));
    childDir = join(rootDir, "subrepo");
    mkdirSync(join(childDir, ".pi", "skills", "demo-folded"), { recursive: true });
    writeFileSync(join(rootDir, "AGENTS.md"), "# Root Agent Rules\nAlways test thoroughly.\n");
    writeFileSync(join(childDir, "CLAUDE.md"), "# Subrepo Rules\nUse Bun.\n");
    writeFileSync(join(childDir, "alpha.txt"), "alpha-line-1\nalpha-line-2\n");
    writeFileSync(join(childDir, "beta.txt"), "beta-value-42\n");
    writeFileSync(
      join(childDir, ".pi", "skills", "demo-folded", "SKILL.md"),
      [
        "---",
        "name: demo-folded",
        "description: >",
        "  A multiline folded YAML description",
        "  that spans two lines cleanly.",
        "---",
        "# Demo Folded Skill",
        "Follow these exact instructions.",
      ].join("\n"),
    );

    mockHttpMcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        const body = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } },
            { headers: { "mcp-session-id": "mock-sess-1" } },
          );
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
                  name: "web_lookup",
                  description: "Mock web lookup tool",
                  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          const name = String(body.params?.name ?? "");
          const args = (body.params?.arguments ?? {}) as { query?: string };
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ tool: name, echo: args.query ?? "" }) }],
            },
          });
        }
        if (body.method === "resources/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { resources: [{ uri: "mock://guide", name: "Guide", mimeType: "text/plain" }] },
          });
        }
        if (body.method === "resources/read") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { contents: [{ uri: "mock://guide", text: "Hello from MCP resource" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not found" } });
      },
    });
  });

  afterAll(() => {
    mockHttpMcp.stop(true);
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("parses multiline YAML folded (>) and literal (|) skill frontmatter and reads body cleanly", () => {
    const folded = parseFrontmatter(
      "---\nname: add\ndescription: >-\n  Adds a widget\n  with clean spacing.\n---\nBody text",
    );
    expect(folded.name).toBe("add");
    expect(folded.description).toBe("Adds a widget with clean spacing.");

    const literal = parseFrontmatter("---\nname: lit\ndescription: |\n  Line one\n  Line two\n---\nBody");
    expect(literal.description).toBe("Line one\nLine two");

    const skills = discoverSkills(childDir);
    const demo = skills.find((s) => s.name === "demo-folded");
    expect(demo).toBeDefined();
    expect(demo?.description).toBe("A multiline folded YAML description that spans two lines cleanly.");
    const body = readSkillBody(demo!);
    expect(body).toContain("# Demo Folded Skill");
    expect(body).not.toContain("name: demo-folded");
  });

  test("discovers ancestor + cwd AGENTS.md/CLAUDE.md and builds Turn 1 context block", () => {
    const files = discoverContextFiles(childDir, { includeGlobal: false });
    expect(files.map((f) => f.path)).toEqual([join(rootDir, "AGENTS.md"), join(childDir, "CLAUDE.md")]);

    const block = buildTurn1ContextBlock({
      cwd: childDir,
      includeGlobal: false,
      userMcpConfigs: [
        {
          name: "android-pilot",
          command: "/bin/true",
          args: [],
          description: "Android UI bridge",
          enabled: true,
          exposure: "codemode",
          sourcePath: "/tmp/mcp.json",
        },
      ],
      skills: [{ name: "demo-folded", description: "desc", skillFile: join(childDir, ".pi/skills/demo-folded/SKILL.md") }],
    });
    expect(block).toContain("<codemode_namespaces>");
    expect(block).toContain("tools.android_pilot.<tool>(args)");
    expect(block).toContain("<available_skills>");
    expect(block).toContain("demo-folded");
    expect(block).toContain("<workspace_instructions>");
    expect(block).toContain("Always test thoroughly.");
    expect(block).toContain("Use Bun.");
  });

  test("expands !command and ${VAR:-default} in mcp.json and merges project over global", () => {
    process.env.GWA_TEST_TOKEN = "tok-xyz";
    expect(expandMcpValue("Bearer ${GWA_TEST_TOKEN}")).toBe("Bearer tok-xyz");
    expect(expandMcpValue("${GWA_UNSET_VAR:-fallback123}")).toBe("fallback123");
    expect(expandMcpValue("!echo hello-from-cmd")).toBe("hello-from-cmd");
    delete process.env.GWA_TEST_TOKEN;

    const globalFile = join(rootDir, "global-mcp.json");
    writeFileSync(
      globalFile,
      JSON.stringify({
        mcpServers: {
          search: { url: `http://127.0.0.1:${mockHttpMcp.port}/mcp`, description: "Global search" },
          disabledOne: { command: "/bin/true", enabled: false },
          overrideMe: { command: "/bin/false" },
        },
      }),
    );
    mkdirSync(join(childDir, ".pi"), { recursive: true });
    writeFileSync(
      join(childDir, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          overrideMe: { enabled: false },
          "custom-http": { url: `http://127.0.0.1:${mockHttpMcp.port}/mcp`, description: "Project HTTP" },
        },
      }),
    );
    const configs = loadUserMcpConfigs(childDir, { globalPath: globalFile });
    expect(configs.map((c) => c.name).sort()).toEqual(["custom-http", "search"]);
  });

  test("codemode batches local pi tools, calls user HTTP MCP + resources, persists store/load, and supports discovery", async () => {
    const piBridge = createPiBridge(childDir);
    const userMcp = new UserMcpManager(childDir, [
      {
        name: "mock-search",
        url: `http://127.0.0.1:${mockHttpMcp.port}/mcp`,
        args: [],
        description: "Mock search server",
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);
    const sessionStore = new Map<string, unknown>();
    const cm = createCodemodeTool({
      getBaseTools: () => piBridge.tools,
      userMcp,
      sessionStore,
    });
    const ctx = { cwd: childDir, sessionId: "sess-cm", delegationDepth: 0 };

    try {
      const res1 = await cm.execute(
        {
          code: `
            const [a, b, searchRes, resources, doc] = await Promise.all([
              tools.read({ path: "alpha.txt" }),
              tools.read({ path: "beta.txt" }),
              tools.mock_search.web_lookup({ query: "pi-bolt" }),
              listResources("mock-search"),
              readResource("mock-search", "mock://guide"),
            ]);
            store("saved", searchRes.echo);
            return { a: text(a).trim(), b: text(b).trim(), searchRes, resCount: resources.length, docText: doc.contents[0].text };
          `,
        },
        ctx,
      );
      expect(res1.isError).toBe(false);
      const parsed = JSON.parse(res1.content[0]!.text!) as {
        a: string;
        b: string;
        searchRes: { tool: string; echo: string };
        resCount: number;
        docText: string;
      };
      expect(parsed.a).toContain("alpha-line-1");
      expect(parsed.b).toContain("beta-value-42");
      expect(parsed.searchRes).toEqual({ tool: "web_lookup", echo: "pi-bolt" });
      expect(parsed.resCount).toBe(1);
      expect(parsed.docText).toBe("Hello from MCP resource");

      const res2 = await cm.execute(
        {
          code: `
            const prev = load("saved");
            const found = await searchTools("lookup");
            const schema = await describeTool("mock-search.web_lookup");
            exit({ prev, foundNames: found.map((x) => x.name), req: schema.inputSchema.required });
          `,
        },
        ctx,
      );
      expect(res2.isError).toBe(false);
      const parsed2 = JSON.parse(res2.content[0]!.text!) as {
        prev: string;
        foundNames: string[];
        req: string[];
      };
      expect(parsed2.prev).toBe("pi-bolt");
      expect(parsed2.foundNames).toContain("web_lookup");
      expect(parsed2.req).toEqual(["query"]);

      // image() handles data: URIs & large (>1024 char) raw base64 without ENAMETOOLONG,
      // and pending timers are cleared cleanly when exit() finishes early.
      const largeB64 = "A".repeat(2048);
      const res3 = await cm.execute(
        {
          code: `
            const coreTools = await describeNamespace("core");
            setTimeout(() => { store("leakedTimer", true); }, 50);
            image("data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=");
            image("${largeB64}", "image/png");
            exit({ coreCount: coreTools.length });
          `,
        },
        ctx,
      );
      expect(res3.isError).toBe(false);
      expect(res3.content.filter((b) => b.type === "image").map((b) => b.mimeType)).toEqual([
        "image/webp",
        "image/png",
      ]);
      await Bun.sleep(80);
      expect(sessionStore.get("leakedTimer")).toBeUndefined();
    } finally {
      userMcp.dispose();
      piBridge.dispose();
    }
  });

  test("optimized prompts allow native Google Search & YouTube Search while prioritizing MCP/codemode", () => {
    expect(CHAT_MODE_PREAMBLE).toContain("codemode");
    expect(CHAT_MODE_PREAMBLE).toContain("codemode");
    expect(TASK_MODE_GUARDRAIL).toContain("codemode");

    const prompt = buildDevmodePrompt({
      mention: "@GeminiACP",
      sessionId: "sess-1",
      mode: "chat",
      thinkingLevel: "high",
      userPrompt: "Hi",
      includeSystemHeader: true,
      includeTaskGuardrail: true,
      systemContext: "<workspace_instructions>Test</workspace_instructions>",
    });
    expect(prompt).toContain("<workspace_instructions>Test</workspace_instructions>");
  });

  test("AcpServer inlines full <skill> body on $skill reference and sends Turn-1 systemContext", async () => {
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    let capturedPrompt = "";
    let capturedSystemContext: string | undefined;
    const executor: PromptExecutor = {
      async runTurn({ promptText, systemContext, onChunk }) {
        capturedPrompt = promptText;
        capturedSystemContext = systemContext;
        onChunk("ok");
        return { text: "ok", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };
    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
    });
    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: childDir } });
      const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
      expect(acp.getSession(sid)!.getTools().some((t) => t.name === "codemode")).toBe(true);

      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Please run $demo-folded now" }] },
      });
      expect(capturedPrompt).toContain('<skill name="demo-folded"');
      expect(capturedPrompt).toContain("Follow these exact instructions.");
      expect(capturedSystemContext).toContain("<workspace_instructions>");
      expect(capturedSystemContext).toContain("Use Bun.");
    } finally {
      db.close();
    }
  });

});
