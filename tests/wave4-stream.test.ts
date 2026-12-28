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
import {
  callBatchExecute,
  isTransientSocketError,
  parseConversationLatestTurn,
  parseConversationUnconsumedTurns,
  parseProgressStepBody,
  type ParsedPlanMilestone,
  type ParsedSubagentBlock,
} from "../src/gemini-http/rpc.ts";
import {
  buildOffloadedPromptBuffer,
  GeminiHttpDriver,
  isDetachedMcpWakeupText,
  MAX_INLINE_PROMPT_CHARS,
  mergeArtifacts,
  type DetachedWakeupInfo,
  type NativeToolUpdateEvent,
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

function xmlhttpAnswerResponse(cid: string, rid: string, rcid: string, text: string, thoughtText?: string): Response {
  const payload: unknown[] = new Array(25).fill(null);
  payload[1] = [cid, rid];
  const candidate: unknown[] = new Array(38).fill(null);
  candidate[0] = rcid;
  candidate[1] = [text];
  candidate[8] = [2];
  if (thoughtText) candidate[37] = [[thoughtText]];
  payload[4] = [candidate];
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

  test("recovers detached Cloud-VM/thought-only Task via hNvQHb without premature auto-continue and streams thought deltas", async () => {
    const candWithThought: unknown[] = new Array(38).fill(null);
    candWithThought[0] = "rc_vm1";
    candWithThought[1] = [];
    candWithThought[37] = [["Running VM alignment script"]];
    const parsedThought = parseConversationLatestTurn(
      JSON.stringify([[[["c_vm1", "r_vm1"], null, null, [[candWithThought]]]]]),
    );
    expect(parsedThought).toEqual({
      cid: "c_vm1",
      rid: "r_vm1",
      rcid: "rc_vm1",
      text: "",
      thoughtText: "Running VM alignment script",
    });

    const dir = mkdtempSync(join(tmpdir(), "gwa-detached-vm-test-"));
    try {
      const account: AccountEntry = makeAccount("acct-detached-vm");
      let xmlhttpRounds = 0;
      let hNvQHbCalls = 0;
      const fakeFetch = async (url: string) => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-vm-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-vm-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          // WebChannel closes at ~14.7m with ZERO MCP calls, only streaming thoughtText from Cloud VM work.
          return xmlhttpAnswerResponse("c_vm999", "r_vm1", "rc_vm1", "", "Scanning source audio recordings");
        }
        if (url.includes("rpcids=hNvQHb")) {
          hNvQHbCalls += 1;
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_vm1";
          if (hNvQHbCalls === 1) {
            // Immediate poll: still running, no new text yet.
            cand[1] = [];
            cand[37] = [["Scanning source audio recordings"]];
          } else if (hNvQHbCalls === 2) {
            // Second poll: Cloud VM emitted a new thought summary — keeps watcher alive and streams delta.
            cand[1] = [];
            cand[37] = [["Scanning source audio recordings\n\nSaving aligned segments"]];
          } else {
            // Third poll: Cloud VM finished and committed final answer!
            cand[1] = ["All 41 entries aligned and verified."];
            cand[37] = [["Scanning source audio recordings\n\nSaving aligned segments"]];
          }
          const inner = JSON.stringify([[[["c_vm999", "r_vm1"], null, null, [[cand]]]]]);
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
        detachedMcpQuiesceMs: 15,
        detachedThoughtQuiesceMs: 250,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      session.beginTurn("run heavy VM audio alignment");

      const streamed: string[] = [];
      const thoughts: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "run heavy VM audio alignment",
        onChunk: (c) => streamed.push(c),
        onThought: (t) => thoughts.push(t),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.text).toBe("All 41 entries aligned and verified.");
      expect(streamed.join("")).toBe("All 41 entries aligned and verified.");
      // Crucial: ZERO premature auto-continue rounds sent!
      expect(xmlhttpRounds).toBe(1);
      expect(hNvQHbCalls).toBe(3);
      expect(thoughts.join("")).toContain("Scanning source audio recordings");
      expect(thoughts.join("")).toContain("Saving aligned segments");
      expect(notices.some((n) => n.includes("keeping MCP active and watching for completion"))).toBe(true);
      expect(notices.some((n) => n.includes("auto-continuing"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stays attached across multi-wave background subagent autonomous follow-up turns via hNvQHb", async () => {
    const makeInvokeSubagentStep = (label: string) => {
      const step: unknown[] = new Array(13).fill(null);
      step[12] = [
        [
          [
            label,
            "",
            "",
            1,
            "Running tasks in parallel",
            null,
            null,
            [["invoke_subagent", "invoke_subagent"]],
            "batch-1",
            "call-1",
          ],
        ],
      ];
      return step;
    };
    const makeSubagentProgressStep = (title: string, subCid: string, toolCount: number) => {
      const step: unknown[] = new Array(13).fill(null);
      const body: unknown[] = new Array(11).fill(null);
      body[10] = [[title, subCid, Array.from({ length: toolCount }, (_, i) => [`tool-${i}`])]];
      step[12] = body;
      return step;
    };
    const makeTurnEnvelope = (opts: {
      cid: string;
      rid: string;
      rcid: string;
      text: string;
      thought?: string;
      phase?: number;
      autonomous?: boolean;
      steps?: unknown[];
    }) => {
      const cand: unknown[] = new Array(38).fill(null);
      cand[0] = opts.rcid;
      cand[1] = opts.text ? [opts.text] : [];
      cand[8] = [opts.phase ?? 2];
      if (opts.thought) cand[37] = [[opts.thought]];
      const t3: unknown[] = new Array(5).fill(null);
      t3[0] = [cand];
      if (opts.steps) t3[4] = opts.steps;
      const turn: unknown[] = new Array(14).fill(null);
      turn[0] = [opts.cid, opts.rid];
      turn[3] = t3;
      if (opts.autonomous) turn[13] = [true, null, null, null, true];
      const inner = JSON.stringify([[turn]]);
      return `)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`;
    };

    // Unit-check parseConversationLatestTurn on a turn with invoke_subagent + subagent blocks.
    const parsedSub = parseConversationLatestTurn(
      JSON.stringify([
        [
          (() => {
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_sub1";
            cand[1] = ["Spawning 2 subagents."];
            cand[8] = [2];
            const t3: unknown[] = new Array(5).fill(null);
            t3[0] = [cand];
            t3[4] = [
              makeInvokeSubagentStep("Auditing sheets 1-5"),
              makeSubagentProgressStep("Sheet Audit", "c_child1", 4),
            ];
            const turn: unknown[] = new Array(14).fill(null);
            turn[0] = ["c_sub", "r_sub1"];
            turn[3] = t3;
            turn[13] = [true, null, null, null, true];
            return turn;
          })(),
        ],
      ]),
    );
    expect(parsedSub?.spawnedSubagents).toBe(true);
    expect(parsedSub?.subagentToolCount).toBe(4);
    expect(parsedSub?.isAutonomousTurn).toBe(true);
    expect(parsedSub?.inProgress).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "gwa-subagent-watch-test-"));
    try {
      const account: AccountEntry = makeAccount("acct-subagents");
      let xmlhttpRounds = 0;
      let hNvQHbCalls = 0;
      const fakeFetch = async (url: string) => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-sub-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-sub-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          // Wave 0: streams invoke_subagent progress frame + interim text and closes cleanly.
          const progPayload: unknown[] = new Array(25).fill(null);
          progPayload[1] = ["c_sub999", "r_wave0"];
          progPayload[6] = makeInvokeSubagentStep("Auditing NASA sheets 1-6"); // jspbField(payload, 6) => payload[6]
          const ansPayload: unknown[] = new Array(25).fill(null);
          ansPayload[1] = ["c_sub999", "r_wave0"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_wave0";
          cand[1] = ["All 9 visual audit subagents are now running in parallel."];
          cand[8] = [2];
          ansPayload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
          const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          hNvQHbCalls += 1;
          if (hNvQHbCalls === 1) {
            // Still on r_wave0 while subagents are executing tools.
            return new Response(
              makeTurnEnvelope({
                cid: "c_sub999",
                rid: "r_wave0",
                rcid: "rc_wave0",
                text: "All 9 visual audit subagents are now running in parallel.",
                steps: [
                  makeInvokeSubagentStep("Auditing NASA sheets 1-6"),
                  makeSubagentProgressStep("NASA Audit", "c_child_a", 6),
                ],
              }),
              { status: 200 },
            );
          }
          if (hNvQHbCalls === 2) {
            // Autonomous wakeup turn r_wave1 started and is still in progress (phase=1).
            return new Response(
              makeTurnEnvelope({
                cid: "c_sub999",
                rid: "r_wave1",
                rcid: "rc_wave1",
                text: "",
                thought: "Gathering 9 subagent verdicts",
                phase: 1,
                autonomous: true,
              }),
              { status: 200 },
            );
          }
          if (hNvQHbCalls === 3) {
            // Autonomous wakeup turn r_wave1 finalized AND spawned a 2nd wave of subagents!
            return new Response(
              makeTurnEnvelope({
                cid: "c_sub999",
                rid: "r_wave1",
                rcid: "rc_wave1",
                text: "All 9 NASA subagents finished. Two final Pixabay subagents are now running.",
                thought: "Gathering 9 subagent verdicts\n\nSpawning 2 Pixabay subagents",
                phase: 2,
                autonomous: true,
                steps: [makeInvokeSubagentStep("Auditing Pixabay cosmos sheets")],
              }),
              { status: 200 },
            );
          }
          // Poll 4: Final autonomous wakeup turn r_wave2 finalized with 0 new subagents!
          return new Response(
            makeTurnEnvelope({
              cid: "c_sub999",
              rid: "r_wave2",
              rcid: "rc_wave2",
              text: "Completed full visual audit: 19,405 clean clips kept.",
              thought: "Building final cleaned catalog",
              phase: 2,
              autonomous: true,
              steps: [],
            }),
            { status: 200 },
          );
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
        subagentWaitTimeoutMs: 500,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      session.beginTurn("audit all scenic clips with subagents");

      const streamed: string[] = [];
      const thoughts: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "audit all scenic clips with subagents",
        onChunk: (c) => streamed.push(c),
        onThought: (t) => thoughts.push(t),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(xmlhttpRounds).toBe(1);
      expect(hNvQHbCalls).toBe(4);
      expect(res.cursorRid).toBe("r_wave2");
      expect(res.cursorRcid).toBe("rc_wave2");
      expect(res.text).toContain("All 9 visual audit subagents are now running in parallel.");
      expect(res.text).toContain("Two final Pixabay subagents are now running.");
      expect(res.text).toContain("Completed full visual audit: 19,405 clean clips kept.");
      expect(streamed.join("")).toBe(res.text);
      expect(thoughts.join("")).toContain("Gathering 9 subagent verdicts");
      expect(thoughts.join("")).toContain("Spawning 2 Pixabay subagents");
      expect(thoughts.join("")).toContain("Building final cleaned catalog");
      expect(notices.some((n) => n.includes("Gemini background subagents are running"))).toBe(true);
      expect(notices.some((n) => n.includes("another wave of background subagents"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 1C: progress parser, multi-wave cancel, unconsumed sweep, send_state_unknown & wakeup auto-reattach", () => {
  test("parseProgressStepBody extracts nativeTools (excluding custom_mcp__*), vmBashBlock, skillsLookup, planMilestones, subagents & runLifecycle", () => {
    const nestedBody: unknown[] = new Array(14).fill(null);
    nestedBody[0] = [
      [
        "Searching docs",
        "",
        "",
        1,
        "Web Search",
        null,
        null,
        [["google", "search"]],
        "sub-corr-1",
        "sub-call-1",
      ],
      [
        "Reading local file",
        "",
        "",
        1,
        "Local MCP",
        null,
        null,
        [["custom_mcp__abc123", "read"]],
        "sub-corr-mcp",
        "sub-call-mcp",
      ],
    ];
    nestedBody[4] = [2, "c_child_1"];
    nestedBody[9] = "Found 3 matching docs";
    nestedBody[13] = true;

    const body: unknown[] = new Array(14).fill(null);
    body[0] = [
      [
        "Running bash check",
        "",
        "",
        1,
        "VM Shell",
        null,
        null,
        [["default_api", "execute_bash"]],
        "corr-vm-1",
        "call-vm-1",
      ],
      [
        "Editing local repo",
        "",
        "",
        1,
        "GeminiACP",
        null,
        null,
        [["custom_mcp__deadbeef", "edit"]],
        "corr-mcp-1",
        "call-mcp-1",
      ],
    ];
    body[2] = [
      ["", 2, "Inspect existing code"],
      ["", 1, "Implement Wave 1C"],
    ];
    body[4] = [1, "c_parent_1"];
    body[7] = [
      "lookup_skills",
      [
        ["system:subagent-delegation", null, "Parallel subagent delegation"],
        ["system:file-generation", null, "Sandbox file generation"],
      ],
    ];
    body[10] = [["Doc Researcher", "c_child_1", nestedBody, null, "sb-corr-1"]];
    body[12] = ["echo hello", "hello\n"];
    body[13] = false;

    const step: unknown[] = new Array(13).fill(null);
    step[12] = body;

    const parsed = parseProgressStepBody(step);
    expect(parsed.nativeTools).toHaveLength(1);
    expect(parsed.nativeTools[0]).toEqual({
      namespace: "default_api",
      toolName: "execute_bash",
      explanation: "Running bash check",
      groupLabel: "VM Shell",
      correlationHash: "corr-vm-1",
      callId: "call-vm-1",
    });
    expect(parsed.vmBashBlock).toEqual({ command: "echo hello", output: "hello\n" });
    expect(parsed.skillsLookup).toEqual({
      toolName: "lookup_skills",
      skills: [
        { name: "system:subagent-delegation", description: "Parallel subagent delegation" },
        { name: "system:file-generation", description: "Sandbox file generation" },
      ],
    });
    expect(parsed.planMilestones).toEqual([
      { status: "completed", label: "Inspect existing code" },
      { status: "in_progress", label: "Implement Wave 1C" },
    ]);
    expect(parsed.runLifecycle).toEqual({ runStatus: 1, cid: "c_parent_1", completed: false });
    expect(parsed.spawnedSubagents).toBe(true);
    expect(parsed.subagentToolCount).toBe(1);
    expect(parsed.subagents).toEqual([
      {
        subagentCid: "c_child_1",
        title: "Doc Researcher",
        status: "completed",
        statusCode: 2,
        completed: true,
        summary: "Found 3 matching docs",
        nestedTools: [
          {
            namespace: "google",
            toolName: "search",
            explanation: "Searching docs",
            groupLabel: "Web Search",
            correlationHash: "sub-corr-1",
            callId: "sub-call-1",
          },
        ],
        nestedToolCount: 1,
        correlationHash: "sb-corr-1",
      },
    ]);
  });

  test("parseConversationUnconsumedTurns sweeps fast consecutive autonomous turns in chronological order and emits deduplicated callbacks", async () => {
    const makeTurn = (opts: {
      cid: string;
      rid: string;
      rcid: string;
      text: string;
      autonomousWakeup?: boolean;
      steps?: unknown[];
    }) => {
      const cand: unknown[] = new Array(38).fill(null);
      cand[0] = opts.rcid;
      cand[1] = [opts.text];
      cand[8] = [2];
      const t3: unknown[] = new Array(5).fill(null);
      t3[0] = [cand];
      if (opts.steps) t3[4] = opts.steps;
      const turn: unknown[] = new Array(14).fill(null);
      turn[0] = [opts.cid, opts.rid];
      if (opts.autonomousWakeup) {
        const t2: unknown[] = new Array(19).fill(null);
        t2[18] = true;
        turn[2] = t2;
        turn[13] = [true, null, null, null, true];
      }
      turn[3] = t3;
      return turn;
    };

    const raw = JSON.stringify([
      [
        makeTurn({ cid: "c_sweep", rid: "r_w2", rcid: "rc_w2", text: "Wave 2 final", autonomousWakeup: true }),
        makeTurn({ cid: "c_sweep", rid: "r_w1", rcid: "rc_w1", text: "Wave 1 middle", autonomousWakeup: true }),
        makeTurn({ cid: "c_sweep", rid: "r_w0", rcid: "rc_w0", text: "Wave 0 initial" }),
      ],
    ]);
    const unconsumed = parseConversationUnconsumedTurns(raw, "r_w0");
    expect(unconsumed.map((t) => t.rid)).toEqual(["r_w1", "r_w2"]);
    expect(unconsumed[0]?.isAutonomousWakeup).toBe(true);
    expect(unconsumed[1]?.isAutonomousWakeup).toBe(true);

    // End-to-end: both r_w1 and r_w2 arrive in a single hNvQHb poll and neither is skipped;
    // progress callbacks are deduplicated across live processSession + hNvQHb; jSf9Qc heavy_turn fires.
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1c-sweep-"));
    try {
      const account = makeAccount("acct-sweep");
      const sharedStep: unknown[] = new Array(13).fill(null);
      const sharedBody: unknown[] = new Array(14).fill(null);
      sharedBody[0] = [
        ["Spawning workers", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-1", "c-1"],
      ];
      sharedBody[2] = [["", 1, "Run parallel workers"]];
      sharedBody[12] = ["ls -la", "file.ts\n"];
      sharedStep[12] = sharedBody;

      const wave2Step: unknown[] = new Array(13).fill(null);
      const wave2Body: unknown[] = new Array(14).fill(null);
      wave2Body[2] = [["", 2, "Run parallel workers"]];
      wave2Step[12] = wave2Body;

      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-sw"]]`, { status: 200, headers: { "x-http-session-id": "gsid-sw" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const progPayload: unknown[] = new Array(25).fill(null);
          progPayload[1] = ["c_sweep", "r_w0"];
          progPayload[6] = sharedStep;
          const ansPayload: unknown[] = new Array(25).fill(null);
          ansPayload[1] = ["c_sweep", "r_w0"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_w0";
          cand[1] = ["Wave 0 initial"];
          cand[8] = [2];
          ansPayload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
          const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          const inner = JSON.stringify([
            [
              makeTurn({ cid: "c_sweep", rid: "r_w2", rcid: "rc_w2", text: "Wave 2 final", autonomousWakeup: true, steps: [wave2Step] }),
              makeTurn({ cid: "c_sweep", rid: "r_w1", rcid: "rc_w1", text: "Wave 1 middle", autonomousWakeup: true, steps: [sharedStep] }),
              makeTurn({ cid: "c_sweep", rid: "r_w0", rcid: "rc_w0", text: "Wave 0 initial", steps: [sharedStep] }),
            ],
          ]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      const quotaReasons: string[] = [];
      pool.captureAccountUsage = async (_acc, reason) => {
        if (reason) quotaReasons.push(reason);
        return null;
      };
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 500,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      const nativeEvents: NativeToolUpdateEvent[] = [];
      const planUpdates: ParsedPlanMilestone[][] = [];

      const res = await driver.runTurn({
        session,
        promptText: "sweep consecutive waves",
        onChunk: () => {},
        onNotice: () => {},
        onNativeToolUpdate: (ev) => nativeEvents.push(ev),
        onPlanUpdate: (m) => planUpdates.push(m),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.text).toBe("Wave 0 initial\n\nWave 1 middle\n\nWave 2 final");
      expect(res.cursorRid).toBe("r_w2");
      // Deduplicated across live processSession + hNvQHb: invoke_subagent once + vm_bash once.
      expect(nativeEvents.filter((e) => e.kind === "tool")).toHaveLength(1);
      expect(nativeEvents.filter((e) => e.kind === "vm_bash")).toHaveLength(1);
      // Plan updated twice: in_progress then completed.
      expect(planUpdates).toHaveLength(2);
      expect(planUpdates[0]?.[0]?.status).toBe("in_progress");
      expect(planUpdates[1]?.[0]?.status).toBe("completed");
      // Multi-wave telemetry triggered heavy_turn quota capture.
      expect(quotaReasons).toContain("heavy_turn");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mid-wave cancelTurn() cancels parent cid/rid AND all active child subagentCids via NkpXw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1c-cancel-"));
    try {
      const account = makeAccount("acct-cancel");
      const cancelledTargets: Array<{ cid: string; rid: string }> = [];
      let pollCount = 0;

      const makeRunningSubagentsStep = () => {
        const childBody: unknown[] = new Array(14).fill(null);
        childBody[4] = [1, "c_child_alpha"];
        childBody[13] = false;
        const body: unknown[] = new Array(14).fill(null);
        body[0] = [
          ["Launching child agents", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-c", "id-c"],
        ];
        body[10] = [
          ["Worker Alpha", "c_child_alpha", childBody, null, "sb-a"],
          ["Worker Beta", "c_child_beta", childBody, null, "sb-b"],
        ];
        const step: unknown[] = new Array(13).fill(null);
        step[12] = body;
        return step;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=NkpXw") || bodyStr.includes("NkpXw")) {
          const decoded = decodeURIComponent(bodyStr);
          const fReqMatch = /f\.req=([^&]+)/.exec(bodyStr);
          if (fReqMatch?.[1]) {
            const outer = JSON.parse(decodeURIComponent(fReqMatch[1])) as unknown[][][];
            const innerPayload = JSON.parse(outer[0]![0]![1] as string) as [[string, string]];
            cancelledTargets.push({ cid: innerPayload[0]![0]!, rid: innerPayload[0]![1]! });
          } else if (decoded.includes("c_")) {
            cancelledTargets.push({ cid: "parsed", rid: "" });
          }
          return batchexecuteEnvelope("NkpXw", []);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-can"]]`, { status: 200, headers: { "x-http-session-id": "gsid-can" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const progPayload: unknown[] = new Array(25).fill(null);
          progPayload[1] = ["c_parent_can", "r_wave0"];
          progPayload[6] = makeRunningSubagentsStep();
          const ansPayload: unknown[] = new Array(25).fill(null);
          ansPayload[1] = ["c_parent_can", "r_wave0"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_wave0";
          cand[1] = ["Workers running..."];
          cand[8] = [2];
          ansPayload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
          const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          if (url.includes("c_child_alpha") || bodyStr.includes("c_child_alpha")) {
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_alpha";
            cand[1] = [""];
            cand[8] = [1];
            const inner = JSON.stringify([[[["c_child_alpha", "r_alpha_1"], null, null, [[cand]]]]]);
            return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
          }
          if (url.includes("c_child_beta") || bodyStr.includes("c_child_beta")) {
            // Simulate missing rid for child beta — cancelGeneration must still fire NkpXw with child cid.
            return new Response("", { status: 200 });
          }
          pollCount += 1;
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_wave0";
          cand[1] = ["Workers running..."];
          cand[8] = [2];
          const t3: unknown[] = new Array(5).fill(null);
          t3[0] = [cand];
          t3[4] = [makeRunningSubagentsStep()];
          const turn: unknown[] = new Array(14).fill(null);
          turn[0] = ["c_parent_can", "r_wave0"];
          turn[3] = t3;
          const inner = JSON.stringify([[turn]]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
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
        detachedPollIntervalMs: 15,
        subagentWaitTimeoutMs: 5_000,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });
      const ac = new AbortController();
      const subagentUpdates: ParsedSubagentBlock[] = [];

      const turnPromise = driver.runTurn({
        session,
        promptText: "run parallel workers then cancel",
        onChunk: () => {},
        onNotice: () => {},
        onSubagentUpdate: (sb) => subagentUpdates.push(sb),
        signal: ac.signal,
      });

      // Wait until we are firmly inside the hNvQHb subagent watch loop (after Wave 0 runRound closed).
      const deadline = Date.now() + 2_000;
      while (pollCount < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(pollCount).toBeGreaterThanOrEqual(1);
      expect(subagentUpdates.map((s) => s.subagentCid)).toEqual(["c_child_alpha", "c_child_beta"]);

      // Issue cancelTurn() while in the subagent watch loop, then abort the turn signal.
      await driver.cancelTurn(session);
      ac.abort();
      const res = await turnPromise;

      expect(res.status).toBe("cancelled");
      expect(cancelledTargets).toContainEqual({ cid: "c_parent_can", rid: "r_wave0" });
      expect(cancelledTargets).toContainEqual({ cid: "c_child_alpha", rid: "r_alpha_1" });
      expect(cancelledTargets).toContainEqual({ cid: "c_child_beta", rid: "" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("send_state_unknown fence blocks auto-replay and account failover on mid-submit transport drop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1c-fence-"));
    try {
      const account1 = makeAccount("acct-fence-1");
      const account2 = makeAccount("acct-fence-2");
      let sendAttempts = 0;

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-fence"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-fence" },
          });
        }
        if (
          url.includes("processSession") &&
          init?.method === "POST" &&
          typeof init.body === "string" &&
          decodeURIComponent(init.body).includes("mutating action do not replay")
        ) {
          sendAttempts += 1;
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account1, account2], client, bootstrap, cfg.gemini_http);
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
        promptText: "mutating action do not replay",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("error");
      expect(res.sendPhase).toBe("unknown");
      expect(res.submittedToGemini).toBe(true);
      // Crucial: strictly 1 submit attempt — neither same-account retry nor failover to account2!
      expect(sendAttempts).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects detached MCP autonomous wakeup and performs single-shot auto-reattach with inner[9] + @GeminiACP", async () => {
    expect(isDetachedMcpWakeupText("I cannot access the local repository because @GeminiACP is detached.")).toBe(true);
    expect(isDetachedMcpWakeupText("All tests passed and files were updated.")).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1c-reattach-"));
    try {
      const account = makeAccount("acct-reattach");
      let xmlhttpRounds = 0;
      const sentBodies: string[] = [];

      const makeInvokeStep = () => {
        const step: unknown[] = new Array(13).fill(null);
        step[12] = [
          [["Delegating analysis", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-r", "c-r"]],
        ];
        return step;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-999", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [null, null, null, null, null, null, null, null, null, null, null, null, null, []]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-re-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-re-${xmlhttpRounds}` },
          });
        }
        if (
          url.includes("processSession") &&
          init?.method === "POST" &&
          !url.includes("TYPE=terminate") &&
          bodyStr.includes("req0___data__")
        ) {
          sentBodies.push(decodeURIComponent(bodyStr));
          return new Response("", { status: 200 });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          if (xmlhttpRounds === 1) {
            const progPayload: unknown[] = new Array(25).fill(null);
            progPayload[1] = ["c_reattach_1", "r_wave0"];
            progPayload[6] = makeInvokeStep();
            const ansPayload: unknown[] = new Array(25).fill(null);
            ansPayload[1] = ["c_reattach_1", "r_wave0"];
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_wave0";
            cand[1] = ["Subagent launched."];
            cand[8] = [2];
            ansPayload[4] = [cand];
            const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
            const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
            const f3 = JSON.stringify([[3, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
          }
          // Round 2: single-shot auto-reattach continuation with MCP re-attached!
          return xmlhttpAnswerResponse("c_reattach_1", "r_reattach_2", "rc_reattach_2", "Local edits completed after MCP re-attach.");
        }
        if (url.includes("rpcids=hNvQHb")) {
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_wave1";
          cand[1] = ["Subagents finished, but I cannot access the local repo because @GeminiACP tools are unavailable."];
          cand[8] = [2];
          const t2: unknown[] = new Array(19).fill(null);
          t2[18] = true;
          const t3: unknown[] = new Array(5).fill(null);
          t3[0] = [cand];
          const turn: unknown[] = new Array(14).fill(null);
          turn[0] = ["c_reattach_1", "r_wave1"];
          turn[2] = t2;
          turn[3] = t3;
          turn[13] = [true, null, null, null, true];
          const inner = JSON.stringify([[turn]]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = false;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 500,
        maxAutoReattach: 1,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({
        cwd: dir,
        modelId: "gemini-task-pro-pool",
        config: cfg,
      });

      const wakeupSignals: DetachedWakeupInfo[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "analyze via subagents then edit local repo",
        onChunk: () => {},
        onNotice: () => {},
        onDetachedWakeup: (info) => {
          wakeupSignals.push(info);
        },
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(xmlhttpRounds).toBe(2);
      expect(wakeupSignals).toHaveLength(1);
      expect(wakeupSignals[0]?.customMcpId).toBe("app-mcp-999");
      expect(res.detachedWakeup?.rid).toBe("r_wave1");
      expect(res.cursorRid).toBe("r_reattach_2");
      expect(res.text).toContain("Local edits completed after MCP re-attach.");
      // Verify the re-attach round re-attached inner[9] (custom_mcp__app-mcp-999) + @GeminiACP mention.
      expect(sentBodies.length).toBeGreaterThanOrEqual(2);
      const reattachBody = sentBodies[sentBodies.length - 1]!;
      expect(reattachBody).toContain("custom_mcp__app-mcp-999");
      expect(reattachBody).toContain("@GeminiACP");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1B: isDetachedMcpWakeupText matches exact live r_f21619bd73ddccce wakeup text and dynamic mentions", () => {
    const liveWakeupText =
      "The `@GeminiACP` MCP bridge detached during context compaction, so I couldn't directly commit `clips.jsonl.gz` to the repository. Send a quick reply with `@GeminiACP` re-attached and I will finish committing.";
    expect(isDetachedMcpWakeupText(liveWakeupText)).toBe(true);
    expect(isDetachedMcpWakeupText("Send a follow-up with **@MyCustomMcp** re-attached.", "@MyCustomMcp")).toBe(true);
    expect(isDetachedMcpWakeupText("My `@CustomBridge` MCP tools disconnected mid-turn.", "@CustomBridge")).toBe(true);
    expect(isDetachedMcpWakeupText("I lost access to local workspace tools during compaction.")).toBe(true);
    expect(isDetachedMcpWakeupText("Completed all edits and pushed the branch cleanly.")).toBe(false);
  });

  test("Wave 1B: Wave 2 cancelTurn advances turnHandle.startRid so NkpXw cancels r_wave2 instead of finished r_wave1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1b-cancel-w2-"));
    try {
      const account = makeAccount("acct-cancel-w2");
      let hNvQHbCalls = 0;
      const cancelPayloads: string[] = [];

      const makeInvokeStep = () => {
        const step: unknown[] = new Array(13).fill(null);
        step[12] = [
          [["Launching subagent", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-w", "c-w"]],
        ];
        return step;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=NkpXw") || bodyStr.includes("NkpXw")) {
          cancelPayloads.push(decodeURIComponent(bodyStr));
          return batchexecuteEnvelope("NkpXw", [true]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-w2"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-w2" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const progPayload: unknown[] = new Array(25).fill(null);
          progPayload[1] = ["c_w2_cancel", "r_wave0"];
          progPayload[6] = makeInvokeStep();
          const ansPayload: unknown[] = new Array(25).fill(null);
          ansPayload[1] = ["c_w2_cancel", "r_wave0"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_wave0";
          cand[1] = ["Wave 0 launched."];
          cand[8] = [2];
          ansPayload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
          const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          hNvQHbCalls += 1;
          const makeTurn = (rid: string, rcid: string, text: string, phase: number, spawn: boolean) => {
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = rcid;
            cand[1] = text ? [text] : [];
            cand[8] = [phase];
            const t3: unknown[] = new Array(5).fill(null);
            t3[0] = [cand];
            if (spawn) t3[4] = [makeInvokeStep()];
            const turn: unknown[] = new Array(14).fill(null);
            turn[0] = ["c_w2_cancel", rid];
            turn[3] = t3;
            return turn;
          };
          // Poll 1: Wave 1 finished and spawned Wave 2.
          // Poll 2+: Wave 2 is now in progress (phase 1, no text yet).
          const turns =
            hNvQHbCalls === 1
              ? [makeTurn("r_wave1", "rc_wave1", "Wave 1 finished, launching Wave 2.", 2, true)]
              : [
                  makeTurn("r_wave2", "rc_wave2", "", 1, false),
                  makeTurn("r_wave1", "rc_wave1", "Wave 1 finished, launching Wave 2.", 2, true),
                ];
          const inner = JSON.stringify([turns]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 2_000,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const ac = new AbortController();

      const turnPromise = driver.runTurn({
        session,
        promptText: "multi-wave cancel test",
        onChunk: (delta) => {
          if (delta.includes("Wave 1 finished")) {
            setTimeout(() => {
              ac.abort(new Error("user cancelled during Wave 2"));
              void driver.cancelTurn(session);
            }, 25);
          }
        },
        onNotice: () => {},
        signal: ac.signal,
      });

      const res = await turnPromise;
      expect(res.status).toBe("cancelled");
      expect(cancelPayloads.some((p) => p.includes("r_wave2"))).toBe(true);
      expect(cancelPayloads.some((p) => p.includes("r_wave1"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1B: preserves preDownloadedArtifacts and detachedWakeup on reattachFailure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1b-reattach-fail-"));
    try {
      const account = makeAccount("acct-reattach-fail");
      let xmlhttpRounds = 0;
      const fileUrl =
        "https://contribution.usercontent.google.com/download?c=CgZjbGlwcw&filename=clips.jsonl.gz&opi=103135050";

      const makeInvokeStep = () => {
        const step: unknown[] = new Array(13).fill(null);
        step[12] = [
          [["Delegating analysis", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-rf", "c-rf"]],
        ];
        return step;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-777", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [null, null, null, null, null, null, null, null, null, null, null, null, null, []]);
        }
        if (url.startsWith("https://contribution.usercontent.google.com/download")) {
          return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), {
            status: 200,
            headers: { "content-type": "application/gzip" },
          });
        }
        if (url.includes("CVER=22")) {
          if (xmlhttpRounds >= 1) {
            return new Response("Internal Server Error", { status: 500 });
          }
          return new Response(`[["c","sid-rf"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-rf" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          const progPayload: unknown[] = new Array(25).fill(null);
          progPayload[1] = ["c_rf_1", "r_rf_0"];
          progPayload[6] = makeInvokeStep();
          const ansPayload: unknown[] = new Array(25).fill(null);
          ansPayload[1] = ["c_rf_1", "r_rf_0"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_rf_0";
          cand[1] = ["Subagent launched."];
          cand[8] = [2];
          ansPayload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
          const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_rf_1";
          cand[1] = [
            "The `@GeminiACP` MCP bridge detached during context compaction, so I couldn't directly commit `clips.jsonl.gz`. Send a quick reply with `@GeminiACP` re-attached.",
          ];
          cand[8] = [2];
          cand[12] = [
            {
              "59": [
                [
                  [
                    "[file-tag: clips.jsonl.gz]",
                    null,
                    [null, 9, "clips.jsonl.gz", null, null, "$tok", null, ["", fileUrl, ""], null, [1, 2], null, "application/gzip"],
                  ],
                ],
              ],
            },
          ];
          const t2: unknown[] = new Array(19).fill(null);
          t2[18] = true;
          const t3: unknown[] = new Array(5).fill(null);
          t3[0] = [cand];
          const turn: unknown[] = new Array(14).fill(null);
          turn[0] = ["c_rf_1", "r_rf_1"];
          turn[2] = t2;
          turn[3] = t3;
          turn[13] = [true, null, null, null, true];
          const inner = JSON.stringify([[turn]]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = false;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 500,
        maxAutoReattach: 1,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const res = await driver.runTurn({
        session,
        promptText: "generate clips then commit",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("error");
      expect(res.detachedWakeup?.rid).toBe("r_rf_1");
      expect(res.artifacts).toBeDefined();
      expect(res.artifacts?.some((p) => p.endsWith("clips.jsonl.gz"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1B: sets sendPhase='unknown' even when signal aborts mid-channel.send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1b-abort-send-"));
    try {
      const account = makeAccount("acct-abort-send");
      const ac = new AbortController();

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-ab"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-ab" },
          });
        }
        if (url.includes("processSession") && init?.method === "POST" && !url.includes("TYPE=terminate")) {
          ac.abort(new Error("user cancelled mid-submit"));
          throw new Error("The operation was aborted");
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const res = await driver.runTurn({
        session,
        promptText: "mutating command",
        onChunk: () => {},
        onNotice: () => {},
        signal: ac.signal,
      });

      expect(res.status).toBe("cancelled");
      expect(res.sendPhase).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1B: user elicitation approval of 154 mcp card calls QOyZyd (allowCustomMcpTools) and sends @GeminiACP Allow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1b-mcp-confirm-"));
    try {
      const account = makeAccount("acct-mcp-confirm");
      let xmlhttpRounds = 0;
      let qoyZydCalls = 0;
      const sentBodies: string[] = [];

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-555", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            [[[["custom_mcp__app-mcp-555", "bash"]], null, null, null, [null, null, null, null, 2], 0, false]],
          ]);
        }
        if (url.includes("rpcids=QOyZyd") || bodyStr.includes("QOyZyd")) {
          qoyZydCalls += 1;
          return batchexecuteEnvelope("QOyZyd", [true]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-mc-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-mc-${xmlhttpRounds}` },
          });
        }
        if (
          url.includes("processSession") &&
          init?.method === "POST" &&
          !url.includes("TYPE=terminate") &&
          bodyStr.includes("req0___data__")
        ) {
          sentBodies.push(decodeURIComponent(bodyStr));
          return new Response("", { status: 200 });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          if (xmlhttpRounds === 1) {
            const payload: unknown[] = new Array(25).fill(null);
            payload[1] = ["c_mc_1", "r_mc_1"];
            const mcpCard: unknown[] = new Array(9).fill(null);
            mcpCard[1] = "Allow GeminiACP";
            mcpCard[2] = "Execute local tool";
            mcpCard[6] = [null, null, null, "Allow"];
            const rich: unknown[] = new Array(35).fill(null);
            rich[34] = [[["custom_mcp__app-mcp-555"], { "154": mcpCard }]];
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_mc_1";
            cand[1] = ["http://googleusercontent.com/action_card_content/abc123"];
            cand[8] = [2];
            cand[12] = rich;
            payload[4] = [cand];
            const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
            const f2 = JSON.stringify([[2, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
          }
          return xmlhttpAnswerResponse("c_mc_1", "r_mc_2", "rc_mc_2", "Tool executed after user approval.");
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = false;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      let seenSupportsTextConfirm: boolean | undefined;
      const res = await driver.runTurn({
        session,
        promptText: "run local tool",
        onChunk: () => {},
        onNotice: () => {},
        onConfirmCard: async ({ card }) => {
          seenSupportsTextConfirm = card.supportsTextConfirm;
          return "allow";
        },
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.text).toBe("Tool executed after user approval.");
      expect(seenSupportsTextConfirm).toBe(true);
      expect(qoyZydCalls).toBe(1);
      expect(sentBodies.length).toBeGreaterThanOrEqual(2);
      expect(sentBodies[sentBodies.length - 1]).toContain("@GeminiACP  Allow");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2B: preserves controlToken across hNvQHb recovery, multi-round startCursor, and status='ok' return", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave2b-ctrl-tok-"));
    try {
      const account = makeAccount("acct-ctrl-tok");
      let xmlhttpRounds = 0;

      const makeInvokeStep = () => {
        const step: unknown[] = new Array(13).fill(null);
        step[12] = [
          [["Delegating analysis", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-ct", "c-ct"]],
        ];
        return step;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-888", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [null, null, null, null, null, null, null, null, null, null, null, null, null, []]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-ct-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-ct-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          if (xmlhttpRounds === 1) {
            const progPayload: unknown[] = new Array(25).fill(null);
            progPayload[1] = ["c_ct_1", "r_ct_0"];
            progPayload[6] = makeInvokeStep();
            progPayload[20] = ["ctrl-tok-wave2b"];
            const ansPayload: unknown[] = new Array(25).fill(null);
            ansPayload[1] = ["c_ct_1", "r_ct_0"];
            ansPayload[20] = ["ctrl-tok-wave2b"];
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_ct_0";
            cand[1] = ["Subagent launched."];
            cand[8] = [2];
            ansPayload[4] = [cand];
            const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
            const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
            const f3 = JSON.stringify([[3, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
          }
          // Round 2 (auto-reattach): emits NO payload[20] controlToken; must retain ctrl-tok-wave2b from startCursor.
          return xmlhttpAnswerResponse("c_ct_1", "r_ct_2", "rc_ct_2", "Finished with controlToken intact.");
        }
        if (url.includes("rpcids=hNvQHb")) {
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_ct_1";
          cand[1] = ["The `@GeminiACP` MCP bridge detached during wakeup; please re-attach."];
          cand[8] = [2];
          const t2: unknown[] = new Array(19).fill(null);
          t2[18] = true;
          const t3: unknown[] = new Array(5).fill(null);
          t3[0] = [cand];
          const turn: unknown[] = new Array(14).fill(null);
          turn[0] = ["c_ct_1", "r_ct_1"];
          turn[2] = t2;
          turn[3] = t3;
          turn[13] = [true, null, null, null, true];
          const inner = JSON.stringify([[turn]]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = false;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 500,
        maxAutoReattach: 1,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const res = await driver.runTurn({
        session,
        promptText: "run subagent then reattach",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(xmlhttpRounds).toBe(2);
      expect(res.controlToken).toBe("ctrl-tok-wave2b");
      expect(session.getSlot(account.id, session.interactionMode)?.controlToken).toBe("ctrl-tok-wave2b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2B: preserves preDownloadedArtifacts when postReattachRelay fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave2b-post-reattach-"));
    try {
      const account = makeAccount("acct-post-reattach");
      let xmlhttpRounds = 0;
      const fileUrl =
        "https://contribution.usercontent.google.com/download?c=CgZjbGlwcw&filename=clips.jsonl.gz&opi=103135050";
      const relayImgPath = join(dir, "post-reattach-preview.png");
      writeFileSync(relayImgPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const makeInvokeStep = () => {
        const step: unknown[] = new Array(13).fill(null);
        step[12] = [
          [["Delegating analysis", "", "", 1, "Subagents", null, null, [["default_api", "invoke_subagent"]], "h-pr", "c-pr"]],
        ];
        return step;
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = false;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-999", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [null, null, null, null, null, null, null, null, null, null, null, null, null, []]);
        }
        if (url.startsWith("https://contribution.usercontent.google.com/download")) {
          return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), {
            status: 200,
            headers: { "content-type": "application/gzip" },
          });
        }
        if (url.includes("/upload")) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-pr-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-pr-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          if (xmlhttpRounds === 1) {
            const progPayload: unknown[] = new Array(25).fill(null);
            progPayload[1] = ["c_pr_1", "r_pr_0"];
            progPayload[6] = makeInvokeStep();
            const ansPayload: unknown[] = new Array(25).fill(null);
            ansPayload[1] = ["c_pr_1", "r_pr_0"];
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_pr_0";
            cand[1] = ["Subagent launched."];
            cand[8] = [2];
            ansPayload[4] = [cand];
            const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, progPayload]]]]]]]]);
            const f2 = JSON.stringify([[2, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, ansPayload]]]]]]]]);
            const f3 = JSON.stringify([[3, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
          }
          // Round 2 (auto-reattach): succeeds and stages a tool image so postReattachRelay runs and fails on 401 upload.
          session.queueToolImage(relayImgPath, "html_preview", "hash-post-reattach-fail");
          return xmlhttpAnswerResponse("c_pr_1", "r_pr_2", "rc_pr_2", "Reattach round ran preview.");
        }
        if (url.includes("rpcids=hNvQHb")) {
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_pr_1";
          cand[1] = [
            "The `@GeminiACP` MCP bridge detached during context compaction, so I couldn't directly commit `clips.jsonl.gz`. Send a quick reply with `@GeminiACP` re-attached.",
          ];
          cand[8] = [2];
          cand[12] = [
            {
              "59": [
                [
                  [
                    "[file-tag: clips.jsonl.gz]",
                    null,
                    [null, 9, "clips.jsonl.gz", null, null, "$tok", null, ["", fileUrl, ""], null, [1, 2], null, "application/gzip"],
                  ],
                ],
              ],
            },
          ];
          const t2: unknown[] = new Array(19).fill(null);
          t2[18] = true;
          const t3: unknown[] = new Array(5).fill(null);
          t3[0] = [cand];
          const turn: unknown[] = new Array(14).fill(null);
          turn[0] = ["c_pr_1", "r_pr_1"];
          turn[2] = t2;
          turn[3] = t3;
          turn[13] = [true, null, null, null, true];
          const inner = JSON.stringify([[turn]]);
          return new Response(`)]}'\n\n${JSON.stringify([["wrb.fr", "hNvQHb", inner, null, null, null, "generic"]])}\n`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        detachedPollIntervalMs: 10,
        subagentWaitTimeoutMs: 500,
        maxAutoReattach: 1,
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const res = await driver.runTurn({
        session,
        promptText: "generate clips then preview",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("error");
      expect(res.artifacts).toBeDefined();
      expect(res.artifacts?.some((p) => p.endsWith("clips.jsonl.gz"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3B: mergeArtifacts preserves first-seen order, deduplicates, and filters empty entries", () => {
    expect(mergeArtifacts()).toBeUndefined();
    expect(mergeArtifacts(undefined, [], [""])).toBeUndefined();
    expect(
      mergeArtifacts(["/tmp/a.png", "/tmp/b.png"], ["/tmp/b.png", "/tmp/c.png"], undefined, ["", "/tmp/a.png", "/tmp/d.png"]),
    ).toEqual(["/tmp/a.png", "/tmp/b.png", "/tmp/c.png", "/tmp/d.png"]);
  });

  test("Wave 3B: persistRecoveredCursor isolates cross-conversation slots and controlToken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave3b-cross-conv-"));
    try {
      const account = makeAccount("acct-cross-conv");
      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("rpcids=SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [[]]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-cross-1"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-cross-1" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          // Return a DIFFERENT conversation (c_new_conv) with no controlToken and no rcid on the first frame.
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_new_conv", "r_new_1"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "";
          cand[1] = ["Fresh conversation reply."];
          cand[8] = [2];
          payload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      // Seed an existing slot for an older conversation on the same account/mode.
      session.assignedAccountId = account.id;
      session.conversationUrl = "https://gemini.google.com/u/0/app/old_conv";
      session.setSlot({
        accountId: account.id,
        interactionMode: session.interactionMode,
        conversationUrl: "https://gemini.google.com/u/0/app/old_conv",
        lastSyncedMessageId: 42,
        cursorRid: "r_old_42",
        cursorRcid: "rc_old_42",
        controlToken: "ctrl-old-conv",
      });

      const res = await driver.runTurn({
        session,
        promptText: "hi in new conv",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.conversationUrl).toContain("new_conv");
      expect(res.controlToken).toBeNull();
      const slot = session.getSlot(account.id, session.interactionMode);
      expect(slot?.conversationUrl).toContain("new_conv");
      expect(slot?.lastSyncedMessageId).toBe(0);
      expect(slot?.cursorRid).toBe("r_new_1");
      expect(slot?.cursorRcid).toBeNull();
      expect(slot?.controlToken).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3B: runRound error and cancel return paths preserve controlToken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave3b-err-cancel-ct-"));
    try {
      const account = makeAccount("acct-err-cancel-ct");

      // Case 1: stream emits controlToken then returns a canned backend error.
      const errFetch = async (url: string): Promise<Response> => {
        if (url.includes("rpcids=SFvMZb")) return batchexecuteEnvelope("SFvMZb", [[]]);
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-err-ct"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-err-ct" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_err_ct", "r_err_1"];
          payload[20] = ["ctrl-tok-on-error"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_err_1";
          cand[1] = ["Something went wrong."];
          cand[8] = [2];
          payload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const errClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: errFetch });
      const bootstrap = makeFakeBootstrap();
      const errPool = new GeminiHttpPool([account], errClient, bootstrap, cfg.gemini_http);
      errPool.captureAccountUsage = async () => null;
      const errDriver = new GeminiHttpDriver(errClient, bootstrap, errPool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session1 = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const errRes = await errDriver.runTurn({
        session: session1,
        promptText: "trigger canned error",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(errRes.status).toBe("error");
      expect(errRes.controlToken).toBe("ctrl-tok-on-error");

      // Case 2: stream emits controlToken then is cancelled mid-stream.
      const ac = new AbortController();
      const cancelFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("rpcids=SFvMZb")) return batchexecuteEnvelope("SFvMZb", [[]]);
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-cancel-ct"]]`, {
            status: 200,
            headers: { "x-http-session-id": "gsid-cancel-ct" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_cancel_ct", "r_cancel_1"];
          payload[20] = ["ctrl-tok-on-cancel"];
          const cand: unknown[] = new Array(38).fill(null);
          cand[0] = "rc_cancel_1";
          cand[1] = ["Partial streaming response..."];
          cand[8] = [1];
          payload[4] = [cand];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode(`${f1.length}\n${f1}`));
              init?.signal?.addEventListener(
                "abort",
                () => {
                  controller.error(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cancelClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: cancelFetch });
      const cancelPool = new GeminiHttpPool([account], cancelClient, bootstrap, cfg.gemini_http);
      cancelPool.captureAccountUsage = async () => null;
      const cancelDriver = new GeminiHttpDriver(cancelClient, bootstrap, cancelPool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session2 = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const cancelRes = await cancelDriver.runTurn({
        session: session2,
        promptText: "trigger cancel after controlToken",
        onChunk: () => {
          ac.abort();
        },
        onNotice: () => {},
        signal: ac.signal,
      });
      expect(cancelRes.status).toBe("cancelled");
      expect(cancelRes.controlToken).toBe("ctrl-tok-on-cancel");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3B: Bard 1097 clears expiredSlot.controlToken and activeRoundCursor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave3b-1097-ct-"));
    try {
      const account = makeAccount("acct-1097-ct");
      let xmlhttpCalls = 0;
      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("rpcids=SFvMZb")) return batchexecuteEnvelope("SFvMZb", [[]]);
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-1097-${xmlhttpCalls}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-1097-${xmlhttpCalls}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpCalls += 1;
          if (xmlhttpCalls === 1) {
            const errFrame = JSON.stringify([[1, { __sm__: { status: [[[null, null, [[null, [1097]]]]]] } }]]);
            return new Response(`${errFrame.length}\n${errFrame}`, { status: 200 });
          }
          // Fresh conversation after 1097 emits NO controlToken; must NOT inherit the expired controlToken.
          return xmlhttpAnswerResponse("c_fresh_1097", "r_fresh_1", "rc_fresh_1", "Recovered cleanly.");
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      session.assignedAccountId = account.id;
      session.conversationUrl = "https://gemini.google.com/u/0/app/expired_1097";
      session.setSlot({
        accountId: account.id,
        interactionMode: session.interactionMode,
        conversationUrl: "https://gemini.google.com/u/0/app/expired_1097",
        lastSyncedMessageId: 5,
        cursorRid: "r_expired",
        cursorRcid: "rc_expired",
        controlToken: "ctrl-expired-1097",
      });

      const slotControlTokensObserved: Array<string | null> = [];
      const res = await driver.runTurn({
        session,
        promptText: "continue expired chat",
        onChunk: () => {},
        onNotice: () => {},
        onStateChange: () => {
          slotControlTokensObserved.push(session.getSlot(account.id, session.interactionMode)?.controlToken ?? null);
        },
        signal: new AbortController().signal,
      });

      expect(xmlhttpCalls).toBe(2);
      expect(res.status).toBe("ok");
      expect(res.conversationUrl).toContain("fresh_1097");
      expect(res.controlToken).toBeNull();
      expect(slotControlTokensObserved[0]).toBeNull();
      expect(session.getSlot(account.id, session.interactionMode)?.controlToken).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 4: withFollowUpFlag does not leak c_1 controlToken/rid/rcid onto a c_2 error result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave4-followup-guard-"));
    try {
      const account = makeAccount("acct-followup-guard");
      let xmlhttpRounds = 0;
      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (url.includes("rpcids=SFvMZb") || bodyStr.includes("SFvMZb")) {
          return batchexecuteEnvelope("SFvMZb", [
            [["app-mcp-555", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0]]],
          ]);
        }
        if (url.includes("rpcids=PXXNzd") || bodyStr.includes("PXXNzd")) {
          return batchexecuteEnvelope("PXXNzd", [
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            [[[["custom_mcp__app-mcp-555", "bash"]], null, null, null, [null, null, null, null, 2], 0, false]],
          ]);
        }
        if (url.includes("rpcids=QOyZyd") || bodyStr.includes("QOyZyd")) {
          return batchexecuteEnvelope("QOyZyd", [true]);
        }
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-fg-${xmlhttpRounds}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-fg-${xmlhttpRounds}` },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          xmlhttpRounds += 1;
          if (xmlhttpRounds === 1) {
            const payload: unknown[] = new Array(25).fill(null);
            payload[1] = ["c_1", "r_1"];
            payload[20] = ["ctrl-c1"];
            const mcpCard: unknown[] = new Array(9).fill(null);
            mcpCard[1] = "Allow GeminiACP";
            mcpCard[2] = "Execute local tool";
            mcpCard[6] = [null, null, null, "Allow"];
            const rich: unknown[] = new Array(35).fill(null);
            rich[34] = [[["custom_mcp__app-mcp-555"], { "154": mcpCard }]];
            const cand: unknown[] = new Array(38).fill(null);
            cand[0] = "rc_1";
            cand[1] = ["http://googleusercontent.com/action_card_content/abc123"];
            cand[8] = [2];
            cand[12] = rich;
            payload[4] = [cand];
            const f1 = JSON.stringify([
              [1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]],
            ]);
            const f2 = JSON.stringify([[2, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
          }
          // Round 2 (auto-confirm follow-up): emits a frame on a different conversation c_2
          // with no rid, rcid, or controlToken, then errors mid-stream.
          // withFollowUpFlag must NOT inherit c_1's cursor metadata onto the c_2 error result.
          const payload2: unknown[] = new Array(25).fill(null);
          payload2[1] = ["c_2", ""];
          const f1 = JSON.stringify([
            [1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload2]]]]]]],
          ]);
          const enc = new TextEncoder();
          let sentFirstChunk = false;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sentFirstChunk) {
                sentFirstChunk = true;
                controller.enqueue(enc.encode(`${f1.length}\n${f1}`));
                return;
              }
              controller.error(new Error("stream failure on c_2"));
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig();
      cfg.mcp.devmode_app_mention = "@GeminiACP";
      cfg.mcp.public_url = "https://example.test/mcp";
      cfg.gemini_http.auto_allow_devmode_tools = true;
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      const bootstrap = makeFakeBootstrap();
      const pool = new GeminiHttpPool([account], client, bootstrap, cfg.gemini_http);
      pool.captureAccountUsage = async () => null;
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        connectorCachePath: join(dir, "connector-cache.json"),
        taskStateCachePath: join(dir, "task-state.json"),
        botGuardSolver: { getToken: async () => ({ response: "bg-tok", salt: "salt" }) },
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-task-pro-pool", config: cfg });
      const res = await driver.runTurn({
        session,
        promptText: "trigger follow-up error on different conversation",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(xmlhttpRounds).toBe(2);
      expect(res.status).toBe("error");
      expect(res.conversationUrl).toBe("https://gemini.google.com/u/0/app/2");
      expect(res.cursorRid).toBeNull();
      expect(res.cursorRcid).toBeNull();
      expect(res.controlToken).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
