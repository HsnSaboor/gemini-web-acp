import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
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
  /(?:^|\/)(?:\.git(?:\/|$)|\.ssh(?:\/|$)|\.aws\/credentials|\.config\/gemini-web-acp\/(?:config\.json|cookies)(?:\/|$)|\.npmrc|\.pypirc|\.env(?:\.[^/]+)?$|.*\.(?:pem|key|p12|pfx)$)/i;

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[REDACTED]"],
  // Restrict Cookie/Set-Cookie header redaction to line-start HTTP header lines so source-code regex literals aren't corrupted.
  [/(^|\r?\n)((?:Set-)?Cookie:\s+)[A-Za-z0-9_.-]+=[^\r\n]+/gi, "$1$2[REDACTED]"],
  [/\b(SAPISID|__Secure-[13]PSID(?:TS|CC)?|SSID|HSID|APISID|NID)(=)[^;\s"']+/gi, "$1$2[REDACTED]"],
  [/("(?:secret|cookie|cookies|access_token|refresh_token|session_token|api_key|apiKey|client_secret|password)"\s*:\s*")[^"]{8,}(")/gi, "$1[REDACTED]$2"],
  [/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password)\s*[:=]\s*["']?)[^\s"',;}{]{8,}/gi, "$1[REDACTED]"],
  [/\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED_TOKEN]"],
];

const CATASTROPHIC_BASH_PATTERNS: readonly [RegExp, string][] = [
  // Classic bash fork bomb
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
  // Raw block-device redirect
  [/>\s*\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|mmcblk\d+|disk\d+)/, "raw block device redirect"],
];

const RAW_BLOCK_DEVICE_RE = /^\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|mmcblk\d+|disk\d+)/;

function stripQuotes(token: string): string {
  return token.replace(/"([^"]*)"|'([^']*)'/g, "$1$2");
}

function isDangerousRmTarget(rawToken: string): boolean {
  const tok = stripQuotes(rawToken);
  return /^(?:\/\*?|~(?:\/\*?)?|\$HOME(?:\/\*?)?|\$\{HOME\}(?:\/\*?)?)$/.test(tok);
}

const SUDO_VALUE_FLAGS = new Set([
  "-u",
  "-g",
  "-C",
  "-D",
  "-R",
  "-T",
  "-h",
  "-p",
  "-r",
  "-t",
  "--user",
  "--group",
  "--close-from",
  "--chdir",
  "--chroot",
  "--command-timeout",
  "--host",
  "--prompt",
  "--role",
  "--type",
]);

const ENV_VALUE_FLAGS = new Set([
  "-u",
  "-C",
  "--unset",
  "--chdir",
]);

const SHELL_WORD_RE = /(?:[^\s"']|"[^"]*"|'[^']*')+/g;

function normalizeCmdToken(tok: string): string {
  return stripQuotes(tok).replace(/^\\/, "").replace(/^\/(?:usr\/)?s?bin\//, "");
}

function unwrapCommandTokens(seg: string): { cmd: string; args: string[] } | null {
  const tokens = [...(seg.match(SHELL_WORD_RE) ?? [])];
  let idx = 0;
  let splitExpansions = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const wrapper = normalizeCmdToken(tok);
    if (wrapper === "sudo" || wrapper === "command" || wrapper === "env" || wrapper === "nohup" || wrapper === "time") {
      idx += 1;
      // Skip wrapper flags/env assignments like `env FOO=1`, `sudo -u root`, or `env -u HOME`
      while (idx < tokens.length) {
        const flag = stripQuotes(tokens[idx]!);
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(flag)) {
          idx += 1;
          continue;
        }
        if (wrapper === "env" && splitExpansions < 4) {
          let splitPayload: string | null = null;
          let consumed = 0;
          // Match -S only when no preceding short flag in the bundle takes a value (-u, -C).
          const bundledShortS = /^-[a-tv-zABD-RT-Z]*S(.*)$/.exec(flag);
          if (flag === "--split-string" || (bundledShortS && bundledShortS[1] === "")) {
            if (idx + 1 < tokens.length) {
              splitPayload = stripQuotes(tokens[idx + 1]!);
              consumed = 2;
            }
          } else if (flag.startsWith("--split-string=")) {
            splitPayload = stripQuotes(flag.slice("--split-string=".length));
            consumed = 1;
          } else if (bundledShortS && bundledShortS[1]!.length > 0) {
            splitPayload = stripQuotes(bundledShortS[1]!);
            consumed = 1;
          }
          if (splitPayload !== null) {
            splitExpansions += 1;
            const expanded = splitPayload.match(SHELL_WORD_RE) ?? [];
            tokens.splice(idx, consumed, ...expanded);
            continue;
          }
        }
        if (flag.startsWith("-")) {
          const valueFlags = wrapper === "sudo" ? SUDO_VALUE_FLAGS : wrapper === "env" ? ENV_VALUE_FLAGS : null;
          let takesArg = false;
          if (valueFlags && !flag.includes("=")) {
            if (flag.startsWith("--") || flag.length === 2) {
              takesArg = valueFlags.has(flag);
            } else {
              for (let c = 1; c < flag.length; c += 1) {
                if (valueFlags.has(`-${flag[c]}`)) {
                  takesArg = c === flag.length - 1;
                  break;
                }
              }
            }
          }
          idx += takesArg ? 2 : 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  const cmdTok = tokens[idx];
  if (!cmdTok) return null;
  const cmd = normalizeCmdToken(cmdTok);
  return { cmd, args: tokens.slice(idx + 1) };
}

function detectCatastrophicCommand(command: string): string | null {
  const segments = command.split(/[;&|\n]+/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const unwrapped = unwrapCommandTokens(seg);
    if (!unwrapped) continue;
    const { cmd, args } = unwrapped;

    if (cmd === "rm") {
      let hasRecursive = false;
      let hasForce = false;
      let endOfFlags = false;
      const targets: string[] = [];
      for (const rawT of args) {
        const t = stripQuotes(rawT);
        if (!endOfFlags && t === "--") {
          endOfFlags = true;
          continue;
        }
        if (!endOfFlags && t.startsWith("--")) {
          if (t === "--recursive") hasRecursive = true;
          else if (t === "--force") hasForce = true;
          continue;
        }
        if (!endOfFlags && t.startsWith("-") && t.length > 1) {
          if (/[rR]/.test(t)) hasRecursive = true;
          if (/f/.test(t)) hasForce = true;
          continue;
        }
        targets.push(t);
      }
      if (hasRecursive && hasForce && targets.some(isDangerousRmTarget)) {
        return "destructive rm targeting root or home directory";
      }
      continue;
    }

    if (/^mkfs(?:\.[a-z0-9]+)?$/i.test(cmd)) {
      return "mkfs filesystem format";
    }

    if (cmd === "dd") {
      for (const t of args) {
        const unquoted = stripQuotes(t);
        if (unquoted.startsWith("of=")) {
          const target = stripQuotes(unquoted.slice(3));
          if (RAW_BLOCK_DEVICE_RE.test(target)) {
            return "raw block device overwrite via dd";
          }
        }
      }
      continue;
    }

    if (cmd === "chmod") {
      let hasRecursive = false;
      let endOfFlags = false;
      const positional: string[] = [];
      for (const rawT of args) {
        const t = stripQuotes(rawT);
        if (!endOfFlags && t === "--") {
          endOfFlags = true;
          continue;
        }
        if (!endOfFlags && t.startsWith("--")) {
          if (t === "--recursive") hasRecursive = true;
          continue;
        }
        if (!endOfFlags && t.startsWith("-") && t.length > 1) {
          if (/R/.test(t)) hasRecursive = true;
          continue;
        }
        positional.push(t);
      }
      const [mode, ...targets] = positional;
      if (hasRecursive && (mode === "777" || mode === "0777") && targets.some((t) => /^\/\*?$/.test(t))) {
        return "recursive chmod 777 on /";
      }
    }
  }
  return null;
}

export function assertSafeBashCommand(command: string): void {
  const tokenReason = detectCatastrophicCommand(command);
  if (tokenReason) {
    throw new Error(`Blocked catastrophic bash command (${tokenReason})`);
  }
  for (const [re, reason] of CATASTROPHIC_BASH_PATTERNS) {
    if (re.test(command)) {
      throw new Error(`Blocked catastrophic bash command (${reason})`);
    }
  }
}

function resolveCanonicalPath(filePath: string, cwd?: string, depth = 0): string {
  const abs = resolveFsPath(filePath, cwd);
  try {
    return realpathSync(abs).replaceAll("\\", "/");
  } catch {
    if (depth < 16) {
      // Walk up from `abs` so dangling symlinks on the target or any intermediate segment
      // are resolved before falling back to ancestor realpath resolution.
      let probe = abs;
      const suffix: string[] = [];
      while (probe && probe !== dirname(probe)) {
        try {
          if (lstatSync(probe).isSymbolicLink()) {
            const target = readlinkSync(probe);
            const resolvedTarget = resolveFsPath(target, dirname(probe));
            const nextPath = suffix.length > 0 ? join(resolvedTarget, ...suffix.reverse()) : resolvedTarget;
            return resolveCanonicalPath(nextPath, cwd, depth + 1);
          }
          const realCur = realpathSync(probe);
          return (suffix.length > 0 ? join(realCur, ...suffix.reverse()) : realCur).replaceAll("\\", "/");
        } catch {
          suffix.push(basename(probe));
          probe = dirname(probe);
        }
      }
    }
    return abs.replaceAll("\\", "/");
  }
}

function matchesProtected(absPosix: string): boolean {
  const base = basename(absPosix).toLowerCase();
  if (base === ".env.example" || base === ".env.sample" || base === ".env.template") {
    const parentProbe = absPosix.slice(0, absPosix.length - base.length) + "safe";
    return PROTECTED_PATH_RE.test(parentProbe);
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

const PROTECTED_GLOB_SEGMENT_RE =
  /(?:^|\/)(?:\.git|\.ssh|\.aws)(?:\/|$)|(?:^|\/)\.config\/gemini-web-acp(?:\/|$)|(?:^|\/)gemini-web-acp\/(?:config\.json|cookies)(?:\/|$|\*|\?)|(?:^|\/)(?:\.npmrc|\.pypirc)(?:\/|$|\*|\?)|(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials\.json|secrets\.json)(?:$|\*|\?)|(?:^|\/)[^/]*\.(?:pem|key|p12|pfx)$/i;

const SAFE_ENV_FILENAMES = new Set([".env.example", ".env.sample", ".env.template"]);

function expandSimpleBraces(pattern: string, maxVariants = 64): { variants: string[]; truncated: boolean } {
  const results = [pattern];
  let truncated = false;
  for (let i = 0; i < results.length; i += 1) {
    const cur = results[i]!;
    const match = cur.match(/\{([^{}]*,[^{}]*)\}/);
    if (!match || match.index === undefined) continue;
    const parts = match[1]!.split(",");
    if (results.length - 1 + parts.length > maxVariants) {
      truncated = true;
      break;
    }
    const prefix = cur.slice(0, match.index);
    const suffix = cur.slice(match.index + match[0].length);
    const expanded = parts.map((p) => `${prefix}${p}${suffix}`);
    results.splice(i, 1, ...expanded);
    i -= 1;
  }
  return { variants: results, truncated };
}

function matchesProtectedGlobLiteral(norm: string): boolean {
  if (!norm) return false;
  if (PROTECTED_GLOB_SEGMENT_RE.test(norm)) return true;
  for (const seg of norm.split("/")) {
    const lower = seg.toLowerCase();
    if (!lower) continue;
    if (SAFE_ENV_FILENAMES.has(lower)) continue;
    if (/^(?:\*|\?)*\.env(?:\.|$|\*|\?|\[)/.test(lower)) return true;
  }
  return false;
}

function isProtectedGlobVariant(variant: string): boolean {
  const norm = variant.replaceAll("\\", "/").trim();
  if (!norm) return false;
  if (matchesProtectedGlobLiteral(norm)) return true;
  // Normalize single-character bracket classes like `[.]env`, `.[e]nv`, `*.[p]em`
  const singleCollapsed = norm.replace(/\[([^\]!^])\]/g, "$1");
  if (singleCollapsed !== norm && matchesProtectedGlobLiteral(singleCollapsed)) return true;
  // Expand small non-negated literal bracket classes like `[.x]env` or `*.[pk]em`
  if (/\[[^\]!^-]{2,8}\]/.test(singleCollapsed)) {
    const queue = [singleCollapsed];
    for (let i = 0; i < queue.length && queue.length < 64; i += 1) {
      const cur = queue[i]!;
      const m = cur.match(/\[([^\]!^-]{2,8})\]/);
      if (!m || m.index === undefined) continue;
      const chars = Array.from(new Set(m[1]!.split("")));
      const prefix = cur.slice(0, m.index);
      const suffix = cur.slice(m.index + m[0].length);
      const expanded = chars.slice(0, 64 - queue.length + 1).map((c) => `${prefix}${c}${suffix}`);
      queue.splice(i, 1, ...expanded);
      i -= 1;
    }
    if (queue.some(matchesProtectedGlobLiteral)) return true;
  }
  return false;
}

export function isProtectedGlob(glob: string): boolean {
  const trimmed = glob.trim();
  if (!trimmed) return false;
  const { variants, truncated } = expandSimpleBraces(trimmed);
  if (truncated) return true;
  return variants.some(isProtectedGlobVariant);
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
const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;

export function getSnapshotDir(cwd: string): string {
  const repoHash = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
  return join(tmpdir(), SNAPSHOT_DIR, repoHash);
}

/**
 * Copies an existing target file into an OS temp directory keyed by repo hash before mutation,
 * skipping non-files and files >10MB, and pruning oldest snapshots beyond `maxSnapshots`.
 */
export function snapshotBeforeMutation(cwd: string, targetPath: string, maxSnapshots = MAX_SNAPSHOTS): string | null {
  const abs = resolveFsPath(targetPath, cwd);
  if (!existsSync(abs)) return null;
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_SNAPSHOT_FILE_BYTES) return null;
    const rel = relative(cwd, abs);
    const safeName = (rel.startsWith("..") ? basename(abs) : rel).replace(/[/\\]/g, "__");
    const snapDir = getSnapshotDir(cwd);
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
  } catch {
    return null;
  }
}
