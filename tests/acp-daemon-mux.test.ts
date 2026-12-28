import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import {
  MUX_ENV_KEYS,
  startAcpDaemonMux,
  type RunningAcpDaemonMux,
} from "../src/acp/daemon-mux.ts";
import type { PromptExecutor } from "../src/acp/server.ts";
import { shouldUseAcpShim, tryRunAcpShim } from "../src/acp/shim.ts";
import { defaultConfig } from "../src/config.ts";
import { resolveT3Endpoint } from "../src/mcp/t3-proxy.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

interface JsonRpcLineClient {
  socket: Socket;
  sendRaw(line: string): void;
  request(id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function connectJsonRpcClient(
  socketPath: string,
  helloEnv?: Record<string, string>,
): Promise<JsonRpcLineClient> {
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  const rl = createInterface({ input: socket, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof msg.id === "number") {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });

  if (helloEnv !== undefined) {
    socket.write(`${JSON.stringify({ __gemini_acp_mux_hello: 1, env: helloEnv })}\n`);
  }

  return {
    socket,
    sendRaw(line: string) {
      socket.write(line);
    },
    request(id: number, method: string, params: Record<string, unknown> = {}) {
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for RPC response id=${id} (${method})`));
        }, 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    async close() {
      rl.close();
      await new Promise<void>((resolve) => {
        if (socket.destroyed) {
          resolve();
          return;
        }
        socket.once("close", () => resolve());
        socket.end();
      });
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeStubExecutor(): PromptExecutor {
  return {
    async runTurn() {
      return {
        text: "ok",
        accountId: "test-acc",
        accountTier: "pro",
        status: "ok",
      };
    },
  };
}

describe("ACP daemon mux & thin stdio shim", () => {
  let tmpDir = "";
  let db: TelemetryDB;
  let prevThreadId: string | undefined;

  beforeAll(() => {
    prevThreadId = process.env.T3CODE_THREAD_ID;
    delete process.env.T3CODE_THREAD_ID;
    tmpDir = mkdtempSync(join(tmpdir(), "gemini-acp-mux-"));
    db = new TelemetryDB(":memory:");
  });

  afterAll(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
    if (prevThreadId !== undefined) process.env.T3CODE_THREAD_ID = prevThreadId;
    else delete process.env.T3CODE_THREAD_ID;
  });

  function makeTestConfig() {
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    return cfg;
  }

  test("2 concurrent Unix socket clients isolate clientEnv without mutating process.env", async () => {
    const socketPath = join(tmpDir, "concurrent.sock");
    const mux = await startAcpDaemonMux({
      socketPath,
      config: makeTestConfig(),
      telemetry: db,
      executor: makeStubExecutor(),
    });

    try {
      const mode = statSync(socketPath).mode & 0o777;
      expect(mode).toBe(0o600);

      const [c1, c2] = await Promise.all([
        connectJsonRpcClient(socketPath, {
          T3CODE_THREAD_ID: "thread-alpha",
          GEMINI_ACP_DELEGATION_DEPTH: "1",
          GEMINI_ACP_PERMISSION_MODE: "client-boundary",
          UNALLOWED_SECRET: "must-be-ignored",
        }),
        connectJsonRpcClient(socketPath, {
          T3CODE_THREAD_ID: "thread-beta",
          GEMINI_ACP_DELEGATION_DEPTH: "2",
          GEMINI_ACP_PERMISSION_MODE: "full-access",
        }),
      ]);

      const [init1, init2] = await Promise.all([
        c1.request(1, "initialize", { protocolVersion: 1 }),
        c2.request(1, "initialize", { protocolVersion: 1 }),
      ]);
      expect((init1.result as { protocolVersion: number }).protocolVersion).toBe(1);
      expect((init2.result as { protocolVersion: number }).protocolVersion).toBe(1);

      const [s1Res, s2Res] = await Promise.all([
        c1.request(2, "session/new", { cwd: tmpDir }),
        c2.request(2, "session/new", { cwd: tmpDir }),
      ]);

      const sid1 = (s1Res.result as { sessionId: string }).sessionId;
      const sid2 = (s2Res.result as { sessionId: string }).sessionId;
      expect(sid1).toBeTruthy();
      expect(sid2).toBeTruthy();
      expect(sid1).not.toBe(sid2);

      const sess1 = mux.getSession(sid1);
      const sess2 = mux.getSession(sid2);
      expect(sess1?.threadId).toBe("thread-alpha");
      expect(sess1?.delegationDepth).toBe(1);
      expect(sess1?.permissionMode).toBe("client-boundary");

      expect(sess2?.threadId).toBe("thread-beta");
      expect(sess2?.delegationDepth).toBe(2);
      expect(sess2?.permissionMode).toBe("full-access");

      expect(mux.getConnectionCount()).toBe(2);
      expect(mux.getSessionCount()).toBe(2);
      expect(mux.isIdle()).toBe(true);
      expect(process.env.T3CODE_THREAD_ID).toBeUndefined();

      // Clean disconnect of client 1 tears down ONLY client 1's session while client 2 stays active.
      await c1.close();
      await waitFor(() => mux.getSession(sid1) === null && mux.getConnectionCount() === 1);

      expect(mux.getSession(sid1)).toBeNull();
      expect(mux.getSession(sid2)?.threadId).toBe("thread-beta");
      expect(mux.getSessionCount()).toBe(1);

      const listRes = await c2.request(3, "session/list", { cwd: tmpDir });
      expect(Array.isArray((listRes.result as { sessions: unknown[] }).sessions)).toBe(true);

      await c2.close();
      await waitFor(() => mux.getConnectionCount() === 0 && mux.getSessionCount() === 0);
    } finally {
      await mux.stop();
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("raw JSON-RPC client without hello frame works seamlessly", async () => {
    const socketPath = join(tmpDir, "raw.sock");
    const mux = await startAcpDaemonMux({
      socketPath,
      config: makeTestConfig(),
      telemetry: db,
      executor: makeStubExecutor(),
    });

    try {
      const rawClient = await connectJsonRpcClient(socketPath);
      const initRes = await rawClient.request(10, "initialize", { protocolVersion: 1 });
      expect((initRes.result as { protocolVersion: number }).protocolVersion).toBe(1);

      const newRes = await rawClient.request(11, "session/new", { cwd: tmpDir });
      const sid = (newRes.result as { sessionId: string }).sessionId;
      expect(sid).toBeTruthy();
      expect(mux.getSession(sid)?.sessionId).toBe(sid);

      await rawClient.close();
      await waitFor(() => mux.getSessionCount() === 0);
    } finally {
      await mux.stop();
    }
  });

  test("unlinks stale socket file and refuses to clobber a live socket", async () => {
    const stalePath = join(tmpDir, "stale.sock");
    // A non-listening path entry yields ECONNREFUSED when probed via Unix domain socket connect.
    writeFileSync(stalePath, "stale");
    expect(existsSync(stalePath)).toBe(true);

    let mux: RunningAcpDaemonMux | null = null;
    try {
      mux = await startAcpDaemonMux({
        socketPath: stalePath,
        config: makeTestConfig(),
        telemetry: db,
        executor: makeStubExecutor(),
      });
      expect(existsSync(stalePath)).toBe(true);

      // Attempting to bind a second daemon mux on the live socket MUST throw and NOT clobber it.
      await expect(
        startAcpDaemonMux({
          socketPath: stalePath,
          config: makeTestConfig(),
          telemetry: db,
          executor: makeStubExecutor(),
        }),
      ).rejects.toThrow(/already active/i);

      // Verify the original live mux is still healthy and serving requests.
      const client = await connectJsonRpcClient(stalePath);
      const initRes = await client.request(1, "initialize", { protocolVersion: 1 });
      expect((initRes.result as { protocolVersion: number }).protocolVersion).toBe(1);
      await client.close();
    } finally {
      if (mux) await mux.stop();
    }
  });

  test("shouldUseAcpShim and tryRunAcpShim fallback + live round-trip", async () => {
    expect(MUX_ENV_KEYS).toContain("T3CODE_THREAD_ID");
    expect(shouldUseAcpShim([], {})).toBe(true);
    expect(shouldUseAcpShim(["--standalone"], {})).toBe(false);
    expect(shouldUseAcpShim([], { GEMINI_ACP_STANDALONE: "1" })).toBe(false);
    expect(shouldUseAcpShim([], { GEMINI_WEB_ACP_CONFIG: "/tmp/cfg.json" })).toBe(false);
    expect(shouldUseAcpShim([], { GEMINI_WEB_ACP_PORT: "9999" })).toBe(false);
    expect(shouldUseAcpShim([], { GEMINI_WEB_ACP_DB_PATH: "/tmp/db.sqlite" })).toBe(false);
    expect(shouldUseAcpShim([], { GEMINI_WEB_ACP_ACCOUNTS: "/tmp/acc.json" })).toBe(false);
    expect(shouldUseAcpShim([], { NODE_ENV: "test" })).toBe(false);
    expect(shouldUseAcpShim([], { BUN_ENV: "test" })).toBe(false);
    expect(
      shouldUseAcpShim([], { NODE_ENV: "test", GEMINI_ACP_SOCKET_PATH: "/tmp/custom.sock" }),
    ).toBe(true);

    // Absent socket falls back cleanly with handled=false.
    const missing = await tryRunAcpShim({
      socketPath: join(tmpDir, "does-not-exist.sock"),
      connectTimeoutMs: 150,
    });
    expect(missing).toEqual({ handled: false, exitCode: 0 });

    // Live socket round-trip through tryRunAcpShim.
    const livePath = join(tmpDir, "shim-live.sock");
    const mux = await startAcpDaemonMux({
      socketPath: livePath,
      config: makeTestConfig(),
      telemetry: db,
      executor: makeStubExecutor(),
    });

    try {
      const fakeStdin = new PassThrough();
      const fakeStdout = new PassThrough();
      const received: Record<string, unknown>[] = [];
      const rl = createInterface({ input: fakeStdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
      });

      const shimPromise = tryRunAcpShim({
        socketPath: livePath,
        env: { T3CODE_THREAD_ID: "shim-thread-99" },
        stdin: fakeStdin,
        stdout: fakeStdout,
      });

      fakeStdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
      await waitFor(() => received.some((m) => m.id === 1));

      fakeStdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: tmpDir } })}\n`);
      await waitFor(() => received.some((m) => m.id === 2));

      const sessionReply = received.find((m) => m.id === 2);
      const sid = (sessionReply?.result as { sessionId: string }).sessionId;
      expect(mux.getSession(sid)?.threadId).toBe("shim-thread-99");

      fakeStdin.end();
      const shimRes = await shimPromise;
      rl.close();
      expect(shimRes).toEqual({ handled: true, exitCode: 0 });
    } finally {
      await mux.stop();
    }
  });

  test("resolveT3Endpoint honors custom env without mutating process.env", () => {
    const beforeEndpoint = process.env.T3_ACP_MCP_ENDPOINT;
    const beforeAuth = process.env.T3_ACP_MCP_AUTHORIZATION;
    const endpoint = resolveT3Endpoint(undefined, 3, {
      T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:4321/mcp",
      T3_ACP_MCP_AUTHORIZATION: "Bearer custom-token",
    });
    expect(endpoint).toEqual({
      url: "http://127.0.0.1:4321/mcp",
      authorization: "Bearer custom-token",
      maxDelegationDepth: 3,
    });
    expect(process.env.T3_ACP_MCP_ENDPOINT).toBe(beforeEndpoint);
    expect(process.env.T3_ACP_MCP_AUTHORIZATION).toBe(beforeAuth);
  });

  test("mux sessions enforce multi-session session_id routing on MCP hub and do not inherit daemon process.env when clientEnv is empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-mux-mcp-"));
    const sockPath = join(dir, "acp.sock");
    const db = new TelemetryDB(join(dir, "telemetry.sqlite"));
    const cfg = defaultConfig();
    cfg.telemetry.db_path = join(dir, "telemetry.sqlite");
    const prevThreadId = process.env.T3CODE_THREAD_ID;
    process.env.T3CODE_THREAD_ID = "daemon-leaked-thread";

    let mcp: Awaited<ReturnType<typeof import("../src/mcp/server.ts").startMcpServer>> | null = null;
    const { startMcpServer } = await import("../src/mcp/server.ts");
    const mux = await startAcpDaemonMux({
      socketPath: sockPath,
      config: cfg,
      telemetry: db,
      executor: makeStubExecutor(),
      onSessionRegistered: (sid) => mcp?.registerSession(sid),
      onSessionUnregistered: (sid) => mcp?.unregisterSession(sid),
    });
    mcp = startMcpServer({
      config: { ...cfg.mcp, port: 0, secret: "mux-test-secret" },
      telemetry: db,
      getSession: (sid) => mux.getSession(sid),
      preferPeers: true,
    });

    const c1 = await connectJsonRpcClient(sockPath, {});
    const c2 = await connectJsonRpcClient(sockPath, { T3CODE_THREAD_ID: "client-2-thread" });
    try {
      await c1.request(1, "initialize", { protocolVersion: 1 });
      await c2.request(1, "initialize", { protocolVersion: 1 });
      const s1Res = await c1.request(2, "session/new", { cwd: dir });
      const s2Res = await c2.request(2, "session/new", { cwd: dir });
      const s1Id = (s1Res.result as { sessionId: string }).sessionId;
      const s2Id = (s2Res.result as { sessionId: string }).sessionId;

      expect(mux.getSession(s1Id)?.threadId).toBeNull();
      expect(mux.getSession(s2Id)?.threadId).toBe("client-2-thread");

      // Calling tools/call WITHOUT session_id when 2 mux sessions are active MUST error to prevent cross-thread leaks.
      const res = await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "read", arguments: { path: "package.json" } },
        }),
      });
      const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("session_id");
    } finally {
      if (prevThreadId === undefined) delete process.env.T3CODE_THREAD_ID;
      else process.env.T3CODE_THREAD_ID = prevThreadId;
      await c1.close();
      await c2.close();
      await mux.stop(1000);
      mcp?.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
