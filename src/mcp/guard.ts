import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { resolveFsPath } from "../config.ts";

const PROTECTED_BASENAMES = new Set([
  ".env",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "secrets.json",
]);

const PROTECTED_PATH_RE =
  /(?:^|\/)(?:\.git\/config|\.ssh(?:\/|$)|\.aws\/credentials|\.npmrc|\.pypirc|\.env(?:\.[^/]+)?$|.*\.(?:pem|key|p12|pfx)$)/i;

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
  // Require whitespace + key=value cookie syntax so source-code regex literals containing "Cookie:" are not corrupted.
  [/\b((?:Set-)?Cookie:\s+)[A-Za-z0-9_.-]+=[^\r\n]+/gi, "$1[REDACTED]"],
  [/\b(SAPISID|__Secure-[13]PSID(?:TS)?|SSID|HSID|APISID)(=)[^;\s"']+/gi, "$1$2[REDACTED]"],
  [/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password)\s*[:=]\s*["']?)[^\s"',;}{]{8,}/gi, "$1[REDACTED]"],
  [/\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_TOKEN]"],
];

const CATASTROPHIC_BASH_PATTERNS: readonly [RegExp, string][] = [
  // rm with recursive+force targeting root (/ or /*) or home (~ or $HOME)
  [/(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:--no-preserve-root\s+)?(?:\/(?:\*|\s|$|[;&|])|~(?:\/\*|\/|\s|$|[;&|])|\$HOME(?:\/\*|\/|\s|$|[;&|]))/, "destructive rm targeting root or home directory"],
  // Classic bash fork bomb
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
  // Filesystem format or raw block-device overwrite
  [/(?:^|[;&|]\s*)(?:sudo\s+)?mkfs(?:\.[a-z0-9]+)?\b/, "mkfs filesystem format"],
  [/(?:^|[;&|]\s*)(?:sudo\s+)?dd\b[^;&|]*\bof=\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|mmcblk\d+|disk\d+)/, "raw block device overwrite via dd"],
  [/>\s*\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|mmcblk\d+)/, "raw block device redirect"],
  // Recursive world-writable chmod on root
  [/(?:^|[;&|]\s*)(?:sudo\s+)?chmod\s+(?:-R|--recursive)\s+777\s+\/(?:\s|$|[;&|])/, "recursive chmod 777 on /"],
];

export function assertSafeBashCommand(command: string): void {
  for (const [re, reason] of CATASTROPHIC_BASH_PATTERNS) {
    if (re.test(command)) {
      throw new Error(`Blocked catastrophic bash command (${reason})`);
    }
  }
}

function resolveCanonicalPath(filePath: string, cwd?: string): string {
  const abs = resolveFsPath(filePath, cwd);
  try {
    return realpathSync(abs).replaceAll("\\", "/");
  } catch {
    // Walk up to the nearest existing ancestor so symlinks above non-existent paths are resolved.
    let cur = dirname(abs);
    const tail: string[] = [basename(abs)];
    while (cur && cur !== dirname(cur)) {
      try {
        const realCur = realpathSync(cur);
        return join(realCur, ...tail.reverse()).replaceAll("\\", "/");
      } catch {
        tail.push(basename(cur));
        cur = dirname(cur);
      }
    }
    return abs.replaceAll("\\", "/");
  }
}

function matchesProtected(absPosix: string): boolean {
  const base = basename(absPosix).toLowerCase();
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    return false;
  }
  if (PROTECTED_BASENAMES.has(base)) return true;
  return PROTECTED_PATH_RE.test(absPosix);
}

export function isProtectedPath(filePath: string, cwd?: string, allowlist: string[] = []): boolean {
  const abs = resolveFsPath(filePath, cwd).replaceAll("\\", "/");
  const canonical = resolveCanonicalPath(filePath, cwd);
  if (
    allowlist.some((allowed) => {
      const aAbs = resolveFsPath(allowed, cwd).replaceAll("\\", "/");
      const aCan = resolveCanonicalPath(allowed, cwd);
      return aAbs === abs || aCan === canonical;
    })
  ) {
    return false;
  }
  return matchesProtected(abs) || (canonical !== abs && matchesProtected(canonical));
}

export function assertPathAllowed(filePath: string, cwd: string, allowlist: string[] = []): void {
  if (filePath.includes("\0")) {
    throw new Error("Access blocked for invalid path containing null byte");
  }
  if (isProtectedPath(filePath, cwd, allowlist)) {
    throw new Error(`Access blocked for protected path: ${filePath}`);
  }
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export const SNAPSHOT_DIR = ".gemini-acp-snapshots";
export const MAX_SNAPSHOTS = 50;

/**
 * Copies an existing target file into <cwd>/.gemini-acp-snapshots/ before mutation,
 * pruning oldest snapshots beyond `maxSnapshots` to keep disk usage bounded.
 */
export function snapshotBeforeMutation(cwd: string, targetPath: string, maxSnapshots = MAX_SNAPSHOTS): string | null {
  const abs = resolveFsPath(targetPath, cwd);
  if (!existsSync(abs)) return null;
  const rel = relative(cwd, abs);
  const safeName = (rel.startsWith("..") ? basename(abs) : rel).replace(/[/\\]/g, "__");
  const snapDir = join(cwd, SNAPSHOT_DIR);
  mkdirSync(snapDir, { recursive: true });
  const dest = join(snapDir, `${Date.now()}-${randomBytes(3).toString("hex")}-${safeName}`);
  copyFileSync(abs, dest);
  try {
    const entries = readdirSync(snapDir).sort();
    if (entries.length > maxSnapshots) {
      for (const old of entries.slice(0, entries.length - maxSnapshots)) {
        try {
          unlinkSync(join(snapDir, old));
        } catch {
          // Ignore individual cleanup error.
        }
      }
    }
  } catch {
    // Best-effort retention pruning.
  }
  return dest;
}
