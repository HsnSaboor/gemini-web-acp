// Live ACP smoke test: verifies the @GeminiACP bash tool executes through a real
// Gemini Web turn. Usage: bun run scripts/smoke-e2e.ts [model-id]
const model = process.argv[2] ?? "gemini-neon-high-pool";
const cwd = process.cwd();
const bin = process.env.GEMINI_WEB_ACP_BIN ?? `${process.env.HOME}/.local/bin/gemini-web-acp`;
const proc = Bun.spawn([bin, "acp"], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
let nextId = 1;
const pending = new Map<number, (msg: any) => void>();
const send = (method: string, params: any, id?: number) => {
  const msg: any = { jsonrpc: "2.0", method, params };
  if (id) msg.id = id;
  proc.stdin.write(JSON.stringify(msg) + "\n");
  proc.stdin.flush();
};
const sendResult = (id: number, result: any) => {
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  proc.stdin.flush();
};
const request = (method: string, params: any) =>
  new Promise<any>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    send(method, params, id);
  });

let assistantText = "";
let toolCalled = false;
let notices: string[] = [];
const reader = proc.stdout.getReader();
const decoder = new TextDecoder();
let buffer = "";
const readLoop = (async () => {
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id) && !msg.method) {
        const r = pending.get(msg.id)!;
        pending.delete(msg.id);
        r(msg);
      } else if (msg.method === "session/request_permission" && msg.id) {
        sendResult(msg.id, { outcome: { outcome: "selected", optionId: "allow_once" } });
      } else if (msg.method === "session/update") {
        const u = msg.params?.update;
        if (u?.sessionUpdate === "agent_message_chunk") assistantText += u?.content?.text ?? "";
        if (u?.sessionUpdate === "tool_call" && u?.name === "bash") toolCalled = true;
        if (u?.sessionUpdate === "notice") notices.push(u?.title ?? "");
      }
    }
  }
})();

const timeout = setTimeout(() => {
  console.error("TIMEOUT waiting for ACP turn");
  proc.kill();
}, 180000);

try {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "gemini-web-acp-smoke", version: "1" },
  });
  if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
  const nw = await request("session/new", { cwd, mcpServers: [], model });
  if (nw.error) throw new Error(`session/new failed: ${nw.error.message}`);
  const sessionId = nw.result?.sessionId;
  const pr = await request("session/prompt", {
    sessionId,
    prompt: [
      {
        type: "text",
        text: "Use the @GeminiACP bash tool to run `echo E2E_TOOL_OK` in this repo, then reply with exactly the command output and nothing else.",
      },
    ],
  });
  if (pr.error) throw new Error(`session/prompt failed: ${pr.error.message}`);
  if (!toolCalled) throw new Error("Gemini did not call the @GeminiACP bash tool");
  if (!assistantText.includes("E2E_TOOL_OK")) throw new Error(`unexpected assistant text: ${assistantText}`);
  console.log(JSON.stringify({ ok: true, model, accountId: pr.result?._meta?.accountId, notices }, null, 2));
} finally {
  clearTimeout(timeout);
  proc.kill();
  await readLoop.catch(() => {});
}
