import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MODEL_SPECS } from "../config.ts";

export interface DiscoveredSkill {
  name: string;
  description: string;
  skillFile: string;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
  input?: { hint: string } | { type: "text"; hint: string };
  _meta?: Record<string, unknown>;
}

function unquoteYaml(val: string): string {
  const t = val.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/**
 * Parses YAML frontmatter supporting single-line scalars as well as multiline folded (`>`, `>-`, `>+`)
 * and literal (`|`, `|-`, `|+`) block scalars (matching Pi-Bolt skill frontmatter parsing).
 */
export function parseFrontmatter(content: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!m?.[1]) return {};
  const lines = m[1].split(/\r?\n/);
  const out: { name?: string; description?: string } = {};

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const km = /^(name|description):\s*(.*)$/.exec(line);
    if (!km) {
      i += 1;
      continue;
    }
    const key = km[1] as "name" | "description";
    const rest = (km[2] ?? "").trim();

    if (/^[>|][+-]?\d*$/.test(rest)) {
      const isFolded = rest.startsWith(">");
      const blockLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (next.trim() === "") {
          blockLines.push("");
          i += 1;
          continue;
        }
        if (/^\s+/.test(next)) {
          blockLines.push(next.trim());
          i += 1;
        } else {
          break;
        }
      }
      const joined = isFolded
        ? blockLines.filter((l) => l.length > 0).join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trim();
      if (joined) out[key] = joined;
      continue;
    }

    if (rest) {
      out[key] = unquoteYaml(rest);
    } else {
      // Handle indented continuation line after `key:` with nothing on the same line.
      const cont: string[] = [];
      i += 1;
      while (i < lines.length && /^\s+/.test(lines[i] ?? "")) {
        cont.push((lines[i] ?? "").trim());
        i += 1;
      }
      if (cont.length > 0) out[key] = unquoteYaml(cont.join(" "));
      continue;
    }
    i += 1;
  }
  return out;
}

/** Reads SKILL.md body (frontmatter stripped) for inline `<skill>` prompt injection. */
export function readSkillBody(skill: DiscoveredSkill, maxChars = 16_000): string | null {
  try {
    const raw = readFileSync(skill.skillFile, "utf8");
    const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
    if (!stripped) return null;
    return stripped.length > maxChars ? `${stripped.slice(0, maxChars)}\n...[skill truncated]` : stripped;
  } catch {
    return null;
  }
}

const MAX_SKILL_WALK_DEPTH = 64;

/** Discovers SKILL.md files from cwd/ancestor project dirs and global user skill dirs (supports symlinks). */
export function discoverSkills(cwd: string): DiscoveredSkill[] {
  const dirs: string[] = [];
  const home = resolve(homedir());
  const visitedAncestors = new Set<string>();
  let cur = resolve(cwd && cwd.trim() ? cwd : process.cwd());
  // Walk from cwd up to home (or root) for project/ancestor .pi/skills and .agents/skills.
  for (let depth = 0; depth < MAX_SKILL_WALK_DEPTH; depth += 1) {
    if (cur === home || visitedAncestors.has(cur)) break;
    visitedAncestors.add(cur);
    dirs.push(join(cur, ".pi", "skills"));
    dirs.push(join(cur, ".agents", "skills"));
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  dirs.push(join(home, ".pi", "agent", "skills"));
  dirs.push(join(home, ".agents", "skills"));

  const seenDirs = new Set<string>();
  const seen = new Set<string>();
  const skills: DiscoveredSkill[] = [];

  for (const base of dirs) {
    try {
      if (!existsSync(base)) continue;
    } catch {
      continue;
    }
    let canonicalBase = base;
    try {
      canonicalBase = realpathSync(base);
    } catch {
      // Keep raw base path.
    }
    if (seenDirs.has(canonicalBase)) continue;
    seenDirs.add(canonicalBase);
    let entries: string[];
    try {
      entries = readdirSync(base);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = join(base, entry);
      try {
        if (!statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      const skillFile = join(dir, "SKILL.md");
      try {
        if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;
      } catch {
        continue;
      }
      let raw = "";
      try {
        raw = readFileSync(skillFile, "utf8").slice(0, 4000);
      } catch {
        continue;
      }
      const fm = parseFrontmatter(raw);
      const name = fm.name || entry;
      if (seen.has(name)) continue;
      seen.add(name);
      const cleanDesc = (fm.description || `Load skill ${name}`).replace(/\s+/g, " ").trim();
      skills.push({
        name,
        description: cleanDesc.slice(0, 160),
        skillFile,
      });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Builds ACP v1/v2 `available_commands_update` list: built-in slash commands plus
 * skills tagged for T3 Code's `$` Skills picker (`$name` + `cognition.ai/category: Skills`).
 */
export function buildAvailableCommands(skills: DiscoveredSkill[], protocolVersion = 1): AcpAvailableCommand[] {
  const modelIds = MODEL_SPECS.map((m) => m.id).join(", ");
  const input = (hint: string) =>
    protocolVersion >= 2 ? { type: "text" as const, hint } : { hint };
  return [
    { name: "model", description: `Switch Gemini Web model (${modelIds})`, input: input("model-id") },
    { name: "mode", description: "Switch Gemini Web mode (chat | task)", input: input("chat | task") },
    { name: "thinking", description: "Set Gemini Web thinking level (low | medium | high)", input: input("low | medium | high") },
    { name: "stats", description: "Show today's SQLite token telemetry summary" },
    { name: "usage", description: "Show per-account 5h/weekly remaining quota and token usage (pass 'live' to refresh)", input: input("live | account-id") },
    { name: "sessions", description: "List persisted SQLite ACP sessions & Gemini chat IDs" },
    { name: "handoff", description: "Export a structured context handoff block for moving this session to another harness or thread" },
    { name: "compact", description: "Compact thread context into a fresh Gemini Web chat with a concise handoff summary", input: input("optional focus instructions") },
    ...skills.map((s) => ({
      name: `$${s.name}`,
      description: s.description,
      _meta: { "cognition.ai/category": "Skills" },
    })),
  ];
}

const SKILL_REF_RE = /(?<![a-zA-Z0-9_])(?:\/skill:|\$)([a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9_-])?)/g;

/** Finds skills referenced via `/skill:<name>` or `$<name>` in a user prompt. */
export function matchReferencedSkills(promptText: string, skills: DiscoveredSkill[]): DiscoveredSkill[] {
  if (!promptText || skills.length === 0) return [];
  const byName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const matched: DiscoveredSkill[] = [];
  const seen = new Set<string>();
  for (const m of promptText.matchAll(SKILL_REF_RE)) {
    const key = m[1]?.replace(/\.+$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    const hit = byName.get(key);
    if (hit) {
      seen.add(key);
      matched.push(hit);
    }
  }
  return matched;
}
