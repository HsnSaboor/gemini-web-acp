import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logStderr, type AccountEntry } from "../config.ts";
import { applySetCookies, extractSetCookies, type GeminiHttpClient, type StoredCookie } from "./client.ts";

export interface WizGlobalData {
  snlm0e: string;
  cfb2h: string;
  fdrfje: string;
  hl: string;
  apiKey?: string;
  serverToken?: string;
  uploadUrl?: string;
  pushId?: string;
  pctx?: string;
  termsToken?: string;
  userIndex: number;
  fetchedAtMs: number;
}

export class AuthExpiredError extends Error {
  constructor(
    readonly accountId: string,
    message: string,
  ) {
    super(message);
    this.name = "AuthExpiredError";
  }
}

/** Transient HTTP-200 app-shell response that lacked WIZ_global_data (not a proven signed-out state). */
export class WizParseError extends Error {
  constructor(
    readonly accountId: string,
    message: string,
  ) {
    super(message);
    this.name = "WizParseError";
  }
}

function extractQuotedKey(html: string, key: string): string | null {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)+)"`);
  const m = re.exec(html);
  if (!m?.[1]) return null;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

export function detectAuthRedirect(url: string, status: number, html: string): boolean {
  if (status === 401 || status === 403) return true;
  if (/accounts\.google\.com\/(?:v3\/signin|ServiceLogin|InteractiveLogin)/i.test(url)) return true;
  if (/<title>\s*Sign in\s*[-–]\s*Google Accounts/i.test(html)) return true;
  return false;
}

export function parseWizGlobalData(html: string, userIndex: number): WizGlobalData | null {
  const snlm0e = extractQuotedKey(html, "SNlM0e");
  const cfb2h = extractQuotedKey(html, "cfb2h");
  const fdrfje = extractQuotedKey(html, "FdrFJe");
  if (!snlm0e || !cfb2h) return null;
  const hl = extractQuotedKey(html, "TuX5cc") ?? "en";
  const apiKey = extractQuotedKey(html, "d2zJAe") ?? /"(AIzaSy[0-9A-Za-z_-]{30,})"/.exec(html)?.[1];
  const serverToken = extractQuotedKey(html, "PI9WOb") ?? /"(CAMS[0-9A-Za-z_+/=-]{20,})"/.exec(html)?.[1];
  const uploadUrl = extractQuotedKey(html, "h1eoVe") ?? undefined;
  const pushId = extractQuotedKey(html, "qKIAYe") ?? undefined;
  const pctx = extractQuotedKey(html, "Ylro7b") ?? undefined;
  const termsToken = extractQuotedKey(html, "thykhd") ?? undefined;
  return {
    snlm0e,
    cfb2h,
    fdrfje: fdrfje ?? "",
    hl,
    ...(apiKey ? { apiKey } : {}),
    ...(serverToken ? { serverToken } : {}),
    ...(uploadUrl ? { uploadUrl } : {}),
    ...(pushId ? { pushId } : {}),
    ...(pctx ? { pctx } : {}),
    ...(termsToken ? { termsToken } : {}),
    userIndex,
    fetchedAtMs: Date.now(),
  };
}

export interface BootstrapCacheOptions {
  ardiaProfile?: string;
  exportArdiaCookies?: () => Promise<StoredCookie[]>;
  /** Optional local short-lived WIZ cache to skip the ~500ms app HTML fetch across process restarts. */
  diskCachePath?: string;
}

export class BootstrapCache {
  private readonly cache = new Map<string, WizGlobalData>();
  private readonly inFlight = new Map<string, Promise<WizGlobalData>>();
  private readonly keyGen = new Map<string, number>();
  private globalGen = 0;
  private readonly ttlMs: number;
  private readonly ardiaProfile: string;
  private readonly exportArdiaCookies?: () => Promise<StoredCookie[]>;
  private readonly ardiaImportAt = new Map<string, number>();
  private readonly diskCachePath?: string;

  constructor(
    private readonly client: GeminiHttpClient,
    ttlMs = 15 * 60 * 1000,
    opts?: BootstrapCacheOptions,
  ) {
    this.ttlMs = ttlMs;
    this.ardiaProfile = opts?.ardiaProfile ?? "default";
    this.exportArdiaCookies = opts?.exportArdiaCookies;
    this.diskCachePath = opts?.diskCachePath;
    this.loadDiskCache();
  }

  private loadDiskCache(): void {
    if (!this.diskCachePath || !existsSync(this.diskCachePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.diskCachePath, "utf8")) as Record<string, WizGlobalData>;
      const now = Date.now();
      for (const [k, value] of Object.entries(raw)) {
        if (
          value &&
          typeof value.snlm0e === "string" &&
          typeof value.fetchedAtMs === "number" &&
          now - value.fetchedAtMs >= 0 &&
          now - value.fetchedAtMs < Math.min(this.ttlMs, 10 * 60_000)
        ) {
          this.cache.set(k, value);
        }
      }
    } catch {
      // Ignore corrupt or missing local cache; fresh WIZ fetch will repopulate it.
    }
  }

  private saveDiskCache(removedKey?: string): void {
    if (!this.diskCachePath) return;
    try {
      const merged: Record<string, WizGlobalData> = {};
      try {
        if (existsSync(this.diskCachePath)) {
          const onDisk = JSON.parse(readFileSync(this.diskCachePath, "utf8")) as Record<string, WizGlobalData>;
          const cutoff = Date.now() - Math.min(this.ttlMs, 10 * 60_000);
          for (const [k, v] of Object.entries(onDisk)) {
            if (v && typeof v.fetchedAtMs === "number" && v.fetchedAtMs >= cutoff) merged[k] = v;
          }
        }
      } catch {
        // replace unreadable file with current in-memory state
      }
      for (const [k, v] of this.cache) {
        const existing = merged[k];
        if (!existing || v.fetchedAtMs >= existing.fetchedAtMs) {
          merged[k] = v;
        }
      }
      if (removedKey) delete merged[removedKey];
      mkdirSync(dirname(this.diskCachePath), { recursive: true });
      const tmp = `${this.diskCachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.diskCachePath);
    } catch {
      // Cache write failure must never break turns.
    }
  }

  private key(account: Pick<AccountEntry, "profile" | "user_index">): string {
    return `${account.profile}:${account.user_index}`;
  }

  private getGen(k: string): number {
    return this.globalGen + (this.keyGen.get(k) ?? 0);
  }

  invalidate(account: Pick<AccountEntry, "profile" | "user_index">): void {
    const k = this.key(account);
    this.cache.delete(k);
    this.keyGen.set(k, (this.keyGen.get(k) ?? 0) + 1);
    this.saveDiskCache(k);
  }

  clear(): void {
    this.cache.clear();
    this.globalGen += 1;
    this.saveDiskCache();
  }

  async get(account: Pick<AccountEntry, "id" | "profile" | "user_index">, forceRefresh = false): Promise<WizGlobalData> {
    const k = this.key(account);
    const cached = this.cache.get(k);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < this.ttlMs) {
      return cached;
    }
    if (!forceRefresh) {
      const pending = this.inFlight.get(k);
      if (pending) return pending;
    }

    const gen = this.getGen(k);
    const promise = this.fetchFresh(account, gen).finally(() => {
      if (this.inFlight.get(k) === promise) {
        this.inFlight.delete(k);
      }
    });
    this.inFlight.set(k, promise);
    return promise;
  }

  private async fetchFresh(
    account: Pick<AccountEntry, "id" | "profile" | "user_index">,
    gen: number,
  ): Promise<WizGlobalData> {
    if (!this.client.hasAuthCookies(account.profile)) {
      throw new AuthExpiredError(
        account.id,
        `Missing auth cookies for profile "${account.profile}". Run "gemini-web-acp import-cookies".`,
      );
    }
    const url = `https://gemini.google.com/u/${account.user_index}/app`;
    const loadPage = async (opts?: { persistCookies?: boolean; cookiesOverride?: StoredCookie[] }) => {
      const res = await this.client.request(account.profile, url, {
        method: "GET",
        redirect: "follow",
        persistCookies: opts?.persistCookies ?? true,
        ...(opts?.cookiesOverride !== undefined ? { cookiesOverride: opts.cookiesOverride } : {}),
        extraHeaders: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      const html = await res.text();
      return { res, html };
    };

    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const tryRecoverPage = async (): Promise<{ res: Response; html: string; parsed: WizGlobalData | null }> => {
      // 1. Transient HTTP-200 app shells (concurrent Google sessions / stale cookie races) are
      //    common under multi-process ACP fan-out. Retry with fresh disk cookies before assuming auth expiry.
      let next = { res, html };
      let sawAuthRedirect = detectAuthRedirect(next.res.url || url, next.res.status, next.html);
      let attemptedReload = false;
      for (const delayMs of [150, 450]) {
        if (sawAuthRedirect) break;
        attemptedReload = true;
        try {
          // Passive mode only reloads cookies from disk; it never calls RotateCookies.
          await this.client.rotateCookies(account.profile);
        } catch {
          // best effort
        }
        await sleep(delayMs);
        next = await loadPage({ persistCookies: false });
        sawAuthRedirect = detectAuthRedirect(next.res.url || url, next.res.status, next.html);
        if (!sawAuthRedirect) {
          const retryParsed = parseWizGlobalData(next.html, account.user_index);
          if (retryParsed) return { ...next, parsed: retryParsed };
        }
      }
      if (!attemptedReload) {
        // Auth redirects skip the parse retry loop but still get one disk-cookie reload before Ardia.
        try {
          await this.client.rotateCookies(account.profile);
        } catch {
          // best effort
        }
        next = await loadPage({ persistCookies: false });
        sawAuthRedirect = detectAuthRedirect(next.res.url || url, next.res.status, next.html);
        if (!sawAuthRedirect) {
          const retryParsed = parseWizGlobalData(next.html, account.user_index);
          if (retryParsed) return { ...next, parsed: retryParsed };
        }
      }
      // 2. Refresh the profile from the live Ardia browser session when cookies are stale/expired.
      //    Only run when ardiaProfile matches account.profile (or "*"), with a per-profile cooldown
      //    so a dead session cannot stampede Ardia. Verify fresh cookies in isolation via
      //    cookiesOverride so this.jars and disk remain untouched if verification fails.
      const ardiaAllowed =
        Boolean(this.ardiaProfile) &&
        (this.ardiaProfile === "*" || this.ardiaProfile === account.profile);
      const lastImport = this.ardiaImportAt.get(account.profile) ?? 0;
      if (ardiaAllowed && Date.now() - lastImport >= 10_000) {
        this.ardiaImportAt.set(account.profile, Date.now());
        try {
          const fresh = this.exportArdiaCookies
            ? await this.exportArdiaCookies()
            : await (await import("../browser/ardia-fallback.ts")).exportArdiaCookies();
          if (fresh.length > 0) {
            next = await loadPage({ persistCookies: false, cookiesOverride: fresh });
            if (!detectAuthRedirect(next.res.url || url, next.res.status, next.html)) {
              let parsed = parseWizGlobalData(next.html, account.user_index);
              if (!parsed) {
                // Transient empty/shell HTTP 200 after fresh Ardia import: retry once after brief backoff.
                const firstSetCookies = extractSetCookies(next.res);
                const mergedFresh =
                  firstSetCookies.length > 0
                    ? applySetCookies(fresh, firstSetCookies, new URL(next.res.url || url).hostname).cookies
                    : fresh;
                await sleep(350);
                next = await loadPage({ persistCookies: false, cookiesOverride: mergedFresh });
                if (!detectAuthRedirect(next.res.url || url, next.res.status, next.html)) {
                  parsed = parseWizGlobalData(next.html, account.user_index);
                }
              }
              if (parsed) {
                let responseHost = new URL(url).hostname;
                if (next.res.url) {
                  try {
                    responseHost = new URL(next.res.url).hostname || responseHost;
                  } catch {
                    // keep fallback host
                  }
                }
                const setCookies = extractSetCookies(next.res);
                const verifiedCookies =
                  setCookies.length > 0
                    ? applySetCookies(fresh, setCookies, responseHost).cookies
                    : [...fresh];
                this.client.setProfileCookies(account.profile, verifiedCookies, true);
                return { ...next, parsed };
              }
            }
          }
        } catch {
          // Ardia may not be running; report original auth failure below.
        }
      }
      return { ...next, parsed: null };
    };

    let { res, html } = await loadPage();
    let parsed: WizGlobalData | null = detectAuthRedirect(res.url || url, res.status, html)
      ? null
      : parseWizGlobalData(html, account.user_index);

    if (!parsed) {
      const recovered = await tryRecoverPage();
      res = recovered.res;
      html = recovered.html;
      parsed = recovered.parsed;
    }

    if (!parsed) {
      if (detectAuthRedirect(res.url || url, res.status, html)) {
        throw new AuthExpiredError(
          account.id,
          `Google session expired for ${account.id} (/u/${account.user_index}). Run "gemini-web-acp import-cookies".`,
        );
      }
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
      logStderr(
        "gemini-http",
        `WizParseError for ${account.id} (/u/${account.user_index}): status=${res.status} url=${res.url || url} len=${html.length} title=${JSON.stringify(title)} hasSNlM0e=${/"SNlM0e"/.test(html)} hasCfb2h=${/"cfb2h"/.test(html)}`,
      );
      throw new WizParseError(
        account.id,
        `Could not parse WIZ_global_data (SNlM0e/cfb2h) for ${account.id} (HTTP ${res.status}). Refresh cookies via "gemini-web-acp import-cookies".`,
      );
    }

    const k = this.key(account);
    if (this.getGen(k) === gen) {
      this.cache.set(k, parsed);
      this.saveDiskCache();
    }
    return parsed;
  }
}
