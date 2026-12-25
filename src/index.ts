import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import pkg from "../package.json";
import { AcpServer } from "./acp/server.ts";
import { SessionContext } from "./acp/session.ts";
import { exportArdiaCookies, readArdiaDevtoolsUrl } from "./browser/ardia-fallback.ts";
import {
  ACCOUNTS_PATH,
  CONFIG_PATH,
  WIZ_CACHE_PATH,
  initConfigFiles,
  loadAccounts,
  loadConfig,
  logStderr,
} from "./config.ts";
import { BootstrapCache } from "./gemini-http/bootstrap.ts";
import { loadCalibration, parseCurlCommand, saveCalibration } from "./gemini-http/calibrate.ts";
import { GeminiHttpClient } from "./gemini-http/client.ts";
import { GeminiHttpPool } from "./gemini-http/pool.ts";
import { GeminiHttpDriver } from "./gemini-http/stream.ts";
import { getBotGuardSolver } from "./gemini-http/botguard.ts";
import { startMcpServer } from "./mcp/server.ts";
import { loadUserMcpConfigs } from "./mcp/user-mcp.ts";
import {
  formatAccountsList,
  formatAccountUsage,
  formatDailyStats,
  formatExport,
  formatSessionsList,
  formatUsageBreakdown,
  formatWindowStats,
} from "./telemetry/cli-report.ts";
import { TelemetryDB } from "./telemetry/db.ts";
import { countTokens, getActiveTokenizerId } from "./telemetry/tokenizer.ts";
import { perfLog, newPerfTrace } from "./perf.ts";

function parseFlag(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      return val.length > 0 ? val : undefined;
    }
    if (arg === name) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      return next;
    }
  }
  return undefined;
}

function hasFlagOrAssigned(args: string[], name: string): boolean {
  const prefix = `${name}=`;
  return args.some((a) => a === name || a.startsWith(prefix));
}

function parseFormatFlag<T extends string>(
  args: string[],
  allowed: readonly T[],
  defaultValue: T,
): T {
  if (!hasFlagOrAssigned(args, "--format")) return defaultValue;
  const raw = parseFlag(args, "--format")?.trim().toLowerCase();
  if (!raw || !(allowed as readonly string[]).includes(raw)) {
    console.error(
      `Invalid --format value: ${raw ?? "(empty)"} (expected one of: ${allowed.join(", ")})`,
    );
    process.exit(1);
  }
  return raw as T;
}

function parseWindowHoursFlag(args: string[]): number | undefined {
  if (!hasFlagOrAssigned(args, "--window")) return undefined;
  const raw = parseFlag(args, "--window")?.trim();
  if (!raw || !/^\d+h?$/i.test(raw)) {
    console.error(`Invalid --window value: ${raw ?? "(empty)"} (expected positive hours like 5 or 5h)`);
    process.exit(1);
  }
  const hours = Number(raw.replace(/h$/i, ""));
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
    console.error(`Invalid --window value: ${raw} (expected integer hours between 1 and 168)`);
    process.exit(1);
  }
  return hours;
}

const TZ_ALIASES: Record<string, string> = {
  PKT: "Asia/Karachi",
  UTC: "UTC",
  GMT: "UTC",
};

function parseTimeZoneFlag(args: string[]): string {
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (!hasFlagOrAssigned(args, "--tz")) return defaultTz;
  const raw = parseFlag(args, "--tz")?.trim();
  if (!raw) {
    console.error("Invalid --tz value: (empty) (expected IANA timezone, PKT, or UTC)");
    process.exit(1);
  }
  const resolved = TZ_ALIASES[raw.toUpperCase()] ?? raw;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: resolved });
    return resolved;
  } catch {
    console.error(`Invalid --tz value: ${raw} (expected valid IANA timezone, PKT, or UTC)`);
    process.exit(1);
  }
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function startBinaryUpgradeWatcher(
  scope: string,
  isIdle: () => boolean,
  onUpgrade: () => void,
): () => void {
  const execPath = process.execPath;
  if (!basename(execPath).startsWith("gemini-web-acp")) return () => {};
  let initialMtimeMs = 0;
  try {
    initialMtimeMs = statSync(execPath).mtimeMs;
  } catch {
    return () => {};
  }
  if (initialMtimeMs <= 0) return () => {};

  let consecutiveIdleUpgradeTicks = 0;
  const timer = setInterval(() => {
    if (!isIdle()) {
      consecutiveIdleUpgradeTicks = 0;
      return;
    }
    try {
      const currentMtimeMs = statSync(execPath).mtimeMs;
      if (currentMtimeMs > initialMtimeMs + 500) {
        consecutiveIdleUpgradeTicks += 1;
        if (consecutiveIdleUpgradeTicks < 2) return;
        logStderr(scope, `Detected updated binary at ${execPath}; exiting cleanly while idle`);
        onUpgrade();
      } else {
        consecutiveIdleUpgradeTicks = 0;
      }
    } catch {
      // Ignore transient ENOENT during atomic install rename.
    }
  }, 10_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function runAcp(): Promise<void> {
  process.on("unhandledRejection", (reason) => {
    logStderr("acp", `Unhandled rejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logStderr("acp", `Uncaught exception: ${String(err)}`);
  });

  const acpStartTrace = newPerfTrace("acp_startup");
  perfLog("acp_process_start", { pid: process.pid });
  const config = loadConfig();
  const accounts = loadAccounts();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const httpClient = new GeminiHttpClient({
    cookiesDir: config.gemini_http.cookies_dir,
    cookieRotationMode: config.gemini_http.cookie_rotation_mode,
  });
  const bootstrap = new BootstrapCache(httpClient, undefined, { ardiaProfile: "*", diskCachePath: WIZ_CACHE_PATH });
  const pool = new GeminiHttpPool(accounts, httpClient, bootstrap, config.gemini_http, telemetry);
  pool.hydrateCooldowns(telemetry.getRecentExhaustedAccounts());
  pool.startKeepalive();
  const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, config, telemetry);
  acpStartTrace.mark("core_constructed", { accounts: accounts.length });
  // Start the BotGuard VM and pre-warm WIZ tokens for Pro accounts in the background
  // so the first user turn skips cold start (~1.5s BotGuard + ~0.9-3.6s WIZ HTML fetch).
  const botGuardSolver = getBotGuardSolver();
  const botguardTokenPrefetch = botGuardSolver.prefetchToken();
  void botGuardSolver.warm().then(
    () => acpStartTrace.mark("botguard_warm"),
    () => {},
  );
  void botguardTokenPrefetch.then(
    () => acpStartTrace.mark("botguard_token_prefetched"),
    () => {},
  );
  for (const acc of accounts.filter((a) => a.tier === "pro")) {
    void bootstrap.get(acc).then(
      () => acpStartTrace.mark("wiz_prewarmed", { account_id: acc.id }),
      () => {},
    );
  }

  let acpServer: AcpServer | null = null;
  const mcpServer = startMcpServer({
    config: config.mcp,
    telemetry,
    getSession: (sid) => acpServer?.getSession(sid) ?? null,
  });
  logStderr(
    "mcp",
    `Streamable HTTP MCP (${mcpServer.isPrimary ? "primary" : "peer"}) listening on ${mcpServer.url}`,
  );

  acpServer = new AcpServer({
    config,
    telemetry,
    executor: driver,
    onSessionRegistered: (sid) => mcpServer.registerSession(sid),
    onSessionUnregistered: (sid) => mcpServer.unregisterSession(sid),
  });

  let cleanedUp = false;
  let stopBinaryWatcher: () => void = () => {};
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stopBinaryWatcher();
    mcpServer.stop();
    driver.dispose();
    pool.dispose();
    telemetry.close();
  };

  let shuttingDown = false;
  const beginShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (acpServer ? acpServer.shutdown(2000) : Promise.resolve())
      .catch(() => {})
      .finally(() => {
        cleanup();
        process.exit(0);
      });
  };

  // Detect on-disk binary upgrades and exit cleanly once completely idle (2 consecutive ticks).
  stopBinaryWatcher = startBinaryUpgradeWatcher(
    "acp",
    () => Boolean(acpServer?.isIdle()) && !mcpServer.hasInFlightRequests(),
    beginShutdown,
  );

  process.once("SIGINT", beginShutdown);
  process.once("SIGTERM", beginShutdown);

  acpStartTrace.mark("acp_ready");
  try {
    await acpServer.startStdio();
  } finally {
    cleanup();
  }
}

async function runStandaloneMcp(args: string[]): Promise<void> {
  const config = loadConfig();
  const cwd = parseFlag(args, "--cwd") ?? process.cwd();
  const portRaw = parseFlag(args, "--port");
  if (portRaw !== undefined) {
    const parsedPort = Number(portRaw);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      console.error(`Invalid --port value: ${portRaw} (expected integer 0..65535)`);
      process.exit(1);
    }
    config.mcp.port = parsedPort;
  }

  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const session = await SessionContext.create({ cwd, config });
  const mcpServer = startMcpServer({
    config: config.mcp,
    telemetry,
    // The standalone hub must never hijack explicit ACP session tool calls.
    getSession: (sid) => (sid ? null : session),
    preferPeers: true,
  });

  console.log(`MCP server ready: ${mcpServer.url}`);
  console.log(`Health endpoint: http://${config.mcp.host}:${mcpServer.port}/healthz`);
  console.log(`Workspace cwd: ${cwd}`);
  console.log(`Tools exposed: ${session.getTools().map((t) => t.name).join(", ")}`);

  let cleanedUp = false;
  let stopBinaryWatcher: () => void = () => {};
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stopBinaryWatcher();
    mcpServer.stop();
    session.dispose();
    telemetry.close();
  };

  await new Promise<void>((resolve) => {
    const onStop = () => {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      resolve();
    };
    stopBinaryWatcher = startBinaryUpgradeWatcher(
      "mcp",
      () => !mcpServer.hasInFlightRequests(),
      onStop,
    );
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
  });
  cleanup();
}

async function runUsage(args: string[]): Promise<void> {
  const config = loadConfig();
  const accounts = loadAccounts();
  const account = parseFlag(args, "--account");
  const live = hasFlag(args, "--live") || hasFlag(args, "--refresh");
  const showBreakdown = hasFlag(args, "--breakdown");
  const fmt = parseFormatFlag(args, ["table", "md", "json"] as const, "table");
  const tz = parseTimeZoneFlag(args);
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    if (live) {
      const httpClient = new GeminiHttpClient({
        cookiesDir: config.gemini_http.cookies_dir,
        cookieRotationMode: config.gemini_http.cookie_rotation_mode,
      });
      const bootstrap = new BootstrapCache(httpClient, undefined, { ardiaProfile: "*", diskCachePath: WIZ_CACHE_PATH });
      const pool = new GeminiHttpPool(accounts, httpClient, bootstrap, config.gemini_http, telemetry);
      try {
        const captured = await pool.refreshUsage(account, "manual");
        logStderr("usage", `Captured ${captured} live quota windows via jSf9Qc RPC`);
      } finally {
        pool.dispose();
      }
    }
    const summaries = telemetry.getAccountUsageSummaries(accounts, account);
    if (showBreakdown && fmt === "json") {
      console.log(
        JSON.stringify(
          {
            accounts: summaries,
            breakdown: telemetry.getSensitivityBreakdown(account),
            calibration: telemetry.getQuotaCalibration(account),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatAccountUsage(summaries, fmt, tz));
      if (showBreakdown) {
        console.log("");
        console.log(
          formatUsageBreakdown(
            telemetry.getSensitivityBreakdown(account),
            telemetry.getQuotaCalibration(account),
            fmt,
          ),
        );
      }
    }
  } finally {
    telemetry.close();
  }
}

async function runImportCookies(args: string[]): Promise<void> {
  const config = loadConfig();
  const accounts = loadAccounts();
  const requestedProfile = parseFlag(args, "--profile");
  const profiles = requestedProfile
    ? [requestedProfile]
    : [...new Set(accounts.map((a) => a.profile))];

  const cookies = await exportArdiaCookies();
  if (cookies.length === 0) {
    console.error("No Google/Gemini cookies found in Ardia. Log in to gemini.google.com first.");
    process.exit(1);
  }
  const client = new GeminiHttpClient({ cookiesDir: config.gemini_http.cookies_dir });
  for (const profile of profiles) {
    const path = client.saveProfileCookies(profile, cookies);
    console.log(`Saved ${cookies.length} Google/Gemini cookies for profile "${profile}" -> ${path}`);
  }
}

async function runCalibrateDevmode(args: string[]): Promise<void> {
  const config = loadConfig();
  const filePath = parseFlag(args, "--file");
  const raw = filePath
    ? readFileSync(filePath, "utf8")
    : await new Response(Bun.stdin.stream()).text();
  if (!raw.trim()) {
    console.error("Provide a DevTools 'Copy as cURL' snippet via stdin or --file <path>.");
    process.exit(1);
  }
  const cal = parseCurlCommand(raw);
  const outPath = saveCalibration(cal, config.gemini_http.calibration_path);
  console.log(`Calibrated ${cal.kind} (${cal.endpoint}) -> ${outPath}`);
}

function runAccounts(args: string[]): void {
  const config = loadConfig();
  const accounts = loadAccounts();
  const fmt = parseFormatFlag(args, ["table", "json"] as const, "table");
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    console.log(formatAccountsList(telemetry.getAccountUsageSummaries(accounts), fmt));
  } finally {
    telemetry.close();
  }
}

function runSessions(args: string[]): void {
  const config = loadConfig();
  const cwd = parseFlag(args, "--cwd");
  const fmt = parseFormatFlag(args, ["table", "json"] as const, "table");
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    console.log(formatSessionsList(telemetry.listSessions(cwd), fmt));
  } finally {
    telemetry.close();
  }
}

function runStats(args: string[]): void {
  const config = loadConfig();
  const account = parseFlag(args, "--account");
  const windowHours = parseWindowHoursFlag(args);
  const fmt = parseFormatFlag(args, ["table", "json"] as const, "table");
  const tz = parseTimeZoneFlag(args);
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    if (windowHours !== undefined) {
      const rows = telemetry.getWindowStats(account, windowHours, tz);
      console.log(fmt === "json" ? JSON.stringify(rows, null, 2) : formatWindowStats(rows));
    } else {
      const rows = telemetry.getDailyStats(account, tz);
      console.log(fmt === "json" ? JSON.stringify(rows, null, 2) : formatDailyStats(rows));
    }
  } finally {
    telemetry.close();
  }
}

function runExport(args: string[]): void {
  const config = loadConfig();
  const account = parseFlag(args, "--account");
  const fmt = parseFormatFlag(args, ["csv", "json"] as const, "csv");
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    console.log(formatExport(telemetry.getExportRows(account), fmt));
  } finally {
    telemetry.close();
  }
}

function runTelemetry(args: string[]): void {
  const [sub = ""] = args;
  if (sub !== "backfill") {
    console.error(`Unknown telemetry subcommand: ${sub || "(none)"} (expected: backfill)`);
    process.exit(1);
  }
  const config = loadConfig();
  const accounts = loadAccounts();
  const accountsMap = new Map<string, { billing_kind?: string }>();
  for (const a of accounts) {
    accountsMap.set(a.id, {
      billing_kind: a.billing_kind ?? (a.tier === "free" ? "free" : "paid_pro"),
    });
  }
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    const res = telemetry.backfillTelemetry(accountsMap);
    console.log(
      `Backfilled ${res.updated} turn(s) across ${res.sessions} (account, session) timeline(s).`,
    );
  } finally {
    telemetry.close();
  }
}

async function runDoctor(): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  for (const bin of ["rg", "fd", "cloudflared"]) {
    const found = Bun.which(bin);
    checks.push({ name: `bin:${bin}`, ok: Boolean(found), detail: found ?? "missing from PATH" });
  }
  const config = loadConfig();
  const accounts = loadAccounts();
  checks.push({ name: "driver", ok: true, detail: `${config.gemini_http.driver} (browserless HTTP/2)` });
  checks.push({ name: "config", ok: existsSync(CONFIG_PATH), detail: CONFIG_PATH });
  checks.push({ name: "accounts", ok: accounts.length > 0, detail: `${ACCOUNTS_PATH} (${accounts.length} accounts)` });

  const client = new GeminiHttpClient({ cookiesDir: config.gemini_http.cookies_dir });
  const profiles = [...new Set(accounts.map((a) => a.profile))];
  for (const profile of profiles) {
    const hasAuth = client.hasAuthCookies(profile);
    checks.push({
      name: `cookies:${profile}`,
      ok: hasAuth,
      detail: hasAuth
        ? `${client.cookieFilePath(profile)} (${client.loadProfileCookies(profile).length} cookies)`
        : `missing — run "gemini-web-acp import-cookies"`,
    });
  }

  const cal = loadCalibration(config.gemini_http.calibration_path);
  checks.push({
    name: "calibration",
    ok: true,
    detail: cal ? `${cal.kind} (${cal.capturedAt})` : "default built-in processSession profile",
  });

  const userMcps = loadUserMcpConfigs(process.cwd());
  checks.push({
    name: "user-mcp",
    ok: true,
    detail:
      userMcps.length > 0
        ? `${userMcps.length} server(s) via codemode: ${userMcps.map((m) => m.name).join(", ")}`
        : "none configured in ~/.pi/agent/mcp.json",
  });

  const t0 = performance.now();
  const tok = countTokens("gemini-web-acp v2 browserless gemma4 tokenizer probe");
  checks.push({
    name: "tokenizer",
    ok: tok > 0,
    detail: `${getActiveTokenizerId()} (${tok} tok in ${(performance.now() - t0).toFixed(1)}ms)`,
  });

  const ardiaUrl = readArdiaDevtoolsUrl();
  checks.push({
    name: "ardia-opt",
    ok: true,
    detail: ardiaUrl
      ? `optional CDP available (fallback_enabled=${config.gemini_http.fallback_enabled})`
      : `not running (not required; fallback_enabled=${config.gemini_http.fallback_enabled})`,
  });

  for (const c of checks) {
    console.log(`${c.ok ? "OK  " : "WARN"} ${c.name.padEnd(16)} ${c.detail}`);
  }
}

function printHelp(): void {
  console.log(`gemini-web-acp v${pkg.version} (Pure-Browserless HTTP/2 + Bun AOT)

Usage:
  gemini-web-acp [acp]                       Run ACP v1 stdio server + embedded MCP HTTP server
  gemini-web-acp mcp [--cwd DIR] [--port N]  Run standalone Streamable HTTP MCP server
  gemini-web-acp usage [--account ID] [--live] [--format table|md|json] [--tz TZ]
  gemini-web-acp accounts [--format table|json]
  gemini-web-acp sessions [--cwd DIR] [--format table|json]
  gemini-web-acp stats [--account ID] [--daily | --window 5h] [--format table|json] [--tz TZ]
  gemini-web-acp export [--account ID] [--format csv|json]
  gemini-web-acp telemetry backfill          Recompute KV-cache, hidden-thinking, and API cost telemetry
  gemini-web-acp import-cookies [--profile P] Extract live cookies from Ardia CDP into local jar
  gemini-web-acp calibrate-devmode [--file F] Parse DevTools 'Copy as cURL' into calibration JSON
  gemini-web-acp doctor                      Check binaries, cookie jars, tokenizer, and config
  gemini-web-acp init-config [--force]       Create ~/.config/gemini-web-acp/{config,accounts}.json`);
}

async function main(): Promise<void> {
  const [cmd = "acp", ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "acp":
    case "--acp":
    case "--experimental-acp":
      await runAcp();
      break;
    case "mcp":
      await runStandaloneMcp(rest);
      break;
    case "usage":
      await runUsage(rest);
      break;
    case "import-cookies":
      await runImportCookies(rest);
      break;
    case "calibrate-devmode":
      await runCalibrateDevmode(rest);
      break;
    case "accounts":
      runAccounts(rest);
      break;
    case "sessions":
      runSessions(rest);
      break;
    case "stats":
      runStats(rest);
      break;
    case "export":
      runExport(rest);
      break;
    case "telemetry":
      runTelemetry(rest);
      break;
    case "doctor":
      await runDoctor();
      break;
    case "init-config": {
      const res = initConfigFiles(hasFlag(rest, "--force"));
      console.log(
        res.created.length > 0
          ? `Created:\n${res.created.map((p) => `- ${p}`).join("\n")}`
          : `Config already exists at ${res.configPath} and ${res.accountsPath}`,
      );
      break;
    }
    case "-h":
    case "--help":
    case "help":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exit(1);
  }
}

void main();
