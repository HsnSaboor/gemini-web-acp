import { statSync } from "node:fs";
import { basename } from "node:path";
import {
  ACCOUNTS_PATH,
  CONFIG_PATH,
  initConfigFiles,
  loadAccounts,
  loadConfig,
  logStderr,
} from "./config.ts";
import { AcpServer } from "./acp/server.ts";
import { SessionContext } from "./acp/session.ts";
import { ArdiaClient } from "./browser/ardia-client.ts";
import { DevmodeDriver } from "./browser/devmode-driver.ts";
import { AccountPool } from "./browser/pool.ts";
import { parseUsageText } from "./browser/usage-scraper.ts";
import { startMcpServer } from "./mcp/server.ts";
import { loadUserMcpConfigs } from "./mcp/user-mcp.ts";
import {
  formatAccountsList,
  formatAccountUsage,
  formatDailyStats,
  formatExport,
  formatSessionsList,
  formatWindowStats,
} from "./telemetry/cli-report.ts";
import { TelemetryDB } from "./telemetry/db.ts";
import { countTokens } from "./telemetry/tokenizer.ts";

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function runAcp(): Promise<void> {
  // Never let an unhandled async rejection tear down the MCP tunnel mid-thread.
  process.on("unhandledRejection", (reason) => {
    logStderr("acp", `Unhandled rejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logStderr("acp", `Uncaught exception: ${String(err)}`);
  });
  const config = loadConfig();
  const accounts = loadAccounts();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const ardia = new ArdiaClient(config.browser.socket_path);
  const pool = new AccountPool(accounts, ardia, config.browser);
  pool.hydrateCooldowns(telemetry.getRecentExhaustedAccounts());
  pool.startKeepalive();
  const driver = new DevmodeDriver(ardia, pool, config, telemetry);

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
  let binaryWatchTimer: ReturnType<typeof setInterval> | null = null;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (binaryWatchTimer) {
      clearInterval(binaryWatchTimer);
      binaryWatchTimer = null;
    }
    mcpServer.stop();
    pool.dispose();
    ardia.dispose();
    telemetry.close();
  };

  // When running as the compiled `gemini-web-acp` binary, detect on-disk upgrades
  // (`bun run install-bin`) and exit cleanly once completely idle so T3 Code respawns
  // the latest binary instead of keeping a stale primary hub alive across turns.
  const execPath = process.execPath;
  if (basename(execPath).startsWith("gemini-web-acp")) {
    let initialMtimeMs = 0;
    try {
      initialMtimeMs = statSync(execPath).mtimeMs;
    } catch {
      initialMtimeMs = 0;
    }
    if (initialMtimeMs > 0) {
      let consecutiveIdleUpgradeTicks = 0;
      binaryWatchTimer = setInterval(() => {
        if (!acpServer || !acpServer.isIdle() || mcpServer.hasInFlightRequests()) {
          consecutiveIdleUpgradeTicks = 0;
          return;
        }
        try {
          const currentMtimeMs = statSync(execPath).mtimeMs;
          if (currentMtimeMs > initialMtimeMs + 500) {
            consecutiveIdleUpgradeTicks += 1;
            // Require two consecutive idle ticks (~20s) with zero local turns and zero
            // in-flight MCP/peer HTTP requests so stdout is flushed and T3 Code treats
            // the idle exit silently (never surfacing a mid-turn Provider error).
            if (consecutiveIdleUpgradeTicks < 2) return;
            logStderr(
              "acp",
              `Detected updated binary at ${execPath}; exiting cleanly after idle grace window so T3 Code respawns latest version`,
            );
            cleanup();
            process.exit(0);
          } else {
            consecutiveIdleUpgradeTicks = 0;
          }
        } catch {
          // Ignore transient ENOENT during atomic install rename.
        }
      }, 10_000);
      binaryWatchTimer.unref?.();
    }
  }

  process.once("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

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
  if (portRaw) config.mcp.port = Number(portRaw);

  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const session = await SessionContext.create({ cwd, config });
  const mcpServer = startMcpServer({
    config: config.mcp,
    telemetry,
    getSession: () => session,
  });

  console.log(`MCP server ready: ${mcpServer.url}`);
  console.log(`Health endpoint: http://${config.mcp.host}:${mcpServer.port}/healthz`);
  console.log(`Workspace cwd: ${cwd}`);
  console.log(`Tools exposed: ${session.getTools().map((t) => t.name).join(", ")}`);

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  mcpServer.stop();
  session.dispose();
  telemetry.close();
}

async function runUsage(args: string[]): Promise<void> {
  const config = loadConfig();
  const accounts = loadAccounts();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const account = parseFlag(args, "--account");
  const live = hasFlag(args, "--live") || hasFlag(args, "--refresh");
  const fmtRaw = (parseFlag(args, "--format") ?? "table").toLowerCase();
  const fmt: "table" | "json" | "md" = fmtRaw === "json" ? "json" : fmtRaw === "md" ? "md" : "table";
  try {
    if (live) {
      const ardia = new ArdiaClient(config.browser.socket_path);
      if (!ardia.isAvailable()) {
        console.error("WARN: Ardia socket not available; showing cached SQLite quota snapshots.");
      } else {
        const pool = new AccountPool(accounts, ardia, config.browser);
        const driver = new DevmodeDriver(ardia, pool, config, telemetry);
        try {
          const captured = await driver.scrapeUsage(account);
          logStderr("usage", `Captured ${captured} live quota windows`);
        } finally {
          pool.dispose();
          ardia.dispose();
        }
      }
    }
    console.log(formatAccountUsage(telemetry.getAccountUsageSummaries(accounts, account), fmt));
  } finally {
    telemetry.close();
  }
}

function runAccounts(args: string[]): void {
  const config = loadConfig();
  const accounts = loadAccounts();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const fmt: "table" | "json" =
    (parseFlag(args, "--format") ?? "table").toLowerCase() === "json" ? "json" : "table";
  try {
    console.log(formatAccountsList(telemetry.getAccountUsageSummaries(accounts), fmt));
  } finally {
    telemetry.close();
  }
}

function runSessions(args: string[]): void {
  const config = loadConfig();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const cwd = parseFlag(args, "--cwd");
  const fmt: "table" | "json" =
    (parseFlag(args, "--format") ?? "table").toLowerCase() === "json" ? "json" : "table";
  try {
    console.log(formatSessionsList(telemetry.listSessions(cwd), fmt));
  } finally {
    telemetry.close();
  }
}

function runStats(args: string[]): void {
  const config = loadConfig();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const account = parseFlag(args, "--account");
  const windowArg = parseFlag(args, "--window");
  const fmt = (parseFlag(args, "--format") ?? "table").toLowerCase();
  try {
    if (windowArg) {
      const hours = Number(windowArg.replace(/h$/i, "")) || 5;
      const rows = telemetry.getWindowStats(account, hours);
      console.log(fmt === "json" ? JSON.stringify(rows, null, 2) : formatWindowStats(rows));
    } else {
      const rows = telemetry.getDailyStats(account);
      console.log(fmt === "json" ? JSON.stringify(rows, null, 2) : formatDailyStats(rows));
    }
  } finally {
    telemetry.close();
  }
}

function runExport(args: string[]): void {
  const config = loadConfig();
  const telemetry = new TelemetryDB(config.telemetry.db_path);
  const account = parseFlag(args, "--account");
  const fmt = (parseFlag(args, "--format") ?? "csv").toLowerCase() === "json" ? "json" : "csv";
  try {
    console.log(formatExport(telemetry.getExportRows(account), fmt));
  } finally {
    telemetry.close();
  }
}

async function runDoctor(): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  for (const bin of ["rg", "fd", "ardia", "cloudflared"]) {
    const found = Bun.which(bin);
    checks.push({ name: `bin:${bin}`, ok: Boolean(found), detail: found ?? "missing from PATH" });
  }
  const config = loadConfig();
  checks.push({ name: "config", ok: true, detail: CONFIG_PATH });
  checks.push({ name: "accounts", ok: true, detail: `${ACCOUNTS_PATH} (${loadAccounts().length} accounts)` });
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
  const tok = countTokens("gemini-web-acp rust wasm simd tokenizer probe");
  checks.push({
    name: "tokenizer",
    ok: tok > 0,
    detail: `o200k_base rust-wasm-simd (${tok} tok in ${(performance.now() - t0).toFixed(1)}ms)`,
  });

  const ardia = new ArdiaClient(config.browser.socket_path);
  if (ardia.isAvailable()) {
    try {
      const st = await ardia.status();
      checks.push({
        name: "ardia-socket",
        ok: true,
        detail: `v${st.version} (${st.tabs} tabs, ${st.profiles} profiles)`,
      });
    } catch (err) {
      checks.push({ name: "ardia-socket", ok: false, detail: String(err) });
    } finally {
      ardia.dispose();
    }
  } else {
    checks.push({ name: "ardia-socket", ok: false, detail: `not found at ${ardia.socketPath}` });
  }

  for (const c of checks) {
    console.log(`${c.ok ? "OK  " : "WARN"} ${c.name.padEnd(14)} ${c.detail}`);
  }
  // Sanity-check usage parser symbol is retained.
  if (parseUsageText("5h: 10% used").length === 0) process.exitCode = 1;
}

function printHelp(): void {
  console.log(`gemini-web-acp v0.1.0

Usage:
  gemini-web-acp [acp]                       Run ACP v1 stdio server + embedded MCP HTTP server
  gemini-web-acp mcp [--cwd DIR] [--port N]  Run standalone Streamable HTTP MCP server
  gemini-web-acp usage [--account ID] [--live] [--format table|md|json]
  gemini-web-acp accounts [--format table|json]
  gemini-web-acp sessions [--cwd DIR] [--format table|json]
  gemini-web-acp stats [--account ID] [--daily | --window 5h] [--format table|json]
  gemini-web-acp export [--account ID] [--format csv|json]
  gemini-web-acp doctor                      Check host binaries, tokenizer, config, and Ardia socket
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
