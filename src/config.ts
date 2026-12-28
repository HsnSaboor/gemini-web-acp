import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type InteractionMode = "chat" | "task";
export type ThinkingLevel = "low" | "medium" | "high";
export type AccountTier = "pro" | "free";
export type AccountBillingKind = "paid_pro" | "non_paid_pro" | "free" | "ultra";
export type DriverMode = "http_utls" | "ardia_fallback";
export type CookieRotationMode = "passive" | "active";

export type LogicalModelId =
  | "gemini-neon-high-pool"
  | "gemini-helium-high-pro-pool"
  | "gemini-task-pro-pool"
  | "gemini-helium-task-pro-pool";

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
    name: "Gemini Neon Chat",
    description: "Neon Chat with configurable thinking; rotates across AI Pro accounts.",
    interactionMode: "chat",
    defaultThinking: "high",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
  },
  {
    id: "gemini-helium-high-pro-pool",
    name: "Gemini Helium Chat",
    description: "Helium Chat with configurable thinking; rotates across AI Pro accounts.",
    interactionMode: "chat",
    defaultThinking: "high",
    accountModel: "gemini-helium",
    observedBadge: "Helium",
    tier: "pro",
  },
  {
    id: "gemini-task-pro-pool",
    name: "Gemini Neon Task",
    description: "Neon Task mode with fixed High thinking; rotates across AI Pro accounts.",
    interactionMode: "task",
    defaultThinking: "high",
    accountModel: "gemini-neon",
    observedBadge: "Neon",
    tier: "pro",
  },
  {
    id: "gemini-helium-task-pro-pool",
    name: "Gemini Helium Task",
    description: "Helium Task mode with fixed High thinking; rotates across AI Pro accounts.",
    interactionMode: "task",
    defaultThinking: "high",
    accountModel: "gemini-helium",
    observedBadge: "Helium",
    tier: "pro",
  },
] as const;

export const MODEL_SPEC_BY_ID = new Map<string, ModelSpec>(
  MODEL_SPECS.map((m) => [m.id, m]),
);

const LEGACY_MODEL_ALIASES: Readonly<Record<string, LogicalModelId>> = {
  "gemini-helium-high-pool": "gemini-helium-high-pro-pool",
};

export function isKnownModelId(modelId: string): boolean {
  if (!modelId) return false;
  return MODEL_SPEC_BY_ID.has(modelId) || Object.hasOwn(LEGACY_MODEL_ALIASES, modelId);
}

export function resolveModelSpec(modelId?: string): ModelSpec {
  if (modelId) {
    const exact = MODEL_SPEC_BY_ID.get(modelId);
    if (exact) return exact;
    const aliased = LEGACY_MODEL_ALIASES[modelId];
    if (aliased) {
      const mapped = MODEL_SPEC_BY_ID.get(aliased);
      if (mapped) return mapped;
    }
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
  remote_peers?: string[];
}

export interface GeminiHttpConfig {
  driver: DriverMode;
  default_mode: InteractionMode;
  default_thinking: ThinkingLevel;
  cookie_keepalive_sec: number;
  cookie_rotation_mode: CookieRotationMode;
  task_mode_system_guardrail: boolean;
  auto_allow_devmode_tools: boolean;
  fallback_engine: "ardia";
  fallback_enabled: boolean;
  ardia_socket_path?: string;
  artifact_dir: string;
  artifact_max_bytes: number;
  artifact_stall_timeout_ms: number;
  cookies_dir: string;
  calibration_path: string;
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
  billing_kind?: AccountBillingKind;
}

export interface AccountsFile {
  accounts: AccountEntry[];
}

export const CONFIG_DIR = join(homedir(), ".config", "gemini-web-acp");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const ACCOUNTS_PATH = join(CONFIG_DIR, "accounts.json");
export const COOKIES_DIR = join(CONFIG_DIR, "cookies");
export const CALIBRATION_PATH = join(CONFIG_DIR, "devmode-calibration.json");
export const CONNECTOR_CACHE_PATH = join(CONFIG_DIR, "connector-cache.json");
export const TASK_STATE_CACHE_PATH = join(CONFIG_DIR, "task-state.json");
export const WIZ_CACHE_PATH = join(CONFIG_DIR, "wiz-cache.json");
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
      remote_peers: [],
    },
    gemini_http: {
      driver: "http_utls",
      default_mode: "chat",
      default_thinking: "high",
      cookie_keepalive_sec: 600,
      cookie_rotation_mode: "passive",
      task_mode_system_guardrail: true,
      auto_allow_devmode_tools: true,
      fallback_engine: "ardia",
      fallback_enabled: false,
      artifact_dir: ".gemini-artifacts",
      artifact_max_bytes: 262_144_000,
      artifact_stall_timeout_ms: 30_000,
      cookies_dir: COOKIES_DIR,
      calibration_path: CALIBRATION_PATH,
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
      { id: "mualim-pro", profile: "pro", user_index: 2, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 1 },
      { id: "alsaboor1-pro", profile: "pro", user_index: 3, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 2 },
      { id: "mughalistian-pro", profile: "pro", user_index: 1, tier: "pro", models: ["gemini-neon", "gemini-helium"], priority: 3 },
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

export function normalizeRemotePeers(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().replace(/\/+$/, "");
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    } catch {
      // Ignore malformed peer URLs.
    }
  }
  return out;
}

export function loadConfig(configPath?: string): AppConfig {
  const effectivePath = configPath ?? (process.env.GEMINI_WEB_ACP_CONFIG ? expandHome(process.env.GEMINI_WEB_ACP_CONFIG) : CONFIG_PATH);
  const base = defaultConfig();
  const raw = readJsonFile<AppConfig>(effectivePath);
  const mcp: McpConfig = { ...base.mcp, ...(raw?.mcp ?? {}) };
  const gemini_http: GeminiHttpConfig = { ...base.gemini_http, ...(raw?.gemini_http ?? {}) };
  const telemetry: TelemetryConfig = { ...base.telemetry, ...(raw?.telemetry ?? {}) };

  if (process.env.GEMINI_WEB_ACP_PORT) {
    const envPort = Number(process.env.GEMINI_WEB_ACP_PORT);
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
      mcp.port = envPort;
    }
  }
  if (process.env.GEMINI_WEB_ACP_DB_PATH) {
    telemetry.db_path = process.env.GEMINI_WEB_ACP_DB_PATH;
  }

  mcp.port = Number.isInteger(mcp.port) && mcp.port >= 1 && mcp.port <= 65535 ? mcp.port : base.mcp.port;
  mcp.bash_soft_timeout_sec =
    Number.isFinite(mcp.bash_soft_timeout_sec) && mcp.bash_soft_timeout_sec >= 1
      ? Math.floor(mcp.bash_soft_timeout_sec)
      : base.mcp.bash_soft_timeout_sec;
  mcp.max_delegation_depth =
    Number.isFinite(mcp.max_delegation_depth) && mcp.max_delegation_depth >= 0
      ? Math.floor(mcp.max_delegation_depth)
      : base.mcp.max_delegation_depth;
  mcp.remote_peers = normalizeRemotePeers(mcp.remote_peers);
  gemini_http.driver = gemini_http.driver === "ardia_fallback" ? "ardia_fallback" : "http_utls";
  gemini_http.default_mode = gemini_http.default_mode === "task" ? "task" : "chat";
  gemini_http.default_thinking = resolveThinkingLevel(gemini_http.default_thinking, base.gemini_http.default_thinking);
  gemini_http.cookie_keepalive_sec = Number.isFinite(gemini_http.cookie_keepalive_sec)
    ? Math.max(60, Math.floor(gemini_http.cookie_keepalive_sec))
    : base.gemini_http.cookie_keepalive_sec;
  gemini_http.cookie_rotation_mode =
    gemini_http.cookie_rotation_mode === "active" ? "active" : "passive";
  gemini_http.artifact_max_bytes = Number.isFinite(gemini_http.artifact_max_bytes)
    ? Math.max(1_048_576, Math.floor(gemini_http.artifact_max_bytes))
    : base.gemini_http.artifact_max_bytes;
  gemini_http.artifact_stall_timeout_ms = Number.isFinite(gemini_http.artifact_stall_timeout_ms)
    ? Math.max(5_000, Math.floor(gemini_http.artifact_stall_timeout_ms))
    : base.gemini_http.artifact_stall_timeout_ms;
  gemini_http.cookies_dir = expandHome(gemini_http.cookies_dir);
  gemini_http.calibration_path = expandHome(gemini_http.calibration_path);
  telemetry.db_path = expandHome(telemetry.db_path);
  return { mcp, gemini_http, telemetry };
}

export function loadAccounts(accountsPath?: string): AccountEntry[] {
  const effectivePath = accountsPath ?? (process.env.GEMINI_WEB_ACP_ACCOUNTS ? expandHome(process.env.GEMINI_WEB_ACP_ACCOUNTS) : ACCOUNTS_PATH);
  const raw = readJsonFile<AccountsFile>(effectivePath);
  const validEntries: AccountEntry[] = [];
  if (raw?.accounts && Array.isArray(raw.accounts)) {
    for (const entry of raw.accounts) {
      if (!entry || typeof entry !== "object") continue;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const profile = typeof entry.profile === "string" ? entry.profile.trim() : "";
      if (!id || !profile || !Number.isInteger(entry.user_index) || entry.user_index < 0) continue;
      const tier: AccountTier = entry.tier === "free" ? "free" : "pro";
      const filteredModels = Array.isArray(entry.models)
        ? entry.models
            .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
            .map((m) => m.trim())
        : [];
      const models =
        filteredModels.length > 0
          ? filteredModels
          : tier === "free"
            ? ["gemini-helium"]
            : ["gemini-neon", "gemini-helium"];
      const rawBilling = (entry as { billing_kind?: unknown }).billing_kind;
      const billing_kind: AccountBillingKind | undefined =
        rawBilling === "paid_pro" ||
        rawBilling === "non_paid_pro" ||
        rawBilling === "free" ||
        rawBilling === "ultra"
          ? rawBilling
          : undefined;
      validEntries.push({
        id,
        profile,
        user_index: entry.user_index,
        tier,
        models,
        priority: Number.isFinite(entry.priority) ? entry.priority : 100,
        ...(billing_kind ? { billing_kind } : {}),
      });
    }
  }
  const list = validEntries.length > 0 ? validEntries : defaultAccounts().accounts;
  const sorted = [...list].sort((a, b) => a.priority - b.priority);
  const seenIds = new Set<string>();
  const deduped: AccountEntry[] = [];
  for (const acc of sorted) {
    if (seenIds.has(acc.id)) continue;
    seenIds.add(acc.id);
    deduped.push(acc);
  }
  return deduped;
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
