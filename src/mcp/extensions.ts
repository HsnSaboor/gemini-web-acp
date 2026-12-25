import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { logStderr } from "../config.ts";
import { normalizeContentBlocks, redactSecrets, textResult, type McpToolEntry, type ToolExecContext } from "./result-utils.ts";

interface PiExtensionToolShape {
  name?: string;
  description?: string;
  parameters?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  destructive?: boolean;
  execute?: (id: string, args: Record<string, unknown>, signal?: AbortSignal, ctx?: ToolExecContext) => Promise<unknown>;
  run?: (args: Record<string, unknown>, ctx?: ToolExecContext) => Promise<unknown>;
}

function adaptExtensionTool(raw: PiExtensionToolShape): McpToolEntry | null {
  if (!raw?.name || (typeof raw.execute !== "function" && typeof raw.run !== "function")) {
    return null;
  }
  const name = raw.name;
  return {
    name,
    description: raw.description ?? `Custom pi extension tool: ${name}`,
    inputSchema: raw.inputSchema ?? raw.parameters ?? { type: "object", properties: {} },
    target: "custom_ext",
    destructive: Boolean(raw.destructive),
    async execute(args, ctx) {
      const out = raw.execute
        ? await raw.execute(`ext-${Date.now()}-${randomBytes(4).toString("hex")}`, args, ctx.signal, ctx)
        : await raw.run!(args, ctx);
      if (out && typeof out === "object" && "content" in out && Array.isArray((out as { content: unknown }).content)) {
        return normalizeContentBlocks(out);
      }
      const serialized = typeof out === "string" ? out : (JSON.stringify(out) ?? "null");
      return textResult(redactSecrets(serialized));
    },
  };
}

/** Dynamically imports user pi extensions from ~/.pi/agent/extensions and <cwd>/.pi/extensions. */
export async function loadPiExtensions(cwd: string, reservedNames?: ReadonlySet<string>): Promise<McpToolEntry[]> {
  const dirs = [
    join(homedir(), ".pi", "agent", "extensions"),
    join(cwd, ".pi", "extensions"),
  ];
  const loaded: McpToolEntry[] = [];
  const seenNames = new Set<string>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
        .sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const fullPath = join(dir, file);
      try {
        const mod = (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
        const candidates: PiExtensionToolShape[] = [];

        if (Array.isArray(mod.tools)) candidates.push(...(mod.tools as PiExtensionToolShape[]));
        if (typeof mod.createTools === "function") {
          const created = await mod.createTools(cwd);
          if (Array.isArray(created)) candidates.push(...(created as PiExtensionToolShape[]));
        }
        if (typeof mod.default === "function") {
          const registered: PiExtensionToolShape[] = [];
          await mod.default({
            registerTool(t: PiExtensionToolShape) {
              registered.push(t);
            },
            // No-op stubs so headless MCP mode ignores UI/event-only pi extensions cleanly.
            on() {},
            off() {},
            registerCommand() {},
            registerShortcut() {},
            registerFlag() {},
          });
          candidates.push(...registered);
        }

        for (const c of candidates) {
          const entry = adaptExtensionTool(c);
          if (entry && !seenNames.has(entry.name)) {
            if (reservedNames?.has(entry.name)) {
              logStderr("extensions", `Extension tool '${entry.name}' from ${fullPath} collides with built-in tool name; skipping`);
              continue;
            }
            seenNames.add(entry.name);
            loaded.push(entry);
          }
        }
      } catch (err) {
        logStderr("extensions", `Failed to load extension ${fullPath}: ${String(err)}`);
      }
    }
  }
  return loaded;
}
