import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_ACP_SOCKET_PATH = join(
  homedir(),
  ".local",
  "share",
  "gemini-web-acp",
  "acp.sock",
);

export const MUX_ENV_KEYS = [
  "T3CODE_THREAD_ID",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_AUTHORIZATION",
  "GEMINI_ACP_DELEGATION_DEPTH",
  "GEMINI_ACP_PERMISSION_MODE",
] as const;

export type MuxEnvKey = (typeof MUX_ENV_KEYS)[number];

const STANDALONE_OVERRIDE_ENV_KEYS = [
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
] as const;

function isEnvTruthy(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (trimmed === "0") return false;
  if (trimmed.toLowerCase() === "false") return false;
  return true;
}

export function resolveAcpSocketPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env.GEMINI_ACP_SOCKET_PATH?.trim();
  if (!raw) return DEFAULT_ACP_SOCKET_PATH;
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

export function shouldUseAcpShim(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (args.includes("--standalone")) return false;
  if (env.GEMINI_ACP_STANDALONE === "1" || isEnvTruthy(env.GEMINI_ACP_NO_MUX)) return false;
  for (const key of STANDALONE_OVERRIDE_ENV_KEYS) {
    if (env[key]?.trim()) return false;
  }
  const isTestEnv = env.NODE_ENV === "test" || env.BUN_ENV === "test";
  if (isTestEnv && !env.GEMINI_ACP_SOCKET_PATH?.trim()) return false;
  return true;
}

export interface AcpShimOptions {
  socketPath?: string;
  connectTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

export interface AcpShimResult {
  handled: boolean;
  exitCode: number;
}

export async function tryRunAcpShim(opts?: AcpShimOptions): Promise<AcpShimResult> {
  const env = opts?.env ?? process.env;
  const socketPath = opts?.socketPath ?? resolveAcpSocketPath(env);
  const connectTimeoutMs =
    typeof opts?.connectTimeoutMs === "number" &&
    Number.isFinite(opts.connectTimeoutMs) &&
    opts.connectTimeoutMs > 0
      ? opts.connectTimeoutMs
      : 500;
  const stdin: NodeJS.ReadableStream = opts?.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = opts?.stdout ?? process.stdout;

  return await new Promise<AcpShimResult>((resolve) => {
    let settled = false;
    let connected = false;
    const socket = createConnection(socketPath);

    const finish = (result: AcpShimResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      resolve(result);
    };

    const failBeforeConnect = () => {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      finish({ handled: false, exitCode: 0 });
    };

    const connectTimer = setTimeout(() => {
      if (!connected) failBeforeConnect();
    }, connectTimeoutMs);
    connectTimer.unref?.();

    const onPreConnectError = () => {
      if (!connected) {
        failBeforeConnect();
      }
    };
    socket.once("error", onPreConnectError);

    socket.once("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      socket.off("error", onPreConnectError);

      let signalForceTimer: ReturnType<typeof setTimeout> | undefined;

      const onSignal = () => {
        if (!socket.destroyed) socket.end();
        if (signalForceTimer === undefined) {
          signalForceTimer = setTimeout(() => {
            if (!socket.destroyed) socket.destroy();
          }, 2000);
          signalForceTimer.unref?.();
        }
      };
      const onStdinEnd = () => {
        if (!socket.destroyed) socket.end();
      };
      const onStreamError = () => {
        if (!socket.destroyed) socket.destroy();
      };

      const cleanupListeners = () => {
        if (signalForceTimer !== undefined) {
          clearTimeout(signalForceTimer);
          signalForceTimer = undefined;
        }
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        stdin.off("end", onStdinEnd);
        stdin.off("error", onStreamError);
        stdout.off("error", onStreamError);
        if ("unpipe" in stdin && typeof stdin.unpipe === "function") {
          stdin.unpipe(socket);
        }
        socket.unpipe(stdout);
        if ("pause" in stdin && typeof stdin.pause === "function") {
          stdin.pause();
        }
      };

      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      stdin.once("end", onStdinEnd);
      stdin.on("error", onStreamError);
      stdout.on("error", onStreamError);

      socket.on("error", () => {
        // Post-connect socket errors close the socket and end the shim cleanly.
        if (!socket.destroyed) socket.destroy();
      });

      socket.once("close", () => {
        cleanupListeners();
        const writable = stdout as NodeJS.WritableStream & {
          writableNeedDrain?: boolean;
          destroyed?: boolean;
        };
        if (writable.writableNeedDrain && !writable.destroyed) {
          let drainTimer: ReturnType<typeof setTimeout> | undefined;
          const done = () => {
            if (drainTimer !== undefined) clearTimeout(drainTimer);
            stdout.off("drain", done);
            stdout.off("error", done);
            finish({ handled: true, exitCode: 0 });
          };
          drainTimer = setTimeout(done, 200);
          drainTimer.unref?.();
          stdout.once("drain", done);
          stdout.once("error", done);
          return;
        }
        finish({ handled: true, exitCode: 0 });
      });

      const forwardedEnv: Record<string, string> = {};
      for (const key of MUX_ENV_KEYS) {
        const val = env[key];
        if (typeof val === "string") {
          forwardedEnv[key] = val;
        }
      }
      socket.write(`${JSON.stringify({ __gemini_acp_mux_hello: 1, env: forwardedEnv })}\n`);

      socket.pipe(stdout, { end: false });
      const stdinEnded = Boolean((stdin as { readableEnded?: boolean }).readableEnded);
      if (stdinEnded) {
        if (!socket.destroyed) socket.end();
      } else {
        stdin.pipe(socket, { end: false });
      }
    });
  });
}
