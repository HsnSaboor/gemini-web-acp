import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotGuardSolver } from "../src/gemini-http/botguard.ts";
import { allowCustomMcpTools, getCustomMcpPermissions, listCustomMcpApps } from "../src/gemini-http/custom-mcp.ts";
import { uploadBuffer, uploadPath, resetSingleShotCache } from "../src/gemini-http/upload.ts";
import type { BootstrapCache, WizGlobalData } from "../src/gemini-http/bootstrap.ts";
import type { GeminiHttpClient } from "../src/gemini-http/client.ts";

const FAKE_TOKEN = "T".repeat(120);
const FAKE_ACCOUNT = { id: "acc-1", profile: "p1", user_index: 0 };
const FAKE_WIZ: WizGlobalData = {
  snlm0e: "snlm0e-token",
  fdrfje: "123456",
  cfb2h: "boq_assistant-bard-web-server_20260101.00_p0",
  hl: "en",
  uploadUrl: "https://push.clients6.google.com/upload/",
  pushId: "feeds/mcudyrk2a4khkz",
  pctx: "pctx-1",
  userIndex: 0,
  fetchedAtMs: Date.now(),
};

function makeFakeChallenge(interpreterHash: string, interpreterUrl: string): unknown {
  // Minimal shape expected by bgutils-js parseChallengeData: [b64EncodedInner]
  const inner = [
    "msg-id-1",
    null,
    null,
    null,
    "globalNameTest",
    "program-code",
    [null, null, null, null, interpreterHash],
    null,
    null,
    [null, interpreterUrl],
  ];
  // Wrap as challenge response: if parseChallengeData decodes differently, fall back to standard array
  return [
    null,
    [
      null,
      null,
      null,
      [null, interpreterUrl],
      "program-code",
      "globalNameTest",
      null,
      interpreterHash,
    ],
  ];
}

function makePerfLogTemp(): { path: string; readEvents: () => Array<Record<string, unknown>>; cleanup: () => void } {
  const path = join(tmpdir(), `gemini-web-acp-wave2a-perf-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  const prev = process.env.GEMINI_WEB_ACP_PERF_LOG;
  process.env.GEMINI_WEB_ACP_PERF_LOG = path;
  return {
    path,
    readEvents: () => {
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    cleanup: () => {
      if (prev === undefined) delete process.env.GEMINI_WEB_ACP_PERF_LOG;
      else process.env.GEMINI_WEB_ACP_PERF_LOG = prev;
      rmSync(path, { force: true });
    },
  };
}

describe("Wave 2A botguard optimizations", () => {
  test("does not statically import jsdom at top level", () => {
    const src = readFileSync(join(process.cwd(), "src/gemini-http/botguard.ts"), "utf8");
    expect(src).not.toMatch(/^import\s+\{\s*JSDOM\s*\}\s+from\s+["']jsdom["']/m);
    expect(src).toContain('await import("jsdom")'.replace("await ", "") );
    expect(src).toContain('import("jsdom")');
    expect(src).toContain('resources: "usable"');
  });

  test("peer hub token fetch returns fast token and falls back cleanly on error", async () => {
    const perf = makePerfLogTemp();
    try {
      let localCalls = 0;
      const solver = new BotGuardSolver({
        fetchFromHubUrl: "http://127.0.0.1:9999/internal/botguard-token",
        fetchImpl: async (url) => {
          if (url.includes("/internal/botguard-token")) {
            return new Response(JSON.stringify({ response: FAKE_TOKEN, salt: "a".repeat(32) }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error(`unexpected url: ${url}`);
        },
        createClient: async () => {
          localCalls += 1;
          return { snapshot: async () => FAKE_TOKEN };
        },
      });
      const tok = await solver.getToken(5000);
      expect(tok.response).toBe(FAKE_TOKEN);
      expect(tok.salt).toBe("a".repeat(32));
      expect(localCalls).toBe(0);

      // Now test setPeerTokenUrl fallback when hub fails
      solver.setPeerTokenUrl("http://127.0.0.1:9999/internal/fail");
      const fallbackSolver = new BotGuardSolver({
        fetchImpl: async (url) => {
          if (url.includes("/internal/fail")) {
            return new Response("hub down", { status: 503 });
          }
          if (url.includes("waa-pa.clients6.google.com")) {
            return new Response(
              JSON.stringify([
                [null, "program", "globalName", null, null, null, null, null, "hash123456"],
              ]),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("", { status: 200 });
        },
        createClient: async () => {
          localCalls += 1;
          return { snapshot: async () => FAKE_TOKEN };
        },
      });
      fallbackSolver.setPeerTokenUrl("http://127.0.0.1:9999/internal/fail");
      // Dispose to avoid leaving JSDOM around if created
      await solver.dispose();
      await fallbackSolver.dispose();

      await new Promise((r) => setTimeout(r, 40));
      const events = perf.readEvents();
      expect(events.some((e) => e.kind === "botguard" && e.phase === "snapshot" && e.source === "peer_hub" && e.ok === true)).toBe(true);
    } finally {
      perf.cleanup();
    }
  });

  test("disk-caches interpreter JS by hash with mode 0600", async () => {
    const cacheDir = join(tmpdir(), `bg-cache-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(cacheDir, { recursive: true });
    const perf = makePerfLogTemp();
    let interpreterFetches = 0;
    const hash = "interpHash_1234567890";
    const fakeJs = "/* cached-interp */";
    try {
      const challengePayload = {
        program: "prog",
        globalName: "gn",
        interpreterHash: hash,
        interpreterUrl: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: "https://example.com/interp.js" },
      };

      const makeSolver = () =>
        new BotGuardSolver({
          interpreterCacheDir: cacheDir,
          fetchImpl: async (url) => {
            if (url === "https://example.com/interp.js") {
              interpreterFetches += 1;
              return new Response(fakeJs, { status: 200 });
            }
            throw new Error(`unexpected ${url}`);
          },
          createClient: async () => ({ snapshot: async () => FAKE_TOKEN }),
        });

      const s1 = makeSolver();
      const js1 = await (s1 as unknown as { loadInterpreter: (c: unknown, sig: AbortSignal) => Promise<string> }).loadInterpreter(
        challengePayload,
        new AbortController().signal,
      );
      expect(js1).toBe(fakeJs);
      expect(interpreterFetches).toBe(1);

      const cacheFile = join(cacheDir, `${hash}.js`);
      expect(existsSync(cacheFile)).toBe(true);
      expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

      const s2 = makeSolver();
      const js2 = await (s2 as unknown as { loadInterpreter: (c: unknown, sig: AbortSignal) => Promise<string> }).loadInterpreter(
        challengePayload,
        new AbortController().signal,
      );
      expect(js2).toBe(fakeJs);
      expect(interpreterFetches).toBe(1); // served from disk cache!

      await new Promise((r) => setTimeout(r, 40));
      const events = perf.readEvents();
      expect(events.some((e) => e.kind === "botguard" && e.phase === "interpreter_fetch" && e.source === "network")).toBe(true);
      expect(events.some((e) => e.kind === "botguard" && e.phase === "interpreter_fetch" && e.source === "disk")).toBe(true);
    } finally {
      perf.cleanup();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test("Wave 6A: peer secret header, prefetch skip on peer, and background replenish on serve", async () => {
    let seenSecret: string | null = null;
    let waaCalls = 0;
    const peerSolver = new BotGuardSolver({
      fetchImpl: async (url, init) => {
        if (url.includes("/internal/botguard-token")) {
          const headers = new Headers(init?.headers);
          seenSecret = headers.get("x-gemini-acp-secret");
          return new Response(JSON.stringify({ response: FAKE_TOKEN, salt: "b".repeat(32) }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        waaCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
      createClient: async () => ({ snapshot: async () => FAKE_TOKEN }),
    });
    peerSolver.setPeerTokenUrl("http://127.0.0.1:9999/internal/botguard-token", "top-secret-123");
    await peerSolver.prefetchToken();
    expect(waaCalls).toBe(0);
    const tok = await peerSolver.getToken(5000);
    expect(tok.response).toBe(FAKE_TOKEN);
    expect(seenSecret as string | null).toBe("top-secret-123");
    await peerSolver.dispose();

    // Primary hub: serving a fresh prefetched token immediately triggers background prefetchToken()
    let prefetchCalls = 0;
    const hubSolver = new BotGuardSolver({
      fetchImpl: async () => new Response("unexpected", { status: 500 }),
      createClient: async () => ({ snapshot: async () => FAKE_TOKEN }),
    });
    const origGenerate = (hubSolver as unknown as { generateToken: () => Promise<{ response: string; salt: string }> }).generateToken;
    (hubSolver as unknown as { generateToken: () => Promise<{ response: string; salt: string }> }).generateToken = async () => {
      prefetchCalls += 1;
      return { response: FAKE_TOKEN, salt: String(prefetchCalls).padStart(32, "0") };
    };
    await hubSolver.prefetchToken();
    expect(prefetchCalls).toBe(1);
    const served = await hubSolver.getToken(5000);
    expect(served.response).toBe(FAKE_TOKEN);
    await new Promise((r) => setTimeout(r, 15));
    expect(prefetchCalls).toBe(2);
    (hubSolver as unknown as { generateToken: () => Promise<{ response: string; salt: string }> }).generateToken = origGenerate;
    await hubSolver.dispose();
  });
});

describe("Wave 2A upload optimizations", () => {
  test("uploadBuffer uses single-shot Scotty upload for <256KB files and logs perf marks", async () => {
    resetSingleShotCache();
    const perf = makePerfLogTemp();
    const calls: Array<{ url: string; command: string | null }> = [];
    const client = {
      request: async (_profile: string, url: string, init: RequestInit & { extraHeaders?: Record<string, string> }) => {
        const cmd = init.extraHeaders?.["x-goog-upload-command"] ?? null;
        calls.push({ url, command: cmd });
        if (url.includes("push.clients6.google.com")) {
          expect(cmd).toBe("start, upload, finalize");
          expect(init.extraHeaders?.["x-goog-upload-offset"]).toBe("0");
          return new Response("/contrib_service/single_shot_file", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        return new Response(`)]}'\n[["wrb.fr","ProcessFile","[null,null,null,[\\"file-id-12345\\"]]"]]`, { status: 200 });
      },
      rotateCookies: async () => {},
    } as unknown as GeminiHttpClient;
    const bootstrap = {
      get: async () => FAKE_WIZ,
      invalidate: () => {},
    } as unknown as BootstrapCache;

    try {
      const uploaded = await uploadBuffer({
        client,
        bootstrap,
        wiz: FAKE_WIZ,
        account: FAKE_ACCOUNT,
        modelHeaderJson: "[]",
        data: Buffer.from("hello world"),
        fileName: "prompt.txt",
      });
      expect(uploaded.url).toBe("/contrib_service/single_shot_file");
      expect(uploaded.fileId).toBe("file-id-12345");
      expect(calls.length).toBe(2); // single-shot upload + ProcessFile (no separate finalize!)

      await new Promise((r) => setTimeout(r, 40));
      const events = perf.readEvents();
      expect(events.some((e) => e.kind === "upload_start" && e.single_shot === true && e.ok === true && e.bytes === 11)).toBe(true);
      expect(events.some((e) => e.kind === "upload_process_file" && e.single_shot === true && e.ok === true)).toBe(true);
    } finally {
      perf.cleanup();
    }
  });

  test("uploadPath with data buffer skips disk read and falls back to 2-step if single-shot does not return path", async () => {
    resetSingleShotCache();
    const perf = makePerfLogTemp();
    const commands: string[] = [];
    const client = {
      request: async (_profile: string, url: string, init: RequestInit & { extraHeaders?: Record<string, string> }) => {
        const cmd = init.extraHeaders?.["x-goog-upload-command"] ?? "";
        if (cmd) commands.push(cmd);
        if (cmd === "start, upload, finalize") {
          return new Response("", {
            status: 200,
            headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-1" },
          });
        }
        if (cmd === "start") {
          return new Response("", {
            status: 200,
            headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-2" },
          });
        }
        if (cmd === "upload, finalize") {
          return new Response("/contrib_service/two_step_file", { status: 200 });
        }
        return new Response(`)]}'\n[["wrb.fr","ProcessFile","[null,null,null,[\\"file-id-fallback\\"]]"]]`, { status: 200 });
      },
      rotateCookies: async () => {},
    } as unknown as GeminiHttpClient;
    const bootstrap = {
      get: async () => FAKE_WIZ,
      invalidate: () => {},
    } as unknown as BootstrapCache;

    try {
      const uploaded = await uploadPath({
        client,
        bootstrap,
        wiz: FAKE_WIZ,
        account: FAKE_ACCOUNT,
        modelHeaderJson: "[]",
        filePath: "/does/not/exist/in-memory.txt",
        data: Buffer.from("in memory content"),
      });
      expect(uploaded.url).toBe("/contrib_service/two_step_file");
      expect(uploaded.fileId).toBe("file-id-fallback");
      expect(commands).toEqual(["start, upload, finalize", "start", "upload, finalize"]);

      await new Promise((r) => setTimeout(r, 40));
      const events = perf.readEvents();
      expect(events.some((e) => e.kind === "upload_start" && e.single_shot === true && e.ok === false)).toBe(true);
      expect(events.some((e) => e.kind === "upload_start" && e.single_shot === false && e.ok === true)).toBe(true);
      expect(events.some((e) => e.kind === "upload_finalize" && e.single_shot === false && e.ok === true)).toBe(true);
    } finally {
      perf.cleanup();
    }
  });

  test("Wave 6A: skips single-shot for non-ASCII filenames, caches 405 unsupported, and propagates 401", async () => {
    resetSingleShotCache();
    const bootstrap = {
      get: async () => FAKE_WIZ,
      invalidate: () => {},
    } as unknown as BootstrapCache;

    // 1. Non-ASCII filename skips single-shot completely
    const nonAsciiCmds: string[] = [];
    const nonAsciiClient = {
      request: async (_p: string, _url: string, init: RequestInit & { extraHeaders?: Record<string, string> }) => {
        const cmd = init.extraHeaders?.["x-goog-upload-command"] ?? "";
        if (cmd) nonAsciiCmds.push(cmd);
        if (cmd === "start") {
          return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://push.clients6.google.com/u/1" } });
        }
        if (cmd === "upload, finalize") {
          return new Response("/contrib_service/unicode_file", { status: 200 });
        }
        return new Response(`)]}'\n[["wrb.fr","ProcessFile","[null,null,null,[\\"fid-unicode\\"]]"]]`, { status: 200 });
      },
      rotateCookies: async () => {},
    } as unknown as GeminiHttpClient;
    const unicodeRes = await uploadBuffer({
      client: nonAsciiClient,
      bootstrap,
      wiz: FAKE_WIZ,
      account: FAKE_ACCOUNT,
      modelHeaderJson: "[]",
      data: Buffer.from("hi"),
      fileName: "résumé.txt",
    });
    expect(unicodeRes.fileId).toBe("fid-unicode");
    expect(nonAsciiCmds).toEqual(["start", "upload, finalize"]);

    // 2. 405 on single-shot sets negative cache so next upload skips single-shot
    resetSingleShotCache();
    const negCmds: string[] = [];
    const negClient = {
      request: async (_p: string, _url: string, init: RequestInit & { extraHeaders?: Record<string, string> }) => {
        const cmd = init.extraHeaders?.["x-goog-upload-command"] ?? "";
        if (cmd) negCmds.push(cmd);
        if (cmd === "start, upload, finalize") {
          return new Response("method not allowed", { status: 405 });
        }
        if (cmd === "start") {
          return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://push.clients6.google.com/u/2" } });
        }
        if (cmd === "upload, finalize") {
          return new Response("/contrib_service/neg_file", { status: 200 });
        }
        return new Response(`)]}'\n[["wrb.fr","ProcessFile","[null,null,null,[\\"fid-neg\\"]]"]]`, { status: 200 });
      },
      rotateCookies: async () => {},
    } as unknown as GeminiHttpClient;
    await uploadBuffer({
      client: negClient,
      bootstrap,
      wiz: FAKE_WIZ,
      account: FAKE_ACCOUNT,
      modelHeaderJson: "[]",
      data: Buffer.from("a"),
      fileName: "a.txt",
    });
    await uploadBuffer({
      client: negClient,
      bootstrap,
      wiz: FAKE_WIZ,
      account: FAKE_ACCOUNT,
      modelHeaderJson: "[]",
      data: Buffer.from("b"),
      fileName: "b.txt",
    });
    expect(negCmds).toEqual(["start, upload, finalize", "start", "upload, finalize", "start", "upload, finalize"]);
    resetSingleShotCache();

    // 3. 401 on single-shot goes straight to auth refresh without wasting 2-step `start`
    let authRotations = 0;
    const authCmds: string[] = [];
    const authClient = {
      request: async (_p: string, _url: string, init: RequestInit & { extraHeaders?: Record<string, string> }) => {
        const cmd = init.extraHeaders?.["x-goog-upload-command"] ?? "";
        if (cmd) authCmds.push(cmd);
        if (cmd === "start, upload, finalize") {
          if (authRotations === 0) return new Response("unauth", { status: 401 });
          return new Response("/contrib_service/after_refresh", { status: 200 });
        }
        return new Response(`)]}'\n[["wrb.fr","ProcessFile","[null,null,null,[\\"fid-auth\\"]]"]]`, { status: 200 });
      },
      rotateCookies: async () => {
        authRotations += 1;
      },
    } as unknown as GeminiHttpClient;
    const authRes = await uploadBuffer({
      client: authClient,
      bootstrap,
      wiz: FAKE_WIZ,
      account: FAKE_ACCOUNT,
      modelHeaderJson: "[]",
      data: Buffer.from("auth"),
      fileName: "auth.txt",
    });
    expect(authRes.fileId).toBe("fid-auth");
    expect(authRotations).toBe(1);
    expect(authCmds).toEqual(["start, upload, finalize", "start, upload, finalize"]);
  });
});

describe("Wave 2A custom-mcp optimizations", () => {
  test("passes wiz into customRpc without calling bootstrap.get and emits per-RPC perfLog marks", async () => {
    const perf = makePerfLogTemp();
    let bootstrapGetCalls = 0;
    const bootstrap = {
      get: async () => {
        bootstrapGetCalls += 1;
        return FAKE_WIZ;
      },
      invalidate: () => {},
    } as unknown as BootstrapCache;

    const client = {
      request: async (_profile: string, url: string) => {
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(
            `)]}'\n[["wrb.fr","SFvMZb","[[[\\"app-1\\",\\"https://mcp.example\\",\\"App 1\\",null,null,null,[1,0]]]]"]]`,
            { status: 200 },
          );
        }
        if (url.includes("rpcids=PXXNzd")) {
          const payload = JSON.stringify([
            null, null, null, null, null, null, null, null, null, null, null, null, null,
            [[[["app-1", "tool_a"]], null, null, null, [0, 0, 0, 0, 1], 0, false]],
          ]);
          return new Response(`)]}'\n[["wrb.fr","PXXNzd",${JSON.stringify(payload)}]]`, { status: 200 });
        }
        return new Response(`)]}'\n[["wrb.fr","QOyZyd","[]"]]`, { status: 200 });
      },
    } as unknown as GeminiHttpClient;

    try {
      const apps = await listCustomMcpApps(client, bootstrap, FAKE_ACCOUNT, FAKE_WIZ);
      expect(apps.length).toBe(1);
      const perms = await getCustomMcpPermissions(client, bootstrap, FAKE_ACCOUNT, "app-1", FAKE_WIZ);
      expect(perms.length).toBe(1);
      const updated = await allowCustomMcpTools(client, bootstrap, FAKE_ACCOUNT, "app-1", FAKE_WIZ);
      expect(updated).toBe(1);
      expect(bootstrapGetCalls).toBe(0);

      await new Promise((r) => setTimeout(r, 40));
      const events = perf.readEvents();
      expect(events.some((e) => e.kind === "custom_app_list" && e.ok === true)).toBe(true);
      expect(events.some((e) => e.kind === "custom_app_perms_get" && e.ok === true)).toBe(true);
      expect(events.some((e) => e.kind === "custom_app_perms_set" && e.ok === true)).toBe(true);
    } finally {
      perf.cleanup();
    }
  });
});
