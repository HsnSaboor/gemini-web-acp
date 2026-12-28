import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("lazy imports & cold startup memory", () => {
  test("importing pi-bridge and creating a bridge does NOT eagerly load @earendil-works/pi-coding-agent until a Pi SDK tool executes", () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-lazy-"));
    try {
      writeFileSync(join(dir, "hello.txt"), "lazy-load-ok\n");
      const script = `
        const mod = await import("./src/mcp/pi-bridge.ts");
        const afterImport = {
          loaded: mod.isPiSdkLoaded(),
          rssMiB: +(process.memoryUsage().rss / 1048576).toFixed(1),
        };
        const bridge = mod.createPiBridge(${JSON.stringify(dir)}, { softTimeoutSec: 2 });
        const toolNames = bridge.tools.map((t) => t.name);
        const afterCreate = {
          loaded: mod.isPiSdkLoaded(),
          toolCount: toolNames.length,
        };
        // Running bash uses local truncateTail and must still not load pi-coding-agent.
        const bashTool = bridge.tools.find((t) => t.name === "bash");
        const bashRes = await bashTool.execute({ command: "echo ok" }, { cwd: ${JSON.stringify(dir)}, sessionId: "s-lazy", delegationDepth: 0 });
        const afterBash = {
          loaded: mod.isPiSdkLoaded(),
          bashText: bashRes.content[0]?.text ?? "",
        };
        // Executing a Pi SDK tool triggers lazy loading.
        const readTool = bridge.tools.find((t) => t.name === "read");
        const readRes = await readTool.execute({ path: "hello.txt" }, { cwd: ${JSON.stringify(dir)}, sessionId: "s-lazy", delegationDepth: 0 });
        const afterRead = {
          loaded: mod.isPiSdkLoaded(),
          readText: readRes.content[0]?.text ?? "",
        };
        bridge.dispose();
        console.log(JSON.stringify({ afterImport, afterCreate, afterBash, afterRead, toolNames }));
      `;
      const proc = Bun.spawnSync(["bun", "-e", script], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(proc.stdout.toString().trim()) as {
        afterImport: { loaded: boolean; rssMiB: number };
        afterCreate: { loaded: boolean; toolCount: number };
        afterBash: { loaded: boolean; bashText: string };
        afterRead: { loaded: boolean; readText: string };
        toolNames: string[];
      };
      expect(out.afterImport.loaded).toBe(false);
      expect(out.afterCreate.loaded).toBe(false);
      expect(out.afterCreate.toolCount).toBe(10);
      expect(out.toolNames).toEqual(
        expect.arrayContaining(["read", "edit", "write", "grep", "find", "ls", "bash", "bash_poll", "bash_kill", "read_files"]),
      );
      expect(out.afterBash.loaded).toBe(false);
      expect(out.afterBash.bashText).toContain("ok");
      expect(out.afterRead.loaded).toBe(true);
      expect(out.afterRead.readText).toContain("lazy-load-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SessionContext.create stays lazy for @earendil-works/pi-coding-agent and releases buffers on dispose()", () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-sess-lazy-"));
    try {
      const script = `
        const { defaultConfig } = await import("./src/config.ts");
        const { isPiSdkLoaded } = await import("./src/mcp/pi-bridge.ts");
        const { SessionContext } = await import("./src/acp/session.ts");
        const cfg = defaultConfig("test-secret");
        cfg.mcp.load_pi_extensions = false;
        cfg.mcp.load_user_mcp = false;
        const session = await SessionContext.create({ cwd: ${JSON.stringify(dir)}, config: cfg });
        const loadedAfterSessionCreate = isPiSdkLoaded();
        const toolNames = session.getTools().map((t) => t.name);
        session.beginTurn("test prompt");
        session.pendingCompactionSummary = "large summary";
        session.dispose();
        console.log(JSON.stringify({
          loadedAfterSessionCreate,
          hasRead: toolNames.includes("read"),
          hasCodemode: toolNames.includes("codemode"),
          activeTurnAfterDispose: session.activeTurn,
          activeTurnUuidAfterDispose: session.activeTurnUuid,
          compactionAfterDispose: session.pendingCompactionSummary,
          slotsAfterDispose: session.conversationSlots.size,
        }));
      `;
      const proc = Bun.spawnSync(["bun", "-e", script], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(proc.stdout.toString().trim()) as {
        loadedAfterSessionCreate: boolean;
        hasRead: boolean;
        hasCodemode: boolean;
        activeTurnAfterDispose: unknown;
        activeTurnUuidAfterDispose: unknown;
        compactionAfterDispose: unknown;
        slotsAfterDispose: number;
      };
      expect(out.loadedAfterSessionCreate).toBe(false);
      expect(out.hasRead).toBe(true);
      expect(out.hasCodemode).toBe(true);
      expect(out.activeTurnAfterDispose).toBeNull();
      expect(out.activeTurnUuidAfterDispose).toBeNull();
      expect(out.compactionAfterDispose).toBeNull();
      expect(out.slotsAfterDispose).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("static PI_TOOL_SPECS descriptions and inputSchemas match @earendil-works/pi-coding-agent verbatim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-schema-parity-"));
    try {
      const [{ createPiBridge }, sdk] = await Promise.all([
        import("../src/mcp/pi-bridge.ts"),
        import("@earendil-works/pi-coding-agent"),
      ]);
      const bridge = createPiBridge(dir, { softTimeoutSec: 2 });
      try {
        const expectedTools = [
          { name: "read", real: sdk.createReadTool(dir) },
          { name: "edit", real: sdk.createEditTool(dir) },
          { name: "write", real: sdk.createWriteTool(dir) },
          { name: "grep", real: sdk.createGrepTool(dir) },
          { name: "find", real: sdk.createFindTool(dir) },
          { name: "ls", real: sdk.createLsTool(dir) },
        ] as const;

        for (const { name, real } of expectedTools) {
          const specTool = bridge.tools.find((t) => t.name === name);
          expect(specTool).toBeDefined();
          expect(specTool!.description).toBe(real.description);
          expect(specTool!.inputSchema).toEqual(JSON.parse(JSON.stringify(real.parameters)));
        }
      } finally {
        bridge.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SessionContext.dispose() causes subsequent requestPermission() calls to return false (never auto-approve)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-dispose-perm-"));
    try {
      const [{ defaultConfig }, { SessionContext }] = await Promise.all([
        import("../src/config.ts"),
        import("../src/acp/session.ts"),
      ]);
      const cfg = defaultConfig("test-secret");
      cfg.mcp.load_pi_extensions = false;
      cfg.mcp.load_user_mcp = false;

      // 1. Even in full-access mode (where requestPermission normally auto-approves), dispose() must deny.
      const fullAccessSession = await SessionContext.create({
        cwd: dir,
        config: cfg,
        permissionMode: "full-access",
      });
      expect(await fullAccessSession.requestPermission("bash", { command: "echo hi" })).toBe(true);
      fullAccessSession.dispose();
      expect(await fullAccessSession.requestPermission("bash", { command: "rm -rf /tmp/x" })).toBe(false);

      // 2. With an askPermission callback (which gets cleared on dispose()), dispose() must deny instead of falling back to !this.askPermission -> true.
      let askCalls = 0;
      const gatedSession = await SessionContext.create({
        cwd: dir,
        config: cfg,
        permissionMode: "client-boundary",
        askPermission: async () => {
          askCalls += 1;
          return "allow_always";
        },
      });
      expect(await gatedSession.requestPermission("write", { path: "a.txt", content: "x" })).toBe(true);
      expect(askCalls).toBe(1);
      gatedSession.dispose();
      expect(await gatedSession.requestPermission("write", { path: "a.txt", content: "y" })).toBe(false);
      expect(askCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
