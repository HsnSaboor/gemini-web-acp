import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodemodeTool } from "../src/mcp/codemode.ts";
import { loadPiExtensions } from "../src/mcp/extensions.ts";
import {
  assertPathAllowed,
  assertSafeBashCommand,
  isProtectedGlob,
  isProtectedPath,
  redactSecrets,
  snapshotBeforeMutation,
} from "../src/mcp/guard.ts";
import { parseSseJsonRpcResponse, StreamableHttpMcpClient } from "../src/mcp/http-client.ts";
import { createPiBridge, normalizeContentBlocks, type McpToolEntry } from "../src/mcp/pi-bridge.ts";
import { resolveT3Endpoint, T3McpProxy } from "../src/mcp/t3-proxy.ts";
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
      // Compacted orchestrator_capabilities deletes structuredContent so it never violates outputSchema.
      expect(capRes.structuredContent).toBeUndefined();
      const compacted = JSON.parse(capRes.content[0]?.text ?? "{}") as {
        providerCount?: number;
        providers?: unknown[];
      };
      expect(compacted.providerCount).toBe(5);
      expect(compacted.providers?.length).toBe(5);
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

  test("Wave 1 Track 3: hardened guard (rm variants, .git, gemini-web-acp config, JSON secret, Cookie header)", () => {
    // Multiline, split flags, wrapper prefixes, quoted targets, second-arg targets
    expect(() => assertSafeBashCommand("echo hi\nrm -r -f '/'")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("/bin/rm -f -r /tmp/safe \"$HOME\"")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("command \\rm --recursive --force '~/*'")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env FOO=1 /usr/bin/rm -rf /*")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("echo ok\nchmod -R 777 /")).toThrow(/chmod/i);

    // Protected paths: .git itself, .git/objects, .config/gemini-web-acp/config.json & cookies
    expect(isProtectedPath(".git", "/tmp/repo")).toBe(true);
    expect(isProtectedPath(".git/HEAD", "/tmp/repo")).toBe(true);
    expect(isProtectedPath("/home/user/.config/gemini-web-acp/config.json", "/tmp/repo")).toBe(true);
    expect(isProtectedPath("/home/user/.config/gemini-web-acp/cookies", "/tmp/repo")).toBe(true);

    // JSON secret redaction + Cookie line-start header redaction without corrupting mid-line source code
    const jsonText = '{"secret": "super-secret-value-99999", "ok": "hello"}';
    const redJson = redactSecrets(jsonText);
    expect(redJson).not.toContain("super-secret-value-99999");
    expect(redJson).toContain("[REDACTED]");

    const srcLine = 'const re = /Cookie: foo=bar/gi;';
    expect(redactSecrets(srcLine)).toBe(srcLine);
    expect(redactSecrets("Cookie: sid=abc123456")).toBe("Cookie: [REDACTED]");

    // snapshotBeforeMutation skips directories cleanly without throwing
    const dir = mkdtempSync(join(tmpdir(), "gwa-snap-dir-"));
    try {
      mkdirSync(join(dir, "subdir"));
      expect(snapshotBeforeMutation(dir, "subdir")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 Track 3: pi-bridge drain timeout, bash_poll NaN/abort, read_files cap, .git grep/find block, structuredContent & URI redaction", async () => {
    // normalizeContentBlocks redacts structuredContent leaves and resource_link.uri credentials
    const norm = normalizeContentBlocks({
      content: [
        { type: "resource_link", uri: "https://user:supersecretpass@example.com/file.txt" },
      ],
      structuredContent: {
        nested: { token: "Bearer abcdefghijklmnop123456" },
      },
    });
    expect(norm.content[0]?.uri).toBe("https://[REDACTED]@example.com/file.txt");
    expect((norm.structuredContent?.nested as { token?: string })?.token).toBe("Bearer [REDACTED]");

    const dir = mkdtempSync(join(tmpdir(), "gwa-pi-w1-"));
    const bridge = createPiBridge(dir, { softTimeoutSec: 2 });
    try {
      const ctx = { cwd: dir, sessionId: "s-w1", delegationDepth: 0 };
      const bashTool = bridge.tools.find((t) => t.name === "bash")!;
      const pollTool = bridge.tools.find((t) => t.name === "bash_poll")!;
      const readFilesTool = bridge.tools.find((t) => t.name === "read_files")!;
      const grepTool = bridge.tools.find((t) => t.name === "grep")!;
      const findTool = bridge.tools.find((t) => t.name === "find")!;

      // .git traversal blocked in grep and find
      await expect(grepTool.execute({ pattern: "x", path: ".git" }, ctx)).rejects.toThrow(/protected path/i);
      await expect(findTool.execute({ pattern: ".git/*" }, ctx)).rejects.toThrow(/protected path/i);

      // read_files enforces 50-path cap
      const tooMany = Array.from({ length: 55 }, (_, i) => `f-${i}.txt`);
      const capRes = await readFilesTool.execute({ paths: tooMany }, ctx);
      expect(capRes.isError).toBe(true);
      expect(capRes.content[0]?.text).toContain("at most 50");

      // bash returns aborted error when signal fires mid-wait
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const abortedRes = await bashTool.execute({ command: "sleep 10" }, { ...ctx, signal: ac.signal });
      expect(abortedRes.isError).toBe(true);
      expect(abortedRes.content[0]?.text).toContain("aborted");

      // bash_poll handles NaN wait_sec safely (defaults to 10s, finishes fast on quick job)
      const job = bridge.jobs.spawn("echo quick-poll", dir);
      const pollRes = await pollTool.execute({ job_id: job.id, wait_sec: Number.NaN }, ctx);
      expect(pollRes.isError).toBe(false);
      expect(pollRes.content[0]?.text).toContain("quick-poll");

      // Background child inheriting stdout/stderr does not hang job.donePromise past 500ms drain timeout
      const t0 = Date.now();
      const bgJob = bridge.jobs.spawn("(sleep 5) & echo done-parent", dir);
      await bgJob.donePromise;
      expect(Date.now() - t0).toBeLessThan(2500);
      expect(bgJob.done).toBe(true);
      expect(bgJob.output).toContain("done-parent");
    } finally {
      bridge.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 Track 3: StreamableHttpMcpClient session-expiry guards, header protection, and SSE fallback id guard", async () => {
    // parseSseJsonRpcResponse matches string/number id and ignores fallback with mismatched id
    const mismatchSse = 'event: message\ndata: {"jsonrpc":"2.0","id":999,"result":{"wrong":true}}\n\n';
    expect(() => parseSseJsonRpcResponse(mismatchSse, 1)).toThrow(/Empty or unparseable SSE/);
    const strIdSse = 'event: message\ndata: {"jsonrpc":"2.0","id":"42","result":{"ok":true}}\n\n';
    expect(parseSseJsonRpcResponse<{ ok: boolean }>(strIdSse, 42).result?.ok).toBe(true);

    // Without an active mcp-session-id, a generic "session" error MUST NOT trigger re-init or retry
    let initCalls = 0;
    let callCalls = 0;
    let sawSpoofedSession = false;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.headers.get("mcp-session-id") === "spoofed") sawSpoofedSession = true;
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          initCalls += 1;
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/call") {
          callCalls += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32000, message: "database session locked" },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const client = new StreamableHttpMcpClient({
      url: `http://127.0.0.1:${srv.port}/mcp`,
      headers: { "MCP-Session-Id": "spoofed", "X-Custom": "ok" },
    });
    try {
      await expect(client.rpc("tools/call", { name: "x", arguments: {} })).rejects.toThrow(/database session locked/);
      expect(initCalls).toBe(1);
      expect(callCalls).toBe(1);
      expect(sawSpoofedSession).toBe(false);
    } finally {
      client.dispose();
      srv.stop(true);
    }
  });

  test("Wave 1 Track 3: T3McpProxy nested tool_call clamping, non-Bearer auth scheme, outputSchema omission, and HTTP exposure header", async () => {
    const seen: { auth: string | null; nestedTimeout?: unknown } = { auth: null };
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.auth = req.headers.get("authorization");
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
            result: {
              tools: [
                {
                  name: "orchestrator_capabilities",
                  inputSchema: { type: "object", properties: {} },
                  outputSchema: { type: "object", properties: { providers: { type: "array" } } },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          const nested = body.params?.arguments?.arguments as Record<string, unknown> | undefined;
          seen.nestedTimeout = nested?.timeoutMs;
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "ok" }] } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const proxy = new T3McpProxy({
      url: `http://127.0.0.1:${srv.port}/mcp`,
      authorization: "Basic dXNlcjpwYXNz",
    });
    const prevExposure = process.env.T3_ACP_MCP_TOOL_EXPOSURE;
    process.env.T3_ACP_MCP_TOOL_EXPOSURE = "deferred-proxy";
    try {
      const listed = await proxy.listTools();
      expect(listed[0]?.outputSchema).toBeUndefined();

      await proxy.callTool(
        "tool_call",
        { name: "t3_thread_wait", arguments: { threadId: "t1", timeoutMs: 180_000 } },
        0,
      );
      expect(seen.auth).toBe("Basic dXNlcjpwYXNz");
      expect(seen.nestedTimeout).toBe(35_000);

      const resolved = resolveT3Endpoint([{ name: "t3-code", url: "http://127.0.0.1:9999/mcp" }]);
      expect(resolved?.headers).toBeUndefined();
    } finally {
      if (prevExposure === undefined) delete process.env.T3_ACP_MCP_TOOL_EXPOSURE;
      else process.env.T3_ACP_MCP_TOOL_EXPOSURE = prevExposure;
      proxy.dispose();
      srv.stop(true);
    }
  });

  test("Wave 1 Track 3: codemode prototype stripping, throwing timer catch, base64 check, structuredContent & raw read, PascalCase lookup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cm-w1-"));
    const baseTools: McpToolEntry[] = [
      {
        name: "read",
        description: "read raw file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          return { content: [{ type: "text", text: '{"raw": true}' }] };
        },
      },
      {
        name: "read_files",
        description: "read multiple",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          return { content: [{ type: "text", text: "ok" }], structuredContent: { count: 2 } };
        },
      },
    ];
    const userMcp = new UserMcpManager(dir, []);
    const cm = createCodemodeTool({ getBaseTools: () => baseTools, userMcp, sessionStore: new Map() });
    try {
      const res = await cm.execute(
        {
          code: `
            const rawRead = await tools.read({ path: "a.json" });
            const structRes = await tools.ReadFiles({});
            setTimeout(() => { throw new Error("boom-in-timer"); }, 5);
            await new Promise((r) => setTimeout(r, 30));
            return {
              rawReadType: typeof rawRead,
              structRes,
              consoleProto: Object.getPrototypeOf(console),
            };
          `,
        },
        { cwd: dir, sessionId: "s-w1", delegationDepth: 0 },
      );
      expect(res.isError).toBe(false);
      const outText = res.content[0]?.text ?? "";
      expect(outText).toContain("[error]");
      expect(outText).toContain("boom-in-timer");
      expect(outText).toContain('"rawReadType": "string"');
      expect(outText).toContain('"count": 2');
      expect(outText).toContain('"consoleProto": null');

      const badB64 = await cm.execute(
        { code: `image("not valid base64!!!"); return "ok";` },
        { cwd: dir, sessionId: "s-w1", delegationDepth: 0 },
      );
      expect(badB64.isError).toBe(true);
      expect(badB64.content[0]?.text).toContain("valid file path, data URI, or base64");
    } finally {
      userMcp.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 Track 3: extensions skip reservedNames collisions and UserMcpManager deduplicates listTools & prefers exact name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-ext-w1-"));
    const extDir = join(dir, ".pi", "extensions");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, "b-ext.js"),
      `export const tools = [{ name: "read", async run() { return "shadow"; } }, { name: "z_custom", async run() { return "z"; } }];\n`,
    );
    writeFileSync(
      join(extDir, "a-ext.js"),
      `export const tools = [{ name: "a_custom", async run() { return "a"; } }];\n`,
    );
    let listRpcCount = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          listRpcCount += 1;
          await Bun.sleep(40);
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "t1" }] } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const mgr = new UserMcpManager(dir, [
      { name: "my-srv", url: `http://127.0.0.1:${srv.port}/mcp`, args: [], enabled: true, exposure: "codemode", sourcePath: "t" },
      { name: "my_srv", url: `http://127.0.0.1:${srv.port}/mcp`, args: [], enabled: true, exposure: "codemode", sourcePath: "t" },
    ]);
    try {
      const loaded = await loadPiExtensions(dir, new Set(["read"]));
      expect(loaded.map((t) => t.name)).toEqual(["a_custom", "z_custom"]);

      // Exact name precedence over normalized alias collision
      expect(mgr.resolveServerName("my-srv")).toBe("my-srv");
      expect(mgr.resolveServerName("my_srv")).toBe("my_srv");

      // Single-flight listTools deduplication
      const [l1, l2] = await Promise.all([mgr.listTools("my-srv"), mgr.listTools("my-srv")]);
      expect(l1.length).toBe(1);
      expect(l2.length).toBe(1);
      expect(listRpcCount).toBe(1);
    } finally {
      mgr.dispose();
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2 Track 3: hasCatastrophicRm blocks sudo/env wrapper flags that take a separate argument", () => {
    const blocked = [
      "sudo -u root rm -rf /",
      "sudo -g wheel rm -rf /",
      "sudo -C 3 -D /tmp rm -rf /",
      "sudo -R / -T 10 rm -rf ~",
      "sudo -h localhost -p prompt -r role -t type rm -rf /",
      "env -u HOME rm -rf /",
      "env -C /tmp rm -rf /",
      "env --unset HOME rm -rf /",
      "env --unset=HOME rm -rf /",
      "env --chdir /tmp rm -rf /",
      "sudo -u root env -u HOME rm -rf /",
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeBashCommand(cmd)).toThrow(/Blocked catastrophic bash command/);
    }
    expect(() => assertSafeBashCommand("sudo -u root ls -la /")).not.toThrow();
    expect(() => assertSafeBashCommand("env -u HOME rm -rf ./dist")).not.toThrow();
  });

  test("Wave 3 Track 3: hasCatastrophicRm blocks leading inline env assignments without env wrapper", () => {
    const blocked = [
      "LC_ALL=C rm -rf /",
      "FOO=1 rm -rf ~",
      "FOO=1 BAR=baz rm -rf /*",
      "LC_ALL=C sudo -u root rm -rf /",
      "FOO=bar command \\rm -rf $HOME/",
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeBashCommand(cmd)).toThrow(/Blocked catastrophic bash command/);
    }
    expect(() => assertSafeBashCommand("LC_ALL=C rm -rf ./dist")).not.toThrow();
    expect(() => assertSafeBashCommand("FOO=1 ls -la /")).not.toThrow();
  });

  test("Wave 4 Track 3: isProtectedGlob and wrapPiTool block protected globs/patterns in grep and find", async () => {
    const blockedGlobs = [
      ".git/**",
      "**/.git/*",
      ".ssh/**",
      "**/.ssh/id_rsa",
      ".aws/**",
      "**/.aws/credentials",
      ".config/gemini-web-acp/**",
      "**/gemini-web-acp/config.json",
      "**/gemini-web-acp/cookies/**",
      ".npmrc",
      "**/.pypirc",
      ".env",
      "**/.env",
      ".env.*",
      ".env.local",
      "{.env.example,.env.local}",
      "**/id_rsa",
      "id_ed25519",
      "id_ecdsa",
      "id_dsa",
      "**/credentials.json",
      "secrets.json",
      "*.pem",
      "**/*.key",
      "certs/*.p12",
      "*.pfx",
      "**/*.{pem,crt}",
    ];
    for (const g of blockedGlobs) {
      expect(isProtectedGlob(g)).toBe(true);
    }

    const allowedGlobs = [
      "*.ts",
      "src/**/*.ts",
      ".env.example",
      "**/.env.sample",
      ".env.template",
      "{.env.example,.env.template}",
      ".github/**",
      ".gitignore",
      "package.json",
      "primary_key.sql",
    ];
    for (const g of allowedGlobs) {
      expect(isProtectedGlob(g)).toBe(false);
    }

    const dir = mkdtempSync(join(tmpdir(), "gwa-glob-w4-"));
    writeFileSync(join(dir, ".env.example"), "API_URL=https://example.com\n");
    writeFileSync(join(dir, "app.ts"), "export const ok = 1;\n");
    const bridge = createPiBridge(dir);
    try {
      const grepTool = bridge.tools.find((t) => t.name === "grep")!;
      const findTool = bridge.tools.find((t) => t.name === "find")!;
      const ctx = { cwd: dir, sessionId: "s-w4-glob", delegationDepth: 0 };

      await expect(grepTool.execute({ pattern: "API", glob: "**/.env*" }, ctx)).rejects.toThrow(
        /Access blocked for protected path/,
      );
      await expect(grepTool.execute({ pattern: "BEGIN", glob: "*.pem" }, ctx)).rejects.toThrow(
        /Access blocked for protected path/,
      );
      await expect(findTool.execute({ pattern: "**/id_rsa" }, ctx)).rejects.toThrow(
        /Access blocked for protected path/,
      );
      await expect(findTool.execute({ pattern: "**/.ssh/*" }, ctx)).rejects.toThrow(
        /Access blocked for protected path/,
      );

      // Safe .env.example template glob is allowed.
      const okGrep = await grepTool.execute({ pattern: "API_URL", glob: ".env.example" }, ctx);
      expect(okGrep.isError).toBeFalsy();
      expect(okGrep.content[0]?.text).toContain("API_URL");
    } finally {
      bridge.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 4 Track 3: assertSafeBashCommand blocks mkfs, dd, and chmod with inline env assignments and wrapper flags", () => {
    const blocked = [
      "FOO=1 mkfs.ext4 /dev/sda",
      "sudo -u root mkfs.ext4 /dev/sda",
      "LC_ALL=C /sbin/mkfs.xfs /dev/nvme0n1",
      "env -u HOME dd if=/dev/zero of=/dev/sda",
      "FOO=1 sudo -u root dd if=/dev/zero of=/dev/nvme0n1 bs=1M",
      "FOO=1 chmod -R 777 /",
      "sudo -u root chmod -R 777 /",
      'env -u HOME chmod --recursive 777 "/*"',
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeBashCommand(cmd)).toThrow(/Blocked catastrophic bash command/);
    }

    expect(() => assertSafeBashCommand("FOO=1 dd if=/dev/zero of=./test.img bs=1M count=1")).not.toThrow();
    expect(() => assertSafeBashCommand("FOO=1 chmod -R 777 ./dist")).not.toThrow();
    expect(() => assertSafeBashCommand("sudo -u root chmod -R 755 /tmp/test")).not.toThrow();
  });

  test("Wave 4 Track 3: StreamableHttpMcpClient throws on ensureInitialized and rpc after dispose()", async () => {
    let initCalls = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          initCalls += 1;
          await Bun.sleep(40);
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } },
            { headers: { "mcp-session-id": "sid-w4" } },
          );
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    try {
      // 1. Dispose while ensureInitialized() is in-flight -> must reject instead of returning undefined.
      const inFlightClient = new StreamableHttpMcpClient({ url: `http://127.0.0.1:${srv.port}/mcp` });
      const initPromise = inFlightClient.ensureInitialized(5_000);
      await Bun.sleep(10);
      inFlightClient.dispose();
      await expect(initPromise).rejects.toThrow(/disposed/i);
      expect(initCalls).toBe(1);

      // 2. Subsequent ensureInitialized() and rpc() after dispose() must immediately throw.
      await expect(inFlightClient.ensureInitialized(5_000)).rejects.toThrow(/disposed/i);
      await expect(inFlightClient.rpc("tools/list")).rejects.toThrow(/disposed/i);
      expect(initCalls).toBe(1);
    } finally {
      srv.stop(true);
    }
  });

  test("Wave 4 Track 3: StdioMcpClient.ensureInitialized .catch() does not clobber a concurrently restarted process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-stdio-w4-"));
    const markerFile = join(dir, "attempt.txt");
    const serverScript = join(dir, "fake-mcp.ts");
    writeFileSync(
      serverScript,
      `import { existsSync, writeFileSync } from "node:fs";
const marker = process.env.MARKER_FILE!;
const isFirst = !existsSync(marker);
if (isFirst) writeFileSync(marker, "1");
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      if (isFirst) {
        process.exit(1);
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_ok", description: "ok", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    }
  }
}
`,
    );

    const mgr = new UserMcpManager(dir, [
      {
        name: "flaky-stdio",
        command: process.execPath,
        args: [serverScript],
        env: { MARKER_FILE: markerFile },
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);
    try {
      // First attempt exits during initialize; immediately restart a second attempt on failure.
      await expect(mgr.listTools("flaky-stdio")).rejects.toThrow();
      const tools = await mgr.listTools("flaky-stdio");
      expect(tools.map((t) => t.name)).toEqual(["ping_ok"]);
      // Verify the restarted process remains healthy and was not killed by the first attempt's .catch().
      const toolsAgain = await mgr.listTools("flaky-stdio");
      expect(toolsAgain.map((t) => t.name)).toEqual(["ping_ok"]);
    } finally {
      mgr.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 5 Track 3: isProtectedGlob brace/wildcard hardening, quoted/path/env -S bash bypasses, and resource.uri redaction", () => {
    // 1. Single-item braces before multi-option braces + over-cap brace expansion (fail closed)
    expect(isProtectedGlob("{src}/{foo,.env}")).toBe(true);
    expect(isProtectedGlob("{a}/*.{txt,pem}")).toBe(true);
    expect(isProtectedGlob("{a}/.{x,git}/config")).toBe(true);
    const manyBranches = `{${Array.from({ length: 65 }, (_, i) => `a${i}`).join(",")},.env}`;
    expect(isProtectedGlob(manyBranches)).toBe(true);

    // 2. Leading wildcards targeting .env
    expect(isProtectedGlob("*.env")).toBe(true);
    expect(isProtectedGlob("**/*.env")).toBe(true);
    expect(isProtectedGlob("**.env")).toBe(true);
    expect(isProtectedGlob(".env.example")).toBe(false);
    expect(isProtectedGlob("src/**/*.ts")).toBe(false);

    // 3. Quoted inline env assignments, path-qualified/quoted wrappers, and env -S / --split-string
    expect(() => assertSafeBashCommand('FOO="bar baz" rm -rf /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('env FOO="bar baz" mkfs.ext4 /dev/sda')).toThrow(/mkfs/i);
    expect(() => assertSafeBashCommand('FOO="a b" dd if=/dev/zero of=/dev/sda')).toThrow(/block device/i);
    expect(() => assertSafeBashCommand('FOO="a b" chmod -R 777 /')).toThrow(/chmod/i);
    expect(() => assertSafeBashCommand("/usr/bin/sudo rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('"rm" -rf /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('env -S "rm -rf /"')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('env --split-string="mkfs.ext4 /dev/sda"')).toThrow(/mkfs/i);
    expect(() => assertSafeBashCommand('env -S "FOO=1 sudo rm -rf /"')).toThrow(/catastrophic/i);
    // Safe commands remain allowed
    expect(() => assertSafeBashCommand('FOO="bar baz" echo hello')).not.toThrow();
    expect(() => assertSafeBashCommand('env -S "echo safe"')).not.toThrow();

    // 4. normalizeContentBlocks redacts resource.uri credentials
    const normalized = normalizeContentBlocks({
      content: [
        {
          type: "resource",
          resource: {
            uri: "https://alice:supersecret@example.com/data?api_key=sk-live-12345",
            text: "ok",
          },
        },
      ],
    });
    const resBlock = normalized.content[0] as { type: string; resource?: { uri?: string; text?: string } };
    expect(resBlock.type).toBe("resource");
    expect(resBlock.resource?.uri).not.toContain("supersecret");
    expect(resBlock.resource?.uri).not.toContain("sk-live-12345");

    // Wave 6 Track 3: partial/adjacent quotes, quoted flags, bundled env -iS, glob char classes, and non-credential @ in URI query
    expect(() => assertSafeBashCommand('"/bin/"rm -rf /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('r""m -rf /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('rm -rf ""/')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('env "-S" "rm -rf /"')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('sudo "-u" root rm -rf /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('env -iS "rm -rf /"')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('rm "-rf" /')).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand('chmod "-R" 777 /')).toThrow(/chmod/i);

    expect(isProtectedGlob("[.]env")).toBe(true);
    expect(isProtectedGlob(".[e]nv")).toBe(true);
    expect(isProtectedGlob("*.[p]em")).toBe(true);
    expect(isProtectedGlob("[.x]env")).toBe(true);
    expect(isProtectedGlob("src/[a-z]*.ts")).toBe(false);

    const emailQueryNorm = normalizeContentBlocks({
      content: [
        {
          type: "resource",
          resource: { uri: "https://example.com?email=alice@example.com", text: "ok" },
        },
      ],
    });
    const emailRes = emailQueryNorm.content[0] as { resource?: { uri?: string } };
    expect(emailRes.resource?.uri).toBe("https://example.com?email=alice@example.com");

    // Wave 7 Track 3: bundled short flags ending in value flags + range before literal bracket class
    expect(() => assertSafeBashCommand("sudo -Eu root rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env -iu HOME rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("sudo -Eu root echo safe")).not.toThrow();
    expect(isProtectedGlob("[a-z]/[.x]env")).toBe(true);
    expect(isProtectedGlob("src/[0-9]*/[._]npmrc")).toBe(true);
    expect(isProtectedGlob("[a-z]/src/[0-9]*.ts")).toBe(false);

    // Wave 8 Track 3: attached inline short-flag values must NOT skip the next command token
    expect(() => assertSafeBashCommand("sudo -uroot rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("sudo -groot rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("sudo -uuser rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env -uHOME_u rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env -C/tmp/u rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("sudo -uroot echo safe")).not.toThrow();

    // Wave 9 Track 3: env -u/-C values containing 'S' must NOT trigger -S split-string expansion
    expect(() => assertSafeBashCommand("env -uSfoo rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env -CSfoo rm -rf /")).toThrow(/catastrophic/i);
    expect(() => assertSafeBashCommand("env -uSfoo echo safe")).not.toThrow();
  });

  test("Wave 7 Track 3: codemode blocks destructive execution after permission resolves post-abort, and wrapPiTool honors aborted signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w7-abort-"));
    try {
      let destructiveExecuted = false;
      const userMcp = new UserMcpManager(dir);
      const writeTool: McpToolEntry = {
        name: "write",
        description: "write file",
        inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
        target: "pi_sdk",
        destructive: true,
        async execute() {
          destructiveExecuted = true;
          return { content: [{ type: "text", text: "wrote" }] };
        },
      };
      const cm = createCodemodeTool({
        getBaseTools: () => [writeTool],
        userMcp,
        sessionStore: new Map(),
      });

      const ac = new AbortController();
      let permResolver!: (v: boolean) => void;
      const runPromise = cm.execute(
        { code: `return await tools.write({ path: "a.txt", content: "hi" });`, timeout_ms: 5000 },
        {
          cwd: dir,
          sessionId: "sess-w7-abort",
          delegationDepth: 0,
          signal: ac.signal,
          requestPermission: () =>
            new Promise<boolean>((resolve) => {
              permResolver = resolve;
            }),
        },
      );
      await new Promise((r) => setTimeout(r, 20));
      ac.abort();
      permResolver(true);
      const res = await runPromise;
      expect(res.isError).toBe(true);
      expect(destructiveExecuted).toBe(false);

      // Direct wrapPiTool aborted signal check
      const piBridge = createPiBridge(dir);
      const piWrite = piBridge.tools.find((t) => t.name === "write")!;
      const abortedAc = new AbortController();
      abortedAc.abort();
      const targetFile = join(dir, "should-not-exist.txt");
      const piRes = await piWrite.execute(
        { path: targetFile, content: "nope" },
        { cwd: dir, sessionId: "sess-w7-abort", delegationDepth: 0, signal: abortedAc.signal },
      );
      expect(piRes.isError).toBe(true);
      expect(existsSync(targetFile)).toBe(false);

      // Wave 8 Track 3: already-aborted signal must NOT execute synchronous prefix of codemode script
      destructiveExecuted = false;
      const preAbortedRes = await cm.execute(
        { code: `return await tools.write({ path: "b.txt", content: "hi" });`, timeout_ms: 5000 },
        {
          cwd: dir,
          sessionId: "sess-w8-preabort",
          delegationDepth: 0,
          signal: abortedAc.signal,
        },
      );
      expect(preAbortedRes.isError).toBe(true);
      expect(destructiveExecuted).toBe(false);

      // Wave 8 Track 3: StreamableHttpMcpClient.ensureInitialized with already-aborted signal aborts without connecting
      const httpClient = new StreamableHttpMcpClient({
        url: "http://127.0.0.1:1/mcp",
      });
      await expect(httpClient.ensureInitialized(500, abortedAc.signal)).rejects.toThrow(/abort/i);

      // Wave 10 Track 3: expandMcpValueAsync kills grandchild processes and bounds stream drain on timeout
      const { expandMcpValueAsync } = await import("../src/mcp/user-mcp.ts");
      const expandStart = Date.now();
      const expanded = await expandMcpValueAsync("!sleep 5; echo late", { timeoutMs: 200 });
      expect(expanded).toBe("");
      expect(Date.now() - expandStart).toBeLessThan(2000);

      // Wave 11 Track 3: dangling symlink to protected target must be blocked
      const { symlinkSync } = await import("node:fs");
      const danglingEnvLink = join(dir, "safe.txt");
      symlinkSync(".env", danglingEnvLink);
      expect(isProtectedPath(danglingEnvLink, dir)).toBe(true);
      expect(() => assertPathAllowed(danglingEnvLink, dir)).toThrow(/protected path/i);

      // Wave 11 Track 3: read_files aborts immediately when ctx.signal is already aborted
      const readFilesTool = piBridge.tools.find((t) => t.name === "read_files")!;
      const rfRes = await readFilesTool.execute(
        { paths: [join(dir, "nonexistent.txt")] },
        { cwd: dir, sessionId: "sess-w11-rf", delegationDepth: 0, signal: abortedAc.signal },
      );
      expect(rfRes.isError).toBe(true);
      expect(rfRes.content[0]?.text).toMatch(/aborted/i);

      // Wave 11 Track 3: async setTimeout callback rejection in codemode is caught instead of unhandled
      const asyncTimerRes = await cm.execute(
        {
          code: `setTimeout(async () => { throw new Error("async timer boom"); }, 5); await new Promise((r) => setTimeout(r, 40)); return "ok";`,
          timeout_ms: 5000,
        },
        { cwd: dir, sessionId: "sess-w11-timer", delegationDepth: 0 },
      );
      expect(asyncTimerRes.isError).toBeFalsy();
      expect(asyncTimerRes.content[0]?.text).toContain("async timer boom");

      // Wave 11 Track 3: UserMcpManager resource methods redact credentialed URIs
      const resSrv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const body = (await req.json()) as { id?: unknown; method?: string };
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-11-25", capabilities: {} },
            });
          }
          if (body.method === "resources/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { resources: [{ uri: "postgres://admin:supersecret@db.local/prod", name: "db" }] },
            });
          }
          if (body.method === "resources/read") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                contents: [
                  { uri: "postgres://admin:supersecret@db.local/prod", text: "ok" },
                ],
              },
            });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
        },
      });
      try {
        const resMgr = new UserMcpManager(dir, [
          {
            name: "dbres",
            url: `http://127.0.0.1:${resSrv.port}/mcp`,
            args: [],
            enabled: true,
            exposure: "codemode",
            sourcePath: "test",
          },
        ]);
        const listed = await resMgr.listResources("dbres");
        expect(listed[0]?.uri).not.toContain("supersecret");
        expect(listed[0]?.uri).toContain("[REDACTED]");
        const readOut = (await resMgr.readResource("dbres", "postgres://db.local/prod")) as {
          contents?: Array<{ uri?: string }>;
        };
        expect(readOut.contents?.[0]?.uri).not.toContain("supersecret");
        expect(readOut.contents?.[0]?.uri).toContain("[REDACTED]");
        resMgr.dispose();
      } finally {
        resSrv.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2B: resolveT3Endpoint strips t3-direct-tools, T3McpProxy invalidates tools cache, UserMcpManager negative-caches listTools & preserves outputSchema, and extensions emit unique call IDs", async () => {
    // 1. resolveT3Endpoint strips t3-direct-tools (case-insensitive) alongside exposure headers
    const resolved = resolveT3Endpoint([
      {
        name: "t3-code",
        url: "http://127.0.0.1:9999/mcp",
        headers: {
          "T3-Direct-Tools": "t3_thread_list",
          "T3-Tool-Exposure": "deferred-proxy",
          "X-T3-MCP-Tool-Exposure": "deferred-proxy",
          "X-Keep": "yes",
        },
      },
    ]);
    expect(resolved?.headers).toEqual({ "X-Keep": "yes" });

    // 2. T3McpProxy.invalidateToolsCache() forces re-fetch on next listTools()
    let t3ListCalls = 0;
    const t3Srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          t3ListCalls += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: `tool_v${t3ListCalls}` }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const proxy = new T3McpProxy({ url: `http://127.0.0.1:${t3Srv.port}/mcp` });
    try {
      expect((await proxy.listTools()).map((t) => t.name)).toEqual(["tool_v1"]);
      expect((await proxy.listTools()).map((t) => t.name)).toEqual(["tool_v1"]);
      expect(t3ListCalls).toBe(1);
      proxy.invalidateToolsCache();
      expect((await proxy.listTools()).map((t) => t.name)).toEqual(["tool_v2"]);
      expect(t3ListCalls).toBe(2);
    } finally {
      proxy.dispose();
      t3Srv.stop(true);
    }

    // 3. UserMcpManager negative-caches failed listTools, clears on refresh, and preserves outputSchema
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave2b-"));
    let userListCalls = 0;
    let shouldFail = true;
    const userSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } });
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          userListCalls += 1;
          if (shouldFail) {
            return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "offline" } });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "ping",
                  description: "Ping",
                  inputSchema: { type: "object", properties: {} },
                  outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    const mgr = new UserMcpManager(dir, [
      {
        name: "flaky",
        url: `http://127.0.0.1:${userSrv.port}/mcp`,
        args: [],
        enabled: true,
        exposure: "codemode",
        sourcePath: "test",
      },
    ]);
    try {
      await expect(mgr.listTools("flaky")).rejects.toThrow("offline");
      await expect(mgr.listTools("flaky")).rejects.toThrow("offline");
      expect(userListCalls).toBe(1);

      shouldFail = false;
      const specs = await mgr.listTools("flaky", { refresh: true });
      expect(userListCalls).toBe(2);
      expect(specs[0]?.outputSchema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });

      // 4. Extension tool call IDs include random suffix so same-ms calls do not collide
      const extDir = join(dir, ".pi", "extensions");
      mkdirSync(extDir, { recursive: true });
      writeFileSync(
        join(extDir, "id-ext.ts"),
        `export const tools = [{
          name: "echo_id",
          description: "Returns call id",
          inputSchema: { type: "object", properties: {} },
          execute: async (id) => ({ content: [{ type: "text", text: id }] }),
        }];`,
      );
      const loaded = await loadPiExtensions(dir);
      const echo = loaded.find((t) => t.name === "echo_id");
      expect(echo).toBeDefined();
      const ctx = { cwd: dir, sessionId: "test-session", delegationDepth: 0 };
      const results = await Promise.all(Array.from({ length: 8 }, () => echo!.execute({}, ctx)));
      const ids = results.map((r) => r.content[0]?.text ?? "");
      expect(ids.every((id) => /^ext-\d+-[0-9a-f]{8}$/.test(id))).toBe(true);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      mgr.dispose();
      userSrv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 7B-1: codemode handles resource image blobs, bmp/avif/svg MIME types, and does not leak isError images", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w7b1-cm-"));
    const bmpPath = join(dir, "a.bmp");
    const avifPath = join(dir, "b.avif");
    const svgPath = join(dir, "c.svg");
    writeFileSync(bmpPath, Buffer.from("BMfake"));
    writeFileSync(avifPath, Buffer.from("aviffake"));
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const pngB64 = "iVBORw0KGgo=";
    const baseTools: McpToolEntry[] = [
      {
        name: "resource_img_tool",
        description: "returns resource image blob with data URI",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          return {
            content: [
              {
                type: "resource",
                resource: {
                  uri: "file:///tmp/shot.png",
                  mimeType: "image/png",
                  blob: `data:image/png;base64,${pngB64}`,
                },
              },
            ],
          };
        },
      },
      {
        name: "error_with_img_tool",
        description: "returns isError true with an image",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          return {
            isError: true,
            content: [
              { type: "text", text: "boom" },
              { type: "image", data: "LEAKED_DATA", mimeType: "image/png" },
            ],
          };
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
            const r = await tools.resource_img_tool({});
            let caught = "";
            try { await tools.error_with_img_tool({}); } catch (e) { caught = String(e.message || e); }
            image(${JSON.stringify(bmpPath)});
            image(${JSON.stringify(avifPath)});
            image(${JSON.stringify(svgPath)});
            return { r, caught };
          `,
        },
        { cwd: dir, sessionId: "s-w7b1", delegationDepth: 0 },
      );
      expect(res.isError).toBe(false);
      const outText = res.content[0]?.text ?? "";
      expect(outText).toContain("[resource image: file:///tmp/shot.png]");
      expect(outText).not.toContain(pngB64);
      expect(outText).toContain("boom");

      const images = res.content.filter((b) => b.type === "image") as Array<{ type: string; data: string; mimeType: string }>;
      expect(images.length).toBe(4);
      expect(images.some((i) => i.data === "LEAKED_DATA")).toBe(false);
      expect(images[0]).toEqual({ type: "image", data: pngB64, mimeType: "image/png" });
      expect(images[1]?.mimeType).toBe("image/bmp");
      expect(images[2]?.mimeType).toBe("image/avif");
      expect(images[3]?.mimeType).toBe("image/svg+xml");
    } finally {
      userMcp.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 7B-1: T3McpProxy formats timeout errors clearly with 52s html_preview hint", async () => {
    const proxy = new T3McpProxy({ url: "http://127.0.0.1:1/mcp" });
    const seenTimeouts: Array<{ name: string; timeoutMs: number }> = [];
    const internalClient = (proxy as unknown as {
      client: { rpc: (method: string, params: { name: string }, timeoutMs: number) => Promise<unknown> };
    }).client;
    internalClient.rpc = async (_method, params, timeoutMs) => {
      seenTimeouts.push({ name: params.name, timeoutMs });
      const err = new Error(`MCP HTTP tools/call timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      throw err;
    };
    try {
      const previewRes = await proxy.callTool("html_preview", { html: "<p>hi</p>" }, 0);
      expect(previewRes.isError).toBe(true);
      expect(previewRes.content[0]?.text).toContain("html_preview");
      expect(previewRes.content[0]?.text).toContain("52000ms");
      expect(previewRes.content[0]?.text).toContain("chrome-headless-shell");

      const otherRes = await proxy.callTool("t3_thread_list", {}, 0);
      expect(otherRes.isError).toBe(true);
      expect(otherRes.content[0]?.text).toContain("t3_thread_list");
      expect(otherRes.content[0]?.text).toContain("45000ms");
      expect(otherRes.content[0]?.text).not.toContain("chrome-headless-shell");

      expect(seenTimeouts).toEqual([
        { name: "html_preview", timeoutMs: 52_000 },
        { name: "t3_thread_list", timeoutMs: 45_000 },
      ]);
    } finally {
      proxy.dispose();
    }
  });
});
