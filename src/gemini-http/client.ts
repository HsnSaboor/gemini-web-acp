import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COOKIES_DIR, logStderr } from "../config.ts";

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
  cookies: StoredCookie[];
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

export function extractSetCookies(res: Response): string[] {
  const headersObj = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof headersObj.getSetCookie === "function") {
    return headersObj.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

export function buildBrowserHeaders(extra?: Record<string, string>): Record<string, string> {
  return { ...BASE_CHROME_HEADERS, ...(extra ?? {}) };
}

export interface HttpFetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export class GeminiHttpClient {
  private readonly jars = new Map<string, StoredCookie[]>();
  private readonly cookieSourcePaths = new Map<string, string>();
  private readonly cookieFileMtimes = new Map<string, number>();
  private readonly cookiesDir: string;
  private readonly fetchImpl: HttpFetchLike;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveGeneration = 0;

  constructor(opts?: { cookiesDir?: string; fetchImpl?: HttpFetchLike }) {
    this.cookiesDir = opts?.cookiesDir ?? COOKIES_DIR;
    this.fetchImpl = opts?.fetchImpl ?? ((url, init) => fetch(url, init));
  }

  cookieFilePath(profile: string): string {
    return join(this.cookiesDir, `${profile}.json`);
  }

  setProfileCookies(profile: string, cookies: StoredCookie[], persist = false): void {
    this.jars.set(profile, cookies);
    if (persist) this.saveProfileCookies(profile, cookies);
  }

  saveProfileCookies(profile: string, cookies?: StoredCookie[]): string {
    const list = cookies ?? this.jars.get(profile) ?? [];
    this.jars.set(profile, list);
    mkdirSync(this.cookiesDir, { recursive: true });
    const file = this.cookieFilePath(profile);
    const payload: CookieFilePayload = {
      profile,
      updatedAt: new Date().toISOString(),
      cookies: list,
    };
    const tmpFile = join(this.cookiesDir, `.${profile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    writeFileSync(tmpFile, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmpFile, file);
    this.cookieSourcePaths.set(profile, file);
    try {
      this.cookieFileMtimes.set(profile, statSync(file).mtimeMs);
    } catch {
      // ignore stat race
    }
    return file;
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
      if (!existsSync(file)) continue;
      try {
        const st = statSync(file);
        const raw = JSON.parse(readFileSync(file, "utf8")) as CookieFilePayload | StoredCookie[];
        const list = Array.isArray(raw) ? raw : Array.isArray(raw.cookies) ? raw.cookies : [];
        if (list.length > 0) {
          this.jars.set(profile, list);
          this.cookieSourcePaths.set(profile, file);
          this.cookieFileMtimes.set(profile, st.mtimeMs);
          return list;
        }
      } catch (err) {
        logStderr("gemini-http", `Failed reading cookies ${file}: ${String(err)}`);
      }
    }
    return cached ?? [];
  }

  hasAuthCookies(profile: string): boolean {
    const list = this.loadProfileCookies(profile);
    return list.some((c) => c.name === "__Secure-1PSID" || c.name === "SID" || c.name === "SAPISID");
  }

  mergeSetCookies(profile: string, setCookies: string[], host: string, persist = true): number {
    if (setCookies.length === 0) return 0;
    const current = [...this.loadProfileCookies(profile)];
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
    if (updated > 0) {
      this.jars.set(profile, current);
      if (persist && (existsSync(this.cookieFilePath(profile)) || this.cookieSourcePaths.has(profile))) {
        this.saveProfileCookies(profile, current);
      }
    }
    return updated;
  }

  async request(
    profile: string,
    url: string,
    init?: RequestInit & { extraHeaders?: Record<string, string>; includeSapisidAuth?: boolean },
  ): Promise<Response> {
    const parsedUrl = new URL(url);
    const cookies = this.loadProfileCookies(profile);
    const cookieHeader = buildCookieHeader(cookies, parsedUrl.hostname, parsedUrl.pathname);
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
      const auth = computeMultiSapisidAuth(cookies, "https://gemini.google.com");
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
    const signal =
      init?.signal ??
      (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
        : undefined);
    const res = await this.fetchImpl(url, {
      ...init,
      headers,
      ...(signal ? { signal } : {}),
    });
    const setCookies = extractSetCookies(res);
    if (setCookies.length > 0) {
      this.mergeSetCookies(profile, setCookies, parsedUrl.hostname, true);
    }
    return res;
  }

  async rotateCookies(profile: string): Promise<{ ok: boolean; updated: number; status: number; nextIntervalSec?: number }> {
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
    return { ok: res.ok, updated: setCookies.length, status: res.status, nextIntervalSec };
  }

  startKeepalive(profiles: string[], intervalSec = 600): void {
    this.stopKeepalive();
    const unique = [...new Set(profiles)].filter(Boolean);
    if (unique.length === 0) return;
    const maxIntervalSec = Math.max(60, intervalSec, 1800);
    const clampSec = (sec: number) => Math.min(maxIntervalSec, Math.max(60, Math.trunc(sec)));
    const defaultSec = clampSec(intervalSec);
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
      for (const profile of unique) {
        if (this.keepaliveGeneration !== gen) return;
        if (!this.hasAuthCookies(profile)) continue;
        try {
          const res = await this.rotateCookies(profile);
          if (typeof res.nextIntervalSec === "number" && Number.isFinite(res.nextIntervalSec)) {
            minNextSec = minNextSec === null ? res.nextIntervalSec : Math.min(minNextSec, res.nextIntervalSec);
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
