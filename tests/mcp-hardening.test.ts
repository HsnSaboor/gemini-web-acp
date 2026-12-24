import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodemodeTool } from "../src/mcp/codemode.ts";
import { loadPiExtensions } from "../src/mcp/extensions.ts";
import { assertPathAllowed, assertSafeBashCommand, redactSecrets } from "../src/mcp/guard.ts";
import { StreamableHttpMcpClient } from "../src/mcp/http-client.ts";
import { createPiBridge, type McpToolEntry } from "../src/mcp/pi-bridge.ts";
import { T3McpProxy } from "../src/mcp/t3-proxy.ts";
import { UserMcpManager } from "../src/mcp/user-mcp.ts";

describe("Track 3 MCP hardening regressions", () => {
  test("guard blocks catastrophic bash commands, null-byte paths, and redacts extended token formats", () => {
    // Catastrophic commands blocked
    expect(() => assertSafeBashCommand("rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("sudo rm -fr /*")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("rm -rf ~")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("rm -rf $HOME/")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand(":(){ :|:& };:")).toThrow(/fork bomb/i);
    expect(() => assertSafeBashCommand("mkfs.ext4 /dev/sda1")).toThrow(/mkfs/i);
    expect(() => assertSafeBashCommand("dd if=/dev/zero of=/dev/nvme0n1 bs=1M")).toThrow(/block device/i);
    expect(() => assertSafeBashCommand("chmod -R 777 /")).toThrow(/chmod/i);

    // Benign commands allowed
    expect(() => assertSafeBashCommand("rm -rf /tmp/my-build-dir")).not.toThrow();
    expect(() => assertSafeBashCommand("rm -rf ./dist")).not.toThrow();
    expect(() => assertSafeBashCommand("chmod -R 755 /tmp/test")).not.toThrow();

    // Null-byte path rejected
    expect(() => assertPathAllowed("foo\0.txt", "/tmp")).toThrow(/null byte/i);

    // Extended secret redaction
    const redacted = redactSecrets(
      "aws=AKIAIOSFODNN7EXAMPLE gh=github_pat_1234567890abcdefghij ant=sk-ant-api03-1234567890abcdefghij npm=npm_1234567890abcdefghij",
    );
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("github_pat_1234567890abcdefghij");
    expect(redacted).not.toContain("sk-ant-api03-1234567890abcdefghij");
    expect(redacted).not.toContain("npm_1234567890abcdefghij");
  });

  test("pi-bridge bash documents max timeout, blocks catastrophic commands, and aborts before spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-pi-hard-"));
    const bridge = createPiBridge(dir, { softTimeoutSec: 15 });
    try {
      const bashTool = bridge.tools.find((t) => t.name === "bash")!;
      const timeoutDesc = (
        (bashTool.inputSchema.properties as Record<string, { description?: string }>).timeout?.description ?? ""
      );
      expect(timeoutDesc).toContain("max 15");

      // Catastrophic command rejected before spawning
      await expect(
        bashTool.execute({ command: "rm -rf /" }, { cwd: dir, sessionId: "s1", delegationDepth: 0 }),
      ).rejects.toThrow(/catastrophic/i);

      // Already-aborted signal returns error immediately without running
      const ac = new AbortController();
      ac.abort();
      const res = await bashTool.execute(
        { command: "echo SHOULD_NOT_RUN" },
        { cwd: dir, sessionId: "s1", delegationDepth: 0, signal: ac.signal },
      );
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain("aborted");
    } finally {
      bridge.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extensions adapter handles undefined return values without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-ext-undef-"));
    const extDir = join(dir, ".pi", "extensions");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, "undef-tool.js"),
      `export const tools = [{ name: "returns_undef", description: "returns undefined", async run() { return undefined; } }];\n`,
    );
    try {
      const loaded = await loadPiExtensions(dir);
      const tool = loaded.find((t) => t.name === "returns_undef")!;
      expect(tool).toBeDefined();
      const res = await tool.execute({}, { cwd: dir, sessionId: "s1", delegationDepth: 0 });
      expect(res.isError).toBe(false);
      expect(res.content[0]?.text).toBe("null");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("StreamableHttpMcpClient retries transient 503 on idempotent tools/list, does not retry mutating tools/call, and wraps invalid JSON", async () => {
    let listCalls = 0;
    let callCalls = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          listCalls += 1;
          if (listCalls === 1) return new Response("Service Unavailable", { status: 503 });
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping_tool" }] } });
        }
        if (body.method === "tools/call") {
          callCalls += 1;
          if (body.params?.name === "bad_json") {
            return new Response("<html>oops</html>", { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response("Bad Gateway", { status: 502 });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const client = new StreamableHttpMcpClient({ url: `http://127.0.0.1:${srv.port}/mcp` });
    try {
      const listed = await client.rpc<{ tools: Array<{ name: string }> }>("tools/list", {});
      expect(listCalls).toBe(2);
      expect(listed.tools[0]?.name).toBe("ping_tool");

      // Mutating tools/call MUST NOT retry on 502
      await expect(client.rpc("tools/call", { name: "mutate", arguments: {} })).rejects.toThrow(/HTTP 502/);
      expect(callCalls).toBe(1);

      // Invalid JSON wraps with descriptive error
      await expect(client.rpc("tools/call", { name: "bad_json", arguments: {} })).rejects.toThrow(/Invalid JSON from MCP endpoint/);
    } finally {
      client.dispose();
      srv.stop(true);
    }
  });

  test("T3McpProxy deduplicates Authorization header, clamps t3_background_wait, and compacts orchestrator_capabilities structuredContent", async () => {
    const captured: { authHeader: string | null; waitTimeout?: number } = { authHeader: null };
    const hugeProviders = Array.from({ length: 10 }, (_, i) => ({
      providerInstanceId: `prov-${i}`,
      driverKind: "acp",
      displayName: `Provider ${i} ${"x".repeat(220)}`,
      canRunChildTask: i < 5,
      models: i < 5 ? [{ id: `m-${i}-a` }, { id: `m-${i}-b` }] : [],
    }));
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        captured.authHeader = req.headers.get("authorization");
        const body = (await req.json()) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "t3_background_wait" }, { name: "orchestrator_capabilities" }] },
          });
        }
        if (body.method === "tools/call" && body.params?.name === "t3_background_wait") {
          captured.waitTimeout = body.params.arguments?.timeoutMs as number | undefined;
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } });
        }
        if (body.method === "tools/call" && body.params?.name === "orchestrator_capabilities") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ providers: hugeProviders }) }],
              structuredContent: { providers: hugeProviders },
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    const proxy = new T3McpProxy({
      url: `http://127.0.0.1:${srv.port}/mcp`,
      authorization: "tok-new",
      headers: { Authorization: "Bearer tok-old", "X-Custom": "1" },
    });
    try {
      await proxy.callTool("t3_background_wait", { timeoutMs: 120_000 }, 0);
      expect(captured.authHeader).toBe("Bearer tok-new");
      expect(captured.waitTimeout).toBe(35_000);

      const capRes = await proxy.callTool("orchestrator_capabilities", {}, 0);
      expect(capRes.isError).toBe(false);
      expect(capRes.structuredContent?.providerCount).toBe(5);
      expect((capRes.structuredContent?.providers as unknown[])?.length).toBe(5);
    } finally {
      proxy.dispose();
      srv.stop(true);
    }
  });

  test("codemode strips injected session_id from inner tool calls and rejects missing image file paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cm-hard-"));
    const seen: { baseArgs: Record<string, unknown> | null; keepArgs: Record<string, unknown> | null } = {
      baseArgs: null,
      keepArgs: null,
    };
    const baseTools: McpToolEntry[] = [
      {
        name: "strict_tool",
        description: "Strict schema without session_id",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args) {
          seen.baseArgs = args;
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
      {
        name: "session_aware_tool",
        description: "Declares session_id explicitly",
        inputSchema: { type: "object", properties: { session_id: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args) {
          seen.keepArgs = args;
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
    ];
    const userMcp = new UserMcpManager(dir, []);
    const cm = createCodemodeTool({
      getBaseTools: () => baseTools,
      userMcp,
      sessionStore: new Map(),
    });
    try {
      const res = await cm.execute(
        {
          code: `
            await tools.strict_tool({ q: "hi", session_id: "sess-123" });
            await tools.session_aware_tool({ session_id: "sess-keep" });
            return "done";
          `,
        },
        { cwd: dir, sessionId: "sess-123", delegationDepth: 0 },
      );
      expect(res.isError).toBe(false);
      expect(seen.baseArgs).toEqual({ q: "hi" });
      expect(seen.keepArgs).toEqual({ session_id: "sess-keep" });

      const missingImg = await cm.execute(
        { code: `image("./does-not-exist.png"); return "ok";` },
        { cwd: dir, sessionId: "sess-123", delegationDepth: 0 },
      );
      expect(missingImg.isError).toBe(true);
      expect(missingImg.content[0]?.text).toContain("Image file not found");
    } finally {
      userMcp.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("StdioMcpClient captures stderr ring buffer on crash, kills hung init process, and UserMcpManager resets overwritten servers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-stdio-hard-"));
    const crashScript = join(dir, "crash-mcp.js");
    writeFileSync(
      crashScript,
      `process.stderr.write("FATAL_CRASH_DETAIL Bearer supersecret123456789\\n"); process.exit(2);\n`,
    );
    const hangScript = join(dir, "hang-mcp.js");
    writeFileSync(hangScript, `setInterval(() => {}, 60_000);\n`);
    const okScript = join(dir, "ok-mcp.js");
    writeFileSync(
      okScript,
      `
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
          } else if (msg.method === "tools/list") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "recovered_tool", description: "ok", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
          }
        }
      });
      `,
    );

    const mgr = new UserMcpManager(dir, [
      {
        name: "crasher",
        command: process.execPath,
        args: [crashScript],
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
      {
        name: "flaky",
        command: process.execPath,
        args: [hangScript],
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);

    try {
      // Crashing server surfaces redacted stderr diagnostic
      await expect(mgr.listTools("crasher", { timeoutMs: 2_000 })).rejects.toThrow(/FATAL_CRASH_DETAIL.*\[REDACTED\]/);

      // Hung init times out and kills the wedged child process cleanly
      await expect(mgr.listTools("flaky", { timeoutMs: 400 })).rejects.toThrow(/timed out/i);

      // Overwriting server config via addServerConfigs disposes old client & clears cache
      mgr.addServerConfigs([
        {
          name: "flaky",
          command: process.execPath,
          args: [okScript],
          enabled: true,
          exposure: "codemode",
          sourcePath: "test",
        },
      ]);
      const recovered = await mgr.listTools("flaky", { timeoutMs: 3_000 });
      expect(recovered.map((t) => t.name)).toEqual(["recovered_tool"]);
    } finally {
      mgr.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
