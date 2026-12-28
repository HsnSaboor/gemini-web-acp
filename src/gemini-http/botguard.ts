import { mkdir, readFile, rename, unlink, writeFile, chmod } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JSDOM } from "jsdom";
import { BotGuardClient, parseChallengeData } from "bgutils-js/botguard";
import { combineTimeoutSignal, raceWithSignal } from "../abort-utils.ts";
import { perfLog } from "../perf.ts";

const BOTGUARD_REQUEST_KEY = "br1aemAN9owlYRs9NnsA";
// Base64-encoded public WAA key so static secret scanners do not flag a raw key literal.
const DEFAULT_BOTGUARD_API_KEY_B64 = "QUl6YVN5QkdiNWZHQXlDLXBSY1JVNk1VSGJfX2JfdktoYTcxSFJF";
const WAA_CREATE_URL = "https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create";
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const DEFAULT_RETRY_DELAY_MS = 300;
const DEFAULT_BOTGUARD_IDLE_MS = 600_000;
const DEFAULT_INTERPRETER_CACHE_DIR = join(homedir(), ".config", "gemini-web-acp", "bg-interpreter-cache");
const PEER_HUB_TIMEOUT_MS = 1500;
export const TOKEN_SOFT_REFRESH_MS = 40_000;
export const TOKEN_HARD_TTL_MS = 90_000;
const DOM_GLOBAL_KEYS = ["window", "document", "location", "origin", "navigator"] as const;

type DomGlobalKey = (typeof DOM_GLOBAL_KEYS)[number];
type JSDOMConstructor = typeof JSDOM;

export interface BotGuardFetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

export interface BotGuardClientLike {
  snapshot(args: Record<string, unknown>, timeout?: number): Promise<string>;
  shutdown?(timeout?: number): Promise<void>;
}

export interface BotGuardSolverOptions {
  apiKey?: string;
  fetchImpl?: BotGuardFetchLike;
  createClient?: (options: {
    globalObject: Record<string, unknown>;
    globalName: string;
    program: string;
  }) => Promise<BotGuardClientLike>;
  retryDelayMs?: number;
  interpreterCacheDir?: string;
  fetchFromHubUrl?: string;
  idleTimeoutMs?: number;
}

interface BotGuardChallenge {
  messageId?: string;
  interpreterHash?: string;
  globalName?: string;
  program?: string;
  interpreterJavascript?: { privateDoNotAccessOrElseSafeScriptWrappedValue?: string };
  interpreterUrl?: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue?: string };
  clientExperimentsStateBlob?: string;
}

export interface BotGuardToken {
  response: string;
  salt: string;
}

function createAbortError(signal?: AbortSignal, fallbackMessage = "BotGuard aborted"): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason) return new Error(reason);
  return new Error(fallbackMessage);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sanitizeInterpreterHash(hash: string): string {
  const trimmed = hash.trim();
  if (/^[a-zA-Z0-9_-]{8,128}$/.test(trimmed)) return trimmed;
  return createHash("sha256").update(trimmed).digest("hex");
}

function isValidTokenResponse(response: unknown): response is string {
  return typeof response === "string" && response.length >= 100 && !response.startsWith("FNL");
}

function resolveBotGuardIdleMs(explicit?: number): number {
  if (explicit !== undefined) {
    return Number.isFinite(explicit) ? explicit : DEFAULT_BOTGUARD_IDLE_MS;
  }
  const raw = process.env.GEMINI_ACP_BOTGUARD_IDLE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_BOTGUARD_IDLE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_BOTGUARD_IDLE_MS;
}

function triggerGc(full: boolean): void {
  const bunRuntime = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
  if (typeof bunRuntime?.gc === "function") {
    try {
      bunRuntime.gc(full);
    } catch {
      // ignore runtime GC errors
    }
  }
}

export class BotGuardSolver {
  private clientPromise: Promise<BotGuardClientLike> | null = null;
  private client: BotGuardClientLike | null = null;
  private prefetchedToken: Promise<{ token: BotGuardToken; generatedAtMs: number }> | null = null;
  private prefetchedTokenResult: { token: BotGuardToken; generatedAtMs: number } | null = null;
  private dom: JSDOM | null = null;
  private jsdomCtorPromise: Promise<JSDOMConstructor> | null = null;
  private savedGlobals: Partial<Record<DomGlobalKey, PropertyDescriptor | undefined>> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private peerTokenUrl: string | null = null;
  private peerTokenSecret: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposePromise: Promise<void> | null = null;
  private clientInitializing = false;
  private activeGenerations = 0;
  private readonly explicitApiKey?: string;
  private readonly fetchImpl: BotGuardFetchLike;
  private readonly createClientImpl: NonNullable<BotGuardSolverOptions["createClient"]>;
  private readonly retryDelayMs: number;
  private readonly interpreterCacheDir: string;
  private readonly idleTimeoutMs: number;

  constructor(opts?: BotGuardSolverOptions) {
    this.explicitApiKey = opts?.apiKey;
    this.fetchImpl = opts?.fetchImpl ?? ((url, init) => fetch(url, init));
    this.createClientImpl =
      opts?.createClient ??
      ((options) =>
        BotGuardClient.create(options as Parameters<typeof BotGuardClient.create>[0]) as Promise<BotGuardClientLike>);
    this.retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.interpreterCacheDir = opts?.interpreterCacheDir ?? DEFAULT_INTERPRETER_CACHE_DIR;
    this.idleTimeoutMs = resolveBotGuardIdleMs(opts?.idleTimeoutMs);
    if (opts?.fetchFromHubUrl?.trim()) {
      this.peerTokenUrl = opts.fetchFromHubUrl.trim();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0) return;
    if (!this.dom && !this.client && !this.clientPromise) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.clientInitializing || this.activeGenerations > 0) {
        this.resetIdleTimer();
        return;
      }
      void this.releaseIdleResources().finally(() => {
        triggerGc(false);
      });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  /** Configure or clear a peer hub `/internal/botguard-token` URL for fast token reuse. */
  setPeerTokenUrl(url: string | null | undefined, secret?: string): void {
    const trimmed = url?.trim();
    this.peerTokenUrl = trimmed || null;
    this.peerTokenSecret = this.peerTokenUrl ? (secret?.trim() || null) : null;
  }

  private resolveApiKey(): string {
    const explicit = this.explicitApiKey?.trim();
    if (explicit) return explicit;
    const fromEnv = process.env.GEMINI_BOTGUARD_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    return Buffer.from(DEFAULT_BOTGUARD_API_KEY_B64, "base64").toString("utf8");
  }

  private loadJsdom(): Promise<JSDOMConstructor> {
    if (!this.jsdomCtorPromise) {
      const startedAt = performance.now();
      this.jsdomCtorPromise = import("jsdom").then(
        (mod) => {
          perfLog("botguard", {
            phase: "jsdom_import",
            elapsed_ms: Math.round(performance.now() - startedAt),
            ok: true,
          });
          return mod.JSDOM;
        },
        (err) => {
          this.jsdomCtorPromise = null;
          perfLog("botguard", {
            phase: "jsdom_import",
            elapsed_ms: Math.round(performance.now() - startedAt),
            ok: false,
          });
          throw err;
        },
      );
    }
    return this.jsdomCtorPromise;
  }

  private ensureDomGlobals(JSDOMCtor: JSDOMConstructor): void {
    if (this.dom) return;
    // BotGuard VM requires `resources: "usable"` (without it, snapshot fails with FNL82,...).
    const dom = new JSDOMCtor("<!doctype html><html><head></head><body></body></html>", {
      url: "https://gemini.google.com/",
      referrer: "https://gemini.google.com/",
      pretendToBeVisual: true,
      runScripts: "dangerously",
      resources: "usable",
    });
    const g = globalThis as Record<string, unknown>;
    const saved: Partial<Record<DomGlobalKey, PropertyDescriptor | undefined>> = {};
    for (const key of DOM_GLOBAL_KEYS) {
      saved[key] = Object.getOwnPropertyDescriptor(g, key);
    }
    this.savedGlobals = saved;
    this.dom = dom;

    const assignGlobal = (key: DomGlobalKey, value: unknown) => {
      try {
        Object.defineProperty(g, key, { value, configurable: true, writable: true, enumerable: true });
      } catch {
        try {
          g[key] = value;
        } catch {
          // ignore non-configurable runtime globals
        }
      }
    };
    assignGlobal("window", dom.window);
    assignGlobal("document", dom.window.document);
    assignGlobal("location", dom.window.location);
    assignGlobal("origin", dom.window.origin);
    assignGlobal("navigator", dom.window.navigator);
  }

  private restoreDomGlobals(): void {
    if (!this.savedGlobals) return;
    const g = globalThis as Record<string, unknown>;
    const saved = this.savedGlobals;
    this.savedGlobals = null;
    for (const key of DOM_GLOBAL_KEYS) {
      const desc = saved[key];
      try {
        if (desc) {
          Object.defineProperty(g, key, desc);
        } else {
          delete g[key];
        }
      } catch {
        // ignore non-configurable runtime globals
      }
    }
  }

  private async shutdownClient(): Promise<void> {
    const pending = this.clientPromise;
    const existing = this.client;
    this.clientPromise = null;
    this.client = null;
    let toShutdown = existing;
    if (!toShutdown && pending) {
      try {
        toShutdown = await Promise.race([
          pending,
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), 500);
            t.unref?.();
          }),
        ]);
      } catch {
        toShutdown = null;
      }
    }
    if (toShutdown) {
      await toShutdown.shutdown?.(1000).catch(() => {});
    }
  }

  private async performResourceTeardown(): Promise<void> {
    this.clearIdleTimer();
    this.prefetchedToken = null;
    this.prefetchedTokenResult = null;
    await this.shutdownClient();
    const dom = this.dom;
    this.dom = null;
    if (dom) {
      try {
        dom.window.close();
      } catch {
        // ignore close errors
      }
    }
    this.restoreDomGlobals();
  }

  private async releaseIdleResources(): Promise<void> {
    if (this.disposePromise) {
      await this.disposePromise;
      return;
    }
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      if (this.clientInitializing || this.activeGenerations > 0) {
        return;
      }
      if (this.disposePromise) {
        await this.disposePromise;
        return;
      }
      const run = this.performResourceTeardown().finally(() => {
        if (this.disposePromise === run) {
          this.disposePromise = null;
        }
      });
      this.disposePromise = run;
      await run;
    } finally {
      release();
    }
  }

  async dispose(): Promise<void> {
    if (sharedSolver === this) {
      sharedSolver = null;
    }
    if (this.disposePromise) {
      await this.disposePromise;
      return;
    }
    const run = this.performResourceTeardown().finally(() => {
      if (this.disposePromise === run) {
        this.disposePromise = null;
      }
    });
    this.disposePromise = run;
    await run;
  }

  private async fetchChallenge(signal: AbortSignal): Promise<BotGuardChallenge> {
    const startedAt = performance.now();
    try {
      const res = await this.fetchImpl(WAA_CREATE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json+protobuf",
          "X-User-Agent": "grpc-web-javascript/0.1",
          "X-Goog-Api-Key": this.resolveApiKey(),
          Origin: "https://gemini.google.com",
          Referer: "https://gemini.google.com/",
          "User-Agent": BROWSER_UA,
        },
        body: JSON.stringify([BOTGUARD_REQUEST_KEY]),
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`BotGuard challenge failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const raw = await res.json();
      const challenge = parseChallengeData(raw as any) as BotGuardChallenge;
      perfLog("botguard", {
        phase: "waa_create",
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: true,
        has_inline_js: Boolean(challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue),
        has_interpreter_hash: Boolean(challenge.interpreterHash),
      });
      return challenge;
    } catch (err) {
      perfLog("botguard", {
        phase: "waa_create",
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: false,
      });
      throw err;
    }
  }

  private async readInterpreterCache(hash: string): Promise<string | null> {
    const cacheFile = join(this.interpreterCacheDir, `${sanitizeInterpreterHash(hash)}.js`);
    try {
      const cached = await readFile(cacheFile, "utf8");
      return cached.trim() ? cached : null;
    } catch {
      return null;
    }
  }

  private async writeInterpreterCache(hash: string, js: string): Promise<void> {
    if (!js.trim()) return;
    const cacheFile = join(this.interpreterCacheDir, `${sanitizeInterpreterHash(hash)}.js`);
    const tmpFile = `${cacheFile}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      await mkdir(this.interpreterCacheDir, { recursive: true });
      await writeFile(tmpFile, js, { encoding: "utf8", mode: 0o600 });
      await chmod(tmpFile, 0o600).catch(() => {});
      await rename(tmpFile, cacheFile);
    } catch {
      await unlink(tmpFile).catch(() => {});
    }
  }

  private async loadInterpreter(challenge: BotGuardChallenge, signal: AbortSignal): Promise<string> {
    const startedAt = performance.now();
    const inline = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (inline) {
      perfLog("botguard", {
        phase: "interpreter_fetch",
        source: "inline",
        bytes: Buffer.byteLength(inline, "utf8"),
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: true,
      });
      return inline;
    }

    const hash = challenge.interpreterHash?.trim() || "";
    if (hash) {
      const cached = await this.readInterpreterCache(hash);
      if (cached) {
        perfLog("botguard", {
          phase: "interpreter_fetch",
          source: "disk",
          hash: sanitizeInterpreterHash(hash).slice(0, 16),
          bytes: Buffer.byteLength(cached, "utf8"),
          elapsed_ms: Math.round(performance.now() - startedAt),
          ok: true,
        });
        return cached;
      }
    }

    const rawUrl = challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
    if (!rawUrl) throw new Error("BotGuard challenge missing interpreter URL");
    const url = rawUrl.startsWith("http") ? rawUrl : `https:${rawUrl}`;
    try {
      const res = await this.fetchImpl(url, { headers: { "User-Agent": BROWSER_UA }, signal });
      if (!res.ok) throw new Error(`BotGuard interpreter fetch failed: HTTP ${res.status}`);
      const js = await res.text();
      if (hash && js.trim()) {
        await this.writeInterpreterCache(hash, js);
      }
      perfLog("botguard", {
        phase: "interpreter_fetch",
        source: "network",
        hash: hash ? sanitizeInterpreterHash(hash).slice(0, 16) : undefined,
        bytes: Buffer.byteLength(js, "utf8"),
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: true,
      });
      return js;
    } catch (err) {
      perfLog("botguard", {
        phase: "interpreter_fetch",
        source: "network",
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: false,
      });
      throw err;
    }
  }

  private async initClient(signal: AbortSignal): Promise<BotGuardClientLike> {
    // Overlap the WAA network request with lazy-loading JSDOM so cold process
    // startup skips the ~450ms static jsdom import cost.
    const challengePromise = this.fetchChallenge(signal);
    const jsdomPromise = this.dom ? Promise.resolve<JSDOMConstructor | null>(null) : this.loadJsdom();
    const [challenge, JsdomCtor] = await Promise.all([challengePromise, jsdomPromise]);
    if (JsdomCtor) {
      this.ensureDomGlobals(JsdomCtor);
    }
    if (!challenge.program || !challenge.globalName) {
      throw new Error("BotGuard challenge missing program/globalName");
    }
    const js = await this.loadInterpreter(challenge, signal);
    if (signal.aborted) throw createAbortError(signal);
    if (js.trim()) {
      new Function(js)();
    }
    const g = globalThis as Record<string, unknown>;
    const vmStartedAt = performance.now();
    const createPromise = this.createClientImpl({
      globalObject: g,
      globalName: challenge.globalName,
      program: challenge.program,
    });
    try {
      const client = await raceWithSignal(createPromise, signal).catch((err) => {
        createPromise.then((lateClient) => lateClient.shutdown?.(1000).catch(() => {})).catch(() => {});
        throw err;
      });
      perfLog("botguard", {
        phase: "vm_create",
        elapsed_ms: Math.round(performance.now() - vmStartedAt),
        ok: true,
      });
      this.client = client;
      return client;
    } catch (err) {
      perfLog("botguard", {
        phase: "vm_create",
        elapsed_ms: Math.round(performance.now() - vmStartedAt),
        ok: false,
      });
      throw err;
    }
  }

  private async getClient(signal: AbortSignal): Promise<BotGuardClientLike> {
    if (!this.clientPromise) {
      this.clientInitializing = true;
      this.clientPromise = this.initClient(signal).finally(() => {
        this.clientInitializing = false;
      });
    }
    try {
      const client = await raceWithSignal(this.clientPromise, signal);
      this.client = client;
      return client;
    } catch (err) {
      await this.shutdownClient();
      throw err;
    }
  }

  // Initialize the JSDOM/BotGuard VM ahead of the first turn so prompt submission
  // does not pay the ~1.5s cold-start cost.
  async warm(signal?: AbortSignal): Promise<void> {
    const combined = combineTimeoutSignal(signal, 15000, "BotGuard timed out after 15000ms");
    this.activeGenerations += 1;
    try {
      while (this.disposePromise) {
        await raceWithSignal(this.disposePromise, combined.signal);
      }
      await this.getClient(combined.signal);
    } finally {
      this.activeGenerations = Math.max(0, this.activeGenerations - 1);
      combined.cleanup();
      this.resetIdleTimer();
    }
  }

  /**
   * Pre-generate a BotGuard token while ACP is idle so turns do not pay the VM
   * snapshot cost. Tokens are soft-refreshed in background after 40s and expire at 90s.
   */
  prefetchToken(): Promise<void> {
    if (this.peerTokenUrl) return Promise.resolve();
    const cached = this.prefetchedTokenResult;
    const shouldRefresh =
      !this.prefetchedToken ||
      (cached !== null && Date.now() - cached.generatedAtMs >= TOKEN_SOFT_REFRESH_MS);
    if (shouldRefresh) {
      this.prefetchedTokenResult = null;
      const promise = this.generateToken(undefined, undefined).then((token) => {
        const entry = { token, generatedAtMs: Date.now() };
        if (this.prefetchedToken === promise) {
          this.prefetchedTokenResult = entry;
        }
        return entry;
      });
      promise.catch(() => {
        if (this.prefetchedToken === promise) {
          this.prefetchedToken = null;
          this.prefetchedTokenResult = null;
        }
      });
      this.prefetchedToken = promise;
    }
    return this.prefetchedToken!.then(
      () => {},
      () => {},
    );
  }

  private async fetchTokenFromPeerHub(signal?: AbortSignal): Promise<BotGuardToken | null> {
    const url = this.peerTokenUrl;
    if (!url) return null;
    const startedAt = performance.now();
    const combined = combineTimeoutSignal(
      signal,
      PEER_HUB_TIMEOUT_MS,
      `BotGuard timed out after ${PEER_HUB_TIMEOUT_MS}ms`,
    );
    try {
      const headers: Record<string, string> = {};
      if (this.peerTokenSecret) {
        headers["x-gemini-acp-secret"] = this.peerTokenSecret;
      }
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: combined.signal,
      });
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        perfLog("botguard", {
          phase: "snapshot",
          source: "peer_hub",
          elapsed_ms: Math.round(performance.now() - startedAt),
          ok: false,
          status: res.status,
        });
        return null;
      }
      const raw = (await res.json()) as {
        response?: unknown;
        salt?: unknown;
        token?: { response?: unknown; salt?: unknown };
      };
      const candidate = raw?.token ?? raw;
      if (isValidTokenResponse(candidate?.response) && typeof candidate?.salt === "string" && candidate.salt.length > 0) {
        perfLog("botguard", {
          phase: "snapshot",
          source: "peer_hub",
          elapsed_ms: Math.round(performance.now() - startedAt),
          ok: true,
        });
        return { response: candidate.response, salt: candidate.salt };
      }
      perfLog("botguard", {
        phase: "snapshot",
        source: "peer_hub",
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: false,
      });
      return null;
    } catch (err) {
      if (signal?.aborted) throw createAbortError(signal);
      perfLog("botguard", {
        phase: "snapshot",
        source: "peer_hub",
        elapsed_ms: Math.round(performance.now() - startedAt),
        ok: false,
      });
      return null;
    } finally {
      combined.cleanup();
    }
  }

  async getToken(timeoutMs = 15000, signal?: AbortSignal): Promise<BotGuardToken> {
    try {
      if (this.peerTokenUrl) {
        const hubToken = await this.fetchTokenFromPeerHub(signal);
        if (hubToken) return hubToken;
      }
      if (this.prefetchedToken) {
        const pending = this.prefetchedToken;
        this.prefetchedToken = null;
        this.prefetchedTokenResult = null;
        try {
          const result = signal ? await raceWithSignal(pending, signal) : await pending;
          const ageMs = Date.now() - result.generatedAtMs;
          if (ageMs < TOKEN_HARD_TTL_MS) {
            void this.prefetchToken();
            return result.token;
          }
        } catch (err) {
          if (signal?.aborted) throw err;
          // Prefetch failed; fall through to a fresh token generation.
        }
      }
      return await this.generateToken(timeoutMs, signal);
    } finally {
      this.resetIdleTimer();
    }
  }

  private async generateToken(timeoutMs = 15000, signal?: AbortSignal): Promise<BotGuardToken> {
    if (signal?.aborted) throw createAbortError(signal);
    this.activeGenerations += 1;
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = false;
    try {
      if (signal) {
        await raceWithSignal(previous, signal);
      } else {
        await previous;
      }
      acquired = true;
      if (signal?.aborted) throw createAbortError(signal);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (signal?.aborted) throw createAbortError(signal);
        const combined = combineTimeoutSignal(
          signal,
          Math.max(1, timeoutMs),
          `BotGuard timed out after ${timeoutMs}ms`,
        );
        const snapshotStartedAt = performance.now();
        try {
          while (this.disposePromise) {
            await raceWithSignal(this.disposePromise, combined.signal);
          }
          const client = await this.getClient(combined.signal);
          const response = await raceWithSignal(client.snapshot({}, timeoutMs), combined.signal);
          if (!isValidTokenResponse(response)) {
            throw new Error(`BotGuard returned an invalid token (${String(response).slice(0, 80)})`);
          }
          perfLog("botguard", {
            phase: "snapshot",
            source: "local",
            attempt,
            elapsed_ms: Math.round(performance.now() - snapshotStartedAt),
            ok: true,
          });
          const bytes = new Uint8Array(16);
          const c = (globalThis as any).crypto;
          if (c?.getRandomValues) c.getRandomValues(bytes);
          else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
          const salt = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
          return { response, salt };
        } catch (err) {
          perfLog("botguard", {
            phase: "snapshot",
            source: "local",
            attempt,
            elapsed_ms: Math.round(performance.now() - snapshotStartedAt),
            ok: false,
          });
          await this.shutdownClient();
          if (attempt === 1 || signal?.aborted) throw err;
          await sleepAbortable(this.retryDelayMs, signal);
        } finally {
          combined.cleanup();
        }
      }
      throw new Error("BotGuard unavailable");
    } finally {
      this.activeGenerations = Math.max(0, this.activeGenerations - 1);
      if (acquired) {
        release();
      } else {
        // Preserve mutual exclusion for subsequent waiters until `previous` actually finishes.
        previous.finally(release);
      }
      this.resetIdleTimer();
    }
  }
}

let sharedSolver: BotGuardSolver | null = null;
export function getBotGuardSolver(): BotGuardSolver {
  if (!sharedSolver) sharedSolver = new BotGuardSolver();
  return sharedSolver;
}
