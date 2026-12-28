import { existsSync, readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import pkg from "../package.json";
import type { AcpServer as AcpServerType } from "./acp/server.ts";
import type { RunningAcpDaemonMux } from "./acp/daemon-mux.ts";
import {
  ACCOUNTS_PATH,
  CONFIG_PATH,
  WIZ_CACHE_PATH,
  initConfigFiles,
  loadAccounts,
  loadConfig,
  logStderr,
  type AccountEntry,
  type AppConfig,
} from "./config.ts";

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
  let initialIno = 0;
  try {
    const initialStat = statSync(execPath);
    initialMtimeMs = initialStat.mtimeMs;
    initialIno = initialStat.ino;
  } catch {
    return () => {};
  }
  if (initialMtimeMs <= 0) return () => {};

  let consecutiveIdleUpgradeTicks = 0;
  let triggered = false;
  const timer = setInterval(() => {
    if (triggered) return;
    if (!isIdle()) {
      consecutiveIdleUpgradeTicks = 0;
      return;
    }
    try {
      const currentStat = statSync(execPath);
      const changed =
        currentStat.mtimeMs > initialMtimeMs + 500 ||
        (initialIno > 0 && currentStat.ino !== initialIno);
      if (changed) {
        consecutiveIdleUpgradeTicks += 1;
        if (consecutiveIdleUpgradeTicks < 2) return;
        triggered = true;
        clearInterval(timer);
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

async function createCoreRuntime(config: AppConfig, accounts: AccountEntry[]) {
  const [
    { BootstrapCache },
    { GeminiHttpClient },
    { GeminiHttpPool },
    { GeminiHttpDriver },
    { getBotGuardSolver },
    { TelemetryDB },
  ] = await Promise.all([
    import("./gemini-http/bootstrap.ts"),
    import("./gemini-http/client.ts"),
    import("./gemini-http/pool.ts"),
    import("./gemini-http/stream.ts"),
    import("./gemini-http/botguard.ts"),
    import("./telemetry/db.ts"),
  ]);
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const httpClient = new GeminiHttpClient({
    cookiesDir: config.gemini_http.cookies_dir,
    cookieRotationMode: config.gemini_http.cookie_rotation_mode,
  });
  const bootstrap = new BootstrapCache(httpClient, undefined, {
    ardiaProfile: "*",
    diskCachePath: WIZ_CACHE_PATH,
  });
  const pool = new GeminiHttpPool(accounts, httpClient, bootstrap, config.gemini_http, telemetry);
  pool.hydrateCooldowns(telemetry.getRecentExhaustedAccounts());
  pool.startKeepalive();
  const driver = new GeminiHttpDriver(httpClient, bootstrap, pool, config, telemetry);
  const botGuardSolver = getBotGuardSolver();
  return { telemetry, httpClient, bootstrap, pool, driver, botGuardSolver };
}

function prewarmProAccounts(
  accounts: AccountEntry[],
  bootstrap: { get(account: AccountEntry): Promise<unknown> },
  driver: { prewarmCustomApp?: (account: AccountEntry) => Promise<void> },
  onWizPrewarmed?: (accountId: string) => void,
): void {
  for (const acc of accounts.filter((a) => a.tier === "pro")) {
    void bootstrap.get(acc).then(
      () => onWizPrewarmed?.(acc.id),
      () => {},
    );
    void driver.prewarmCustomApp?.(acc)?.catch(() => {});
  }
}

async function runAcp(args: string[]): Promise<void> {
  const { shouldUseAcpShim, tryRunAcpShim } = await import("./acp/shim.ts");
  if (shouldUseAcpShim(args)) {
    const shim = await tryRunAcpShim();
    if (shim.handled) {
      process.exit(shim.exitCode);
    }
  }
  await runStandaloneAcp();
}

async function runStandaloneAcp(): Promise<void> {
  process.on("unhandledRejection", (reason) => {
    logStderr("acp", `Unhandled rejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logStderr("acp", `Uncaught exception: ${String(err)}`);
  });

  const { newPerfTrace, perfLog } = await import("./perf.ts");
  const acpStartTrace = newPerfTrace("acp_startup");
  perfLog("acp_process_start", { pid: process.pid });
  const config = loadConfig();
  const accounts = loadAccounts();
  const [{ AcpServer }, { startMcpServer }, runtime] = await Promise.all([
    import("./acp/server.ts"),
    import("./mcp/server.ts"),
    createCoreRuntime(config, accounts),
  ]);
  const { telemetry, bootstrap, pool, driver, botGuardSolver } = runtime;
  acpStartTrace.mark("core_constructed", { accounts: accounts.length });

  let acpServer: AcpServerType | null = null;
  const mcpServerOpts = {
    config: config.mcp,
    telemetry,
    getSession: (sid?: string) => acpServer?.getSession(sid) ?? null,
    onPromoted: () => {
      botGuardSolver.setPeerTokenUrl(null);
      void botGuardSolver.prefetchToken().catch(() => {});
      void botGuardSolver.warm().catch(() => {});
    },
  };
  const mcpServer = startMcpServer(mcpServerOpts as Parameters<typeof startMcpServer>[0]);
  acpStartTrace.mark("mcp_server_started", { isPrimary: mcpServer.isPrimary });
  logStderr(
    "mcp",
    `Streamable HTTP MCP (${mcpServer.isPrimary ? "primary" : "peer"}) listening on ${mcpServer.url}`,
  );

  // On primary hub processes, warm the local BotGuard VM + prefetch a token in the background.
  // On peer processes, delegate token vending to the primary hub to skip JSDOM + VM cold boot (~1.5s).
  if (mcpServer.isPrimary) {
    const botguardTokenPrefetch = botGuardSolver.prefetchToken();
    void botGuardSolver.warm().then(
      () => acpStartTrace.mark("botguard_warm"),
      () => {},
    );
    void botguardTokenPrefetch.then(
      () => acpStartTrace.mark("botguard_token_prefetched"),
      () => {},
    );
  } else {
    const rawHost = config.mcp.host.trim();
    const normalizedHost =
      rawHost === "0.0.0.0" || rawHost === "::"
        ? "127.0.0.1"
        : rawHost.includes(":") && !rawHost.startsWith("[")
          ? `[${rawHost}]`
          : rawHost;
    const hubOrigin = `http://${normalizedHost}:${config.mcp.port}`;
    const mcpSecret = (mcpServer as { secret?: string }).secret ?? config.mcp.secret;
    (
      botGuardSolver as {
        setPeerTokenUrl: (url: string | null | undefined, secret?: string) => void;
      }
    ).setPeerTokenUrl(`${hubOrigin}/internal/botguard-token`, mcpSecret);
  }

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
  prewarmProAccounts(accounts, bootstrap, driver, (accountId) =>
    acpStartTrace.mark("wiz_prewarmed", { account_id: accountId }),
  );
  try {
    await acpServer.startStdio();
  } finally {
    cleanup();
  }
}

async function runStandaloneMcp(args: string[]): Promise<void> {
  process.on("unhandledRejection", (reason) => {
    logStderr("mcp", `Unhandled rejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logStderr("mcp", `Uncaught exception: ${String(err)}`);
  });

  const config = loadConfig();
  const accounts = loadAccounts();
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

  const [{ SessionContext }, { startMcpServer }, runtime] = await Promise.all([
    import("./acp/session.ts"),
    import("./mcp/server.ts"),
    createCoreRuntime(config, accounts),
  ]);
  const { telemetry, bootstrap, pool, driver, botGuardSolver } = runtime;

  let fallbackSession: Awaited<ReturnType<typeof SessionContext.create>> | null = null;
  let acpMux: RunningAcpDaemonMux | null = null;
  let mcpServer: ReturnType<typeof startMcpServer> | null = null;
  let cleanedUp = false;
  let stopBinaryWatcher: () => void = () => {};
  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    stopBinaryWatcher();
    if (acpMux) {
      await acpMux.stop(2000).catch(() => {});
    }
    mcpServer?.stop();
    fallbackSession?.dispose();
    driver.dispose();
    pool.dispose();
    telemetry.close();
  };

  try {
    void botGuardSolver.prefetchToken().catch(() => {});
    void botGuardSolver.warm().catch(() => {});
    prewarmProAccounts(accounts, bootstrap, driver);

    fallbackSession = await SessionContext.create({ cwd, config });
    if (!hasFlag(args, "--no-acp-mux")) {
      const [{ startAcpDaemonMux }, { resolveAcpSocketPath }] = await Promise.all([
        import("./acp/daemon-mux.ts"),
        import("./acp/shim.ts"),
      ]);
      acpMux = await startAcpDaemonMux({
        socketPath: resolveAcpSocketPath(),
        config,
        telemetry,
        executor: driver,
        onSessionRegistered: (sid) => mcpServer?.registerSession(sid),
        onSessionUnregistered: (sid) => mcpServer?.unregisterSession(sid),
      });
    }

    const activeFallbackSession = fallbackSession;
    mcpServer = startMcpServer({
      config: config.mcp,
      telemetry,
      // Route explicit ACP session IDs to the in-process mux; never hijack unknown session IDs with fallbackSession.
      getSession: (sid) => acpMux?.getSession(sid) ?? (sid ? null : activeFallbackSession),
      preferPeers: true,
      getHealthExtra: () => ({
        acpMux: Boolean(acpMux),
        acpConnections: acpMux?.getConnectionCount() ?? 0,
        acpSessions: acpMux?.getSessionCount() ?? 0,
      }),
    });
  } catch (err) {
    await cleanup();
    throw err;
  }

  const activeMcpServer = mcpServer;
  console.log(`MCP server ready: ${activeMcpServer.url}`);
  console.log(`Health endpoint: http://${config.mcp.host}:${activeMcpServer.port}/healthz`);
  if (acpMux) {
    console.log(`ACP daemon mux socket: ${acpMux.socketPath}`);
  }
  console.log(`Workspace cwd: ${cwd}`);
  console.log(`Tools exposed: ${fallbackSession.getTools().map((t) => t.name).join(", ")}`);

  await new Promise<void>((resolve) => {
    const onStop = () => {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      resolve();
    };
    stopBinaryWatcher = startBinaryUpgradeWatcher(
      "mcp",
      () => (acpMux ? acpMux.isIdle() : true) && !activeMcpServer.hasInFlightRequests(),
      onStop,
    );
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
  });
  await cleanup();
}

function printUsageHelp(): void {
  console.log(`Usage: gemini-web-acp usage [options]

Options:
  --account ID          Filter to a specific account ID
  --live, --refresh     Query live jSf9Qc quota windows before reporting
  --breakdown           Show token/cost, model/downgrade, quota burn, and status/latency breakdowns
  --since SPEC          Filter turns/snapshots since ISO date, "today", or duration (e.g. 24h, 7d, 30d)
  --include-legacy      Include unconfigured/legacy accounts in totals (default: true)
  --no-legacy           Exclude unconfigured/legacy accounts
  --compact             Human-readable token formatting like 326.8M (default for table/md)
  --raw                 Print exact raw token integers in table/md output
  --format FMT          Output format: table | md | json (default: table)
  --tz TZ               Time zone for reset timestamps (e.g. Asia/Karachi, PKT, UTC)
  -h, --help            Show this help message`);
}

async function runUsage(args: string[]): Promise<void> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    printUsageHelp();
    return;
  }
  const [
    { TelemetryDB },
    { computeAccountUsageTotals, formatAccountUsage, formatUsageBreakdown, parseSinceFlag },
  ] = await Promise.all([
    import("./telemetry/db.ts"),
    import("./telemetry/cli-report.ts"),
  ]);
  const config = loadConfig();
  const accounts = loadAccounts();
  const account = parseFlag(args, "--account");
  const live = hasFlag(args, "--live") || hasFlag(args, "--refresh");
  const showBreakdown = hasFlag(args, "--breakdown");
  const includeLegacy = hasFlag(args, "--no-legacy") ? false : true;
  const compact = hasFlag(args, "--raw") ? false : true;
  const fmt = parseFormatFlag(args, ["table", "md", "json"] as const, "table");
  const tz = parseTimeZoneFlag(args);
  let sinceIso: string | undefined;
  if (hasFlagOrAssigned(args, "--since")) {
    const rawSince = parseFlag(args, "--since");
    if (!rawSince) {
      console.error("Missing value for --since (expected ISO date, today, 24h, 7d, etc.)");
      process.exit(1);
    }
    try {
      sinceIso = parseSinceFlag(rawSince, Date.now(), tz);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  try {
    if (live) {
      const [{ GeminiHttpClient }, { BootstrapCache }, { GeminiHttpPool }] = await Promise.all([
        import("./gemini-http/client.ts"),
        import("./gemini-http/bootstrap.ts"),
        import("./gemini-http/pool.ts"),
      ]);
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
    const summaries = telemetry.getAccountUsageSummaries(accounts, {
      accountId: account,
      includeLegacy,
      sinceIso,
    });
    if (showBreakdown && fmt === "json") {
      console.log(
        JSON.stringify(
          {
            accounts: summaries,
            totals: computeAccountUsageTotals(summaries),
            breakdown: telemetry.getSensitivityBreakdown(account, sinceIso),
            detail: telemetry.getUsageBreakdownDetail(account, sinceIso),
            calibration: telemetry.getQuotaCalibration(account, 15, sinceIso),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatAccountUsage(summaries, fmt, tz, { compact }));
      if (showBreakdown) {
        console.log("");
        console.log(
          formatUsageBreakdown(
            telemetry.getSensitivityBreakdown(account, sinceIso),
            telemetry.getQuotaCalibration(account, 15, sinceIso),
            fmt,
            telemetry.getUsageBreakdownDetail(account, sinceIso),
            { compact },
          ),
        );
      }
    }
  } finally {
    telemetry.close();
  }
}

async function runImportCookies(args: string[]): Promise<void> {
  const [{ exportArdiaCookies }, { GeminiHttpClient }] = await Promise.all([
    import("./browser/ardia-fallback.ts"),
    import("./gemini-http/client.ts"),
  ]);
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
  const { parseCurlCommand, saveCalibration } = await import("./gemini-http/calibrate.ts");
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

async function runAccounts(args: string[]): Promise<void> {
  const [{ TelemetryDB }, { formatAccountsList }] = await Promise.all([
    import("./telemetry/db.ts"),
    import("./telemetry/cli-report.ts"),
  ]);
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

async function runSessions(args: string[]): Promise<void> {
  const [{ TelemetryDB }, { formatSessionsList }] = await Promise.all([
    import("./telemetry/db.ts"),
    import("./telemetry/cli-report.ts"),
  ]);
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

async function runStats(args: string[]): Promise<void> {
  const [{ TelemetryDB }, { formatDailyStats, formatWindowStats }] = await Promise.all([
    import("./telemetry/db.ts"),
    import("./telemetry/cli-report.ts"),
  ]);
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

async function runExport(args: string[]): Promise<void> {
  const [{ TelemetryDB }, { formatExport }] = await Promise.all([
    import("./telemetry/db.ts"),
    import("./telemetry/cli-report.ts"),
  ]);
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

async function runPerf(args: string[]): Promise<void> {
  const [{ formatPerfSummary }, { DEFAULT_PERF_LOG_PATH, resolvePerfLogPath }] = await Promise.all([
    import("./telemetry/cli-report.ts"),
    import("./perf.ts"),
  ]);
  const lastRaw = parseFlag(args, "--last");
  let last: number | undefined;
  if (lastRaw !== undefined) {
    const n = Number(lastRaw);
    if (!Number.isInteger(n) || n < 1) {
      console.error(`Invalid --last value: ${lastRaw} (expected positive integer)`);
      process.exit(1);
    }
    last = n;
  }
  const json = hasFlag(args, "--json");
  const logPath = resolvePerfLogPath() ?? DEFAULT_PERF_LOG_PATH;
  console.log(formatPerfSummary(logPath, { last, json }));
}

async function runTelemetry(args: string[]): Promise<void> {
  const [sub = "", ...subRest] = args;
  if (sub === "-h" || sub === "--help" || sub === "help") {
    console.log(`Usage:
  gemini-web-acp telemetry backfill                          Recompute KV-cache, thinking, billing_kind, and API cost
  gemini-web-acp telemetry audit [--t3-db PATH] [--format table|json]  Cross-check T3 Code runs and DB integrity`);
    return;
  }
  if (sub === "backfill") {
    const { TelemetryDB } = await import("./telemetry/db.ts");
    const config = loadConfig();
    const accounts = loadAccounts();
    const accountsMap = new Map<string, { billing_kind?: string }>();
    for (const a of accounts) {
      accountsMap.set(a.id, {
        billing_kind: a.billing_kind ?? (a.tier === "free" ? "free" : "subscription_pro"),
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
    return;
  }
  if (sub === "audit") {
    const [{ TelemetryDB }, { formatTelemetryAudit }] = await Promise.all([
      import("./telemetry/db.ts"),
      import("./telemetry/cli-report.ts"),
    ]);
    const config = loadConfig();
    const t3DbPath = parseFlag(subRest, "--t3-db") ?? "~/.t3/userdata/statev2.sqlite";
    const fmt = parseFormatFlag(subRest, ["table", "json"] as const, "table");
    const telemetry = new TelemetryDB(config.telemetry.db_path);
    try {
      const report = telemetry.auditAgainstT3(t3DbPath);
      console.log(formatTelemetryAudit(report, fmt));
    } finally {
      telemetry.close();
    }
    return;
  }
  console.error(`Unknown telemetry subcommand: ${sub || "(none)"} (expected: backfill | audit)`);
  process.exit(1);
}

async function runDoctor(): Promise<void> {
  const [
    { GeminiHttpClient },
    { loadCalibration },
    { loadUserMcpConfigs },
    { countTokens, getActiveTokenizerId },
    { readArdiaDevtoolsUrl },
  ] = await Promise.all([
    import("./gemini-http/client.ts"),
    import("./gemini-http/calibrate.ts"),
    import("./mcp/user-mcp.ts"),
    import("./telemetry/tokenizer.ts"),
    import("./browser/ardia-fallback.ts"),
  ]);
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
  gemini-web-acp usage [--account ID] [--live] [--breakdown] [--since SPEC] [--format table|md|json] [--tz TZ]
  gemini-web-acp accounts [--format table|json]
  gemini-web-acp sessions [--cwd DIR] [--format table|json]
  gemini-web-acp stats [--account ID] [--daily | --window 5h] [--format table|json] [--tz TZ]
  gemini-web-acp export [--account ID] [--format csv|json]
  gemini-web-acp perf [--last N] [--json]     Summarize latency percentiles from perf.jsonl
  gemini-web-acp telemetry backfill          Recompute KV-cache, hidden-thinking, and API cost telemetry
  gemini-web-acp telemetry audit [--t3-db P] Cross-check T3 Code runs and telemetry DB integrity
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
      await runAcp(rest);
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
      await runAccounts(rest);
      break;
    case "sessions":
      await runSessions(rest);
      break;
    case "stats":
      await runStats(rest);
      break;
    case "export":
      await runExport(rest);
      break;
    case "perf":
      await runPerf(rest);
      break;
    case "telemetry":
      await runTelemetry(rest);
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
