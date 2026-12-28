import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { parseSseJsonRpcResponse } from "../src/mcp/http-client.ts";
import {
  DEFAULT_MCP_OUTPUT_MAX_BYTES,
  limitMcpTextOutput,
  pruneSpillDir,
} from "../src/mcp/output-limit.ts";
import { startMcpServer, type McpSessionLike } from "../src/mcp/server.ts";
import type { McpToolEntry } from "../src/mcp/result-utils.ts";

/** Checks that a JS string contains no lone UTF-16 surrogates and no U+FFFD replacement chars. */
function assertValidUnicode(str: string): void {
  expect(str.includes("\uFFFD")).toBe(false);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
      i++;
    } else {
      expect(code >= 0xdc00 && code <= 0xdfff).toBe(false);
    }
  }
}

/** Parses all JSON-RPC envelopes from an SSE response body. */
function parseAllSseMessages(sseText: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const block of sseText.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      out.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
    }
  }
  return out;
}

describe("Wave 1B: limitMcpTextOutput (UTF-8-safe middle truncation & spill)", () => {
  test("under-limit pass-through performs zero disk I/O and returns unchanged", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "gwa-spill-under-"));
    const nonexistentSpillDir = join(baseDir, "should-not-be-created");
    try {
      const exact20k = "x".repeat(DEFAULT_MCP_OUTPUT_MAX_BYTES);
      const res = limitMcpTextOutput(exact20k, { spillDir: nonexistentSpillDir });
      expect(res.truncated).toBe(false);
      expect(res.text).toBe(exact20k);
      expect(res.originalBytes).toBe(DEFAULT_MCP_OUTPUT_MAX_BYTES);
      expect(res.omittedChars).toBe(0);
      expect(res.spillPath).toBeUndefined();
      expect(existsSync(nonexistentSpillDir)).toBe(false);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test("UTF-8 multi-byte safety: emojis, Arabic, and CJK never split mid-sequence or mid-surrogate", () => {
    const spillDir = mkdtempSync(join(tmpdir(), "gwa-spill-utf8-"));
    try {
      const sample =
        "HEAD-🚀🔥🎉-مرحبا بالعالم-日本語テスト中文测试한국어-".repeat(20) +
        "TAIL-✨🌙📖-السلام عليكم-漢字テスト";
      const totalCodePoints = Array.from(sample).length;

      // Sweep across multiple byte caps hitting every possible UTF-8 byte alignment (mod 4)
      for (const maxBytes of [61, 62, 63, 64, 125, 126, 127, 128, 255]) {
        const res = limitMcpTextOutput(sample, { maxBytes, spillDir });
        expect(res.truncated).toBe(true);
        expect(res.spillPath).toBeDefined();
        assertValidUnicode(res.text);

        // Spill file must contain exact original text byte-for-byte
        expect(readFileSync(res.spillPath!, "utf8")).toBe(sample);

        // Marker format and omittedChars accuracy
        const expectedMarker = `\n\n… [${res.omittedChars} chars truncated — full output saved to ${res.spillPath} (read with offset/limit)] …\n\n`;
        expect(res.text).toContain(expectedMarker);
        const [head, tail] = res.text.split(expectedMarker);
        expect(head).toBeDefined();
        expect(tail).toBeDefined();
        expect(Buffer.byteLength(head!, "utf8") + Buffer.byteLength(tail!, "utf8")).toBeLessThanOrEqual(maxBytes);
        expect(Array.from(head!).length + res.omittedChars + Array.from(tail!).length).toBe(totalCodePoints);
        expect(sample.startsWith(head!)).toBe(true);
        expect(sample.endsWith(tail!)).toBe(true);
      }
    } finally {
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  test("lazy pruning removes expired files (>2h) and caps file count without deleting fresh spill", () => {
    const spillDir = mkdtempSync(join(tmpdir(), "gwa-spill-prune-"));
    try {
      const now = Date.now();
      const oldFile = join(spillDir, "old-expired.txt");
      writeFileSync(oldFile, "old content");
      const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000);
      utimesSync(oldFile, threeHoursAgo, threeHoursAgo);

      // Seed 6 recent files with increasing mtimes
      for (let i = 0; i < 6; i++) {
        const p = join(spillDir, `recent-${i}.txt`);
        writeFileSync(p, `recent-${i}`);
        const t = new Date(now - (10 - i) * 1000);
        utimesSync(p, t, t);
      }

      // Trigger spill with maxFiles=5 -> expired file removed + oldest recent files trimmed, fresh kept
      const payload = "L".repeat(2048);
      const res = limitMcpTextOutput(payload, {
        maxBytes: 256,
        spillDir,
        spillMaxAgeMs: 2 * 60 * 60 * 1000,
        spillMaxFiles: 5,
      });

      expect(res.truncated).toBe(true);
      expect(res.spillPath).toBeDefined();
      expect(existsSync(res.spillPath!)).toBe(true);
      expect(existsSync(oldFile)).toBe(false);
      const remaining = readdirSync(spillDir).filter((f) => f.endsWith(".txt"));
      expect(remaining.length).toBeLessThanOrEqual(5);

      // Direct pruneSpillDir call with maxAgeMs=0 and forcePrune: true prunes everything older than now+1
      const removed = pruneSpillDir(spillDir, 0, 100, Date.now() + 1000, undefined, { forcePrune: true });
      expect(removed).toBe(remaining.length);
      expect(readdirSync(spillDir).filter((f) => f.endsWith(".txt")).length).toBe(0);
    } finally {
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  test("creates spill dir with 0o700, spill files with 0o600, and throttles pruning within 60s unless forcePrune is set", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "gwa-spill-sec-"));
    const spillDir = join(baseDir, "nested-spill");
    try {
      const payload = "S".repeat(2048);
      const first = limitMcpTextOutput(payload, { maxBytes: 256, spillDir, spillMaxFiles: 10 });
      expect(first.truncated).toBe(true);
      expect(first.spillPath).toBeDefined();

      if (process.platform !== "win32") {
        expect(statSync(spillDir).mode & 0o777).toBe(0o700);
        expect(statSync(first.spillPath!).mode & 0o777).toBe(0o600);
      }

      // Add an expired file after the initial prune; a throttled prune within 60s should skip it
      const expired = join(spillDir, "expired-during-throttle.txt");
      writeFileSync(expired, "stale");
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
      utimesSync(expired, threeHoursAgo, threeHoursAgo);

      const second = limitMcpTextOutput(payload, { maxBytes: 256, spillDir, spillMaxFiles: 10 });
      expect(second.truncated).toBe(true);
      expect(existsSync(expired)).toBe(true);

      // forcePrune: true bypasses the 60s throttle
      const third = limitMcpTextOutput(payload, {
        maxBytes: 256,
        spillDir,
        spillMaxFiles: 10,
        forcePrune: true,
      });
      expect(third.truncated).toBe(true);
      expect(existsSync(expired)).toBe(false);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe("Wave 1B: MCP server output limiting, progress notifications, and cooperative abort", () => {
  function makeMockSession(tools: McpToolEntry[], sessionId = "sess-wave1b"): McpSessionLike {
    return {
      sessionId,
      cwd: tmpdir(),
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () => tools,
    };
  }

  test("applies limitMcpTextOutput to large bash output without double-truncating, while preserving JSON/structured tools", async () => {
    const spillDir = mkdtempSync(join(tmpdir(), "gwa-srv-spill-"));
    const cfg = defaultConfig("wave1b-secret-0123456789");
    cfg.mcp.port = 0;

    const bigText = "START-LINE\n" + "🚀 Arabic مرحبا CJK 日本語 payload line\n".repeat(900) + "END-LINE";
    const bigJson = JSON.stringify({
      status: "running",
      job_id: "job-123",
      items: Array.from({ length: 600 }, (_, i) => ({ id: i, v: "x".repeat(40) })),
    });

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "mock bash",
        inputSchema: { type: "object", properties: { mode: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args) {
          return { content: [{ type: "text", text: args.mode === "json" ? bigJson : bigText }] };
        },
      },
      {
        name: "structured_tool",
        description: "returns structuredContent",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: { data: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          const text = "S".repeat(30_000);
          return { content: [{ type: "text", text }], structuredContent: { data: text } };
        },
      },
    ];

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => makeMockSession(tools),
      spillDir,
    });

    try {
      // 1) Large plain-text bash output gets 20 KiB middle-truncation + spill file (not 120k double-truncation)
      const resText = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bash", arguments: { mode: "text" } },
        }),
      });
      expect(resText.status).toBe(200);
      const jsonText = (await resText.json()) as { result: { content: Array<{ text?: string }> } };
      const out = jsonText.result.content[0]?.text ?? "";
      assertValidUnicode(out);
      expect(out).toContain("START-LINE");
      expect(out).toContain("END-LINE");
      expect(out).toContain("chars truncated — full output saved to ");
      expect(out).not.toContain("tool output truncated at 120000 chars");

      const pathMatch = /full output saved to ([^\s)]+)/.exec(out);
      expect(pathMatch?.[1]).toBeDefined();
      expect(readFileSync(pathMatch![1]!, "utf8")).toBe(bigText);

      // 2) Valid JSON bash output remains parseable JSON
      const resJson = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "bash", arguments: { mode: "json" } },
        }),
      });
      const jsonParsed = (await resJson.json()) as { result: { content: Array<{ text?: string }> } };
      const parsedPayload = JSON.parse(jsonParsed.result.content[0]?.text ?? "{}") as {
        status?: string;
        items?: unknown[];
      };
      expect(parsedPayload.status).toBe("running");
      expect(parsedPayload.items?.length).toBe(600);

      // 3) Structured tool with outputSchema is never middle-truncated
      const resStruct = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "structured_tool", arguments: {} },
        }),
      });
      const structJson = (await resStruct.json()) as { result: { content: Array<{ text?: string }> } };
      expect(structJson.result.content[0]?.text?.length).toBe(30_000);
    } finally {
      srv.stop();
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  test("emits monotonic notifications/progress over SSE when _meta.progressToken is present, and skips when absent", async () => {
    const cfg = defaultConfig("wave1b-progress-0123456789");
    cfg.mcp.port = 0;

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "slow mock bash",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute(_args, ctx) {
          await Bun.sleep(95);
          return { content: [{ type: "text", text: `done (aborted=${Boolean(ctx.signal?.aborted)})` }] };
        },
      },
    ];

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => makeMockSession(tools),
      progressHeartbeatMs: 25,
    });

    try {
      // With progressToken -> SSE with monotonic notifications/progress + final response
      const sseRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "bash",
            arguments: {},
            _meta: { progressToken: "tok-wave1b" },
          },
        }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseBody = await sseRes.text();

      const messages = parseAllSseMessages(sseBody);
      const progressEvents = messages.filter((m) => m.method === "notifications/progress");
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);

      let prev = -Infinity;
      for (const ev of progressEvents) {
        const p = ev.params as { progressToken?: unknown; progress?: number };
        expect(p.progressToken).toBe("tok-wave1b");
        expect(typeof p.progress).toBe("number");
        expect(p.progress!).toBeGreaterThan(prev);
        prev = p.progress!;
      }

      const finalEnvelope = parseSseJsonRpcResponse<{ content: Array<{ text?: string }> }>(sseBody, 41);
      expect(finalEnvelope.result?.content[0]?.text).toBe("done (aborted=false)");
      expect(srv.hasInFlightRequests()).toBe(false);

      // Without progressToken -> plain application/json
      const plainRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "bash", arguments: {} },
        }),
      });
      expect(plainRes.headers.get("content-type")).toContain("application/json");
      const plainJson = (await plainRes.json()) as { result: { content: Array<{ text?: string }> } };
      expect(plainJson.result.content[0]?.text).toBe("done (aborted=false)");
    } finally {
      srv.stop();
    }
  });

  test("notifications/cancelled aborts in-flight tool signal, stops progress heartbeats, and leaks zero state", async () => {
    const cfg = defaultConfig("wave1b-cancel-0123456789");
    cfg.mcp.port = 0;

    let observedAbort = false;
    let observedReason = "";
    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });

    const tools: McpToolEntry[] = [
      {
        name: "codemode",
        description: "cancellable tool",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute(_args, ctx) {
          toolStartedResolve();
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) {
              observedAbort = true;
              observedReason = String(ctx.signal.reason ?? "");
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            ctx.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                observedAbort = true;
                observedReason = String(ctx.signal?.reason ?? "");
                resolve();
              },
              { once: true },
            );
          });
          return { content: [{ type: "text", text: "stopped" }] };
        },
      },
    ];

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => makeMockSession(tools),
      progressHeartbeatMs: 20,
    });

    try {
      const callPromise = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "codemode",
            arguments: {},
            _meta: { progressToken: "tok-cancel" },
          },
        }),
      });

      await toolStarted;

      const cancelRes = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 99, reason: "user clicked stop" },
        }),
      });
      expect(cancelRes.status).toBe(202);

      const sseRes = await callPromise;
      const sseText = await sseRes.text();
      expect(observedAbort).toBe(true);
      expect(observedReason).toContain("user clicked stop");

      const finalEnvelope = parseSseJsonRpcResponse(sseText, 99);
      expect(finalEnvelope.error?.code).toBe(-32800);
      expect(finalEnvelope.error?.message).toContain("user clicked stop");
      expect(srv.hasInFlightRequests()).toBe(false);
    } finally {
      srv.stop();
    }
  });

  test("HTTP client abort propagates to tool ctx.signal and cleans up in-flight state", async () => {
    const cfg = defaultConfig("wave1b-http-abort-0123456789");
    cfg.mcp.port = 0;

    let observedAbort = false;
    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });
    let toolFinishedResolve!: () => void;
    const toolFinished = new Promise<void>((r) => {
      toolFinishedResolve = r;
    });

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "wait for abort",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute(_args, ctx) {
          toolStartedResolve();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000);
            ctx.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                observedAbort = true;
                resolve();
              },
              { once: true },
            );
          });
          toolFinishedResolve();
          return { content: [{ type: "text", text: "aborted" }] };
        },
      },
    ];

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => makeMockSession(tools),
      progressHeartbeatMs: 20,
    });

    try {
      const ac = new AbortController();
      const reqPromise = fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 105,
          method: "tools/call",
          params: {
            name: "bash",
            arguments: {},
            _meta: { progressToken: "tok-http-abort" },
          },
        }),
      }).catch(() => null);

      await toolStarted;
      ac.abort();
      await Promise.all([reqPromise, toolFinished]);
      // Allow microtask/finally cleanup to settle
      await Bun.sleep(20);

      expect(observedAbort).toBe(true);
      expect(srv.hasInFlightRequests()).toBe(false);
    } finally {
      srv.stop();
    }
  });

  test("huge log line starting with '[' and huge valid JSON (>120k chars) both spill cleanly", async () => {
    const spillDir = mkdtempSync(join(tmpdir(), "gwa-srv-huge-spill-"));
    const cfg = defaultConfig("wave1a-huge-spill-0123456789");
    cfg.mcp.port = 0;

    const hugeBracketLog = `[2026-12-29T03:00:00Z] INFO boot\n${"log-entry-line\n".repeat(10_000)}END-LOG`;
    const hugeValidJson = JSON.stringify({
      ok: true,
      records: Array.from({ length: 2_600 }, (_, i) => ({ id: i, payload: "v".repeat(45) })),
    });
    expect(hugeValidJson.length).toBeGreaterThan(120_000);

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "returns huge outputs",
        inputSchema: { type: "object", properties: { mode: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args) {
          return {
            content: [{ type: "text", text: args.mode === "huge_json" ? hugeValidJson : hugeBracketLog }],
          };
        },
      },
    ];

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => makeMockSession(tools),
      spillDir,
    });

    try {
      const t0 = performance.now();
      const logRes = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 201,
          method: "tools/call",
          params: { name: "bash", arguments: { mode: "bracket_log" } },
        }),
      });
      const logJson = (await logRes.json()) as { result: { content: Array<{ text?: string }> } };
      const elapsedMs = performance.now() - t0;
      const logOut = logJson.result.content[0]?.text ?? "";
      expect(elapsedMs).toBeLessThan(2_000);
      expect(logOut).toContain("[2026-12-29T03:00:00Z]");
      expect(logOut).toContain("END-LOG");
      expect(logOut).toContain("chars truncated — full output saved to ");
      const logPath = /full output saved to ([^\s)]+)/.exec(logOut)?.[1];
      expect(logPath).toBeDefined();
      expect(readFileSync(logPath!, "utf8")).toBe(hugeBracketLog);

      const jsonRes = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 202,
          method: "tools/call",
          params: { name: "bash", arguments: { mode: "huge_json" } },
        }),
      });
      const jsonOut = ((await jsonRes.json()) as { result: { content: Array<{ text?: string }> } }).result
        .content[0]?.text ?? "";
      expect(jsonOut).toContain("chars truncated — full output saved to ");
      expect(jsonOut).not.toContain("tool output truncated at 120000 chars");
      const jsonPath = /full output saved to ([^\s)]+)/.exec(jsonOut)?.[1];
      expect(jsonPath).toBeDefined();
      expect(readFileSync(jsonPath!, "utf8")).toBe(hugeValidJson);
    } finally {
      srv.stop();
      rmSync(spillDir, { recursive: true, force: true });
    }
  });

  test("cross-session notifications/cancelled isolation & cancelling pending requestPermission", async () => {
    const cfg = defaultConfig("wave1a-iso-cancel-0123456789");
    cfg.mcp.port = 0;

    let startedCount = 0;
    let bothStartedResolve!: () => void;
    const bothStarted = new Promise<void>((r) => {
      bothStartedResolve = r;
    });
    let releaseB!: () => void;
    const waitB = new Promise<void>((r) => {
      releaseB = r;
    });
    const abortedByTag = new Map<string, boolean>();

    let permStartedResolve!: () => void;
    const permStarted = new Promise<void>((r) => {
      permStartedResolve = r;
    });
    let permSignalAborted = false;

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "cancellable per-session tool",
        inputSchema: { type: "object", properties: { tag: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args, ctx) {
          const tag = String(args.tag ?? "");
          startedCount++;
          if (startedCount === 2) bothStartedResolve();
          if (tag === "A") {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5_000);
              ctx.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  abortedByTag.set("A", true);
                  resolve();
                },
                { once: true },
              );
            });
          } else {
            ctx.signal?.addEventListener("abort", () => {
              abortedByTag.set("B", true);
            });
            await waitB;
          }
          return { content: [{ type: "text", text: `finished:${tag}` }] };
        },
      },
      {
        name: "edit",
        description: "destructive tool requiring permission",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: true,
        async execute() {
          return { content: [{ type: "text", text: "should-not-run" }] };
        },
      },
    ];

    const session: McpSessionLike = {
      ...makeMockSession(tools, "sess-iso"),
      requestPermission(_toolName, _args, _toolCallId, signal) {
        permStartedResolve();
        return new Promise<boolean>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              permSignalAborted = true;
              resolve(false);
            },
            { once: true },
          );
        });
      },
    };

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => session,
    });

    try {
      // Two concurrent sessions send identical JSON-RPC id: 1
      const callA = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "client-session-A",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bash", arguments: { tag: "A" } },
        }),
      });
      const callB = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "client-session-B",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "bash", arguments: { tag: "B" } },
        }),
      });

      await bothStarted;

      // Cancel id: 1 ONLY in client-session-A
      const cancelA = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "client-session-A",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 1, reason: "cancel A only" },
        }),
      });
      expect(cancelA.status).toBe(202);

      const resA = (await (await callA).json()) as { error?: { code: number; message: string } };
      expect(resA.error?.code).toBe(-32800);
      expect(resA.error?.message).toContain("cancel A only");
      expect(abortedByTag.get("A")).toBe(true);
      expect(abortedByTag.get("B")).toBeUndefined();

      // Session B must still complete cleanly
      releaseB();
      const resB = (await (await callB).json()) as { result?: { content: Array<{ text?: string }> } };
      expect(resB.result?.content[0]?.text).toBe("finished:B");

      // Cancelling while awaiting requestPermission unblocks immediately
      const permCall = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "client-session-perm",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "edit", arguments: {} },
        }),
      });
      await permStarted;
      await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "client-session-perm",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7, reason: "cancel during permission" },
        }),
      });
      const permRes = (await (await permCall).json()) as { error?: { code: number; message: string } };
      expect(permRes.error?.code).toBe(-32800);
      expect(permRes.error?.message).toContain("cancel during permission");
      expect(permSignalAborted).toBe(true);
      expect(srv.hasInFlightRequests()).toBe(false);
    } finally {
      srv.stop();
    }
  });

  test("peer-forwarded tools/call streams SSE without buffering, clears header timeout, and propagates notifications/cancelled", async () => {
    const secret = "wave1a-peer-sse-0123456789";
    const hubCfg = defaultConfig(secret);
    hubCfg.mcp.port = 0;

    let releaseTool!: () => void;
    let toolFinished = false;
    let cancelTargetStartedResolve!: () => void;
    const cancelTargetStarted = new Promise<void>((r) => {
      cancelTargetStartedResolve = r;
    });
    let peerObservedAbort = false;

    const peerTools: McpToolEntry[] = [
      {
        name: "bash",
        description: "peer slow sse tool",
        inputSchema: { type: "object", properties: { mode: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args, ctx) {
          if (args.mode === "cancel") {
            cancelTargetStartedResolve();
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5_000);
              ctx.signal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  peerObservedAbort = true;
                  resolve();
                },
                { once: true },
              );
            });
            return { content: [{ type: "text", text: "cancelled" }] };
          }
          await new Promise<void>((resolve) => {
            releaseTool = resolve;
          });
          toolFinished = true;
          return { content: [{ type: "text", text: "peer-sse-complete" }] };
        },
      },
    ];

    // Hub with short peerForwardTimeoutMs (120ms) so total SSE duration (>200ms) proves header-only timeout
    const hub = startMcpServer({
      config: hubCfg.mcp,
      getSession: () => null,
      preferPeers: true,
      peerForwardTimeoutMs: 120,
    });

    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = hub.port; // triggers peer mode on ephemeral port + registration with hub
    const peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: (sid) => (!sid || sid === "sess-peer-sse" ? makeMockSession(peerTools, "sess-peer-sse") : null),
      progressHeartbeatMs: 25,
    });

    try {
      await peer.registerSession("sess-peer-sse");

      // 1) Stream SSE through hub: first progress chunk must arrive BEFORE tool finishes, and survive > peerForwardTimeoutMs
      const res = await fetch(hub.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": "hub-sse-client",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 501,
          method: "tools/call",
          params: {
            name: "bash",
            arguments: { session_id: "sess-peer-sse", mode: "stream" },
            _meta: { progressToken: "tok-peer-sse" },
          },
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toContain("no-cache");

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let accumulated = "";
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      accumulated += decoder.decode(firstChunk.value, { stream: true });
      // Proves non-buffered streaming: progress arrived while peer tool is still running
      expect(toolFinished).toBe(false);
      expect(accumulated).toContain("notifications/progress");

      // Wait longer than peerForwardTimeoutMs (120ms) before finishing tool to prove header-only timeout
      await Bun.sleep(160);
      releaseTool();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        accumulated += decoder.decode(value, { stream: true });
      }
      const finalEnvelope = parseSseJsonRpcResponse<{ content: Array<{ text?: string }> }>(accumulated, 501);
      expect(finalEnvelope.result?.content[0]?.text).toBe("peer-sse-complete");
      await Bun.sleep(20);
      expect(hub.hasInFlightRequests()).toBe(false);

      // 2) notifications/cancelled on hub aborts upstream peer fetch and cancels peer tool signal
      const cancelCall = fetch(hub.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": "hub-sse-cancel",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 502,
          method: "tools/call",
          params: {
            name: "bash",
            arguments: { session_id: "sess-peer-sse", mode: "cancel" },
            _meta: { progressToken: "tok-peer-cancel" },
          },
        }),
      });

      await cancelTargetStarted;

      const cancelNote = await fetch(hub.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "hub-sse-cancel",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 502, reason: "hub cancel peer" },
        }),
      });
      expect(cancelNote.status).toBe(202);

      const cancelledRes = await cancelCall;
      await cancelledRes.text().catch(() => "");
      await Bun.sleep(40);
      expect(peerObservedAbort).toBe(true);
      expect(hub.hasInFlightRequests()).toBe(false);
    } finally {
      peer.stop();
      hub.stop();
    }
  });

  test("Wave 2B: needsPerm abort/cancel emits onToolEvent with isError=true and resultText='Cancelled'", async () => {
    const cfg = defaultConfig("wave2b-perm-cancel-secret-0123456789");
    cfg.mcp.port = 0;

    let permStarted!: () => void;
    let permStartedPromise = new Promise<void>((resolve) => {
      permStarted = resolve;
    });
    const permResolvers: Array<(allowed: boolean) => void> = [];
    let turnCancelled = false;

    const startedEvents: Array<{ toolCallId?: string; toolName: string; target?: string; status?: string }> = [];
    const finishedEvents: Array<{
      toolCallId?: string;
      toolName: string;
      target?: string;
      argTokens: number;
      resultTokens: number;
      isError: boolean;
      resultText?: string;
    }> = [];

    const tools: McpToolEntry[] = [
      {
        name: "bash",
        description: "destructive bash",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
        target: "pi_sdk",
        destructive: true,
        async execute() {
          return { content: [{ type: "text", text: "should-not-execute" }] };
        },
      },
    ];

    const session: McpSessionLike = {
      sessionId: "sess-wave2b-perm",
      cwd: tmpdir(),
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () => tools,
      isTurnCancelledOrEnded: () => turnCancelled,
      requestPermission: (_toolName, _args, _toolCallId, signal) =>
        new Promise<boolean>((resolve) => {
          permResolvers.push(resolve);
          permStarted();
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        }),
      onToolStart: (ev) => {
        startedEvents.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          target: ev.target,
          status: ev.status,
        });
      },
      onToolEvent: (ev) => {
        finishedEvents.push({
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          target: ev.target,
          argTokens: ev.argTokens,
          resultTokens: ev.resultTokens,
          isError: ev.isError,
          resultText: ev.resultText,
        });
      },
    };

    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => session,
    });

    try {
      // Case 1: notifications/cancelled aborts while awaiting permission (request_cancelled path)
      const call1 = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "wave2b-perm-client",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 701,
          method: "tools/call",
          params: { name: "bash", arguments: { command: "rm -rf /tmp/demo" } },
        }),
      });

      await permStartedPromise;
      expect(startedEvents).toHaveLength(1);
      expect(startedEvents[0]?.status).toBe("pending");

      const cancelRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "wave2b-perm-client",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 701, reason: "user aborted during perm" },
        }),
      });
      expect(cancelRes.status).toBe(202);

      const res1 = await call1;
      const body1 = (await res1.json()) as { error?: { code: number; message: string } };
      expect(body1.error?.code).toBe(-32800);
      expect(finishedEvents).toHaveLength(1);
      expect(finishedEvents[0]?.toolCallId).toBe(startedEvents[0]?.toolCallId);
      expect(finishedEvents[0]?.toolName).toBe("bash");
      expect(finishedEvents[0]?.target).toBe("pi_sdk");
      expect(finishedEvents[0]?.isError).toBe(true);
      expect(finishedEvents[0]?.resultText).toBe("Cancelled");
      expect(finishedEvents[0]?.resultTokens).toBe(0);
      expect(finishedEvents[0]?.argTokens).toBeGreaterThan(0);

      // Case 2: turn cancelled while awaiting permission (turn_cancelled path)
      permStartedPromise = new Promise<void>((resolve) => {
        permStarted = resolve;
      });

      const call2 = fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "wave2b-perm-client",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 702,
          method: "tools/call",
          params: { name: "bash", arguments: { command: "echo hi" } },
        }),
      });

      await permStartedPromise;
      expect(startedEvents).toHaveLength(2);
      turnCancelled = true;
      permResolvers.at(-1)?.(true);

      const res2 = await call2;
      const body2 = (await res2.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(body2.result?.isError).toBe(true);
      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[1]?.toolCallId).toBe(startedEvents[1]?.toolCallId);
      expect(finishedEvents[1]?.toolName).toBe("bash");
      expect(finishedEvents[1]?.target).toBe("pi_sdk");
      expect(finishedEvents[1]?.isError).toBe(true);
      expect(finishedEvents[1]?.resultText).toBe("Cancelled");
      expect(finishedEvents[1]?.resultTokens).toBe(0);
    } finally {
      srv.stop();
    }
  });

  test("Wave 3B: modern tools/call rejects malformed =?base64?...?= Mcp-Name header with HTTP 400 and -32020", async () => {
    const cfg = defaultConfig("wave3b-b64-header-secret-0123456789");
    cfg.mcp.port = 0;

    const tools: McpToolEntry[] = [
      {
        name: "echo",
        description: "echo tool",
        inputSchema: { type: "object", properties: { msg: { type: "string" } } },
        target: "pi_sdk",
        destructive: false,
        async execute(args) {
          return { content: [{ type: "text", text: String(args.msg ?? "") }] };
        },
      },
    ];

    const session = makeMockSession(tools, "sess-wave3b-b64");
    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: () => session,
    });

    try {
      for (const badHeader of [
        "=?base64?not!valid!b64?=",
        "=?base64?abc?=",
        "=?base64?ab=c?=",
        "=?base64??=",
        "=?base64?/w==?=",
      ]) {
        const res = await fetch(srv.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": badHeader,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 801,
            method: "tools/call",
            params: { name: "echo", arguments: { msg: "hi" } },
          }),
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: { code: number; message: string } };
        expect(body.error?.code).toBe(-32020);
        expect(body.error?.message).toBe("Invalid Base64 encoding in Mcp-Name header");
      }

      // Empty =?base64??= must also be rejected when params.name is omitted.
      const emptyNoParamRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "=?base64??=",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 803,
          method: "tools/call",
          params: { arguments: { msg: "hi" } },
        }),
      });
      expect(emptyNoParamRes.status).toBe(400);
      const emptyNoParamBody = (await emptyNoParamRes.json()) as { error?: { code: number; message: string } };
      expect(emptyNoParamBody.error?.code).toBe(-32020);
      expect(emptyNoParamBody.error?.message).toBe("Invalid Base64 encoding in Mcp-Name header");

      // Valid base64 sentinel still succeeds.
      const validRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": `=?base64?${Buffer.from("echo", "utf8").toString("base64")}?=`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 802,
          method: "tools/call",
          params: { name: "echo", arguments: { msg: "ok" } },
        }),
      });
      expect(validRes.status).toBe(200);
      const validBody = (await validRes.json()) as { result?: { content?: Array<{ text?: string }> } };
      expect(validBody.result?.content?.[0]?.text).toBe("ok");
    } finally {
      srv.stop();
    }
  });
});
