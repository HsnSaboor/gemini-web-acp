import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionContext } from "../src/acp/session.ts";
import { defaultAccounts, defaultConfig, resolveModelSpec } from "../src/config.ts";
import { BootstrapCache, detectAuthRedirect, parseWizGlobalData } from "../src/gemini-http/bootstrap.ts";
import { loadCalibration, parseCurlCommand, saveCalibration } from "../src/gemini-http/calibrate.ts";
import {
  buildCookieHeader,
  computeMultiSapisidAuth,
  computeSapisidHash,
  GeminiHttpClient,
  parseRotateCookiesInit,
  parseRotateCookiesInterval,
  parseSetCookieHeader,
} from "../src/gemini-http/client.ts";
import { GeminiHttpPool } from "../src/gemini-http/pool.ts";
import {
  buildModelExtensionHeader,
  parseAccountPrefsPayload,
  parseBatchexecuteResponse,
  parseModelCatalogFull,
  parseModelCatalogPayload,
  parseResetTimestampMs,
  parseUsageRpcPayload,
  parseWarningsPayload,
} from "../src/gemini-http/rpc.ts";
import {
  buildDevmodePrompt,
  buildProcessSessionInner,
  GeminiHttpDriver,
  parseProcessSessionPayload,
  parseStreamGenerateLine,
} from "../src/gemini-http/stream.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import { encodeJSPBBase64 } from "../src/gemini-http/jspb.ts";
import { parseChannelFrameItems } from "../src/gemini-http/channel.ts";
import { computeStreamDelta, stableMarkdownPrefix } from "../src/gemini-http/markdown.ts";
import {
  buildCustomMcpPermissionPayload,
  customMcpPromptPrefix,
  parseCustomMcpList,
  parseCustomMcpPermissions,
  selectCustomMcpApp,
} from "../src/gemini-http/custom-mcp.ts";

describe("gemini-http v2.0 browserless protocol & driver", () => {
  test("parses WIZ_global_data tokens and detects auth redirects", () => {
    const html = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJvZy_test_token","cfb2h":"boq_gemini-web-uiserver_20261218.13_p0","FdrFJe":"-791234567890","TuX5cc":"en","k":"AIzaSyTestApiKey12345678901234567890","t":"CAMS_test_server_token_1234567890"};</script></html>`;
    const wiz = parseWizGlobalData(html, 1);
    expect(wiz).not.toBeNull();
    expect(wiz!.snlm0e).toBe("AJvZy_test_token");
    expect(wiz!.cfb2h).toBe("boq_gemini-web-uiserver_20261218.13_p0");
    expect(wiz!.fdrfje).toBe("-791234567890");
    expect(wiz!.hl).toBe("en");
    expect(wiz!.apiKey).toBe("AIzaSyTestApiKey12345678901234567890");
    expect(wiz!.serverToken).toBe("CAMS_test_server_token_1234567890");

    expect(detectAuthRedirect("https://accounts.google.com/v3/signin", 200, "")).toBe(true);
    expect(detectAuthRedirect("https://gemini.google.com/u/1/app", 200, html)).toBe(false);
  });

  test("parses live jSf9Qc, otAQ7b, ESY5D, and GPRiHf batchexecute payloads", () => {
    const jSf9QcInner = JSON.stringify([
      2,
      [
        [2229, 0.07, 1, [[1798070400, 0]], null, null, 2400],
        [42334, 0.125, 2, [[1798588800, 0]], null, null, 48384],
        [20, 0.0, 6, [[1798156800, 0]], null, null, 20],
      ],
      false,
    ]);
    const rawBatch = `)]}'\n\n123\n${JSON.stringify([["wrb.fr", "jSf9Qc", jSf9QcInner, null, null, null, "generic"]])}\n`;
    const frames = parseBatchexecuteResponse(rawBatch);
    expect(frames.length).toBe(1);
    expect(frames[0]!.rpcId).toBe("jSf9Qc");

    const usage = parseUsageRpcPayload(frames[0]!.payloadJson!);
    expect(usage.tierCode).toBe(2);
    expect(usage.isLimited).toBe(false);
    const w5 = usage.windows.find((w) => w.windowType === "5h")!;
    const ww = usage.windows.find((w) => w.windowType === "weekly")!;
    expect(w5.usedPercent).toBe(7);
    expect(w5.remainingPercent).toBe(93);
    expect(w5.remainingUnits).toBe(2229);
    expect(w5.totalUnits).toBe(2400);
    expect(w5.resetsAt).toBe(new Date(1798070400 * 1000).toISOString());
    expect(ww.usedPercent).toBe(12.5);
    expect(ww.remainingPercent).toBe(87.5);

    const catalogArr = new Array(16).fill(null);
    catalogArr[15] = [
      ["8c46e95b1a07cecc", "Auto", "Automatic", null, "Auto"],
      ["56fdd199312815e2", "Helium", "Everyday help", null, "Helium4p0"],
      ["e6fa609c3fa255c0", "Neon", "Deeper analysis", null, "Neon4p0"],
    ];
    const models = parseModelCatalogPayload(JSON.stringify(catalogArr));
    expect(models.map((m) => m.name)).toEqual(["Auto", "Helium", "Neon"]);
    expect(models[1]!.id).toBe("56fdd199312815e2");

    const prefs = parseAccountPrefsPayload(JSON.stringify([["", "Flash4p0", "Neon4p0"], "e6fa609c3fa255c0"]));
    expect(prefs.defaultModelId).toBe("e6fa609c3fa255c0");
    expect(prefs.tierTags).toContain("Neon4p0");

    expect(parseWarningsPayload("[]")).toEqual([]);
    expect(parseWarningsPayload('["Approaching 5h cap"]')).toEqual(["Approaching 5h cap"]);
    expect(parseResetTimestampMs("Resets in 2h 30m", 1_700_000_000_000)).toBe(1_700_000_000_000 + 150 * 60_000);
  });

  test("handles cookies, Set-Cookie merging, SAPISIDHASH, and cURL calibration", () => {
    const cookies = [
      { name: "__Secure-1PSID", value: "abc", domain: ".google.com" },
      { name: "SAPISID", value: "sapi123", domain: ".google.com" },
      { name: "OTHER", value: "xyz", domain: "example.com" },
    ];
    const hdr = buildCookieHeader(cookies, "gemini.google.com");
    expect(hdr).toContain("__Secure-1PSID=abc");
    expect(hdr).toContain("SAPISID=sapi123");
    expect(hdr).not.toContain("OTHER=xyz");

    const parsedCookie = parseSetCookieHeader("__Secure-1PSIDTS=rotated; Domain=.google.com; Path=/; Secure; HttpOnly", "accounts.google.com");
    expect(parsedCookie?.name).toBe("__Secure-1PSIDTS");
    expect(parsedCookie?.value).toBe("rotated");

    const hash = computeSapisidHash("sapi123", "https://gemini.google.com", 1700000000);
    expect(hash).toMatch(/^SAPISIDHASH 1700000000_[0-9a-f]{40}$/);

    const curl = `curl 'https://gemini.google.com/u/1/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=boq_1&rt=c' \\
      -H 'cookie: SECRET=1' \\
      -H 'authorization: SAPISIDHASH secret' \\
      -H 'x-goog-ext-525001261-jspb: [1,null,null,null,"e6fa609c3fa255c0"]' \\
      --data-raw 'f.req=test&at=secret'`;
    const cal = parseCurlCommand(curl);
    expect(cal.kind).toBe("stream_generate");
    expect(cal.headers.cookie).toBeUndefined();
    expect(cal.headers.authorization).toBeUndefined();
    expect(cal.modelHeaderName).toBe("x-goog-ext-525001261-jspb");
    expect(cal.formTemplate?.at).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "gwa-cal-"));
    try {
      const p = saveCalibration(cal, join(dir, "cal.json"));
      expect(loadCalibration(p)?.modelHeaderValue).toBe('[1,null,null,null,"e6fa609c3fa255c0"]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses StreamGenerate frames and rotates Pro pool by lowest jSf9Qc 5h usage", async () => {
    const inner = JSON.stringify([
      null,
      ["c_abcdef123456", "r_111111"],
      null,
      null,
      [["rc_222222", ["Hello browserless"], ...new Array(35).fill(null), [["Thinking step 1"]]]],
      null,
      null,
      null,
      null,
      null,
      ["Browserless Test Chat"],
    ]);
    const frameLine = JSON.stringify([["wrb.fr", null, inner]]);
    const parsed = parseStreamGenerateLine(frameLine);
    expect(parsed?.cid).toBe("c_abcdef123456");
    expect(parsed?.rid).toBe("r_111111");
    expect(parsed?.rcid).toBe("rc_222222");
    expect(parsed?.text).toBe("Hello browserless");
    expect(parsed?.thoughtText).toBe("Thinking step 1");
    expect(parsed?.title).toBe("Browserless Test Chat");

    // Pool selects lowest 5h-used % Pro account first, and strictly pins Jio benchmark.
    const cfg = defaultConfig();
    const accounts = defaultAccounts().accounts;
    const httpClient = new GeminiHttpClient();
    const bootstrap = new BootstrapCache(httpClient);
    const pool = new GeminiHttpPool(accounts, httpClient, bootstrap, cfg.gemini_http);
    pool.updateQuotaCache("mualim-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 45, remainingPercent: 55, remainingUnits: 1320, totalUnits: 2400, resetsAt: null }],
    });
    pool.updateQuotaCache("alsaboor1-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 12, remainingPercent: 88, remainingUnits: 2112, totalUnits: 2400, resetsAt: null }],
    });
    pool.updateQuotaCache("mughalistian-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 3, remainingPercent: 97, remainingUnits: 2328, totalUnits: 2400, resetsAt: null }],
    });

    const proCandidates = pool.selectCandidates(resolveModelSpec("gemini-neon-high-pool"));
    expect(proCandidates.map((a) => a.id)).toEqual(["mughalistian-pro", "alsaboor1-pro", "mualim-pro"]);

    const pinnedCandidates = pool.selectCandidates(resolveModelSpec("gemini-neon-high-jio"));
    expect(pinnedCandidates.map((a) => a.id)).toEqual(["mualim-pro"]);

    const freeCandidates = pool.selectCandidates(resolveModelSpec("gemini-helium-high-pool"));
    expect(freeCandidates.map((a) => a.id)).toEqual(["saboor-free"]);
    pool.dispose();
  });

  test("GeminiHttpDriver executes end-to-end turn with 429 rotation and 5h delta tracking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-e2e-"));
    const db = new TelemetryDB(":memory:");
    try {
      const cfg = defaultConfig();
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      let usageCalls = 0;
      let channelOpens = 0;
      const sentBodies: string[] = [];
      const channelPayload = (text: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = ["c_rot999", "r_rot1"];
        const candidate = new Array(38).fill(null);
        candidate[0] = "rc_rot1";
        candidate[1] = [text];
        candidate[8] = [2];
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        return payload;
      };
      const channelFrame = (payload: unknown[]) => {
        const message = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
        const frame = [[1, message]];
        const closeFrame = [[2, ["close"]]];
        const json = JSON.stringify(frame);
        const closeJson = JSON.stringify(closeFrame);
        return `${json.length}\n${json}${closeJson.length}\n${closeJson}`;
      };
      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(
            `{"SNlM0e":"tok1","cfb2h":"boq_test","FdrFJe":"12345","TuX5cc":"en","d2zJAe":"AIzaSyTestKey123456789012345678901","PI9WOb":"CAMS_test_server_token_1234567890","h1eoVe":"https://push.clients6.google.com/upload/","qKIAYe":"feeds/test","Ylro7b":"pctx","thykhd":"terms"}`,
            { status: 200 },
          );
        }
        if (url.includes("rpcids=jSf9Qc")) {
          usageCalls += 1;
          const usedFrac = usageCalls <= 1 ? 0.1 : 0.12;
          const inner = JSON.stringify([2, [[2100, usedFrac, 1, [[1798070400, 0]], null, null, 2400]], false]);
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "jSf9Qc", inner]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          const inner = JSON.stringify([[["app123", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0], null, null, null, ""]]]);
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", inner]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=PXXNzd")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "PXXNzd", "[null]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          channelOpens += 1;
          if (channelOpens === 1) return new Response("Rate limited", { status: 429 });
          return new Response(`[["c","sid-1"]]`, { status: 200, headers: { "x-http-session-id": "gsession-1" } });
        }
        if (url.includes("processSession") && url.includes("gsessionid=")) {
          sentBodies.push(init?.body ? String(init.body) : "");
          if (url.includes("TYPE=terminate")) return new Response("", { status: 200 });
          if (init?.method === "POST") return new Response("", { status: 200 });
          return new Response(channelFrame(channelPayload("Rotated reply OK")), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      const httpClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      httpClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s0", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http, db);
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, db);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });

      const chunks: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "Ping",
        onChunk: (d) => chunks.push(d),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.accountId).toBe("alsaboor1-pro");
      expect(res.text).toBe("Rotated reply OK");
      expect(chunks.join("")).toBe("Rotated reply OK");
      expect(notices.some((n) => n.includes("rotating to alsaboor1-pro"))).toBe(true);
      expect(res.conversationUrl).toBe("https://gemini.google.com/u/2/app/rot999");

      const prompt = buildDevmodePrompt({
        mention: "@GeminiACP",
        sessionId: "sess-1",
        mode: "task",
        thinkingLevel: "high",
        userPrompt: "Do work",
        includeSystemHeader: true,
        includeTaskGuardrail: true,
      });
      expect(prompt).toContain("Split-Brain Guardrail");
      expect(prompt).toContain("thinking=high");

      session.dispose();
      pool.dispose();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("supports RotateCookiesPage flow, multi-SAPISID auth, otAQ7b status/tier, and thinkingLevel header", async () => {
    const init = parseRotateCookiesInit(`<script>init('-123456789012345', 658, 0, 0, 300)</script>`);
    expect(init).toEqual({ body: `[658,"-123456789012345"]`, intervalSec: 300 });
    expect(parseRotateCookiesInterval(`)]}'\n[["identity.hfcr", 480]]`)).toBe(480);

    const auth = computeMultiSapisidAuth(
      [
        { name: "SAPISID", value: "s0", domain: ".google.com" },
        { name: "__Secure-1PAPISID", value: "s1", domain: ".google.com" },
        { name: "__Secure-3PAPISID", value: "s3", domain: ".google.com" },
      ],
      "https://gemini.google.com",
      1700000000,
    );
    expect(auth).toMatch(/^SAPISIDHASH 1700000000_[0-9a-f]{40} SAPISID1PHASH 1700000000_[0-9a-f]{40} SAPISID3PHASH 1700000000_[0-9a-f]{40}$/);

    const fullCatalogArr = new Array(18).fill(null);
    fullCatalogArr[14] = 1040;
    fullCatalogArr[15] = [["e6fa609c3fa255c0", "Neon", "Deeper analysis", null, "Neon4p0", 3]];
    fullCatalogArr[16] = [8];
    fullCatalogArr[17] = [19];
    const full = parseModelCatalogFull(JSON.stringify(fullCatalogArr));
    expect(full.accountStatusCode).toBe(1040);
    expect(full.accountStatusReason).toContain("Terms of service");
    expect(full.tierCode).toBe(2);
    expect(full.models[0]!.mode).toBe(3);

    const highHdr = JSON.parse(
      buildModelExtensionHeader({
        modelHash: "e6fa609c3fa255c0",
        thinkingLevel: "high",
        tierCode: 2,
        language: "en",
        buildLabel: "boq_test",
        timezone: "UTC",
      }),
    ) as unknown[];
    expect(highHdr[4]).toBe("e6fa609c3fa255c0");
    expect(highHdr[11]).toBe(2);
    expect(highHdr[15]).toBe(2); // High = 2
    expect(highHdr[17]).toEqual(["boq_test"]);
    expect(highHdr[27]).toBe("UTC");

    const medHdr = JSON.parse(
      buildModelExtensionHeader({ modelHash: "e6fa609c3fa255c0", thinkingLevel: "medium", timezone: "UTC" }),
    ) as unknown[];
    expect(medHdr[15]).toBe(4); // Medium = 4

    const lowHdr = JSON.parse(
      buildModelExtensionHeader({ modelHash: "e6fa609c3fa255c0", thinkingLevel: "low", timezone: "UTC" }),
    ) as unknown[];
    expect(lowHdr[15]).toBe(1); // Low = 1
  });

  test("builds processSession 99-slot task/custom-app payload and parses metadata/MCP progress", () => {
    const inner = buildProcessSessionInner({
      prompt: "@GeminiACP do work",
      language: "en",
      customApp: { id: "app123", name: "@GeminiACP" },
      taskMode: true,
      mode: "task",
      thinkingLevel: "high",
      modelMode: 4,
      requestId: "req-1",
    }) as unknown[];
    expect(inner).toHaveLength(99);
    expect(inner[0]).toEqual(["@GeminiACP do work", 0, null, null, null, null, 0]);
    expect(inner[9]).toEqual([["custom_mcp__app123", "@GeminiACP"]]);
    expect(inner[49]).toBe(40);
    expect(inner[83]).toBe(1);
    expect(inner[59]).toBe("req-1");
    expect(inner[79]).toBe(4);
    expect(inner[80]).toBe(2);

    const payload = new Array(53).fill(null);
    payload[1] = ["c_new123", "r_new1"];
    payload[10] = ["Session title"];
    payload[20] = ["control-token-1"];
    payload[24] = [["custom_mcp__app123", "write_file"]];
    payload[31] = true;
    payload[39] = "e6fa609c3fa255c0";
    payload[42] = "Neon";
    payload[52] = [["Approaching limit"], ["Resets soon"]];
    const candidate = new Array(38).fill(null);
    candidate[0] = "rc_1";
    candidate[1] = ["Hello task"];
    candidate[8] = [2];
    candidate[12] = new Array(35).fill(null);
    candidate[12][34] = [[null, { "154": ["tool", "App", "Confirm this"] }]];
    candidate[37] = [["Thinking"]];
    payload[4] = [candidate];
    const frame = parseProcessSessionPayload(payload);
    expect(frame.cid).toBe("c_new123");
    expect(frame.rid).toBe("r_new1");
    expect(frame.rcid).toBe("rc_1");
    expect(frame.text).toBe("Hello task");
    expect(frame.thoughtText).toBe("Thinking");
    expect(frame.title).toBe("Session title");
    expect(frame.controlToken).toBe("control-token-1");
    expect(frame.modelHash).toBe("e6fa609c3fa255c0");
    expect(frame.modelName).toBe("Neon");
    expect(frame.limitNotice).toBe("Approaching limit Resets soon");
    expect(frame.failureReply).toBe(true);
    expect(frame.mcpTool).toBe("write_file");
    expect(frame.confirmCardError).toContain("Confirm this");
  });

  test("parses WebChannel length-prefixed frames and custom MCP RPC payloads", () => {
    const content = [["noop"], ["close"]];
    const json = JSON.stringify([[7, content[0]], [8, content[1]]]);
    const parsed = parseChannelFrameItems(`${json.length}\n${json}`);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]!.id).toBe(7);
    expect(parsed.done).toBe(true);

    const apps = parseCustomMcpList([[["app-1", "https://local/mcp", "GeminiLocal", null, null, null, [1, 0], null, null, null, "oauth-id"]]]);
    expect(apps).toEqual([{ id: "app-1", url: "https://local/mcp", name: "GeminiLocal", state: 1, subState: 0, oauth: true }]);
    expect(selectCustomMcpApp(apps, "@GeminiLocal")?.id).toBe("app-1");
    expect(customMcpPromptPrefix("GeminiLocal", "Read file")).toBe("@GeminiLocal  Read file");
    expect(customMcpPromptPrefix("GeminiLocal", "@GeminiLocal  Read file")).toBe("@GeminiLocal  Read file");

    const permPayload = new Array(14).fill(null);
    permPayload[13] = [[[["custom_mcp__app-1", "read_file"]], null, null, null, [["x"], null, null, ["Read", 1]], 2, false]];
    const perms = parseCustomMcpPermissions(permPayload);
    expect(perms).toHaveLength(1);
    expect(perms[0]!.toolName).toBe("read_file");
    expect(buildCustomMcpPermissionPayload("app-1", perms, 1)).toEqual([[[null, perms[0]!.permissionId, 1]]]);

    const encoded = encodeJSPBBase64([1, null, "hello", [4, 5]]);
    expect(typeof encoded).toBe("string");
    expect(encoded.length).toBeGreaterThan(4);
  });

  test("computes safe stream deltas across markdown reflow and withholds unstable blocks", () => {
    expect(computeStreamDelta("", "hello")).toBe("hello");
    expect(computeStreamDelta("hello", "hello world")).toBe(" world");
    expect(computeStreamDelta("hello world", "hello world")).toBe("");
    // Reflowed earlier paragraph must not slice mid-word.
    const emitted = "## Summary\n\nAntigravity vs AI Studio comparison table.\n\nDone so far";
    const latest = "## Summary\n\nAntigravity vs AI Studio comparison.\n\nDone so far\n\nNext step";
    const delta = computeStreamDelta(emitted, latest);
    expect(delta).toContain("Next step");
    expect(delta.startsWith("ter")).toBe(false);
    // A completely unrelated replaced response is emitted on a new paragraph.
    expect(computeStreamDelta("first answer text", "second answer text")).toContain("second answer text");
    expect(stableMarkdownPrefix("paragraph one\n\n| a | b |", true)).not.toContain("| a | b |");
    expect(stableMarkdownPrefix("paragraph one\n\n| a | b |\n| --- | --- |", true)).toContain("paragraph one");
    expect(stableMarkdownPrefix("```ts\nconst x = 1;", true)).toBe("");
  });

  test("parses live otAQ7b catalog v2 fields (mode at index 17, description at 11)", () => {
    const catalog = new Array(18).fill(null);
    catalog[15] = [
      [
        "e6fa609c3fa255c0", "Neon", "Neon", [], 2, null, [], false, "", 4, "Neon", "Deeper analysis", "Neon",
        null, null, false, "", 3, [], "Neon",
      ],
      [
        "56fdd199312815e2", "Helium", "Helium", [], 2, null, [], true, "Helium4p0", 20, "Helium", "Everyday help", "Helium",
        null, null, true, "Helium4p0", 1, [], "Helium",
      ],
    ];
    const models = parseModelCatalogPayload(JSON.stringify(catalog));
    expect(models[0]!.name).toBe("Neon");
    expect(models[0]!.mode).toBe(3);
    expect(models[0]!.description).toBe("Deeper analysis");
    expect(models[1]!.name).toBe("Helium");
    expect(models[1]!.mode).toBe(1);
    expect(models[1]!.tag).toBe("Helium4p0");
  });
});
