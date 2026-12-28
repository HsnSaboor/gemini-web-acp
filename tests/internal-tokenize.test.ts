import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/config.ts";
import { startMcpServer, type RunningMcpServer } from "../src/mcp/server.ts";
import { countJsonTokens, countTokens, getActiveTokenizerId } from "../src/telemetry/tokenizer.ts";

describe("lazy tokenizer loading and behavior", () => {
  test("importing tokenizer.ts loads neither kitoken/web nor tiktoken-wasm until countTokens is called", () => {
    const script = `
      const tok = await import("./src/telemetry/tokenizer.ts");
      const loadedJsModules = () => Object.keys(require.cache).filter((k) => !k.endsWith(".wasm") && !k.endsWith(".gz"));
      const before = loadedJsModules();
      const beforeKitoken = before.some((k) => k.includes("kitoken"));
      const beforeTiktoken = before.some((k) => k.includes("tiktoken"));

      const count = tok.countTokens("Hello, lazy tokenizer world!");
      const id = tok.getActiveTokenizerId();
      const after = loadedJsModules();
      const afterKitoken = after.some((k) => k.includes("kitoken"));
      const afterTiktoken = after.some((k) => k.includes("tiktoken"));

      console.log(JSON.stringify({ beforeKitoken, beforeTiktoken, count, id, afterKitoken, afterTiktoken }));
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], {
      cwd: process.cwd(),
      env: { ...process.env, GEMINI_TOKENIZER_FORCE: "kitoken" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim()) as {
      beforeKitoken: boolean;
      beforeTiktoken: boolean;
      count: number;
      id: string;
      afterKitoken: boolean;
      afterTiktoken: boolean;
    };
    expect(out.beforeKitoken).toBe(false);
    expect(out.beforeTiktoken).toBe(false);
    expect(out.count).toBeGreaterThan(0);
    expect(out.id).toBe("gemma4-262k-kitoken");
    expect(out.afterKitoken).toBe(true);
    expect(out.afterTiktoken).toBe(false);
  });

  test("countTokens and countJsonTokens are synchronous and deterministic", () => {
    const sample = "The quick brown fox jumps over the lazy dog. 1234567890!";
    const first = countTokens(sample);
    const second = countTokens(sample);
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(first);
    expect(countTokens("")).toBe(0);
    expect(countTokens(null)).toBe(0);
    expect(countTokens(undefined)).toBe(0);
    expect(countJsonTokens({ a: 1, b: sample })).toBeGreaterThan(first);
  });
});

describe("POST /internal/tokenize and /healthz getHealthExtra", () => {
  const SECRET = "internal-tokenize-test-secret-0123456789";
  let primary: RunningMcpServer;
  let peer: RunningMcpServer;
  let extraCounter = 0;

  beforeAll(() => {
    const primaryCfg = defaultConfig(SECRET);
    primaryCfg.mcp.port = 0;
    primaryCfg.mcp.load_pi_extensions = false;
    primary = startMcpServer({
      config: primaryCfg.mcp,
      getSession: () => null,
      getHealthExtra: () => {
        extraCounter += 1;
        return {
          customStatus: "ready",
          probeCount: extraCounter,
          // Verify core fields cannot be clobbered by getHealthExtra
          ok: false,
          hubId: "spoofed",
          mcpVersions: [],
        };
      },
    });

    const peerCfg = defaultConfig(SECRET);
    peerCfg.mcp.port = primary.port;
    peerCfg.mcp.load_pi_extensions = false;
    peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: () => null,
    });
  });

  afterAll(() => {
    peer.stop();
    primary.stop();
  });

  test("enforces method (405), primary hub (404), Origin (403), and secret auth (401)", async () => {
    const baseUrl = `http://127.0.0.1:${primary.port}/internal/tokenize`;

    const getRes = await fetch(baseUrl, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const peerRes = await fetch(`http://127.0.0.1:${peer.port}/internal/tokenize`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gemini-acp-secret": SECRET,
      },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(peer.isPrimary).toBe(false);
    expect(peerRes.status).toBe(404);

    const originRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
        "x-gemini-acp-secret": SECRET,
      },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(originRes.status).toBe(403);

    const noAuthRes = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(noAuthRes.status).toBe(401);

    const badAuthRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-secret",
      },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(badAuthRes.status).toBe(401);
  });

  test("rejects malformed or out-of-bounds payloads with 400 / 413", async () => {
    const baseUrl = `http://127.0.0.1:${primary.port}/internal/tokenize`;
    const authHeaders = {
      "content-type": "application/json",
      "x-gemini-acp-secret": SECRET,
    };

    const badJson = await fetch(baseUrl, {
      method: "POST",
      headers: authHeaders,
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    const badPayloads = [
      "[]",
      JSON.stringify({}),
      JSON.stringify({ text: "a", texts: ["b"] }),
      JSON.stringify({ text: 123 }),
      JSON.stringify({ texts: "not-an-array" }),
      JSON.stringify({ texts: ["ok", 42] }),
      JSON.stringify({ texts: Array.from({ length: 101 }, () => "x") }),
    ];

    for (const payload of badPayloads) {
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: authHeaders,
        body: payload,
      });
      expect(res.status).toBe(400);
    }

    const oversized = JSON.stringify({ text: "a".repeat(2 * 1024 * 1024 + 64) });
    const tooLargeRes = await fetch(baseUrl, {
      method: "POST",
      headers: authHeaders,
      body: oversized,
    });
    expect(tooLargeRes.status).toBe(413);
  });

  test("counts single text and batch texts via x-gemini-acp-secret and Bearer auth", async () => {
    const baseUrl = `http://127.0.0.1:${primary.port}/internal/tokenize`;
    const sampleA = "Hello from internal tokenize!";
    const sampleB = "Second batch item with numbers 42.";

    const singleRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gemini-acp-secret": SECRET,
      },
      body: JSON.stringify({ text: sampleA }),
    });
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as {
      ok: boolean;
      count: number;
      counts: number[];
      tokenizerId: string;
    };
    expect(singleBody.ok).toBe(true);
    expect(singleBody.count).toBe(countTokens(sampleA));
    expect(singleBody.counts).toEqual([countTokens(sampleA)]);
    expect(singleBody.tokenizerId).toBe(getActiveTokenizerId());

    const batchRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${SECRET}`,
      },
      body: JSON.stringify({ texts: [sampleA, "", sampleB] }),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as {
      ok: boolean;
      count?: number;
      counts: number[];
      tokenizerId: string;
    };
    expect(batchBody.ok).toBe(true);
    expect(batchBody.count).toBeUndefined();
    expect(batchBody.counts).toEqual([countTokens(sampleA), 0, countTokens(sampleB)]);
    expect(batchBody.tokenizerId).toBe(getActiveTokenizerId());
  });

  test("GET /healthz spreads getHealthExtra while preserving ok, hubId, and mcpVersions", async () => {
    const res = await fetch(`http://127.0.0.1:${primary.port}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      hubId: string;
      mcpVersions: string[];
      customStatus: string;
      probeCount: number;
    };
    expect(body.ok).toBe(true);
    expect(typeof body.hubId).toBe("string");
    expect(body.hubId).not.toBe("spoofed");
    expect(body.mcpVersions.length).toBeGreaterThanOrEqual(2);
    expect(body.customStatus).toBe("ready");
    expect(body.probeCount).toBeGreaterThanOrEqual(1);
  });
});
