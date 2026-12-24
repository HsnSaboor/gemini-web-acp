import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type InteractionMode = "chat" | "task";
export type ThinkingLevel = "low" | "medium" | "high";
export type AccountTier = "pro" | "free";
export type DriverMode = "http_utls" | "ardia_fallback";

export type LogicalModelId =
  | "gemini-neon-high-pool"
  | "gemini-neon-high-jio"
  | "gemini-task-pro-pool"
  | "gemini-helium-high-pool";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["low", "medium", "high"] as const;

export function resolveThinkingLevel(value?: string, fallback: ThinkingLevel = "high"): ThinkingLevel {
  const norm = (value ?? "").trim().toLowerCase();
  if (norm === "low" || norm === "medium" || norm === "high") return norm;
  return fallback;
}

export interface ModelSpec {
  id: LogicalModelId;
  name: string;
  description: string;
  interactionMode: InteractionMode;
  defaultThinking: ThinkingLevel;
  accountModel: "gemini-neon" | "gemini-helium";
  observedBadge: "Neon" | "Helium";
  tier: AccountTier;
  pinnedAccountId?: string;
}

export const MODEL_SPECS: readonly ModelSpec[] = [
  {
    id: "gemini-neon-high-pool",
    name: "Gemini Neon High (Pro Pool)",
    description: "Chat mode with High thinking; rotates across AI Pro accounts by lowest 5h usage.",
    interactionMode: "chat",
    defaultThinking: "high",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
  },
  {
    id: "gemini-neon-high-jio",
    name: "Gemini Neon High (Primary Pro Pinned)",
    description: "Chat mode with High thinking pinned to primary Pro account for clean benchmarking.",
    interactionMode: "chat",
    defaultThinking: "high",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
    pinnedAccountId: "mualim-pro",
  },
  {
    id: "gemini-task-pro-pool",
    name: "Gemini Task High (Pro Pool)",
    description: "Opt-in Task mode with Turn-1 split-brain guardrail; rotates across AI Pro pool.",
    interactionMode: "task",
    defaultThinking: "high",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
  },
  {
    id: "gemini-helium-high-pool",
    name: "Gemini Helium High (Free Pool)",
    description: "Chat mode with High thinking; rotates across Free accounts (Helium).",
    interactionMode: "chat",
    defaultThinking: "high",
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

export interface GeminiHttpConfig {
  driver: DriverMode;
  default_mode: InteractionMode;
  default_thinking: ThinkingLevel;
  cookie_keepalive_sec: number;
  task_mode_system_guardrail: boolean;
  auto_allow_devmode_tools: boolean;
  fallback_engine: "ardia";
  fallback_enabled: boolean;
  ardia_socket_path?: string;
  artifact_dir: string;
  cookies_dir: string;
  calibration_path: string;
  request_timeout_ms: number;
}

export interface TelemetryConfig {
  db_path: string;
  capture_usage_on_session_start: boolean;
  capture_usage_on_session_end: boolean;
}

export interface AppConfig {
  mcp: McpConfig;
  gemini_http: GeminiHttpConfig;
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
export const COOKIES_DIR = join(CONFIG_DIR, "cookies");
export const CALIBRATION_PATH = join(CONFIG_DIR, "devmode-calibration.json");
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

// Large files fall back to size+mtime metadata so hashing never buffers huge media into RAM.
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

// Always write diagnostics to stderr so ACP stdout remains pure JSON-RPC.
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
    gemini_http: {
      driver: "http_utls",
      default_mode: "chat",
      default_thinking: "high",
      cookie_keepalive_sec: 600,
      task_mode_system_guardrail: true,
      auto_allow_devmode_tools: true,
      fallback_engine: "ardia",
      fallback_enabled: false,
      artifact_dir: ".gemini-artifacts",
      cookies_dir: COOKIES_DIR,
      calibration_path: CALIBRATION_PATH,
      request_timeout_ms: 120_000,
    },
    telemetry: {
      db_path: DEFAULT_DB_PATH,
      capture_usage_on_session_start: true,
      capture_usage_on_session_end: true,
    },
  };
}

export function defaultAccounts(): AccountsFile {
  return {
    accounts: [
      { id: "mualim-pro", profile: "pro", user_index: 1, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 1 },
      { id: "alsaboor1-pro", profile: "pro", user_index: 2, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 2 },
      { id: "mughalistian-pro", profile: "pro", user_index: 3, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 3 },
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
  const gemini_http: GeminiHttpConfig = { ...base.gemini_http, ...(raw.gemini_http ?? {}) };
  const telemetry: TelemetryConfig = { ...base.telemetry, ...(raw.telemetry ?? {}) };
  gemini_http.cookie_keepalive_sec = Math.max(60, gemini_http.cookie_keepalive_sec);
  gemini_http.cookies_dir = expandHome(gemini_http.cookies_dir);
  gemini_http.calibration_path = expandHome(gemini_http.calibration_path);
  telemetry.db_path = expandHome(telemetry.db_path);
  return { mcp, gemini_http, telemetry };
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
