import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeNamespaceName, type UserMcpServerConfig } from "../mcp/user-mcp.ts";
import type { DiscoveredSkill } from "./skills.ts";

export interface ContextFile {
  path: string;
  content: string;
}

const CONTEXT_FILENAMES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_SINGLE_CONTEXT_CHARS = 12_000;
const MAX_TOTAL_CONTEXT_CHARS = 20_000;
const MAX_WALK_DEPTH = 64;

/**
 * Discovers global (`~/.pi/agent/AGENTS.md`) and ancestor/workspace `AGENTS.md` / `CLAUDE.md`
 * files, ordered from global -> ancestor -> cwd (matching Pi-Bolt's context loading).
 */
export function discoverContextFiles(
  cwd: string,
  opts?: { globalDir?: string; includeGlobal?: boolean },
): ContextFile[] {
  const includeGlobal = opts?.includeGlobal !== false;
  const home = resolve(homedir());
  const globalDir = opts?.globalDir ?? join(home, ".pi", "agent");
  const seen = new Set<string>();
  const orderedPaths: string[] = [];

  const pushIfExists = (p: string) => {
    try {
      if (!existsSync(p) || !statSync(p).isFile()) return;
    } catch {
      return;
    }
    let canonical = p;
    try {
      canonical = realpathSync(p);
    } catch {
      // Keep raw path.
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    orderedPaths.push(p);
  };

  if (includeGlobal) {
    for (const name of CONTEXT_FILENAMES) {
      pushIfExists(join(globalDir, name));
    }
  }

  // Walk from cwd up to filesystem root (or home), then emit top-down (root -> cwd).
  const ancestors: string[] = [];
  const visitedDirs = new Set<string>();
  let cur = resolve(cwd && cwd.trim() ? cwd : process.cwd());
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    if (visitedDirs.has(cur)) break;
    visitedDirs.add(cur);
    ancestors.push(cur);
    if (cur === home) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    for (const name of CONTEXT_FILENAMES) {
      pushIfExists(join(dir, name));
    }
  }

  const files: ContextFile[] = [];
  let remaining = MAX_TOTAL_CONTEXT_CHARS;
  for (const p of orderedPaths) {
    if (remaining <= 200) break;
    try {
      let content = readFileSync(p, "utf8").trim();
      if (!content) continue;
      const cap = Math.min(MAX_SINGLE_CONTEXT_CHARS, remaining);
      if (content.length > cap) {
        content = `${content.slice(0, cap)}\n...[truncated]`;
      }
      remaining -= content.length;
      files.push({ path: p, content });
    } catch {
      // Ignore unreadable files.
    }
  }
  return files;
}

/**
 * Builds the compact Turn-1 workspace context block injected once into Gemini Web DevMode:
 * - Configured Pi `mcp.json` namespaces callable via `codemode`
 * - Compact index of available skills (full body inlined automatically on `$skill` / `/skill:name`)
 * - Global & project `AGENTS.md` / `CLAUDE.md` instructions
 */
export function buildTurn1ContextBlock(params: {
  cwd: string;
  userMcpConfigs: UserMcpServerConfig[];
  skills: DiscoveredSkill[];
  includeGlobal?: boolean;
  globalAgentDir?: string;
}): string {
  const sections: string[] = [];

  if (params.userMcpConfigs.length > 0) {
    const lines = params.userMcpConfigs.map((cfg) => {
      const jsNs = normalizeNamespaceName(cfg.name);
      const desc = cfg.description ? ` — ${cfg.description}` : "";
      const kind = cfg.url ? "http" : "stdio";
      return `- \`tools.${jsNs}.<tool>(args)\` (server \`${cfg.name}\`, ${kind})${desc}`;
    });
    sections.push(
      [
        "<codemode_namespaces>",
        "The `codemode` MCP tool runs async JS with `tools.<localOrT3Tool>(args)` AND these configured Pi MCP servers (lazy-connected on demand; call `await api('<ns>')` or `await searchTools('query')` inside `codemode` to inspect exact tool schemas):",
        ...lines,
        "</codemode_namespaces>",
      ].join("\n"),
    );
  }

  if (params.skills.length > 0) {
    const names = params.skills.map((s) => s.name).join(", ");
    sections.push(
      [
        "<available_skills>",
        `Installed skills (${params.skills.length}; referencing \`$name\` or \`/skill:name\` auto-inlines its SKILL.md; if a task clearly matches one, read \`~/.pi/agent/skills/<name>/SKILL.md\` or \`~/.agents/skills/<name>/SKILL.md\`): ${names}`,
        "</available_skills>",
      ].join("\n"),
    );
  }

  const contextFiles = discoverContextFiles(params.cwd, {
    includeGlobal: params.includeGlobal,
    globalDir: params.globalAgentDir,
  });
  if (contextFiles.length > 0) {
    const blocks = contextFiles.map(
      (f) => `<context_file path="${f.path}">\n${f.content}\n</context_file>`,
    );
    sections.push(`<workspace_instructions>\n${blocks.join("\n\n")}\n</workspace_instructions>`);
  }

  return sections.join("\n\n");
}
