import { existsSync, readFileSync } from "node:fs";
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
export const DEFAULT_ARDIA_CONTROL_JSON = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "ardia",
  "ArdiaControl.json",
);

/**
 * Tab-scoped performance CSS injected ONLY into `gemini-web-acp` controlled tabs.
 * Disables continuous spinner/sparkle animations & smooth-scroll overhead across huge
 * Angular DOMs (50k+ nodes) without hiding any elements or breaking layout/visibility checks.
 */
export const PERF_STYLE_SHIM = `(() => {
  if (document.getElementById('gwa-perf-css')) return true;
  const s = document.createElement('style');
  s.id = 'gwa-perf-css';
  s.textContent = '*, *::before, *::after { animation-duration: 0.001ms !important; animation-iteration-count: 1 !important; transition-duration: 0.001ms !important; scroll-behavior: auto !important; }';
  (document.head || document.documentElement)?.appendChild(s);
  return true;
})()`;

/** Non-essential telemetry/font/favicon URLs blocked strictly on `gemini-web-acp` controlled tabs. */
export const BLOCKED_AUTOMATION_URLS: string[] = [
  "*://play.google.com/log*",
  "*://*.google-analytics.com/*",
  "*://*.doubleclick.net/*",
  "*://fonts.gstatic.com/*",
  "*://fonts.googleapis.com/*",
  "*://gemini.google.com/_/BardChatUi/cspreport*",
  "*://www.google.com/s2/favicons*",
];
export const BACKGROUND_RAF_SHIM = `(() => {
  if (window.__gwaRafShimInstalled) return true;
  window.__gwaRafShimInstalled = true;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCaf = window.cancelAnimationFrame.bind(window);
  let nextId = 1;
  let lastNativeTick = performance.now();
  const pending = new Map();
  window.requestAnimationFrame = function(cb) {
    const id = nextId++;
    const entry = { cb, done: false, natId: 0, timerId: 0 };
    pending.set(id, entry);
    const run = (fromNative, ts) => {
      if (entry.done) return;
      entry.done = true;
      pending.delete(id);
      if (fromNative) {
        lastNativeTick = performance.now();
        if (entry.timerId) clearTimeout(entry.timerId);
      } else if (entry.natId) {
        nativeCaf(entry.natId);
      }
      try { cb(typeof ts === 'number' ? ts : performance.now()); } catch {}
    };
    entry.natId = nativeRaf((ts) => run(true, ts));
    const occluded = document.visibilityState === 'hidden' || (performance.now() - lastNativeTick) > 80;
    entry.timerId = setTimeout(() => run(false, performance.now()), occluded ? 16 : 48);
    return id;
  };
  window.cancelAnimationFrame = function(id) {
    const entry = pending.get(id);
    if (!entry) return nativeCaf(id);
    entry.done = true;
    pending.delete(id);
    if (entry.natId) nativeCaf(entry.natId);
    if (entry.timerId) clearTimeout(entry.timerId);
  };
  return true;
})()`;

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

interface PendingCdpCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ArdiaControlFile {
  port?: number;
  browser?: string;
  token?: string;
  generation?: number;
}

/**
 * Persistent browser-level CDP WebSocket connection to Ardia's local DevTools server
 * (`~/.config/ardia/ArdiaControl.json`). Eliminates per-poll `ardia browse cdp` OS
 * subprocess spawns (~5-10ms vs 250ms-20s) and keeps collapsed background tabs
 * unthrottled via `Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState`
 * + `BACKGROUND_RAF_SHIM`.
 */
class DirectCdpConnection {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCdpCall>();
  private readonly tabToTarget = new Map<string, string>();
  private readonly targetToSession = new Map<string, string>();
  private readonly unthrottledSessions = new Set<string>();
  private readonly controlJsonPath: string;

  constructor(controlJsonPath = process.env.ARDIA_CONTROL_JSON ?? DEFAULT_ARDIA_CONTROL_JSON) {
    this.controlJsonPath = controlJsonPath;
  }

  private readEndpointUrl(): string | null {
    try {
      if (!existsSync(this.controlJsonPath)) return null;
      const raw = JSON.parse(readFileSync(this.controlJsonPath, "utf8")) as ArdiaControlFile;
      if (
        typeof raw.port !== "number" ||
        raw.port <= 0 ||
        typeof raw.browser !== "string" ||
        !raw.browser.startsWith("/devtools/browser/") ||
        typeof raw.token !== "string" ||
        raw.token.length < 16
      ) {
        return null;
      }
      return `ws://127.0.0.1:${raw.port}${raw.browser}?token=${encodeURIComponent(raw.token)}`;
    } catch {
      return null;
    }
  }

  private resetSocket(reason: string): void {
    const sock = this.ws;
    this.ws = null;
    this.connectPromise = null;
    this.targetToSession.clear();
    this.unthrottledSessions.clear();
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore close errors.
      }
    }
    const err = new Error(reason);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private async ensureSocket(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws;
    if (this.connectPromise) return this.connectPromise;
    const url = this.readEndpointUrl();
    if (!url) throw new Error("ArdiaControl.json endpoint unavailable");
    this.connectPromise = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        this.connectPromise = null;
        reject(new Error("Direct Ardia CDP WebSocket connect timed out"));
      }, 4_000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          this.ws = ws;
          this.connectPromise = null;
          resolve(ws);
        },
        { once: true },
      );
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { message?: string; code?: number };
          };
          if (typeof msg.id === "number") {
            const call = this.pending.get(msg.id);
            if (!call) return;
            clearTimeout(call.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              call.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
            } else {
              call.resolve(msg.result);
            }
            return;
          }
          if (msg.method === "Target.detachedFromTarget" && typeof msg.params?.sessionId === "string") {
            const sid = msg.params.sessionId;
            this.unthrottledSessions.delete(sid);
            for (const [tid, s] of this.targetToSession) {
              if (s === sid) this.targetToSession.delete(tid);
            }
          } else if (msg.method === "Target.targetDestroyed" && typeof msg.params?.targetId === "string") {
            const tid = msg.params.targetId;
            const sid = this.targetToSession.get(tid);
            if (sid) this.unthrottledSessions.delete(sid);
            this.targetToSession.delete(tid);
            for (const [tabId, t] of this.tabToTarget) {
              if (t === tid) this.tabToTarget.delete(tabId);
            }
          }
        } catch {
          // Ignore malformed frames.
        }
      });
      ws.addEventListener("close", () => {
        clearTimeout(timer);
        if (this.ws === ws) {
          this.resetSocket("Direct Ardia CDP WebSocket closed");
        }
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        if (this.ws === ws) {
          this.resetSocket("Direct Ardia CDP WebSocket error");
        } else {
          this.connectPromise = null;
          reject(new Error("Direct Ardia CDP WebSocket failed to connect"));
        }
      });
    });
    return this.connectPromise;
  }

  async send<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<T> {
    const ws = await this.ensureSocket();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Direct CDP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async unthrottleSession(sessionId: string): Promise<void> {
    if (this.unthrottledSessions.has(sessionId)) return;
    this.unthrottledSessions.add(sessionId);
    const combinedInit = `${BACKGROUND_RAF_SHIM};\n${PERF_STYLE_SHIM};`;
    await Promise.allSettled([
      this.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId, 4_000),
      this.send("Page.setWebLifecycleState", { state: "active" }, sessionId, 4_000),
      this.send("Network.enable", {}, sessionId, 4_000).then(() =>
        this.send("Network.setBlockedURLs", { urls: BLOCKED_AUTOMATION_URLS }, sessionId, 4_000),
      ),
      this.send("Page.addScriptToEvaluateOnNewDocument", { source: combinedInit }, sessionId, 4_000),
      this.send(
        "Runtime.evaluate",
        { expression: combinedInit, returnByValue: true },
        sessionId,
        4_000,
      ),
    ]);
  }

  async ensureSession(
    tabId: string,
    resolveTargetId: (tabId: string) => Promise<string | null>,
  ): Promise<string> {
    let targetId = this.tabToTarget.get(tabId) ?? null;
    if (targetId) {
      const existingSession = this.targetToSession.get(targetId);
      if (existingSession) {
        await this.unthrottleSession(existingSession);
        return existingSession;
      }
    }
    if (!targetId) {
      targetId = await resolveTargetId(tabId);
      if (!targetId) throw new Error(`No CDP targetId found for Ardia tab ${tabId}`);
      this.tabToTarget.set(tabId, targetId);
    }
    try {
      const attached = await this.send<{ sessionId?: string }>(
        "Target.attachToTarget",
        { targetId, flatten: true },
        undefined,
        6_000,
      );
      if (!attached?.sessionId) throw new Error(`Target.attachToTarget returned no sessionId for ${tabId}`);
      this.targetToSession.set(targetId, attached.sessionId);
      await this.unthrottleSession(attached.sessionId);
      return attached.sessionId;
    } catch (err) {
      // Cached targetId may be stale after navigation/reopen — refresh once.
      this.tabToTarget.delete(tabId);
      this.targetToSession.delete(targetId);
      const freshTargetId = await resolveTargetId(tabId);
      if (!freshTargetId || freshTargetId === targetId) throw err;
      this.tabToTarget.set(tabId, freshTargetId);
      const attached = await this.send<{ sessionId?: string }>(
        "Target.attachToTarget",
        { targetId: freshTargetId, flatten: true },
        undefined,
        6_000,
      );
      if (!attached?.sessionId) throw new Error(`Target.attachToTarget returned no sessionId for ${tabId}`);
      this.targetToSession.set(freshTargetId, attached.sessionId);
      await this.unthrottleSession(attached.sessionId);
      return attached.sessionId;
    }
  }

  invalidateTab(tabId: string): void {
    const tid = this.tabToTarget.get(tabId);
    if (tid) {
      const sid = this.targetToSession.get(tid);
      if (sid) this.unthrottledSessions.delete(sid);
      this.targetToSession.delete(tid);
    }
    this.tabToTarget.delete(tabId);
  }

  rearmUnthrottle(tabId: string): void {
    const tid = this.tabToTarget.get(tabId);
    if (!tid) return;
    const sid = this.targetToSession.get(tid);
    if (sid) this.unthrottledSessions.delete(sid);
  }

  dispose(): void {
    this.tabToTarget.clear();
    this.resetSocket("Direct Ardia CDP disposed");
  }
}

/**
 * Ardia Browser controller via the sanctioned, permanently approved `ardia` CLI
 * (`ardia call` for tab lifecycle + direct persistent CDP WebSocket with CLI fallback).
 * Drives tabs 100% in the background without ever stealing window focus or stalling on
 * occluded Chromium rAF throttling.
 */
export class ArdiaClient implements BrowserClient {
  readonly socketPath: string;
  private readonly directCdp = new DirectCdpConnection();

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
    this.directCdp.rearmUnthrottle(tabId);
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
    this.directCdp.invalidateTab(tabId);
    await this.call("close_tab", { tab: tabId }).catch(() => {});
  }

  /** Resolves an Ardia tab ID (`tab-...`) to its live Chromium CDP targetId, waking it if asleep. */
  private async resolveTargetId(tabId: string): Promise<string | null> {
    const lookup = async (): Promise<{ targetId: string | null; found: boolean }> => {
      const windows = await this.call<Array<{ tabs?: Array<{ id?: string; targetId?: string | null }> }>>(
        "windows",
        {},
      );
      for (const w of Array.isArray(windows) ? windows : []) {
        for (const t of Array.isArray(w?.tabs) ? w.tabs : []) {
          if (t?.id === tabId) {
            return {
              targetId: typeof t.targetId === "string" && t.targetId.length > 0 ? t.targetId : null,
              found: true,
            };
          }
        }
      }
      return { targetId: null, found: false };
    };

    const first = await lookup();
    if (first.targetId) return first.targetId;
    if (first.found) {
      await this.call("apply", { ops: [{ op: "tab.wake", tabs: [tabId] }] }).catch(() => {});
    }
    for (let i = 0; i < 12; i++) {
      await Bun.sleep(200);
      const next = await lookup();
      if (next.targetId) return next.targetId;
    }
    return null;
  }

  private async cdp<T = unknown>(
    tabId: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 40_000,
    retryOnTimeout = true,
  ): Promise<T> {
    // Fast path: persistent direct CDP WebSocket (~5-10ms per call, zero OS process spawns).
    try {
      const sessionId = await this.directCdp.ensureSession(tabId, (id) => this.resolveTargetId(id));
      return await this.directCdp.send<T>(method, params, sessionId, timeoutMs);
    } catch (directErr) {
      const msg = directErr instanceof Error ? directErr.message : String(directErr);
      // If session was invalidated mid-call, retry direct CDP once before falling back to CLI.
      if (/Session with given id not found|Target closed|WebSocket closed|No target/i.test(msg)) {
        this.directCdp.invalidateTab(tabId);
        try {
          const sessionId = await this.directCdp.ensureSession(tabId, (id) => this.resolveTargetId(id));
          return await this.directCdp.send<T>(method, params, sessionId, timeoutMs);
        } catch {
          // Fall through to CLI fallback below.
        }
      }
      logStderr("ardia", `Direct CDP ${method} fell back to CLI: ${msg.slice(0, 140)}`);
    }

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
    this.directCdp.dispose();
  }
}
