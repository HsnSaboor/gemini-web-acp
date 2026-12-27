import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COOKIES_DIR, logStderr, type CookieRotationMode } from "../config.ts";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: number;
}

export interface CookieFilePayload {
  profile: string;
  updatedAt: string;
  lastRotatedAt?: string;
  cookies: StoredCookie[];
}

export interface RotateCookiesResult {
  ok: boolean;
  updated: number;
  status: number;
  nextIntervalSec?: number;
  skipped?: "passive_mode" | "passive_mode_reloaded" | "passive_mode_ardia_synced" | "locked_by_peer" | "recently_rotated";
}

// Never evict core or rotating Google session cookies due to a transient error/redirect Set-Cookie header.
const CORE_AUTH_COOKIE_NAMES = new Set([
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PSIDTS",
  "__Secure-3PSIDTS",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
  "SIDCC",
  "LSID",
  "__Host-GAPS",
  "SID",
  "SAPISID",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
  "HSID",
  "SSID",
  "APISID",
]);

const ROTATE_LOCK_STALE_MS = 60_000;
const COOKIE_MERGE_LOCK_STALE_MS = 5_000;
const COOKIE_MERGE_LOCK_TIMEOUT_MS = 250;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const BASE_CHROME_HEADERS: Record<string, string> = {
  "User-Agent": CHROME_UA,
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-CH-UA": '"Chromium";v="136", "Google Chrome";v="136", "Not.A/Brand";v="99"',
  "Sec-CH-UA-Mobile": "?0",
  "Sec-CH-UA-Platform": '"Linux"',
};

function normalizeCookieDomain(domain: string): string {
  return domain.toLowerCase().replace(/^\./, "");
}

function normalizeCookiePath(path?: string): string {
  return path && path.startsWith("/") ? path : "/";
}

function cookieMatchesPath(cookiePath: string, reqPath: string): boolean {
  if (cookiePath === "/") return true;
  if (reqPath === cookiePath) return true;
  const prefix = cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`;
  return reqPath.startsWith(prefix);
}

export function cookieMatchesHost(cookieDomain: string, host: string): boolean {
  const cleanDomain = normalizeCookieDomain(cookieDomain);
  const cleanHost = host.toLowerCase();
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

export function buildCookieHeader(cookies: StoredCookie[], host: string, path = "/"): string {
  const nowSec = Date.now() / 1000;
  const matching: Array<{ cookie: StoredCookie; domainLen: number; pathLen: number }> = [];
  for (const c of cookies) {
    if (!c.name || !c.domain) continue;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec) continue;
    if (!cookieMatchesHost(c.domain, host)) continue;
    const cPath = normalizeCookiePath(c.path);
    if (!cookieMatchesPath(cPath, path)) continue;
    matching.push({
      cookie: c,
      domainLen: normalizeCookieDomain(c.domain).length,
      pathLen: cPath.length,
    });
  }
  // Sort least-specific first so the most-specific (longest domain + longest path) wins per cookie name.
  matching.sort((a, b) => a.domainLen - b.domainLen || a.pathLen - b.pathLen);
  const byName = new Map<string, string>();
  for (const m of matching) {
    byName.set(m.cookie.name, m.cookie.value);
  }
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

const ROTATE_COOKIES_PAGE_URL =
  "https://accounts.google.com/RotateCookiesPage?og_pid=658&rot=3&origin=https%3A%2F%2Fgemini.google.com&exp_id=0";
const ROTATE_COOKIES_URL = "https://accounts.google.com/RotateCookies";
const ROTATE_INIT_RE = /init\('(-?\d+)',\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/;

export function parseRotateCookiesInit(html: string): { body: string; intervalSec: number } | null {
  const m = ROTATE_INIT_RE.exec(html);
  if (!m) return null;
  const fields: Array<string | number | null> = [null, m[1]!, null, null];
  const slots: Array<[number, number]> = [
    [0, 2],
    [2, 3],
    [3, 4],
  ];
  for (const [slot, group] of slots) {
    const num = Number(m[group]);
    if (Number.isFinite(num) && num !== 0) fields[slot] = Math.trunc(num);
  }
  while (fields.length > 0 && fields[fields.length - 1] === null) fields.pop();
  const intervalRaw = Number(m[5]);
  const intervalSec = Number.isFinite(intervalRaw) ? Math.max(60, Math.trunc(intervalRaw)) : 600;
  return { body: JSON.stringify(fields), intervalSec };
}

export function parseRotateCookiesInterval(rawBody: string): number | null {
  const cleaned = rawBody.trim().replace(/^\)\]\}'\s*/, "");
  try {
    const entries = JSON.parse(cleaned) as unknown;
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (Array.isArray(entry) && entry[0] === "identity.hfcr" && typeof entry[1] === "number") {
        return Math.max(60, Math.trunc(entry[1]));
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function computeMultiSapisidAuth(
  cookies: StoredCookie[],
  origin = "https://gemini.google.com",
  timestampSec?: number,
): string | null {
  const ts = timestampSec ?? Math.floor(Date.now() / 1000);
  const nowSec = Date.now() / 1000;
  let host = "gemini.google.com";
  try {
    host = new URL(origin).hostname;
  } catch {
    // Fallback to gemini.google.com
  }
  const eligible = cookies.filter((c) => {
    if (!c.name || !c.domain) return false;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec) return false;
    return cookieMatchesHost(c.domain, host);
  });
  const findVal = (name: string) => eligible.find((c) => c.name === name)?.value;
  const hashOf = (val: string) => `${ts}_${createHash("sha1").update(`${ts} ${val} ${origin}`).digest("hex")}`;
  const parts: string[] = [];
  const sapisid = findVal("SAPISID");
  const p1 = findVal("__Secure-1PAPISID");
  const p3 = findVal("__Secure-3PAPISID");
  if (sapisid) parts.push(`SAPISIDHASH ${hashOf(sapisid)}`);
  if (p1) parts.push(`SAPISID1PHASH ${hashOf(p1)}`);
  if (p3) parts.push(`SAPISID3PHASH ${hashOf(p3)}`);
  if (parts.length === 0) return null;
  return parts.join(" ");
}

export function parseSetCookieHeader(raw: string, fallbackHost: string): StoredCookie | null {
  const parts = raw.split(";").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const eqIdx = parts[0]!.indexOf("=");
  if (eqIdx <= 0) return null;
  const name = parts[0]!.slice(0, eqIdx).trim();
  const value = parts[0]!.slice(eqIdx + 1).trim();
  let domain = fallbackHost;
  let path = "/";
  let secure = false;
  let httpOnly = false;
  let maxAgeExpires: number | undefined;
  let expiresAttr: number | undefined;
  for (const attr of parts.slice(1)) {
    const [kRaw, ...vRest] = attr.split("=");
    const k = (kRaw ?? "").trim().toLowerCase();
    const v = vRest.join("=").trim();
    if (k === "domain" && v) domain = v;
    else if (k === "path" && v) path = v;
    else if (k === "secure") secure = true;
    else if (k === "httponly") httpOnly = true;
    else if (k === "max-age" && v) {
      const secs = Number(v);
      if (Number.isFinite(secs)) maxAgeExpires = Math.floor(Date.now() / 1000) + Math.trunc(secs);
    } else if (k === "expires" && v) {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) expiresAttr = Math.floor(ms / 1000);
    }
  }
  // RFC 6265 §5.3: Max-Age takes precedence over Expires when both are present.
  const expires = maxAgeExpires !== undefined ? maxAgeExpires : expiresAttr;
  return { name, value, domain, path, secure, httpOnly, ...(expires !== undefined ? { expires } : {}) };
}

export function applySetCookies(
  cookies: StoredCookie[],
  setCookies: string[],
  host: string,
): { cookies: StoredCookie[]; updated: number } {
  const current = [...cookies];
  if (setCookies.length === 0) return { cookies: current, updated: 0 };
  const nowSec = Math.floor(Date.now() / 1000);
  let updated = 0;
  for (const raw of setCookies) {
    const parsed = parseSetCookieHeader(raw, host);
    if (!parsed) continue;
    const targetDomain = normalizeCookieDomain(parsed.domain);
    const targetPath = normalizeCookiePath(parsed.path);
    const idx = current.findIndex(
      (c) =>
        c.name === parsed.name &&
        normalizeCookieDomain(c.domain) === targetDomain &&
        normalizeCookiePath(c.path) === targetPath,
    );
    const shouldEvict =
      parsed.value === "" || (typeof parsed.expires === "number" && parsed.expires <= nowSec);
    if (shouldEvict) {
      if (CORE_AUTH_COOKIE_NAMES.has(parsed.name)) {
        continue;
      }
      if (idx >= 0) {
        current.splice(idx, 1);
        updated += 1;
      }
      continue;
    }
    if (idx >= 0) current[idx] = parsed;
    else current.push(parsed);
    updated += 1;
  }
  return { cookies: current, updated };
}

export function extractSetCookies(res: Response): string[] {
  const headersObj = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof headersObj.getSetCookie === "function") {
    return headersObj.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

export interface HttpFetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export class GeminiHttpClient {
  private readonly jars = new Map<string, StoredCookie[]>();
  private readonly cookieSourcePaths = new Map<string, string>();
  private readonly cookieFileMtimes = new Map<string, number>();
  private readonly lastRotatedAtByProfile = new Map<string, number>();
  private readonly lastArdiaSyncAtByProfile = new Map<string, number>();
  private readonly cookiesDir: string;
  private readonly fetchImpl: HttpFetchLike;
  private readonly nowImpl: () => number;
  private readonly exportArdiaCookiesImpl?: () => Promise<StoredCookie[]>;
  readonly cookieRotationMode: CookieRotationMode;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveGeneration = 0;

  constructor(opts?: {
    cookiesDir?: string;
    fetchImpl?: HttpFetchLike;
    cookieRotationMode?: CookieRotationMode;
    nowImpl?: () => number;
    exportArdiaCookies?: () => Promise<StoredCookie[]>;
  }) {
    this.cookiesDir = opts?.cookiesDir ?? COOKIES_DIR;
    this.fetchImpl = opts?.fetchImpl ?? ((url, init) => fetch(url, init));
    this.nowImpl = opts?.nowImpl ?? (() => Date.now());
    this.exportArdiaCookiesImpl = opts?.exportArdiaCookies;
    this.cookieRotationMode = opts?.cookieRotationMode === "active" ? "active" : "passive";
  }

  cookieFilePath(profile: string): string {
    return join(this.cookiesDir, `${profile}.json`);
  }

  setProfileCookies(profile: string, cookies: StoredCookie[], persist = false): void {
    this.jars.set(profile, cookies);
    this.lastRotatedAtByProfile.delete(profile);
    if (persist) this.saveProfileCookies(profile, cookies);
  }

  saveProfileCookies(
    profile: string,
    cookies?: StoredCookie[],
    meta?: { lastRotatedAt?: string },
  ): string {
    const list = cookies ?? this.jars.get(profile) ?? [];
    this.jars.set(profile, list);
    mkdirSync(this.cookiesDir, { recursive: true });
    const file = this.cookieFilePath(profile);
    const existingLastRotated =
      meta?.lastRotatedAt ??
      (this.lastRotatedAtByProfile.has(profile)
        ? new Date(this.lastRotatedAtByProfile.get(profile)!).toISOString()
        : undefined);
    const payload: CookieFilePayload = {
      profile,
      updatedAt: new Date().toISOString(),
      ...(existingLastRotated ? { lastRotatedAt: existingLastRotated } : {}),
      cookies: list,
    };
    const tmpFile = join(this.cookiesDir, `.${profile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmpFile, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmpFile, file);
    this.cookieSourcePaths.set(profile, file);
    if (existingLastRotated) {
      const parsed = Date.parse(existingLastRotated);
      if (Number.isFinite(parsed)) this.lastRotatedAtByProfile.set(profile, parsed);
    }
    try {
      this.cookieFileMtimes.set(profile, statSync(file).mtimeMs);
    } catch {
      // ignore stat race
    }
    return file;
  }

  private readCookieFile(file: string): { cookies: StoredCookie[]; lastRotatedAtMs?: number; mtimeMs: number } | null {
    if (!existsSync(file)) return null;
    try {
      const st = statSync(file);
      const raw = JSON.parse(readFileSync(file, "utf8")) as CookieFilePayload | StoredCookie[];
      const list = Array.isArray(raw) ? raw : Array.isArray(raw.cookies) ? raw.cookies : [];
      const lastRotatedRaw = !Array.isArray(raw) && typeof raw.lastRotatedAt === "string" ? Date.parse(raw.lastRotatedAt) : NaN;
      return {
        cookies: list,
        ...(Number.isFinite(lastRotatedRaw) ? { lastRotatedAtMs: lastRotatedRaw } : {}),
        mtimeMs: st.mtimeMs,
      };
    } catch (err) {
      logStderr("gemini-http", `Failed reading cookies ${file}: ${String(err)}`);
      return null;
    }
  }

  reloadProfileCookiesFromDisk(profile: string): boolean {
    const candidates = [this.cookieFilePath(profile), this.cookieFilePath("default")];
    const trackedPath = this.cookieSourcePaths.get(profile);
    const trackedMtime = this.cookieFileMtimes.get(profile);
    for (const file of candidates) {
      const parsed = this.readCookieFile(file);
      if (!parsed || parsed.cookies.length === 0) continue;
      const isNewer =
        trackedPath !== file || trackedMtime === undefined || parsed.mtimeMs > trackedMtime;
      this.jars.set(profile, parsed.cookies);
      this.cookieSourcePaths.set(profile, file);
      this.cookieFileMtimes.set(profile, parsed.mtimeMs);
      if (parsed.lastRotatedAtMs !== undefined) {
        this.lastRotatedAtByProfile.set(profile, parsed.lastRotatedAtMs);
      } else {
        this.lastRotatedAtByProfile.delete(profile);
      }
      return isNewer;
    }
    return false;
  }

  loadProfileCookies(profile: string): StoredCookie[] {
    const cached = this.jars.get(profile);
    if (cached && cached.length > 0) {
      const trackedPath = this.cookieSourcePaths.get(profile) ?? this.cookieFilePath(profile);
      const trackedMtime = this.cookieFileMtimes.get(profile);
      if (trackedMtime !== undefined && existsSync(trackedPath)) {
        try {
          const currentMtime = statSync(trackedPath).mtimeMs;
          if (currentMtime <= trackedMtime) return cached;
        } catch {
          return cached;
        }
      } else {
        return cached;
      }
    }
    const candidates = [this.cookieFilePath(profile), this.cookieFilePath("default")];
    for (const file of candidates) {
      const parsed = this.readCookieFile(file);
      if (parsed && parsed.cookies.length > 0) {
        this.jars.set(profile, parsed.cookies);
        this.cookieSourcePaths.set(profile, file);
        this.cookieFileMtimes.set(profile, parsed.mtimeMs);
        if (parsed.lastRotatedAtMs !== undefined) {
          this.lastRotatedAtByProfile.set(profile, parsed.lastRotatedAtMs);
        } else {
          this.lastRotatedAtByProfile.delete(profile);
        }
        return parsed.cookies;
      }
    }
    return cached ?? [];
  }

  getSessionFingerprint(profile: string): string | null {
    const list = this.loadProfileCookies(profile);
    const psid =
      list.find((c) => c.name === "__Secure-1PSID")?.value ??
      list.find((c) => c.name === "SID")?.value ??
      list.find((c) => c.name === "SAPISID")?.value;
    if (!psid) return null;
    return createHash("sha256").update(psid).digest("hex").slice(0, 16);
  }

  hasAuthCookies(profile: string): boolean {
    const list = this.loadProfileCookies(profile);
    return list.some((c) => c.name === "__Secure-1PSID" || c.name === "SID" || c.name === "SAPISID");
  }

  private acquireCookieMergeLock(profile: string): string | null {
    mkdirSync(this.cookiesDir, { recursive: true });
    const lockPath = join(this.cookiesDir, `.${profile}.merge.lock`);
    const deadline = Date.now() + COOKIE_MERGE_LOCK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
        } finally {
          closeSync(fd);
        }
        return lockPath;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") return null;
        let stale = false;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > COOKIE_MERGE_LOCK_STALE_MS) {
            stale = true;
          } else {
            const raw = readFileSync(lockPath, "utf8").trim();
            const pid = Number(raw.split(":")[0]);
            if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
              stale = true;
            }
          }
        } catch {
          continue;
        }
        if (stale) {
          try {
            unlinkSync(lockPath);
          } catch {
            // another waiter removed it
          }
          continue;
        }
        Atomics.wait(SLEEP_BUF, 0, 0, 10);
      }
    }
    return null;
  }

  mergeSetCookies(profile: string, setCookies: string[], host: string, persist = true): number {
    if (setCookies.length === 0) return 0;
    const shouldPersist =
      persist && (existsSync(this.cookieFilePath(profile)) || this.cookieSourcePaths.has(profile));
    if (!shouldPersist) {
      const { cookies: current, updated } = applySetCookies(this.loadProfileCookies(profile), setCookies, host);
      if (updated > 0) this.jars.set(profile, current);
      return updated;
    }
    const lockPath = this.acquireCookieMergeLock(profile);
    if (!lockPath) {
      const { cookies: current, updated } = applySetCookies(this.loadProfileCookies(profile), setCookies, host);
      if (updated > 0) this.jars.set(profile, current);
      logStderr("gemini-http", `Cookie merge lock busy for "${profile}"; skipped disk write`);
      return updated;
    }
    try {
      const file = this.cookieSourcePaths.get(profile) ?? this.cookieFilePath(profile);
      const diskInfo = this.readCookieFile(file);
      const baseCookies =
        diskInfo && diskInfo.cookies.length > 0 ? diskInfo.cookies : this.loadProfileCookies(profile);
      const { cookies: merged, updated } = applySetCookies(baseCookies, setCookies, host);
      if (updated > 0) {
        this.jars.set(profile, merged);
        const lastRotatedAt =
          diskInfo?.lastRotatedAtMs !== undefined
            ? new Date(diskInfo.lastRotatedAtMs).toISOString()
            : undefined;
        this.saveProfileCookies(profile, merged, lastRotatedAt ? { lastRotatedAt } : undefined);
      } else if (diskInfo && diskInfo.cookies.length > 0) {
        this.jars.set(profile, diskInfo.cookies);
        this.cookieFileMtimes.set(profile, diskInfo.mtimeMs);
      }
      return updated;
    } finally {
      this.releaseRotateLock(lockPath);
    }
  }

  async request(
    profile: string,
    url: string,
    init?: RequestInit & {
      extraHeaders?: Record<string, string>;
      includeSapisidAuth?: boolean;
      persistCookies?: boolean;
      cookiesOverride?: StoredCookie[];
    },
  ): Promise<Response> {
    const hasOverride = init?.cookiesOverride !== undefined;
    let activeCookies = hasOverride ? [...init.cookiesOverride!] : this.loadProfileCookies(profile);
    const followManually = init?.redirect === "follow";
    const maxHops = followManually ? 6 : 1;
    const signal =
      init?.signal ??
      (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
        : undefined);

    let currentUrl = new URL(url);
    let currentMethod = (init?.method ?? "GET").toUpperCase();
    let currentBody = init?.body;
    let lastRes: Response | null = null;

    for (let hop = 0; hop < maxHops; hop += 1) {
      const cookieHeader = buildCookieHeader(activeCookies, currentUrl.hostname, currentUrl.pathname);
      const headers = new Headers(BASE_CHROME_HEADERS);
      if (init?.extraHeaders) {
        for (const [k, v] of Object.entries(init.extraHeaders)) {
          headers.set(k, v);
        }
      }
      if (cookieHeader) {
        headers.set("Cookie", cookieHeader);
      }
      if (init?.includeSapisidAuth) {
        const auth = computeMultiSapisidAuth(activeCookies, "https://gemini.google.com");
        if (auth) {
          headers.set("Authorization", auth);
        }
      }
      if (init?.headers) {
        const incoming = new Headers(init.headers);
        incoming.forEach((v, k) => {
          headers.set(k, v);
        });
      }

      const fetchInit: RequestInit = {
        ...init,
        method: currentMethod,
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        ...(followManually ? { redirect: "manual" } : {}),
        headers,
        ...(signal ? { signal } : {}),
      };
      if (currentBody === undefined) {
        delete (fetchInit as { body?: BodyInit | null }).body;
      }

      const res = await this.fetchImpl(currentUrl.toString(), fetchInit);
      lastRes = res;

      const setCookies = extractSetCookies(res);
      if (setCookies.length > 0) {
        let responseHost = currentUrl.hostname;
        if (res.url) {
          try {
            responseHost = new URL(res.url).hostname || currentUrl.hostname;
          } catch {
            responseHost = currentUrl.hostname;
          }
        }
        if (hasOverride) {
          activeCookies = applySetCookies(activeCookies, setCookies, responseHost).cookies;
        } else {
          this.mergeSetCookies(profile, setCookies, responseHost, init?.persistCookies ?? true);
          activeCookies = this.loadProfileCookies(profile);
        }
      }

      if (
        followManually &&
        (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308)
      ) {
        const loc = res.headers.get("location");
        if (loc) {
          try {
            currentUrl = new URL(loc, currentUrl);
          } catch {
            break;
          }
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
            currentMethod = "GET";
            currentBody = undefined;
          }
          try {
            await res.body?.cancel();
          } catch {
            // ignore body cancel errors
          }
          continue;
        }
      }

      if (followManually && !res.url) {
        try {
          Object.defineProperty(res, "url", { value: currentUrl.toString(), configurable: true });
        } catch {
          // ignore if Response.url is non-configurable
        }
      }
      return res;
    }

    if (lastRes && followManually && !lastRes.url) {
      try {
        Object.defineProperty(lastRes, "url", { value: currentUrl.toString(), configurable: true });
      } catch {
        // ignore
      }
    }
    return lastRes!;
  }

  private acquireRotateLock(profile: string): string | null {
    mkdirSync(this.cookiesDir, { recursive: true });
    const lockPath = join(this.cookiesDir, `.${profile}.rotate.lock`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
        } finally {
          closeSync(fd);
        }
        return lockPath;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") return null;
        let stale = false;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > ROTATE_LOCK_STALE_MS) {
            stale = true;
          } else {
            const raw = readFileSync(lockPath, "utf8").trim();
            const pid = Number(raw.split(":")[0]);
            if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) {
              stale = true;
            }
          }
        } catch {
          continue;
        }
        if (stale) {
          try {
            unlinkSync(lockPath);
          } catch {
            // another waiter removed it
          }
          continue;
        }
        return null;
      }
    }
    return null;
  }

  private releaseRotateLock(lockPath: string | null): void {
    if (!lockPath) return;
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore already-removed lock
    }
  }

  private isArdiaPresent(): boolean {
    if (this.exportArdiaCookiesImpl) return true;
    const ardiaControlPath =
      process.env.ARDIA_CONTROL_JSON ?? join(homedir(), ".config", "ardia", "ArdiaControl.json");
    return existsSync(ardiaControlPath);
  }

  /**
   * Pull fresh rotated session cookies (e.g. __Secure-1PSIDTS / __Secure-3PSIDTS / __Secure-1PSIDCC)
   * from a running Ardia browser without calling accounts.google.com/RotateCookies.
   * Only persists when the Ardia cookies match the profile's existing SID/__Secure-1PSID session
   * (or when the profile has no session yet) and at least one key token actually changed.
   */
  async syncCookiesFromArdia(
    profile: string,
    opts?: { force?: boolean; minCooldownMs?: number },
  ): Promise<boolean> {
    if (!this.isArdiaPresent()) return false;
    // Avoid shelling out to live Ardia in isolated temp-dir unit tests unless explicitly injected.
    if (!this.exportArdiaCookiesImpl && this.cookiesDir !== COOKIES_DIR) return false;
    const nowMs = this.nowImpl();
    const cooldownMs = opts?.minCooldownMs ?? (opts?.force ? 3_000 : 15_000);
    const lastSync = this.lastArdiaSyncAtByProfile.get(profile) ?? 0;
    if (cooldownMs > 0 && nowMs - lastSync < cooldownMs) return false;
    this.lastArdiaSyncAtByProfile.set(profile, nowMs);

    try {
      const fresh = this.exportArdiaCookiesImpl
        ? await this.exportArdiaCookiesImpl()
        : await (await import("../browser/ardia-fallback.ts")).exportArdiaCookies();
      if (!fresh || fresh.length === 0) return false;
      const freshPsid =
        fresh.find((c) => c.name === "__Secure-1PSID" && c.value)?.value ??
        fresh.find((c) => c.name === "SID" && c.value)?.value ??
        "";
      if (!freshPsid) return false;

      const current = this.loadProfileCookies(profile);
      const currentPsid =
        current.find((c) => c.name === "__Secure-1PSID" && c.value)?.value ??
        current.find((c) => c.name === "SID" && c.value)?.value ??
        "";
      // Never overwrite a different Google session/profile with Ardia's active browser cookies.
      if (currentPsid && currentPsid !== freshPsid) return false;

      const trackedNames = [
        "__Secure-1PSIDTS",
        "__Secure-3PSIDTS",
        "__Secure-1PSIDCC",
        "__Secure-3PSIDCC",
        "SIDCC",
        "OSID",
        "__Secure-OSID",
      ];
      const changed =
        current.length === 0 ||
        trackedNames.some((name) => {
          const curVal = current.find((c) => c.name === name && c.domain.includes("google.com"))?.value ?? "";
          const newVal = fresh.find((c) => c.name === name && c.domain.includes("google.com"))?.value ?? "";
          return Boolean(newVal) && newVal !== curVal;
        });
      if (!changed) return false;

      const lockPath = this.acquireCookieMergeLock(profile);
      try {
        this.setProfileCookies(profile, fresh, true);
      } finally {
        if (lockPath) this.releaseRotateLock(lockPath);
      }
      logStderr("gemini-http", `Synced rotated cookies from Ardia for profile "${profile}"`);
      return true;
    } catch {
      return false;
    }
  }

  async rotateCookies(
    profile: string,
    opts?: { forceActive?: boolean; minIntervalSec?: number; syncArdia?: boolean },
  ): Promise<RotateCookiesResult> {
    const allowUnsafe = process.env.GEMINI_ACP_ALLOW_UNSAFE_ROTATE_COOKIES === "1";
    const ardiaPresent = this.isArdiaPresent();
    const wantsActive = this.cookieRotationMode === "active" || Boolean(opts?.forceActive);
    if (!wantsActive || (ardiaPresent && !allowUnsafe)) {
      // Passive mode (default & Ardia safety guard): never call accounts.google.com/RotateCookies
      // when Ardia is present because rotating __Secure-1PSIDTS behind an open browser triggers
      // Google's session-replay protection and signs out all Google accounts in that browser.
      const reloaded = this.reloadProfileCookiesFromDisk(profile);
      let syncedFromArdia = false;
      if (opts?.syncArdia && ardiaPresent) {
        syncedFromArdia = await this.syncCookiesFromArdia(profile, { force: true });
      }
      if (wantsActive && ardiaPresent && !allowUnsafe) {
        logStderr(
          "gemini-http",
          `Blocked RotateCookies for profile "${profile}" because Ardia is present (prevents Google account logout; set GEMINI_ACP_ALLOW_UNSAFE_ROTATE_COOKIES=1 to override).`,
        );
      }
      return {
        ok: true,
        updated: syncedFromArdia || reloaded ? 1 : 0,
        status: 200,
        skipped: syncedFromArdia
          ? "passive_mode_ardia_synced"
          : reloaded
            ? "passive_mode_reloaded"
            : "passive_mode",
      };
    }

    const lockPath = this.acquireRotateLock(profile);
    if (!lockPath) {
      this.reloadProfileCookiesFromDisk(profile);
      return { ok: true, updated: 0, status: 200, skipped: "locked_by_peer" };
    }

    try {
      // Re-read disk inside the lock so concurrent processes never race to rotate the same session.
      const diskInfo = this.readCookieFile(this.cookieFilePath(profile));
      if (diskInfo && diskInfo.cookies.length > 0) {
        this.jars.set(profile, diskInfo.cookies);
        this.cookieSourcePaths.set(profile, this.cookieFilePath(profile));
        this.cookieFileMtimes.set(profile, diskInfo.mtimeMs);
        if (diskInfo.lastRotatedAtMs !== undefined) {
          this.lastRotatedAtByProfile.set(profile, diskInfo.lastRotatedAtMs);
        } else {
          this.lastRotatedAtByProfile.delete(profile);
        }
      }
      const minCooldownMs =
        opts?.minIntervalSec === 0
          ? 0
          : Math.max(60, Math.floor((opts?.minIntervalSec ?? 600) * 0.8)) * 1000;
      const nowMs = this.nowImpl();
      const lastRotated = this.lastRotatedAtByProfile.get(profile);
      if (minCooldownMs > 0 && lastRotated !== undefined && nowMs - lastRotated < minCooldownMs) {
        return { ok: true, updated: 0, status: 200, skipped: "recently_rotated" };
      }

      let rotateBody = '[658,"-0000000000000000000"]';
      let nextIntervalSec = 600;
      try {
        const pageRes = await this.request(profile, ROTATE_COOKIES_PAGE_URL, {
          method: "GET",
          extraHeaders: {
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            Referer: "https://gemini.google.com/",
            "Sec-Fetch-Site": "same-site",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "iframe",
          },
        });
        if (pageRes.ok) {
          const parsed = parseRotateCookiesInit(await pageRes.text());
          if (parsed) {
            rotateBody = parsed.body;
            nextIntervalSec = parsed.intervalSec;
          }
        }
      } catch {
        // Fall back to default payload if RotateCookiesPage is unreachable.
      }

      const res = await this.request(profile, ROTATE_COOKIES_URL, {
        method: "POST",
        extraHeaders: {
          "Content-Type": "application/json",
          Origin: "https://accounts.google.com",
          Referer: ROTATE_COOKIES_PAGE_URL,
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Mode": "same-origin",
          "Sec-Fetch-Dest": "empty",
        },
        body: rotateBody,
      });
      const setCookies = extractSetCookies(res);
      const bodyText = await res.text().catch(() => "");
      const hfcr = parseRotateCookiesInterval(bodyText);
      if (hfcr !== null) nextIntervalSec = hfcr;
      if (res.ok) {
        const rotatedAtMs = this.nowImpl();
        const rotatedAt = new Date(rotatedAtMs).toISOString();
        this.lastRotatedAtByProfile.set(profile, rotatedAtMs);
        if (existsSync(this.cookieFilePath(profile)) || this.cookieSourcePaths.has(profile)) {
          this.saveProfileCookies(profile, this.loadProfileCookies(profile), { lastRotatedAt: rotatedAt });
        }
      }
      return { ok: res.ok, updated: setCookies.length, status: res.status, nextIntervalSec };
    } finally {
      this.releaseRotateLock(lockPath);
    }
  }

  startKeepalive(profiles: string[], intervalSec = 600): void {
    this.stopKeepalive();
    const passiveArdiaSync =
      this.cookieRotationMode !== "active" &&
      this.isArdiaPresent() &&
      (Boolean(this.exportArdiaCookiesImpl) || this.cookiesDir === COOKIES_DIR);
    if (this.cookieRotationMode !== "active" && !passiveArdiaSync) {
      return;
    }
    const unique = [...new Set(profiles)].filter(Boolean);
    if (unique.length === 0) return;
    const maxIntervalSec = Math.max(60, intervalSec, 1800);
    const clampSec = (sec: number) => Math.min(maxIntervalSec, Math.max(60, Math.trunc(sec)));
    const defaultSec = clampSec(passiveArdiaSync ? Math.min(intervalSec, 300) : intervalSec);
    const gen = this.keepaliveGeneration;

    const scheduleNext = (delaySec: number) => {
      if (this.keepaliveGeneration !== gen) return;
      const ms = clampSec(delaySec) * 1000;
      this.keepaliveTimer = setTimeout(() => {
        void runTick();
      }, ms);
      this.keepaliveTimer.unref?.();
    };

    const runTick = async () => {
      if (this.keepaliveGeneration !== gen) return;
      this.keepaliveTimer = null;
      let minNextSec: number | null = null;
      const rotatedFingerprints = new Set<string>();
      for (const profile of unique) {
        if (this.keepaliveGeneration !== gen) return;
        if (!this.hasAuthCookies(profile)) continue;
        const fp = this.getSessionFingerprint(profile);
        if (fp && rotatedFingerprints.has(fp)) continue;
        if (fp) rotatedFingerprints.add(fp);
        try {
          if (passiveArdiaSync) {
            await this.syncCookiesFromArdia(profile);
          } else {
            const res = await this.rotateCookies(profile, { minIntervalSec: defaultSec });
            if (typeof res.nextIntervalSec === "number" && Number.isFinite(res.nextIntervalSec)) {
              minNextSec = minNextSec === null ? res.nextIntervalSec : Math.min(minNextSec, res.nextIntervalSec);
            }
          }
        } catch (err) {
          logStderr("gemini-http", `RotateCookies failed for ${profile}: ${String(err)}`);
        }
      }
      scheduleNext(minNextSec ?? defaultSec);
    };

    scheduleNext(defaultSec);
  }

  stopKeepalive(): void {
    this.keepaliveGeneration += 1;
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  dispose(): void {
    this.stopKeepalive();
  }
}
