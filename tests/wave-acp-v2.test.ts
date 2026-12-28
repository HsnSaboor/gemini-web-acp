import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpServer, type PromptExecutor } from "../src/acp/server.ts";
import { describeToolCall } from "../src/acp/session.ts";
import { defaultConfig } from "../src/config.ts";
import { sanitizeGeminiMarkdown } from "../src/gemini-http/markdown.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function getSessionUpdates(
  out: Array<Record<string, unknown>>,
): Array<{ sessionId: string; update: Record<string, unknown>; _meta?: Record<string, unknown> }> {
  return out
    .filter((m) => m.method === "session/update")
    .map((m) => m.params as { sessionId: string; update: Record<string, unknown>; _meta?: Record<string, unknown> });
}

describe("Wave 2A: ACP v2 protocol, native VM tools, subagents, plans, elicitation & cursor persistence", () => {
  test("negotiates protocolVersion 2 vs 1 and emits v2-only state_update lifecycle", async () => {
    const dir = makeTempDir("gwa-w2a-v2-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onChunk }) {
        onChunk("Hello v2 world");
        return {
          text: "Hello v2 world",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "ok",
        };
      },
    };

    try {
      // v2 client
      const outV2: Array<Record<string, unknown>> = [];
      const acpV2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV2.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 2,
          info: { name: "t3-code", version: "2.0.0" },
          capabilities: { elicitation: { form: {}, url: {} } },
        },
      });
      const initV2 = outV2.find((m) => m.id === 1)!.result as Record<string, unknown>;
      expect(initV2.protocolVersion).toBe(2);
      expect(initV2.info).toMatchObject({ name: "gemini-web-acp", title: "Gemini Web ACP" });
      expect(initV2.capabilities).toEqual({
        session: {
          prompt: { image: {}, audio: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
          title: {},
          delete: {},
          fork: {},
          additionalDirectories: {},
        },
      });
      expect(initV2.authMethods).toEqual([]);
      expect(initV2.agentInfo).toBeUndefined();
      expect(initV2.agentCapabilities).toBeUndefined();

      await acpV2.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const newResV2 = outV2.find((m) => m.id === 2)!.result as {
        sessionId: string;
        configOptions: Array<Record<string, unknown>>;
      };
      const sidV2 = newResV2.sessionId;
      expect(newResV2.configOptions.map((c) => c.configId)).toEqual(["model", "thinking"]);
      expect(newResV2.configOptions.every((c) => c.id === undefined)).toBe(true);

      // available_commands_update uses v2 input shape { type: "text", hint }
      const availV2 = getSessionUpdates(outV2).find((u) => u.update.sessionUpdate === "available_commands_update");
      const modelCmdV2 = (availV2!.update.availableCommands as Array<{ name: string; input?: unknown }>).find(
        (c) => c.name === "model",
      );
      expect(modelCmdV2?.input).toEqual({ type: "text", hint: "model-id" });

      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV2, prompt: [{ type: "text", text: "Ping v2" }] },
      });

      const updatesV2 = getSessionUpdates(outV2).map((u) => u.update);
      const stateUpdates = updatesV2.filter((u) => u.sessionUpdate === "state_update");
      expect(stateUpdates.length).toBeGreaterThanOrEqual(2);
      expect(stateUpdates[0]).toEqual({ sessionUpdate: "state_update", state: "running" });
      const idleUpdate = stateUpdates.at(-1)!;
      expect(idleUpdate.state).toBe("idle");
      expect(idleUpdate.stopReason).toBe("end_turn");
      expect((idleUpdate.usage as { totalTokens: number }).totalTokens).toBeGreaterThan(0);

      // Stable messageId on v2 agent_message_chunk and PromptResponse
      const msgChunkV2 = updatesV2.find((u) => u.sessionUpdate === "agent_message_chunk")!;
      const promptResV2 = outV2.find((m) => m.id === 3)!.result as { messageId?: string };
      expect(typeof msgChunkV2.messageId).toBe("string");
      expect(promptResV2.messageId).toBe(msgChunkV2.messageId as string);

      // v1 client receives NO state_update, keeps agentInfo/agentCapabilities and id on configOptions
      const outV1: Array<Record<string, unknown>> = [];
      const acpV1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV1.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV1.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      const initV1 = outV1.find((m) => m.id === 1)!.result as Record<string, unknown>;
      expect(initV1.protocolVersion).toBe(1);
      expect(initV1.agentInfo).toBeDefined();
      expect(initV1.agentCapabilities).toBeDefined();
      expect(initV1.info).toBeUndefined();

      await acpV1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const newResV1 = outV1.find((m) => m.id === 2)!.result as {
        sessionId: string;
        configOptions: Array<Record<string, unknown>>;
      };
      const sidV1 = newResV1.sessionId;
      expect(newResV1.configOptions.map((c) => c.id)).toEqual(["model", "thinking"]);
      expect(newResV1.configOptions.every((c) => c.configId === undefined)).toBe(true);

      const availV1 = getSessionUpdates(outV1).find((u) => u.update.sessionUpdate === "available_commands_update");
      const modelCmdV1 = (availV1!.update.availableCommands as Array<{ name: string; input?: unknown }>).find(
        (c) => c.name === "model",
      );
      expect(modelCmdV1?.input).toEqual({ hint: "model-id" });

      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV1, prompt: [{ type: "text", text: "Ping v1" }] },
      });

      const updatesV1 = getSessionUpdates(outV1).map((u) => u.update);
      expect(updatesV1.filter((u) => u.sessionUpdate === "state_update")).toHaveLength(0);
      expect(updatesV1.find((u) => u.sessionUpdate === "agent_message_chunk")!.messageId).toBeUndefined();
      expect((outV1.find((m) => m.id === 3)!.result as { messageId?: string }).messageId).toBeUndefined();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("projects native Cloud VM & internal tools via tool_call_update in v2 and settles orphans cleanly", async () => {
    const dir = makeTempDir("gwa-w2a-tools-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onNativeToolUpdate, onChunk }) {
        // execute_bash start + vm_bash output update
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-bash-1",
          namespace: "default_api",
          toolName: "execute_bash",
          explanation: "Run python snippet",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "vm_bash",
          command: "python3 -c 'print(42)'",
          output: "42\n",
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-search-1",
          namespace: "google",
          toolName: "search",
          explanation: "Search bun test runner",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-browse-1",
          namespace: "google",
          toolName: "browse",
          explanation: "Browse example.com",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-view-1",
          namespace: "default_api",
          toolName: "view_file",
          explanation: "View /working_dir/app.py",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-write-1",
          namespace: "default_api",
          toolName: "write_to_file",
          explanation: "Write /working_dir/out.txt",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-show-1",
          namespace: "google",
          toolName: "show_file",
          explanation: "Show report.pdf",
          groupLabel: null,
          correlationHash: null,
        });
        onNativeToolUpdate?.({
          kind: "skills_lookup",
          toolName: "lookup_skills",
          skills: [{ name: "pdf-processing", description: null }],
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-net-1",
          namespace: "default_api",
          toolName: "request_internet_access",
          explanation: "Install pandas",
          groupLabel: null,
          correlationHash: null,
        });
        onChunk("Done with native tools.");
        return { text: "Done with native tools.", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Run tools" }] },
      });

      const updates = getSessionUpdates(out).map((u) => u.update);
      // v2 MUST NOT emit v1 "tool_call" (would trigger _t3_unknown)
      expect(updates.filter((u) => u.sessionUpdate === "tool_call")).toHaveLength(0);

      const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");
      const bashDone = toolUpdates.find((u) => u.toolCallId === "nat-bash-1" && u.status === "completed")!;
      expect(bashDone).toBeDefined();
      expect(bashDone.kind).toBe("execute");
      expect(bashDone.name).toBe("vm.execute_bash");
      expect((bashDone.rawInput as { command?: string }).command).toBe("python3 -c 'print(42)'");
      expect((bashDone.content as Array<{ type: string; content: { text: string } }>)[0]?.content.text).toBe("42\n");

      expect(toolUpdates.find((u) => u.toolCallId === "nat-search-1")?.kind).toBe("search");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-browse-1")?.kind).toBe("fetch");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-view-1")?.kind).toBe("read");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-view-1")?.name).toBe("vm.view_file");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-write-1")?.kind).toBe("edit");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-write-1")?.name).toBe("vm.write_to_file");
      expect(toolUpdates.find((u) => u.toolCallId === "nat-show-1")?.kind).toBe("other");
      expect(toolUpdates.some((u) => u.name === "lookup_skills" && u.kind === "other")).toBe(true);
      expect(toolUpdates.find((u) => u.toolCallId === "nat-net-1")?.kind).toBe("other");

      // Zero-orphan settlement on clean finish: nat-browse-1 & nat-search-1 were left in_progress -> settled to completed
      expect(toolUpdates.some((u) => u.toolCallId === "nat-browse-1" && u.status === "completed")).toBe(true);
      expect(toolUpdates.some((u) => u.toolCallId === "nat-search-1" && u.status === "completed")).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("settles ALL open native and MCP tool calls to failed on session/cancel", async () => {
    const dir = makeTempDir("gwa-w2a-cancel-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let resolveBlockedTurn!: () => void;
    const blockedTurn = new Promise<void>((resolve) => {
      resolveBlockedTurn = resolve;
    });

    const executor: PromptExecutor = {
      async runTurn({ session, onNativeToolUpdate, signal }) {
        // Simulate one open native tool call and one open MCP tool call
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "nat-orphan-1",
          namespace: "default_api",
          toolName: "execute_bash",
          explanation: "sleep 60",
          groupLabel: null,
          correlationHash: null,
        });
        session.onToolStart({
          toolCallId: "mcp-orphan-1",
          toolName: "bash",
          args: { command: "sleep 60" },
        });
        releaseTurn();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
          blockedTurn.then(resolve);
        });
        return { text: "", accountId: "mualim-pro", accountTier: "pro", status: "cancelled" };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      const promptPromise = acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Long work" }] },
      });

      await turnStarted;
      await acp.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      resolveBlockedTurn();
      await promptPromise;

      const updates = getSessionUpdates(out).map((u) => u.update);
      const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");
      expect(toolUpdates.some((u) => u.toolCallId === "nat-orphan-1" && u.status === "failed")).toBe(true);
      expect(toolUpdates.some((u) => u.toolCallId === "mcp-orphan-1" && u.status === "failed")).toBe(true);

      const idleUpdate = updates.filter((u) => u.sessionUpdate === "state_update").at(-1)!;
      expect(idleUpdate.state).toBe("idle");
      expect(idleUpdate.stopReason).toBe("cancelled");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("emits first-class subagent_update + session link + nested child tools in v2, and falls back to parent tool call in v1", async () => {
    const dir = makeTempDir("gwa-w2a-subagent-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onNativeToolUpdate, onSubagentUpdate, onChunk }) {
        onNativeToolUpdate?.({
          kind: "tool",
          callId: "parent-sub-1",
          correlationHash: "hash-sub-1",
          namespace: "default_api",
          toolName: "invoke_subagent",
          explanation: "Launch Codebase Researcher",
          groupLabel: null,
        });
        onSubagentUpdate?.({
          subagentCid: "sub_cid_999",
          correlationHash: "hash-sub-1",
          title: "Codebase Researcher",
          status: "running",
          statusCode: 1,
          completed: false,
          summary: "Scanning src/acp",
          nestedToolCount: 1,
          nestedTools: [
            {
              callId: "child-tool-1",
              namespace: "google",
              toolName: "search",
              explanation: "ACP v2 spec",
              groupLabel: null,
              correlationHash: null,
            },
          ],
        });
        onSubagentUpdate?.({
          subagentCid: "sub_cid_999",
          correlationHash: "hash-sub-1",
          title: "Codebase Researcher",
          status: "completed",
          statusCode: 2,
          completed: true,
          summary: "Finished scanning",
          nestedToolCount: 1,
          nestedTools: [
            {
              callId: "child-tool-1",
              namespace: "google",
              toolName: "search",
              explanation: "ACP v2 spec",
              groupLabel: null,
              correlationHash: null,
            },
          ],
        });
        onChunk("Subagent findings ready.");
        return { text: "Subagent findings ready.", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };

    try {
      // v2 client WITH capabilities.subagents: emits first-class subagent_update + session_message + child tools
      const outV2: Array<Record<string, unknown>> = [];
      const acpV2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV2.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2, capabilities: { subagents: {} } },
      });
      await acpV2.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sidV2 = (outV2.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV2, prompt: [{ type: "text", text: "Research" }] },
      });

      const envelopesV2 = getSessionUpdates(outV2);
      const subagentUpdates = envelopesV2.filter((e) => e.update.sessionUpdate === "subagent_update").map((e) => e.update);
      expect(subagentUpdates).toHaveLength(2);
      expect(subagentUpdates[0]).toMatchObject({
        sessionUpdate: "subagent_update",
        sessionId: "sub_cid_999",
        title: "Codebase Researcher",
        description: "Scanning src/acp",
        state: { state: "running" },
      });
      expect(subagentUpdates[1]).toMatchObject({
        sessionUpdate: "subagent_update",
        sessionId: "sub_cid_999",
        title: "Codebase Researcher",
        description: "Finished scanning",
        state: { state: "idle", stopReason: "end_turn" },
      });

      // On first announcement, session_message is emitted on subagentCid right after parent subagent_update
      const subUpdateIdx = envelopesV2.findIndex(
        (e) => e.sessionId === sidV2 && e.update.sessionUpdate === "subagent_update",
      );
      const sessionMsgIdx = envelopesV2.findIndex(
        (e) => e.sessionId === "sub_cid_999" && e.update.sessionUpdate === "session_message",
      );
      expect(subUpdateIdx).toBeGreaterThanOrEqual(0);
      expect(sessionMsgIdx).toBe(subUpdateIdx + 1);
      expect(envelopesV2[sessionMsgIdx]!.update).toEqual({
        sessionUpdate: "session_message",
        messageId: "parent-sub-1",
        senderSessionId: sidV2,
        recipientSessionId: "sub_cid_999",
        content: [{ type: "text", text: "Scanning src/acp" }],
      });

      // Child state_update(idle, end_turn) emitted on subagentCid when subagent settles
      const childIdle = envelopesV2.find(
        (e) => e.sessionId === "sub_cid_999" && e.update.sessionUpdate === "state_update",
      );
      expect(childIdle?.update).toEqual({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
      });

      // Parent invoke_subagent tool_call_update MUST NOT emit unsupported { type: "session" } content
      const parentToolUpdates = envelopesV2.filter(
        (e) =>
          e.sessionId === sidV2 &&
          e.update.sessionUpdate === "tool_call_update" &&
          e.update.toolCallId === "parent-sub-1",
      );
      expect(parentToolUpdates.some((e) => e.update.status === "completed")).toBe(true);
      for (const e of parentToolUpdates) {
        if (Array.isArray(e.update.content)) {
          expect(
            (e.update.content as Array<{ type?: string }>).some((c) => c.type === "session"),
          ).toBe(false);
        }
      }

      // Child nested tool projected onto sessionId: "sub_cid_999" and settled to completed when subagent finishes
      const childToolEvents = envelopesV2.filter(
        (e) => e.sessionId === "sub_cid_999" && e.update.sessionUpdate === "tool_call_update" && e.update.toolCallId === "child-tool-1",
      );
      expect(childToolEvents.length).toBeGreaterThanOrEqual(2);
      expect(childToolEvents.at(-1)!.update.status).toBe("completed");

      // v2 client WITHOUT capabilities.subagents (e.g. T3 Code): NO subagent_update or session_message; projects via parent tool_call_update
      const outV2NoSub: Array<Record<string, unknown>> = [];
      const acpV2NoSub = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV2NoSub.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV2NoSub.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2, info: { name: "t3-code", version: "0.0.0" } },
      });
      await acpV2NoSub.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sidV2NoSub = (outV2NoSub.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV2NoSub.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV2NoSub, prompt: [{ type: "text", text: "Research" }] },
      });

      const envelopesV2NoSub = getSessionUpdates(outV2NoSub);
      expect(envelopesV2NoSub.filter((e) => e.update.sessionUpdate === "subagent_update")).toHaveLength(0);
      expect(envelopesV2NoSub.filter((e) => e.update.sessionUpdate === "session_message")).toHaveLength(0);
      expect(envelopesV2NoSub.filter((e) => e.sessionId === "sub_cid_999")).toHaveLength(0);
      expect(
        envelopesV2NoSub.some(
          (e) =>
            e.sessionId === sidV2NoSub &&
            e.update.sessionUpdate === "tool_call_update" &&
            e.update.toolCallId === "parent-sub-1" &&
            e.update.status === "completed",
        ),
      ).toBe(true);

      // v1 client: NO subagent_update emitted; parent tool_call_update updated instead
      const outV1: Array<Record<string, unknown>> = [];
      const acpV1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV1.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV1.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await acpV1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sidV1 = (outV1.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV1, prompt: [{ type: "text", text: "Research" }] },
      });

      const envelopesV1 = getSessionUpdates(outV1);
      expect(envelopesV1.filter((e) => e.update.sessionUpdate === "subagent_update")).toHaveLength(0);
      expect(envelopesV1.some((e) => e.sessionId === sidV1 && e.update.toolCallId === "parent-sub-1" && e.update.status === "completed")).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("emits deduplicated plan_update in v2 and plan in v1", async () => {
    const dir = makeTempDir("gwa-w2a-plan-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onPlanUpdate, onChunk }) {
        const steps = [
          { label: "Inspect codebase", status: "completed" as const },
          { label: "Run tests", status: "in_progress" as const },
        ];
        onPlanUpdate?.(steps);
        // Duplicate snapshot should be deduplicated
        onPlanUpdate?.(steps);
        onPlanUpdate?.([
          { label: "Inspect codebase", status: "completed" as const },
          { label: "Run tests", status: "completed" as const },
        ]);
        onChunk("Plan complete.");
        return { text: "Plan complete.", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };

    try {
      // v2 client -> plan_update
      const outV2: Array<Record<string, unknown>> = [];
      const acpV2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV2.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acpV2.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acpV2.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sidV2 = (outV2.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV2, prompt: [{ type: "text", text: "Plan v2" }] },
      });

      const updatesV2 = getSessionUpdates(outV2).map((e) => e.update);
      const planUpdatesV2 = updatesV2.filter((u) => u.sessionUpdate === "plan_update");
      expect(planUpdatesV2).toHaveLength(2);
      expect(updatesV2.filter((u) => u.sessionUpdate === "plan")).toHaveLength(0);
      expect((planUpdatesV2[0]!.plan as { type: string; entries: unknown[] }).type).toBe("items");

      // v1 client without plan capability -> plan
      const outV1: Array<Record<string, unknown>> = [];
      const acpV1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV1.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acpV1.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
      await acpV1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sidV1 = (outV1.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sidV1, prompt: [{ type: "text", text: "Plan v1" }] },
      });

      const updatesV1 = getSessionUpdates(outV1).map((e) => e.update);
      const planUpdatesV1 = updatesV1.filter((u) => u.sessionUpdate === "plan");
      expect(planUpdatesV1).toHaveLength(2);
      expect((planUpdatesV1[0]!.entries as Array<{ priority: string }>)[0]!.priority).toBe("medium");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bridges confirmation cards via elicitation/create (form + url) and preserves failedWithoutStream action hints", async () => {
    const dir = makeTempDir("gwa-w2a-elicit-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const decisions: string[] = [];
    let mode: "allow" | "deny" | "browser_url" | "oauth" | "fallback_hint" = "allow";

    const executor: PromptExecutor = {
      async runTurn({ onConfirmCard, onChunk }) {
        if (mode === "allow") {
          const d = await onConfirmCard?.({
            card: { kind: "vm_internet", message: "Install pandas", header: "Enable VM Internet" },
            conversationUrl: "https://gemini.google.com/app/conv123",
          });
          decisions.push(String(d));
          onChunk("Allowed!");
          return { text: "Allowed!", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
        }
        if (mode === "deny") {
          const d = await onConfirmCard?.({
            card: { kind: "vm_internet", message: "Install untrusted package", header: "Enable VM Internet" },
            conversationUrl: "https://gemini.google.com/app/conv123",
          });
          decisions.push(String(d));
          return {
            text: "",
            accountId: "mualim-pro",
            accountTier: "pro",
            status: "error",
            errorMessage: "Confirmation card denied by user.",
          };
        }
        if (mode === "browser_url") {
          const d = await onConfirmCard?.({
            card: { kind: "browser_consent", message: "Visit example.com", header: "Cloud Browser", origin: "https://example.com" },
            conversationUrl: "https://gemini.google.com/app/conv123",
          });
          decisions.push(String(d));
          onChunk("Browser consented!");
          return { text: "Browser consented!", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
        }
        if (mode === "oauth") {
          const d = await onConfirmCard?.({
            card: { kind: "oauth", message: "Sign in to connect", header: "Connect Service", authUrl: "https://accounts.example.com/oauth" },
            conversationUrl: "https://gemini.google.com/app/conv123",
          });
          decisions.push(String(d));
          onChunk("OAuth completed!");
          return { text: "OAuth completed!", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
        }
        // failedWithoutStream with result.text carrying convUrl/authUrl action hint + errorMessage
        return {
          text: "Open https://accounts.example.com/oauth to authorize, then retry.",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "error",
          errorMessage: "OAuth authorization required.",
        };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const elicitationRequests: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => {
        const msg = JSON.parse(l) as Record<string, unknown>;
        out.push(msg);
        if (msg.method === "elicitation/create" && typeof msg.id === "number") {
          const reqId = msg.id;
          const params = msg.params as Record<string, unknown>;
          elicitationRequests.push(params);
          queueMicrotask(() => {
            if (params.mode === "url") {
              void acp.handleMessage({ jsonrpc: "2.0", id: reqId, result: { action: "accept" } });
            } else if (mode === "allow") {
              void acp.handleMessage({ jsonrpc: "2.0", id: reqId, result: { action: "accept", content: { decision: "allow" } } });
            } else {
              void acp.handleMessage({ jsonrpc: "2.0", id: reqId, result: { action: "accept", content: { decision: "deny" } } });
            }
          });
        }
      },
    });

    try {
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 2,
          clientCapabilities: { elicitation: { form: {}, url: {} } },
        },
      });
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      // 1. Form Allow
      mode = "allow";
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Need net" }] },
      });
      expect(decisions[0]).toBe("allow");
      expect(elicitationRequests[0]!.mode).toBe("form");
      const reqSchema = elicitationRequests[0]!.requestedSchema as {
        properties: { decision: { oneOf: Array<{ const: string; title: string }> } };
      };
      expect(reqSchema.properties.decision.oneOf).toEqual([
        { const: "allow", title: "Allow" },
        { const: "deny", title: "Deny" },
      ]);
      // v2 state_update transitions through requires_action
      const stateSeq = getSessionUpdates(out)
        .filter((e) => e.update.sessionUpdate === "state_update")
        .map((e) => e.update.state);
      expect(stateSeq).toContain("requires_action");

      // 2. Form Deny (text-confirmable vm_internet)
      mode = "deny";
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Deny net" }] },
      });
      expect(decisions[1]).toBe("deny");

      // 3. Non-text-confirmable browser_consent uses mode: "url" pointing to conversationUrl
      mode = "browser_url";
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 45,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Browse" }] },
      });
      expect(decisions[2]).toBe("allow");
      expect(elicitationRequests[2]!.mode).toBe("url");
      expect(elicitationRequests[2]!.url).toBe("https://gemini.google.com/app/conv123");
      expect(String(elicitationRequests[2]!.elicitationId)).toMatch(/^elicit-browser_consent-[0-9a-f-]{36}$/);

      // 4. OAuth URL + elicitation/complete
      mode = "oauth";
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "OAuth" }] },
      });
      expect(decisions[3]).toBe("allow");
      expect(elicitationRequests[3]!.mode).toBe("url");
      expect(elicitationRequests[3]!.url).toBe("https://accounts.example.com/oauth");
      expect(out.some((m) => m.method === "elicitation/complete")).toBe(true);

      // 5. failedWithoutStream preserves result.text action hint alongside errorMessage
      mode = "fallback_hint";
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Need OAuth hint" }] },
      });
      const errResp = out.find((m) => m.id === 6) as { error?: { message: string } };
      expect(errResp.error?.message).toContain("OAuth authorization required.");
      expect(errResp.error?.message).toContain("https://accounts.example.com/oauth");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("atomically persists mid-wave cursor (cid, rid, rcid, controlToken) via onStateChange and restores on session/load", async () => {
    const dir = makeTempDir("gwa-w2a-cursor-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    let midTurnPersistedControlToken: string | null | undefined;
    let midTurnPersistedRid: string | null | undefined;

    const executor: PromptExecutor = {
      async runTurn({ session, onStateChange, onChunk }) {
        session.assignedAccountId = "mualim-pro";
        session.setSlot({
          accountId: "mualim-pro",
          interactionMode: "task",
          conversationUrl: "https://gemini.google.com/u/1/devmode/c_wave42?pageId=none",
          lastSyncedMessageId: 0,
          cursorRid: "r_wave1",
          cursorRcid: "rc_wave1",
          controlToken: "ctrl_tok_abc123",
        });
        onStateChange?.();
        // Verify SQLite ALREADY has the mid-wave cursor + controlToken BEFORE runTurn returns
        const rows = db.getConversationSlots(session.sessionId);
        const taskRow = rows.find((r) => r.interaction_mode === "task");
        midTurnPersistedRid = taskRow?.cursor_rid;
        midTurnPersistedControlToken = taskRow?.control_token;

        onChunk("Wave complete.");
        return {
          text: "Wave complete.",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "ok",
          conversationUrl: "https://gemini.google.com/u/1/devmode/c_wave42?pageId=none",
          cursorRid: "r_wave1",
          cursorRcid: "rc_wave1",
          controlToken: "ctrl_tok_abc123",
        };
      },
    };

    try {
      const out1: Array<Record<string, unknown>> = [];
      const acp1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out1.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acp1.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: dir } });
      const sid = (out1.find((m) => m.id === 1)!.result as { sessionId: string }).sessionId;
      await acp1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/set_mode", params: { sessionId: sid, modeId: "task" } });
      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Multi-wave" }] },
      });

      expect(midTurnPersistedRid).toBe("r_wave1");
      expect(midTurnPersistedControlToken).toBe("ctrl_tok_abc123");

      // Reload into a brand-new AcpServer instance and verify controlToken is restored on the slot
      const out2: Array<Record<string, unknown>> = [];
      const acp2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out2.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acp2.handleMessage({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId: sid, cwd: dir } });
      const reloaded = acp2.getSession(sid)!;
      const slot = reloaded.getSlot("mualim-pro", "task");
      expect(slot?.conversationUrl).toBe("https://gemini.google.com/u/1/devmode/c_wave42?pageId=none");
      expect(slot?.cursorRid).toBe("r_wave1");
      expect(slot?.cursorRcid).toBe("rc_wave1");
      expect(slot?.controlToken).toBe("ctrl_tok_abc123");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sanitizeGeminiMarkdown strips [file-tag: ...] placeholders while preserving code blocks and inline code", () => {
    const raw = [
      "Here is the report:",
      "",
      "[file-tag: report.pdf]",
      "",
      "Inline example `[file-tag: keep-inline.pdf]` stays.",
      "",
      "```markdown",
      "[file-tag: keep-fenced.pdf]",
      "```",
    ].join("\n");

    const cleaned = sanitizeGeminiMarkdown(raw);
    expect(cleaned).not.toContain("[file-tag: report.pdf]");
    expect(cleaned).toContain("`[file-tag: keep-inline.pdf]`");
    expect(cleaned).toContain("[file-tag: keep-fenced.pdf]");
  });

  test("Wave 1C: parallel subagents consume FIFO invokeSubagentByHash queue and settle on session/cancel + session/close", async () => {
    const dir = makeTempDir("gwa-w1c-sub-fifo-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const executor: PromptExecutor = {
      async runTurn({ onNativeToolUpdate, onSubagentUpdate, signal }) {
        // Two parallel invoke_subagent calls sharing the SAME turn-scoped correlationHash without callId
        onNativeToolUpdate?.({
          kind: "tool",
          callId: null,
          correlationHash: "shared-turn-hash",
          namespace: "default_api",
          toolName: "invoke_subagent",
          explanation: "Subagent A",
          groupLabel: null,
        });
        onNativeToolUpdate?.({
          kind: "tool",
          callId: null,
          correlationHash: "shared-turn-hash",
          namespace: "default_api",
          toolName: "invoke_subagent",
          explanation: "Subagent B",
          groupLabel: null,
        });
        onSubagentUpdate?.({
          subagentCid: "sub_a",
          correlationHash: "shared-turn-hash",
          title: "Researcher A",
          status: "running",
          statusCode: 1,
          completed: false,
          summary: "Working on A",
          nestedToolCount: 0,
          nestedTools: [],
        });
        onSubagentUpdate?.({
          subagentCid: "sub_b",
          correlationHash: "shared-turn-hash",
          title: "Researcher B",
          status: "running",
          statusCode: 1,
          completed: false,
          summary: "Working on B",
          nestedToolCount: 0,
          nestedTools: [],
        });
        releaseTurn();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { text: "", accountId: "mualim-pro", accountTier: "pro", status: "cancelled" };
      },
    };

    const out: Array<Record<string, unknown>> = [];
    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => out.push(JSON.parse(l) as Record<string, unknown>),
    });

    try {
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2, capabilities: { subagents: {} } },
      });
      await acp.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      const p = acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Parallel subagents" }] },
      });
      await turnStarted;
      await acp.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      await p;

      const envelopes = getSessionUpdates(out);
      const msgA = envelopes.find((e) => e.sessionId === "sub_a" && e.update.sessionUpdate === "session_message");
      const msgB = envelopes.find((e) => e.sessionId === "sub_b" && e.update.sessionUpdate === "session_message");
      expect(msgA).toBeDefined();
      expect(msgB).toBeDefined();
      // Distinct parent toolCallIds from FIFO queue (and NOT native-shared-turn-hash)
      expect(msgA!.update.messageId).not.toBe(msgB!.update.messageId);
      expect(msgA!.update.messageId).not.toBe("native-shared-turn-hash");
      expect(msgB!.update.messageId).not.toBe("native-shared-turn-hash");

      // Both subagents settled with stopReason: "cancelled" on parent subagent_update AND child state_update
      for (const cid of ["sub_a", "sub_b"]) {
        expect(
          envelopes.some(
            (e) =>
              e.sessionId === sid &&
              e.update.sessionUpdate === "subagent_update" &&
              e.update.sessionId === cid &&
              (e.update.state as { state?: string; stopReason?: string })?.stopReason === "cancelled",
          ),
        ).toBe(true);
        expect(
          envelopes.some(
            (e) =>
              e.sessionId === cid &&
              e.update.sessionUpdate === "state_update" &&
              e.update.state === "idle" &&
              e.update.stopReason === "cancelled",
          ),
        ).toBe(true);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1C: v2 session/resume replayFrom emits _meta.isReplay, messageId, and replay_complete; no current_mode_update in v2", async () => {
    const dir = makeTempDir("gwa-w1c-replay-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onChunk, onThought }) {
        onThought?.("Thinking...");
        onChunk("Answer 1");
        return { text: "Answer 1", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };

    try {
      const out1: Array<Record<string, unknown>> = [];
      const acp1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out1.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acp1.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp1.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: dir } });
      const sid = (out1.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Question 1" }] },
      });

      // Thought chunk carries messageId in v2
      const thoughtChunk = getSessionUpdates(out1).find((e) => e.update.sessionUpdate === "agent_thought_chunk");
      expect(typeof thoughtChunk?.update.messageId).toBe("string");

      // Mode switch in v2 MUST NOT emit current_mode_update, and config_option_update uses configId
      out1.length = 0;
      await acp1.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/set_config_option",
        params: { sessionId: sid, configId: "mode", value: "task" },
      });
      const modeUpdates = getSessionUpdates(out1);
      expect(modeUpdates.filter((e) => e.update.sessionUpdate === "current_mode_update")).toHaveLength(0);
      const cfgUpdate = modeUpdates.find((e) => e.update.sessionUpdate === "config_option_update");
      expect((cfgUpdate!.update.configOptions as Array<{ configId?: string }>)[0]!.configId).toBe("model");
      const setCfgRes = out1.find((m) => m.id === 4)!.result as { configOptions: Array<{ configId?: string }> };
      expect(setCfgRes.configOptions[0]!.configId).toBe("model");

      // v2 session/resume WITH replayFrom replays messages with top-level _meta.isReplay + replay_complete BEFORE reply
      const out2: Array<Record<string, unknown>> = [];
      const acp2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => out2.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acp2.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp2.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/resume",
        params: { sessionId: sid, cwd: dir, replayFrom: { type: "beginning" } },
      });

      const replyIdx = out2.findIndex((m) => m.id === 2);
      const beforeReply = out2.slice(0, replyIdx).filter((m) => m.method === "session/update");
      const replayedChunks = beforeReply.filter((m) => {
        const u = (m.params as { update: Record<string, unknown> }).update;
        return u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk";
      });
      expect(replayedChunks).toHaveLength(2);
      for (const rc of replayedChunks) {
        const params = rc.params as { _meta?: { isReplay?: boolean }; update: Record<string, unknown> };
        expect(params._meta).toEqual({ isReplay: true });
        expect(params.update._meta).toBeUndefined();
        expect(typeof params.update.messageId).toBe("string");
      }
      const replayCompleteIdx = beforeReply.findIndex(
        (m) => (m.params as { update: Record<string, unknown> }).update.sessionUpdate === "replay_complete",
      );
      expect(replayCompleteIdx).toBeGreaterThan(0);

      // session/resume response uses configId in v2
      const resumeRes = out2[replyIdx]!.result as { configOptions: Array<{ configId?: string }> };
      expect(resumeRes.configOptions[0]!.configId).toBe("model");

      // session/resume WITHOUT replayFrom does NOT replay or emit replay_complete
      out2.length = 0;
      await acp2.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/resume",
        params: { sessionId: sid, cwd: dir },
      });
      const noReplayUpdates = getSessionUpdates(out2).map((e) => e.update.sessionUpdate);
      expect(noReplayUpdates).not.toContain("user_message_chunk");
      expect(noReplayUpdates).not.toContain("replay_complete");

      // T3 Code v2 client suppresses replay_complete to avoid _t3_unknown noise unless opted in
      const outT3: Array<Record<string, unknown>> = [];
      const acpT3 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outT3.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acpT3.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2, info: { name: "t3-code", version: "0.0.0" } },
      });
      await acpT3.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/resume",
        params: { sessionId: sid, cwd: dir, replayFrom: { type: "start" } },
      });
      const t3Updates = getSessionUpdates(outT3);
      expect(t3Updates.filter((e) => e._meta?.isReplay === true)).toHaveLength(2);
      expect(t3Updates.some((e) => e.update.sessionUpdate === "replay_complete")).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 1C: rollback-cancel emits state_update(idle, cancelled), v2 permission & diff shapes, error partial persistence, and slot fingerprint dedup", async () => {
    const dir = makeTempDir("gwa-w1c-misc-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    let releaseRollback!: () => void;
    const rollbackEntered = new Promise<void>((r) => {
      releaseRollback = r;
    });
    let allowRollbackFinish!: () => void;
    const rollbackGate = new Promise<void>((r) => {
      allowRollbackFinish = r;
    });

    const out: Array<Record<string, unknown>> = [];
    let permReqParams: Record<string, unknown> | null = null;
    const executor: PromptExecutor = {
      async releaseTab() {
        releaseRollback();
        await rollbackGate;
      },
      async runTurn({ session, onChunk, onNativeToolUpdate, onStateChange }) {
        // Test UTF-16-safe vm_bash preview slicing (emoji at boundary 64)
        const emojiCmd = "a".repeat(63) + "🚀" + "tail";
        onNativeToolUpdate?.({ kind: "vm_bash", command: emojiCmd, output: "x".repeat(3999) + "🚀end" });

        // Test v2 diff shape via session.onToolStart
        session.onToolStart({
          toolCallId: "v2-write-1",
          toolName: "write",
          args: { path: "hello.txt", content: "hello v2\n" },
        });
        session.onToolEvent({
          toolCallId: "v2-write-1",
          toolName: "write",
          target: "pi_sdk",
          args: { path: "hello.txt", content: "hello v2\n" },
          argTokens: 5,
          resultTokens: 2,
          durationMs: 1,
          isError: false,
          resultText: "ok",
        });

        // Test slot fingerprint dedup: calling onStateChange twice with identical slot only upserts once
        session.assignedAccountId = "mualim-pro";
        session.setSlot({
          accountId: "mualim-pro",
          interactionMode: "chat",
          conversationUrl: "https://gemini.google.com/app/dedup1",
          lastSyncedMessageId: 0,
          cursorRid: "r1",
          cursorRcid: "rc1",
          controlToken: "tok1",
        });
        onStateChange?.();
        onStateChange?.();

        // Test turnReachedGemini on failed tail reattach with partial text + submittedToGemini: true
        onChunk("Partial answer before tail error");
        return {
          text: "Partial answer before tail error",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "error",
          submittedToGemini: true,
          conversationUrl: "https://gemini.google.com/app/dedup1",
          cursorRid: "r1",
          cursorRcid: "rc1",
          controlToken: "tok1",
        };
      },
    };

    let upsertCount = 0;
    const origUpsert = db.upsertConversationSlot.bind(db);
    db.upsertConversationSlot = (slot) => {
      upsertCount += 1;
      return origUpsert(slot);
    };

    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => {
        const msg = JSON.parse(l) as Record<string, unknown>;
        out.push(msg);
        if (msg.method === "session/request_permission" && typeof msg.id === "number") {
          permReqParams = msg.params as Record<string, unknown>;
          const reqId = msg.id;
          queueMicrotask(() => {
            void acp.handleMessage({
              jsonrpc: "2.0",
              id: reqId,
              result: { outcome: { outcome: "selected", optionId: "allow_once" } },
            });
          });
        }
      },
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: dir, permissionMode: "supervised" },
      });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      // Test v2 session/request_permission shape
      const session = acp.getSession(sid)!;
      const allowed = await session.requestPermission("bash", { command: "echo hi" }, "perm-tc-1");
      expect(allowed).toBe(true);
      expect(permReqParams).toMatchObject({
        sessionId: sid,
        title: "Run: echo hi",
        subject: {
          type: "tool_call",
          toolCall: { toolCallId: "perm-tc-1", name: "bash", kind: "execute" },
        },
      });
      expect(permReqParams!.toolCall).toBeUndefined();

      // Run turn exercising v2 diff, UTF-16 slice, slot dedup, and partial error persistence
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "Do work" }] },
      });

      // Slot was upserted once during onStateChange (2nd identical onStateChange skipped),
      // and once at turn end when lastSyncedMessageId changed from 0 -> message id (NOT twice!)
      expect(upsertCount).toBe(2);

      // Partial error turn with submittedToGemini: true persisted messages and marked hasSentFirstTurn
      expect(session.hasSentFirstTurn).toBe(true);
      expect(db.getSessionMessages(sid, 10).some((m) => m.content.includes("Partial answer"))).toBe(true);

      // UTF-16-safe slice on vm_bash did not leave an unpaired high surrogate
      const bashUpdate = getSessionUpdates(out).find(
        (e) => e.update.sessionUpdate === "tool_call_update" && e.update.name === "vm.execute_bash",
      )!.update;
      const rawOut = String(bashUpdate.rawOutput);
      const lastCode = rawOut.charCodeAt(rawOut.length - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

      // v2 diff shape uses valid DiffChange.operation ("add") + DiffPatch { format: "git_patch", text }
      const writeUpdate = getSessionUpdates(out).find(
        (e) => e.update.sessionUpdate === "tool_call_update" && e.update.toolCallId === "v2-write-1",
      )!.update;
      const diffBlock = (writeUpdate.content as Array<Record<string, unknown>>)[0]!;
      expect(diffBlock.type).toBe("diff");
      expect(diffBlock.changes).toEqual([{ operation: "add", path: join(dir, "hello.txt") }]);
      const patchObj = diffBlock.patch as { format?: string; text?: string };
      expect(patchObj.format).toBe("git_patch");
      expect(patchObj.text).toContain("diff --git a/");
      expect(patchObj.text).toContain("new file mode 100644");
      expect(patchObj.text).toContain("--- /dev/null");
      expect(patchObj.text).toContain("+hello v2");

      // Rollback-cancel path emits state_update(idle, stopReason: "cancelled") before reply
      out.length = 0;
      const rollbackPrompt = acp.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: {
          sessionId: sid,
          prompt: [{ type: "text", text: "Context handoff (rollback to turn 1)\n\nRetry" }],
        },
      });
      await rollbackEntered;
      await acp.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      allowRollbackFinish();
      await rollbackPrompt;

      const rbReplyIdx = out.findIndex((m) => m.id === 4);
      const rbIdle = out
        .slice(0, rbReplyIdx)
        .filter((m) => m.method === "session/update")
        .map((m) => (m.params as { update: Record<string, unknown> }).update)
        .find((u) => u.sessionUpdate === "state_update" && u.state === "idle");
      expect(rbIdle).toEqual({
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "cancelled",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 2A: SessionContext.requestPermission propagates 4th signal -> $/cancel_request and guards stale state_update(running)", async () => {
    const dir = makeTempDir("gwa-w2a-perm-sig-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const out: Array<Record<string, unknown>> = [];
    const pendingPermIds: number[] = [];
    const executor: PromptExecutor = {
      async runTurn() {
        return { text: "ok", accountId: "mualim-pro", accountTier: "pro", status: "ok" };
      },
    };

    const acp = new AcpServer({
      config: cfg,
      telemetry: db,
      executor,
      writeLine: (l) => {
        const msg = JSON.parse(l) as Record<string, unknown>;
        out.push(msg);
        if (msg.method === "session/request_permission" && typeof msg.id === "number") {
          pendingPermIds.push(msg.id);
        }
      },
    });

    try {
      await acp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 2 } });
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: dir, permissionMode: "client-boundary" },
      });
      const sid = (out.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      const session = acp.getSession(sid)!;

      // 1. Aborting the 4th signal on requestPermission sends $/cancel_request and rejects cleanly
      const mcpAbort = new AbortController();
      const permPromise = session.requestPermission("bash", { command: "sleep 10" }, "tc-sig-1", mcpAbort.signal);
      expect(pendingPermIds).toHaveLength(1);
      const reqId1 = pendingPermIds[0]!;
      mcpAbort.abort();

      await expect(permPromise).rejects.toThrow(/cancelled/i);
      expect(
        out.some(
          (m) =>
            m.method === "$/cancel_request" &&
            (m.params as { requestId?: number })?.requestId === reqId1,
        ),
      ).toBe(true);

      // 2. When a permission response arrives with activeTurn == null, sendOutboundRequest finally MUST NOT emit stale state_update("running")
      out.length = 0;
      const permPromise2 = session.requestPermission("bash", { command: "echo ok" }, "tc-sig-2");
      const reqId2 = pendingPermIds[1]!;
      expect(session.activeTurn).toBeNull();
      await acp.handleMessage({
        jsonrpc: "2.0",
        id: reqId2,
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
      expect(await permPromise2).toBe(true);
      const runningAfterIdle = getSessionUpdates(out).filter(
        (e) => e.update.sessionUpdate === "state_update" && e.update.state === "running",
      );
      expect(runningAfterIdle).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Wave 3A: edit with missing preEditText emits modify + snippet patch (no add, no /dev/null, no fake @@ -1 hunks)", () => {
    const res = describeToolCall(
      "edit",
      {
        path: "/tmp/sample.ts",
        edits: [
          { oldText: "const a = 1;", newText: "const a = 2;" },
          { oldText: "const b = 3;", newText: "const b = 4;" },
        ],
      },
      "/tmp",
      { protocolVersion: 2 },
    );

    expect(res.content).toHaveLength(1);
    const diff = res.content![0] as {
      type: string;
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(diff.type).toBe("diff");
    expect(diff.changes).toEqual([{ operation: "modify", path: "/tmp/sample.ts" }]);
    expect(diff.patch?.format).toBe("snippet");
    expect(diff.patch?.text).toContain("-const a = 1;\n+const a = 2;");
    expect(diff.patch?.text).toContain("-const b = 3;\n+const b = 4;");
    expect(diff.patch?.text).not.toContain("--- /dev/null");
    expect(diff.patch?.text).not.toContain("@@ -1,");

    // Failed substring match with preEditText present also falls back to snippet
    const mismatchRes = describeToolCall(
      "edit",
      {
        path: "/tmp/sample.ts",
        edits: [{ oldText: "not found", newText: "replacement" }],
      },
      "/tmp",
      { protocolVersion: 2, preEditText: "const x = 1;\n" },
    );
    const mismatchDiff = mismatchRes.content![0] as {
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(mismatchDiff.changes).toEqual([{ operation: "modify", path: "/tmp/sample.ts" }]);
    expect(mismatchDiff.patch?.format).toBe("snippet");
    expect(mismatchDiff.patch?.text).not.toContain("@@ -1,");

    // Matched preEditText still emits full git_patch with operation: "modify"
    const matchedRes = describeToolCall(
      "edit",
      {
        path: "/tmp/sample.ts",
        edits: [{ oldText: "const x = 1;", newText: "const x = 2;" }],
      },
      "/tmp",
      { protocolVersion: 2, preEditText: "const x = 1;\n" },
    );
    const matchedDiff = matchedRes.content![0] as {
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(matchedDiff.changes).toEqual([{ operation: "modify", path: "/tmp/sample.ts" }]);
    expect(matchedDiff.patch?.format).toBe("git_patch");
    expect(matchedDiff.patch?.text).toContain("--- a/tmp/sample.ts\n+++ b/tmp/sample.ts");
    expect(matchedDiff.patch?.text).toContain("-const x = 1;\n+const x = 2;");
  });

  test("Wave 3A: write with empty content emits header-only git_patch with no @@ -0,0 +0,0 @@", () => {
    const res = describeToolCall(
      "write",
      { path: "/tmp/empty.ts", content: "" },
      "/tmp",
      { protocolVersion: 2 },
    );

    expect(res.content).toHaveLength(1);
    const diff = res.content![0] as {
      type: string;
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(diff.type).toBe("diff");
    expect(diff.changes).toEqual([{ operation: "add", path: "/tmp/empty.ts" }]);
    expect(diff.patch?.format).toBe("git_patch");
    expect(diff.patch?.text).toBe(
      [
        "diff --git a/tmp/empty.ts b/tmp/empty.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/tmp/empty.ts",
      ].join("\n"),
    );
    expect(diff.patch?.text).not.toContain("@@ -0,0 +0,0 @@");
  });

  test("Wave 3A: write and edit quote git_patch path headers containing spaces, quotes, or backslashes", () => {
    const spacedPath = "/tmp/my folder/hello world.ts";
    const writeRes = describeToolCall(
      "write",
      { path: spacedPath, content: "export const ok = true;\n" },
      "/tmp",
      { protocolVersion: 2 },
    );
    const writeDiff = writeRes.content![0] as {
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(writeDiff.changes).toEqual([{ operation: "add", path: spacedPath }]);
    expect(writeDiff.patch?.format).toBe("git_patch");
    expect(writeDiff.patch?.text).toContain(
      'diff --git "a/tmp/my folder/hello world.ts" "b/tmp/my folder/hello world.ts"',
    );
    expect(writeDiff.patch?.text).toContain("new file mode 100644\n--- /dev/null\n+++ \"b/tmp/my folder/hello world.ts\"");

    const editRes = describeToolCall(
      "edit",
      {
        path: spacedPath,
        edits: [{ oldText: "ok = true", newText: "ok = false" }],
      },
      "/tmp",
      { protocolVersion: 2, preEditText: "export const ok = true;\n" },
    );
    const editDiff = editRes.content![0] as {
      changes: Array<{ operation: string; path: string }>;
      patch?: { format: string; text: string };
    };
    expect(editDiff.changes).toEqual([{ operation: "modify", path: spacedPath }]);
    expect(editDiff.patch?.format).toBe("git_patch");
    expect(editDiff.patch?.text).toContain(
      'diff --git "a/tmp/my folder/hello world.ts" "b/tmp/my folder/hello world.ts"\n--- "a/tmp/my folder/hello world.ts"\n+++ "b/tmp/my folder/hello world.ts"',
    );
  });

  test("ACP v2 emits user_message ack before state_update(running) and state_update(idle) so T3 Code settles turns", async () => {
    const dir = makeTempDir("gwa-w2a-user-ack-");
    const db = new TelemetryDB(":memory:");
    const cfg = defaultConfig();
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const executor: PromptExecutor = {
      async runTurn({ onChunk }) {
        onChunk("Done!");
        return {
          text: "Done!",
          accountId: "mualim-pro",
          accountTier: "pro",
          status: "ok",
        };
      },
    };

    try {
      // v2 client: normal turn + slash command
      const outV2: Array<Record<string, unknown>> = [];
      const acpV2 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV2.push(JSON.parse(l) as Record<string, unknown>),
      });

      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 2,
          info: { name: "t3-code", version: "0.0.0" },
          capabilities: {},
        },
      });
      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: dir, mcpServers: [] },
      });
      const sessionId = (outV2.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;

      const promptBlocks = [{ type: "text", text: "Hello v2 turn" }];
      const beforeTurn = outV2.length;
      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: promptBlocks },
      });

      const turnUpdates = getSessionUpdates(outV2.slice(beforeTurn)).map((u) => u.update);
      const userMsgIdx = turnUpdates.findIndex((u) => u.sessionUpdate === "user_message");
      const runningIdx = turnUpdates.findIndex(
        (u) => u.sessionUpdate === "state_update" && u.state === "running",
      );
      const idleIdx = turnUpdates.findIndex(
        (u) => u.sessionUpdate === "state_update" && u.state === "idle",
      );
      expect(userMsgIdx).toBeGreaterThanOrEqual(0);
      expect(runningIdx).toBeGreaterThan(userMsgIdx);
      expect(idleIdx).toBeGreaterThan(runningIdx);
      expect(turnUpdates[userMsgIdx]).toMatchObject({
        sessionUpdate: "user_message",
        content: promptBlocks,
      });
      expect(typeof turnUpdates[userMsgIdx]?.messageId).toBe("string");

      // Local slash command also emits user_message before running/idle
      const beforeSlash = outV2.length;
      const slashPrompt = [{ type: "text", text: "/model" }];
      await acpV2.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "session/prompt",
        params: { sessionId, prompt: slashPrompt },
      });
      const slashUpdates = getSessionUpdates(outV2.slice(beforeSlash)).map((u) => u.update);
      expect(slashUpdates.findIndex((u) => u.sessionUpdate === "user_message")).toBe(0);
      expect(slashUpdates[0]).toMatchObject({
        sessionUpdate: "user_message",
        content: slashPrompt,
      });

      // v1 client: never emits user_message
      const outV1: Array<Record<string, unknown>> = [];
      const acpV1 = new AcpServer({
        config: cfg,
        telemetry: db,
        executor,
        writeLine: (l) => outV1.push(JSON.parse(l) as Record<string, unknown>),
      });
      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientInfo: { name: "legacy", version: "1.0.0" } },
      });
      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: { cwd: dir, mcpServers: [] },
      });
      const v1SessionId = (outV1.find((m) => m.id === 2)!.result as { sessionId: string }).sessionId;
      await acpV1.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: v1SessionId, prompt: promptBlocks },
      });
      const v1Updates = getSessionUpdates(outV1).map((u) => u.update);
      expect(v1Updates.some((u) => u.sessionUpdate === "user_message")).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
