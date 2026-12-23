import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { hashFileContent, logStderr } from "../config.ts";

export const ARDIA_MAX_LINE_BYTES = 1_048_576; // Ardia control socket 1 MiB hard cap.
export const DEFAULT_ARDIA_SOCKET = join(
  homedir(),
  ".local",
  "share",
  "ardia-gpui",
  "ArdiaControl.sock",
);

export interface ArdiaTab {
  id: string;
  url: string;
  title?: string;
  group?: string | null;
  window?: string;
  profile?: string;
  active?: boolean;
  asleep?: boolean;
}

export interface ArdiaGroup {
  id: string;
  name: string;
  tabs?: string[];
  pinned?: boolean;
  collapsed?: boolean;
}

export interface ArdiaStatus {
  version: string;
  engine: string;
  started: boolean;
  windows: number;
  tabs: number;
  liveTabs: number;
  profiles: number;
  focusedWindow?: string;
  activeTab?: string;
}

export interface BrowserClient {
  listTabs(): Promise<ArdiaTab[]>;
  listGroups(): Promise<ArdiaGroup[]>;
  openTabInGroup(url: string, groupName: string, profile?: string): Promise<string>;
  navigate(tabId: string, url: string): Promise<void>;
  holdTabs(sessionKey: string, tabIds: string[]): Promise<void>;
  releaseTabs(sessionKey: string): Promise<void>;
  evalInTab<T = unknown>(
    tabId: string,
    expression: string,
    opts?: { timeoutMs?: number; retryOnTimeout?: boolean; awaitPromise?: boolean },
  ): Promise<T>;
  uploadFiles?(tabId: string, filePaths: string[], kind?: "image" | "doc"): Promise<boolean>;
  closeTab(tabId: string): Promise<void>;
  dispose(): void;
}

const ENCODER = new TextEncoder();
const TRANSIENT_SOCKET_RE = /connection reset by peer|epipe|econnreset|broken pipe|socket.*(?:closed|reset)|temporarily unavailable/i;

interface BoundedResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}

/** Spawns a short-lived CLI command with a hard wall-clock timeout (kills on expiry). */
async function spawnBounded(cmd: string[], stdin: string, timeoutMs: number): Promise<BoundedResult> {
  const proc = Bun.spawn(cmd, { stdin: ENCODER.encode(stdin), stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process already exited.
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function hashFiles(filePaths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of filePaths) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    const hash = hashFileContent(p);
    if (!hash || seen.has(`h:${hash}`)) continue;
    seen.add(`h:${hash}`);
    out.push(p);
  }
  return out;
}

/**
 * Ardia Browser controller via the sanctioned, permanently approved `ardia` CLI
 * (`ardia call` + `ardia browse cdp`). Routing through `ardia` instead of opening a
 * raw Unix socket per binary hash avoids re-prompting Ardia's approval dialog every
 * time `gemini-web-acp` is rebuilt, and drives tabs 100% in the background.
 */
export class ArdiaClient implements BrowserClient {
  readonly socketPath: string;

  constructor(socketPath = process.env.ARDIA_SOCKET ?? DEFAULT_ARDIA_SOCKET) {
    this.socketPath = socketPath;
  }

  isAvailable(): boolean {
    return existsSync(this.socketPath) && Boolean(Bun.which("ardia"));
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const json = JSON.stringify(params);
    if (ENCODER.encode(json).byteLength > ARDIA_MAX_LINE_BYTES) {
      throw new Error(`Ardia control request '${method}' exceeds 1 MiB line limit`);
    }
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await spawnBounded(
        ["ardia", "call", method, "--params", "-", "--json"],
        json,
        20_000,
      );
      if (res.timedOut) {
        lastErr = new Error(`ardia call ${method} timed out after 20s`);
        if (attempt < 2 && (method === "status" || method === "tabs.list" || method === "tabGroups.list")) {
          await Bun.sleep(400 * (attempt + 1));
          continue;
        }
        throw lastErr;
      }
      if (res.code !== 0) {
        const errText = res.stderr.trim() || res.stdout.trim();
        lastErr = new Error(`ardia call ${method} failed (${res.code}): ${errText}`);
        if (TRANSIENT_SOCKET_RE.test(errText) && attempt < 2) {
          await Bun.sleep(300 * (attempt + 1));
          continue;
        }
        throw lastErr;
      }
      return JSON.parse(res.stdout) as T;
    }
    throw lastErr ?? new Error(`ardia call ${method} failed`);
  }

  async status(): Promise<ArdiaStatus> {
    return this.call<ArdiaStatus>("status", {});
  }

  async listTabs(): Promise<ArdiaTab[]> {
    return this.call<ArdiaTab[]>("tabs.list", {});
  }

  async listGroups(): Promise<ArdiaGroup[]> {
    // `workspace` does not expose tab groups; `tabGroups.list` is the authoritative source.
    const res = await this.call<{
      items?: Array<{
        id?: string;
        title?: string;
        tabIds?: string[];
        pinned?: boolean;
        collapsed?: boolean;
      }>;
    }>("tabGroups.list", {});
    const items = Array.isArray(res?.items) ? res.items : [];
    return items
      .filter((g): g is { id: string; title?: string; tabIds?: string[]; pinned?: boolean; collapsed?: boolean } => Boolean(g?.id))
      .map((g) => ({
        id: g.id,
        name: g.title ?? "",
        ...(Array.isArray(g.tabIds) ? { tabs: g.tabIds } : {}),
        ...(typeof g.pinned === "boolean" ? { pinned: g.pinned } : {}),
        ...(typeof g.collapsed === "boolean" ? { collapsed: g.collapsed } : {}),
      }));
  }

  async openTabInGroup(url: string, groupName: string): Promise<string> {
    // Always create the tab in the background (never steal focus / activation) and keep its
    // pool group collapsed so Gemini Web tabs stay invisible in Ardia's sidebar.
    const created = await this.call<{ tab: string }>("new_tab", { url, background: true });
    const tabId = created.tab;
    const groups = await this.listGroups();
    const existingGroup = groups.find((g) => g.name.toLowerCase() === groupName.toLowerCase());
    const ops: Record<string, unknown>[] = existingGroup
      ? [
          { op: "tab.move", tabs: [tabId], group: existingGroup.id },
          { op: "group.update", group: existingGroup.id, collapsed: true },
        ]
      : [
          { op: "group.create", tabs: [tabId], name: groupName, pinned: false },
          { op: "group.update", group: "$0", collapsed: true },
        ];
    try {
      await this.call("apply", { ops });
    } catch (err) {
      logStderr("ardia", `Could not group/hide tab ${tabId} in '${groupName}': ${String(err)}`);
    }
    return tabId;
  }

  async navigate(tabId: string, url: string): Promise<void> {
    await this.call("tabs.navigate", { tab: tabId, url });
  }

  async holdTabs(sessionKey: string, tabIds: string[]): Promise<void> {
    if (tabIds.length === 0) return;
    await this.call("tabs.hold", {
      session: sessionKey.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64),
      tabs: tabIds.slice(0, 32),
      seconds: 300,
      live: true,
    });
  }

  async releaseTabs(sessionKey: string): Promise<void> {
    await this.call("tabs.release", {
      session: sessionKey.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64),
    }).catch(() => {});
  }

  async closeTab(tabId: string): Promise<void> {
    await this.call("close_tab", { tab: tabId }).catch(() => {});
  }

  private async cdp<T = unknown>(
    tabId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 40_000,
    retryOnTimeout = true,
  ): Promise<T> {
    const body = JSON.stringify(params);
    let lastErr: Error | null = null;
    let socketRetries = 0;
    let timeoutRetries = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await spawnBounded(
        ["ardia", "browse", "cdp", method, "--target", tabId, "--params", "-", "--json"],
        body,
        timeoutMs,
      );
      if (res.timedOut) {
        lastErr = new Error(`ardia browse cdp ${method} timed out after ${Math.round(timeoutMs / 1000)}s`);
        // Only retry on timeout when safe/idempotent; never blind-retry non-idempotent DOM mutations.
        if (retryOnTimeout && timeoutRetries < 1) {
          timeoutRetries += 1;
          await Bun.sleep(300);
          continue;
        }
        throw lastErr;
      }
      if (res.code === 0) {
        const parsed = JSON.parse(res.stdout) as {
          success?: boolean;
          error?: string | { message?: string } | null;
          data?: { result?: T };
        };
        if (!parsed.success || parsed.error) {
          const msg =
            typeof parsed.error === "string"
              ? parsed.error
              : parsed.error?.message ?? `Ardia CDP ${method} failed`;
          if (TRANSIENT_SOCKET_RE.test(msg) && socketRetries < 2) {
            socketRetries += 1;
            lastErr = new Error(msg);
            await Bun.sleep(250 * socketRetries);
            continue;
          }
          throw new Error(msg);
        }
        return parsed.data?.result as T;
      }
      const errText = res.stderr.trim() || res.stdout.trim();
      lastErr = new Error(`ardia browse cdp ${method} failed (${res.code}): ${errText}`);
      // Retry quickly when a brand-new tab hasn't appeared in Ardia's browse index yet.
      if (/tab_not_found|Couldn't read Ardia's tab list/i.test(errText) && attempt < 6) {
        await Bun.sleep(Math.min(500, 180 + attempt * 90));
        continue;
      }
      if (TRANSIENT_SOCKET_RE.test(errText) && socketRetries < 2) {
        socketRetries += 1;
        await Bun.sleep(250 * socketRetries);
        continue;
      }
      throw lastErr;
    }
    throw lastErr ?? new Error(`Ardia CDP ${method} failed`);
  }

  /** Uploads local files directly to Gemini's hidden image or document file input via CDP. */
  async uploadFiles(tabId: string, filePaths: string[], kind: "image" | "doc" = "image"): Promise<boolean> {
    const uniquePaths = hashFiles(filePaths);
    if (uniquePaths.length === 0) return false;
    // Resolve via JS property (el.accept) because Angular binds accept dynamically.
    const matcher =
      kind === "image"
        ? `(e.accept || '').includes('image/')`
        : `(e.accept || '').includes('.pdf') || (e.accept || '').includes('.txt')`;
    let objectId: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const found = await this.cdp<{ result?: { objectId?: string } }>(tabId, "Runtime.evaluate", {
        expression: `(() => {
          const inputs = [...document.querySelectorAll('input[type="file"]')];
          const match = inputs.find((e) => ${matcher});
          return match || (inputs.length === 1 ? inputs[0] : null);
        })()`,
        returnByValue: false,
      }, 15_000, true);
      objectId = found?.result?.objectId;
      if (objectId) break;
      await Bun.sleep(150 * (attempt + 1));
    }
    if (!objectId) return false;
    await this.cdp(tabId, "DOM.setFileInputFiles", { objectId, files: uniquePaths }, 25_000, false);
    await this.cdp(tabId, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function() { this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }`,
    }, 15_000, false);
    return true;
  }

  async evalInTab<T = unknown>(
    tabId: string,
    expression: string,
    opts?: { timeoutMs?: number; retryOnTimeout?: boolean; awaitPromise?: boolean },
  ): Promise<T> {
    const res = await this.cdp<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      tabId,
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: opts?.awaitPromise ?? false,
      },
      opts?.timeoutMs ?? 15_000,
      opts?.retryOnTimeout ?? true,
    );
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "DOM eval exception");
    }
    return res?.result?.value as T;
  }

  dispose(): void {
    // Stateless CLI wrapper — no lingering socket handles to leak.
  }
}
