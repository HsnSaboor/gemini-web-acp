import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../src/config.ts";
import { SessionContext } from "../src/acp/session.ts";
import { parseSseJsonRpcResponse } from "../src/mcp/http-client.ts";
import { startMcpServer, type RunningMcpServer } from "../src/mcp/server.ts";
import { TelemetryDB } from "../src/telemetry/db.ts";

describe("streamable HTTP MCP server (2026-07-28 + 2025-11-25)", () => {
  let cwd = "";
  let db: TelemetryDB;
  let session: SessionContext;
  let server: RunningMcpServer;

  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), "gemini-acp-mcp-"));
    writeFileSync(join(cwd, "note.txt"), "hello mcp\n");
    const cfg = defaultConfig("test-secret-0123456789abcdef");
    cfg.mcp.port = 0;
    cfg.mcp.load_pi_extensions = false;
    db = new TelemetryDB(":memory:");
    session = await SessionContext.create({ cwd, config: cfg });
    session.beginTurn("read note.txt");
    server = startMcpServer({
      config: cfg.mcp,
      telemetry: db,
      getSession: (id) => (!id || id === session.sessionId ? session : null),
    });
  });

  afterAll(() => {
    server.stop();
    session.dispose();
    db.close();
    rmSync(cwd, { recursive: true, force: true });
  });

  test("rejects bad secret with 401 and GET with 405", async () => {
    const bad = await fetch(`http://127.0.0.1:${server.port}/mcp/wrong`, { method: "POST" });
    expect(bad.status).toBe(401);
    const get = await fetch(server.url, { method: "GET" });
    expect(get.status).toBe(405);
  });

  test("supports MCP 2026-07-28 server/discover and stateless _meta envelope", async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", "Mcp-Method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
    });
    const body = (await res.json()) as {
      result: { supportedVersions: string[]; _meta: Record<string, unknown> };
    };
    expect(body.result.supportedVersions).toContain("2026-07-28");
    expect(body.result._meta["io.modelcontextprotocol/serverInfo"]).toBeDefined();
  });

  test("supports initialize, tools/list annotations, and tools/call telemetry", async () => {
    const initRes = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      }),
    });
    const initJson = (await initRes.json()) as { result: { protocolVersion: string } };
    expect(initJson.result.protocolVersion).toBe("2025-11-25");

    const listRes = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }> };
    };
    const readTool = listJson.result.tools.find((t) => t.name === "read")!;
    expect(readTool.annotations.readOnlyHint).toBe(true);
    expect(readTool.annotations.destructiveHint).toBe(false);

    const callRes = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "read",
          arguments: { path: "note.txt", session_id: session.sessionId },
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ text: string }>; _meta: Record<string, unknown> };
    };
    expect(callJson.result.content[0]?.text).toContain("hello mcp");
    expect(callJson.result._meta["io.modelcontextprotocol/serverInfo"]).toBeDefined();
    expect(session.activeTurn?.mcpCallCount).toBe(1);
    expect(session.activeTurn?.mcpResultTokens).toBeGreaterThan(0);
  });

  test("stale session_id falls back to the active local session instead of erroring", async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "read", arguments: { path: "note.txt", session_id: "sess-stale-000" } },
      }),
    });
    const json = (await res.json()) as { result?: { content?: Array<{ text?: string }> } };
    expect(json.result?.content?.[0]?.text ?? "").toContain("hello mcp");
  });

  test("queues tool-returned images once per turn (deduped) for DevMode visual relay", async () => {
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    writeFileSync(join(cwd, "dot.png"), Buffer.from(png1x1, "base64"));
    const req = () =>
      fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "read", arguments: { path: "dot.png", session_id: session.sessionId } },
        }),
      }).then((r) => r.json() as Promise<{ result: { content: Array<{ type: string; text?: string; mimeType?: string }> } }>);

    const first = await req();
    // Base64 image block is stripped from the wire once staged to disk for CDP visual relay
    // (eliminating multi-MB cloudflared tunnel bloat), while the relay notice text is preserved.
    expect(first.result.content.some((b) => b.type === "image")).toBe(false);
    expect(first.result.content.some((b) => b.type === "text" && (b.text ?? "").includes("queued for visual attachment"))).toBe(true);

    // Calling read on the same image a second time in the same turn is deduplicated.
    await req();
    const drained = session.drainToolImages();
    expect(drained.length).toBe(1);
    expect(drained[0]?.toolName).toBe("read");
    expect(session.drainToolImages()).toEqual([]);
  });

  test("routes tools/call from primary hub to peer process on EADDRINUSE", async () => {
    const peerCwd = mkdtempSync(join(tmpdir(), "gemini-acp-peer-"));
    writeFileSync(join(peerCwd, "peer.txt"), "from peer session\n");
    const cfg = defaultConfig("test-secret-0123456789abcdef");
    cfg.mcp.port = server.port; // Force collision with primary server.
    cfg.mcp.load_pi_extensions = false;
    const peerSession = await SessionContext.create({ cwd: peerCwd, config: cfg });
    peerSession.beginTurn("read peer.txt");
    const peer = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (id === peerSession.sessionId ? peerSession : null),
    });
    try {
      expect(peer.isPrimary).toBe(false);
      expect(peer.port).not.toBe(server.port);
      await peer.registerSession(peerSession.sessionId);

      const res = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "read",
            arguments: { path: "peer.txt", session_id: peerSession.sessionId },
          },
        }),
      });
      const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
      expect(json.result.content[0]?.text).toContain("from peer session");

      // Cross-worktree protection: when multiple sessions exist (primary + peer), an unknown
      // explicit session_id MUST fail cleanly instead of silently executing in another repo!
      const badRes = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: {
            name: "read",
            arguments: { path: "note.txt", session_id: "sess-nonexistent-worktree" },
          },
        }),
      });
      const badJson = (await badRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(badJson.result.isError).toBe(true);
      expect(badJson.result.content[0]?.text).toContain("refusing cross-worktree fallback");

      await peer.unregisterSession(peerSession.sessionId);
    } finally {
      peer.stop();
      peerSession.dispose();
      rmSync(peerCwd, { recursive: true, force: true });
    }
  });

  test("auto-promotes a surviving peer when primary exits and re-registers sibling peer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-elect-"));
    writeFileSync(join(dir, "a.txt"), "from-primary\n");
    writeFileSync(join(dir, "p1.txt"), "from-peer-1\n");
    writeFileSync(join(dir, "p2.txt"), "from-peer-2\n");
    const secret = "elect-secret-0123456789abcdef";
    const baseCfg = defaultConfig(secret);
    baseCfg.mcp.port = 0;
    baseCfg.mcp.load_pi_extensions = false;

    const s0 = await SessionContext.create({ cwd: dir, config: baseCfg });
    const s1 = await SessionContext.create({ cwd: dir, config: baseCfg });
    const s2 = await SessionContext.create({ cwd: dir, config: baseCfg });
    s0.beginTurn("a");
    s1.beginTurn("p1");
    s2.beginTurn("p2");

    const primary = startMcpServer({ config: baseCfg.mcp, getSession: (id) => (id === s0.sessionId ? s0 : null) });
    const fixedPort = primary.port;
    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = fixedPort;
    peerCfg.mcp.load_pi_extensions = false;
    const p1 = startMcpServer({ config: peerCfg.mcp, getSession: (id) => (id === s1.sessionId ? s1 : null) });
    const p2 = startMcpServer({ config: peerCfg.mcp, getSession: (id) => (id === s2.sessionId ? s2 : null) });
    try {
      await p1.registerSession(s1.sessionId);
      await p2.registerSession(s2.sessionId);
      expect(p1.isPrimary).toBe(false);
      expect(p2.isPrimary).toBe(false);

      // Kill primary — one peer MUST win :fixedPort and the other MUST re-register.
      primary.stop();

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !p1.isPrimary && !p2.isPrimary) {
        await Bun.sleep(100);
      }
      expect(Number(p1.isPrimary) + Number(p2.isPrimary)).toBe(1);
      const winner = p1.isPrimary ? p1 : p2;
      expect(winner.port).toBe(fixedPort);

      // Allow sibling peer to finish re-registering (at most one 1s monitor tick).
      const callFixed = async (file: string, sid: string) => {
        const r = await fetch(`http://127.0.0.1:${fixedPort}/mcp/${secret}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "read", arguments: { path: file, session_id: sid } },
          }),
        });
        return (await r.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      };

      let j1 = await callFixed("p1.txt", s1.sessionId);
      let j2 = await callFixed("p2.txt", s2.sessionId);
      if (j1.result.isError || j2.result.isError) {
        await Bun.sleep(1300);
        j1 = await callFixed("p1.txt", s1.sessionId);
        j2 = await callFixed("p2.txt", s2.sessionId);
      }
      expect(j1.result.content[0]?.text).toContain("from-peer-1");
      expect(j2.result.content[0]?.text).toContain("from-peer-2");
    } finally {
      p1.stop();
      p2.stop();
      primary.stop();
      s0.dispose();
      s1.dispose();
      s2.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("forwards tools/list and sessionless tools/call to peer when primary has no local sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gemini-acp-empty-hub-"));
    writeFileSync(join(dir, "solo.txt"), "peer-only-content\n");
    const secret = "empty-hub-secret-0123456789";
    const baseCfg = defaultConfig(secret);
    baseCfg.mcp.port = 0;
    baseCfg.mcp.load_pi_extensions = false;

    const primary = startMcpServer({ config: baseCfg.mcp, getSession: () => null });
    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = primary.port;
    peerCfg.mcp.load_pi_extensions = false;
    const peerSess = await SessionContext.create({ cwd: dir, config: peerCfg });
    peerSess.beginTurn("solo");
    const peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: (id) => (!id || id === peerSess.sessionId ? peerSess : null),
    });
    try {
      await peer.registerSession(peerSess.sessionId);
      const listRes = await fetch(primary.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.some((t) => t.name === "read")).toBe(true);

      const callRes = await fetch(primary.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "read", arguments: { path: "solo.txt" } },
        }),
      });
      const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
      expect(callJson.result.content[0]?.text).toContain("peer-only-content");
    } finally {
      peer.stop();
      primary.stop();
      peerSess.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces Origin DNS-rebinding check, MCP-Protocol-Version validation, resultType:complete, batch rejection, and SSE parsing", async () => {
    // Untrusted Origin -> 403
    const badOrigin = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(badOrigin.status).toBe(403);

    // Trusted Origin + MCP-Protocol-Version: 2026-07-28 -> 200 with resultType: "complete"
    const goodModern = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://gemini.google.com",
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    expect(goodModern.status).toBe(200);
    const modernJson = (await goodModern.json()) as { result: { resultType?: string } };
    expect(modernJson.result.resultType).toBe("complete");

    // Unrecognized MCP-Protocol-Version -> 400
    const badVer = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-protocol-version": "1999-01-01" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    });
    expect(badVer.status).toBe(400);

    // JSON-RPC batch array -> 400 / -32600
    const batchRes = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 4, method: "ping" }]),
    });
    expect(batchRes.status).toBe(400);
    const batchJson = (await batchRes.json()) as { error: { code: number } };
    expect(batchJson.error.code).toBe(-32600);

    // SSE multi-event parser matches id and ignores non-message events
    const sseBody = [
      "event: progress",
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0",',
      'data: "id":42,"result":{"ok":true}}',
      "",
      "event: message",
      'data: {"jsonrpc":"2.0","id":99,"result":{"ok":false}}',
      "",
    ].join("\n");
    const parsed = parseSseJsonRpcResponse<{ ok: boolean }>(sseBody, 42);
    expect(parsed.id).toBe(42);
    expect(parsed.result?.ok).toBe(true);
  });
});
