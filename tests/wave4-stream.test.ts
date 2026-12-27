import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type AccountEntry } from "../src/config.ts";
import { SessionContext } from "../src/acp/session.ts";
import { BootstrapCache, type WizGlobalData } from "../src/gemini-http/bootstrap.ts";
import { GeminiHttpClient } from "../src/gemini-http/client.ts";
import { ProcessSessionChannel } from "../src/gemini-http/channel.ts";
import { GeminiHttpPool } from "../src/gemini-http/pool.ts";
import { callBatchExecute, isTransientSocketError, parseConversationLatestTurn } from "../src/gemini-http/rpc.ts";
import {
  buildOffloadedPromptBuffer,
  GeminiHttpDriver,
  MAX_INLINE_PROMPT_CHARS,
} from "../src/gemini-http/stream.ts";

function makeAccount(id = "acct-wave4"): AccountEntry {
  return {
    id,
    profile: "pro",
    user_index: 0,
    tier: "pro",
    models: ["gemini-neon", "gemini-helium"],
    priority: 1,
  };
}

function makeWiz(): WizGlobalData {
  return {
    userIndex: 0,
    snlm0e: "at-token",
    cfb2h: "boq_assistant-bard-web-server_20260401.00_p0",
    fdrfje: "1234567890",
    hl: "en",
    termsToken: "terms-tok-123",
    fetchedAtMs: Date.now(),
  };
}

function batchexecuteEnvelope(rpcId: string, payload: unknown): Response {
  const inner = JSON.stringify([["wrb.fr", rpcId, JSON.stringify(payload), null, null, null, "generic"]]);
  return new Response(`)]}'\n\n${inner.length}\n${inner}\n`, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function makeFakeBootstrap(wiz = makeWiz()): BootstrapCache {
  const cache = Object.create(BootstrapCache.prototype) as BootstrapCache;
  let calls = 0;
  cache.get = async () => {
    calls += 1;
    return wiz;
  };
  cache.invalidate = () => {};
  (cache as unknown as { __calls: () => number }).__calls = () => calls;
  return cache;
}

function xmlhttpAnswerResponse(cid: string, rid: string, rcid: string, text: string): Response {
  const payload: unknown[] = new Array(25).fill(null);
  payload[1] = [cid, rid];
  payload[4] = [[rcid, [text], null, null, null, null, null, null, [2]]];
  const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
  const f2 = JSON.stringify([[2, ["close"]]]);
  return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
}

describe("Wave 4A stream & driver optimizations", () => {
  test("MAX_INLINE_PROMPT_CHARS is calibrated to 30_000 and buildOffloadedPromptBuffer works in memory", () => {
    expect(MAX_INLINE_PROMPT_CHARS).toBe(30_000);
    expect(buildOffloadedPromptBuffer("short", "short", 100)).toBeNull();

    const big = "@GeminiACP [acp_session_id=s1]\n\n" + "a".repeat(500);
    const res = buildOffloadedPromptBuffer(big, "<user_request>Hello world</user_request>", 200);
    expect(res).not.toBeNull();
    expect(Buffer.isBuffer(res!.data)).toBe(true);
    expect(res!.data.toString("utf8")).toBe(big);
    expect(res!.fileName.endsWith(".md")).toBe(true);
    expect(res!.inlinePrompt).toContain(res!.fileName);
    expect(res!.inlinePrompt).toContain("Hello world");
  });

  test("task-state disk cache persists across fresh drivers with 0600 mode and expires after 30 days", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave4-task-"));
    try {
      const taskStateCachePath = join(dir, "task-state.json");
      const connectorCachePath = join(dir, "connector-cache.json");
      const account = makeAccount("acct-fresh");
      const otherAccount = makeAccount("acct-other");

      // Pre-seed another account (valid) and an expired account (31 days old).
      const now = Date.now();
      const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60_000;
      writeFileSync(
        taskStateCachePath,
        JSON.stringify({
          version: 1,
          accounts: {
            [otherAccount.id]: { taskOnboarded: true, taskTermsAccepted: true, updatedAt: now },
            "acct-expired": { taskOnboarded: true, taskTermsAccepted: true, updatedAt: thirtyOneDaysAgo },
          },
        }),
        { mode: 0o600 },
      );

      const seenRpcs: string[] = [];
      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=L5adhe") || body.includes("L5adhe")) {
          seenRpcs.push("L5adhe");
          return batchexecuteEnvelope("L5adhe", []);
        }
        if (url.includes("rpcids=UVb0T") || body.includes("UVb0T")) {
          seenRpcs.push("UVb0T");
          return batchexecuteEnvelope("UVb0T", []);
        }
        if (url.includes("rpcids=SFvMZb") || body.includes("SFvMZb")) {
          seenRpcs.push("SFvMZb");
          return batchexecuteEnvelope("SFvMZb", [[]]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-1"]]`, { status: 200, headers: { "x-http-session-id": "gsid-1" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          return xmlhttpAnswerResponse("c_12345678", "r_1", "rc_1", "ok");
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const fakeBotguard = { getToken: async () => ({ response: "bg-tok", salt: "salt" }) };

      // Driver 1: fresh account triggers L5adhe and UVb0T, persisting both to disk.
      const driver1 = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath,
        taskStateCachePath,
        botGuardSolver: fakeBotguard,
      });
      const session1 = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      await driver1.runTurn({
        session: session1,
        promptText: "hi",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      // Give fire-and-forget UVb0T a tick to complete and write disk cache.
      await new Promise((r) => setTimeout(r, 30));

      expect(seenRpcs).toContain("L5adhe");
      expect(seenRpcs).toContain("UVb0T");

      const mode = statSync(taskStateCachePath).mode & 0o777;
      expect(mode).toBe(0o600);
      const saved = JSON.parse(readFileSync(taskStateCachePath, "utf8")) as {
        version: number;
        accounts: Record<string, { taskOnboarded?: boolean; taskTermsAccepted?: boolean; updatedAt: number }>;
      };
      expect(saved.accounts[account.id]?.taskOnboarded).toBe(true);
      expect(saved.accounts[account.id]?.taskTermsAccepted).toBe(true);
      // Merge-on-save preserved otherAccount and pruned expired entry.
      expect(saved.accounts[otherAccount.id]?.taskOnboarded).toBe(true);
      expect(saved.accounts["acct-expired"]).toBeUndefined();

      // Driver 2: fresh instance reads disk cache and skips both L5adhe and UVb0T.
      seenRpcs.length = 0;
      const driver2 = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath,
        taskStateCachePath,
        botGuardSolver: fakeBotguard,
      });
      const session2 = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      await driver2.runTurn({
        session: session2,
        promptText: "hi again",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(seenRpcs).not.toContain("L5adhe");
      expect(seenRpcs).not.toContain("UVb0T");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prewarmCustomApp & resolveCustomApp do not block on allowCustomMcpTools on cache miss", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave4-app-"));
    try {
      const connectorCachePath = join(dir, "connector-cache.json");
      const taskStateCachePath = join(dir, "task-state.json");
      const account = makeAccount("acct-perms");
      let permsStarted = false;
      let releasePerms: () => void = () => {};
      const permsGate = new Promise<void>((resolve) => {
        releasePerms = resolve;
      });

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || body.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-123", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || body.includes("PXXNzd")) {
          permsStarted = true;
          await permsGate;
          return batchexecuteEnvelope("PXXNzd", [
            null, null, null, null, null, null, null, null, null, null, null, null, null,
            [[[["custom_mcp__app-123", "read"]], null, null, null, [0, 0, 0, 0, 0], 0, false]],
          ]);
        }
        if (url.includes("rpcids=QOyZyd") || body.includes("QOyZyd")) {
          return batchexecuteEnvelope("QOyZyd", []);
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = true;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath,
        taskStateCachePath,
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      // prewarmCustomApp must resolve even though PXXNzd is blocked on permsGate.
      await driver.prewarmCustomApp(account);
      expect(permsStarted).toBe(true);

      // Connector cache was already written to disk before perms finished.
      const diskCache = JSON.parse(readFileSync(connectorCachePath, "utf8")) as {
        accounts: Record<string, { app: { id: string } }>;
      };
      expect(diskCache.accounts[account.id]?.app.id).toBe("app-123");

      // Release background permission sync so no dangling promise remains.
      releasePerms();
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runTurn does not block on session_end quota probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave4-end-"));
    try {
      const account = makeAccount("acct-end");
      let releaseEndProbe: () => void = () => {};
      let endProbeCalled = false;

      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-e"]]`, { status: 200, headers: { "x-http-session-id": "gsid-e" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          return xmlhttpAnswerResponse("c_end12345", "r_1", "rc_1", "done");
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = true;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async (_acc, reason) => {
        if (reason === "session_end") {
          endProbeCalled = true;
          await new Promise<void>((resolve) => {
            releaseEndProbe = resolve;
          });
        }
        return null;
      };

      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });
      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-neon-high-pool",
        config: cfg,
      });

      const res = await driver.runTurn({
        session,
        promptText: "hi",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res.status).toBe("ok");
      expect(endProbeCalled).toBe(true);
      releaseEndProbe();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 6A: isTransientSocketError and transient retry in channel & rpc", async () => {
    expect(isTransientSocketError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientSocketError(Object.assign(new Error("broken"), { code: "EPIPE" }))).toBe(true);
    expect(isTransientSocketError(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(isTransientSocketError(Object.assign(new Error("getaddrinfo EAI_AGAIN geminiweb-pa.clients6.google.com"), { code: "EAI_AGAIN" }))).toBe(true);
    expect(isTransientSocketError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isTransientSocketError(new Error("getaddrinfo ENOTFOUND geminiweb-pa.clients6.google.com"))).toBe(true);
    expect(isTransientSocketError(new Error("socket hang up"))).toBe(true);
    expect(isTransientSocketError(new Error("The socket connection was closed unexpectedly"))).toBe(true);
    expect(isTransientSocketError(new Error("fetch failed"))).toBe(true);
    const abortErr = new Error("user aborted");
    abortErr.name = "AbortError";
    expect(isTransientSocketError(abortErr)).toBe(false);
    expect(isTransientSocketError(new Error("processSession aborted"))).toBe(false);
    expect(isTransientSocketError(new Error("HTTP 400 bad request"))).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "gwa-wave6a-retry-"));
    try {
      const account = makeAccount("acct-retry");
      const wiz = makeWiz();
      const bootstrap = makeFakeBootstrap(wiz);

      // callBatchExecute retries once on transient socket error
      let rpcAttempts = 0;
      const rpcClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async () => {
          rpcAttempts += 1;
          if (rpcAttempts === 1) throw new Error("socket hang up");
          return batchexecuteEnvelope("jSf9Qc", [1, [], false]);
        },
      });
      const frame = await callBatchExecute({ client: rpcClient, bootstrap, account, rpcId: "jSf9Qc" });
      expect(frame.rpcId).toBe("jSf9Qc");
      expect(rpcAttempts).toBe(2);

      // ProcessSessionChannel.open retries once on ECONNRESET
      let openAttempts = 0;
      let readAttempts = 0;
      const chanClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("CVER=22")) {
            openAttempts += 1;
            if (openAttempts === 1) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            return new Response(`[["c","sid-retry"]]`, { status: 200, headers: { "x-http-session-id": "gsid-retry" } });
          }
          if (url.includes("TYPE=xmlhttp")) {
            readAttempts += 1;
            if (readAttempts <= 2) throw new Error("socket connection was closed");
            return xmlhttpAnswerResponse("c_retry123", "r_1", "rc_1", "recovered");
          }
          return new Response("", { status: 200 });
        },
      });
      const channel = new ProcessSessionChannel(chanClient, bootstrap, wiz, account, {
        modelHash: "hash",
        modelMode: 1,
        thinkingLevel: "high",
        requestId: "req-1",
      });
      await channel.open();
      expect(openAttempts).toBe(2);

      const seenRecords: string[] = [];
      await channel.readRecords((rec) => {
        seenRecords.push(rec.kind);
      });
      expect(readAttempts).toBe(3);
      expect(seenRecords).toContain("payload");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-continues on silent empty-text server cutoff after MCP tool work and errors cleanly if exhausted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-autocont-"));
    try {
      const account = makeAccount("acct-cont");
      let roundNum = 0;

      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-c-${roundNum}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-c-${roundNum}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          roundNum += 1;
          // Round 1 simulates Google's ~15m server cutoff: valid cursor, empty visible text.
          if (roundNum === 1) {
            return xmlhttpAnswerResponse("c_cont12345", "r_1", "rc_1", "");
          }
          // Round 2 (auto-continuation) completes with the final reply on the same conversation.
          return xmlhttpAnswerResponse("c_cont12345", "r_2", "rc_2", "Completed remaining work seamlessly.");
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);

      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        maxAutoContinuations: 2,
        detachedPollIntervalMs: 5,
        detachedMcpQuiesceMs: 15,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });
      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      session.beginTurn("do long work");
      session.onToolStart({ toolCallId: "tc-1", toolName: "bash", args: { command: "echo hi" } });
      session.onToolEvent({
        toolCallId: "tc-1",
        toolName: "bash",
        target: "pi_sdk",
        args: { command: "echo hi" },
        argTokens: 5,
        resultTokens: 2,
        resultText: "hi",
        isError: false,
        durationMs: 10,
      });

      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "do long work",
        onChunk: () => {},
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.text).toBe("Completed remaining work seamlessly.");
      expect(roundNum).toBe(2);
      expect(notices.some((n) => n.includes("auto-continuing (1/2)"))).toBe(true);

      // Now verify exhausted auto-continuations return explicit error instead of blank ok
      let exhaustRounds = 0;
      const exhaustClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string) => {
          if (url.includes("CVER=22")) {
            return new Response(`[["c","sid-ex-${exhaustRounds}"]]`, {
              status: 200,
              headers: { "x-http-session-id": `gsid-ex-${exhaustRounds}` },
            });
          }
          if (url.includes("TYPE=xmlhttp")) {
            exhaustRounds += 1;
            return xmlhttpAnswerResponse("c_exhaust1", `r_${exhaustRounds}`, `rc_${exhaustRounds}`, "");
          }
          return new Response("", { status: 200 });
        },
      });
      const exhaustPool = new GeminiHttpPool([account], exhaustClient, bootstrap, cfg.gemini_http);
      const exhaustDriver = new GeminiHttpDriver(exhaustClient, bootstrap, exhaustPool, cfg, undefined, {
        maxAutoContinuations: 1,
        detachedPollIntervalMs: 5,
        detachedMcpQuiesceMs: 15,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });
      const res2 = await exhaustDriver.runTurn({
        session,
        promptText: "still cut off",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res2.status).toBe("error");
      expect(res2.errorMessage).toContain("auto-continuations");
      expect(exhaustRounds).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("recovers detached backend Task reply via hNvQHb while MCP is active without sending extra prompt", async () => {
    const parsed = parseConversationLatestTurn(
      JSON.stringify([
        [
          [
            ["c_abc123", "r_turn2"],
            null,
            null,
            [[["rc_cand2", ["Final answer written after WebChannel closed."]]]],
          ],
        ],
      ]),
    );
    expect(parsed).toEqual({
      cid: "c_abc123",
      rid: "r_turn2",
      rcid: "rc_cand2",
      text: "Final answer written after WebChannel closed.",
    });

    const dir = mkdtempSync(join(tmpdir(), "gwa-detached-test-"));
    try {
      const account: AccountEntry = makeAccount("acct-detached");
      let xmlhttpRounds = 0;
      let hNvQHbCalls = 0;
      const fakeFetch = async (url: string) => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-det-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-det-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          // WebChannel closes with empty text at ~14.7m transport limit while backend task keeps running.
          return xmlhttpAnswerResponse("c_det12345", "r_det1", "rc_det1", "");
        }
        if (url.includes("rpcids=hNvQHb")) {
          hNvQHbCalls += 1;
          // First poll: backend still running (no text yet). Second poll: final answer committed!
          const replyText = hNvQHbCalls >= 2 ? "Backend finished all edits after WebChannel close." : "";
          const inner = JSON.stringify([
            [
              [
                ["c_det12345", "r_det1"],
                null,
                null,
                [[["rc_det1", replyText ? [replyText] : []]]],
              ],
            ],
          ]);
          const envelope = `)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`;
          return new Response(envelope, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        detachedMcpQuiesceMs: 200,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      session.beginTurn("long detached task");
      // Simulate an active MCP tool call running right as WebChannel closes
      session.onToolStart({ toolCallId: "tc-det", toolName: "edit", args: { path: "a.ts" } });
      setTimeout(() => {
        session.onToolEvent({
          toolCallId: "tc-det",
          toolName: "edit",
          target: "pi_sdk",
          args: { path: "a.ts" },
          argTokens: 10,
          resultTokens: 5,
          resultText: "ok",
          isError: false,
          durationMs: 15,
        });
      }, 15);

      const streamed: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "long detached task",
        onChunk: (c) => streamed.push(c),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.text).toBe("Backend finished all edits after WebChannel close.");
      expect(streamed.join("")).toBe("Backend finished all edits after WebChannel close.");
      // Crucial: ZERO extra processSession rounds sent!
      expect(xmlhttpRounds).toBe(1);
      expect(hNvQHbCalls).toBeGreaterThanOrEqual(2);
      expect(notices.some((n) => n.includes("keeping MCP active and watching for completion"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
