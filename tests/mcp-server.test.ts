import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, normalizeRemotePeers } from "../src/config.ts";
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

  test("supports MCP 2026-07-28 server/discover, ttlMs/cacheScope, and stateless _meta envelope", async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: {
        supportedVersions: string[];
        ttlMs?: number;
        cacheScope?: string;
        _meta: Record<string, { name?: string; version?: string }>;
      };
    };
    expect(body.result.supportedVersions).toContain("2026-07-28");
    expect(body.result.ttlMs).toBe(0);
    expect(body.result.cacheScope).toBe("private");
    expect(body.result._meta["io.modelcontextprotocol/serverInfo"]?.version).toBe("2.0.0");

    const modernListRes = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(modernListRes.status).toBe(200);
    const modernListJson = (await modernListRes.json()) as {
      result: { ttlMs?: number; cacheScope?: string; tools: Array<{ name: string }> };
    };
    expect(modernListJson.result.ttlMs).toBe(0);
    expect(modernListJson.result.cacheScope).toBe("private");
    expect(modernListJson.result.tools.some((t) => t.name === "read")).toBe(true);
  });

  test("enforces SEP-2243 headers on MCP 2026-07-28 requests (-32020) while keeping 2025-* legacy compatible", async () => {
    // Missing MCP-Protocol-Version on server/discover
    const missingVer = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", "Mcp-Method": "server/discover" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "server/discover", params: {} }),
    });
    expect(missingVer.status).toBe(400);
    expect(((await missingVer.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Missing Mcp-Method on modern ping
    const missingMethod = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", "MCP-Protocol-Version": "2026-07-28" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
    });
    expect(missingMethod.status).toBe(400);
    expect(((await missingMethod.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Mismatched Mcp-Method
    const badMethod = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }),
    });
    expect(badMethod.status).toBe(400);
    expect(((await badMethod.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Missing Mcp-Name on modern tools/call
    const missingName = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "read", arguments: { path: "note.txt", session_id: session.sessionId } },
      }),
    });
    expect(missingName.status).toBe(400);
    expect(((await missingName.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Mismatched Mcp-Name on modern tools/call
    const badName = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "write",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "read", arguments: { path: "note.txt", session_id: session.sessionId } },
      }),
    });
    expect(badName.status).toBe(400);
    expect(((await badName.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Base64-encoded Mcp-Name matching body.params.name succeeds
    const b64Read = `=?base64?${Buffer.from("read", "utf8").toString("base64")}?=`;
    const okB64Name = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": b64Read,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "read", arguments: { path: "note.txt", session_id: session.sessionId } },
      }),
    });
    expect(okB64Name.status).toBe(200);
    const okB64Json = (await okB64Name.json()) as { result?: { isError?: boolean } };
    expect(okB64Json.result?.isError).toBeFalsy();

    // Base64-encoded Mcp-Name mismatching body.params.name fails with 400 / -32020
    const b64Write = `=?base64?${Buffer.from("write", "utf8").toString("base64")}?=`;
    const badB64Name = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": b64Write,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "read", arguments: { path: "note.txt", session_id: session.sessionId } },
      }),
    });
    expect(badB64Name.status).toBe(400);
    expect(((await badB64Name.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // notifications/initialized returns 202 even with 2026-07-28 and no Mcp-Method header
    const notifNoMethod = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifNoMethod.status).toBe(202);

    // Notification WITH mismatched Mcp-Method still rejects with 400 / -32020
    const notifBadMethod = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifBadMethod.status).toBe(400);
    expect(((await notifBadMethod.json()) as { error: { code: number } }).error.code).toBe(-32020);

    // Tolerate omitted Mcp-Method on server/discover when MCP-Protocol-Version is 2026-07-28
    const discoverNoMethod = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 17, method: "server/discover", params: {} }),
    });
    expect(discoverNoMethod.status).toBe(200);
    const discoverJson = (await discoverNoMethod.json()) as { result: { supportedVersions: string[] } };
    expect(discoverJson.result.supportedVersions).toContain("2026-07-28");
  });

  test("caps initialize protocolVersion negotiation to 2025-11-25 (never echoes 2026-07-28)", async () => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "initialize",
        params: { protocolVersion: "2026-07-28" },
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { protocolVersion: string } };
    expect(json.result.protocolVersion).toBe("2025-11-25");
  });

  test("invokes onPromoted and exposes secret when peer promotes to primary", async () => {
    const secret = "promote-secret-0123456789";
    const primaryCfg = defaultConfig(secret);
    primaryCfg.mcp.port = 0;
    const primary = startMcpServer({
      config: primaryCfg.mcp,
      getSession: () => null,
    });
    let promotedCount = 0;
    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = primary.port;
    const peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: () => null,
      onPromoted: () => {
        promotedCount += 1;
      },
    });
    try {
      expect(primary.secret).toBe(secret);
      expect(peer.secret).toBe(secret);
      expect(peer.isPrimary).toBe(false);
      primary.stop();
      const deadline = Date.now() + 6_000;
      while (!peer.isPrimary && Date.now() < deadline) {
        await Bun.sleep(100);
      }
      expect(peer.isPrimary).toBe(true);
      expect(promotedCount).toBe(1);
    } finally {
      peer.stop();
      primary.stop();
    }
  });

  test("serves GET /internal/botguard-token on primary hub only with localhost/auth guards", async () => {
    const secret = "bg-hub-secret-0123456789";
    const bgCfg = defaultConfig(secret);
    bgCfg.mcp.port = 0;
    let calls = 0;
    const primary = startMcpServer({
      config: bgCfg.mcp,
      getSession: () => null,
      getBotGuardToken: async () => {
        calls += 1;
        return { response: "tok-warm-abc", salt: "salt-123" };
      },
    });
    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = primary.port;
    const peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: () => null,
      getBotGuardToken: async () => ({ response: "tok-peer", salt: "salt-peer" }),
    });
    try {
      const unauthRes = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`);
      expect(unauthRes.status).toBe(401);
      expect(calls).toBe(0);

      const okSecretHeader = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`, {
        headers: { "x-gemini-acp-secret": secret },
      });
      expect(okSecretHeader.status).toBe(200);
      expect(await okSecretHeader.json()).toEqual({ ok: true, token: { response: "tok-warm-abc", salt: "salt-123" } });
      expect(calls).toBe(1);

      const okBearer = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`, {
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(okBearer.status).toBe(200);

      const badAuth = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`, {
        headers: { authorization: "Bearer wrong-secret" },
      });
      expect(badAuth.status).toBe(401);

      const badOrigin = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`, {
        headers: { origin: "https://gemini.google.com", "x-gemini-acp-secret": secret },
      });
      expect(badOrigin.status).toBe(403);

      const badMethod = await fetch(`http://127.0.0.1:${primary.port}/internal/botguard-token`, { method: "POST" });
      expect(badMethod.status).toBe(405);

      expect(peer.isPrimary).toBe(false);
      const peerRes = await fetch(`http://127.0.0.1:${peer.port}/internal/botguard-token`, {
        headers: { "x-gemini-acp-secret": secret },
      });
      expect(peerRes.status).toBe(404);
    } finally {
      peer.stop();
      primary.stop();
    }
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
    const initJson = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string; version: string } };
    };
    expect(initJson.result.protocolVersion).toBe("2025-11-25");
    expect(initJson.result.serverInfo.version).toBe("2.0.0");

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

    const beforeCalls = session.activeTurn?.mcpCallCount ?? 0;
    const beforeTokens = session.activeTurn?.mcpResultTokens ?? 0;
    const callRes = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "read",
      },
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
    expect(session.activeTurn?.mcpCallCount).toBe(beforeCalls + 1);
    expect(session.activeTurn?.mcpResultTokens).toBeGreaterThan(beforeTokens);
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
    // Base64 image block is stripped from the wire once staged to disk for browserless HTTP visual relay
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

    // Trusted Origin + MCP-Protocol-Version: 2026-07-28 + Mcp-Method -> 200 with resultType: "complete"
    const goodModern = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://gemini.google.com",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "ping",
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

  test("standalone hub (preferPeers) routes 1 peer cleanly and enforces session_id across 2+ peers", async () => {
    const hubDir = mkdtempSync(join(tmpdir(), "gemini-acp-hub-"));
    const peer1Dir = mkdtempSync(join(tmpdir(), "gemini-acp-p1-"));
    const peer2Dir = mkdtempSync(join(tmpdir(), "gemini-acp-p2-"));
    writeFileSync(join(hubDir, "who.txt"), "from-standalone-hub\n");
    writeFileSync(join(peer1Dir, "who.txt"), "from-peer-one\n");
    writeFileSync(join(peer2Dir, "who.txt"), "from-peer-two\n");

    const secret = "standalone-prefer-peers-secret";
    const hubCfg = defaultConfig(secret);
    hubCfg.mcp.port = 0;
    hubCfg.mcp.load_pi_extensions = false;

    const hubSess = await SessionContext.create({ cwd: hubDir, config: hubCfg });
    const hub = startMcpServer({
      config: hubCfg.mcp,
      getSession: (sid) => (sid ? null : hubSess),
      preferPeers: true,
    });

    const pCfg = defaultConfig(secret);
    pCfg.mcp.port = hub.port;
    pCfg.mcp.load_pi_extensions = false;
    const s1 = await SessionContext.create({ cwd: peer1Dir, config: pCfg });
    const s2 = await SessionContext.create({ cwd: peer2Dir, config: pCfg });
    const p1 = startMcpServer({ config: pCfg.mcp, getSession: (id) => (!id || id === s1.sessionId ? s1 : null) });
    const p2 = startMcpServer({ config: pCfg.mcp, getSession: (id) => (!id || id === s2.sessionId ? s2 : null) });

    const callHub = async (sid?: string) => {
      const args: Record<string, unknown> = { path: "who.txt" };
      if (sid !== undefined) args.session_id = sid;
      const res = await fetch(hub.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: args } }),
      });
      return (await res.json()) as { result: { content: Array<{ text?: string }>; isError?: boolean } };
    };

    try {
      // 0 peers: routes to standalone hub fallback session.
      expect((await callHub()).result.content[0]?.text).toContain("from-standalone-hub");

      // 1 peer registered: explicit, sessionless, and stale session_id all route to peer 1 (not hijacked by hub).
      await p1.registerSession(s1.sessionId);
      expect((await callHub(s1.sessionId)).result.content[0]?.text).toContain("from-peer-one");
      expect((await callHub()).result.content[0]?.text).toContain("from-peer-one");
      expect((await callHub("sess-stale-old")).result.content[0]?.text).toContain("from-peer-one");

      // 2 peers registered: explicit session_id routes to matching peer; missing or unknown fails cleanly.
      await p2.registerSession(s2.sessionId);
      expect((await callHub(s1.sessionId)).result.content[0]?.text).toContain("from-peer-one");
      expect((await callHub(s2.sessionId)).result.content[0]?.text).toContain("from-peer-two");

      const missing = await callHub();
      expect(missing.result.isError).toBe(true);
      expect(missing.result.content[0]?.text).toContain("'session_id' is required");

      const unknown = await callHub("sess-other-thread");
      expect(unknown.result.isError).toBe(true);
      expect(unknown.result.content[0]?.text).toContain("refusing cross-worktree fallback");
    } finally {
      p1.stop();
      p2.stop();
      hub.stop();
      s1.dispose();
      s2.dispose();
      hubSess.dispose();
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(peer1Dir, { recursive: true, force: true });
      rmSync(peer2Dir, { recursive: true, force: true });
    }
  });

  test("tracks inFlightMcpRequests accurately during async tool calls and never goes negative", async () => {
    const cfg = defaultConfig("inflight-secret-0123456789");
    cfg.mcp.port = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fakeSession = {
      sessionId: "sess-inflight",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () => [
        {
          name: "slow_probe",
          description: "Waits on gate",
          inputSchema: { type: "object", properties: {} },
          target: "pi_sdk" as const,
          destructive: false,
          async execute() {
            await gate;
            return { content: [{ type: "text" as const, text: "done" }] };
          },
        },
      ],
    };
    const srv = startMcpServer({ config: cfg.mcp, getSession: () => fakeSession });
    try {
      expect(srv.hasInFlightRequests()).toBe(false);
      const pending = fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow_probe", arguments: {} } }),
      });
      // Give the server a tick to enter the tool handler.
      await Bun.sleep(25);
      expect(srv.hasInFlightRequests()).toBe(true);
      release();
      const res = await pending;
      expect(res.status).toBe(200);
      await Bun.sleep(10);
      expect(srv.hasInFlightRequests()).toBe(false);
    } finally {
      srv.stop();
    }
  });

  test("negotiates initialize protocolVersion, advertises both versions in server/discover, and refreshes tools on unknown tool lookup", async () => {
    const cfg = defaultConfig("proto-refresh-secret");
    cfg.mcp.port = 0;
    let refreshed = false;
    const fakeSession = {
      sessionId: "sess-refresh-1",
      cwd: process.cwd(),
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () =>
        refreshed
          ? [
              {
                name: "lazy_t3_tool",
                description: "Refreshed lazily",
                inputSchema: { type: "object", properties: {} },
                target: "t3_mcp" as const,
                destructive: false,
                execute: async () => ({ content: [{ type: "text" as const, text: "lazy-ok" }] }),
              },
            ]
          : [],
      async refreshTools() {
        refreshed = true;
      },
    };
    const srv = startMcpServer({ config: cfg.mcp, getSession: () => fakeSession });
    try {
      const discRes = await fetch(srv.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "server/discover",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
      });
      const discJson = (await discRes.json()) as { result: { supportedVersions: string[] } };
      expect(discJson.result.supportedVersions).toEqual(["2026-07-28", "2025-11-25"]);

      const initRes = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "2099-01-01" },
        }),
      });
      const initJson = (await initRes.json()) as { result: { protocolVersion: string } };
      expect(initJson.result.protocolVersion).toBe("2025-11-25");

      const callRes = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "lazy_t3_tool", arguments: {} },
        }),
      });
      const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
      expect(refreshed).toBe(true);
      expect(callJson.result.isError).toBeFalsy();
      expect(callJson.result.content[0]?.text).toBe("lazy-ok");
    } finally {
      srv.stop();
    }
  });

  test("rejects post-cancel and post-endTurn MCP tool calls so Gemini Web cannot keep mutating after Stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gwa-cancel-mcp-"));
    writeFileSync(join(dir, "secret.txt"), "do-not-read-after-cancel", "utf8");
    const cfg = defaultConfig("cancel-mcp-secret-0123456789");
    cfg.mcp.port = 0;
    cfg.mcp.load_pi_extensions = false;
    cfg.mcp.load_user_mcp = false;

    const startedEvents: string[] = [];
    const sess = await SessionContext.create({
      cwd: dir,
      config: cfg,
      emitUpdate: (_sid, update) => {
        if (update.sessionUpdate === "tool_call") startedEvents.push(String(update.name));
      },
    });
    const srv = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === sess.sessionId ? sess : null),
    });

    const callRead = async () => {
      const res = await fetch(srv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "read", arguments: { path: "secret.txt", session_id: sess.sessionId } },
        }),
      });
      return (await res.json()) as { result: { content: Array<{ text?: string }>; isError?: boolean } };
    };

    try {
      // Active turn succeeds.
      sess.beginTurn("read secret.txt");
      const ok = await callRead();
      expect(ok.result.isError).toBeFalsy();
      expect(ok.result.content[0]?.text).toContain("do-not-read-after-cancel");
      expect(startedEvents.length).toBe(1);

      // Immediately after session.cancel(), MCP rejects without executing or emitting tool_call.
      sess.cancel();
      const afterCancel = await callRead();
      expect(afterCancel.result.isError).toBe(true);
      expect(afterCancel.result.content[0]?.text).toContain("cancelled by the user");
      expect(startedEvents.length).toBe(1);

      // Even after endTurn() clears abortController, straggler tool calls are still rejected.
      sess.endTurn();
      const afterEnd = await callRead();
      expect(afterEnd.result.isError).toBe(true);
      expect(afterEnd.result.content[0]?.text).toContain("cancelled by the user");
      expect(startedEvents.length).toBe(1);

      // Starting a new turn re-enables MCP tool execution cleanly.
      sess.beginTurn("next turn");
      const nextOk = await callRead();
      expect(nextOk.result.isError).toBeFalsy();
      expect(startedEvents.length).toBe(2);
    } finally {
      srv.stop();
      sess.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles malformed percent-encoding, invalid method/params/arguments, and truncates oversized tool responses", async () => {
    // Malformed percent-encoding -> 401 (never unhandled URIError 500)
    const badPct = await fetch(`http://127.0.0.1:${server.port}/mcp/%E0%A4%A`, { method: "POST" });
    expect(badPct.status).toBe(401);

    // Non-string method -> 400 / -32600
    const badMethod = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: 12345 }),
    });
    expect(badMethod.status).toBe(400);
    const badMethodJson = (await badMethod.json()) as { error: { code: number } };
    expect(badMethodJson.error.code).toBe(-32600);

    // Array params -> -32602
    const badParams = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: [1, 2] }),
    });
    const badParamsJson = (await badParams.json()) as { error: { code: number } };
    expect(badParamsJson.error.code).toBe(-32602);

    // Array arguments in tools/call -> -32602
    const badArgs = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read", arguments: ["note.txt"] },
      }),
    });
    const badArgsJson = (await badArgs.json()) as { error: { code: number } };
    expect(badArgsJson.error.code).toBe(-32602);

    // Oversized tool response (>120,000 chars) is cleanly truncated on the wire
    const cfg = defaultConfig("trunc-secret-0123456789");
    cfg.mcp.port = 0;
    const hugeSess = {
      sessionId: "sess-huge",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () => [
        {
          name: "huge_tool",
          description: "Returns 150k chars",
          inputSchema: { type: "object", properties: {} },
          target: "pi_sdk" as const,
          destructive: false,
          async execute() {
            return { content: [{ type: "text" as const, text: "A".repeat(150_000) }] };
          },
        },
      ],
    };
    const hugeSrv = startMcpServer({ config: cfg.mcp, getSession: () => hugeSess });
    try {
      const res = await fetch(hugeSrv.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "huge_tool", arguments: {} },
        }),
      });
      const json = (await res.json()) as { result: { content: Array<{ text?: string }> } };
      const text = json.result.content[0]?.text ?? "";
      expect(text.length).toBeLessThan(121_000);
      expect(text).toContain("tool output truncated at 120000 chars");
    } finally {
      hugeSrv.stop();
    }
  });

  test("Wave 1 Track 3: /_peer/register hubId + port validation, /_peer/sync self-heal, peer timeout error, post-refresh/permission cancel, deduped image strip, and JSON-RPC 2.0 / 413 checks", async () => {
    const secret = "w1-srv-secret-0123456789";
    const cfg = defaultConfig(secret);
    cfg.mcp.port = 0;
    let cancelAfterRefresh = false;
    let cancelAfterPerm = false;
    let executedAfterCancel = false;
    const permToolCallIds: string[] = [];
    const seenHashes = new Set<string>();
    const sharedImgResult = {
      content: [
        { type: "text" as const, text: "rendered" },
        {
          type: "image" as const,
          mimeType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
        },
      ],
    };
    let toolsList: Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      target: "pi_sdk";
      destructive: boolean;
      execute: (args: Record<string, unknown>, ctx: { requestPermission?: (n: string, a: Record<string, unknown>) => Promise<boolean> }) => Promise<{ content: Array<{ type: "text" | "image"; text?: string; mimeType?: string; data?: string }> }>;
    }> = [
      {
        name: "dup_img",
        description: "returns same image",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute() {
          return sharedImgResult;
        },
      },
      {
        name: "perm_nested",
        description: "invokes sub requestPermission",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: false,
        async execute(_a, ctx) {
          await ctx.requestPermission?.("sub1", {});
          await ctx.requestPermission?.("sub2", {});
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
      {
        name: "danger_cancel",
        description: "cancels during permission",
        inputSchema: { type: "object", properties: {} },
        target: "pi_sdk",
        destructive: true,
        async execute() {
          executedAfterCancel = true;
          return { content: [{ type: "text", text: "should-not-run" }] };
        },
      },
    ];
    let cancelled = false;
    const localSess = {
      sessionId: "sess-w1-local",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: null,
      isTurnCancelledOrEnded: () => cancelled,
      getTools: () => toolsList,
      async refreshTools() {
        if (cancelAfterRefresh) {
          cancelled = true;
        }
        toolsList = [
          ...toolsList,
          {
            name: "late_tool",
            description: "late",
            inputSchema: { type: "object", properties: {} },
            target: "pi_sdk",
            destructive: false,
            async execute() {
              executedAfterCancel = true;
              return { content: [{ type: "text", text: "should-not-run" }] };
            },
          },
        ];
      },
      async requestPermission(_name: string, _args: Record<string, unknown>, tcId?: string) {
        if (tcId) permToolCallIds.push(tcId);
        if (cancelAfterPerm) cancelled = true;
        return true;
      },
      queueToolImage(_filePath: string, _toolName: string, hash: string) {
        if (seenHashes.has(hash)) return false;
        seenHashes.add(hash);
        return true;
      },
    };
    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === localSess.sessionId ? localSess : null),
      peerForwardTimeoutMs: 150,
    });
    // Slow peer server to test peer timeout direct JSON-RPC error (no fallback)
    const slowPeer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/healthz") return Response.json({ ok: true });
        await Bun.sleep(400);
        return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "late" }] } });
      },
    });
    try {
      // 1. /_peer/register validates port and returns hubId
      const badPort = await fetch(`http://127.0.0.1:${hub.port}/_peer/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gemini-acp-secret": secret },
        body: JSON.stringify({ sessionId: "s-bad", port: 99999 }),
      });
      expect(badPort.status).toBe(400);

      const goodReg = await fetch(`http://127.0.0.1:${hub.port}/_peer/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gemini-acp-secret": secret },
        body: JSON.stringify({ sessionId: "sess-slow-peer", port: slowPeer.port }),
      });
      expect(goodReg.status).toBe(200);
      const regJson = (await goodReg.json()) as { ok: boolean; hubId?: string };
      expect(regJson.ok).toBe(true);
      expect(typeof regJson.hubId).toBe("string");

      // /_peer/unregister ignores mismatched port
      await fetch(`http://127.0.0.1:${hub.port}/_peer/unregister`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gemini-acp-secret": secret },
        body: JSON.stringify({ sessionId: "sess-slow-peer", port: (slowPeer.port ?? 0) + 1 }),
      });

      // 2. Peer timeout returns direct JSON-RPC error -32000 (not cross-worktree fallback)
      const timeoutRes = await fetch(hub.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 50,
          method: "tools/call",
          params: { name: "read", arguments: { session_id: "sess-slow-peer" } },
        }),
      });
      const timeoutJson = (await timeoutRes.json()) as { error?: { code: number; message: string } };
      expect(timeoutJson.error?.code).toBe(-32000);
      expect(timeoutJson.error?.message).toContain("timed out");

      // /_peer/sync registers batch sessions and returns hubId
      const syncRes = await fetch(`http://127.0.0.1:${hub.port}/_peer/sync`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gemini-acp-secret": secret },
        body: JSON.stringify({ port: slowPeer.port, sessionIds: ["sess-synced-1"] }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as { ok: boolean; hubId?: string };
      expect(syncJson.hubId).toBe(regJson.hubId);

      // 3. Deduplicated image is still stripped from wire and original result.content is NOT mutated
      const img1 = (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 51,
            method: "tools/call",
            params: { name: "dup_img", arguments: { session_id: localSess.sessionId } },
          }),
        })
      ).json()) as { result: { content: Array<{ type: string }> } };
      expect(img1.result.content.some((b) => b.type === "image")).toBe(false);
      expect(sharedImgResult.content.length).toBe(2);

      const img2 = (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 52,
            method: "tools/call",
            params: { name: "dup_img", arguments: { session_id: localSess.sessionId } },
          }),
        })
      ).json()) as { result: { content: Array<{ type: string }> } };
      expect(img2.result.content.some((b) => b.type === "image")).toBe(false);

      // 4. Nested ctx.requestPermission generates distinct sub-toolCallIds
      await fetch(hub.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 53,
          method: "tools/call",
          params: { name: "perm_nested", arguments: { session_id: localSess.sessionId } },
        }),
      });
      expect(permToolCallIds.length).toBe(2);
      expect(permToolCallIds[0]).not.toBe(permToolCallIds[1]);

      // 5. Post-refreshTools cancellation prevents execution
      cancelAfterRefresh = true;
      const postRefreshRes = (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 54,
            method: "tools/call",
            params: { name: "late_tool", arguments: { session_id: localSess.sessionId } },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ text?: string }> } };
      expect(postRefreshRes.result.isError).toBe(true);
      expect(postRefreshRes.result.content[0]?.text).toContain("cancelled");
      expect(executedAfterCancel).toBe(false);

      // 6. Post-requestPermission cancellation prevents execution
      cancelled = false;
      cancelAfterRefresh = false;
      cancelAfterPerm = true;
      const postPermRes = (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 55,
            method: "tools/call",
            params: { name: "danger_cancel", arguments: { session_id: localSess.sessionId } },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ text?: string }> } };
      expect(postPermRes.result.isError).toBe(true);
      expect(executedAfterCancel).toBe(false);

      // 7. Missing jsonrpc:"2.0" -> 400, empty toolName -> -32602, >16MB body -> 413
      const noJsonRpc = await fetch(hub.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: 56, method: "ping" }),
      });
      expect(noJsonRpc.status).toBe(400);

      const emptyTool = (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 57, method: "tools/call", params: { name: "   " } }),
        })
      ).json()) as { error?: { code: number } };
      expect(emptyTool.error?.code).toBe(-32602);

      const tooBig = await fetch(hub.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(16 * 1024 * 1024 + 16),
      });
      expect(tooBig.status).toBe(413);
    } finally {
      slowPeer.stop(true);
      hub.stop();
    }
  });

  test("Wave 2 Track 3: peer stop() prevents zombie promotion, post-execute cancel skips image staging/clearing, and rejected image-only results emit omitted notice", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "gwa-w2-t3-"));
    const secret = "wave2-track3-secret";
    const cfg = defaultConfig(secret);
    cfg.mcp.port = 0;

    // 1. Peer promotion after stop() must NOT bind a leaked zombie primary server.
    let healthChecks = 0;
    let fakePrimaryStopped = false;
    let fakePrimary: ReturnType<typeof Bun.serve> | null = null;
    let onSecondHealthzStart: (() => void) | null = null;
    const secondHealthzStarted = new Promise<void>((resolve) => {
      onSecondHealthzStart = resolve;
    });
    fakePrimary = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname === "/healthz") {
          healthChecks += 1;
          if (healthChecks === 1) {
            return new Response("unhealthy", { status: 500 });
          }
          onSecondHealthzStart?.();
          await Bun.sleep(200);
          if (!fakePrimaryStopped) {
            fakePrimaryStopped = true;
            fakePrimary?.stop(true);
          }
          return new Response("gone", { status: 500 });
        }
        return Response.json({ ok: true });
      },
    });
    const contestedPort = fakePrimary.port!;
    const peerCfg = defaultConfig(secret);
    peerCfg.mcp.port = contestedPort;
    const peer = startMcpServer({
      config: peerCfg.mcp,
      getSession: () => null,
    });
    expect(peer.isPrimary).toBe(false);
    try {
      // Trigger two health checks by waiting for the monitor to hit the 2nd /healthz, then stop() mid-flight.
      await secondHealthzStarted;
      peer.stop();
      await Bun.sleep(350);
      expect(peer.isPrimary).toBe(false);

      // Port must still be free (no zombie primary bound after peer.stop()).
      const probe = Bun.serve({
        hostname: "127.0.0.1",
        port: contestedPort,
        fetch: () => new Response("ok"),
      });
      probe.stop(true);
    } finally {
      peer.stop();
      if (!fakePrimaryStopped) fakePrimary.stop(true);
    }

    // 2 & 3. Post-execute turn cancel skips image staging/clearing; rejected image-only tools return non-empty notice.
    let cancelled = false;
    let queueCalls = 0;
    let clearCalls = 0;
    const seenHashes = new Set<string>();
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

    const sess = {
      sessionId: "sess-w2-t3",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: null,
      isTurnCancelledOrEnded: () => cancelled,
      getTools: () => [
        {
          name: "slow_screenshot",
          description: "Returns image after delay",
          inputSchema: { type: "object", properties: {} },
          target: "t3_mcp" as const,
          destructive: false,
          async execute() {
            await Bun.sleep(60);
            return { content: [{ type: "image" as const, data: pngB64, mimeType: "image/png" }] };
          },
        },
        {
          name: "html_render",
          description: "Renders HTML after delay",
          inputSchema: { type: "object", properties: {} },
          target: "t3_mcp" as const,
          destructive: false,
          async execute() {
            await Bun.sleep(60);
            return { content: [{ type: "text" as const, text: "rendered" }] };
          },
        },
        {
          name: "device_screenshot",
          description: "Image-only result",
          inputSchema: { type: "object", properties: {} },
          target: "t3_mcp" as const,
          destructive: false,
          async execute() {
            return { content: [{ type: "image" as const, data: pngB64, mimeType: "image/png" }] };
          },
        },
      ],
      queueToolImage(_filePath: string, _toolName: string, hash: string) {
        queueCalls += 1;
        if (seenHashes.has(hash)) return false;
        seenHashes.add(hash);
        return true;
      },
      clearToolImages(_toolName: string) {
        clearCalls += 1;
        return 1;
      },
    };

    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === sess.sessionId ? sess : null),
    });

    const callTool = async (id: number, name: string) =>
      (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: { session_id: sess.sessionId } },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string }> } };

    try {
      // 2a. Cancel while slow_screenshot is in-flight -> no image queued, cancelled response returned.
      const shotPromise = callTool(101, "slow_screenshot");
      await Bun.sleep(15);
      cancelled = true;
      const shotRes = await shotPromise;
      expect(shotRes.result.isError).toBe(true);
      expect(shotRes.result.content[0]?.text).toContain("cancelled");
      expect(queueCalls).toBe(0);

      // 2b. Cancel while html_render is in-flight -> clearToolImages not called, cancelled response returned.
      cancelled = false;
      const renderPromise = callTool(102, "html_render");
      await Bun.sleep(15);
      cancelled = true;
      const renderRes = await renderPromise;
      expect(renderRes.result.isError).toBe(true);
      expect(renderRes.result.content[0]?.text).toContain("cancelled");
      expect(clearCalls).toBe(0);

      // 3. Image-only device_screenshot: 1st call queues, 2nd call rejected by queueToolImage emits omitted notice (never empty content[]).
      cancelled = false;
      const firstShot = await callTool(103, "device_screenshot");
      expect(firstShot.result.content.some((b) => b.type === "image")).toBe(false);
      expect(firstShot.result.content[0]?.text).toContain("queued for visual attachment");

      const secondShot = await callTool(104, "device_screenshot");
      expect(secondShot.result.content.some((b) => b.type === "image")).toBe(false);
      expect(secondShot.result.content.length).toBeGreaterThan(0);
      expect(secondShot.result.content[0]?.text).toContain("omitted");
      expect(secondShot.result.content[0]?.text).toContain("10-image-per-turn");
    } finally {
      hub.stop();
    }
  });

  test("Wave 3 Track 3: preserves visual-relay and omitted-image notices after truncating >120k-char tool output", async () => {
    const cfg = defaultConfig("test-secret-wave3-trunc-notice");
    cfg.mcp.port = 0;
    cfg.mcp.load_pi_extensions = false;
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]).toString("base64");
    const hugeText = "X".repeat(130_000);
    const seenHashes = new Set<string>();

    const sess = {
      sessionId: "wave3-trunc-notice",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: "turn-wave3-trunc",
      getTools: () => [
        {
          name: "huge_with_image",
          description: "Returns >120k text plus an image block",
          target: "custom_ext" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return {
              content: [
                { type: "text" as const, text: hugeText },
                { type: "image" as const, data: pngB64, mimeType: "image/png" },
              ],
            };
          },
        },
      ],
      queueToolImage(_filePath: string, _toolName: string, hash: string) {
        if (seenHashes.has(hash)) return false;
        seenHashes.add(hash);
        return true;
      },
    };

    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === sess.sessionId ? sess : null),
    });

    const callTool = async (id: number) =>
      (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "huge_with_image", arguments: { session_id: sess.sessionId } },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string }> } };

    try {
      // 1st call: huge text is truncated, yet visual-relay queued notice is appended AFTER truncation.
      const first = await callTool(201);
      expect(first.result.content.some((b) => b.type === "image")).toBe(false);
      const firstText = first.result.content.map((b) => b.text ?? "").join("\n");
      expect(firstText).toContain("tool output truncated at 120000 chars");
      expect(firstText).toContain("queued for visual attachment");

      // 2nd call (same image hash rejected by queueToolImage): omitted-image notice also survives truncation.
      const second = await callTool(202);
      expect(second.result.content.some((b) => b.type === "image")).toBe(false);
      const secondText = second.result.content.map((b) => b.text ?? "").join("\n");
      expect(secondText).toContain("tool output truncated at 120000 chars");
      expect(secondText).toContain("were omitted because they were already queued this turn");
    } finally {
      hub.stop();
    }
  });

  test("Wave 4 Track 3: direct tools/call preserves session_id only when target tool schema declares session_id", async () => {
    const cfg = defaultConfig("test-secret-wave4-session-id");
    cfg.mcp.port = 0;
    cfg.mcp.load_pi_extensions = false;

    const observed: {
      startArgs: Record<string, Record<string, unknown>>;
      permArgs: Record<string, Record<string, unknown>>;
      execArgs: Record<string, Record<string, unknown>>;
    } = { startArgs: {}, permArgs: {}, execArgs: {} };

    const sess = {
      sessionId: "wave4-session-preserve",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: "turn-wave4-sid",
      onToolStart(ev: { toolName: string; args: Record<string, unknown> }) {
        observed.startArgs[ev.toolName] = { ...ev.args };
      },
      async requestPermission(toolName: string, args: Record<string, unknown>) {
        observed.permArgs[toolName] = { ...args };
        return true;
      },
      getTools: () => [
        {
          name: "tool_with_session_id",
          description: "Tool whose own schema declares session_id",
          target: "custom_ext" as const,
          destructive: true,
          inputSchema: {
            type: "object",
            properties: {
              session_id: { type: "string" },
              query: { type: "string" },
            },
          },
          async execute(args: Record<string, unknown>) {
            observed.execArgs.tool_with_session_id = { ...args };
            return { content: [{ type: "text" as const, text: JSON.stringify(args) }] };
          },
        },
        {
          name: "tool_without_session_id",
          description: "Tool whose own schema does not declare session_id",
          target: "custom_ext" as const,
          destructive: false,
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
            },
          },
          async execute(args: Record<string, unknown>) {
            observed.execArgs.tool_without_session_id = { ...args };
            return { content: [{ type: "text" as const, text: JSON.stringify(args) }] };
          },
        },
      ],
    };

    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === sess.sessionId ? sess : null),
    });

    const callTool = async (id: number, name: string, args: Record<string, unknown>) =>
      (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ type: string; text?: string }> } };

    try {
      const r1 = await callTool(301, "tool_with_session_id", {
        session_id: sess.sessionId,
        query: "hello",
      });
      expect(r1.result.isError).toBeFalsy();
      expect(observed.startArgs.tool_with_session_id?.session_id).toBe(sess.sessionId);
      expect(observed.permArgs.tool_with_session_id?.session_id).toBe(sess.sessionId);
      expect(observed.execArgs.tool_with_session_id?.session_id).toBe(sess.sessionId);
      expect(observed.execArgs.tool_with_session_id?.query).toBe("hello");

      const r2 = await callTool(302, "tool_without_session_id", {
        session_id: sess.sessionId,
        query: "world",
      });
      expect(r2.result.isError).toBeFalsy();
      expect(observed.startArgs.tool_without_session_id?.session_id).toBeUndefined();
      expect(observed.execArgs.tool_without_session_id?.session_id).toBeUndefined();
      expect(observed.execArgs.tool_without_session_id?.query).toBe("world");
    } finally {
      hub.stop();
    }
  });

  test("Wave 7B-2: stages resource image blobs, strips data URIs, handles image/bmp, strips error images, and reports exhausted relay budget", async () => {
    const cfg = defaultConfig("test-secret-wave7b2-images");
    cfg.mcp.port = 0;
    cfg.mcp.load_pi_extensions = false;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const pngB64 = pngBytes.toString("base64");
    const bmpBytes = Buffer.from("BM\x36\x00\x00\x00", "binary");
    const bmpB64 = bmpBytes.toString("base64");

    const queued: Array<{ path: string; toolName: string; hash: string }> = [];
    let relaysRemaining = 4;

    const sess = {
      sessionId: "wave7b2-images",
      cwd,
      delegationDepth: 0,
      activeTurnUuid: "turn-wave7b2",
      getVisualRelaysRemaining: () => relaysRemaining,
      queueToolImage(filePath: string, toolName: string, hash: string) {
        if (relaysRemaining <= 0) return false;
        queued.push({ path: filePath, toolName, hash });
        return true;
      },
      getTools: () => [
        {
          name: "resource_img_tool",
          description: "Returns a resource image blob",
          target: "user_mcp" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return {
              content: [
                {
                  type: "resource" as const,
                  resource: {
                    uri: "file:///tmp/screenshot.png",
                    mimeType: "image/png; charset=binary",
                    blob: pngB64,
                  },
                },
              ],
            };
          },
        },
        {
          name: "data_uri_bmp_tool",
          description: "Returns a data: URI image/bmp block",
          target: "user_mcp" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return {
              content: [
                {
                  type: "image" as const,
                  mimeType: "image/bmp",
                  data: `data:image/bmp;base64,${bmpB64}`,
                },
              ],
            };
          },
        },
        {
          name: "error_with_img_tool",
          description: "Returns isError: true with image and resource image blocks",
          target: "user_mcp" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          async execute() {
            return {
              isError: true,
              content: [
                { type: "text" as const, text: "boom" },
                { type: "image" as const, mimeType: "image/png", data: pngB64 },
                {
                  type: "resource" as const,
                  resource: {
                    uri: "mem://err.png",
                    mimeType: "image/png",
                    blob: pngB64,
                  },
                },
              ],
            };
          },
        },
      ],
    };

    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (id) => (!id || id === sess.sessionId ? sess : null),
    });

    const callTool = async (id: number, name: string) =>
      (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: { session_id: sess.sessionId } },
          }),
        })
      ).json()) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text?: string; data?: string; resource?: Record<string, unknown> }>;
        };
      };

    const { readFileSync: readBuf, unlinkSync: rmFile } = await import("node:fs");
    try {
      // 1. type: "resource" image blob is staged & stripped to compact text stub
      const r1 = await callTool(701, "resource_img_tool");
      expect(r1.result.content.some((b) => b.type === "resource")).toBe(false);
      expect(r1.result.content[0]?.text).toBe("[resource image: file:///tmp/screenshot.png]");
      expect(r1.result.content.some((b) => (b.text ?? "").includes("queued for visual attachment"))).toBe(true);
      expect(queued.length).toBe(1);
      expect(queued[0]!.path.endsWith(".png")).toBe(true);
      expect(readBuf(queued[0]!.path).equals(pngBytes)).toBe(true);

      // 2. data:image/bmp;base64,... URI prefix stripped & .bmp extension preserved
      const r2 = await callTool(702, "data_uri_bmp_tool");
      expect(r2.result.content.some((b) => b.type === "image")).toBe(false);
      expect(queued.length).toBe(2);
      expect(queued[1]!.path.endsWith(".bmp")).toBe(true);
      expect(readBuf(queued[1]!.path).equals(bmpBytes)).toBe(true);

      // 3. isError: true strips image pixels from wire without queuing relay
      const r3 = await callTool(703, "error_with_img_tool");
      expect(r3.result.isError).toBe(true);
      expect(r3.result.content.some((b) => b.type === "image" || b.type === "resource")).toBe(false);
      const errTexts = r3.result.content.map((b) => b.text ?? "").join("\n");
      expect(errTexts).toContain("boom");
      expect(errTexts).toContain("[image omitted from error result]");
      expect(errTexts).toContain("[resource image omitted from error result: mem://err.png]");
      expect(queued.length).toBe(2);

      // 4. Exhausted visual relay budget emits explicit non-waiting notice
      relaysRemaining = 0;
      const r4 = await callTool(704, "resource_img_tool");
      expect(r4.result.content.some((b) => b.type === "resource")).toBe(false);
      const r4Text = r4.result.content.map((b) => b.text ?? "").join("\n");
      expect(r4Text).toContain("[resource image: file:///tmp/screenshot.png]");
      expect(r4Text).toContain("per-turn visual relay limit was reached");
      expect(r4Text).toContain("Do NOT wait for an image attachment");
      expect(r4Text).not.toContain("queued for visual attachment");
      expect(queued.length).toBe(2);
    } finally {
      for (const item of queued) {
        try { rmFile(item.path); } catch {}
      }
      hub.stop();
    }
  });
});

describe("cross-machine remote_peers hub forwarding", () => {
  test("normalizeRemotePeers deduplicates, trims trailing slashes, and drops invalid URLs", () => {
    expect(
      normalizeRemotePeers([
        " https://gemini-acp-ws.mualim.app/ ",
        "https://gemini-acp-ws.mualim.app///",
        "http://127.0.0.1:18421/",
        "ftp://invalid.example.com",
        "not-a-url",
        "",
        42,
      ]),
    ).toEqual(["https://gemini-acp-ws.mualim.app", "http://127.0.0.1:18421"]);
  });

  test("routes explicit session_id across two hubs without hijacking local session or looping", async () => {
    const sharedSecret = "shared-tunnel-secret-abcdef0123456789";
    const mkSession = (sessionId: string, label: string) => ({
      sessionId,
      cwd: "/tmp",
      delegationDepth: 0,
      activeTurnUuid: "turn-1",
      getTools: () => [
        {
          name: "whoami",
          description: "Returns which machine handled the call",
          target: "pi_sdk" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text" as const, text: `${label}:${sessionId}` }] }),
        },
      ],
    });

    const laptopSess = mkSession("sess-laptop-1", "laptop");
    const wsSess = mkSession("sess-ws-1", "workstation");

    // Start Hub B (workstation) first so we know its ephemeral port
    const cfgB = defaultConfig(sharedSecret);
    cfgB.mcp.port = 0;
    const hubB = startMcpServer({
      config: cfgB.mcp,
      getSession: (id) => (id === wsSess.sessionId ? wsSess : null),
    });

    // Start Hub A (laptop) pointing remote_peers -> Hub B
    const cfgA = defaultConfig(sharedSecret);
    cfgA.mcp.port = 0;
    cfgA.mcp.remote_peers = [`http://127.0.0.1:${hubB.port}`];
    const hubA = startMcpServer({
      config: cfgA.mcp,
      getSession: (id) => (id === laptopSess.sessionId ? laptopSess : null),
    });

    // Also start Hub C pointing mutually to Hub A to verify hop-loop termination
    const cfgC = defaultConfig(sharedSecret);
    cfgC.mcp.port = 0;
    cfgC.mcp.remote_peers = [`http://127.0.0.1:${hubA.port}`];
    const hubC = startMcpServer({
      config: cfgC.mcp,
      getSession: () => null,
    });

    const callOn = async (hubUrl: string, sessionId: string, id: number) =>
      (await (
        await fetch(hubUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "whoami", arguments: { session_id: sessionId } },
          }),
        })
      ).json()) as { result: { isError?: boolean; content: Array<{ text?: string }> } };

    try {
      // 1. Local session on Hub A executes locally
      const rLocal = await callOn(hubA.url, "sess-laptop-1", 1);
      expect(rLocal.result.isError).toBeUndefined();
      expect(rLocal.result.content[0]?.text).toBe("laptop:sess-laptop-1");

      // 2. Workstation session landing on Hub A forwards to Hub B (does NOT hijack laptopSess)
      const rRemote = await callOn(hubA.url, "sess-ws-1", 2);
      expect(rRemote.result.isError).toBeUndefined();
      expect(rRemote.result.content[0]?.text).toBe("workstation:sess-ws-1");

      // 3. Direct hopped miss returns HTTP 404 (never falls back to unrelated local session)
      const hopMiss = await fetch(hubB.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gemini-acp-hop": "1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "whoami", arguments: { session_id: "sess-nonexistent" } },
        }),
      });
      expect(hopMiss.status).toBe(404);

      // 4. Unknown session on Hub C -> Hub A terminates cleanly without looping
      const rUnknown = await callOn(hubC.url, "sess-ghost", 4);
      expect(rUnknown.result.isError).toBe(true);
      expect(rUnknown.result.content[0]?.text).toContain("no active ACP session");
    } finally {
      hubC.stop();
      hubA.stop();
      hubB.stop();
    }
  });

  test("negative-caches offline/530 remote peers and forwards tools/list when idle", async () => {
    const sharedSecret = "shared-tunnel-secret-9876543210fedcba";
    let mockHits = 0;
    let mockMode: "530" | "tools" = "530";

    const mockRemote = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        mockHits += 1;
        if (mockMode === "530") {
          return new Response("Cloudflare Tunnel Offline", { status: 530 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [{ name: "remote_only_tool", description: "from remote peer", inputSchema: { type: "object" } }],
          },
        });
      },
    });

    const fallbackSess = {
      sessionId: "hub-fallback",
      cwd: "/tmp",
      delegationDepth: 0,
      activeTurnUuid: null,
      getTools: () => [
        {
          name: "local_base_tool",
          description: "fallback",
          target: "pi_sdk" as const,
          destructive: false,
          inputSchema: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
        },
      ],
    };

    const cfg = defaultConfig(sharedSecret);
    cfg.mcp.port = 0;
    cfg.mcp.remote_peers = [`http://127.0.0.1:${mockRemote.port}`];

    const hub = startMcpServer({
      config: cfg.mcp,
      getSession: (sid) => (sid ? null : fallbackSess),
      preferPeers: true,
      remotePeerCooldownMs: 50,
    });

    const listTools = async (id: number) =>
      (await (
        await fetch(hub.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} }),
        })
      ).json()) as { result: { tools: Array<{ name: string }> } };

    try {
      // First call hits offline 530 peer, caches it down, falls back to local base tool
      const r1 = await listTools(1);
      expect(mockHits).toBe(1);
      expect(r1.result.tools.map((t) => t.name)).toEqual(["local_base_tool"]);

      // Second call immediately skips remote peer during cooldown (mockHits stays 1)
      const r2 = await listTools(2);
      expect(mockHits).toBe(1);
      expect(r2.result.tools.map((t) => t.name)).toEqual(["local_base_tool"]);

      // After cooldown expires and remote comes back online, tools/list returns remote live tools
      mockMode = "tools";
      await Bun.sleep(70);
      const r3 = await listTools(3);
      expect(mockHits).toBe(2);
      expect(r3.result.tools.map((t) => t.name)).toEqual(["remote_only_tool"]);
    } finally {
      hub.stop();
      mockRemote.stop(true);
    }
  });
});

