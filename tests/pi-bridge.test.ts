import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPiExtensions } from "../src/mcp/extensions.ts";
import { assertPathAllowed, getSnapshotDir, isProtectedPath, redactSecrets, SNAPSHOT_DIR, snapshotBeforeMutation } from "../src/mcp/guard.ts";
import { createPiBridge } from "../src/mcp/pi-bridge.ts";
import { T3McpProxy } from "../src/mcp/t3-proxy.ts";

describe("pi-bridge & guard", () => {
  let cwd = "";

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "gemini-acp-pi-"));
    writeFileSync(join(cwd, "a.txt"), "alpha line 1\nalpha line 2\n");
    writeFileSync(join(cwd, "b.txt"), "beta content\n");
    writeFileSync(join(cwd, ".env"), "SECRET_KEY=supersecretvalue12345\n");
  });

  afterAll(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("blocks protected paths and redacts secrets", () => {
    expect(isProtectedPath(".env", cwd)).toBe(true);
    expect(isProtectedPath(".env.production", cwd)).toBe(true);
    expect(isProtectedPath(".env.example", cwd)).toBe(false);
    expect(isProtectedPath(".git/config", cwd)).toBe(true);
    expect(isProtectedPath("~/.ssh/id_rsa", cwd)).toBe(true);
    expect(() => assertPathAllowed(".env", cwd)).toThrow();

    const leaked = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456\nCookie: SAPISID=xyz123; SID=foo\nAPI_KEY=sk-1234567890abcdefghij";
    const clean = redactSecrets(leaked);
    expect(clean).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(clean).not.toContain("xyz123");
    expect(clean).not.toContain("sk-1234567890abcdefghij");
    expect(clean).toContain("[REDACTED]");
  });

  test("exposes real pi SDK tools, snapshots mutations, and reads concurrently", async () => {
    const bridge = createPiBridge(cwd, { softTimeoutSec: 2 });
    try {
      const names = bridge.tools.map((t) => t.name);
      for (const expected of ["read", "write", "edit", "bash", "bash_poll", "bash_kill", "grep", "find", "ls", "read_files"]) {
        expect(names).toContain(expected);
      }
      const ctx = { cwd, sessionId: "s-1", delegationDepth: 0 };

      const editTool = bridge.tools.find((t) => t.name === "edit")!;
      await editTool.execute(
        { path: "a.txt", edits: [{ oldText: "alpha line 1", newText: "ALPHA UPDATED" }] },
        ctx,
      );
      // Snapshots live under tmpdir() keyed by repo hash so repo git status is never dirtied.
      expect(existsSync(join(cwd, SNAPSHOT_DIR))).toBe(false);
      expect(existsSync(getSnapshotDir(cwd))).toBe(true);
      expect(readdirSync(getSnapshotDir(cwd)).length).toBeGreaterThan(0);

      const batchTool = bridge.tools.find((t) => t.name === "read_files")!;
      const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
      writeFileSync(join(cwd, "dot.png"), Buffer.from(png1x1, "base64"));
      const batchRes = await batchTool.execute({ paths: ["a.txt", "b.txt", "dot.png", ".env"] }, ctx);
      const batchText = batchRes.content[0]?.text ?? "";
      expect(batchText).toContain("ALPHA UPDATED");
      expect(batchText).toContain("beta content");
      expect(batchText).toContain("ERROR");
      expect(batchText).not.toContain("supersecretvalue12345");
      // Image content block returned by pi read() must be preserved verbatim.
      const imgBlock = batchRes.content.find((b) => b.type === "image");
      expect(imgBlock?.mimeType).toBe("image/png");
      expect(imgBlock?.data?.length).toBeGreaterThan(20);

      const grepTool = bridge.tools.find((t) => t.name === "grep")!;
      const grepRes = await grepTool.execute({ pattern: "ALPHA UPDATED", path: cwd }, ctx);
      expect(grepRes.content[0]?.text ?? "").toContain("a.txt");
    } finally {
      bridge.dispose();
    }
  });

  test("detaches long-running bash at soft timeout and supports poll + kill", async () => {
    const bridge = createPiBridge(cwd, { softTimeoutSec: 1 });
    try {
      const ctx = { cwd, sessionId: "s-1", delegationDepth: 0 };
      const bashTool = bridge.tools.find((t) => t.name === "bash")!;
      const pollTool = bridge.tools.find((t) => t.name === "bash_poll")!;
      const killTool = bridge.tools.find((t) => t.name === "bash_kill")!;

      const quick = await bashTool.execute({ command: "echo hi-there" }, ctx);
      expect(quick.content[0]?.text).toContain("hi-there");

      const slow = await bashTool.execute({ command: "echo started; sleep 30" }, ctx);
      const parsed = JSON.parse(slow.content[0]?.text ?? "{}") as { status: string; job_id: string };
      expect(parsed.status).toBe("running");
      expect(parsed.job_id).toMatch(/^job-/);

      const polled = await pollTool.execute({ job_id: parsed.job_id, wait_sec: 0 }, ctx);
      expect(polled.content[0]?.text).toContain("started");

      const killed = await killTool.execute({ job_id: parsed.job_id }, ctx);
      expect(killed.content[0]?.text).toContain("Killed");
    } finally {
      bridge.dispose();
    }
  });

  test("loadPiExtensions preserves multimodal image blocks via shared normalizer", async () => {
    const extDir = join(cwd, ".pi", "extensions");
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, "img-ext.ts"),
      `export const tools = [{
        name: "ext_snap",
        description: "Returns an image block",
        async run() {
          return {
            content: [
              { type: "text", text: "snap ok" },
              { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=" }
            ]
          };
        }
      }];\n`,
    );
    const extTools = await loadPiExtensions(cwd);
    const snap = extTools.find((t) => t.name === "ext_snap");
    expect(snap).toBeDefined();
    const res = await snap!.execute({}, { cwd, sessionId: "s-1", delegationDepth: 0 });
    expect(res.content[0]?.text).toBe("snap ok");
    expect(res.content[1]?.type).toBe("image");
    expect(res.content[1]?.mimeType).toBe("image/png");

    // Snapshot retention bounds tmpdir snapshot dir to maxSnapshots files without dirtying repo.
    const snapCwd = mkdtempSync(join(tmpdir(), "gemini-acp-snap-"));
    try {
      writeFileSync(join(snapCwd, "f.txt"), "v1");
      for (let i = 0; i < 6; i++) {
        snapshotBeforeMutation(snapCwd, "f.txt", 3);
        await Bun.sleep(2);
      }
      expect(existsSync(join(snapCwd, SNAPSHOT_DIR))).toBe(false);
      expect(readdirSync(getSnapshotDir(snapCwd)).length).toBeLessThanOrEqual(3);
    } finally {
      rmSync(snapCwd, { recursive: true, force: true });
      rmSync(getSnapshotDir(snapCwd), { recursive: true, force: true });
    }
  });

  test("blocks symlinks to protected paths, enforces guard on grep/find/ls, and preserves source-code Cookie regex literals", async () => {
    const envLink = join(cwd, "innocent-link.txt");
    symlinkSync(join(cwd, ".env"), envLink);
    expect(isProtectedPath("innocent-link.txt", cwd)).toBe(true);
    expect(() => assertPathAllowed("innocent-link.txt", cwd)).toThrow();

    const codeLine = '[/\\b((?:Set-)?Cookie:\\s+)[A-Za-z0-9_.-]+=[^\\r\\n]+/gi, "$1[REDACTED]"],';
    expect(redactSecrets(codeLine)).toBe(codeLine);
    expect(redactSecrets("Cookie: session_id=topsecretvalue123")).toBe("Cookie: [REDACTED]");

    const bridge = createPiBridge(cwd, { softTimeoutSec: 2 });
    try {
      const ctx = { cwd, sessionId: "s-guard", delegationDepth: 0 };
      const grepTool = bridge.tools.find((t) => t.name === "grep")!;
      await expect(grepTool.execute({ pattern: "SECRET", path: ".env" }, ctx)).rejects.toThrow(/protected path/i);
    } finally {
      bridge.dispose();
    }

    // Nested non-existent write path beneath a symlinked protected directory must also be blocked.
    const fakeSsh = join(cwd, ".ssh");
    mkdirSync(fakeSsh, { recursive: true });
    symlinkSync(fakeSsh, join(cwd, "ssh-alias"));
    expect(isProtectedPath("ssh-alias/nested/new-key", cwd)).toBe(true);
  });

  test("T3McpProxy preserves multimodal image blocks verbatim and avoids Error: Error: double-prefixing", async () => {
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const mockT3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/call" && body.params?.name === "html_preview") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                { type: "text", text: "Preview captured" },
                { type: "image", mimeType: "image/png", data: png1x1 },
              ],
            },
          });
        }
        return new Response("upstream failure", { status: 500 });
      },
    });

    try {
      const proxy = new T3McpProxy({ url: `http://127.0.0.1:${mockT3.port}/mcp` });
      const okRes = await proxy.callTool("html_preview", { html: "<h1>Hi</h1>" }, 0);
      expect(okRes.isError).toBe(false);
      expect(okRes.content[0]?.text).toBe("Preview captured");
      expect(okRes.content[1]).toEqual({ type: "image", mimeType: "image/png", data: png1x1 });

      const errRes = await proxy.callTool("failing_tool", {}, 0);
      expect(errRes.isError).toBe(true);
      const errText = errRes.content[0]?.text ?? "";
      expect(errText).toContain("T3 proxy error calling 'failing_tool': MCP HTTP 500");
      expect(errText).not.toContain("Error: Error:");
    } finally {
      mockT3.stop(true);
    }
  });

  test("JobRegistry.kill terminates process-group grandchildren, read_files sets isError when all fail, and T3McpProxy sends DELETE + preserves structuredContent", async () => {
    const bridge = createPiBridge(cwd, { softTimeoutSec: 1 });
    try {
      // 1. Process-group kill cleans up grandchildren spawned inside bash
      const job = bridge.jobs.spawn("sleep 30 & echo child=$!; wait", cwd);
      let match: RegExpExecArray | null = null;
      for (let i = 0; i < 80; i += 1) {
        match = /child=(\d+)/.exec(job.output);
        if (match) break;
        await Bun.sleep(25);
      }
      expect(match?.[1]).toBeTruthy();
      const childPid = Number(match![1]);
      expect(bridge.jobs.kill(job.id)).toBe(true);
      await job.donePromise;
      await Bun.sleep(60);
      let childAlive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        childAlive = false;
      }
      expect(childAlive).toBe(false);

      // 2. read_files returns isError: true when every requested file fails
      const readFilesTool = bridge.tools.find((t) => t.name === "read_files")!;
      const allFail = await readFilesTool.execute(
        { paths: ["does-not-exist-1.txt", "does-not-exist-2.txt"] },
        { cwd, sessionId: "s-rf", delegationDepth: 0 },
      );
      expect(allFail.isError).toBe(true);
      expect(allFail.content[0]?.text).toContain("ERROR:");
    } finally {
      bridge.dispose();
    }

    // 3. T3McpProxy preserves structuredContent, custom headers, outputSchema, and sends DELETE on dispose()
    let sawDelete = false;
    let sawCustomHeader = "";
    const mockServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        sawCustomHeader = req.headers.get("x-t3-custom") || sawCustomHeader;
        if (req.method === "DELETE") {
          sawDelete = req.headers.get("mcp-session-id") === "t3-sess-del-1";
          return new Response(null, { status: 204 });
        }
        const body = (await req.json()) as { id?: number; method?: string };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25", capabilities: {} } }),
            { headers: { "content-type": "application/json", "mcp-session-id": "t3-sess-del-1" } },
          );
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "structured_tool",
                  description: "Returns structured content",
                  inputSchema: { type: "object", properties: {} },
                  outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: "done", title: "Result", annotations: { audience: ["assistant"] } }],
              structuredContent: { ok: true, count: 42 },
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const proxy = new T3McpProxy({
        url: `http://127.0.0.1:${mockServer.port}/mcp`,
        headers: { "x-t3-custom": "hello-t3" },
      });
      const listed = await proxy.listTools();
      expect(listed[0]?.outputSchema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });
      const res = await proxy.callTool("structured_tool", {}, 0);
      expect(res.isError).toBe(false);
      expect(res.structuredContent).toEqual({ ok: true, count: 42 });
      expect(res.content[0]?.title).toBe("Result");
      expect(res.content[0]?.annotations).toEqual({ audience: ["assistant"] });
      expect(sawCustomHeader).toBe("hello-t3");
      proxy.dispose();
      await Bun.sleep(50);
      expect(sawDelete).toBe(true);
    } finally {
      mockServer.stop(true);
    }
  });

  test("normalizeContentBlocks synthesizes JSON text from structuredContent, snapshotBeforeMutation avoids same-ms collisions, and T3McpProxy guards nested tool_call + exposure header", async () => {
    const { normalizeContentBlocks } = await import("../src/mcp/pi-bridge.ts");
    const resultUtils = await import("../src/mcp/result-utils.ts");
    expect(resultUtils.normalizeContentBlocks).toBe(normalizeContentBlocks);
    expect(resultUtils.textResult("ok")).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    const { resolveT3Endpoint } = await import("../src/mcp/t3-proxy.ts");

    // 1. Synthesize text block when content is empty and structuredContent is present.
    const norm = normalizeContentBlocks({
      content: [],
      structuredContent: { status: "ok", items: [1, 2, 3] },
    });
    expect(norm.content.length).toBe(1);
    expect(norm.content[0]?.type).toBe("text");
    expect(norm.content[0]?.text).toContain('"status":"ok"');
    expect(norm.structuredContent).toEqual({ status: "ok", items: [1, 2, 3] });

    // 2. Same-ms snapshots produce distinct filenames.
    const snapDir = mkdtempSync(join(tmpdir(), "gemini-acp-snap-uniq-"));
    try {
      writeFileSync(join(snapDir, "doc.txt"), "v1");
      const s1 = snapshotBeforeMutation(snapDir, "doc.txt");
      const s2 = snapshotBeforeMutation(snapDir, "doc.txt");
      expect(s1).not.toBeNull();
      expect(s2).not.toBeNull();
      expect(s1).not.toBe(s2);
    } finally {
      rmSync(snapDir, { recursive: true, force: true });
    }

    // 3. resolveT3Endpoint intentionally omits t3-tool-exposure so T3 lists ALL tools
    // (with deferred-proxy, T3 hides html_preview/html_render behind tool_search/tool_call).
    const resolved = resolveT3Endpoint([
      {
        name: "t3-code",
        env: [
          { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9999/mcp" },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: "tok" },
          { name: "T3_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" },
        ],
      },
    ]);
    expect(resolved?.headers).toBeUndefined();

    // 4. T3McpProxy recursion guard blocks nested tool_call({ name: "delegate_task" }) at max depth.
    const proxy = new T3McpProxy({ url: "http://127.0.0.1:1/mcp", maxDelegationDepth: 2 });
    const blocked = await proxy.callTool("tool_call", { name: "delegate_task", arguments: {} }, 2);
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("Recursion guard");
    expect(blocked.content[0]?.text).toContain("delegate_task");
  });
});
