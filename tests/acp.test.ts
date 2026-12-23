import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { describeToolCall, SessionContext } from "../src/acp/session.ts";
import { buildAvailableCommands, discoverSkills, matchReferencedSkills } from "../src/acp/skills.ts";
import { extractPromptPayload } from "../src/acp/types.ts";
import { defaultConfig, hashFileContent } from "../src/config.ts";
import { T3McpProxy } from "../src/mcp/t3-proxy.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

describe("ACP v1 server & T3 proxy", () => {
  let cwd = "";
  let db: TelemetryDB;
  let mockT3: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "gemini-acp-test-"));
    db = new TelemetryDB(":memory:");
    mockT3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id: number; method: string; params?: { name?: string } };
        if (body.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "delegate_task", description: "Delegate", inputSchema: { type: "object" } },
                { name: "html_render", description: "Render HTML visual", inputSchema: { type: "object" } },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          if (body.params?.name === "orchestrator_capabilities") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      providers: [
                        { providerInstanceId: "codex", canRunChildTask: false, models: [] },
                        { providerInstanceId: "antigravity_3", canRunChildTask: true, models: [{ id: "gemini-helium" }] },
                      ],
                    }),
                  },
                ],
              },
            });
          }
          if (body.params?.name === "device_screenshot") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  { type: "text", text: "Captured screenshot" },
                  { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=" },
                ],
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `forwarded:${body.params?.name}` }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "nope" } });
      },
    });
  });

  afterAll(() => {
    mockT3.stop(true);
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  test("initialize advertises http:true, acp:false and all 4 logical models", async () => {
    const out: Array<Record<string, unknown>> = [];
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    const executor: PromptExecutor = {
      async runTurn({ onChunk }) {
        onChunk("Hello ");
        onChunk("world!");
        return {
          text: "Hello world!",
          observedModel: "Neon",
          accountId: "jio-ai-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/deadbeef12345678?pageId=none",
        };
      },
    };
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
    });

    await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const init = out.at(-1)!.result as {
      protocolVersion: number;
      agentCapabilities: {
        loadSession: boolean;
        mcpCapabilities: { http: boolean; acp: boolean };
        sessionCapabilities: Record<string, unknown>;
      };
      availableModels: Array<{ modelId: string }>;
    };
    expect(init.protocolVersion).toBe(1);
    expect(init.agentCapabilities.loadSession).toBe(true);
    expect(init.agentCapabilities.sessionCapabilities).toHaveProperty("resume");
    expect(init.agentCapabilities.sessionCapabilities).toHaveProperty("list");
    expect(init.agentCapabilities.sessionCapabilities).toHaveProperty("delete");
    expect(init.agentCapabilities.sessionCapabilities).toHaveProperty("fork");
    expect(init.agentCapabilities.mcpCapabilities).toEqual({ http: true, acp: false });
    expect(init.availableModels.map((m) => m.modelId)).toEqual([
      "gemini-neon-pool",
      "gemini-neon-jio",
      "gemini-argon-task-pool",
      "gemini-helium-pool",
    ]);

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd,
        model: "gemini-argon-task-pool",
        mcpServers: [{ name: "t3-code", url: `http://127.0.0.1:${mockT3.port}/mcp` }],
      },
    });
    const newRes = out.find((m) => m.id === 2)!.result as {
      sessionId: string;
      modes: { currentModeId: string };
      models: { currentModelId: string; availableModels: Array<{ modelId: string; _meta?: { reasoningEfforts?: unknown[] } }> };
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    const cmdUpdate = out.find((m) => m.method === "session/update")!.params as {
      update: { sessionUpdate: string; availableCommands: Array<{ name: string }> };
    };
    expect(cmdUpdate.update.sessionUpdate).toBe("available_commands_update");
    expect(cmdUpdate.update.availableCommands.map((c) => c.name)).toContain("thinking");
    expect(newRes.modes.currentModeId).toBe("task");
    expect(newRes.models.currentModelId).toBe("gemini-argon-task-pool");
    expect(newRes.models.availableModels[0]?._meta?.reasoningEfforts?.length).toBe(3);
    expect(newRes.configOptions.map((c) => c.id)).toEqual(["model", "thinking"]);
    expect(newRes.configOptions.find((c) => c.id === "thinking")?.currentValue).toBe("medium");

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "session/set_model",
      params: { sessionId: newRes.sessionId, modelId: "gemini-neon-pool" },
    });
    expect(acp.getSession(newRes.sessionId)!.model.id).toBe("gemini-neon-pool");
    expect(acp.getSession(newRes.sessionId)!.interactionMode).toBe("chat");
    expect(
      out.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { sessionUpdate?: string; currentModeId?: string } })?.update?.sessionUpdate === "current_mode_update" &&
          (m.params as { update?: { currentModeId?: string } })?.update?.currentModeId === "chat",
      ),
    ).toBe(true);

    // Switch back to task model for downstream assertions.
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "session/set_model",
      params: { sessionId: newRes.sessionId, modelId: "gemini-argon-task-pool" },
    });

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "session/set_config_option",
      params: { sessionId: newRes.sessionId, configId: "thinking", value: "high" },
    });
    const session = acp.getSession(newRes.sessionId)!;
    expect(session.thinkingLevel).toBe("high");
    const toolNames = session.getTools().map((t) => t.name);
    expect(toolNames).toContain("delegate_task");
    expect(toolNames).toContain("html_render");

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: newRes.sessionId, prompt: [{ type: "text", text: "Check repo" }] },
    });
    const promptRes = out.at(-1)!.result as { stopReason: string; usage: { inputTokens: number; outputTokens: number } };
    expect(promptRes.stopReason).toBe("end_turn");
    expect(promptRes.usage.inputTokens).toBeGreaterThan(0);
    expect(promptRes.usage.outputTokens).toBeGreaterThan(0);

    const daily = db.getDailyStats("jio-ai-pro");
    expect(daily.length).toBe(1);
    expect(daily[0]!.interaction_mode).toBe("task");

    // Persist title and verify full reload in a brand-new AcpServer (simulating T3 Code restart).
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_title",
      params: { sessionId: newRes.sessionId, title: "Persisted Test" },
    });
    const out2: Array<Record<string, unknown>> = [];
    const acp2 = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => out2.push(JSON.parse(line) as Record<string, unknown>),
    });
    await acp2.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "session/load",
      params: { sessionId: newRes.sessionId, cwd },
    });
    const resumed = acp2.getSession(newRes.sessionId)!;
    expect(resumed).not.toBeNull();
    expect(resumed.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/deadbeef12345678?pageId=none");
    expect(resumed.thinkingLevel).toBe("high");
    expect(resumed.interactionMode).toBe("task");
    expect(resumed.title).toBe("Persisted Test");
    expect(resumed.hasSentFirstTurn).toBe(true);
    expect(resumed.cumulativeContextTokens).toBeGreaterThan(0);
    expect(
      out2.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { sessionUpdate?: string; used?: number } })?.update?.sessionUpdate === "usage_update" &&
          ((m.params as { update?: { used?: number } })?.update?.used ?? 0) > 0,
      ),
    ).toBe(true);

    await acp2.handleMessage({ jsonrpc: "2.0", id: 11, method: "session/list", params: { cwd } });
    const listRes = out2.find((m) => m.id === 11)!.result as { sessions: Array<{ sessionId: string; title?: string }> };
    expect(listRes.sessions.map((s) => s.sessionId)).toContain(newRes.sessionId);

    await acp2.handleMessage({
      jsonrpc: "2.0",
      id: 111,
      method: "session/fork",
      params: {
        sessionId: newRes.sessionId,
        cwd,
        mcpServers: [{ name: "t3-code", url: `http://127.0.0.1:${mockT3.port}/mcp` }],
      },
    });
    const forkRes = out2.find((m) => m.id === 111)!.result as {
      sessionId: string;
      modes: { currentModeId: string };
      models: { currentModelId: string };
    };
    expect(forkRes.sessionId).not.toBe(newRes.sessionId);
    const forked = acp2.getSession(forkRes.sessionId)!;
    expect(forked.conversationUrl).toBeNull();
    expect(forked.hasSentFirstTurn).toBe(true);
    expect(db.getSessionMessages(forkRes.sessionId, 10).length).toBeGreaterThanOrEqual(2);
    expect(forked.model.id).toBe("gemini-argon-task-pool");
    expect(forked.thinkingLevel).toBe("high");
    expect(forked.title).toBe("Persisted Test");
    expect(forked.getTools().map((t) => t.name)).toContain("html_render");
    expect(forked.getTools().map((t) => t.name)).toContain("delegate_task");

    await acp2.handleMessage({ jsonrpc: "2.0", id: 12, method: "session/delete", params: { sessionId: newRes.sessionId } });
    expect(db.getSession(newRes.sessionId)).toBeNull();

    await acp2.handleMessage({ jsonrpc: "2.0", id: 13, method: "session/load", params: { sessionId: newRes.sessionId, cwd } });
    expect((out2.find((m) => m.id === 13)!.error as { code: number }).code).toBe(-32002);
  });

  test("T3 proxy enforces max delegation depth recursion guard", async () => {
    const proxy = new T3McpProxy({ url: `http://127.0.0.1:${mockT3.port}/mcp`, maxDelegationDepth: 2 });
    const ok = await proxy.callTool("delegate_task", { task: "x" }, 1);
    expect(ok.isError).toBe(false);
    expect(ok.content[0]?.text).toBe("forwarded:delegate_task");

    const blocked = await proxy.callTool("delegate_task", { task: "x" }, 2);
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain("Recursion guard");

    const imgRes = await proxy.callTool("device_screenshot", {}, 0);
    expect(imgRes.isError).toBe(false);
    expect(imgRes.content[0]?.text).toBe("Captured screenshot");
    expect(imgRes.content[1]?.type).toBe("image");
    expect(imgRes.content[1]?.mimeType).toBe("image/png");
    expect(imgRes.content[1]?.data?.length).toBeGreaterThan(20);

    // Filtered orchestrator_capabilities prunes disabled zero-model providers to save tokens.
    const capRes = await proxy.callTool("orchestrator_capabilities", { search: "helium" }, 0);
    const parsedCaps = JSON.parse(capRes.content[0]?.text ?? "{}") as {
      providers: Array<{ providerInstanceId: string }>;
    };
    expect(parsedCaps.providers.map((p) => p.providerInstanceId)).toEqual(["antigravity_3"]);
  });

  test("extractPromptPayload categorizes & content-hash dedupes attachment marker + base64 block", () => {
    const imgFile = join(cwd, "sample.png");
    const docFile = join(cwd, "notes.pdf");
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    writeFileSync(imgFile, Buffer.from(png1x1, "base64"));
    writeFileSync(docFile, "%PDF-1.4 test");

    const extracted = extractPromptPayload([
      {
        type: "text",
        text: `Look at these\n[Attached image "sample.png" is saved at: ${imgFile}]\n[Attached file "notes.pdf" is saved at: ${docFile}]`,
      },
      { type: "image", data: png1x1, mimeType: "image/png" },
    ]);
    // T3 Code sends both the text marker and the base64 image block for the same file:
    // dedupe by SHA-256 so Gemini Web gets exactly one upload attachment.
    expect(extracted.imagePaths).toEqual([imgFile]);
    expect(extracted.docPaths).toEqual([docFile]);
    expect(extracted.tempFiles.length).toBe(0);

    // Pasted transcripts in the middle of a prompt containing old [Attached ...] lines must NOT
    // be re-uploaded — only the real trailing attachment trailer before </user_request>.
    const oldFile = join(cwd, "old-transcript.png");
    writeFileSync(oldFile, Buffer.from("different-image-bytes"));
    const pastedTranscript = extractPromptPayload([
      {
        type: "text",
        text: [
          "<user_request>",
          "Look at this pasted transcript:",
          `[Attached image "old.png" is saved at: ${oldFile}]`,
          "Now inspect only the new screenshot below:",
          "<t3_context version=\"1\"></t3_context>",
          "",
          `[Attached image "sample.png" is saved at: ${imgFile}]`,
          "</user_request>",
          "<runtime_info>test</runtime_info>",
        ].join("\n"),
      },
    ]);
    expect(pastedTranscript.imagePaths).toEqual([imgFile]);

    // Identical base64 blocks without a path marker materialize exactly once.
    const extracted2 = extractPromptPayload([
      { type: "image", data: png1x1, mimeType: "image/png" },
      { type: "image", data: png1x1, mimeType: "image/png" },
    ]);
    expect(extracted2.imagePaths.length).toBe(1);
    expect(extracted2.tempFiles.length).toBe(1);
    expect(existsSync(extracted2.tempFiles[0]!)).toBe(true);
    rmSync(extracted2.tempFiles[0]!, { force: true });
  });

  test("discovers SKILL.md skills, builds slash commands, and matches /skill: and $ references", () => {
    const skills = discoverSkills(cwd);
    const cmds = buildAvailableCommands([
      { name: "antislop", description: "Anti slop rules", skillFile: "/tmp/antislop/SKILL.md" },
    ]);
    expect(cmds.map((c) => c.name)).toContain("thinking");
    expect(cmds.map((c) => c.name)).toContain("usage");
    expect(cmds.map((c) => c.name)).toContain("compact");
    const skillCmd = cmds.find((c) => c.name === "$antislop");
    expect(skillCmd?._meta?.["cognition.ai/category"]).toBe("Skills");
    expect(Array.isArray(skills)).toBe(true);

    const matched = matchReferencedSkills("use $antislop and /skill:ardia please", [
      { name: "antislop", description: "a", skillFile: "/x/antislop/SKILL.md" },
      { name: "ardia", description: "b", skillFile: "/x/ardia/SKILL.md" },
    ]);
    expect(matched.map((m) => m.name)).toEqual(["antislop", "ardia"]);
  });

  test("emits native T3 MCP identity, multi-hunk diffs, pre-edit oldText, and bash exitCode", async () => {
    const existingFile = join(cwd, "existing.txt");
    writeFileSync(existingFile, "old content\n");

    const multi = describeToolCall(
      "edit",
      {
        path: "existing.txt",
        edits: [
          { oldText: "a", newText: "b" },
          { oldText: "c", newText: "d" },
        ],
      },
      cwd,
    );
    expect(multi.content?.length).toBe(2);

    const t3Desc = describeToolCall("html_render", { title: "Chart", height: 200 }, cwd, { target: "t3_mcp" });
    expect(t3Desc._meta).toEqual({ serverId: "t3-code", toolName: "html_render" });

    const updates: Array<Record<string, unknown>> = [];
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    const sess = await SessionContext.create({
      cwd,
      config: cfg,
      emitUpdate: (_sid, u) => updates.push(u),
    });
    try {
      sess.onToolStart({ toolCallId: "tc-1", toolName: "write", target: "pi_sdk", args: { path: "existing.txt", content: "new content\n" } });
      expect(sess.inFlightToolCalls).toBe(1);
      sess.onToolEvent({
        toolCallId: "tc-1",
        toolName: "write",
        target: "pi_sdk",
        args: { path: "existing.txt", content: "new content\n" },
        argTokens: 5,
        resultTokens: 2,
        durationMs: 3,
        isError: false,
        resultText: "ok",
      });
      expect(sess.inFlightToolCalls).toBe(0);
      const startDiff = (updates[0]?.content as Array<{ oldText?: string; newText?: string }>)?.[0];
      expect(startDiff?.oldText).toBe("old content\n");
      expect(startDiff?.newText).toBe("new content\n");

      // Failed write clears diff content so no ghost diff is displayed.
      sess.onToolStart({ toolCallId: "tc-2", toolName: "write", target: "pi_sdk", args: { path: "existing.txt", content: "bad" } });
      sess.onToolEvent({
        toolCallId: "tc-2",
        toolName: "write",
        target: "pi_sdk",
        args: { path: "existing.txt", content: "bad" },
        argTokens: 2,
        resultTokens: 2,
        durationMs: 1,
        isError: true,
        resultText: "denied",
      });
      expect(updates[3]?.content).toEqual([]);

      // Bash emits structured rawOutput with exitCode.
      sess.onToolStart({ toolCallId: "tc-3", toolName: "bash", target: "pi_sdk", args: { command: "false" } });
      sess.onToolEvent({
        toolCallId: "tc-3",
        toolName: "bash",
        target: "pi_sdk",
        args: { command: "false" },
        argTokens: 2,
        resultTokens: 2,
        durationMs: 4,
        isError: true,
        resultText: "[exit code: 1]",
        exitCode: 1,
      });
      expect(updates[5]?.rawOutput).toEqual({ text: "[exit code: 1]", exitCode: 1 });
    } finally {
      sess.dispose();
    }
  });

  test("emits native notice updates, counts thoughtTokens, and compacts thread cleanly via /compact", async () => {
    const out: Array<Record<string, unknown>> = [];
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    let released = 0;
    const promptsSeen: string[] = [];

    const executor: PromptExecutor = {
      async runTurn({ promptText, onChunk, onThought, onNotice }) {
        promptsSeen.push(promptText);
        if (promptText.includes("Summarize this conversation")) {
          onChunk("Goal: fix auth. Modified: src/auth.ts.");
          return {
            text: "Goal: fix auth. Modified: src/auth.ts.",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "ok",
          };
        }
        onNotice({ severity: "warning", title: "Account rotated", description: "Moved to alsaboor1-pro" });
        onThought?.("Let me reason step by step about this problem.");
        onChunk("Done!");
        return {
          text: "Done!",
          accountId: "alsaboor1-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/2/devmode/abcdef1234567890?pageId=none",
        };
      },
      async releaseTab() {
        released += 1;
      },
    };

    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
    });

    await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

    // Turn 1: emits notice + thoughtTokens
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "Fix auth bug" }] },
    });
    const t1Res = out.find((m) => m.id === 2)!.result as { usage: { thoughtTokens?: number; outputTokens: number } };
    expect(t1Res.usage.thoughtTokens).toBeGreaterThan(0);
    expect(t1Res.usage.outputTokens).toBeGreaterThanOrEqual(t1Res.usage.thoughtTokens!);
    expect(
      out.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { sessionUpdate?: string; severity?: string; title?: string } })?.update?.sessionUpdate === "notice" &&
          (m.params as { update?: { severity?: string } })?.update?.severity === "warning",
      ),
    ).toBe(true);

    // Compact turn: summarizes, releases tab, clears conversationUrl, emits compaction_update
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "/compact focus on auth" }] },
    });
    expect(released).toBe(1);
    const sess = acp.getSession(sid)!;
    expect(sess.conversationUrl).toBeNull();
    expect(sess.hasSentFirstTurn).toBe(false);
    expect(
      out.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { sessionUpdate?: string; status?: string } })?.update?.sessionUpdate === "compaction_update" &&
          (m.params as { update?: { status?: string } })?.update?.status === "completed",
      ),
    ).toBe(true);

    // Next turn after /compact injects the compacted handoff summary once.
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "Continue work" }] },
    });
    expect(promptsSeen.at(-1)).toContain("Goal: fix auth. Modified: src/auth.ts.");
    expect(promptsSeen.at(-1)).toContain("Continue work");
  });

  test("emits executor error exactly once without double Error: prefix, and hashFileContent bounds large files", async () => {
    const out: Array<Record<string, unknown>> = [];
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor: {
        async runTurn() {
          throw new Error("ardia browse cdp Runtime.evaluate timed out after 40s");
        },
      },
      writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
    });
    await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "trigger failure" }] },
    });
    const textChunks = out
      .filter(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update?: { sessionUpdate?: string } })?.update?.sessionUpdate === "agent_message_chunk",
      )
      .map((m) => ((m.params as { update: { content: { text: string } } }).update.content.text));
    expect(textChunks).toEqual(["Error: ardia browse cdp Runtime.evaluate timed out after 40s"]);

    // Memory-safe hashFileContent falls back to metadata key when size > maxBytes.
    const bigFile = join(cwd, "big.bin");
    writeFileSync(bigFile, "0123456789abcdef");
    expect(hashFileContent(bigFile, 4)).toMatch(/^meta:16:\d+$/);
    expect(hashFileContent(bigFile, 64)).toMatch(/^[a-f0-9]{64}$/);
  });

  test("handles set_config_option(mode), multi-arg /usage, /sessions, and T3 proxy session re-init", async () => {
    const out: Array<Record<string, unknown>> = [];
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    const scrapedAccounts: Array<string | undefined> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor: {
        async runTurn() {
          throw new Error("should not call Gemini for local slash commands");
        },
        async scrapeUsage(accountId) {
          scrapedAccounts.push(accountId);
          return 2;
        },
      },
      writeLine: (line) => out.push(JSON.parse(line) as Record<string, unknown>),
    });
    await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const sid = (out.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "mode", value: "task" },
    });
    expect(acp.getSession(sid)!.interactionMode).toBe("task");

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "session/set_config_option",
      params: { sessionId: sid, configId: "_t3/session-mode", value: "chat" },
    });
    expect(acp.getSession(sid)!.interactionMode).toBe("chat");

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "/usage live mualim-pro" }] },
    });
    expect(scrapedAccounts).toEqual(["mualim-pro"]);

    await acp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId: sid, prompt: [{ type: "text", text: "/sessions" }] },
    });
    const lastText = out
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update?: { content?: { text?: string } } })?.update?.content?.text ?? "")
      .at(-1);
    expect(lastText).toContain(sid);

    // T3McpProxy auto-reinitializes once when its mcp-session-id expires (HTTP 404).
    let initCalls = 0;
    let activeSid = "sid-1";
    const flakyT3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id: number; method: string };
        if (body.method === "initialize") {
          initCalls += 1;
          activeSid = `sid-${initCalls}`;
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": activeSid } },
          );
        }
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (req.headers.get("mcp-session-id") === "sid-1") {
          return new Response("Session not found", { status: 404 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "recovered-ok" }] },
        });
      },
    });
    try {
      const proxy = new T3McpProxy({ url: `http://127.0.0.1:${flakyT3.port}/mcp` });
      const res = await proxy.callTool("html_render", {}, 0);
      expect(res.isError).toBe(false);
      expect(res.content[0]?.text).toBe("recovered-ok");
      expect(initCalls).toBe(2);
    } finally {
      flakyT3.stop(true);
    }
  });
});
