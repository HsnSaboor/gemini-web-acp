import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  callBatchExecute,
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
  CHAT_MODE_PREAMBLE,
  GeminiHttpDriver,
  isGeminiCannedErrorResponse,
  offloadOversizedPrompt,
  parseProcessSessionPayload,
  parseStreamGenerateLine,
  shouldFailoverFromPinnedAccount,
  TASK_MODE_GUARDRAIL,
} from "../src/gemini-http/stream.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import { encodeJSPBBase64 } from "../src/gemini-http/jspb.ts";
import { drainChannelFrames, parseChannelFrameItems, ProcessSessionChannel } from "../src/gemini-http/channel.ts";
import { isActionCardContentUrl, sanitizeGeminiMarkdown } from "../src/gemini-http/markdown.ts";
import { attachmentTypeFor, mimeForFile } from "../src/gemini-http/upload.ts";
import { computeStreamDelta, stableMarkdownPrefix } from "../src/gemini-http/markdown.ts";
import {
  buildCustomMcpPermissionPayload,
  customMcpPromptPrefix,
  parseCustomMcpList,
  parseCustomMcpPermissions,
  selectCustomMcpApp,
} from "../src/gemini-http/custom-mcp.ts";
import { ArdiaFallbackDriver } from "../src/browser/ardia-fallback.ts";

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

  test("S-tier Chat & Task mode preambles cover all native overrides, Search/YouTube, codemode, and GFM", () => {
    for (const preamble of [CHAT_MODE_PREAMBLE, TASK_MODE_GUARDRAIL]) {
      expect(preamble).toContain("cloud microVM");
      expect(preamble).toContain("Google Drive/Workspace");
      expect(preamble).toContain("Gemini Canvas / Dynamic View / Generative UI");
      expect(preamble).toContain("built-in browser");
      expect(preamble).toContain("bash_poll");
      expect(preamble).toContain("bash_kill");
      expect(preamble).toContain("html_preview");
      expect(preamble).toContain("html_render");
      expect(preamble).toContain("preview_*");
      expect(preamble).toContain("device_*");
      expect(preamble).toContain("orchestrator_capabilities");
      expect(preamble).toContain("delegate_task");
      expect(preamble).toContain("t3_thread_*");
      expect(preamble).toContain("codemode");
      expect(preamble).toContain("tools.<ns>.<tool>");
      expect(preamble).toContain("Google Search");
      expect(preamble).toContain("YouTube Search");
      expect(preamble).toContain("GitHub-Flavored Markdown");
      expect(preamble).toContain("t3-thread://");
    }
    const chatPrompt = buildDevmodePrompt({
      mention: "@GeminiACP",
      sessionId: "s-chat",
      mode: "chat",
      thinkingLevel: "high",
      userPrompt: "Hi",
      includeSystemHeader: true,
      includeTaskGuardrail: true,
    });
    expect(chatPrompt).toContain(CHAT_MODE_PREAMBLE);
  });

  test("suppresses late thought chunks once answer text begins streaming", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-thought-"));
    try {
      const cfg = defaultConfig();
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const makePayload = (text: string | null, thought: string | null) => {
        const payload = new Array(43).fill(null);
        payload[1] = ["c_thought1", "r_thought1"];
        const candidate = new Array(38).fill(null);
        candidate[0] = "rc_thought1";
        if (text !== null) candidate[1] = [text];
        if (thought !== null) candidate[37] = [[thought]];
        candidate[8] = [1];
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        return payload;
      };
      const wrapFrames = (payloads: unknown[][]) => {
        let out = "";
        let id = 1;
        for (const p of payloads) {
          const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, p]]]]]];
          const json = JSON.stringify([[id++, msg]]);
          out += `${json.length}\n${json}`;
        }
        const closeJson = JSON.stringify([[id, ["close"]]]);
        return out + `${closeJson.length}\n${closeJson}`;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-t"]]`, { status: 200, headers: { "x-http-session-id": "gsid-t" } });
        }
        if (url.includes("processSession") && init?.method === "POST") return new Response("", { status: 200 });
        if (url.includes("processSession")) {
          return new Response(
            wrapFrames([
              makePayload(null, "Initial thinking"),
              makePayload("| Col A | Col B |\n| --- | --- |", "Initial thinking"),
              makePayload("| Col A | Col B |\n| --- | --- |\n| 1 | 2 |", "Initial thinking\nLate thought after answer"),
            ]),
            { status: 200 },
          );
        }
        return new Response("", { status: 200 });
      };

      const httpClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      httpClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });

      const chunks: string[] = [];
      const thoughts: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "Build table",
        onChunk: (d) => chunks.push(d),
        onThought: (d) => thoughts.push(d),
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(thoughts).toEqual(["Initial thinking"]);
      expect(chunks.join("")).toBe("| Col A | Col B |\n| --- | --- |\n| 1 | 2 |");

      session.dispose();
      pool.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("automatically relays tool-returned images visually on same cursor and cleans up temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-relay-"));
    try {
      const cfg = defaultConfig();
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const tempImg = join(dir, "tool-shot.png");
      writeFileSync(tempImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const missingImg = join(dir, "does-not-exist.png");

      let round = 0;
      let uploadStarts = 0;
      let processFileCalls = 0;
      const postedSendBodies: string[] = [];
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });

      const channelFrame = (cid: string, rid: string, rcid: string, text: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, rid];
        const candidate = new Array(38).fill(null);
        candidate[0] = rcid;
        candidate[1] = [text];
        candidate[8] = [2];
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
        const f1 = JSON.stringify([[1, msg]]);
        const f2 = JSON.stringify([[2, ["close"]]]);
        return `${f1.length}\n${f1}${f2.length}\n${f2}`;
      };

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t","h1eoVe":"https://push.clients6.google.com/upload/"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("upload/finalize-1")) {
          return new Response("/contrib_service/ttl_1d/uploaded_shot.png", { status: 200 });
        }
        if (url.includes("push.clients6.google.com/upload/")) {
          uploadStarts += 1;
          return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/finalize-1" } });
        }
        if (url.includes("ProcessFile")) {
          processFileCalls += 1;
          const inner = JSON.stringify([null, null, null, ["file-id-123"]]);
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "ProcessFile", inner]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          round += 1;
          return new Response(`[["c","sid-${round}"]]`, { status: 200, headers: { "x-http-session-id": `gsid-${round}` } });
        }
        if (url.includes("processSession") && init?.method === "POST") {
          if (init.body) postedSendBodies.push(String(init.body));
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession")) {
          if (round === 1) {
            session.queueToolImage(tempImg, "device_screenshot", "hash-1");
            session.queueToolImage(missingImg, "device_screenshot", "hash-2");
            return new Response(channelFrame("c_vis123", "r_vis1", "rc_vis1", "Captured screenshot."), { status: 200 });
          }
          return new Response(channelFrame("c_vis123", "r_vis2", "rc_vis2", "The button is aligned."), { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const httpClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      httpClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg);

      const chunks: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "Check the screenshot",
        onChunk: (d) => chunks.push(d),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(round).toBe(2);
      expect(uploadStarts).toBe(1);
      expect(processFileCalls).toBe(1);
      expect(notices.some((n) => n.includes("Relaying 1 tool image(s) visually"))).toBe(true);
      expect(res.text).toBe("Captured screenshot.\n\nThe button is aligned.");
      expect(chunks.join("")).toBe("Captured screenshot.\n\nThe button is aligned.");
      expect(existsSync(tempImg)).toBe(false);
      // Follow-up round continues the exact same cid/rid/rcid and mentions tool name
      const relaySend = decodeURIComponent(postedSendBodies[1] ?? "");
      expect(relaySend).toContain("c_vis123");
      expect(relaySend).toContain("r_vis1");
      expect(relaySend).toContain("device_screenshot");

      session.dispose();
      pool.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves conversation cursor on cancel and retries transient resolveCustomApp failure after 30s", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cancel-"));
    const origNow = Date.now;
    try {
      const cfg = defaultConfig();
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      let sfvCalls = 0;
      let turnNum = 0;
      const sendBodies: string[] = [];
      let abortCtrl = new AbortController();

      const fakeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          sfvCalls += 1;
          if (sfvCalls === 1) return new Response("Transient 500", { status: 500 });
          const inner = JSON.stringify([[["app999", "https://example.test/mcp", "@GeminiACP", null, null, null, [1, 0], null, null, null, ""]]]);
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", inner]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=PXXNzd")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "PXXNzd", "[null]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          turnNum += 1;
          return new Response(`[["c","sid-c${turnNum}"]]`, { status: 200, headers: { "x-http-session-id": `gsid-c${turnNum}` } });
        }
        if (url.includes("processSession") && init?.method === "POST") {
          if (init.body && !url.includes("TYPE=terminate")) sendBodies.push(String(init.body));
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession")) {
          const payload = new Array(43).fill(null);
          payload[1] = ["c_keepme", `r_keep${turnNum}`];
          const candidate = new Array(38).fill(null);
          candidate[0] = `rc_keep${turnNum}`;
          candidate[1] = [turnNum === 1 ? "Partial..." : "Continued OK"];
          candidate[8] = [turnNum === 1 ? 1 : 2];
          payload[4] = [candidate];
          payload[39] = "e6fa609c3fa255c0";
          payload[42] = "Neon";
          const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
          const f1 = JSON.stringify([[1, msg]]);
          if (turnNum === 1) {
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(`${f1.length}\n${f1}`));
                setTimeout(() => abortCtrl.abort(), 5);
              },
            });
            return new Response(stream, { status: 200 });
          }
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      let fakeTime = 1_700_000_000_000;
      Date.now = () => fakeTime;

      const httpClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      httpClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });

      const r1 = await driver.runTurn({
        session,
        promptText: "First",
        onChunk: () => {},
        onNotice: () => {},
        signal: abortCtrl.signal,
      });
      expect(r1.status).toBe("cancelled");
      expect(r1.conversationUrl).toContain("keepme");
      expect(sfvCalls).toBe(1);

      // Advance clock > 30s so null appCache entry expires and retries SFvMZb
      fakeTime += 31_000;
      const r2 = await driver.runTurn({
        session,
        promptText: "Second",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(r2.status).toBe("ok");
      expect(r2.text).toBe("Continued OK");
      expect(sfvCalls).toBe(2);
      // Turn 2 must reuse c_keepme preserved from the cancelled turn!
      const secondTurnSend = sendBodies.map((b) => decodeURIComponent(b)).find((b) => b.includes("Second")) ?? "";
      expect(secondTurnSend).toContain("c_keepme");
      expect(secondTurnSend).toContain("custom_mcp__app999");

      session.dispose();
      pool.dispose();
    } finally {
      Date.now = origNow;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pool clearCooldown and updateQuotaCache auto-recovery restore recovered accounts", () => {
    const cfg = defaultConfig();
    const httpClient = new GeminiHttpClient();
    const bootstrap = new BootstrapCache(httpClient);
    const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http);

    pool.markRateLimited("mualim-pro");
    expect(pool.isCooledDown("mualim-pro")).toBe(true);
    expect(pool.clearCooldown("mualim-pro")).toBe(true);
    expect(pool.clearCooldown("mualim-pro")).toBe(false);
    expect(pool.isCooledDown("mualim-pro")).toBe(false);

    // Rate-limited again, <= 5% remaining must NOT auto-clear
    pool.markRateLimited("mualim-pro");
    pool.updateQuotaCache("mualim-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 96, remainingPercent: 4, remainingUnits: 96, totalUnits: 2400, resetsAt: null }],
    });
    expect(pool.isCooledDown("mualim-pro")).toBe(true);

    // > 5% remaining and !isLimited auto-clears cooldown
    pool.updateQuotaCache("mualim-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 20, remainingPercent: 80, remainingUnits: 1920, totalUnits: 2400, resetsAt: null }],
    });
    expect(pool.isCooledDown("mualim-pro")).toBe(false);
    expect(pool.selectCandidates(resolveModelSpec("gemini-neon-high-jio")).map((a) => a.id)).toEqual(["mualim-pro"]);
    pool.dispose();
  });

  test("persists rotated cookies for default.json profiles and schedules adaptive hfcr keepalive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cookie-"));
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    try {
      const seedClient = new GeminiHttpClient({ cookiesDir: dir });
      seedClient.saveProfileCookies("default", [
        { name: "__Secure-1PSID", value: "seed", domain: ".google.com" },
        { name: "SAPISID", value: "sapi", domain: ".google.com" },
      ]);

      const hfcrValues = [240, 15, 5000];
      let rotateCall = 0;
      const client = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string) => {
          if (url.includes("RotateCookiesPage")) {
            return new Response(`<script>init('-1', 658, 0, 0, 600)</script>`, { status: 200 });
          }
          if (url.includes("RotateCookies")) {
            const next = hfcrValues[rotateCall++] ?? 600;
            return new Response(`)]}'\n[["identity.hfcr", ${next}]]`, {
              status: 200,
              headers: { "set-cookie": "__Secure-1PSIDTS=rotated_ts; Domain=.google.com; Path=/; Secure" },
            });
          }
          return new Response("", { status: 200 });
        },
      });

      // Profile "pro" loads from default.json, then rotated cookies persist to pro.json
      expect(client.loadProfileCookies("pro").length).toBe(2);
      expect(existsSync(join(dir, "pro.json"))).toBe(false);
      client.mergeSetCookies("pro", ["__Secure-1PSIDTS=merged_val; Domain=.google.com; Path=/"], "accounts.google.com");
      expect(existsSync(join(dir, "pro.json"))).toBe(true);
      const saved = JSON.parse(readFileSync(join(dir, "pro.json"), "utf8")) as { cookies: Array<{ name: string; value: string }> };
      expect(saved.cookies.find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("merged_val");

      // Adaptive keepalive honors identity.hfcr clamped between 60s and max(intervalSec, 1800)s
      const scheduled: Array<{ fn: () => void; ms: number }> = [];
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
        scheduled.push({ fn, ms: ms ?? 0 });
        return { unref: () => {} } as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;

      client.startKeepalive(["pro"], 600);
      expect(scheduled.map((s) => s.ms)).toEqual([600_000]);

      // Tick 1 -> hfcr = 240s
      scheduled.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 10));
      expect(scheduled.map((s) => s.ms)).toEqual([240_000]);

      // Tick 2 -> hfcr = 15s (clamped up to 60s)
      scheduled.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 10));
      expect(scheduled.map((s) => s.ms)).toEqual([60_000]);

      // Tick 3 -> hfcr = 5000s (clamped down to 1800s)
      scheduled.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 10));
      expect(scheduled.map((s) => s.ms)).toEqual([1_800_000]);

      client.dispose();
    } finally {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("channel cursor parser handles multi-frame buffers, empty-EOF cap, abort safety, and expanded MIME types", async () => {
    const f1 = JSON.stringify([[1, ["noop"]]]);
    const f2 = JSON.stringify([[2, ["noop"]]]);
    const partial = `99\n[[3,["incomplete"`;
    const buf = `)]}'\n\n  ${f1.length}\n${f1}   ${f2.length}\n${f2}\n${partial}`;
    const drained = drainChannelFrames(buf);
    expect(drained.items.map((i) => i.id)).toEqual([1, 2]);
    expect(drained.rest).toBe(partial);
    expect(drained.done).toBe(false);

    // Consecutive empty EOFs cap at 3 instead of spinning forever
    let emptyGets = 0;
    const httpClient = new GeminiHttpClient({
      fetchImpl: async (url: string) => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-eof"]]`, { status: 200, headers: { "x-http-session-id": "gsid-eof" } });
        }
        emptyGets += 1;
        return new Response("", { status: 200 });
      },
    });
    const bootstrap = new BootstrapCache(httpClient);
    const channel = new ProcessSessionChannel(
      httpClient,
      bootstrap,
      { snlm0e: "a", cfb2h: "b", fdrfje: "c", hl: "en", userIndex: 0, fetchedAtMs: Date.now() },
      { id: "acc", profile: "pro", user_index: 0, tier: "pro" },
      { modelHash: "e6fa609c3fa255c0", modelMode: 3, thinkingLevel: "high", requestId: "req-eof" },
    );
    await channel.open();
    await expect(channel.readRecords(() => {})).rejects.toThrow(/consecutive empty responses/);
    expect(emptyGets).toBe(3);

    // Expanded MIME_BY_EXT coverage
    expect(mimeForFile("icon.svg")).toBe("image/svg+xml");
    expect(mimeForFile("pic.bmp")).toBe("image/bmp");
    expect(mimeForFile("photo.avif")).toBe("image/avif");
    expect(mimeForFile("spec.docx")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(mimeForFile("sheet.xlsx")).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(mimeForFile("deck.pptx")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(mimeForFile("config.yaml")).toBe("text/yaml");
    expect(mimeForFile("config.yml")).toBe("text/yaml");
    expect(mimeForFile("feed.xml")).toBe("application/xml");
    expect(mimeForFile("main.go")).toBe("text/plain");
    expect(mimeForFile("lib.rs")).toBe("text/plain");
    expect(mimeForFile("App.java")).toBe("text/plain");
    expect(mimeForFile("main.dart")).toBe("text/plain");
    expect(mimeForFile("Main.kt")).toBe("text/plain");
    expect(mimeForFile("run.sh")).toBe("text/x-shellscript");
    expect(mimeForFile("schema.sql")).toBe("text/plain");
    expect(mimeForFile("app.css")).toBe("text/css");
    expect(mimeForFile("theme.scss")).toBe("text/x-scss");
    expect(attachmentTypeFor(mimeForFile("main.dart"), "main.dart")).toBe(16);
    expect(attachmentTypeFor(mimeForFile("theme.scss"), "theme.scss")).toBe(16);
  });

  test("sanitizeGeminiMarkdown unwraps google search wrappers around t3-thread links and driver suppresses mid-stream mcpTool notices", async () => {
    const mangled =
      "See [Track 1](https://www.google.com/search?q=t3-thread://v2/env-1/thread:delegated-task:command%253Amcp%253Aabc) and [Bridge](https://www.google.com/search?q=t3-thread://v2/env-1/c1cb2c0a).";
    expect(sanitizeGeminiMarkdown(mangled)).toBe(
      "See [Track 1](t3-thread://v2/env-1/thread:delegated-task:command%3Amcp%3Aabc) and [Bridge](t3-thread://v2/env-1/c1cb2c0a).",
    );

    const dir = mkdtempSync(join(tmpdir(), "gemini-mcp-notice-"));
    try {
      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const fakeFetch = async (url: string): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-n1"]]`, { status: 200, headers: { "x-http-session-id": "gsid-n1" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          const makeFrame = (text: string, phase: number) => {
            const payload = new Array(43).fill(null);
            payload[1] = ["c_noticetest", "r_n1"];
            const candidate = new Array(38).fill(null);
            candidate[0] = "rc_n1";
            candidate[1] = [text];
            candidate[8] = [phase];
            payload[4] = [candidate];
            payload[24] = [["custom_mcp__app1", "delegate_task"]];
            payload[39] = "e6fa609c3fa255c0";
            payload[42] = "Neon";
            return [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
          };
          const f1 = JSON.stringify([[1, makeFrame("Part 1 [Link](https://www.google.com/search?q=t3-thread://v2/e/t1) ", 1)]]);
          const f2 = JSON.stringify([[2, makeFrame("Part 1 [Link](https://www.google.com/search?q=t3-thread://v2/e/t1) Part 2.", 2)]]);
          const f3 = JSON.stringify([[3, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const httpClient = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetch });
      httpClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(httpClient);
      const pool = new GeminiHttpPool(defaultAccounts().accounts, httpClient, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });

      const chunks: string[] = [];
      const notices: string[] = [];
      const res = await driver.runTurn({
        session,
        promptText: "Run",
        onChunk: (d) => chunks.push(d),
        onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(chunks.join("")).toBe("Part 1 [Link](t3-thread://v2/e/t1) Part 2.");
      expect(notices.filter((n) => n.startsWith("MCP tool:"))).toEqual([]);
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isActionCardContentUrl and sanitizeGeminiMarkdown strip action_card_content URLs", () => {
    expect(isActionCardContentUrl("http://googleusercontent.com/action_card_content/abc_123-XYZ")).toBe(true);
    expect(isActionCardContentUrl("  https://googleusercontent.com/action_card_content/uuid-1234  ")).toBe(true);
    expect(isActionCardContentUrl("Check http://googleusercontent.com/action_card_content/uuid-1234")).toBe(false);
    expect(isActionCardContentUrl("https://example.com/action_card_content/uuid-1234")).toBe(false);

    expect(sanitizeGeminiMarkdown("http://googleusercontent.com/action_card_content/abc_123")).toBe("");
    expect(
      sanitizeGeminiMarkdown("Before http://googleusercontent.com/action_card_content/abc_123 after."),
    ).toBe("Before after.");
    expect(
      sanitizeGeminiMarkdown("Line 1\n\nhttps://googleusercontent.com/action_card_content/xyz-99\n\nLine 2"),
    ).toBe("Line 1\n\nLine 2");
  });

  test("GeminiHttpDriver auto-confirms card 154 / action_card_content without leaking URL when auto_allow_devmode_tools is enabled, and fails cleanly when disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-action-card-"));
    try {
      const makeCardPayload = (cid: string, rid: string, rcid: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, rid];
        const candidate = new Array(38).fill(null);
        candidate[0] = rcid;
        candidate[1] = ["http://googleusercontent.com/action_card_content/f9a8b7c6-1234"];
        candidate[8] = [2];
        const rich = new Array(35).fill(null);
        rich[34] = [[null, { "154": [null, "GeminiACP", "Let Gemini share info to complete your task?"] }]];
        candidate[12] = rich;
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        return [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
      };

      const makeAnswerPayload = (cid: string, rid: string, rcid: string, text: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, rid];
        const candidate = new Array(38).fill(null);
        candidate[0] = rcid;
        candidate[1] = [text];
        candidate[8] = [2];
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        return [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
      };

      // Case 1: auto_allow_devmode_tools = true -> auto-sends "Allow" on same cursor and finishes cleanly
      const sentBodies: string[] = [];
      let streamRound = 0;
      const fakeFetchAllow = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-ac-${streamRound + 1}"]]`, {
            status: 200,
            headers: { "x-http-session-id": `gsid-ac-${streamRound + 1}` },
          });
        }
        if (url.includes("processSession") && init?.method === "POST" && typeof init.body === "string") {
          sentBodies.push(decodeURIComponent(init.body));
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          streamRound += 1;
          const frame =
            streamRound === 1
              ? makeCardPayload("c_cardtest", "r_1", "rc_1")
              : makeAnswerPayload("c_cardtest", "r_2", "rc_2", "Committed and pushed successfully.");
          const f1 = JSON.stringify([[1, frame]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfgAllow = defaultConfig("sec");
      cfgAllow.gemini_http.cookies_dir = dir;
      cfgAllow.gemini_http.calibration_path = join(dir, "none.json");
      cfgAllow.gemini_http.auto_allow_devmode_tools = true;
      cfgAllow.mcp.load_pi_extensions = false;
      cfgAllow.mcp.load_user_mcp = false;

      const clientAllow = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetchAllow });
      clientAllow.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrapAllow = new BootstrapCache(clientAllow);
      const poolAllow = new GeminiHttpPool(defaultAccounts().accounts, clientAllow, bootstrapAllow, cfgAllow.gemini_http);
      const driverAllow = new GeminiHttpDriver(clientAllow, bootstrapAllow, poolAllow, cfgAllow);
      const sessionAllow = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfgAllow });

      const chunksAllow: string[] = [];
      const resAllow = await driverAllow.runTurn({
        session: sessionAllow,
        promptText: "Run git push",
        onChunk: (d) => chunksAllow.push(d),
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(resAllow.status).toBe("ok");
      expect(resAllow.text).toBe("Committed and pushed successfully.");
      expect(chunksAllow.join("")).toBe("Committed and pushed successfully.");
      expect(chunksAllow.join("")).not.toContain("action_card_content");
      expect(streamRound).toBe(2);
      expect(sentBodies.some((b) => b.includes('"Allow"') && b.includes('"c_cardtest"') && b.includes('"r_1"') && b.includes('"rc_1"'))).toBe(true);
      sessionAllow.dispose();

      // Case 2: auto_allow_devmode_tools = false -> fails cleanly without leaking action_card_content URL
      let denyRound = 0;
      const fakeFetchDeny = async (url: string): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-deny"]]`, { status: 200, headers: { "x-http-session-id": "gsid-deny" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          denyRound += 1;
          const f1 = JSON.stringify([[1, makeCardPayload("c_carddeny", "r_d1", "rc_d1")]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfgDeny = defaultConfig("sec");
      cfgDeny.gemini_http.cookies_dir = dir;
      cfgDeny.gemini_http.calibration_path = join(dir, "none.json");
      cfgDeny.gemini_http.auto_allow_devmode_tools = false;
      cfgDeny.mcp.load_pi_extensions = false;
      cfgDeny.mcp.load_user_mcp = false;

      const clientDeny = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: fakeFetchDeny });
      clientDeny.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrapDeny = new BootstrapCache(clientDeny);
      const poolDeny = new GeminiHttpPool(defaultAccounts().accounts, clientDeny, bootstrapDeny, cfgDeny.gemini_http);
      const driverDeny = new GeminiHttpDriver(clientDeny, bootstrapDeny, poolDeny, cfgDeny);
      const sessionDeny = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfgDeny });

      const chunksDeny: string[] = [];
      const resDeny = await driverDeny.runTurn({
        session: sessionDeny,
        promptText: "Run git push",
        onChunk: (d) => chunksDeny.push(d),
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(resDeny.status).toBe("error");
      expect(resDeny.text).toContain("Gemini Web requires confirming a custom app action");
      expect(resDeny.text).not.toContain("action_card_content");
      expect(chunksDeny).toEqual([]);
      expect(denyRound).toBe(1);
      sessionDeny.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("offloadOversizedPrompt & isGeminiCannedErrorResponse handle oversized skills and backend errors", () => {
    expect(isGeminiCannedErrorResponse("I seem to be encountering an error. Can I try something else for you?")).toBe(true);
    expect(isGeminiCannedErrorResponse("Something went wrong.")).toBe(true);
    expect(isGeminiCannedErrorResponse("Here is the normal answer.")).toBe(false);

    const small = offloadOversizedPrompt("short prompt", "short prompt", 100);
    expect(small).toBeNull();

    const bigBody = "@GeminiACP [acp_session_id=s1]\n\n" + "x".repeat(500);
    const offloaded = offloadOversizedPrompt(bigBody, "<user_request>Build the page</user_request>", 200);
    expect(offloaded).not.toBeNull();
    try {
      expect(existsSync(offloaded!.tempFilePath)).toBe(true);
      expect(readFileSync(offloaded!.tempFilePath, "utf8")).toBe(bigBody);
      expect(offloaded!.inlinePrompt).toContain("@GeminiACP [acp_session_id=s1]");
      expect(offloaded!.inlinePrompt).toContain("Build the page");
    } finally {
      if (offloaded) rmSync(offloaded.tempFilePath, { force: true });
    }
  });

  test("ProcessSessionChannel reconnects on first idle silence and fails cleanly on sustained stall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-stall-"));
    try {
      let pollCount = 0;
      const stalledFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-stall"]]`, { status: 200, headers: { "x-http-session-id": "gsid-stall" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          pollCount += 1;
          const stream = new ReadableStream<Uint8Array>({
            start() {
              // Intentionally never enqueue bytes until aborted by idle timer.
            },
          });
          init?.signal?.addEventListener("abort", () => {}, { once: true });
          return new Response(stream, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: stalledFetch });
      client.setProfileCookies("pro", [{ name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(client);
      const channel = new ProcessSessionChannel(
        client,
        bootstrap,
        { snlm0e: "t", cfb2h: "b", fdrfje: "1", hl: "en", apiKey: "k", serverToken: "s", userIndex: 1, fetchedAtMs: Date.now() },
        { id: "acc-1", profile: "pro", user_index: 1, tier: "pro" },
        {
          modelHash: "h",
          modelMode: 3,
          thinkingLevel: "high",
          requestId: "req-stall",
          idleTimeoutMs: 40,
          maxConsecutiveIdleTimeouts: 2,
          requestTimeoutMs: 200,
        },
      );
      await channel.open();
      let errMsg = "";
      try {
        await channel.readRecords(() => {});
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(pollCount).toBe(2);
      expect(errMsg).toContain("processSession stream stalled");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GeminiHttpDriver.cancelTurn sends NkpXw cancel RPC with account user_index and terminates channel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cancel-"));
    try {
      const seenRpcs: Array<{ url: string; body: string }> = [];
      let terminated = false;
      let firstFrameSent!: () => void;
      const firstFramePromise = new Promise<void>((r) => {
        firstFrameSent = r;
      });

      const cancelFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=NkpXw")) {
          seenRpcs.push({ url, body });
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "NkpXw", "[]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("TYPE=terminate")) {
          terminated = true;
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-c"]]`, { status: 200, headers: { "x-http-session-id": "gsid-c" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_cancel_123", "r_cancel_456"];
          payload[4] = [["rc_cancel_789", ["Working..."], null, null, null, null, null, null, [1]]];
          payload[20] = ["ctrl-tok-xyz"];
          const frame = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode(`${frame.length}\n${frame}`));
              firstFrameSent();
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: cancelFetch });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { idleTimeoutMs: 5_000 });
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      session.beginTurn("do long work");

      const turnPromise = driver.runTurn({
        session,
        promptText: "do long work",
        onChunk: () => {},
        onNotice: () => {},
        signal: session.abortController!.signal,
      });

      await firstFramePromise;
      await new Promise((r) => setTimeout(r, 20));
      session.cancel();
      await driver.cancelTurn(session);
      const res = await turnPromise;

      expect(res.status).toBe("cancelled");
      expect(terminated).toBe(true);
      expect(seenRpcs.length).toBe(1);
      expect(seenRpcs[0]!.url).toContain("/u/1/");
      expect(decodeURIComponent(seenRpcs[0]!.body)).toContain("c_cancel_123");
      expect(decodeURIComponent(seenRpcs[0]!.body)).toContain("ctrl-tok-xyz");
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runTurn preserves sticky session pinning on transient errors and only fails over on rate-limit/auth/downgrade", async () => {
    expect(shouldFailoverFromPinnedAccount({ text: "", accountId: "a", accountTier: "pro", status: "rate_limited", driver: "http_utls" })).toBe(true);
    expect(shouldFailoverFromPinnedAccount({ text: "Authentication rejected", accountId: "a", accountTier: "pro", status: "error", driver: "http_utls", errorMessage: "HTTP 401" })).toBe(true);
    expect(shouldFailoverFromPinnedAccount({ text: "processSession stream stalled", accountId: "a", accountTier: "pro", status: "error", driver: "http_utls", errorMessage: "processSession stream stalled (no frames received for 180s)" })).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "gwa-sticky-"));
    try {
      const triedAccounts: string[] = [];
      const stickyFetch = async (url: string): Promise<Response> => {
        if (url.includes("/u/1/")) triedAccounts.push("u1");
        if (url.includes("/u/2/")) triedAccounts.push("u2");
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-sticky"]]`, { status: 200, headers: { "x-http-session-id": "gsid-sticky" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_sticky_1", "r_sticky_1"];
          payload[4] = [["rc_sticky_1", ["I seem to be encountering an error. Can I try something else for you?"], null, null, null, null, null, null, [2]]];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
        { id: "alsaboor1-pro", label: "Saboor", tier: "pro" as const, profile: "pro", user_index: 2, priority: 2, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: stickyFetch });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      session.assignedAccountId = "mualim-pro";
      session.hasSentFirstTurn = true;

      const res = await driver.runTurn({
        session,
        promptText: "follow up",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("error");
      expect(res.accountId).toBe("mualim-pro");
      expect(triedAccounts.some((x) => x === "u2")).toBe(false);
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists full (cid, rid, rcid) cursor across driver restarts and preserves handoff on quota failover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cursor-persist-"));
    try {
      const db = new TelemetryDB(join(dir, "telemetry.db"));
      db.upsertConversationSlot({
        session_id: "sess-persist-1",
        account_id: "mualim-pro",
        interaction_mode: "task",
        conversation_url: "https://gemini.google.com/u/1/app/deadbeef1234",
        last_synced_message_id: 5,
        cursor_rid: "r_saved_99",
        cursor_rcid: "rc_saved_88",
      });
      const loaded = db.getConversationSlots("sess-persist-1");
      expect(loaded.length).toBe(1);
      expect(loaded[0]!.cursor_rid).toBe("r_saved_99");
      expect(loaded[0]!.cursor_rcid).toBe("rc_saved_88");

      const sentPayloads: string[] = [];
      const resumeFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-res"]]`, { status: 200, headers: { "x-http-session-id": "gsid-res" } });
        }
        if (url.includes("processSession") && body.includes("req0___data__")) {
          sentPayloads.push(decodeURIComponent(body));
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_deadbeef1234", "r_next_100"];
          payload[4] = [["rc_next_101", ["Resumed same chat!"], null, null, null, null, null, null, [2]]];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: resumeFetch });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg);
      const session = await SessionContext.create({
        sessionId: "sess-persist-1",
        cwd: dir,
        modelId: "gemini-neon-high-pool",
        interactionMode: "task",
        config: cfg,
      });
      session.assignedAccountId = "mualim-pro";
      session.loadSlots(loaded);

      const res = await driver.runTurn({
        session,
        promptText: "continue on same chat",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.cursorRid).toBe("r_next_100");
      expect(res.cursorRcid).toBe("rc_next_101");
      expect(sentPayloads.some((p) => p.includes("c_deadbeef1234") && p.includes("r_saved_99") && p.includes("rc_saved_88"))).toBe(true);
      session.dispose();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pool round-robins new threads, preserves strict sticky pinning, and cools down auth-failed accounts", () => {
    const cfg = defaultConfig("sec");
    const accounts = defaultAccounts().accounts;
    const client = new GeminiHttpClient();
    const bootstrap = new BootstrapCache(client);
    const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
    const model = resolveModelSpec("gemini-neon-high-pool");

    // Cold-start round-robin across all 3 Pro accounts for brand-new threads.
    const t1 = pool.selectCandidates(model).map((a) => a.id);
    const t2 = pool.selectCandidates(model).map((a) => a.id);
    const t3 = pool.selectCandidates(model).map((a) => a.id);
    expect([t1[0], t2[0], t3[0]]).toEqual(["mualim-pro", "alsaboor1-pro", "mughalistian-pro"]);

    // Strict sticky pinning always keeps preferredAccountId first regardless of round-robin cursor.
    expect(pool.selectCandidates(model, "alsaboor1-pro")[0]?.id).toBe("alsaboor1-pro");
    expect(pool.selectCandidates(model, "alsaboor1-pro")[0]?.id).toBe("alsaboor1-pro");

    // Once mualim-pro has 5% usage, unprobed accounts (0%) are preferred for new threads.
    pool.updateQuotaCache("mualim-pro", {
      tierCode: 2,
      isLimited: false,
      rawJson: "[]",
      windows: [{ windowType: "5h", windowCode: 1, usedPercent: 5, remainingPercent: 95, remainingUnits: 2280, totalUnits: 2400, resetsAt: null }],
    });
    const afterUsage = pool.selectCandidates(model);
    expect(afterUsage[0]?.id).not.toBe("mualim-pro");

    // markAuthFailed puts broken account into cooldown.
    pool.markAuthFailed("alsaboor1-pro");
    expect(pool.isCooledDown("alsaboor1-pro")).toBe(true);
    expect(pool.selectCandidates(model).some((a) => a.id === "alsaboor1-pro")).toBe(false);
    pool.dispose();
  });

  test("sanitizeGeminiMarkdown unwraps local paths, tilde paths, t3-context, strips authuser, and protects code spans", () => {
    const input = [
      "See [server.ts](https://www.google.com/search?q=/home/saboor/code/gemini-web-acp/src/acp/server.ts&authuser=1)",
      "and [cfg](https://www.google.com/url?q=%7E%2F.config%2Fgemini-web-acp%2Fconfig.json&sa=D&usg=AOv123)",
      "and [file](https://www.google.com/search?q=file:///home/saboor/test.ts:42&authuser=0)",
      "and [ctx](https://www.google.com/search?q=t3-context://v1/file/file_abc&authuser=1)",
      "and [Confirm](http://googleusercontent.com/action_card_content/abc_123)",
      "Inline code: `https://www.google.com/search?q=t3-thread://v2/keep-me`",
      "```md",
      "[Keep](https://www.google.com/search?q=/abs/inside/fence&authuser=1)",
      "http://googleusercontent.com/action_card_content/keep_in_code",
      "```",
    ].join("\n");

    const out = sanitizeGeminiMarkdown(input);
    expect(out).toContain("[server.ts](/home/saboor/code/gemini-web-acp/src/acp/server.ts)");
    expect(out).toContain("[cfg](~/.config/gemini-web-acp/config.json)");
    expect(out).toContain("[file](file:///home/saboor/test.ts:42)");
    expect(out).toContain("[ctx](t3-context://v1/file/file_abc)");
    expect(out).not.toContain("[Confirm]()");
    expect(out).not.toContain("abc_123");
    // Code spans and fenced blocks must remain untouched.
    expect(out).toContain("`https://www.google.com/search?q=t3-thread://v2/keep-me`");
    expect(out).toContain("[Keep](https://www.google.com/search?q=/abs/inside/fence&authuser=1)");
    expect(out).toContain("http://googleusercontent.com/action_card_content/keep_in_code");
  });

  test("401/403 rotates cookies and refreshes WIZ once on same pinned account, and callBatchExecute retries 401/503", async () => {
    // Verify AuthExpiredError messages trigger pinned-account failover if refresh also fails.
    expect(shouldFailoverFromPinnedAccount({
      text: 'Google session expired for mualim-pro (/u/1). Run "gemini-web-acp import-cookies".',
      accountId: "mualim-pro",
      accountTier: "pro",
      status: "error",
      driver: "http_utls",
    })).toBe(true);
    expect(shouldFailoverFromPinnedAccount({
      text: "Account trust verification failed (1033)",
      accountId: "mualim-pro",
      accountTier: "pro",
      status: "error",
      driver: "http_utls",
    })).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "gwa-auth-refresh-"));
    try {
      let wizVersion = 0;
      let rotateCalls = 0;
      let openCalls = 0;
      let rpc401Calls = 0;
      let rpc503Calls = 0;
      const fetchImpl = async (url: string): Promise<Response> => {
        if (url.includes("RotateCookiesPage")) {
          return new Response("init('-1', 658, 0, 0, 300)", { status: 200 });
        }
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response(`)]}'\n[["identity.hfcr",300]]`, {
            status: 200,
            headers: { "set-cookie": "__Secure-1PSIDTS=fresh_ts; Domain=.google.com; Path=/; Secure" },
          });
        }
        if (url.includes("/app") && !url.includes("batchexecute")) {
          wizVersion += 1;
          return new Response(
            `{"SNlM0e":"tok_v${wizVersion}","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"srv_v${wizVersion}"}`,
            { status: 200 },
          );
        }
        if (url.includes("rpcids=jSf9Qc")) {
          rpc401Calls += 1;
          if (rpc401Calls === 1) return new Response("Unauthorized", { status: 401 });
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "jSf9Qc", "[2,[],false]"]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=otAQ7b")) {
          rpc503Calls += 1;
          if (rpc503Calls === 1) return new Response("Service Unavailable", { status: 503 });
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "otAQ7b", "[]"]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          openCalls += 1;
          if (openCalls === 1) return new Response("Unauthorized", { status: 401 });
          return new Response(`[["c","sid-refreshed"]]`, { status: 200, headers: { "x-http-session-id": "gsid-refreshed" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_same_acc", "r_refreshed_1"];
          payload[4] = [["rc_refreshed_1", ["Recovered after 401 refresh!"], null, null, null, null, null, null, [2]]];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;
      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
        { id: "alsaboor1-pro", label: "Saboor", tier: "pro" as const, profile: "pro", user_index: 2, priority: 2, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);

      // Verify callBatchExecute refreshes WIZ on 401 and retries once on transient 503.
      const rpcFrame1 = await callBatchExecute({ client, bootstrap, account: accounts[0]!, rpcId: "jSf9Qc" });
      expect(rpcFrame1.rpcId).toBe("jSf9Qc");
      expect(rpc401Calls).toBe(2);
      const rpcFrame2 = await callBatchExecute({ client, bootstrap, account: accounts[0]!, rpcId: "otAQ7b" });
      expect(rpcFrame2.rpcId).toBe("otAQ7b");
      expect(rpc503Calls).toBe(2);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      session.assignedAccountId = "mualim-pro";
      session.hasSentFirstTurn = true;

      const res = await driver.runTurn({
        session,
        promptText: "still on mualim-pro?",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.accountId).toBe("mualim-pro");
      expect(res.text).toBe("Recovered after 401 refresh!");
      expect(rotateCalls).toBeGreaterThanOrEqual(1);
      expect(openCalls).toBe(2);
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bardCode 1097 expired conversation auto-recovers on same account with context handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-1097-"));
    try {
      let xmlhttpCalls = 0;
      const sentPayloads: string[] = [];
      const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-1097"]]`, { status: 200, headers: { "x-http-session-id": "gsid-1097" } });
        }
        if (url.includes("processSession") && body.includes("req0___data__")) {
          sentPayloads.push(decodeURIComponent(body));
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          xmlhttpCalls += 1;
          if (xmlhttpCalls === 1) {
            const errFrame = JSON.stringify([[1, { __sm__: { status: [[[null, null, [[null, [1097]]]]]] } }]]);
            const closeFrame = JSON.stringify([[2, ["close"]]]);
            return new Response(`${errFrame.length}\n${errFrame}${closeFrame.length}\n${closeFrame}`, { status: 200 });
          }
          const payload: unknown[] = new Array(25).fill(null);
          payload[1] = ["c_fresh_after_1097", "r_new_1"];
          payload[4] = [["rc_new_1", ["Recovered with handoff!"], null, null, null, null, null, null, [2]]];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          const f2 = JSON.stringify([[2, ["close"]]]);
          return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;
      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      session.assignedAccountId = "mualim-pro";
      session.loadSlots([{
        session_id: session.sessionId,
        account_id: "mualim-pro",
        interaction_mode: "chat",
        conversation_url: "https://gemini.google.com/u/1/app/expired12345",
        last_synced_message_id: 2,
        cursor_rid: "r_old",
        cursor_rcid: "rc_old",
      }]);

      const res = await driver.runTurn({
        session,
        promptText: "continue please",
        getHandoffContext: () => [
          { id: 1, session_id: session.sessionId, role: "user", content: "remember secret ALPHA-99" },
          { id: 2, session_id: session.sessionId, role: "assistant", content: "Noted ALPHA-99" },
        ],
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(res.accountId).toBe("mualim-pro");
      expect(res.conversationUrl).toContain("fresh_after_1097");
      expect(sentPayloads.length).toBe(2);
      expect(sentPayloads[1]).toContain("ALPHA-99");
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("suppresses prefix-flicker duplicate chunks and preserves cursor on mid-stream error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-flicker-"));
    try {
      let mode: "flicker" | "stall" = "flicker";
      const fetchImpl = async (url: string): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-flk"]]`, { status: 200, headers: { "x-http-session-id": "gsid-flk" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          if (mode === "flicker") {
            const makeP = (txt: string, rcid: string) => {
              const p: unknown[] = new Array(25).fill(null);
              p[1] = ["c_flk_1", "r_flk_1"];
              p[4] = [[rcid, [txt], null, null, null, null, null, null, [1]]];
              return [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, p]]]]]];
            };
            const f1 = JSON.stringify([[1, makeP("Hello world", "rc_1")]]);
            const f2 = JSON.stringify([[2, makeP("Hello", "rc_1")]]); // shorter prefix flicker!
            const f3 = JSON.stringify([[3, makeP("Hello world!", "rc_1")]]);
            const f4 = JSON.stringify([[4, ["close"]]]);
            return new Response(`${f1.length}\n${f1}${f2.length}\n${f2}${f3.length}\n${f3}${f4.length}\n${f4}`, { status: 200 });
          }
          // Mid-stream failure after receiving cid/rid/rcid
          const encoder = new TextEncoder();
          const p: unknown[] = new Array(25).fill(null);
          p[1] = ["c_stall_keep", "r_stall_7"];
          p[4] = [["rc_stall_9", ["Partial"], null, null, null, null, null, null, [1]]];
          const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, p]]]]]]]]);
          let pulled = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulled === 0) {
                pulled += 1;
                controller.enqueue(encoder.encode(`${f1.length}\n${f1}`));
              } else {
                controller.error(new Error("ECONNRESET"));
              }
            },
          });
          return new Response(stream, { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const cfg = defaultConfig("sec");
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;
      const accounts = [
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 1, priority: 1, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg);
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });

      const chunks: string[] = [];
      const r1 = await driver.runTurn({
        session,
        promptText: "hi",
        onChunk: (d) => chunks.push(d),
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(r1.status).toBe("ok");
      expect(chunks.join("")).toBe("Hello world!");

      mode = "stall";
      const r2 = await driver.runTurn({
        session,
        promptText: "next",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(r2.status).toBe("error");
      expect(r2.conversationUrl).toContain("stall_keep");
      expect(r2.cursorRid).toBe("r_stall_7");
      expect(r2.cursorRcid).toBe("rc_stall_9");
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("channel handles post-commit EOF/idle cleanly, skips non-frame lines, expands MIME types, and ArdiaFallbackDriver honors abort", async () => {
    // 1. drainChannelFrames skips unexpected non-frame lines without wedging.
    const framed = `garbage_header_line\n12\n[[1,["noop"]]]`;
    const drained = drainChannelFrames(framed);
    expect(drained.items.length).toBe(1);
    expect(drained.rest).toBe("");

    // 2. Expanded code/image MIME types in upload.ts.
    expect(mimeForFile("Cargo.toml")).toBe("text/plain");
    expect(mimeForFile("App.svelte")).toBe("text/plain");
    expect(mimeForFile("main.cpp")).toBe("text/plain");
    expect(mimeForFile("photo.heic")).toBe("image/heic");

    // 3. Post-commit idle timeout returns cleanly instead of throwing stall error.
    const dir = mkdtempSync(join(tmpdir(), "gwa-post-commit-"));
    try {
      let pollCount = 0;
      const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("CVER=22")) {
          return new Response(`[["c","sid-pc"]]`, { status: 200, headers: { "x-http-session-id": "gsid-pc" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          pollCount += 1;
          if (pollCount === 1) {
            const payload: unknown[] = new Array(26).fill(null);
            payload[1] = ["c_pc", "r_pc"];
            payload[4] = [["rc_pc", ["Done!"], null, null, null, null, null, null, [2]]];
            payload[25] = "response_committed";
            const f1 = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
            return new Response(`${f1.length}\n${f1}`, { status: 200 });
          }
          // Second poll goes silent after commit — should exit cleanly, not throw!
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
          });
        }
        return new Response("", { status: 200 });
      };
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl });
      client.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(client);
      const ch = new ProcessSessionChannel(
        client,
        bootstrap,
        { snlm0e: "t", cfb2h: "b", fdrfje: "1", hl: "en", userIndex: 1, fetchedAtMs: Date.now() },
        { id: "mualim-pro", profile: "pro", user_index: 1, tier: "pro" },
        { modelHash: "e6fa609c3fa255c0", modelMode: 3, thinkingLevel: "high", requestId: "req-pc", idleTimeoutMs: 40, maxConsecutiveIdleTimeouts: 2 },
      );
      await ch.open();
      const kinds: string[] = [];
      await ch.readRecords((r) => { kinds.push(r.kind); });
      expect(kinds).toContain("payload");
      expect(kinds).toContain("end");

      // 4. ArdiaFallbackDriver honors pre-aborted signal immediately.
      const cfg = defaultConfig("sec");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      const ac = new AbortController();
      ac.abort();
      const fallback = new ArdiaFallbackDriver();
      const fbRes = await fallback.runTurn({
        session,
        promptText: "hi",
        onChunk: () => {},
        onNotice: () => {},
        signal: ac.signal,
      });
      expect(fbRes.status).toBe("cancelled");
      session.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
