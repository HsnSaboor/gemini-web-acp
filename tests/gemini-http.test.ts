import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionContext } from "../src/acp/session.ts";
import { defaultAccounts, defaultConfig, resolveModelSpec } from "../src/config.ts";
import { BootstrapCache, detectAuthRedirect, parseWizGlobalData, WizParseError } from "../src/gemini-http/bootstrap.ts";
import { BotGuardSolver } from "../src/gemini-http/botguard.ts";
import { loadCalibration, parseCurlCommand, saveCalibration } from "../src/gemini-http/calibrate.ts";
import {
  buildCookieHeader,
  computeMultiSapisidAuth,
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
  parseResetTimestampMs,
  parseUsageRpcPayload,
  parseWarningsPayload,
} from "../src/gemini-http/rpc.ts";
import {
  buildDevmodePrompt,
  buildProcessSessionInner,
  CHAT_MODE_PREAMBLE,
  GeminiHttpDriver,
  hasRealQuotaRemaining,
  isGeminiCannedErrorResponse,
  isRateLimitNotice,
  isServedModelDowngrade,
  offloadOversizedPrompt,
  parseProcessSessionPayload,
  shouldFailoverFromPinnedAccount,
  TASK_MODE_GUARDRAIL,
} from "../src/gemini-http/stream.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";
import { encodeJSPB, encodeJSPBBase64 } from "../src/gemini-http/jspb.ts";
import { drainChannelFrames, jspbField, parseChannelFrameItems, ProcessSessionChannel } from "../src/gemini-http/channel.ts";
import { computeStreamDelta, isActionCardContentUrl, sanitizeGeminiMarkdown } from "../src/gemini-http/markdown.ts";
import {
  attachmentTypeFor,
  extractProcessFileAttachmentId,
  isUploadAuthError,
  isUploadPathBody,
  isUploadTransientError,
  mimeForFile,
  uploadPath,
} from "../src/gemini-http/upload.ts";
import {
  buildCustomMcpPermissionPayload,
  customMcpPromptPrefix,
  parseCustomMcpList,
  parseCustomMcpPermissions,
  selectCustomMcpApp,
} from "../src/gemini-http/custom-mcp.ts";
import { ArdiaFallbackDriver, exportArdiaCookies } from "../src/browser/ardia-fallback.ts";

const MOCK_BOTGUARD_SOLVER = {
  getToken: async () => ({
    response: "M".repeat(120),
    salt: "0123456789abcdef0123456789abcdef",
  }),
};

// Isolate tests from the host machine Ardia control file so active-rotation tests are deterministic.
process.env.ARDIA_CONTROL_JSON = "/nonexistent/ArdiaControl.json";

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
    const models = parseModelCatalogFull(JSON.stringify(catalogArr)).models;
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

    const hash = computeMultiSapisidAuth(cookies, "https://gemini.google.com", 1700000000);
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
    const innerPayload = [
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
    ];
    const parsed = parseProcessSessionPayload(innerPayload);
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

    const heliumCandidates = pool.selectCandidates(resolveModelSpec("gemini-helium-high-pro-pool"));
    expect(heliumCandidates.map((a) => a.id)).toEqual(["mughalistian-pro", "alsaboor1-pro", "mualim-pro"]);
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
          if (channelOpens <= 2) return new Response("Rate limited", { status: 429 });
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
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, db, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
        retryTransientRateLimitDelayMs: 5,
      });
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
      expect(res.conversationUrl).toBe("https://gemini.google.com/u/3/app/rot999");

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
    expect(highHdr[15]).toBe(2); // High = 2 in chat mode
    expect(highHdr[17]).toEqual(["boq_test", null, null, null, [3]]);
    expect(highHdr[27]).toBe("UTC");
    expect(highHdr[28]).toEqual([1]);

    const taskHdr = JSON.parse(
      buildModelExtensionHeader({
        modelHash: "e6fa609c3fa255c0",
        thinkingLevel: "high",
        tierCode: 2,
        language: "en",
        buildLabel: "boq_test",
        timezone: "UTC",
        taskMode: true,
      }),
    ) as unknown[];
    expect(taskHdr[15]).toBe(1); // Task mode always sends Standard Task (1)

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
    expect(inner[0]).toEqual(["", 0, null, null, null, null, 0]);
    expect(inner[9]).toEqual([["custom_mcp__app123", "@GeminiACP"]]);
    expect(inner[49]).toBe(40);
    expect(inner[68]).toBe(2);
    expect(inner[83]).toBe(1);
    expect(inner[59]).toBe("req-1");
    expect(inner[79]).toBe(4);
    expect(inner[80]).toBe(1); // Task mode always uses Standard Task (1)
    expect(inner[91]).toBe(1);
    // Field 5 (context id) must be a 32-hex value; field 4 carries the BotGuard response when supplied.
    expect(String(inner[4])).toMatch(/^[0-9a-f]{32}$/);
    expect(inner[17]).toEqual([[0]]);
    expect(inner[3]).toBeNull();
    const withBg = buildProcessSessionInner({
      prompt: "hi",
      language: "en",
      taskMode: false,
      mode: "chat",
      thinkingLevel: "high",
      modelMode: 3,
      requestId: "req-bg",
      botguardResponse: "!token",
      botguardSalt: "abcdef0123456789abcdef0123456789",
    }) as unknown[];
    expect(withBg[3]).toBe("!token");
    expect(withBg[4]).toBe("abcdef0123456789abcdef0123456789");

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
    const models = parseModelCatalogFull(JSON.stringify(catalog)).models;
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
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
          const cmd = new Headers(init?.headers).get("x-goog-upload-command");
          if (cmd === "start, upload, finalize") {
            return new Response("", { status: 400 });
          }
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
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });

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
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
    expect(pool.selectCandidates(resolveModelSpec("gemini-neon-high-pool")).map((a) => a.id)).toContain("mualim-pro");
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
      let fakeNow = Date.now();
      const client = new GeminiHttpClient({
        cookiesDir: dir,
        cookieRotationMode: "active",
        nowImpl: () => fakeNow,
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
      fakeNow += 600_000;
      scheduled.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 10));
      expect(scheduled.map((s) => s.ms)).toEqual([240_000]);

      // Tick 2 -> hfcr = 15s (clamped up to 60s)
      fakeNow += 600_000;
      scheduled.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 10));
      expect(scheduled.map((s) => s.ms)).toEqual([60_000]);

      // Tick 3 -> hfcr = 5000s (clamped down to 1800s)
      fakeNow += 600_000;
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
      const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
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
      const driverAllow = new GeminiHttpDriver(clientAllow, bootstrapAllow, poolAllow, cfgAllow, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      const driverDeny = new GeminiHttpDriver(clientDeny, bootstrapDeny, poolDeny, cfgDeny, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      poolAllow.dispose();
      poolDeny.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("offloadOversizedPrompt & isGeminiCannedErrorResponse handle oversized skills and backend errors", () => {
    // Every phrasing observed in real processSession frames must be caught, otherwise a
    // backend failure is surfaced as a successful turn whose answer is the error card.
    const cannedFromLiveFrames = [
      "I seem to be encountering an error. Can I try something else for you?",
      "I encountered an error doing what you asked. Could you try again?",
      "I encountered an error. Could you try again?",
      "I'm having a hard time fulfilling your request. Can I help you with something else?",
      "Something went wrong.",
      "Something went wrong and no content was generated.",
      "There was an error generating a response.",
    ];
    for (const text of cannedFromLiveFrames) {
      expect(isGeminiCannedErrorResponse(text)).toBe(true);
    }
    // Real answers must never be mistaken for the error card.
    for (const text of ["4", "The answer is 4.", "Here is the normal answer.", ""]) {
      expect(isGeminiCannedErrorResponse(text)).toBe(false);
    }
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { idleTimeoutMs: 5_000 , botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GeminiHttpDriver.cancelTurn discovers in-flight rid via hNvQHb and awaits NkpXw before returning cancelled on pre-first-frame steer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-steer-cancel-"));
    try {
      const seenRpcs: Array<{ url: string; body: string }> = [];
      let nkpXwCompleted = false;
      let streamStarted!: () => void;
      const streamStartedPromise = new Promise<void>((r) => {
        streamStarted = r;
      });

      const steerFetch = async (url: string, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=hNvQHb")) {
          const innerPayload = JSON.stringify([
            [
              [
                ["c_existing_111", "r_inflight_new_999"],
                null,
                null,
                [[["rc_inflight_999", [""]]]],
              ],
            ],
          ]);
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "hNvQHb", innerPayload]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=NkpXw")) {
          seenRpcs.push({ url, body });
          // Simulate slow network on NkpXw to verify runTurn awaits it instead of racing ahead.
          await new Promise((r) => setTimeout(r, 80));
          nkpXwCompleted = true;
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "NkpXw", "[]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("TYPE=terminate")) {
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-s"]]`, { status: 200, headers: { "x-http-session-id": "gsid-s" } });
        }
        if (url.includes("processSession") && url.includes("TYPE=xmlhttp")) {
          // Hold stream open with ZERO frames emitted (simulating 30s pre-first-frame Task thinking).
          const stream = new ReadableStream<Uint8Array>({
            start() {
              streamStarted();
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
        { id: "mualim-pro", label: "Mualim", tier: "pro" as const, profile: "pro", user_index: 4, priority: 1, models: ["gemini-neon"] },
      ];
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: steerFetch });
      client.setProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        { name: "SAPISID", value: "s", domain: ".google.com" },
      ]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { idleTimeoutMs: 5_000, botGuardSolver: MOCK_BOTGUARD_SOLVER });
      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      // Seed existing conversation slot (prior turn r_prev_100 on c_existing_111)
      session.assignedAccountId = "mualim-pro";
      session.conversationUrl = "https://gemini.google.com/u/4/app/existing_111";
      session.setSlot({
        accountId: "mualim-pro",
        interactionMode: session.interactionMode,
        conversationUrl: "https://gemini.google.com/u/4/app/existing_111",
        lastSyncedMessageId: 1,
        cursorRid: "r_prev_100",
        cursorRcid: "rc_prev_100",
      });
      session.beginTurn("more themes bro at least 100 themes");

      const turnPromise = driver.runTurn({
        session,
        promptText: "more themes bro at least 100 themes",
        onChunk: () => {},
        onNotice: () => {},
        signal: session.abortController!.signal,
      });

      await streamStartedPromise;
      await new Promise((r) => setTimeout(r, 20));
      // Simulate T3 Code steer: session/cancel triggers both session.cancel() and driver.cancelTurn(session)
      session.cancel();
      const cancelP = driver.cancelTurn(session);
      const res = await turnPromise;
      await cancelP;

      expect(res.status).toBe("cancelled");
      expect(nkpXwCompleted).toBe(true);
      expect(seenRpcs.length).toBe(1);
      expect(decodeURIComponent(seenRpcs[0]!.body)).toContain("c_existing_111");
      expect(decodeURIComponent(seenRpcs[0]!.body)).toContain("r_inflight_new_999");
      session.dispose();
      pool.dispose();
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
      const session = await SessionContext.create({
        sessionId: "sess-persist-1",
        cwd: dir,
        modelId: "gemini-task-pro-pool",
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
      pool.dispose();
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
      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl, cookieRotationMode: "active" });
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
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
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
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
      pool.dispose();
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

  test("Bard error 1061 retries twice on same account and fails over cleanly on repeated 1061 without corrupting cursor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-1061-"));
    const wizHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"tok1061","cfb2h":"boq_1","FdrFJe":"111","TuX5cc":"en","d2zJAe":"AIzaSyTestKey123456789012345678901234","PI9WOb":"CAMS_test_server_token_1234567890"};</script></html>`;
    const makeFrame = (content: unknown) => {
      const f = JSON.stringify([[1, content]]);
      return `${f.length}\n${f}`;
    };
    const err1061Frame = () =>
      makeFrame({ __sm__: { status: [[[13, "rejected", [[null, [1061]]]]]] } });
    const okFrame = (cid: string, rid: string, rcid: string, text: string) => {
      const payload: unknown[] = new Array(26).fill(null);
      payload[1] = [cid, rid];
      payload[4] = [[rcid, [text], null, null, null, null, null, null, [2]]];
      payload[25] = "response_committed";
      const f = JSON.stringify([
        [1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]],
        [2, ["close"]],
      ]);
      return `${f.length}\n${f}`;
    };

    const cfg = defaultConfig("sec");
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    cfg.telemetry.capture_usage_on_session_start = false;
    cfg.telemetry.capture_usage_on_session_end = false;
    const accounts = defaultAccounts().accounts.slice(0, 2);

    // Case 1: First attempt hits 1061, retry on same account succeeds.
    let attemptCount = 0;
    const client1 = new GeminiHttpClient({
      cookiesDir: dir,
      fetchImpl: async (url: string) => {
        if (url.includes("/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("batchexecute")) return new Response(`)]}'\n\n[["wrb.fr","SFvMZb","[[]]"]]`, { status: 200 });
        if (url.includes("CVER=22")) return new Response(`[["c","sid-1"]]`, { status: 200, headers: { "x-http-session-id": "gsid-1" } });
        if (url.includes("TYPE=xmlhttp")) {
          attemptCount += 1;
          if (attemptCount === 1) return new Response(err1061Frame(), { status: 200 });
          return new Response(okFrame("c_retry_ok", "r_ok_1", "rc_ok_1", "Recovered after 1061"), { status: 200 });
        }
        return new Response("", { status: 200 });
      },
    });
    client1.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const pool1 = new GeminiHttpPool(accounts, client1, new BootstrapCache(client1), cfg.gemini_http);
    const driver1 = new GeminiHttpDriver(client1, new BootstrapCache(client1), pool1, cfg, undefined, { retry1061DelayMs: 5 , botGuardSolver: MOCK_BOTGUARD_SOLVER });
    const session1 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
    try {
      const res1 = await driver1.runTurn({
        session: session1,
        promptText: "hello",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res1.status).toBe("ok");
      expect(res1.text).toBe("Recovered after 1061");
      expect(res1.accountId).toBe("mualim-pro");
      expect(attemptCount).toBe(2);
      expect(shouldFailoverFromPinnedAccount({ text: "", accountId: "mualim-pro", accountTier: "pro", status: "error", driver: "http_utls", errorMessage: "Bard error 1061" })).toBe(true);
    } finally {
      session1.dispose();
      pool1.dispose();
    }

    // Case 2: Both attempts on account 1 hit 1061 -> rotates cleanly to account 2.
    let a1Polls = 0;
    let a2Polls = 0;
    const client2 = new GeminiHttpClient({
      cookiesDir: dir,
      fetchImpl: async (url: string) => {
        if (url.includes("/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("batchexecute")) return new Response(`)]}'\n\n[["wrb.fr","SFvMZb","[[]]"]]`, { status: 200 });
        if (url.includes("CVER=22")) {
          const isAcc2 = decodeURIComponent(url).includes("X-Goog-AuthUser:3");
          return new Response(`[["c","${isAcc2 ? "sid-a2" : "sid-a1"}"]]`, {
            status: 200,
            headers: { "x-http-session-id": isAcc2 ? "gsid-a2" : "gsid-a1" },
          });
        }
        if (url.includes("TYPE=xmlhttp")) {
          if (url.includes("gsid-a2")) {
            a2Polls += 1;
            return new Response(okFrame("c_a2_ok", "r_a2", "rc_a2", "Rotated to account 2"), { status: 200 });
          }
          a1Polls += 1;
          return new Response(err1061Frame(), { status: 200 });
        }
        return new Response("", { status: 200 });
      },
    });
    client2.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const pool2 = new GeminiHttpPool(accounts, client2, new BootstrapCache(client2), cfg.gemini_http);
    const driver2 = new GeminiHttpDriver(client2, new BootstrapCache(client2), pool2, cfg, undefined, { retry1061DelayMs: 5 , botGuardSolver: MOCK_BOTGUARD_SOLVER });
    const session2 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
    session2.assignedAccountId = "mualim-pro";
    session2.setSlot({
      accountId: "mualim-pro",
      interactionMode: "chat",
      conversationUrl: "https://gemini.google.com/u/1/app/keepcursor",
      lastSyncedMessageId: 1,
      cursorRid: "r_keep",
      cursorRcid: "rc_keep",
    });
    try {
      const res2 = await driver2.runTurn({
        session: session2,
        promptText: "hello",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res2.status).toBe("ok");
      expect(res2.accountId).toBe("alsaboor1-pro");
      expect(res2.text).toBe("Rotated to account 2");
      expect(a1Polls).toBe(3);
      expect(a2Polls).toBe(1);
      // Account 1 cursor was NOT corrupted by 1061.
      expect(session2.getSlot("mualim-pro", "chat")?.cursorRid).toBe("r_keep");
    } finally {
      session2.dispose();
      pool2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProcessFile extracts alternate attachment IDs, includes HTTP+snippet diagnostics, and retries once after cookie+WIZ refresh", async () => {
    // Alternate nesting extraction
    const altFrames = parseBatchexecuteResponse(
      `)]}'\n\n[["wrb.fr","ProcessFile","[[\\"alt_attach_999\\"]]",null,null,null,"generic"]]`,
    );
    expect(extractProcessFileAttachmentId(altFrames, "", ["file.txt"]).fileId).toBe("alt_attach_999");
    expect(extractProcessFileAttachmentId([], `)]}'\n{"attachmentId":"direct_id_42"}`, []).fileId).toBe("direct_id_42");
    expect(attachmentTypeFor("application/json", "data.json")).toBe(5);

    const dir = mkdtempSync(join(tmpdir(), "gwa-upload-retry-"));
    const sampleFile = join(dir, "note.txt");
    writeFileSync(sampleFile, "hello upload", "utf8");
    const wizHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"fresh_tok","cfb2h":"boq_2","FdrFJe":"222","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/?foo=1"};</script></html>`;
    let processCalls = 0;
    let rotateCalls = 0;
    let startUrlSeen = "";

    const client = new GeminiHttpClient({
      cookiesDir: dir,
      cookieRotationMode: "active",
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.includes("RotateCookies")) {
          rotateCalls += 1;
          return new Response("[]", { status: 200 });
        }
        if (url.includes("/u/2/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("push.clients6.google.com/upload/")) {
          const hdrs = new Headers(init?.headers);
          if (hdrs.get("x-goog-upload-command") === "start, upload, finalize") {
            return new Response("", { status: 400 });
          }
          if (hdrs.get("x-goog-upload-command") === "start") {
            startUrlSeen = url;
            return new Response("", {
              status: 200,
              headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-1" },
            });
          }
          return new Response("/contrib_service/ttl_1d/uploaded_path", { status: 200 });
        }
        if (url.includes("ProcessFile")) {
          processCalls += 1;
          if (processCalls === 1) {
            // Missing attachment ID on stale token
            return new Response(`)]}'\n\n[["wrb.fr","ProcessFile","[null,null,null,[]]",null,null,[7],"generic"]]`, { status: 200 });
          }
          return new Response(
            `)]}'\n\n[["wrb.fr","ProcessFile","[null,null,null,[\\"file_id_after_refresh\\"]]",null,null,null,"generic"]]`,
            { status: 200 },
          );
        }
        return new Response("", { status: 200 });
      },
    });
    client.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const bootstrap = new BootstrapCache(client);
    const account = { id: "alsaboor1-pro", profile: "pro", user_index: 2 };
    let refreshedWizSeen = false;
    try {
      const uploaded = await uploadPath({
        client,
        bootstrap,
        wiz: {
          snlm0e: "stale_tok",
          cfb2h: "boq_1",
          fdrfje: "111",
          hl: "en",
          uploadUrl: "https://push.clients6.google.com/upload/?foo=1",
          userIndex: 2,
          fetchedAtMs: Date.now(),
        },
        account,
        modelHeaderJson: "[]",
        filePath: sampleFile,
        onWizRefreshed: (w) => {
          if (w.snlm0e === "fresh_tok") refreshedWizSeen = true;
        },
      });
      expect(uploaded.fileId).toBe("file_id_after_refresh");
      expect(processCalls).toBe(2);
      expect(rotateCalls).toBeGreaterThanOrEqual(1);
      expect(refreshedWizSeen).toBe(true);
      // URL query param construction preserves existing query params properly.
      expect(startUrlSeen).toContain("foo=1");
      expect(startUrlSeen).toContain("authuser=2");
      expect(startUrlSeen).not.toContain("??");

      // Persistent missing attachment ID surfaces HTTP status + sanitized snippet + errorCode
      const failClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("RotateCookies")) return new Response("[]", { status: 200 });
          if (url.includes("/u/2/app")) return new Response(wizHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload/")) {
            const hdrs = new Headers(init?.headers);
            if (hdrs.get("x-goog-upload-command") === "start") {
              return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/s2" } });
            }
            return new Response("/contrib_service/path", { status: 200 });
          }
          if (url.includes("ProcessFile")) {
            return new Response(`)]}'\n\n[["wrb.fr","ProcessFile",null,null,null,[16],"generic"]]`, { status: 200 });
          }
          return new Response("", { status: 200 });
        },
      });
      failClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      let errMsg = "";
      try {
        await uploadPath({
          client: failClient,
          bootstrap: new BootstrapCache(failClient),
          wiz: { snlm0e: "t", cfb2h: "b", fdrfje: "1", hl: "en", userIndex: 2, fetchedAtMs: Date.now() },
          account,
          modelHeaderJson: "[]",
          filePath: sampleFile,
        });
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      expect(errMsg).toContain("HTTP 200");
      expect(errMsg).toContain("errorCode=16");
      expect(errMsg).toContain("wrb.fr");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 hardening: BootstrapCache gen/forceRefresh, Pool weekly+reasons+hydrateCooldowns, Client RFC6265+atomic, JSPB, Markdown, Calibrate, CustomMCP, Channel, Ardia", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1-"));
    try {
      // 1. BootstrapCache: escaped WIZ key, generation counter invalidation, forceRefresh bypassing inFlight
      const escapedHtml = `{"SNlM0e":"tok\\"escaped","cfb2h":"boq_1","FdrFJe":"123","TuX5cc":"en"}`;
      expect(parseWizGlobalData(escapedHtml, 0)?.snlm0e).toBe('tok"escaped');

      let fetchSeq = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => { releaseFirst = r; });
      const bClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async () => {
          fetchSeq += 1;
          const seq = fetchSeq;
          if (seq === 1) await firstGate;
          return new Response(`{"SNlM0e":"tok_${seq}","cfb2h":"boq_${seq}","FdrFJe":"1","TuX5cc":"en"}`, { status: 200 });
        },
      });
      bClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const bCache = new BootstrapCache(bClient);
      const acc = { id: "mualim-pro", profile: "pro", user_index: 1 };
      const p1 = bCache.get(acc);
      bCache.invalidate(acc);
      const p2 = bCache.get(acc, true);
      const w2 = await p2;
      expect(w2.snlm0e).toBe("tok_2");
      releaseFirst();
      await p1;
      // Stale p1 must NOT overwrite newer w2 in cache.
      expect((await bCache.get(acc)).snlm0e).toBe("tok_2");

      // 2. Pool: weekly limit, cooldown reason preservation, hydrateCooldowns ignoring past resets, stale 5h cache
      const cfg = defaultConfig("sec");
      const accounts = defaultAccounts().accounts;
      const pool = new GeminiHttpPool(accounts, bClient, bCache, cfg.gemini_http);
      try {
        const pastReset = new Date(Date.now() - 60_000).toISOString();
        const futureReset = new Date(Date.now() + 600_000).toISOString();
        pool.hydrateCooldowns([
          { account_id: "mualim-pro", resets_at: pastReset, captured_at: new Date().toISOString() },
          { account_id: "alsaboor1-pro", resets_at: null, captured_at: new Date().toISOString() },
          { account_id: "mughalistian-pro", resets_at: futureReset, captured_at: new Date().toISOString() },
        ]);
        expect(pool.isCooledDown("mualim-pro")).toBe(false);
        expect(pool.isCooledDown("alsaboor1-pro")).toBe(true);
        expect(pool.isCooledDown("mughalistian-pro")).toBe(true);
        pool.clearCooldown("alsaboor1-pro");
        pool.clearCooldown("mughalistian-pro");

        // Auth cooldown must NOT be auto-cleared by a healthy usage poll.
        pool.markAuthFailed("mualim-pro");
        pool.updateQuotaCache("mualim-pro", {
          tierCode: 2,
          isLimited: false,
          rawJson: "[]",
          windows: [{ windowType: "5h", windowCode: 1, usedPercent: 10, remainingPercent: 90, remainingUnits: 900, totalUnits: 1000, resetsAt: futureReset }],
        });
        expect(pool.isCooledDown("mualim-pro")).toBe(true);

        // Weekly exhaustion triggers rate-limit cooldown with weekly reset timestamp.
        const weeklyReset = new Date(Date.now() + 86_400_000).toISOString();
        pool.updateQuotaCache("alsaboor1-pro", {
          tierCode: 2,
          isLimited: false,
          rawJson: "[]",
          windows: [
            { windowType: "5h", windowCode: 1, usedPercent: 10, remainingPercent: 90, remainingUnits: 900, totalUnits: 1000, resetsAt: futureReset },
            { windowType: "weekly", windowCode: 2, usedPercent: 100, remainingPercent: 0, remainingUnits: 0, totalUnits: 1000, resetsAt: weeklyReset },
          ],
        });
        expect(pool.isCooledDown("alsaboor1-pro")).toBe(true);
        expect(pool.getCooldownUntil("alsaboor1-pro")).toBe(Date.parse(weeklyReset));

        // Past 5h resetsAt is treated as 0% used in selectCandidates.
        pool.clearCooldown("mualim-pro");
        pool.clearCooldown("alsaboor1-pro");
        pool.updateQuotaCache("mualim-pro", {
          tierCode: 2,
          isLimited: false,
          rawJson: "[]",
          windows: [{ windowType: "5h", windowCode: 1, usedPercent: 80, remainingPercent: 20, remainingUnits: 200, totalUnits: 1000, resetsAt: pastReset }],
        });
        pool.updateQuotaCache("alsaboor1-pro", {
          tierCode: 2,
          isLimited: false,
          rawJson: "[]",
          windows: [{ windowType: "5h", windowCode: 1, usedPercent: 30, remainingPercent: 70, remainingUnits: 700, totalUnits: 1000, resetsAt: futureReset }],
        });
        pool.updateQuotaCache("mughalistian-pro", {
          tierCode: 2,
          isLimited: false,
          rawJson: "[]",
          windows: [{ windowType: "5h", windowCode: 1, usedPercent: 40, remainingPercent: 60, remainingUnits: 600, totalUnits: 1000, resetsAt: futureReset }],
        });
        const ranked = pool.selectCandidates(resolveModelSpec("gemini-neon-high-pool"));
        expect(ranked[0]!.id).toBe("mualim-pro");
      } finally {
        pool.dispose();
      }

      // 3. Client: RFC 6265 Max-Age precedence, cookie eviction, domain+path precedence, atomic save + mtime reload
      const parsedMA = parseSetCookieHeader("SID=val; Expires=Wed, 01 Jan 2020 00:00:00 GMT; Max-Age=3600; Domain=.google.com", "gemini.google.com");
      expect(parsedMA!.expires!).toBeGreaterThan(Math.floor(Date.now() / 1000) + 3000);
      const cClient = new GeminiHttpClient({ cookiesDir: dir });
      cClient.setProfileCookies("p1", [
        { name: "A", value: "broad", domain: ".google.com", path: "/" },
        { name: "A", value: "narrow", domain: "gemini.google.com", path: "/u/1" },
        { name: "SAPISID", value: "expired_sapi", domain: ".google.com", expires: 1000 },
        { name: "SAPISID", value: "valid_sapi", domain: ".google.com", expires: Math.floor(Date.now() / 1000) + 3600 },
      ], true);
      expect(buildCookieHeader(cClient.loadProfileCookies("p1"), "gemini.google.com", "/u/1/app")).toContain("A=narrow");
      expect(computeMultiSapisidAuth(cClient.loadProfileCookies("p1"), "https://gemini.google.com", 1700000000)).toContain("SAPISIDHASH");
      // Evict cookie with empty value or Max-Age=0
      cClient.mergeSetCookies("p1", ["A=; Domain=gemini.google.com; Path=/u/1"], "gemini.google.com", true);
      expect(buildCookieHeader(cClient.loadProfileCookies("p1"), "gemini.google.com", "/u/1/app")).toContain("A=broad");
      // External disk write with newer mtime reloads automatically
      const cookiePath = cClient.cookieFilePath("p1");
      await new Promise((r) => setTimeout(r, 15));
      writeFileSync(cookiePath, JSON.stringify({ profile: "p1", updatedAt: new Date().toISOString(), cookies: [{ name: "RELOADED", value: "yes", domain: ".google.com" }] }));
      expect(cClient.loadProfileCookies("p1").some((c) => c.name === "RELOADED")).toBe(true);

      // 4. JSPB: non-finite rejection + large string without stack overflow
      expect(() => encodeJSPB([Number.NaN])).toThrow();
      expect(() => encodeJSPB([Number.POSITIVE_INFINITY])).toThrow();
      const bigStr = "x".repeat(150_000);
      expect(encodeJSPB([bigStr]).byteLength).toBeGreaterThan(150_000);

      // 5. Markdown: preserves spaces around inline code, tilde/unclosed fences, trailing newline dedup
      const mdWithCard = "Before `code` http://googleusercontent.com/action_card_content/abc123 `after`";
      expect(sanitizeGeminiMarkdown(mdWithCard)).toBe("Before `code` `after`");
      const unclosedFence = "```ts\nhttps://www.google.com/search?q=t3-thread://keep-me\n";
      expect(sanitizeGeminiMarkdown(unclosedFence)).toBe(unclosedFence);
      const tildeFence = "~~~\nhttps://www.google.com/search?q=t3-thread://keep-tilde\n~~~";
      expect(sanitizeGeminiMarkdown(tildeFence)).toBe(tildeFence);
      expect(sanitizeGeminiMarkdown("[x](https://www.google.com/search?q=t3-thread://abc&foo=bar&baz=1)")).toBe("[x](t3-thread://abc)");
      expect(computeStreamDelta("Intro paragraph here\n\n", "Intro paragraph here\n\nNext paragraph")).toBe("Next paragraph");

      // 6. Calibrate: secret headers, single-quoted backslashes, value-taking flags, --url, shape validation
      const cal = parseCurlCommand(
        `curl -X POST -e 'https://ignored.example.com' -A 'UA' --url 'https://gemini.google.com/u/1/StreamGenerate?a=1' -H 'x-server-token: sec1' -H 'x-goog-api-key: sec2' -H 'proxy-authorization: sec3' -H 'x-custom: keep\\nraw'`,
      );
      expect(cal.endpoint).toBe("https://gemini.google.com/u/1/StreamGenerate");
      expect(cal.headers["x-server-token"]).toBeUndefined();
      expect(cal.headers["x-goog-api-key"]).toBeUndefined();
      expect(cal.headers["proxy-authorization"]).toBeUndefined();
      expect(cal.headers["x-custom"]).toBe("keep\\nraw");
      const badCalPath = join(dir, "bad-cal.json");
      writeFileSync(badCalPath, JSON.stringify({ broken: true }));
      expect(loadCalibration(badCalPath)).toBeNull();

      // 7. Custom MCP: never silently binds unrelated connector when wantedName is non-empty
      const apps = [{ id: "other", url: "https://other.example/mcp", name: "OtherApp", state: 1, subState: 0, oauth: false }];
      expect(selectCustomMcpApp(apps, "@GeminiACP")).toBeNull();
      expect(selectCustomMcpApp(apps, "@GeminiACP", undefined, undefined, "https://other.example/mcp")?.id).toBe("other");

      // 8. Channel: jspbField overflow guard + drainChannelFrames skips non-JSON after digits
      expect(jspbField([null, { "2": "from-bundle" }], 1)).toBe("from-bundle");
      const drained = drainChannelFrames(`123 not-json-here\n15\n[[1,["noop"]]]`);
      expect(drained.items.length).toBe(1);

      // 9. Ardia: exportArdiaCookies rejects cleanly when control file is invalid/missing
      await expect(exportArdiaCookies(join(dir, "missing.json"))).rejects.toThrow(/Ardia control file not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1 driver: model mismatch suppresses onChunk, schema_drift does not rotate, onStateChange fires on cursor, downloadArtifacts checks PNG/GIF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wave1-drv-"));
    const wizHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"tok","cfb2h":"boq_1","FdrFJe":"111","TuX5cc":"en","d2zJAe":"AIzaSyTestKey123456789012345678901234","PI9WOb":"CAMS_test_server_token_1234567890"};</script></html>`;
    const cfg = defaultConfig("sec");
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;
    cfg.telemetry.capture_usage_on_session_start = false;
    cfg.telemetry.capture_usage_on_session_end = false;
    const accounts = defaultAccounts().accounts.slice(0, 2);

    // 1. Model mismatch suppresses onChunk and aborts immediately.
    const mismatchClient = new GeminiHttpClient({
      cookiesDir: dir,
      fetchImpl: async (url: string) => {
        if (url.includes("/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("batchexecute")) return new Response(`)]}'\n\n[["wrb.fr","SFvMZb","[[]]"]]`, { status: 200 });
        if (url.includes("CVER=22")) return new Response(`[["c","sid-mm"]]`, { status: 200, headers: { "x-http-session-id": "gsid-mm" } });
        if (url.includes("TYPE=xmlhttp")) {
          const payload: unknown[] = new Array(45).fill(null);
          payload[1] = ["c_mm", "r_mm"];
          payload[4] = [["rc_mm", ["Downgraded answer that must NOT stream"], null, null, null, null, null, null, [2]]];
          payload[39] = "56fdd199312815e2"; // Helium instead of Neon!
          payload[42] = "Helium";
          const f = JSON.stringify([[1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]]]);
          return new Response(`${f.length}\n${f}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      },
    });
    mismatchClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const mmPool = new GeminiHttpPool(accounts, mismatchClient, new BootstrapCache(mismatchClient), cfg.gemini_http);
    const mmDriver = new GeminiHttpDriver(mismatchClient, new BootstrapCache(mismatchClient), mmPool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
    const mmSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
    const mmChunks: string[] = [];
    let stateChangeCalls = 0;
    try {
      const res = await mmDriver.runTurn({
        session: mmSession,
        promptText: "hi",
        onChunk: (d) => mmChunks.push(d),
        onNotice: () => {},
        onStateChange: () => { stateChangeCalls += 1; },
        signal: new AbortController().signal,
      });
      expect(res.status).toBe("error");
      expect(res.errorMessage).toContain("Model mismatch");
      expect(mmChunks).toEqual([]);
      expect(stateChangeCalls).toBeGreaterThanOrEqual(1);
    } finally {
      mmSession.dispose();
      mmPool.dispose();
    }

    // 2. schema_drift returns immediately without rotating to account 2.
    let accountsTried = 0;
    const driftClient = new GeminiHttpClient({
      cookiesDir: dir,
      fetchImpl: async (url: string) => {
        if (url.includes("/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("batchexecute")) return new Response(`)]}'\n\n[["wrb.fr","SFvMZb","[[]]"]]`, { status: 200 });
        if (url.includes("CVER=22")) {
          accountsTried += 1;
          return new Response(`[["c","sid-sd"]]`, { status: 200, headers: { "x-http-session-id": "gsid-sd" } });
        }
        if (url.includes("TYPE=xmlhttp")) {
          const f = JSON.stringify([[1, ["close"]]]);
          return new Response(`${f.length}\n${f}`, { status: 200 });
        }
        return new Response("", { status: 200 });
      },
    });
    driftClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const driftPool = new GeminiHttpPool(accounts, driftClient, new BootstrapCache(driftClient), cfg.gemini_http);
    const driftDriver = new GeminiHttpDriver(driftClient, new BootstrapCache(driftClient), driftPool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
    const driftSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
    try {
      const res = await driftDriver.runTurn({
        session: driftSession,
        promptText: "hi",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res.status).toBe("schema_drift");
      expect(accountsTried).toBe(1);
    } finally {
      driftSession.dispose();
      driftPool.dispose();
    }

    // 3. downloadArtifacts uses PNG/GIF content-type before URL extname.
    const artClient = new GeminiHttpClient({
      cookiesDir: dir,
      fetchImpl: async (url: string) => {
        if (url.includes("/app")) return new Response(wizHtml, { status: 200 });
        if (url.includes("batchexecute")) return new Response(`)]}'\n\n[["wrb.fr","SFvMZb","[[]]"]]`, { status: 200 });
        if (url.includes("CVER=22")) return new Response(`[["c","sid-art"]]`, { status: 200, headers: { "x-http-session-id": "gsid-art" } });
        if (url.includes("TYPE=xmlhttp")) {
          const cand: unknown[] = new Array(13).fill(null);
          cand[0] = "rc_art";
          cand[1] = ["Here is your image"];
          cand[8] = [2];
          cand[12] = ["https://lh3.googleusercontent.com/gg/img1.exe", "https://lh3.googleusercontent.com/gg/img2.bin"];
          const payload: unknown[] = new Array(26).fill(null);
          payload[1] = ["c_art", "r_art"];
          payload[4] = [cand];
          payload[25] = "response_committed";
          const f = JSON.stringify([
            [1, [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]]],
            [2, ["close"]],
          ]);
          return new Response(`${f.length}\n${f}`, { status: 200 });
        }
        if (url.includes("img1.exe")) {
          return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url.includes("img2.bin")) {
          return new Response(new Uint8Array([71, 73, 70, 56]), { status: 200, headers: { "content-type": "image/gif" } });
        }
        return new Response("", { status: 200 });
      },
    });
    artClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
    const artPool = new GeminiHttpPool(accounts, artClient, new BootstrapCache(artClient), cfg.gemini_http);
    const artDriver = new GeminiHttpDriver(artClient, new BootstrapCache(artClient), artPool, cfg, undefined, { botGuardSolver: MOCK_BOTGUARD_SOLVER });
    const artSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
    try {
      const res = await artDriver.runTurn({
        session: artSession,
        promptText: "draw",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(res.status).toBe("ok");
      expect(res.artifacts?.length).toBe(2);
      expect(res.artifacts![0]!.endsWith(".png")).toBe(true);
      expect(res.artifacts![1]!.endsWith(".gif")).toBe(true);
    } finally {
      artSession.dispose();
      artPool.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Upload finalize: HTML content-type with a valid upload path is NOT an auth failure, and transient errors retry without cooling the account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-upload-html-"));
    try {
      const wizHtml = `{"SNlM0e":"fresh_tok","cfb2h":"boq_1","FdrFJe":"1","TuX5cc":"en"}`;
      const sampleFile = join(dir, "note.txt");
      writeFileSync(sampleFile, "hello\n");
      const account = { id: "alsaboor1-pro", profile: "pro", user_index: 2 };
      const wizBase = {
        snlm0e: "tok",
        cfb2h: "boq_1",
        fdrfje: "1",
        hl: "en",
        uploadUrl: "https://push.clients6.google.com/upload/",
        userIndex: 2,
        fetchedAtMs: Date.now(),
      };

      // 1. Real Google behaviour: finalize returns HTTP 200 + `content-type: text/html`
      //    with a bare /contrib_service/... path. This must succeed, not throw.
      let finalizeCalls = 0;
      const okClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("push.clients6.google.com/upload/")) {
            const hdrs = new Headers(init?.headers);
            if (hdrs.get("x-goog-upload-command") === "start, upload, finalize") {
              return new Response("", { status: 400 });
            }
            if (hdrs.get("x-goog-upload-command") === "start") {
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/sess-html" },
              });
            }
            finalizeCalls += 1;
            return new Response("/contrib_service/ttl_1d/hs3vuxcx3nbm3nte55x7prfaoetbtf1798", {
              status: 200,
              headers: { "content-type": "text/html; charset=UTF-8" },
            });
          }
          if (url.includes("ProcessFile")) {
            return new Response(
              `)]}'\n\n[["wrb.fr","ProcessFile","[null,null,null,[\\"file_id_html_ok\\"]]",null,null,null,"generic"]]`,
              { status: 200 },
            );
          }
          return new Response("", { status: 200 });
        },
      });
      okClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const okUpload = await uploadPath({
        client: okClient,
        bootstrap: new BootstrapCache(okClient),
        wiz: wizBase,
        account,
        modelHeaderJson: "[]",
        filePath: sampleFile,
      });
      expect(okUpload.fileId).toBe("file_id_html_ok");
      expect(okUpload.url.startsWith("/contrib_service/")).toBe(true);
      expect(finalizeCalls).toBe(1);
      // No cookie rotation / WIZ refresh collapse on a healthy upload.
      expect(isUploadAuthError(new Error("HTTP 200"))).toBe(false);

      // 2. Genuine auth/HTML response still raises an auth error.
      const authClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("RotateCookies")) return new Response("[]", { status: 200 });
          if (url.includes("/u/2/app")) return new Response(wizHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload/")) {
            const hdrs = new Headers(init?.headers);
            if (hdrs.get("x-goog-upload-command") === "start") {
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/sess-auth" },
              });
            }
            return new Response("<html><body>Sign in</body></html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }
          return new Response("", { status: 200 });
        },
      });
      authClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      let authErr: unknown;
      try {
        await uploadPath({
          client: authClient,
          bootstrap: new BootstrapCache(authClient),
          wiz: wizBase,
          account,
          modelHeaderJson: "[]",
          filePath: sampleFile,
        });
      } catch (e) {
        authErr = e;
      }
      expect(authErr).toBeDefined();
      expect(isUploadAuthError(authErr)).toBe(true);

      // 3. Transient 503 retries on the same account and succeeds without flagging auth.
      let transientCalls = 0;
      const transientClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string, init?: RequestInit) => {
          if (url.includes("push.clients6.google.com/upload/")) {
            const hdrs = new Headers(init?.headers);
            if (hdrs.get("x-goog-upload-command") === "start, upload, finalize") {
              return new Response("", { status: 400 });
            }
            if (hdrs.get("x-goog-upload-command") === "start") {
              transientCalls += 1;
              if (transientCalls === 1) return new Response("busy", { status: 503 });
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/sess-t" },
              });
            }
            return new Response("/contrib_service/ttl_1d/retried_path", {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          }
          if (url.includes("ProcessFile")) {
            return new Response(
              `)]}'\n\n[["wrb.fr","ProcessFile","[null,null,null,[\\"file_id_retried\\"]]",null,null,null,"generic"]]`,
              { status: 200 },
            );
          }
          return new Response("", { status: 200 });
        },
      });
      transientClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const retried = await uploadPath({
        client: transientClient,
        bootstrap: new BootstrapCache(transientClient),
        wiz: wizBase,
        account,
        modelHeaderJson: "[]",
        filePath: sampleFile,
      });
      expect(retried.fileId).toBe("file_id_retried");
      expect(transientCalls).toBe(2);
      expect(isUploadTransientError(new Error("attachment upload start HTTP 503: busy"))).toBe(true);
      expect(isUploadTransientError(new Error("HTTP 502"))).toBe(true);
      expect(isUploadTransientError(new Error("HTTP 429"))).toBe(true);
      // Auth and timeout are never classed as transient (no pointless retries).
      expect(isUploadTransientError(new Error("HTTP 403"))).toBe(false);
      expect(isUploadTransientError(new Error("attachment upload timed out after 120000ms"))).toBe(false);

      // 4. isUploadPathBody rejects HTML/whitespace and accepts real paths.
      expect(isUploadPathBody("/contrib_service/ttl_1d/abc_AaNgV3i2YnZ7beKj80n-N76eZtBJT5rQBNXvhanCQ-_ph8vu_TS1FfniR3Hg")).toBe(true);
      expect(isUploadPathBody("  /contrib_service/x  ")).toBe(true);
      expect(isUploadPathBody("<!doctype html><html></html>")).toBe(false);
      expect(isUploadPathBody("<html><body>Sign in</body></html>")).toBe(false);
      expect(isUploadPathBody("/contrib_service/a b")).toBe(false);
      expect(isUploadPathBody("")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Pool diagnostics: explainNoCandidates distinguishes cooled-down vs unsupported model vs unconfigured tier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-pool-diag-"));
    try {
      const cfg = defaultConfig();
      const httpClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async () => new Response("", { status: 200 }),
      });
      const bootstrap = new BootstrapCache(httpClient);
      const accounts = defaultAccounts().accounts;
      const neonSpec = resolveModelSpec("gemini-neon-high-pool");

      // 1. No accounts configured at all for the tier.
      const emptyPool = new GeminiHttpPool([], httpClient, bootstrap, cfg.gemini_http);
      expect(emptyPool.selectCandidates(neonSpec)).toHaveLength(0);
      expect(emptyPool.explainNoCandidates(neonSpec)).toContain("accounts are configured");
      expect(emptyPool.explainNoCandidates(neonSpec)).toContain("0 account(s) loaded");

      // 2. Tier exists but no account lists the requested account model.
      const wrongModelPool = new GeminiHttpPool(
        [{ id: "only-free", profile: "free", user_index: 0, tier: "free", models: ["gemini-helium"], priority: 1 } as any],
        httpClient,
        bootstrap,
        cfg.gemini_http,
      );
      expect(wrongModelPool.explainNoCandidates(neonSpec)).toContain("No \"pro\" accounts are configured");

      // 3. Tier exists, model supported, but every account is cooling down.
      const cooledPool = new GeminiHttpPool(accounts, httpClient, bootstrap, cfg.gemini_http);
      for (const a of accounts.filter((x) => x.tier === "pro")) {
        cooledPool.markRateLimited(a.id, new Date(Date.now() + 20 * 60 * 1000).toISOString());
      }
      expect(cooledPool.selectCandidates(neonSpec)).toHaveLength(0);
      const cooledMsg = cooledPool.explainNoCandidates(neonSpec);
      expect(cooledMsg).toContain("All 3 \"pro\" account(s) are cooling down");
      expect(cooledMsg).toContain("rate_limit");
      expect(cooledMsg).toMatch(/in \d+m/);

      // 4. Unknown pinned account is named explicitly.
      const pinnedMsg = cooledPool.explainNoCandidates({ ...neonSpec, pinnedAccountId: "ghost" } as any);
      expect(pinnedMsg).toContain("ghost");
      expect(pinnedMsg).toContain("not configured");

      // 5. Healthy pool still explains the generic fallback (defensive branch).
      const healthyPool = new GeminiHttpPool(accounts, httpClient, bootstrap, cfg.gemini_http);
      expect(healthyPool.selectCandidates(neonSpec).length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2 Track 1: BotGuardSolver timeout/abort safety, FNL retry+shutdown, API key override, no raw key literal, dispose", async () => {
    // 1. Source file must not contain a raw Google API key literal (secret scanner guardrail),
    // and must keep `resources: "usable"` (required by the BotGuard VM or snapshot returns FNL82,...).
    const botguardSrc = readFileSync(join(process.cwd(), "src/gemini-http/botguard.ts"), "utf8");
    expect(botguardSrc).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
    expect(botguardSrc).toContain('resources: "usable"');

    // Helper: valid parseChallengeData wire format (unscrambled array shape accepted by bgutils-js).
    const makeChallengeResponse = () =>
      new Response(
        JSON.stringify([
          [
            "msg-1",
            ["/* inline interpreter */"],
            null,
            "hash-1",
            "prog-payload",
            "bgGlobal",
            null,
            null,
          ],
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // 2. Timeout / abort safety: hung fetch times out cleanly and does NOT deadlock the queue mutex.
    let fetchAttempt = 0;
    let shutdownCalls = 0;
    let createCalls = 0;
    const timeoutSolver = new BotGuardSolver({
      retryDelayMs: 10,
      fetchImpl: async (_url, init) => {
        fetchAttempt += 1;
        if (fetchAttempt <= 2) {
          // Hang until signal aborts.
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), {
              once: true,
            });
          });
        }
        return makeChallengeResponse();
      },
      createClient: async () => {
        createCalls += 1;
        return {
          snapshot: async () => "V".repeat(140),
          shutdown: async () => {
            shutdownCalls += 1;
          },
        };
      },
    });
    try {
      await expect(timeoutSolver.getToken(40)).rejects.toThrow(/timed out/i);
      // Queue mutex must be released: next call succeeds immediately.
      const okToken = await timeoutSolver.getToken(1_000);
      expect(okToken.response.length).toBe(140);
      expect(okToken.salt).toMatch(/^[0-9a-f]{32}$/);
      expect(createCalls).toBe(1);

      // Pre-aborted signal rejects immediately without calling fetch again.
      const prevFetch = fetchAttempt;
      const ac = new AbortController();
      ac.abort(new Error("caller cancelled"));
      await expect(timeoutSolver.getToken(1_000, ac.signal)).rejects.toThrow(/caller cancelled/);
      expect(fetchAttempt).toBe(prevFetch);
    } finally {
      await timeoutSolver.dispose();
    }
    expect(shutdownCalls).toBe(1);

    // 3. FNL / short token triggers client.shutdown() before retry and succeeds on attempt 2.
    let fnlShutdowns = 0;
    let snapshotCount = 0;
    const fnlSolver = new BotGuardSolver({
      retryDelayMs: 5,
      fetchImpl: async () => makeChallengeResponse(),
      createClient: async () => ({
        snapshot: async () => {
          snapshotCount += 1;
          return snapshotCount === 1 ? "FNL_invalid_short" : "G".repeat(150);
        },
        shutdown: async () => {
          fnlShutdowns += 1;
        },
      }),
    });
    try {
      const token = await fnlSolver.getToken(1_000);
      expect(token.response).toBe("G".repeat(150));
      expect(snapshotCount).toBe(2);
      expect(fnlShutdowns).toBe(1);
    } finally {
      await fnlSolver.dispose();
    }
    expect(fnlShutdowns).toBe(2);

    // 4. GEMINI_BOTGUARD_API_KEY env override & explicit apiKey option override.
    const seenKeys: string[] = [];
    const prevEnvKey = process.env.GEMINI_BOTGUARD_API_KEY;
    try {
      process.env.GEMINI_BOTGUARD_API_KEY = "  env-override-key-123  ";
      const envSolver = new BotGuardSolver({
        retryDelayMs: 5,
        fetchImpl: async (_url, init) => {
          const h = new Headers(init?.headers);
          seenKeys.push(h.get("X-Goog-Api-Key") ?? "");
          return makeChallengeResponse();
        },
        createClient: async () => ({
          snapshot: async () => "K".repeat(120),
          shutdown: async () => {},
        }),
      });
      await envSolver.getToken(1_000);
      await envSolver.dispose();

      const explicitSolver = new BotGuardSolver({
        apiKey: "explicit-key-456",
        retryDelayMs: 5,
        fetchImpl: async (_url, init) => {
          const h = new Headers(init?.headers);
          seenKeys.push(h.get("X-Goog-Api-Key") ?? "");
          return makeChallengeResponse();
        },
        createClient: async () => ({
          snapshot: async () => "E".repeat(120),
          shutdown: async () => {},
        }),
      });
      await explicitSolver.getToken(1_000);
      await explicitSolver.dispose();
    } finally {
      if (prevEnvKey === undefined) delete process.env.GEMINI_BOTGUARD_API_KEY;
      else process.env.GEMINI_BOTGUARD_API_KEY = prevEnvKey;
    }
    expect(seenKeys).toEqual(["env-override-key-123", "explicit-key-456"]);
  });

  test("Wave 2 Track 1: BootstrapCache Ardia re-import verifies before persisting, restores jar on failure, respects ardiaProfile & cooldown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-ardia-bootstrap-"));
    try {
      const validHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_fresh","cfb2h":"boq_test","FdrFJe":"-111","TuX5cc":"en"};</script></html>`;
      const signInHtml = `<html><title>Sign in - Google Accounts</title></html>`;

      // Case A: Failed verification restores previous jar in memory and does NOT clobber disk file.
      const originalCookies = [{ name: "__Secure-1PSID", value: "orig-cookie", domain: ".google.com", path: "/" }];
      const badFreshCookies = [{ name: "__Secure-1PSID", value: "bad-ardia-cookie", domain: ".google.com", path: "/" }];
      let ardiaCallsA = 0;
      const clientA = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async () => new Response(signInHtml, { status: 200 }),
      });
      clientA.setProfileCookies("default", originalCookies, true);
      const bootstrapA = new BootstrapCache(clientA, 60_000, {
        ardiaProfile: "default",
        exportArdiaCookies: async () => {
          ardiaCallsA += 1;
          return badFreshCookies;
        },
      });
      await expect(bootstrapA.get({ id: "acc-a", profile: "default", user_index: 0 })).rejects.toThrow(/session expired/i);
      expect(ardiaCallsA).toBe(1);
      // Previous jar restored in memory and disk file untouched.
      expect(clientA.loadProfileCookies("default")[0]?.value).toBe("orig-cookie");
      const onDiskA = JSON.parse(readFileSync(clientA.cookieFilePath("default"), "utf8"));
      expect(onDiskA.cookies[0]?.value).toBe("orig-cookie");

      // Cooldown prevents immediate second Ardia import on the same profile.
      await expect(bootstrapA.get({ id: "acc-a", profile: "default", user_index: 0 })).rejects.toThrow(/session expired/i);
      expect(ardiaCallsA).toBe(1);

      // Case B: ardiaProfile scoping skips unrelated profiles.
      let ardiaCallsB = 0;
      const clientB = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async () => new Response(signInHtml, { status: 200 }),
      });
      clientB.setProfileCookies("work", originalCookies, false);
      const bootstrapB = new BootstrapCache(clientB, 60_000, {
        ardiaProfile: "default",
        exportArdiaCookies: async () => {
          ardiaCallsB += 1;
          return [{ name: "__Secure-1PSID", value: "fresh-cookie", domain: ".google.com", path: "/" }];
        },
      });
      await expect(bootstrapB.get({ id: "acc-b", profile: "work", user_index: 0 })).rejects.toThrow(/session expired/i);
      expect(ardiaCallsB).toBe(0);

      // Case C: Successful verification persists fresh cookies to disk and returns parsed WIZ_global_data.
      const goodFreshCookies = [{ name: "__Secure-1PSID", value: "verified-ardia-cookie", domain: ".google.com", path: "/" }];
      const clientC = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (_url, init) => {
          const cookie = new Headers(init?.headers).get("Cookie") ?? "";
          if (cookie.includes("verified-ardia-cookie")) {
            return new Response(validHtml, { status: 200 });
          }
          return new Response(signInHtml, { status: 200 });
        },
      });
      clientC.setProfileCookies("default", originalCookies, true);
      const bootstrapC = new BootstrapCache(clientC, 60_000, {
        ardiaProfile: "default",
        exportArdiaCookies: async () => goodFreshCookies,
      });
      const wiz = await bootstrapC.get({ id: "acc-c", profile: "default", user_index: 0 });
      expect(wiz.snlm0e).toBe("AJ_fresh");
      const onDiskC = JSON.parse(readFileSync(clientC.cookieFilePath("default"), "utf8"));
      expect(onDiskC.cookies[0]?.value).toBe("verified-ardia-cookie");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2 Track 1: Visual relay cleans queued images on failure, returns cancelled on abort, and marks auth failure on relay upload 401", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-relay-w2-"));
    try {
      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const accounts = defaultAccounts().accounts;
      const appHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_relay","cfb2h":"boq_test","FdrFJe":"-222","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/"};</script></html>`;

      const makeChannelFrame = (cid: string, text: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, "r_1"];
        const candidate = new Array(38).fill(null);
        candidate[0] = "rc_1";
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

      // Case 1: Non-abort round-1 failure drains and unlinks queued tool images.
      const img1 = join(dir, "leak-check-1.png");
      writeFileSync(img1, Buffer.from("PNG1"));
      const failClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("processSession")) return new Response("server boom", { status: 500 });
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      failClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const failBootstrap = new BootstrapCache(failClient);
      const failPool = new GeminiHttpPool(accounts, failClient, failBootstrap, cfg.gemini_http);
      const failDriver = new GeminiHttpDriver(failClient, failBootstrap, failPool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });
      const failSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
      failSession.queueToolImage(img1, "screenshot", "hash-1");
      const failRes = await failDriver.runTurn({
        session: failSession,
        promptText: "hi",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(failRes.status).toBe("error");
      expect(existsSync(img1)).toBe(false);
      expect(failSession.drainToolImages()).toHaveLength(0);

      // Case 2: Abort during relay upload returns status: "cancelled" (never "ok") and unlinks temp file.
      const img2 = join(dir, "abort-relay.png");
      writeFileSync(img2, Buffer.from("PNG2"));
      const ac = new AbortController();
      let round1Streamed = false;
      const abortClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url, init) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload")) {
            ac.abort(new Error("user cancelled relay"));
            throw new Error("user cancelled relay");
          }
          if (url.includes("processSession") && url.includes("CVER=22")) {
            return new Response(`[["c","sid_abort"]]`, {
              status: 200,
              headers: { "x-http-session-id": "gsid_abort" },
            });
          }
          if (url.includes("processSession") && init?.method === "POST") {
            return new Response("", { status: 200 });
          }
          if (url.includes("processSession")) {
            if (!round1Streamed) {
              round1Streamed = true;
              return new Response(makeChannelFrame("c_relay_abort", "Done round 1"), { status: 200 });
            }
            return new Response("", { status: 200 });
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      abortClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const abortBootstrap = new BootstrapCache(abortClient);
      const abortPool = new GeminiHttpPool(accounts, abortClient, abortBootstrap, cfg.gemini_http);
      const abortDriver = new GeminiHttpDriver(abortClient, abortBootstrap, abortPool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });
      const abortSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
      abortSession.queueToolImage(img2, "screenshot", "hash-2");
      const abortRes = await abortDriver.runTurn({
        session: abortSession,
        promptText: "inspect",
        onChunk: () => {},
        onNotice: () => {},
        signal: ac.signal,
      });
      expect(abortRes.status).toBe("cancelled");
      expect(existsSync(img2)).toBe(false);

      // Case 3: Relay upload auth error (401/403) marks account auth-failed and returns status: "error".
      const img3 = join(dir, "auth-relay.png");
      writeFileSync(img3, Buffer.from("PNG3"));
      let authRound1Done = false;
      const authClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url, init) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload")) {
            return new Response("Unauthorized", { status: 401 });
          }
          if (url.includes("processSession") && url.includes("CVER=22")) {
            return new Response(`[["c","sid_auth"]]`, {
              status: 200,
              headers: { "x-http-session-id": "gsid_auth" },
            });
          }
          if (url.includes("processSession") && init?.method === "POST") {
            return new Response("", { status: 200 });
          }
          if (url.includes("processSession")) {
            if (!authRound1Done) {
              authRound1Done = true;
              return new Response(makeChannelFrame("c_relay_auth", "Round 1 ok"), { status: 200 });
            }
            return new Response("", { status: 200 });
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      authClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const authBootstrap = new BootstrapCache(authClient);
      const authPool = new GeminiHttpPool([accounts[0]!], authClient, authBootstrap, cfg.gemini_http);
      const authDriver = new GeminiHttpDriver(authClient, authBootstrap, authPool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });
      const authSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
      authSession.queueToolImage(img3, "screenshot", "hash-3");
      const authRes = await authDriver.runTurn({
        session: authSession,
        promptText: "inspect",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(authRes.status).toBe("error");
      expect(authPool.isCooledDown(authRes.accountId)).toBe(true);
      expect(existsSync(img3)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2 Track 1: Weekly quota cooldown preserved on 429, BotGuard failure does not rotate pool, and uploadFile detects HTTP 200 Sign-In redirect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w2-p2-"));
    try {
      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const accounts = defaultAccounts().accounts;
      const appHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_w2","cfb2h":"boq_test","FdrFJe":"-333","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/"};</script></html>`;

      // 1. Weekly quota cooldown preservation on HTTP 429:
      //    5h resets in 2 hours (20% remaining), weekly resets in 5 days (0% remaining).
      const nowSec = Math.floor(Date.now() / 1000);
      const fiveHourResetSec = nowSec + 2 * 3600;
      const weeklyResetSec = nowSec + 5 * 24 * 3600;
      const jSf9QcWeeklyInner = JSON.stringify([
        2,
        [
          [480, 0.8, 1, [[fiveHourResetSec, 0]], null, null, 2400],
          [0, 1.0, 2, [[weeklyResetSec, 0]], null, null, 48384],
        ],
        true,
      ]);
      const jSf9QcResp = `)]}'\n\n123\n${JSON.stringify([["wrb.fr", "jSf9Qc", jSf9QcWeeklyInner, null, null, null, "generic"]])}\n`;

      const rlClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("rpcids=jSf9Qc")) return new Response(jSf9QcResp, { status: 200 });
          if (url.includes("processSession")) return new Response("Rate limited", { status: 429 });
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      rlClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const rlBootstrap = new BootstrapCache(rlClient);
      const rlPool = new GeminiHttpPool(accounts, rlClient, rlBootstrap, cfg.gemini_http);
      const rlDriver = new GeminiHttpDriver(rlClient, rlBootstrap, rlPool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });
      const rlSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
      const rlRes = await rlDriver.runTurn({
        session: rlSession,
        promptText: "hello",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(rlRes.status).toBe("rate_limited");
      const cooldownUntil = rlPool.getCooldownUntil(rlRes.accountId);
      expect(cooldownUntil).not.toBeNull();
      // Must be ~5 days in the future (weekly reset), NOT overwritten by the 2-hour 5h reset or 30m fallback.
      expect(cooldownUntil!).toBeGreaterThan(Date.now() + 4 * 24 * 3600 * 1000);

      // 2. BotGuard failure populates non-empty text and does NOT rotate across pooled accounts.
      let bgCalls = 0;
      const bgClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      bgClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const bgBootstrap = new BootstrapCache(bgClient);
      const bgPool = new GeminiHttpPool(accounts, bgClient, bgBootstrap, cfg.gemini_http);
      const bgDriver = new GeminiHttpDriver(bgClient, bgBootstrap, bgPool, cfg, undefined, {
        botGuardSolver: {
          getToken: async () => {
            bgCalls += 1;
            throw new Error("WAA unreachable");
          },
        },
      });
      const bgSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      const bgRes = await bgDriver.runTurn({
        session: bgSession,
        promptText: "hello",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });
      expect(bgRes.status).toBe("error");
      expect(bgRes.text).toContain("BotGuard token generation failed");
      expect(bgRes.text).toContain("WAA unreachable");
      expect(bgCalls).toBe(1);

      // 3. uploadFile() start step detects HTTP 200 Sign-In redirect, triggers auth refresh, and retries.
      const sampleFile = join(dir, "sample.txt");
      writeFileSync(sampleFile, "hello upload");
      let startCalls = 0;
      let rotateCalls = 0;
      const upClient = new GeminiHttpClient({
        cookiesDir: dir,
        cookieRotationMode: "active",
        fetchImpl: async (url, init) => {
          if (url.includes("RotateCookies")) {
            rotateCalls += 1;
            return new Response(")]}'\n[]", { status: 200 });
          }
          if (url.includes("/app")) {
            return new Response(appHtml, { status: 200 });
          }
          if (url.includes("session-ok")) {
            return new Response("/contrib_service/ttl_1d/uploaded_ok", { status: 200 });
          }
          if (url.includes("push.clients6.google.com/upload")) {
            const cmd = new Headers(init?.headers).get("x-goog-upload-command");
            if (cmd === "start, upload, finalize") {
              return new Response("", { status: 400 });
            }
            startCalls += 1;
            if (startCalls === 1) {
              // HTTP 200 Sign-In HTML page without x-goog-upload-url.
              return new Response("<html><title>Sign in - Google Accounts</title></html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              });
            }
            return new Response("", {
              status: 200,
              headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-ok" },
            });
          }
          if (url.includes("ProcessFile")) {
            return new Response(
              `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_after_signin"]]), null, null, null, "generic"]])}`,
              { status: 200 },
            );
          }
          return new Response("", { status: 200 });
        },
      });
      upClient.setProfileCookies("default", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const upBootstrap = new BootstrapCache(upClient);
      const uploaded = await uploadPath({
        client: upClient,
        bootstrap: upBootstrap,
        wiz: {
          snlm0e: "AJ_w2",
          cfb2h: "boq_test",
          fdrfje: "-333",
          hl: "en",
          uploadUrl: "https://push.clients6.google.com/upload/",
          userIndex: 0,
          fetchedAtMs: Date.now(),
        },
        account: { id: "jio-pro", profile: "default", user_index: 0 },
        modelHeaderJson: "[]",
        filePath: sampleFile,
      });
      expect(uploaded.fileId).toBe("att_after_signin");
      expect(startCalls).toBe(2);
      expect(rotateCalls).toBeGreaterThanOrEqual(1);
      expect(isUploadAuthError(new Error("attachment upload start auth/HTML response (HTTP 200): <title>Sign in"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3 Track 1: Ardia Set-Cookie guard, visual relay non-rotation, and relay BotGuard abort submittedToGemini", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w3-t1-"));
    try {
      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const accounts = defaultAccounts().accounts;
      const appHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_w3","cfb2h":"boq_test","FdrFJe":"-444","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/"};</script></html>`;

      const makeChannelFrame = (cid: string, text: string) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, "r_1"];
        const candidate = new Array(38).fill(null);
        candidate[0] = "rc_1";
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

      // 1. Failed Ardia verification response with Set-Cookie header does NOT overwrite <profile>.json on disk.
      let appAttempt = 0;
      const ardiaClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("RotateCookies")) {
            return new Response(")]}'\n[]", { status: 200 });
          }
          if (url.includes("/app")) {
            appAttempt += 1;
            const headers: Record<string, string> = { "content-type": "text/html" };
            // 3rd /app call is the unverified Ardia probe; Google sends a Set-Cookie on the Sign-In redirect.
            if (appAttempt >= 3) {
              headers["set-cookie"] = "NID=signin_redirect_cookie; Domain=.google.com; Path=/";
            }
            return new Response("<html><title>Sign in - Google Accounts</title></html>", {
              status: 200,
              headers,
            });
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      ardiaClient.saveProfileCookies("default", [
        { name: "__Secure-1PSID", value: "orig_disk_cookie", domain: ".google.com" },
      ]);
      const originalDiskRaw = readFileSync(ardiaClient.cookieFilePath("default"), "utf8");
      const ardiaBootstrap = new BootstrapCache(ardiaClient, 15 * 60 * 1000, {
        ardiaProfile: "default",
        exportArdiaCookies: async () => [
          { name: "__Secure-1PSID", value: "unverified_ardia_cookie", domain: ".google.com" },
        ],
      });
      await expect(
        ardiaBootstrap.get({ id: "acc-ardia", profile: "default", user_index: 0 }),
      ).rejects.toThrow(/session expired/i);
      expect(appAttempt).toBe(3);
      // Disk file must be byte-for-byte untouched (neither unverified Ardia cookie nor redirect Set-Cookie persisted).
      expect(readFileSync(ardiaClient.cookieFilePath("default"), "utf8")).toBe(originalDiskRaw);
      // In-memory jar must also be restored to original cookies.
      const memCookies = ardiaClient.loadProfileCookies("default");
      expect(memCookies.map((c) => `${c.name}=${c.value}`)).toEqual(["__Secure-1PSID=orig_disk_cookie"]);

      // 2. Visual relay upload 401 on a multi-account pool marks the account auth-failed
      //    and does NOT rotate/replay Round 1 on the second account.
      const imgRelay = join(dir, "w3-relay-401.png");
      writeFileSync(imgRelay, Buffer.from("PNG_W3_401"));
      let sessionInitCalls = 0;
      const sessionInitUsers = new Set<string>();
      let round1Streamed = false;
      const relayNotices: string[] = [];
      const relayClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url, init) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload")) {
            return new Response("Unauthorized", { status: 401 });
          }
          if (url.includes("processSession") && url.includes("CVER=22")) {
            sessionInitCalls += 1;
            const uMatch = url.match(/\/u\/(\d+)\//);
            sessionInitUsers.add(uMatch?.[1] ?? "default");
            return new Response(`[["c","sid_w3_relay"]]`, {
              status: 200,
              headers: { "x-http-session-id": "gsid_w3_relay" },
            });
          }
          if (url.includes("processSession") && init?.method === "POST") {
            return new Response("", { status: 200 });
          }
          if (url.includes("processSession")) {
            if (!round1Streamed) {
              round1Streamed = true;
              return new Response(makeChannelFrame("c_w3_relay_401", "Round 1 streamed"), { status: 200 });
            }
            return new Response("", { status: 200 });
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      for (const acc of accounts) {
        relayClient.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      }
      const relayBootstrap = new BootstrapCache(relayClient);
      const relayPool = new GeminiHttpPool(accounts, relayClient, relayBootstrap, cfg.gemini_http);
      const relayDriver = new GeminiHttpDriver(relayClient, relayBootstrap, relayPool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });
      const relaySession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      relaySession.queueToolImage(imgRelay, "screenshot", "hash-w3-401");
      const relayRes = await relayDriver.runTurn({
        session: relaySession,
        promptText: "inspect multi-account pool",
        onChunk: () => {},
        onNotice: (n) => relayNotices.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });
      expect(relayRes.status).toBe("error");
      expect(relayRes.errorMessage).toMatch(/Tool image relay upload auth failed/i);
      expect(relayRes.submittedToGemini).toBe(true);
      expect(relayPool.isCooledDown(relayRes.accountId)).toBe(true);
      // Relay preopen may open a second handshake on the same account while uploading,
      // but must never rotate to another account on relay upload 401.
      expect(sessionInitUsers.size).toBe(1);
      expect(sessionInitCalls).toBeLessThanOrEqual(2);
      expect(relayNotices.some((title) => /rotating to/i.test(title))).toBe(false);
      expect(existsSync(imgRelay)).toBe(false);

      // 3. Abort during botGuardSolver.getToken() on a relay round returns status: "cancelled" with submittedToGemini: true.
      const imgAbort = join(dir, "w3-relay-bg-abort.png");
      writeFileSync(imgAbort, Buffer.from("PNG_W3_BG_ABORT"));
      const abortCtrl = new AbortController();
      let bgCalls = 0;
      let abortRound1Done = false;
      const abortClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url, init) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("push.clients6.google.com/upload/session-bg-abort")) {
            return new Response("/contrib_service/ttl_1d/uploaded_bg_abort", { status: 200 });
          }
          if (url.includes("push.clients6.google.com/upload")) {
            return new Response("", {
              status: 200,
              headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-bg-abort" },
            });
          }
          if (url.includes("ProcessFile")) {
            return new Response(
              `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_bg_abort"]]), null, null, null, "generic"]])}`,
              { status: 200 },
            );
          }
          if (url.includes("processSession") && url.includes("CVER=22")) {
            return new Response(`[["c","sid_bg_abort"]]`, {
              status: 200,
              headers: { "x-http-session-id": "gsid_bg_abort" },
            });
          }
          if (url.includes("processSession") && init?.method === "POST") {
            return new Response("", { status: 200 });
          }
          if (url.includes("processSession")) {
            if (!abortRound1Done) {
              abortRound1Done = true;
              return new Response(makeChannelFrame("c_w3_bg_abort", "Round 1 done"), { status: 200 });
            }
            return new Response("", { status: 200 });
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      abortClient.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const abortBootstrap = new BootstrapCache(abortClient);
      const abortPool = new GeminiHttpPool([accounts[0]!], abortClient, abortBootstrap, cfg.gemini_http);
      const abortDriver = new GeminiHttpDriver(abortClient, abortBootstrap, abortPool, cfg, undefined, {
        botGuardSolver: {
          getToken: async (_timeoutMs?: number, signal?: AbortSignal) => {
            bgCalls += 1;
            if (bgCalls === 1) {
              return { response: "bg-round-1", salt: "salt-round-1" };
            }
            abortCtrl.abort();
            throw signal?.reason ?? new Error("aborted during relay botguard");
          },
        },
      });
      const abortSession = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
      abortSession.queueToolImage(imgAbort, "screenshot", "hash-w3-bg-abort");
      const abortRes = await abortDriver.runTurn({
        session: abortSession,
        promptText: "inspect with botguard abort on relay",
        onChunk: () => {},
        onNotice: () => {},
        signal: abortCtrl.signal,
      });
      expect(bgCalls).toBe(2);
      expect(abortRes.status).toBe("cancelled");
      expect(abortRes.submittedToGemini).toBe(true);
      expect(existsSync(imgAbort)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cookie rotation safety: passive default avoids RotateCookies, active mode enforces lock/recency/fingerprint dedup, and core auth cookies are never evicted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-rotate-safety-"));
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    try {
      // 1. Default config uses passive cookie_rotation_mode so browser-shared sessions (Ardia) are never rotated behind the browser's back.
      const cfg = defaultConfig("sec");
      expect(cfg.gemini_http.cookie_rotation_mode).toBe("passive");

      let networkRotateHits = 0;
      const passiveClient = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url: string) => {
          if (url.includes("RotateCookies")) networkRotateHits += 1;
          return new Response("[]", { status: 200 });
        },
      });
      passiveClient.saveProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "psid-shared-1", domain: ".google.com" },
        { name: "__Secure-1PSIDTS", value: "ts-v1", domain: ".google.com" },
        { name: "SAPISID", value: "sapi-1", domain: ".google.com" },
      ]);

      // startKeepalive in passive mode schedules zero timers and sends zero RotateCookies requests.
      const scheduledPassive: number[] = [];
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
        scheduledPassive.push(ms ?? 0);
        return { unref: () => {} } as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;
      passiveClient.startKeepalive(["pro"], 600);
      expect(scheduledPassive.length).toBe(0);

      // Restore timers before async checks.
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;

      const passiveRes1 = await passiveClient.rotateCookies("pro");
      expect(passiveRes1.ok).toBe(true);
      expect(passiveRes1.skipped).toBe("passive_mode");
      expect(networkRotateHits).toBe(0);

      // When disk is refreshed externally (e.g. Ardia import-cookies), passive rotateCookies reloads fresh cookies from disk.
      await new Promise((r) => origSetTimeout(r, 15));
      const externalWriter = new GeminiHttpClient({ cookiesDir: dir });
      externalWriter.saveProfileCookies("pro", [
        { name: "__Secure-1PSID", value: "psid-shared-1", domain: ".google.com" },
        { name: "__Secure-1PSIDTS", value: "ts-v2-from-ardia", domain: ".google.com" },
        { name: "SAPISID", value: "sapi-1", domain: ".google.com" },
      ]);
      const passiveRes2 = await passiveClient.rotateCookies("pro");
      expect(passiveRes2.skipped).toBe("passive_mode_reloaded");
      expect(
        passiveClient.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSIDTS")?.value,
      ).toBe("ts-v2-from-ardia");
      expect(networkRotateHits).toBe(0);

      // 2. Core auth cookies are never evicted by empty/expired Set-Cookie headers.
      passiveClient.mergeSetCookies(
        "pro",
        [
          "__Secure-1PSID=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=.google.com; Path=/",
          "SAPISID=; Max-Age=0; Domain=.google.com; Path=/",
          "NID=; Max-Age=0; Domain=.google.com; Path=/",
        ],
        "gemini.google.com",
      );
      expect(passiveClient.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSID")?.value).toBe("psid-shared-1");
      expect(passiveClient.loadProfileCookies("pro").find((c) => c.name === "SAPISID")?.value).toBe("sapi-1");

      // 3. Active mode enforces cross-process recency guard + lockfile guard + session-fingerprint dedup.
      let activeRotateHits = 0;
      let sharedClock = 1_700_000_000_000;
      const activeFetch = async (url: string) => {
        if (url.includes("RotateCookiesPage")) {
          return new Response(`<script>init('-1', 658, 0, 0, 600)</script>`, { status: 200 });
        }
        if (url.includes("RotateCookies")) {
          activeRotateHits += 1;
          return new Response(`)]}'\n[["identity.hfcr", 600]]`, {
            status: 200,
            headers: { "set-cookie": `__Secure-1PSIDTS=ts-rot-${activeRotateHits}; Domain=.google.com; Path=/; Secure` },
          });
        }
        return new Response("", { status: 200 });
      };
      const peerA = new GeminiHttpClient({
        cookiesDir: dir,
        cookieRotationMode: "active",
        nowImpl: () => sharedClock,
        fetchImpl: activeFetch,
      });
      const peerB = new GeminiHttpClient({
        cookiesDir: dir,
        cookieRotationMode: "active",
        nowImpl: () => sharedClock,
        fetchImpl: activeFetch,
      });

      const rotA = await peerA.rotateCookies("pro", { minIntervalSec: 600 });
      expect(rotA.ok).toBe(true);
      expect(rotA.skipped).toBeUndefined();
      expect(activeRotateHits).toBe(1);

      // Peer B sees lastRotatedAt on disk within cooldown and skips network RotateCookies while loading peer A's fresh token.
      sharedClock += 120_000;
      const rotB = await peerB.rotateCookies("pro", { minIntervalSec: 600 });
      expect(rotB.ok).toBe(true);
      expect(rotB.skipped).toBe("recently_rotated");
      expect(activeRotateHits).toBe(1);
      expect(peerB.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("ts-rot-1");

      // Active lockfile held by another process skips network RotateCookies cleanly.
      sharedClock += 600_000;
      const lockFile = join(dir, ".pro.rotate.lock");
      writeFileSync(lockFile, `${process.pid}:0\n`);
      const rotLocked = await peerB.rotateCookies("pro", { minIntervalSec: 600 });
      expect(rotLocked.skipped).toBe("locked_by_peer");
      expect(activeRotateHits).toBe(1);
      rmSync(lockFile, { force: true });

      // Session-fingerprint dedup: two profiles sharing the same __Secure-1PSID only rotate once per keepalive tick.
      peerA.saveProfileCookies("free", [
        { name: "__Secure-1PSID", value: "psid-shared-1", domain: ".google.com" },
        { name: "SAPISID", value: "sapi-1", domain: ".google.com" },
      ]);
      const scheduledActive: Array<{ fn: () => void; ms: number }> = [];
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) => {
        scheduledActive.push({ fn, ms: ms ?? 0 });
        return { unref: () => {} } as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;

      peerA.startKeepalive(["pro", "free"], 600);
      expect(scheduledActive.length).toBe(1);
      scheduledActive.shift()!.fn();
      await new Promise((r) => origSetTimeout(r, 20));
      expect(activeRotateHits).toBe(2); // Only ONE of ["pro", "free"] rotated because they share __Secure-1PSID!
      peerA.dispose();
    } finally {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 4 Track 1: non-rotation after output/follow-up, isolated Ardia cookiesOverride, stale lastRotatedAt clear, redirect Set-Cookie host, relay 1061/auth cursor, and channel.open abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-w4-t1-"));
    try {
      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const accounts = defaultAccounts().accounts;
      const appHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_w4","cfb2h":"boq_test","FdrFJe":"-555","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/"};</script></html>`;

      const makeChannelFrame = (cid: string, rid: string, rcid: string, text: string, opts?: { actionCard?: boolean }) => {
        const payload = new Array(43).fill(null);
        payload[1] = [cid, rid];
        const candidate = new Array(38).fill(null);
        candidate[0] = rcid;
        candidate[1] = [opts?.actionCard ? "http://googleusercontent.com/action_card_content/w4-card-1" : text];
        candidate[8] = [2];
        payload[4] = [candidate];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
        const f1 = JSON.stringify([[1, msg]]);
        const f2 = JSON.stringify([[2, ["close"]]]);
        return `${f1.length}\n${f1}${f2.length}\n${f2}`;
      };

      const makeBardErrorFrame = (code: number) => {
        const f1 = JSON.stringify([[1, { __sm__: { status: [[[13, "rejected", [[null, [code]]]]]] } }]]);
        return `${f1.length}\n${f1}`;
      };

      // --- Fix 1a & 1b: Never rotate or invoke fallbackDriver after Round 1 emits output or enters follow-up loop ---
      {
        const imgRelay = join(dir, "w4-relay-429.png");
        writeFileSync(imgRelay, Buffer.from("PNG_W4_429"));
        let fallbackCalls = 0;
        const fakeFallback = {
          runTurn: async () => {
            fallbackCalls += 1;
            return {
              text: "fallback",
              accountId: "fallback",
              accountTier: "pro" as const,
              status: "ok" as const,
            };
          },
        };
        let initCalls = 0;
        let round1Done = false;
        const notices: string[] = [];
        const client1a = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("push.clients6.google.com/upload/session-w4-429")) {
              return new Response("/contrib_service/ttl_1d/w4_429", { status: 200 });
            }
            if (url.includes("push.clients6.google.com/upload")) {
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-w4-429" },
              });
            }
            if (url.includes("ProcessFile")) {
              return new Response(
                `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_w4_429"]]), null, null, null, "generic"]])}`,
                { status: 200 },
              );
            }
            if (url.includes("processSession") && url.includes("CVER=22")) {
              initCalls += 1;
              if (initCalls === 2) {
                return new Response("Rate limited", { status: 429 });
              }
              return new Response(`[["c","sid_w4_1a"]]`, {
                status: 200,
                headers: { "x-http-session-id": "gsid_w4_1a" },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              if (!round1Done) {
                round1Done = true;
                return new Response(makeChannelFrame("c_w4_1a", "r_1a", "rc_1a", "Partial Round 1 answer"), {
                  status: 200,
                });
              }
              return new Response("", { status: 200 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          client1a.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrap1a = new BootstrapCache(client1a);
        const pool1a = new GeminiHttpPool(accounts, client1a, bootstrap1a, cfg.gemini_http);
        const driver1a = new GeminiHttpDriver(client1a, bootstrap1a, pool1a, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        (driver1a as unknown as { fallbackDriver: typeof fakeFallback }).fallbackDriver = fakeFallback;
        const session1a = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        session1a.queueToolImage(imgRelay, "screenshot", "hash-w4-429");
        const res1a = await driver1a.runTurn({
          session: session1a,
          promptText: "relay hits 429",
          onChunk: () => {},
          onNotice: (n) => notices.push(typeof n === "string" ? n : n.title),
          signal: new AbortController().signal,
        });
        expect(res1a.status).toBe("rate_limited");
        expect(pool1a.isCooledDown(res1a.accountId)).toBe(true);
        expect(initCalls).toBe(2); // Round 1 + Relay Round on account 1 only; never rotated to account 2.
        expect(fallbackCalls).toBe(0);
        expect(notices.some((t) => /rotating to/i.test(t))).toBe(false);

        // Fix 1b: Auto-confirm follow-up hits schema_drift (even with zero text emitted in Round 1) -> no fallbackDriver, no rotation.
        let initCalls1b = 0;
        let round1bDone = false;
        const client1b = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              initCalls1b += 1;
              return new Response(`[["c","sid_w4_1b_${initCalls1b}"]]`, {
                status: 200,
                headers: { "x-http-session-id": `gsid_w4_1b_${initCalls1b}` },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              if (!round1bDone) {
                round1bDone = true;
                return new Response(
                  makeChannelFrame("c_w4_1b", "r_1b", "rc_1b", "", { actionCard: true }),
                  { status: 200 },
                );
              }
              // Auto-confirm follow-up returns Bard error 1052 -> schema_drift
              return new Response(makeBardErrorFrame(1052), { status: 200 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          client1b.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrap1b = new BootstrapCache(client1b);
        const pool1b = new GeminiHttpPool(accounts, client1b, bootstrap1b, cfg.gemini_http);
        const driver1b = new GeminiHttpDriver(client1b, bootstrap1b, pool1b, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        (driver1b as unknown as { fallbackDriver: typeof fakeFallback }).fallbackDriver = fakeFallback;
        const session1b = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        const chunks1b: string[] = [];
        const res1b = await driver1b.runTurn({
          session: session1b,
          promptText: "auto confirm schema drift",
          onChunk: (d) => chunks1b.push(d),
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(chunks1b.length).toBe(0);
        expect(res1b.status).toBe("schema_drift");
        expect(initCalls1b).toBe(2); // Round 1 + auto-confirm on account 1 only
        expect(fallbackCalls).toBe(0); // Never invoked fallbackDriver after Round 1 completed
      }

      // --- Fix 2: Isolated Ardia cookie verification via cookiesOverride ---
      {
        const seenCookiesDuringProbe: string[] = [];
        let seenAuthHeader = "";
        let jarDuringInFlightProbe: string[] = [];
        let probeAttempt = 0;
        let client2!: GeminiHttpClient;
        client2 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            const hdrs = new Headers(init?.headers);
            if (url.includes("/override-test")) {
              seenAuthHeader = hdrs.get("Authorization") ?? "";
              return new Response("ok", {
                status: 200,
                headers: { "set-cookie": "LEAKED=should_not_persist; Domain=.google.com; Path=/" },
              });
            }
            if (url.includes("/app")) {
              probeAttempt += 1;
              if (probeAttempt <= 2) {
                return new Response("<html><title>Sign in - Google Accounts</title></html>", { status: 200 });
              }
              // 3rd /app call is the Ardia verification probe using cookiesOverride.
              seenCookiesDuringProbe.push(hdrs.get("Cookie") ?? "");
              jarDuringInFlightProbe = client2
                .loadProfileCookies("iso")
                .map((c) => `${c.name}=${c.value}`);
              return new Response(appHtml, {
                status: 200,
                headers: { "set-cookie": "NID=verified_nid; Domain=.google.com; Path=/" },
              });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        client2.saveProfileCookies("iso", [
          { name: "__Secure-1PSID", value: "orig_jar_psid", domain: ".google.com" },
        ]);

        // Direct cookiesOverride test: uses override Cookie + Authorization, never mutates jar or disk.
        const diskBefore = readFileSync(client2.cookieFilePath("iso"), "utf8");
        await client2.request("iso", "https://gemini.google.com/override-test", {
          includeSapisidAuth: true,
          cookiesOverride: [
            { name: "__Secure-1PSID", value: "override_psid", domain: ".google.com" },
            { name: "SAPISID", value: "override_sapisid", domain: ".google.com" },
          ],
        });
        expect(seenAuthHeader).toContain("SAPISIDHASH ");
        expect(readFileSync(client2.cookieFilePath("iso"), "utf8")).toBe(diskBefore);
        expect(client2.loadProfileCookies("iso").some((c) => c.name === "LEAKED")).toBe(false);

        // BootstrapCache Ardia verification: in-flight jar stays untouched, then merges verified Set-Cookie & persists.
        const bootstrap2 = new BootstrapCache(client2, 15 * 60 * 1000, {
          ardiaProfile: "iso",
          exportArdiaCookies: async () => [
            { name: "__Secure-1PSID", value: "fresh_ardia_psid", domain: ".google.com" },
          ],
        });
        const wiz2 = await bootstrap2.get({ id: "acc-iso", profile: "iso", user_index: 0 });
        expect(wiz2.snlm0e).toBe("AJ_w4");
        expect(seenCookiesDuringProbe[0]).toContain("__Secure-1PSID=fresh_ardia_psid");
        expect(jarDuringInFlightProbe).toEqual(["__Secure-1PSID=orig_jar_psid"]);
        const finalCookies = client2.loadProfileCookies("iso");
        expect(finalCookies.find((c) => c.name === "__Secure-1PSID")?.value).toBe("fresh_ardia_psid");
        expect(finalCookies.find((c) => c.name === "NID")?.value).toBe("verified_nid");
      }

      // --- Fix 3: Clear stale lastRotatedAtByProfile on missing disk lastRotatedAt & setProfileCookies ---
      {
        let rotHits = 0;
        const clock = 1_700_000_000_000;
        const client3 = new GeminiHttpClient({
          cookiesDir: dir,
          cookieRotationMode: "active",
          nowImpl: () => clock,
          fetchImpl: async (url) => {
            if (url.includes("RotateCookiesPage")) {
              return new Response(`<script>init('-1', 658, 0, 0, 600)</script>`, { status: 200 });
            }
            if (url.includes("RotateCookies")) {
              rotHits += 1;
              return new Response(`)]}'\n[["identity.hfcr", 600]]`, {
                status: 200,
                headers: { "set-cookie": `__Secure-1PSIDTS=ts-${rotHits}; Domain=.google.com; Path=/; Secure` },
              });
            }
            return new Response("", { status: 200 });
          },
        });
        client3.saveProfileCookies("stale", [
          { name: "__Secure-1PSID", value: "p3", domain: ".google.com" },
          { name: "SAPISID", value: "s3", domain: ".google.com" },
        ]);
        const r1 = await client3.rotateCookies("stale", { minIntervalSec: 600 });
        expect(r1.skipped).toBeUndefined();
        expect(rotHits).toBe(1);

        // Overwrite disk file WITHOUT lastRotatedAt (simulating external import-cookies).
        writeFileSync(
          client3.cookieFilePath("stale"),
          JSON.stringify({
            profile: "stale",
            updatedAt: new Date(clock + 1000).toISOString(),
            cookies: [
              { name: "__Secure-1PSID", value: "p3-new", domain: ".google.com" },
              { name: "SAPISID", value: "s3-new", domain: ".google.com" },
            ],
          }),
        );
        client3.reloadProfileCookiesFromDisk("stale");
        const r2 = await client3.rotateCookies("stale", { minIntervalSec: 600 });
        expect(r2.skipped).toBeUndefined();
        expect(rotHits).toBe(2);

        // setProfileCookies replaces jar and clears lastRotatedAtByProfile so next rotate is not skipped.
        client3.setProfileCookies(
          "stale",
          [
            { name: "__Secure-1PSID", value: "p3-replaced", domain: ".google.com" },
            { name: "SAPISID", value: "s3-replaced", domain: ".google.com" },
          ],
          true,
        );
        const diskPayload = JSON.parse(readFileSync(client3.cookieFilePath("stale"), "utf8")) as {
          lastRotatedAt?: string;
        };
        expect(diskPayload.lastRotatedAt).toBeUndefined();
        const r3 = await client3.rotateCookies("stale", { minIntervalSec: 600 });
        expect(r3.skipped).toBeUndefined();
        expect(rotHits).toBe(3);
      }

      // --- Fix 4: Merge Set-Cookie headers under post-redirect res.url hostname ---
      {
        const client4 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async () => {
            const res = new Response("redirected", {
              status: 200,
              headers: { "set-cookie": "GAPS=1:redirect_token; Path=/; Secure" },
            });
            Object.defineProperty(res, "url", { value: "https://accounts.google.com/CheckCookie" });
            return res;
          },
        });
        client4.setProfileCookies("redir", [{ name: "__Secure-1PSID", value: "v4", domain: ".google.com" }]);
        await client4.request("redir", "https://gemini.google.com/app", { persistCookies: false });
        const gaps = client4.loadProfileCookies("redir").find((c) => c.name === "GAPS");
        expect(gaps?.value).toBe("1:redirect_token");
        expect(gaps?.domain).toBe("accounts.google.com");
      }

      // --- Fix 5: Preserve submittedToGemini + cursor metadata on relay 1061 backoff abort & auth-retry bootstrap error ---
      {
        // 5a: Relay round 1061 backoff abort
        const img1061 = join(dir, "w4-relay-1061.png");
        writeFileSync(img1061, Buffer.from("PNG_W4_1061"));
        const abort1061 = new AbortController();
        let relay1061Round = 0;
        const client5a = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("push.clients6.google.com/upload/session-w4-1061")) {
              return new Response("/contrib_service/ttl_1d/w4_1061", { status: 200 });
            }
            if (url.includes("push.clients6.google.com/upload")) {
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-w4-1061" },
              });
            }
            if (url.includes("ProcessFile")) {
              return new Response(
                `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_w4_1061"]]), null, null, null, "generic"]])}`,
                { status: 200 },
              );
            }
            if (url.includes("processSession") && url.includes("CVER=22")) {
              relay1061Round += 1;
              return new Response(`[["c","sid_w4_5a_${relay1061Round}"]]`, {
                status: 200,
                headers: { "x-http-session-id": `gsid_w4_5a_${relay1061Round}` },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              if (relay1061Round === 1) {
                return new Response(makeChannelFrame("c_w4_1061", "r_1061", "rc_1061", "Round 1 ok"), {
                  status: 200,
                });
              }
              setTimeout(() => abort1061.abort(new Error("user cancelled during 1061 backoff")), 15);
              return new Response(makeBardErrorFrame(1061), { status: 200 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        client5a.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        const bootstrap5a = new BootstrapCache(client5a);
        const pool5a = new GeminiHttpPool([accounts[0]!], client5a, bootstrap5a, cfg.gemini_http);
        const driver5a = new GeminiHttpDriver(client5a, bootstrap5a, pool5a, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
          retry1061DelayMs: 200,
        });
        const session5a = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
        session5a.queueToolImage(img1061, "screenshot", "hash-w4-1061");
        const res5a = await driver5a.runTurn({
          session: session5a,
          promptText: "relay 1061 abort",
          onChunk: () => {},
          onNotice: () => {},
          signal: abort1061.signal,
        });
        expect(res5a.status).toBe("cancelled");
        expect(res5a.submittedToGemini).toBe(true);
        expect(res5a.conversationUrl).toContain("w4_1061");
        expect(res5a.cursorRid).toBe("r_1061");
        expect(res5a.cursorRcid).toBe("rc_1061");

        // 5b: Relay round auth-retry bootstrap error
        const imgAuth = join(dir, "w4-relay-auth.png");
        writeFileSync(imgAuth, Buffer.from("PNG_W4_AUTH"));
        let appCalls5b = 0;
        let sessionInit5b = 0;
        const client5b = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) {
              appCalls5b += 1;
              if (appCalls5b === 1) return new Response(appHtml, { status: 200 });
              return new Response("<html><title>Sign in - Google Accounts</title></html>", { status: 200 });
            }
            if (url.includes("push.clients6.google.com/upload/session-w4-auth")) {
              return new Response("/contrib_service/ttl_1d/w4_auth", { status: 200 });
            }
            if (url.includes("push.clients6.google.com/upload")) {
              return new Response("", {
                status: 200,
                headers: { "x-goog-upload-url": "https://push.clients6.google.com/upload/session-w4-auth" },
              });
            }
            if (url.includes("ProcessFile")) {
              return new Response(
                `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_w4_auth"]]), null, null, null, "generic"]])}`,
                { status: 200 },
              );
            }
            if (url.includes("processSession") && url.includes("CVER=22")) {
              sessionInit5b += 1;
              if (sessionInit5b === 2) {
                return new Response("Unauthorized", { status: 401 });
              }
              return new Response(`[["c","sid_w4_5b"]]`, {
                status: 200,
                headers: { "x-http-session-id": "gsid_w4_5b" },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              return new Response(makeChannelFrame("c_w4_auth", "r_auth", "rc_auth", "Round 1 auth ok"), {
                status: 200,
              });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          client5b.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrap5b = new BootstrapCache(client5b, 15 * 60 * 1000, { ardiaProfile: "" });
        const pool5b = new GeminiHttpPool(accounts, client5b, bootstrap5b, cfg.gemini_http);
        const driver5b = new GeminiHttpDriver(client5b, bootstrap5b, pool5b, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const session5b = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        session5b.queueToolImage(imgAuth, "screenshot", "hash-w4-auth");
        const res5b = await driver5b.runTurn({
          session: session5b,
          promptText: "relay auth bootstrap error",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(res5b.status).toBe("error");
        expect(res5b.submittedToGemini).toBe(true);
        expect(res5b.conversationUrl).toContain("w4_auth");
        expect(res5b.cursorRid).toBe("r_auth");
        expect(res5b.cursorRcid).toBe("rc_auth");
        expect(sessionInit5b).toBe(2); // Did not rotate to second account
      }

      // --- Fix 6: Abort during channel.open(signal) before channel.send() reports submittedToGemini: false ---
      {
        const abortOpen = new AbortController();
        const client6 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              abortOpen.abort(new Error("aborted during channel.open"));
              throw abortOpen.signal.reason;
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        client6.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        const bootstrap6 = new BootstrapCache(client6);
        const pool6 = new GeminiHttpPool([accounts[0]!], client6, bootstrap6, cfg.gemini_http);
        const driver6 = new GeminiHttpDriver(client6, bootstrap6, pool6, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const session6 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-jio", config: cfg });
        const res6 = await driver6.runTurn({
          session: session6,
          promptText: "abort during channel open",
          onChunk: () => {},
          onNotice: () => {},
          signal: abortOpen.signal,
        });
        expect(res6.status).toBe("cancelled");
        expect(res6.submittedToGemini).toBe(false);
      }

      // --- Wave 5 Track 1: Relay 1097 never replays original prompt; relay 429 preserves submittedToGemini/cursor & consumes handoff ---
      {
        const imgW5 = join(dir, "w5-relay.png");
        writeFileSync(imgW5, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
        const appHtmlW5 = appHtml;
        let roundIdx = 0;
        const sentPrompts: string[] = [];
        const clientW5a = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtmlW5, { status: 200 });
            if (url.includes("push.clients6.google.com/upload/")) {
              return new Response("/contrib_service/ttl_1d/w5_relay_img", {
                status: 200,
                headers: { "x-guploader-uploadid": "u-w5-a", "x-goog-upload-url": "https://push.clients6.google.com/upload/?upload_id=u-w5-a" },
              });
            }
            if (url.includes("ProcessFile")) {
              return new Response(
                `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_w5_1097"]]), null, null, null, "generic"]])}`,
                { status: 200 },
              );
            }
            if (url.includes("processSession") && url.includes("CVER=22")) {
              roundIdx += 1;
              return new Response('[[0,["c","sid_w5a","",8]]]', {
                status: 200,
                headers: { "x-http-session-id": `gsid_w5a_${roundIdx}` },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              sentPrompts.push(String(init.body ?? ""));
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              if (roundIdx === 1) {
                return new Response(makeChannelFrame("c_w5_1097", "r_w5_1", "rc_w5_1", "Round 1 done"), {
                  status: 200,
                });
              }
              // Relay round returns Bard error 1097
              const errFrame = JSON.stringify([[1, { __sm__: { status: [[[null, null, [[null, [1097]]]]]] } }]]);
              const closeFrame = JSON.stringify([[2, ["close"]]]);
              return new Response(`${errFrame.length}\n${errFrame}${closeFrame.length}\n${closeFrame}`, { status: 200 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          clientW5a.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrapW5a = new BootstrapCache(clientW5a);
        const poolW5a = new GeminiHttpPool(accounts, clientW5a, bootstrapW5a, cfg.gemini_http);
        const driverW5a = new GeminiHttpDriver(clientW5a, bootstrapW5a, poolW5a, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW5a = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        sessionW5a.queueToolImage(imgW5, "screenshot", "hash-w5-1097");
        const resW5a = await driverW5a.runTurn({
          session: sessionW5a,
          promptText: "UNIQUE_ORIGINAL_PROMPT_W5_1097",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(resW5a.status).toBe("error");
        expect(resW5a.submittedToGemini).toBe(true);
        // Wave 6 Track 1: Bard 1097 must NOT resurrect the expired cursor/conversationUrl
        expect(resW5a.conversationUrl).toBeNull();
        expect(resW5a.cursorRid).toBeNull();
        expect(resW5a.cursorRcid).toBeNull();
        expect(sessionW5a.conversationUrl).toBeNull();
        expect(roundIdx).toBe(2); // Round 1 + 1 relay attempt; NO 1097 fresh-chat replay and NO account rotation
        expect(sentPrompts.filter((p) => p.includes("UNIQUE_ORIGINAL_PROMPT_W5_1097")).length).toBe(1);

        // Relay round hitting HTTP 429 must still preserve submittedToGemini/cursor and consume pendingModeHandoff
        const imgW5b = join(dir, "w5-relay-b.png");
        writeFileSync(imgW5b, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
        let roundIdxB = 0;
        const clientW5b = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtmlW5, { status: 200 });
            if (url.includes("push.clients6.google.com/upload/")) {
              return new Response("/contrib_service/ttl_1d/w5_relay_img_b", {
                status: 200,
                headers: { "x-guploader-uploadid": "u-w5-b", "x-goog-upload-url": "https://push.clients6.google.com/upload/?upload_id=u-w5-b" },
              });
            }
            if (url.includes("ProcessFile")) {
              return new Response(
                `)]}'\n\n${JSON.stringify([["wrb.fr", "ProcessFile", JSON.stringify([null, null, null, ["att_w5_429"]]), null, null, null, "generic"]])}`,
                { status: 200 },
              );
            }
            if (url.includes("processSession") && url.includes("CVER=22")) {
              roundIdxB += 1;
              if (roundIdxB === 2) {
                return new Response("Too Many Requests", { status: 429 });
              }
              return new Response('[[0,["c","sid_w5b","",8]]]', {
                status: 200,
                headers: { "x-http-session-id": `gsid_w5b_${roundIdxB}` },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              return new Response(makeChannelFrame("c_w5_429", "r_w5_2", "rc_w5_2", "Round 1 ok before 429"), {
                status: 200,
              });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          clientW5b.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrapW5b = new BootstrapCache(clientW5b);
        const poolW5b = new GeminiHttpPool(accounts, clientW5b, bootstrapW5b, cfg.gemini_http);
        const driverW5b = new GeminiHttpDriver(clientW5b, bootstrapW5b, poolW5b, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW5b = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        sessionW5b.pendingModeHandoff = { fromMode: "chat", toMode: "task" };
        sessionW5b.pendingHandoffReason = "mode_switch";
        sessionW5b.queueToolImage(imgW5b, "screenshot", "hash-w5-429");
        const resW5b = await driverW5b.runTurn({
          session: sessionW5b,
          promptText: "relay 429 preserves cursor and consumes handoff",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(resW5b.status).toBe("rate_limited");
        expect(resW5b.submittedToGemini).toBe(true);
        expect(resW5b.conversationUrl).toContain("w5_429");
        expect(resW5b.cursorRid).toBe("r_w5_2");
        expect(resW5b.cursorRcid).toBe("rc_w5_2");
        expect(sessionW5b.pendingModeHandoff).toBeNull();
        expect(sessionW5b.pendingHandoffReason).toBeNull();
        expect(roundIdxB).toBe(2);
      }

      // 8. Wave 7 Track 1: pre-send channel.open() failure on resumed conversation does NOT set submittedToGemini or consume pending handoff
      {
        const clientW7 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              return new Response("Internal Server Error", { status: 500 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          clientW7.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrapW7 = new BootstrapCache(clientW7);
        const poolW7 = new GeminiHttpPool(accounts, clientW7, bootstrapW7, cfg.gemini_http);
        const driverW7 = new GeminiHttpDriver(clientW7, bootstrapW7, poolW7, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW7 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        sessionW7.assignedAccountId = accounts[0]!.id;
        sessionW7.setSlot({
          accountId: accounts[0]!.id,
          interactionMode: sessionW7.interactionMode,
          conversationUrl: "https://gemini.google.com/u/0/app/prev_cid_w7",
          lastSyncedMessageId: 1,
          cursorRid: "r_prev_w7",
          cursorRcid: "rc_prev_w7",
        });
        sessionW7.pendingModeHandoff = { fromMode: "task", toMode: "chat" };
        sessionW7.pendingHandoffReason = "mode_switch";

        const resW7 = await driverW7.runTurn({
          session: sessionW7,
          promptText: "resumed open failure",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(resW7.status).toBe("error");
        expect(resW7.submittedToGemini).toBe(false);
        expect(sessionW7.pendingModeHandoff).toEqual({ fromMode: "task", toMode: "chat" });
        expect(sessionW7.pendingHandoffReason).toBe("mode_switch");
      }

      // 9. Wave 8 Track 1: Round-1 rate-limit text does NOT poison session slot/assignedAccountId or consume pending handoff
      {
        const clientW8 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              return new Response('[[0,["c","sid_w8","",8]]]', {
                status: 200,
                headers: { "x-http-session-id": "gsid_w8" },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              return new Response(
                makeChannelFrame("c_w8_rl", "r_w8_rl", "rc_w8_rl", "You have reached your usage limit for Gemini Pro. Please try again later."),
                { status: 200 },
              );
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        for (const acc of accounts) {
          clientW8.setProfileCookies(acc.profile, [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
        }
        const bootstrapW8 = new BootstrapCache(clientW8);
        const poolW8 = new GeminiHttpPool([accounts[0]!], clientW8, bootstrapW8, cfg.gemini_http);
        const driverW8 = new GeminiHttpDriver(clientW8, bootstrapW8, poolW8, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW8 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        sessionW8.pendingModeHandoff = { fromMode: "chat", toMode: "task" };
        sessionW8.pendingHandoffReason = "mode_switch";

        const resW8 = await driverW8.runTurn({
          session: sessionW8,
          promptText: "round 1 rate limit",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(resW8.status).toBe("rate_limited");
        expect(resW8.submittedToGemini).toBeFalsy();
        expect(sessionW8.assignedAccountId).toBeNull();
        expect(sessionW8.conversationUrl).toBeNull();
        expect(sessionW8.pendingModeHandoff).toEqual({ fromMode: "chat", toMode: "task" });
        expect(sessionW8.pendingHandoffReason).toBe("mode_switch");
        driverW8.dispose();
      }

      // 10. Wave 9 Track 1: isRateLimitText ignores normal answers quoting rate-limit phrases or markdown/code
      {
        const { isRateLimitText } = await import("../src/gemini-http/stream.ts");
        expect(isRateLimitText("You have reached your usage limit for Gemini Pro. Please try again later.")).toBe(true);
        expect(isRateLimitText("You've reached a limit. Please try again later.")).toBe(true);
        expect(isRateLimitText("Rate limit exceeded. Try again later.")).toBe(true);
        expect(
          isRateLimitText(
            "### Findings\n`isRateLimitText(text)` runs an unanchored regex (`you['’]ve reached your limit|rate limit exceeded|try again later`)",
          ),
        ).toBe(false);
        expect(
          isRateLimitText("To handle HTTP 429, display a friendly message asking the user to try again later."),
        ).toBe(false);
      }

      // 11. Wave 10 Track 1: Mid-stream HTTP 401 after emitting text does not replay prompt and preserves text/cursor
      {
        let initCalls = 0;
        let getPollCount = 0;
        const chunks: string[] = [];
        const makePartialFrame = (cid: string, rid: string, rcid: string, text: string) => {
          const payload = new Array(43).fill(null);
          payload[1] = [cid, rid];
          const candidate = new Array(38).fill(null);
          candidate[0] = rcid;
          candidate[1] = [text];
          candidate[8] = [1];
          payload[4] = [candidate];
          payload[39] = "e6fa609c3fa255c0";
          payload[42] = "Neon";
          const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
          const f1 = JSON.stringify([[1, msg]]);
          return `${f1.length}\n${f1}`;
        };
        const clientW10 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              initCalls += 1;
              return new Response(`[["c","sid_w10_401"]]`, {
                status: 200,
                headers: { "x-http-session-id": "gsid_w10_401" },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              getPollCount += 1;
              if (getPollCount === 1) {
                return new Response(makePartialFrame("c_w10_mid401", "r_w10_1", "rc_w10_1", "Partial streamed answer"), {
                  status: 200,
                });
              }
              return new Response("Unauthorized", { status: 401 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        clientW10.setProfileCookies(accounts[0]!.profile, [
          { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        ]);
        const bootstrapW10 = new BootstrapCache(clientW10);
        const poolW10 = new GeminiHttpPool([accounts[0]!], clientW10, bootstrapW10, cfg.gemini_http);
        const driverW10 = new GeminiHttpDriver(clientW10, bootstrapW10, poolW10, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW10 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        const resW10 = await driverW10.runTurn({
          session: sessionW10,
          promptText: "mid-stream 401 test",
          onChunk: (d) => chunks.push(d),
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(initCalls).toBe(1);
        expect(getPollCount).toBe(2);
        expect(resW10.status).toBe("error");
        expect(resW10.text).toContain("Partial streamed answer");
        expect(resW10.submittedToGemini).toBe(true);
        expect(resW10.conversationUrl).toContain("w10_mid401");
        expect(chunks.join("")).toContain("Partial streamed answer");
        driverW10.dispose();
      }

      // 12. Wave 10 Track 1: BotGuardSolver.getToken honors AbortSignal while waiting on singleton queue
      {
        const { BotGuardSolver } = await import("../src/gemini-http/botguard.ts");
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((r) => {
          releaseFirst = r;
        });
        let snapshotCalls = 0;
        const solver = new BotGuardSolver({
          retryDelayMs: 5,
          fetchImpl: async () => new Response("", { status: 200 }),
        });
        // Inject a mock client via getClient so the first caller stalls inside snapshot()
        const mockClient = {
          snapshot: async () => {
            snapshotCalls += 1;
            if (snapshotCalls === 1) {
              await firstGate;
            }
            return "A".repeat(120);
          },
          shutdown: () => {},
        };
        (solver as unknown as { getClient: () => Promise<unknown> }).getClient = async () => mockClient;
        const firstPromise = solver.getToken(5000);
        await Bun.sleep(10);
        const acB = new AbortController();
        const t0 = Date.now();
        const secondPromise = solver.getToken(5000, acB.signal);
        setTimeout(() => acB.abort(new Error("cancelled while queued")), 25);
        await expect(secondPromise).rejects.toThrow(/abort|cancel/i);
        expect(Date.now() - t0).toBeLessThan(1000);

        // A third caller queued behind B must still wait for A to finish (mutual exclusion) and then succeed
        let thirdDone = false;
        const thirdPromise = solver.getToken(5000).then((tok) => {
          thirdDone = true;
          return tok;
        });
        await Bun.sleep(20);
        expect(thirdDone).toBe(false);
        releaseFirst();
        const [firstTok, thirdTok] = await Promise.all([firstPromise, thirdPromise]);
        expect(firstTok.response.length).toBe(120);
        expect(thirdTok.response.length).toBe(120);
        await solver.dispose();
      }

      // 13. Wave 11 Track 1: Mid-stream HTTP 429 after emitting text preserves cursor, sets submittedToGemini, and consumes handoff
      {
        let getPollCount = 0;
        const makePartialFrame = (cid: string, rid: string, rcid: string, text: string) => {
          const payload = new Array(43).fill(null);
          payload[1] = [cid, rid];
          const candidate = new Array(38).fill(null);
          candidate[0] = rcid;
          candidate[1] = [text];
          candidate[8] = [1];
          payload[4] = [candidate];
          payload[39] = "e6fa609c3fa255c0";
          payload[42] = "Neon";
          const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
          const f1 = JSON.stringify([[1, msg]]);
          return `${f1.length}\n${f1}`;
        };
        const clientW11 = new GeminiHttpClient({
          cookiesDir: dir,
          fetchImpl: async (url, init) => {
            if (url.includes("/app")) return new Response(appHtml, { status: 200 });
            if (url.includes("processSession") && url.includes("CVER=22")) {
              return new Response(`[["c","sid_w11_429"]]`, {
                status: 200,
                headers: { "x-http-session-id": "gsid_w11_429" },
              });
            }
            if (url.includes("processSession") && init?.method === "POST") {
              return new Response("", { status: 200 });
            }
            if (url.includes("processSession")) {
              getPollCount += 1;
              if (getPollCount === 1) {
                return new Response(makePartialFrame("c_w11_mid429", "r_w11_1", "rc_w11_1", "Partial before 429"), {
                  status: 200,
                });
              }
              return new Response("Too Many Requests", { status: 429 });
            }
            return new Response(")]}'\n[]", { status: 200 });
          },
        });
        clientW11.setProfileCookies(accounts[0]!.profile, [
          { name: "__Secure-1PSID", value: "v", domain: ".google.com" },
        ]);
        const bootstrapW11 = new BootstrapCache(clientW11);
        const poolW11 = new GeminiHttpPool([accounts[0]!], clientW11, bootstrapW11, cfg.gemini_http);
        const driverW11 = new GeminiHttpDriver(clientW11, bootstrapW11, poolW11, cfg, undefined, {
          botGuardSolver: MOCK_BOTGUARD_SOLVER,
        });
        const sessionW11 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
        sessionW11.pendingHandoffReason = "mode_switch";
        const resW11 = await driverW11.runTurn({
          session: sessionW11,
          promptText: "mid-stream 429 test",
          onChunk: () => {},
          onNotice: () => {},
          signal: new AbortController().signal,
        });
        expect(resW11.status).toBe("rate_limited");
        expect(resW11.submittedToGemini).toBe(true);
        expect(resW11.conversationUrl).toContain("w11_mid429");
        expect(resW11.cursorRid).toBe("r_w11_1");
        expect(resW11.cursorRcid).toBe("rc_w11_1");
        expect(sessionW11.pendingHandoffReason).toBeNull();
        driverW11.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 7B-3: Visual relay non-auth upload failure sends a text-only recovery round instead of stranding waiting stub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-relay-w7b3-"));
    try {
      const cfg = defaultConfig();
      cfg.telemetry.capture_usage_on_session_start = false;
      cfg.telemetry.capture_usage_on_session_end = false;
      const accounts = defaultAccounts().accounts;
      const appHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_w7","cfb2h":"boq_test","FdrFJe":"-222","TuX5cc":"en","h1eoVe":"https://push.clients6.google.com/upload/"};</script></html>`;

      const makeChannelFrame = (cid: string, rid: string, rcid: string, text: string) => {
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

      const img = join(dir, "non-auth-fail.png");
      writeFileSync(img, Buffer.from("PNG_FAIL"));
      const postedSendBodies: string[] = [];
      let roundIdx = 0;

      const client = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url, init) => {
          if (url.includes("/app")) return new Response(appHtml, { status: 200 });
          if (url.includes("push.clients6.google.com")) {
            return new Response("bad upload payload", { status: 400 });
          }
          if (url.includes("processSession")) {
            const body = String(init?.body ?? "");
            if (body === "count=0") {
              roundIdx += 1;
              return new Response(`[["c","sid_w7_${roundIdx}"]]`, {
                status: 200,
                headers: { "x-http-session-id": `gsid_w7_${roundIdx}` },
              });
            }
            if (body.includes("req0___data__=")) {
              postedSendBodies.push(body);
              return new Response("1\n0\n", { status: 200 });
            }
            if (roundIdx === 1) {
              return new Response(
                makeChannelFrame("c_w7_rec", "r_w7_1", "rc_w7_1", "Waiting for the attached image..."),
                { status: 200 },
              );
            }
            return new Response(
              makeChannelFrame("c_w7_rec", "r_w7_2", "rc_w7_2", "Finished without visual inspection."),
              { status: 200 },
            );
          }
          return new Response(")]}'\n[]", { status: 200 });
        },
      });
      client.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(client);
      const pool = new GeminiHttpPool(accounts, client, bootstrap, cfg.gemini_http);
      const driver = new GeminiHttpDriver(client, bootstrap, pool, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
      });

      const session = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      session.queueToolImage(img, "html_preview", "hash-w7-non-auth");

      const res = await driver.runTurn({
        session,
        promptText: "Preview the layout",
        onChunk: () => {},
        onNotice: () => {},
        signal: new AbortController().signal,
      });

      expect(res.status).toBe("ok");
      expect(roundIdx).toBe(2);
      expect(postedSendBodies.length).toBe(2);
      const recoveryBody = decodeURIComponent(postedSendBodies[1] ?? "");
      expect(recoveryBody).toContain("Visual image relay upload failed");
      expect(recoveryBody).toContain("html_preview");
      expect(recoveryBody).toContain("c_w7_rec");
      expect(res.text).toContain("Finished without visual inspection.");
      expect(existsSync(img)).toBe(false);
      expect(pool.isCooledDown(res.accountId)).toBe(false);
      driver.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("retries transient HTTP-200 WIZ parse shells and distinguishes them from auth expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-wiz-retry-"));
    const validHtml = `<html><script>window.WIZ_global_data = {"SNlM0e":"tok_retry","cfb2h":"boq_1","FdrFJe":"111","TuX5cc":"en"};</script></html>`;
    try {
      let appCalls = 0;
      const client = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("/app")) {
            appCalls += 1;
            return new Response(appCalls === 1 ? "<html><body>temporary shell</body></html>" : validHtml, { status: 200 });
          }
          return new Response("", { status: 200 });
        },
      });
      client.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const bootstrap = new BootstrapCache(client);
      const wiz = await bootstrap.get({ id: "mualim-pro", profile: "pro", user_index: 2 } as any, true);
      expect(wiz.snlm0e).toBe("tok_retry");
      expect(appCalls).toBe(2);

      const alwaysBad = new GeminiHttpClient({
        cookiesDir: dir,
        fetchImpl: async (url) => {
          if (url.includes("/app")) return new Response("<html><body>no tokens</body></html>", { status: 200 });
          return new Response("", { status: 200 });
        },
      });
      alwaysBad.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }]);
      const badBootstrap = new BootstrapCache(alwaysBad);
      let err: unknown = null;
      try {
        await badBootstrap.get({ id: "mualim-pro", profile: "pro", user_index: 2 } as any, true);
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(WizParseError);
      expect((err as Error).name).toBe("WizParseError");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("model downgrade detection", () => {
  test("accepts new backend hashes regardless of inconsistent served labels", () => {
    expect(
      isServedModelDowngrade({
        requestedHash: "e6fa609c3fa255c0",
        requestedBadge: "Neon",
        servedHash: "cf41b0e0dd7d53e5",
        servedName: "Helium",
      }),
    ).toBe(false);
    expect(
      isServedModelDowngrade({
        requestedHash: "56fdd199312815e2",
        requestedBadge: "Helium",
        servedHash: "cf41b0e0dd7d53e5",
        servedName: "4 Hydrogen",
      }),
    ).toBe(false);
  });

  test("rejects a true downgrade to another model badge", () => {
    expect(
      isServedModelDowngrade({
        requestedHash: "e6fa609c3fa255c0",
        requestedBadge: "Neon",
        servedHash: "56fdd199312815e2",
        servedName: "Helium",
      }),
    ).toBe(true);
  });
});

describe("Ardia passive cookie sync", () => {
  test("syncs rotated __Secure-1PSIDTS when session fingerprint matches and refuses cross-profile overwrite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-ardia-sync-"));
    try {
      let exported = [
        { name: "__Secure-1PSID", value: "psid_same_session", domain: ".google.com" },
        { name: "__Secure-1PSIDTS", value: "ts_fresh_v2", domain: ".google.com" },
      ];
      let nowMs = 1_000_000;
      const client = new GeminiHttpClient({
        cookiesDir: dir,
        cookieRotationMode: "passive",
        nowImpl: () => nowMs,
        exportArdiaCookies: async () => exported,
      });

      client.setProfileCookies(
        "pro",
        [
          { name: "__Secure-1PSID", value: "psid_same_session", domain: ".google.com" },
          { name: "__Secure-1PSIDTS", value: "ts_stale_v1", domain: ".google.com" },
        ],
        true,
      );

      // rotateCookies with syncArdia: true pulls fresh rotated PSIDTS without calling RotateCookies
      const res1 = await client.rotateCookies("pro", { syncArdia: true });
      expect(res1.ok).toBe(true);
      expect(res1.updated).toBe(1);
      expect(res1.skipped).toBe("passive_mode_ardia_synced");
      const updated = client.loadProfileCookies("pro");
      expect(updated.find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("ts_fresh_v2");

      // Second sync with unchanged PSIDTS is a no-op
      nowMs += 30_000;
      const changed = await client.syncCookiesFromArdia("pro", { force: true });
      expect(changed).toBe(false);

      // Different session fingerprint (another Google profile) must NOT overwrite "pro"
      nowMs += 30_000;
      exported = [
        { name: "__Secure-1PSID", value: "psid_different_account", domain: ".google.com" },
        { name: "__Secure-1PSIDTS", value: "ts_other_account", domain: ".google.com" },
      ];
      const crossProfile = await client.syncCookiesFromArdia("pro", { force: true });
      expect(crossProfile).toBe(false);
      expect(client.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSID")?.value).toBe("psid_same_session");
      expect(client.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("ts_fresh_v2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cookie-aware manual redirect following sends per-host cookies and merges intermediate Set-Cookie headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-redirect-cookies-"));
    try {
      const seenRequests: Array<{ url: string; cookie: string }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const cookie = new Headers(init?.headers).get("cookie") ?? "";
        seenRequests.push({ url, cookie });
        if (url === "https://gemini.google.com/u/4/app" && seenRequests.length === 1) {
          return new Response("", {
            status: 302,
            headers: { location: "https://accounts.google.com/CheckCookie?continue=https://gemini.google.com/u/4/app" },
          });
        }
        if (url.startsWith("https://accounts.google.com/CheckCookie")) {
          return new Response("", {
            status: 302,
            headers: {
              location: "https://gemini.google.com/u/4/app",
              "set-cookie": "__Secure-1PSIDTS=ts_refreshed_hop; Domain=.google.com; Path=/; Secure",
            },
          });
        }
        return new Response('<html>"SNlM0e":"tok123","cfb2h":"bl456"</html>', { status: 200 });
      }) as unknown as typeof fetch;

      const client = new GeminiHttpClient({ cookiesDir: dir, fetchImpl, cookieRotationMode: "passive" });
      client.setProfileCookies(
        "pro",
        [
          { name: "__Secure-1PSID", value: "psid_1", domain: ".google.com" },
          { name: "__Secure-1PSIDTS", value: "ts_old", domain: ".google.com" },
          { name: "LSID", value: "lsid_accounts_only", domain: "accounts.google.com" },
        ],
        true,
      );

      const res = await client.request("pro", "https://gemini.google.com/u/4/app", {
        method: "GET",
        redirect: "follow",
        persistCookies: true,
      });
      expect(res.status).toBe(200);
      expect(seenRequests.length).toBe(3);
      // Hop 2 (accounts.google.com) receives accounts-scoped LSID cookie
      expect(seenRequests[1]!.cookie).toContain("LSID=lsid_accounts_only");
      // Hop 3 (back to gemini.google.com) receives the refreshed PSIDTS from hop 2 Set-Cookie
      expect(seenRequests[2]!.cookie).toContain("__Secure-1PSIDTS=ts_refreshed_hop");
      expect(seenRequests[2]!.cookie).not.toContain("LSID=");
      expect(client.loadProfileCookies("pro").find((c) => c.name === "__Secure-1PSIDTS")?.value).toBe("ts_refreshed_hop");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("filters non-limit payload[52] notices and retries transient 1037 once on same account when quota remains", async () => {
    expect(isRateLimitNotice("Task mode beta enabled")).toBe(false);
    expect(isRateLimitNotice("Model updated to Neon")).toBe(false);
    expect(isRateLimitNotice("You've reached your usage limit until 7:00 PM")).toBe(true);
    expect(isRateLimitNotice("Temporarily at capacity, try again later")).toBe(true);
    expect(
      hasRealQuotaRemaining({
        fiveHourUsedPct: 45,
        fiveHourRemainingPct: 55,
        fiveHourResetsAt: null,
        weeklyUsedPct: 23,
        weeklyRemainingPct: 77,
        weeklyResetsAt: null,
        isLimited: false,
        capturedAtMs: Date.now(),
      }),
    ).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "gwa-transient-1037-"));
    try {
      const cfg = defaultConfig();
      cfg.gemini_http.cookies_dir = dir;
      cfg.gemini_http.calibration_path = join(dir, "none.json");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      const futureSec = Math.floor(Date.now() / 1000) + 3600;
      const quotaPayload = JSON.stringify([2, [[2100, 0.45, 1, [[futureSec, 0]], null, null, 2400]], false]);
      const bard1037Frame = () => {
        const f1 = JSON.stringify([[1, { __sm__: { status: [[[13, "rate limited", [[null, [1037]]]]]] } }]]);
        return `${f1.length}\n${f1}`;
      };
      const okFrame = (text: string) => {
        const payload = new Array(53).fill(null);
        payload[1] = ["c_stay1", "r_stay1"];
        const cand = new Array(38).fill(null);
        cand[0] = "rc_stay1";
        cand[1] = [text];
        cand[8] = [2];
        payload[4] = [cand];
        payload[39] = "e6fa609c3fa255c0";
        payload[42] = "Neon";
        // Non-limit banner in payload[52] must NOT trigger rate_limited
        payload[52] = [["Task mode active"], ["Using Neon"]];
        const msg = [[null, [null, null, null, null, null, null, [[null, null, null, [null, null, null, payload]]]]]];
        const f1 = JSON.stringify([[1, msg]]);
        const f2 = JSON.stringify([[2, ["close"]]]);
        return `${f1.length}\n${f1}${f2.length}\n${f2}`;
      };

      // Case 1: Transient 1037 succeeds on same-account retry without rotating or cooling down
      let recvCalls = 0;
      const makeFetch = (always1037OnFirstAccount: boolean) => async (url: string, init?: RequestInit): Promise<Response> => {
        if (url.includes("/app") && !url.includes("batchexecute")) {
          return new Response(`{"SNlM0e":"tok","cfb2h":"boq","FdrFJe":"1","TuX5cc":"en","d2zJAe":"k","PI9WOb":"t"}`, { status: 200 });
        }
        if (url.includes("rpcids=jSf9Qc")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "jSf9Qc", quotaPayload]])}\n`, { status: 200 });
        }
        if (url.includes("rpcids=SFvMZb")) {
          return new Response(`)]}'\n\n10\n${JSON.stringify([["wrb.fr", "SFvMZb", "[[]]"]])}\n`, { status: 200 });
        }
        if (url.includes("processSession") && url.includes("CVER=22")) {
          return new Response(`[["c","sid-1"]]`, { status: 200, headers: { "x-http-session-id": "gsid-1" } });
        }
        if (url.includes("processSession") && init?.method === "POST") {
          return new Response("", { status: 200 });
        }
        if (url.includes("processSession")) {
          recvCalls += 1;
          if (!always1037OnFirstAccount) {
            return new Response(recvCalls === 1 ? bard1037Frame() : okFrame("Recovered on same account"), { status: 200 });
          }
          // Fail twice on first account (initial + 1 retry), then succeed on rotated account
          return new Response(recvCalls <= 2 ? bard1037Frame() : okFrame("Rotated cleanly"), { status: 200 });
        }
        return new Response("", { status: 200 });
      };

      const httpClient1 = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: makeFetch(false) });
      httpClient1.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap1 = new BootstrapCache(httpClient1);
      const pool1 = new GeminiHttpPool(defaultAccounts().accounts, httpClient1, bootstrap1, cfg.gemini_http);
      const driver1 = new GeminiHttpDriver(httpClient1, bootstrap1, pool1, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
        retryTransientRateLimitDelayMs: 5,
      });
      const session1 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      const notices1: string[] = [];
      const res1 = await driver1.runTurn({
        session: session1,
        promptText: "Hello",
        onChunk: () => {},
        onNotice: (n) => notices1.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });
      expect(res1.status).toBe("ok");
      expect(res1.text).toBe("Recovered on same account");
      expect(recvCalls).toBe(2);
      expect(notices1.length).toBe(0);
      expect(pool1.isCooledDown(res1.accountId)).toBe(false);
      session1.dispose();
      pool1.dispose();

      // Case 2: Repeated 1037 with 55% quota remaining rotates with accurate "temporary rate limit" notice
      // and records exact trigger_detail ("Bard 1037") in quota_snapshots
      recvCalls = 0;
      const telemetry2 = new TelemetryDB(":memory:");
      const httpClient2 = new GeminiHttpClient({ cookiesDir: dir, fetchImpl: makeFetch(true) });
      httpClient2.setProfileCookies("pro", [{ name: "__Secure-1PSID", value: "v", domain: ".google.com" }, { name: "SAPISID", value: "s", domain: ".google.com" }]);
      const bootstrap2 = new BootstrapCache(httpClient2);
      const pool2 = new GeminiHttpPool(defaultAccounts().accounts, httpClient2, bootstrap2, cfg.gemini_http, telemetry2);
      const driver2 = new GeminiHttpDriver(httpClient2, bootstrap2, pool2, cfg, undefined, {
        botGuardSolver: MOCK_BOTGUARD_SOLVER,
        retryTransientRateLimitDelayMs: 5,
      });
      const session2 = await SessionContext.create({ cwd: dir, modelId: "gemini-neon-high-pool", config: cfg });
      const notices2: string[] = [];
      const res2 = await driver2.runTurn({
        session: session2,
        promptText: "Hello",
        onChunk: () => {},
        onNotice: (n) => notices2.push(typeof n === "string" ? n : n.title),
        signal: new AbortController().signal,
      });
      expect(res2.status).toBe("ok");
      expect(res2.text).toBe("Rotated cleanly");
      expect(recvCalls).toBe(3);
      expect(notices2.some((n) => n.includes("hit temporary rate limit (Bard 1037, 55% 5h left)"))).toBe(true);
      expect(notices2.some((n) => n.includes("hit quota limit"))).toBe(false);
      const rlEvents = telemetry2.getRecentRateLimitEvents(10);
      expect(rlEvents.length).toBeGreaterThanOrEqual(2);
      expect(rlEvents.every((e) => e.trigger_detail === "Bard 1037")).toBe(true);
      session2.dispose();
      pool2.dispose();
      telemetry2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
