import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import { logStderr, type AppConfig } from "../config.ts";
import type { TelemetryDB } from "../telemetry/db.ts";
import { AcpServer, type PromptExecutor } from "./server.ts";
import type { SessionContext } from "./session.ts";
import {
  DEFAULT_ACP_SOCKET_PATH,
  MUX_ENV_KEYS,
  resolveAcpSocketPath,
  type MuxEnvKey,
} from "./shim.ts";

export { DEFAULT_ACP_SOCKET_PATH, MUX_ENV_KEYS, resolveAcpSocketPath };
export type { MuxEnvKey };

const PROBE_TIMEOUT_MS = 300;
const MAX_HELLO_LINE_BYTES = 64 * 1024;
const DEFAULT_GC_DEBOUNCE_MS = 5000;

export interface AcpDaemonMuxOptions {
  socketPath?: string;
  config: AppConfig;
  telemetry: TelemetryDB;
  executor: PromptExecutor;
  onSessionRegistered?: (sessionId: string) => Promise<void> | void;
  onSessionUnregistered?: (sessionId: string) => Promise<void> | void;
  permissionTimeoutMs?: number;
  eofShutdownTimeoutMs?: number;
  gcDebounceMs?: number;
}

export interface RunningAcpDaemonMux {
  readonly socketPath: string;
  getSession(sid?: string): SessionContext | null;
  isIdle(): boolean;
  getConnectionCount(): number;
  getSessionCount(): number;
  stop(timeoutMs?: number): Promise<void>;
}

interface ActiveConnection {
  socket: Socket;
  input: PassThrough | null;
  acpServer: AcpServer | null;
  done: Promise<void> | null;
}

function parseHelloFrame(line: string): Record<string, string> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.__gemini_acp_mux_hello !== 1) return null;

  const clientEnv: Record<string, string> = {};
  const rawEnv = obj.env;
  if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
    const envRecord = rawEnv as Record<string, unknown>;
    for (const key of MUX_ENV_KEYS) {
      const val = envRecord[key];
      if (typeof val === "string") {
        clientEnv[key] = val;
      }
    }
  }
  return clientEnv;
}

async function probeExistingSocket(socketPath: string): Promise<"absent" | "stale" | "live"> {
  try {
    lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return "absent";
    }
    throw err;
  }

  return await new Promise<"stale" | "live">((resolve, reject) => {
    let settled = false;
    const probe = createConnection(socketPath);

    const done = (result: "stale" | "live") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      probe.on("error", () => {});
      probe.destroy();
      resolve(result);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      probe.on("error", () => {});
      probe.destroy();
      reject(err);
    };

    const timer = setTimeout(() => {
      // A connect timeout on a Unix domain socket indicates a live or backlogged listener.
      done("live");
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();

    probe.once("connect", () => done("live"));
    probe.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
        done("stale");
      } else {
        fail(err);
      }
    });
  });
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logStderr("acp-mux", `Failed to unlink socket ${filePath}: ${String(err)}`);
    }
  }
}

export async function startAcpDaemonMux(
  opts: AcpDaemonMuxOptions,
): Promise<RunningAcpDaemonMux> {
  const socketPath = opts.socketPath ?? resolveAcpSocketPath();
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });

  const existing = await probeExistingSocket(socketPath);
  if (existing === "live") {
    throw new Error(`ACP daemon mux socket is already active at ${socketPath}`);
  }
  if (existing === "stale") {
    safeUnlink(socketPath);
  }

  const sessions = new Map<string, SessionContext>();
  const sessionOwners = new Map<string, AcpServer>();
  const connections = new Set<ActiveConnection>();
  let lastSessionId: string | null = null;
  let stopPromise: Promise<void> | null = null;
  let gcTimer: ReturnType<typeof setTimeout> | null = null;
  const gcDebounceMs =
    opts.gcDebounceMs !== undefined && Number.isFinite(opts.gcDebounceMs)
      ? opts.gcDebounceMs
      : DEFAULT_GC_DEBOUNCE_MS;

  const clearGcTimer = () => {
    if (gcTimer !== null) {
      clearTimeout(gcTimer);
      gcTimer = null;
    }
  };

  const scheduleGcCompaction = () => {
    if (stopPromise || gcDebounceMs <= 0) return;
    clearGcTimer();
    gcTimer = setTimeout(() => {
      gcTimer = null;
      if (stopPromise) return;
      const bunRuntime = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
      if (typeof bunRuntime?.gc === "function") {
        try {
          bunRuntime.gc(connections.size === 0);
        } catch {
          // ignore runtime GC errors
        }
      }
    }, gcDebounceMs);
    gcTimer.unref?.();
  };

  const removeServerSessions = (owner: AcpServer) => {
    for (const [sid, sOwner] of sessionOwners) {
      if (sOwner === owner) {
        sessionOwners.delete(sid);
        sessions.delete(sid);
        if (lastSessionId === sid) {
          lastSessionId = [...sessions.keys()].at(-1) ?? null;
        }
        void Promise.resolve(opts.onSessionUnregistered?.(sid)).catch(() => {});
      }
    }
  };

  const handleConnection = (socket: Socket) => {
    if (stopPromise) {
      socket.destroy();
      return;
    }

    clearGcTimer();

    const conn: ActiveConnection = {
      socket,
      input: null,
      acpServer: null,
      done: null,
    };
    connections.add(conn);

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let started = false;

    const detachHandshake = () => {
      socket.off("data", onHandshakeData);
      socket.off("end", onHandshakeEnd);
      socket.off("close", onHandshakeClose);
      socket.off("error", onHandshakeError);
    };

    const startAcp = (clientEnv: Record<string, string> | undefined, initialPayload: Buffer | null) => {
      if (started) return;
      started = true;
      detachHandshake();

      const input = new PassThrough();
      conn.input = input;

      const acpServer = new AcpServer({
        config: opts.config,
        telemetry: opts.telemetry,
        executor: opts.executor,
        clientEnv,
        input,
        writeLine: (line) => {
          if (!socket.destroyed && socket.writable) {
            socket.write(line + "\n");
          }
        },
        onSessionRegistered: async (sid) => {
          const session = acpServer.getSession(sid);
          if (session) {
            sessions.set(sid, session);
            sessionOwners.set(sid, acpServer);
            lastSessionId = sid;
          }
          await opts.onSessionRegistered?.(sid);
        },
        onSessionUnregistered: async (sid) => {
          if (sessionOwners.get(sid) === acpServer) {
            sessionOwners.delete(sid);
            sessions.delete(sid);
            if (lastSessionId === sid) {
              lastSessionId = [...sessions.keys()].at(-1) ?? null;
            }
            await opts.onSessionUnregistered?.(sid);
          }
        },
        permissionTimeoutMs: opts.permissionTimeoutMs,
        eofShutdownTimeoutMs: opts.eofShutdownTimeoutMs,
      });
      conn.acpServer = acpServer;

      const endInput = () => {
        if (!input.writableEnded) input.end();
      };

      socket.once("close", endInput);
      socket.on("error", (err) => {
        logStderr("acp-mux", `Client socket error: ${String(err)}`);
        endInput();
        if (!socket.destroyed) socket.destroy();
      });

      conn.done = acpServer
        .startStdio()
        .catch((err) => {
          logStderr("acp-mux", `Client ACP session error: ${String(err)}`);
        })
        .finally(() => {
          removeServerSessions(acpServer);
          connections.delete(conn);
          if (!socket.destroyed) socket.end();
          scheduleGcCompaction();
        });

      if (initialPayload && initialPayload.length > 0) {
        input.write(initialPayload);
      }

      if (socket.readableEnded || socket.destroyed) {
        endInput();
      } else {
        socket.pipe(input);
        socket.resume();
      }
    };

    const onHandshakeData = (chunk: Buffer) => {
      const nlIdx = chunk.indexOf(0x0a);
      if (nlIdx >= 0) {
        socket.pause();
        const firstLineBuf = Buffer.concat([...chunks, chunk.subarray(0, nlIdx)]);
        const remainderBuf = chunk.subarray(nlIdx + 1);
        const firstLine = firstLineBuf.toString("utf8").replace(/\r$/, "");
        const helloEnv = parseHelloFrame(firstLine);
        if (helloEnv !== null) {
          startAcp(helloEnv, remainderBuf.length > 0 ? remainderBuf : null);
        } else {
          const fullPayload = Buffer.concat([...chunks, chunk]);
          startAcp(undefined, fullPayload);
        }
        return;
      }

      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > MAX_HELLO_LINE_BYTES) {
        socket.pause();
        startAcp(undefined, Buffer.concat(chunks));
      }
    };

    const onHandshakeEnd = () => {
      if (started) return;
      if (totalBytes === 0) {
        detachHandshake();
        connections.delete(conn);
        scheduleGcCompaction();
        return;
      }
      const combined = Buffer.concat(chunks);
      const firstLine = combined.toString("utf8").replace(/\r$/, "");
      const helloEnv = parseHelloFrame(firstLine);
      if (helloEnv !== null) {
        detachHandshake();
        connections.delete(conn);
        scheduleGcCompaction();
        return;
      }
      startAcp(undefined, combined);
    };

    const onHandshakeClose = () => {
      if (started) return;
      detachHandshake();
      connections.delete(conn);
      scheduleGcCompaction();
    };

    const onHandshakeError = (err: Error) => {
      if (started) return;
      logStderr("acp-mux", `Client handshake socket error: ${String(err)}`);
      detachHandshake();
      connections.delete(conn);
      scheduleGcCompaction();
    };

    socket.on("data", onHandshakeData);
    socket.once("end", onHandshakeEnd);
    socket.once("close", onHandshakeClose);
    socket.once("error", onHandshakeError);
  };

  const server = createServer(handleConnection);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });

  chmodSync(socketPath, 0o600);
  server.on("error", (err) => {
    logStderr("acp-mux", `Unix socket server error: ${String(err)}`);
  });

  return {
    socketPath,
    getSession(sid?: string): SessionContext | null {
      if (sid) return sessions.get(sid) ?? null;
      if (lastSessionId) return sessions.get(lastSessionId) ?? null;
      return [...sessions.values()].at(-1) ?? null;
    },
    isIdle(): boolean {
      for (const conn of connections) {
        if (conn.acpServer && !conn.acpServer.isIdle()) return false;
      }
      for (const session of sessions.values()) {
        if (session.activeTurn || session.inFlightToolCalls > 0) return false;
      }
      return true;
    },
    getConnectionCount(): number {
      return connections.size;
    },
    getSessionCount(): number {
      return sessions.size;
    },
    async stop(timeoutMs = 2000): Promise<void> {
      if (stopPromise) return stopPromise;
      clearGcTimer();
      stopPromise = (async () => {
        const serverClosed = new Promise<void>((resolve) => {
          server.close(() => resolve());
        });

        const snapshot = [...connections];
        const shutdownTasks = snapshot.map(async (conn) => {
          if (conn.input && !conn.input.writableEnded) {
            conn.input.end();
          }
          if (conn.acpServer) {
            await conn.acpServer.shutdown(timeoutMs).catch(() => {});
          }
          if (conn.done) {
            await conn.done.catch(() => {});
          }
          if (!conn.socket.destroyed) {
            conn.socket.destroy();
          }
        });

        if (shutdownTasks.length > 0) {
          let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled(shutdownTasks),
              new Promise<void>((resolve) => {
                shutdownTimer = setTimeout(resolve, timeoutMs);
                shutdownTimer.unref?.();
              }),
            ]);
          } finally {
            if (shutdownTimer !== undefined) clearTimeout(shutdownTimer);
          }
        }

        for (const conn of snapshot) {
          if (!conn.socket.destroyed) conn.socket.destroy();
        }
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            serverClosed,
            new Promise<void>((resolve) => {
              closeTimer = setTimeout(resolve, 250);
              closeTimer.unref?.();
            }),
          ]);
        } finally {
          if (closeTimer !== undefined) clearTimeout(closeTimer);
        }
        connections.clear();
        sessions.clear();
        sessionOwners.clear();
        lastSessionId = null;
        safeUnlink(socketPath);
      })();
      return stopPromise;
    },
  };
}
