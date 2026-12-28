import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAcpDaemonMux } from "../src/acp/daemon-mux.ts";
import type { PromptExecutor } from "../src/acp/server.ts";
import { defaultConfig } from "../src/config.ts";
import { BotGuardSolver, getBotGuardSolver } from "../src/gemini-http/botguard.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import {
  countTokens,
  evictTokenizer,
  getActiveTokenizerId,
} from "../src/telemetry/tokenizer.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeChallengeResponse(): Response {
  return new Response(
    JSON.stringify([
      [
        "msg-idle-test",
        ["/* inline interpreter */"],
        null,
        "hash-idle-test",
        "prog-payload",
        "bgGlobal",
        null,
        null,
      ],
    ]),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("daemon idle memory reclamation", () => {
  const prevForce = process.env.GEMINI_TOKENIZER_FORCE;
  const prevIdleMs = process.env.GEMINI_ACP_TOKENIZER_IDLE_MS;

  afterEach(() => {
    evictTokenizer();
    if (prevForce !== undefined) process.env.GEMINI_TOKENIZER_FORCE = prevForce;
    else delete process.env.GEMINI_TOKENIZER_FORCE;
    if (prevIdleMs !== undefined) process.env.GEMINI_ACP_TOKENIZER_IDLE_MS = prevIdleMs;
    else delete process.env.GEMINI_ACP_TOKENIZER_IDLE_MS;
  });

  test("tokenizer LRU cache returns identical counts, respects bound, and supports evictTokenizer + idle eviction reload", async () => {
    process.env.GEMINI_TOKENIZER_FORCE = "kitoken";
    process.env.GEMINI_ACP_TOKENIZER_IDLE_MS = "50";
    evictTokenizer();

    const prompt = "System prompt schema for repeated tool invocations 12345.";
    const first = countTokens(prompt);
    expect(first).toBeGreaterThan(0);
    expect(getActiveTokenizerId()).toBe("gemma4-262k-kitoken");

    // Cache hit returns identical count
    expect(countTokens(prompt)).toBe(first);

    // Exercise LRU bound (> 256 unique strings) and oversized string (> 16_384 chars)
    for (let i = 0; i < 300; i += 1) {
      const n = countTokens(`unique-cache-entry-${i}-payload`);
      expect(n).toBeGreaterThan(0);
    }
    const largeText = "word ".repeat(4000); // 20_000 chars > 16_384
    const largeCount = countTokens(largeText);
    expect(largeCount).toBeGreaterThan(1000);
    expect(countTokens(largeText)).toBe(largeCount);

    // Explicit eviction followed by transparent reload
    evictTokenizer();
    expect(countTokens(prompt)).toBe(first);

    // Wait past the 50ms idle eviction timeout and verify transparent reload works
    await new Promise((r) => setTimeout(r, 120));
    expect(countTokens(prompt)).toBe(first);
    expect(getActiveTokenizerId()).toBe("gemma4-262k-kitoken");
  });

  test("BotGuardSolver disposes JSDOM/client after idleTimeoutMs and transparently re-initializes on next getToken()", async () => {
    let createCalls = 0;
    let shutdownCalls = 0;
    let snapshotCalls = 0;

    const solver = new BotGuardSolver({
      idleTimeoutMs: 50,
      retryDelayMs: 10,
      fetchImpl: async () => makeChallengeResponse(),
      createClient: async () => {
        createCalls += 1;
        return {
          snapshot: async () => {
            snapshotCalls += 1;
            return "T".repeat(140);
          },
          shutdown: async () => {
            shutdownCalls += 1;
          },
        };
      },
    });

    try {
      const token1 = await solver.getToken(5000);
      expect(token1.response).toBe("T".repeat(140));
      expect(token1.salt.length).toBe(32);
      expect(createCalls).toBe(1);
      expect(shutdownCalls).toBe(0);

      // Idle timer should fire and dispose the client + JSDOM
      await waitFor(() => shutdownCalls === 1, 1500);

      // Next getToken() transparently re-initializes client + JSDOM
      const token2 = await solver.getToken(5000);
      expect(token2.response).toBe("T".repeat(140));
      expect(createCalls).toBe(2);
      expect(snapshotCalls).toBe(2);
    } finally {
      await solver.dispose();
    }
    expect(shutdownCalls).toBe(2);
  });

  test("BotGuardSolver idle teardown preserves getBotGuardSolver() singleton and serializes concurrent getToken()", async () => {
    const prevBgIdleMs = process.env.GEMINI_ACP_BOTGUARD_IDLE_MS;
    await getBotGuardSolver().dispose();
    process.env.GEMINI_ACP_BOTGUARD_IDLE_MS = "40";

    let singletonCreates = 0;
    let singletonShutdowns = 0;
    const singleton = getBotGuardSolver();
    const internalSingleton = singleton as unknown as {
      fetchImpl: () => Promise<Response>;
      createClientImpl: () => Promise<{
        snapshot: () => Promise<string>;
        shutdown: () => Promise<void>;
      }>;
    };
    internalSingleton.fetchImpl = async () => makeChallengeResponse();
    internalSingleton.createClientImpl = async () => {
      singletonCreates += 1;
      return {
        snapshot: async () => "S".repeat(140),
        shutdown: async () => {
          singletonShutdowns += 1;
        },
      };
    };

    try {
      const t1 = await singleton.getToken(5000);
      expect(t1.response).toBe("S".repeat(140));
      expect(singletonCreates).toBe(1);

      // Wait for idle teardown to release resources
      await waitFor(() => singletonShutdowns === 1, 1500);

      // Singleton identity must remain intact after idle teardown
      expect(getBotGuardSolver()).toBe(singleton);

      const t2 = await getBotGuardSolver().getToken(5000);
      expect(t2.response).toBe("S".repeat(140));
      expect(singletonCreates).toBe(2);
    } finally {
      await singleton.dispose();
      if (prevBgIdleMs !== undefined) process.env.GEMINI_ACP_BOTGUARD_IDLE_MS = prevBgIdleMs;
      else delete process.env.GEMINI_ACP_BOTGUARD_IDLE_MS;
    }

    // Explicit dispose() clears the singleton
    const freshSingleton = getBotGuardSolver();
    expect(freshSingleton).not.toBe(singleton);
    await freshSingleton.dispose();

    // Concurrent getToken() during an in-flight idle disposal must wait and succeed cleanly
    let createCalls = 0;
    let shutdownStarted = false;
    let releaseShutdown!: () => void;
    const firstShutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });

    const solver = new BotGuardSolver({
      idleTimeoutMs: 40,
      retryDelayMs: 10,
      fetchImpl: async () => makeChallengeResponse(),
      createClient: async () => {
        createCalls += 1;
        const callIndex = createCalls;
        return {
          snapshot: async () => (callIndex === 1 ? "A".repeat(140) : "B".repeat(140)),
          shutdown: async () => {
            if (callIndex === 1) {
              shutdownStarted = true;
              await firstShutdownGate;
            }
          },
        };
      },
    });

    try {
      const tok1 = await solver.getToken(5000);
      expect(tok1.response).toBe("A".repeat(140));

      // Wait until idle teardown enters shutdown()
      await waitFor(() => shutdownStarted, 1500);

      // Fire getToken() while idle teardown is mid-shutdown
      const concurrentTokenPromise = solver.getToken(5000);
      await new Promise((r) => setTimeout(r, 25));
      releaseShutdown();

      const tok2 = await concurrentTokenPromise;
      expect(tok2.response).toBe("B".repeat(140));
      expect(createCalls).toBe(2);
    } finally {
      await solver.dispose();
    }
  });

  test("TelemetryDB initializes SQLite with tuned memory PRAGMAs", () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-db-pragma-"));
    const dbPath = join(dir, "telemetry.sqlite");
    const db = new TelemetryDB(dbPath);
    try {
      const cacheSize = db.db.prepare("PRAGMA cache_size;").get() as { cache_size: number };
      const mmapSize = db.db.prepare("PRAGMA mmap_size;").get() as { mmap_size: number };
      const journalMode = db.db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
      const walAutocheckpoint = db.db.prepare("PRAGMA wal_autocheckpoint;").get() as {
        wal_autocheckpoint: number;
      };

      expect(cacheSize.cache_size).toBe(-2000);
      expect(mmapSize.mmap_size).toBe(0);
      expect(journalMode.journal_mode.toLowerCase()).toBe("wal");
      expect(walAutocheckpoint.wal_autocheckpoint).toBe(1000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AcpDaemonMux runs debounced GC compaction on disconnect and cleans up timers on stop()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-mux-gc-"));
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn() {
        return { text: "ok", accountId: "acc-1", accountTier: "pro", status: "ok" };
      },
    };

    const origGc = Bun.gc;
    let fullGcCalls = 0;
    let incrementalGcCalls = 0;
    (Bun as unknown as { gc: (force?: boolean) => void }).gc = (force?: boolean) => {
      if (force === true) fullGcCalls += 1;
      else incrementalGcCalls += 1;
      return origGc(force);
    };

    try {
      // 1. Short debounce fires Bun.gc(true) after last client disconnects (connections.size === 0)
      const sock1 = join(dir, "mux-gc-fire.sock");
      const mux1 = await startAcpDaemonMux({
        socketPath: sock1,
        config: cfg,
        telemetry: db,
        executor,
        gcDebounceMs: 40,
      });

      const client1 = createConnection(sock1);
      await new Promise<void>((resolve, reject) => {
        client1.once("connect", () => resolve());
        client1.once("error", reject);
      });
      await waitFor(() => mux1.getConnectionCount() === 1);

      client1.end();
      await waitFor(() => mux1.getConnectionCount() === 0);
      await waitFor(() => fullGcCalls >= 1, 1000);

      // 1b. When another connection remains active, disconnecting one runs incremental Bun.gc(false)
      const fullBeforeActive = fullGcCalls;
      const incBeforeActive = incrementalGcCalls;
      const activeA = createConnection(sock1);
      const activeB = createConnection(sock1);
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          activeA.once("connect", () => resolve());
          activeA.once("error", reject);
        }),
        new Promise<void>((resolve, reject) => {
          activeB.once("connect", () => resolve());
          activeB.once("error", reject);
        }),
      ]);
      await waitFor(() => mux1.getConnectionCount() === 2);
      activeA.end();
      await waitFor(() => mux1.getConnectionCount() === 1);
      await waitFor(() => incrementalGcCalls > incBeforeActive, 1000);
      expect(fullGcCalls).toBe(fullBeforeActive);
      activeB.end();
      await waitFor(() => mux1.getConnectionCount() === 0);
      await mux1.stop();

      // 2. stop() clears pending GC timer so it does not fire after shutdown
      const countBeforeStopTest = fullGcCalls;
      const sock2 = join(dir, "mux-gc-stop.sock");
      const mux2 = await startAcpDaemonMux({
        socketPath: sock2,
        config: cfg,
        telemetry: db,
        executor,
        gcDebounceMs: 80,
      });

      const client2 = createConnection(sock2);
      await new Promise<void>((resolve, reject) => {
        client2.once("connect", () => resolve());
        client2.once("error", reject);
      });
      await waitFor(() => mux2.getConnectionCount() === 1);

      client2.end();
      await waitFor(() => mux2.getConnectionCount() === 0);

      // Stop immediately before the 80ms debounce expires
      await mux2.stop();
      await new Promise((r) => setTimeout(r, 140));
      expect(fullGcCalls).toBe(countBeforeStopTest);
    } finally {
      (Bun as unknown as { gc: typeof Bun.gc }).gc = origGc;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
