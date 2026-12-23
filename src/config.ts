import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type InteractionMode = "chat" | "task";
export type ThinkingLevel = "low" | "medium" | "high";
export type AccountTier = "pro" | "free";
export type LogicalModelId =
  | "gemini-neon-pool"
  | "gemini-neon-jio"
  | "gemini-argon-task-pool"
  | "gemini-helium-pool";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"] as const;

export function resolveThinkingLevel(value?: string): ThinkingLevel {
  const norm = (value ?? "").trim().toLowerCase();
  if (norm === "low" || norm === "medium" || norm === "high") return norm;
  return "medium";
}

export interface ModelSpec {
  id: LogicalModelId;
  name: string;
  description: string;
  interactionMode: InteractionMode;
  accountModel: "gemini-neon" | "gemini-argon-task" | "gemini-helium";
  observedBadge: "Neon" | "Argon" | "Helium";
  tier: AccountTier;
  pinnedAccountId?: string;
}

/** Single source of truth for advertised ACP models and routing rules. */
export const MODEL_SPECS: readonly ModelSpec[] = [
  {
    id: "gemini-neon-pool",
    name: "Gemini Neon (Pro Pool, Chat)",
    description: "Chat mode (default); auto-rotates across AI Pro accounts.",
    interactionMode: "chat",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
  },
  {
    id: "gemini-neon-jio",
    name: "Gemini Neon (Primary Pro Pinned, Chat)",
    description: "Chat mode; pinned to /u/1 mualim-pro for clean daily benchmarking.",
    interactionMode: "chat",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
    pinnedAccountId: "mualim-pro",
  },
  {
    id: "gemini-argon-task-pool",
    name: "Gemini Argon (Pro Pool, Task Mode)",
    description: "Task mode (opt-in); cloud microVM + remote browser + local pi MCP.",
    interactionMode: "task",
    accountModel: "gemini-argon-task",
    observedBadge: "Argon",
    tier: "pro",
  },
  {
    id: "gemini-helium-pool",
    name: "Gemini Helium (Free Pool, Chat)",
    description: "Chat mode; auto-rotates across Free accounts.",
    interactionMode: "chat",
    accountModel: "gemini-helium",
    observedBadge: "Helium",
    tier: "free",
  },
] as const;

export const MODEL_SPEC_BY_ID = new Map<string, ModelSpec>(
  MODEL_SPECS.map((m) => [m.id, m]),
);

export function resolveModelSpec(modelId?: string): ModelSpec {
  if (modelId) {
    const exact = MODEL_SPEC_BY_ID.get(modelId);
    if (exact) return exact;
  }
  return MODEL_SPECS[0]!;
}

export interface McpConfig {
  host: string;
  port: number;
  secret: string;
  public_url: string;
  devmode_app_mention: string;
  bash_soft_timeout_sec: number;
  load_pi_extensions: boolean;
  load_user_mcp: boolean;
  enable_codemode: boolean;
  max_delegation_depth: number;
}

export interface BrowserConfig {
  engine: "ardia";
  default_mode: InteractionMode;
  task_mode_system_guardrail: boolean;
  task_mode_fallback_to_chat: boolean;
  max_concurrent_tabs: number;
  keepalive_interval_sec: number;
  artifact_dir: string;
  relay_tool_images: boolean;
  socket_path?: string;
}

export interface TelemetryConfig {
  db_path: string;
  capture_usage_on_session_end: boolean;
}

export interface AppConfig {
  mcp: McpConfig;
  browser: BrowserConfig;
  telemetry: TelemetryConfig;
}

export interface AccountEntry {
  id: string;
  profile: string;
  user_index: number;
  tier: AccountTier;
  models: string[];
  priority: number;
}

export interface AccountsFile {
  accounts: AccountEntry[];
}

export const CONFIG_DIR = join(homedir(), ".config", "gemini-web-acp");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const ACCOUNTS_PATH = join(CONFIG_DIR, "accounts.json");
export const DEFAULT_DB_PATH = join(
  homedir(),
  ".local",
  "share",
  "gemini-web-acp",
  "telemetry.db",
);

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function resolveFsPath(p: string, cwd?: string): string {
  const expanded = expandHome(p);
  return cwd ? resolve(cwd, expanded) : resolve(expanded);
}

/**
 * Memory-safe SHA-256 content key for deduplicating local attachments.
 * Files larger than `maxBytes` (default 16 MiB, e.g. large videos) fall back
 * to a fast metadata key (`meta:<size>:<mtimeMs>`) instead of loading into RAM.
 */
export function hashFileContent(filePath: string, maxBytes = 16 * 1024 * 1024): string | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      return `meta:${st.size}:${Math.trunc(st.mtimeMs)}`;
    }
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

/** Diagnostic log writer — ALWAYS writes to stderr so ACP stdout stays pure JSON-RPC. */
export function logStderr(scope: string, message: string, extra?: unknown): void {
  const ts = new Date().toISOString();
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : "";
  process.stderr.write(`[${ts}] [${scope}] ${message}${suffix}\n`);
}

export function defaultConfig(secret = randomBytes(24).toString("hex")): AppConfig {
  return {
    mcp: {
      host: "127.0.0.1",
      port: 18421,
      secret,
      public_url: `https://your-tunnel.trycloudflare.com/mcp/${secret}`,
      devmode_app_mention: "@GeminiACP",
      bash_soft_timeout_sec: 20,
      load_pi_extensions: true,
      load_user_mcp: true,
      enable_codemode: true,
      max_delegation_depth: 2,
    },
    browser: {
      engine: "ardia",
      default_mode: "chat",
      task_mode_system_guardrail: true,
      task_mode_fallback_to_chat: false,
      max_concurrent_tabs: 5,
      keepalive_interval_sec: 600,
      artifact_dir: ".gemini-artifacts",
      relay_tool_images: true,
    },
    telemetry: {
      db_path: DEFAULT_DB_PATH,
      capture_usage_on_session_end: true,
    },
  };
}

export function defaultAccounts(): AccountsFile {
  return {
    accounts: [
      { id: "mualim-pro", profile: "pro", user_index: 1, tier: "pro", models: ["gemini-neon", "gemini-argon-task", "gemini-helium"], priority: 1 },
      { id: "alsaboor1-pro", profile: "pro", user_index: 2, tier: "pro", models: ["gemini-neon", "gemini-argon-task", "gemini-helium"], priority: 2 },
      { id: "mughalistian-pro", profile: "pro", user_index: 3, tier: "pro", models: ["gemini-neon", "gemini-argon-task", "gemini-helium"], priority: 3 },
      { id: "saboor-free", profile: "free", user_index: 0, tier: "free", models: ["gemini-helium"], priority: 10 },
    ],
  };
}

function readJsonFile<T>(path: string): Partial<T> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Partial<T>;
  } catch (err) {
    logStderr("config", `Failed to parse ${path}: ${String(err)}`);
    return null;
  }
}

export function loadConfig(configPath = CONFIG_PATH): AppConfig {
  const base = defaultConfig();
  const raw = readJsonFile<AppConfig>(configPath);
  if (!raw) return base;
  const mcp: McpConfig = { ...base.mcp, ...(raw.mcp ?? {}) };
  const browser: BrowserConfig = { ...base.browser, ...(raw.browser ?? {}) };
  const telemetry: TelemetryConfig = { ...base.telemetry, ...(raw.telemetry ?? {}) };
  // Enforce Ardia hard cap of 5 concurrent active Gemini tabs.
  browser.max_concurrent_tabs = Math.max(1, Math.min(5, browser.max_concurrent_tabs));
  telemetry.db_path = expandHome(telemetry.db_path);
  return { mcp, browser, telemetry };
}

export function loadAccounts(accountsPath = ACCOUNTS_PATH): AccountEntry[] {
  const raw = readJsonFile<AccountsFile>(accountsPath);
  const list = raw?.accounts && Array.isArray(raw.accounts) && raw.accounts.length > 0
    ? raw.accounts
    : defaultAccounts().accounts;
  return [...list].sort((a, b) => a.priority - b.priority);
}

export function initConfigFiles(force = false): { configPath: string; accountsPath: string; created: string[] } {
  const created: string[] = [];
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  if (force || !existsSync(CONFIG_PATH)) {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig(), null, 2) + "\n", { mode: 0o600 });
    created.push(CONFIG_PATH);
  }
  if (force || !existsSync(ACCOUNTS_PATH)) {
    mkdirSync(dirname(ACCOUNTS_PATH), { recursive: true });
    writeFileSync(ACCOUNTS_PATH, JSON.stringify(defaultAccounts(), null, 2) + "\n", { mode: 0o600 });
    created.push(ACCOUNTS_PATH);
  }
  return { configPath: CONFIG_PATH, accountsPath: ACCOUNTS_PATH, created };
}
