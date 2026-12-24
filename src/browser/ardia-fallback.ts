import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NoticePayload, PromptExecutor, PromptTurnResult } from "../acp/server.ts";
import type { SessionContext } from "../acp/session.ts";
import type { StoredCookie } from "../gemini-http/client.ts";

export interface ArdiaDevtoolsConfig {
  port: number;
  browser: string;
  token: string;
}

const GOOGLE_COOKIE_DOMAINS = ["google.com", "gemini.google.com", "googleusercontent.com", "gstatic.com"];

export function readArdiaDevtoolsUrl(
  devtoolsPath = process.env.ARDIA_CONTROL_JSON ?? join(homedir(), ".config", "ardia", "ArdiaControl.json"),
): string | null {
  if (!existsSync(devtoolsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(devtoolsPath, "utf8")) as Partial<ArdiaDevtoolsConfig>;
    if (
      typeof raw.port !== "number" ||
      typeof raw.browser !== "string" ||
      !raw.browser.startsWith("/devtools/browser/") ||
      typeof raw.token !== "string"
    ) {
      return null;
    }
    return `ws://127.0.0.1:${raw.port}${raw.browser}?token=${encodeURIComponent(raw.token)}`;
  } catch {
    return null;
  }
}

// Extracts live Google/Gemini cookies from a running Ardia browser via page-target CDP Storage.getCookies.
export async function exportArdiaCookies(devtoolsPath?: string): Promise<StoredCookie[]> {
  const wsUrl = readArdiaDevtoolsUrl(devtoolsPath);
  if (!wsUrl) {
    throw new Error("Ardia control file not found at ~/.config/ardia/ArdiaControl.json. Start Ardia first.");
  }

  return new Promise<StoredCookie[]>((resolve, reject) => {
    let ws: WebSocket;
    let settled = false;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore close error.
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error("Timed out reading cookies from Ardia CDP."));
    }, 10_000);
    timer.unref?.();

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Target.getTargets", params: {} }));
    });

    ws.addEventListener("message", (ev) => {
      if (settled) return;
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: {
            targetInfos?: Array<{ targetId: string; type: string; url: string }>;
            sessionId?: string;
            cookies?: StoredCookie[];
          };
          error?: { message?: string };
        };
        if (msg.error && (msg.id === 1 || msg.id === 2 || msg.id === 3)) {
          fail(new Error(msg.error.message ?? "Ardia CDP command failed"));
          return;
        }
        if (msg.id === 1) {
          const targets = msg.result?.targetInfos ?? [];
          const target =
            targets.find((t) => t.type === "page" && /gemini\.google\.com/i.test(t.url)) ??
            targets.find((t) => t.type === "page" && /^https?:\/\//i.test(t.url));
          if (!target) {
            fail(new Error("No open page tab found in Ardia. Open gemini.google.com in Ardia first."));
            return;
          }
          ws.send(
            JSON.stringify({
              id: 2,
              method: "Target.attachToTarget",
              params: { targetId: target.targetId, flatten: true },
            }),
          );
          return;
        }
        if (msg.id === 2) {
          const sessionId = msg.result?.sessionId;
          if (!sessionId) {
            fail(new Error("Target.attachToTarget did not return a sessionId."));
            return;
          }
          ws.send(JSON.stringify({ id: 3, sessionId, method: "Storage.getCookies", params: {} }));
          return;
        }
        if (msg.id === 3) {
          settled = true;
          clearTimeout(timer);
          ws.close();
          const all = msg.result?.cookies ?? [];
          const filtered = all.filter((c) => {
            const dom = (c.domain ?? "").toLowerCase().replace(/^\./, "");
            return GOOGLE_COOKIE_DOMAINS.some((d) => dom === d || dom.endsWith(`.${d}`));
          });
          resolve(filtered);
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.addEventListener("error", () => {
      fail(new Error("Failed connecting to Ardia CDP WebSocket."));
    });

    ws.addEventListener("close", () => {
      if (!settled) {
        fail(new Error("Ardia CDP WebSocket closed before cookies were received."));
      }
    });
  });
}

// Optional disabled-by-default fallback driver invoked only when fallback_enabled=true and HTTP schema drifts.
export class ArdiaFallbackDriver implements PromptExecutor {
  constructor(private readonly socketPath?: string) {}

  async runTurn(params: {
    session: SessionContext;
    promptText: string;
    onChunk: (delta: string) => void;
    onNotice: (notice: string | NoticePayload) => void;
    signal: AbortSignal;
  }): Promise<PromptTurnResult> {
    const ardiaBin = Bun.which("ardia");
    if (!ardiaBin) {
      return {
        text: "Ardia fallback enabled, but `ardia` binary is not on PATH.",
        accountId: params.session.assignedAccountId ?? "ardia-fallback",
        accountTier: params.session.model.tier,
        status: "error",
        driver: "ardia_fallback",
        errorMessage: "ardia binary missing",
      };
    }

    if (params.signal.aborted) {
      return {
        text: "",
        accountId: params.session.assignedAccountId ?? "ardia-fallback",
        accountTier: params.session.model.tier,
        status: "cancelled",
        driver: "ardia_fallback",
      };
    }

    const args = ["browse", "open", "https://gemini.google.com/app", "--read"];
    if (this.socketPath) args.unshift("--socket", this.socketPath);
    const proc = Bun.spawn([ardiaBin, ...args], { stdout: "ignore", stderr: "pipe" });
    let timedOut = false;
    const onAbort = () => {
      try {
        proc.kill();
      } catch {
        // Ignore kill error.
      }
    };
    params.signal.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, 30_000);
    timeout.unref?.();

    let exitCode: number;
    let stderr: string;
    try {
      [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    } finally {
      clearTimeout(timeout);
      params.signal.removeEventListener("abort", onAbort);
    }

    if (params.signal.aborted) {
      return {
        text: "",
        accountId: params.session.assignedAccountId ?? "ardia-fallback",
        accountTier: params.session.model.tier,
        status: "cancelled",
        driver: "ardia_fallback",
      };
    }

    if (timedOut) {
      return {
        text: "Ardia fallback timed out after 30s.",
        accountId: params.session.assignedAccountId ?? "ardia-fallback",
        accountTier: params.session.model.tier,
        status: "error",
        driver: "ardia_fallback",
        errorMessage: "ardia fallback timeout",
      };
    }

    if (exitCode !== 0) {
      return {
        text: `Ardia fallback failed (exit ${exitCode}): ${stderr.trim()}`,
        accountId: params.session.assignedAccountId ?? "ardia-fallback",
        accountTier: params.session.model.tier,
        status: "error",
        driver: "ardia_fallback",
        errorMessage: stderr.trim() || `ardia exit ${exitCode}`,
      };
    }

    const msg =
      "HTTP schema drift triggered Ardia fallback; run `gemini-web-acp calibrate-devmode` with a fresh cURL capture to restore browserless HTTP mode.";
    params.onChunk(msg);
    return {
      text: msg,
      accountId: params.session.assignedAccountId ?? "ardia-fallback",
      accountTier: params.session.model.tier,
      status: "schema_drift",
      driver: "ardia_fallback",
    };
  }
}
