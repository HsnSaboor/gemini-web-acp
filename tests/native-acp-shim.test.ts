import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shouldUseAcpShim } from "../src/acp/shim.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SHIM_BIN = join(REPO_ROOT, "dist", "gemini-web-acp");

let workDir = "";

function startMockServer(
  sockPath: string,
  onConn: (socket: Socket) => void,
  allowHalfOpen = false,
): Promise<Server> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer({ allowHalfOpen }, onConn);
    server.once("error", rejectPromise);
    server.listen(sockPath, () => {
      server.off("error", rejectPromise);
      resolvePromise(server);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

function readPssKb(pid: number): number {
  const rollupPath = `/proc/${pid}/smaps_rollup`;
  if (existsSync(rollupPath)) {
    const text = readFileSync(rollupPath, "utf8");
    const match = text.match(/^Pss:\s+(\d+)\s+kB$/m);
    if (match) return Number(match[1]);
  }
  const smapsPath = `/proc/${pid}/smaps`;
  if (existsSync(smapsPath)) {
    const text = readFileSync(smapsPath, "utf8");
    let total = 0;
    for (const m of text.matchAll(/^Pss:\s+(\d+)\s+kB$/gm)) {
      total += Number(m[1]);
    }
    if (total > 0) return total;
  }
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
  return rssMatch ? Number(rssMatch[1]) : -1;
}

describe("native C99 ACP shim", () => {
  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "acp-shim-"));
    const build = Bun.spawnSync(["bun", "run", "build:shim"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0) {
      throw new Error(
        `build:shim failed (${build.exitCode}): ${build.stderr.toString()}`,
      );
    }
    expect(existsSync(SHIM_BIN)).toBe(true);
    expect(statSync(SHIM_BIN).size).toBeLessThan(1024 * 1024);
  });

  afterAll(() => {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("relays handshake with JSON-escaped MUX_ENV_KEYS and bidirectional JSON-RPC", async () => {
    const sockPath = join(workDir, "relay.sock");
    const state: {
      hello: Record<string, unknown> | null;
      rpc: Record<string, unknown> | null;
    } = { hello: null, rpc: null };

    const server = await startMockServer(sockPath, (socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (!state.hello) {
            state.hello = parsed;
          } else {
            state.rpc = parsed;
            socket.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { ok: true } })}\n`,
            );
            socket.end();
          }
          nl = buf.indexOf("\n");
        }
      });
    });

    const specialThreadId = 'thread-"quoted"\\slash\nline2\tcol\x01end';
    const specialAuth = 'Bearer "tok\\en"\r\nnext';
    const endpoint = "http://127.0.0.1:9999/mcp";

    try {
      const proc = Bun.spawn([SHIM_BIN, "--acp"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: workDir,
          GEMINI_ACP_SOCKET_PATH: sockPath,
          T3CODE_THREAD_ID: specialThreadId,
          T3_ACP_MCP_ENDPOINT: endpoint,
          T3_ACP_MCP_AUTHORIZATION: specialAuth,
          GEMINI_ACP_DELEGATION_DEPTH: "2",
          GEMINI_ACP_PERMISSION_MODE: "default",
        },
      });

      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "initialize", params: {} })}\n`,
      );
      await proc.stdin.flush();

      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;

      expect(exitCode).toBe(0);
      expect(state.hello).not.toBeNull();
      expect(state.hello!.__gemini_acp_mux_hello).toBe(1);
      expect(state.hello!.env).toEqual({
        T3CODE_THREAD_ID: specialThreadId,
        T3_ACP_MCP_ENDPOINT: endpoint,
        T3_ACP_MCP_AUTHORIZATION: specialAuth,
        GEMINI_ACP_DELEGATION_DEPTH: "2",
        GEMINI_ACP_PERMISSION_MODE: "default",
      });
      expect(state.rpc).toEqual({
        jsonrpc: "2.0",
        id: 42,
        method: "initialize",
        params: {},
      });
      expect(JSON.parse(stdout.trim())).toEqual({
        jsonrpc: "2.0",
        id: 42,
        result: { ok: true },
      });
    } finally {
      await closeServer(server);
    }
  });

  test("handles stdin half-close EOF and flushes delayed server reply before exiting 0", async () => {
    const sockPath = join(workDir, "halfclose.sock");
    let sawClientEnd = false;

    const server = await startMockServer(
      sockPath,
      (socket) => {
        let buf = "";
        let reqId: number | null = null;
        socket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.__gemini_acp_mux_hello !== 1 && typeof msg.id === "number") {
              reqId = msg.id;
            }
          }
        });
        socket.once("end", () => {
          sawClientEnd = true;
          setTimeout(() => {
            socket.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: "delayed-ok" })}\n`,
            );
            socket.end();
          }, 50);
        });
      },
      true,
    );

    try {
      const proc = Bun.spawn([SHIM_BIN, "--acp"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: workDir,
          GEMINI_ACP_SOCKET_PATH: sockPath,
        },
      });

      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`,
      );
      await proc.stdin.end();

      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;

      expect(sawClientEnd).toBe(true);
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.trim())).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: "delayed-ok",
      });
    } finally {
      await closeServer(server);
    }
  });

  test("falls back via execv when socket is absent, GEMINI_ACP_NO_MUX=1, or non-acp command", async () => {
    const fakeBun = join(workDir, "fake-bun.sh");
    writeFileSync(fakeBun, "#!/bin/sh\nprintf 'FALLBACK:%s\\n' \"$*\"\n", "utf8");
    chmodSync(fakeBun, 0o755);

    // 1. Socket absent
    const missingSock = join(workDir, "does-not-exist.sock");
    const r1 = Bun.spawnSync([SHIM_BIN, "--acp", "--extra"], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: workDir,
        GEMINI_ACP_SOCKET_PATH: missingSock,
        GEMINI_ACP_BUN_BIN: fakeBun,
      },
    });
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout.toString().trim()).toBe("FALLBACK:--acp --extra");

    // 2. Live socket present, but GEMINI_ACP_NO_MUX=1
    const liveSock = join(workDir, "no-mux.sock");
    let connections = 0;
    const server = await startMockServer(liveSock, (socket) => {
      connections += 1;
      socket.destroy();
    });

    try {
      const r2 = Bun.spawnSync([SHIM_BIN, "--acp", "--flag"], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: workDir,
          GEMINI_ACP_SOCKET_PATH: liveSock,
          GEMINI_ACP_NO_MUX: "1",
          GEMINI_ACP_BUN_BIN: fakeBun,
        },
      });
      expect(r2.exitCode).toBe(0);
      expect(r2.stdout.toString().trim()).toBe("FALLBACK:--acp --flag");
      expect(connections).toBe(0);

      // 3. Non-shim command ("mcp")
      const r3 = Bun.spawnSync([SHIM_BIN, "mcp", "--port", "18421"], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: workDir,
          GEMINI_ACP_SOCKET_PATH: liveSock,
          GEMINI_ACP_BUN_BIN: fakeBun,
        },
      });
      expect(r3.exitCode).toBe(0);
      expect(r3.stdout.toString().trim()).toBe("FALLBACK:mcp --port 18421");
      expect(connections).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  test("closes inherited leaked FDs (<= 6 open) and stays under 3 MiB PSS", async () => {
    const sockPath = join(workDir, "fd-pss.sock");
    const connState: { socket: Socket | null } = { socket: null };
    let resolveConnected!: () => void;
    const connectedPromise = new Promise<void>((r) => {
      resolveConnected = r;
    });

    const server = await startMockServer(sockPath, (socket) => {
      connState.socket = socket;
      socket.once("data", () => {
        resolveConnected();
      });
    });

    try {
      // Open 12 extra FDs (3..14) without O_CLOEXEC, then exec the native shim in-place.
      const shellCmd =
        'exec 3</dev/null 4</dev/null 5</dev/null 6</dev/null 7</dev/null 8</dev/null ' +
        '9</dev/null 10</dev/null 11</dev/null 12</dev/null 13</dev/null 14</dev/null; ' +
        'exec "$SHIM_BIN" --acp';

      const proc = Bun.spawn(["/bin/sh", "-c", shellCmd], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: workDir,
          SHIM_BIN,
          GEMINI_ACP_SOCKET_PATH: sockPath,
        },
      });

      await connectedPromise;

      const openFds = readdirSync(`/proc/${proc.pid}/fd`);
      expect(openFds.length).toBeLessThanOrEqual(6);

      if (process.platform === "linux") {
        const pssKb = readPssKb(proc.pid);
        expect(pssKb).toBeGreaterThan(0);
        expect(pssKb).toBeLessThan(3 * 1024);
      }

      connState.socket?.end();
      await proc.stdin.end();
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  test("TS shouldUseAcpShim matches C99 shim for GEMINI_ACP_NO_MUX and all override env keys", () => {
    const baseEnv: NodeJS.ProcessEnv = { NODE_ENV: "production" };
    expect(shouldUseAcpShim(["--acp"], baseEnv)).toBe(true);

    // GEMINI_ACP_NO_MUX truthy / falsy parity with C99 env_is_truthy
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "1" })).toBe(false);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "true" })).toBe(false);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "yes" })).toBe(false);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "0" })).toBe(true);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "false" })).toBe(true);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "FALSE" })).toBe(true);
    expect(shouldUseAcpShim(["--acp"], { ...baseEnv, GEMINI_ACP_NO_MUX: "   " })).toBe(true);

    // All 11 standalone/mock/hub override keys
    const overrideKeys = [
      "GEMINI_WEB_ACP_CONFIG",
      "GEMINI_WEB_ACP_PORT",
      "GEMINI_WEB_ACP_DB_PATH",
      "GEMINI_WEB_ACP_ACCOUNTS",
      "GEMINI_ACP_MOCK_MODE",
      "GEMINI_ACP_MOCK_SERVER_URL",
      "GEMINI_ACP_CDP_PORT",
      "GEMINI_ACP_MOCK_DELAY_MS",
      "GEMINI_ACP_AUTH_PROFILE",
      "GEMINI_ACP_HUB_URL",
      "GEMINI_ACP_HUB_SECRET",
    ];
    for (const key of overrideKeys) {
      expect(shouldUseAcpShim(["--acp"], { ...baseEnv, [key]: "1" })).toBe(false);
    }
  });
});
