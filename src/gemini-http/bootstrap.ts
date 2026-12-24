import type { AccountEntry } from "../config.ts";
import type { GeminiHttpClient } from "./client.ts";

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

function extractQuotedKey(html: string, key: string): string | null {
  const re = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`);
  const m = re.exec(html);
  return m?.[1] ?? null;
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

export class BootstrapCache {
  private readonly cache = new Map<string, WizGlobalData>();
  private readonly inFlight = new Map<string, Promise<WizGlobalData>>();
  private readonly ttlMs: number;

  constructor(
    private readonly client: GeminiHttpClient,
    ttlMs = 15 * 60 * 1000,
  ) {
    this.ttlMs = ttlMs;
  }

  private key(account: Pick<AccountEntry, "profile" | "user_index">): string {
    return `${account.profile}:${account.user_index}`;
  }

  invalidate(account: Pick<AccountEntry, "profile" | "user_index">): void {
    this.cache.delete(this.key(account));
  }

  clear(): void {
    this.cache.clear();
  }

  async get(account: Pick<AccountEntry, "id" | "profile" | "user_index">, forceRefresh = false): Promise<WizGlobalData> {
    const k = this.key(account);
    const cached = this.cache.get(k);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAtMs < this.ttlMs) {
      return cached;
    }
    const pending = this.inFlight.get(k);
    if (pending) return pending;

    const promise = this.fetchFresh(account).finally(() => {
      this.inFlight.delete(k);
    });
    this.inFlight.set(k, promise);
    return promise;
  }

  private async fetchFresh(account: Pick<AccountEntry, "id" | "profile" | "user_index">): Promise<WizGlobalData> {
    if (!this.client.hasAuthCookies(account.profile)) {
      throw new AuthExpiredError(
        account.id,
        `Missing auth cookies for profile "${account.profile}". Run "gemini-web-acp import-cookies".`,
      );
    }
    const url = `https://gemini.google.com/u/${account.user_index}/app`;
    const loadPage = async () => {
      const res = await this.client.request(account.profile, url, {
        method: "GET",
        redirect: "follow",
        extraHeaders: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      const html = await res.text();
      return { res, html };
    };
    let { res, html } = await loadPage();
    if (detectAuthRedirect(res.url || url, res.status, html)) {
      // Attempt one cookie rotation before giving up — stale __Secure-1PSIDTS can cause 401/403 or signin redirect.
      try {
        const rotated = await this.client.rotateCookies(account.profile);
        if (rotated.ok && rotated.updated > 0) {
          ({ res, html } = await loadPage());
        }
      } catch {
        // best effort
      }
      if (detectAuthRedirect(res.url || url, res.status, html)) {
        throw new AuthExpiredError(
          account.id,
          `Google session expired for ${account.id} (/u/${account.user_index}). Run "gemini-web-acp import-cookies".`,
        );
      }
    }
    let parsed = parseWizGlobalData(html, account.user_index);
    if (!parsed) {
      // Stale __Secure-1PSIDTS/PSIDCC cookies can yield HTTP 200 with a guest page.
      // Rotate cookies once, then fall back to a live Ardia cookie refresh if available.
      try {
        await this.client.rotateCookies(account.profile);
      } catch {
        // best effort
      }
      ({ res, html } = await loadPage());
      parsed = parseWizGlobalData(html, account.user_index);
      if (!parsed) {
        try {
          const { exportArdiaCookies } = await import("../browser/ardia-fallback.ts");
          const fresh = await exportArdiaCookies();
          if (fresh.length > 0) {
            this.client.setProfileCookies(account.profile, fresh, true);
            ({ res, html } = await loadPage());
            parsed = parseWizGlobalData(html, account.user_index);
          }
        } catch {
          // Ardia may not be running; report the original auth failure below.
        }
      }
    }
    if (!parsed) {
      throw new AuthExpiredError(
        account.id,
        `Could not parse WIZ_global_data (SNlM0e/cfb2h) for ${account.id} (HTTP ${res.status}). Refresh cookies via "gemini-web-acp import-cookies".`,
      );
    }
    this.cache.set(this.key(account), parsed);
    return parsed;
  }
}
