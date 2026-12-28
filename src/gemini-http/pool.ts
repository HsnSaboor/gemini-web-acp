import { logStderr, type AccountEntry, type GeminiHttpConfig, type ModelSpec } from "../config.ts";
import type { QuotaTriggerReason, TelemetryDB } from "../telemetry/db.ts";
import type { BootstrapCache } from "./bootstrap.ts";
import type { GeminiHttpClient } from "./client.ts";
import { fetchAccountUsage, parseResetTimestampMs, type ParsedUsageResult } from "./rpc.ts";

export interface CachedAccountQuota {
  fiveHourUsedPct: number | null;
  fiveHourRemainingPct: number | null;
  fiveHourResetsAt: string | null;
  weeklyUsedPct: number | null;
  weeklyRemainingPct: number | null;
  weeklyResetsAt: string | null;
  isLimited: boolean;
  capturedAtMs: number;
}

const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const WEEKLY_MS = 7 * 24 * 60 * 60 * 1000;

export type CooldownReason = "rate_limit" | "auth" | "downgrade";

export class GeminiHttpPool {
  private readonly cooldowns = new Map<string, { until: number; reason: CooldownReason }>();
  private readonly quotaCache = new Map<string, CachedAccountQuota>();
  private readonly rrCursor = new Map<string, number>();

  constructor(
    readonly accounts: AccountEntry[],
    private readonly client: GeminiHttpClient,
    private readonly bootstrap: BootstrapCache,
    private readonly config: GeminiHttpConfig,
    private readonly telemetry?: TelemetryDB,
  ) {
    if (this.telemetry) {
      this.seedQuotaCacheFromDb();
    }
  }

  private seedQuotaCacheFromDb(): void {
    if (!this.telemetry) return;
    const rows = this.telemetry.getRecentQuotaSnapshots(FIVE_HOUR_MS, WEEKLY_MS);
    for (const r of rows) {
      const capMs = Date.parse(r.captured_at);
      const existing: CachedAccountQuota = this.quotaCache.get(r.account_id) ?? {
        fiveHourUsedPct: null,
        fiveHourRemainingPct: null,
        fiveHourResetsAt: null,
        weeklyUsedPct: null,
        weeklyRemainingPct: null,
        weeklyResetsAt: null,
        isLimited: false,
        capturedAtMs: Number.isFinite(capMs) ? capMs : Date.now(),
      };
      if (r.window_type === "5h") {
        existing.fiveHourUsedPct = r.used_percent;
        existing.fiveHourRemainingPct = r.remaining_percent;
        existing.fiveHourResetsAt = r.resets_at;
      } else {
        existing.weeklyUsedPct = r.used_percent;
        existing.weeklyRemainingPct = r.remaining_percent;
        existing.weeklyResetsAt = r.resets_at;
      }
      if (Number.isFinite(capMs) && capMs > existing.capturedAtMs) {
        existing.capturedAtMs = capMs;
      }
      this.quotaCache.set(r.account_id, existing);
    }
  }

  private getCooldownEntry(accountId: string, now = Date.now()): { until: number; reason: CooldownReason } | null {
    if (this.telemetry) {
      const active = this.telemetry.getActivePoolCooldowns(now);
      const dbRow = active.find((r) => r.account_id === accountId);
      if (dbRow) {
        const entry = {
          until: dbRow.until_ms,
          reason: (dbRow.reason === "auth" || dbRow.reason === "downgrade" ? dbRow.reason : "rate_limit") as CooldownReason,
        };
        this.cooldowns.set(accountId, entry);
        return entry;
      }
      this.cooldowns.delete(accountId);
      return null;
    }
    const entry = this.cooldowns.get(accountId);
    if (!entry) return null;
    if (entry.until <= now) {
      this.cooldowns.delete(accountId);
      return null;
    }
    return entry;
  }

  private setCooldownEntry(accountId: string, until: number, reason: CooldownReason): void {
    this.cooldowns.set(accountId, { until, reason });
    this.telemetry?.setPoolCooldown(accountId, until, reason);
  }

  getAccount(accountId: string): AccountEntry | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  isCooledDown(accountId: string, now = Date.now()): boolean {
    return this.getCooldownEntry(accountId, now) !== null;
  }

  getCooldownUntil(accountId: string): number | null {
    return this.getCooldownEntry(accountId)?.until ?? null;
  }

  markRateLimited(accountId: string, resetsAt?: string | null, fallbackCooldownMs = DEFAULT_COOLDOWN_MS): number {
    const now = Date.now();
    const parsed = parseResetTimestampMs(resetsAt, now);
    const until = parsed && parsed > now ? parsed : now + fallbackCooldownMs;
    this.setCooldownEntry(accountId, until, "rate_limit");
    return until;
  }

  markDowngraded(accountId: string, cooldownMs = 15 * 60 * 1000): number {
    const until = Date.now() + cooldownMs;
    this.setCooldownEntry(accountId, until, "downgrade");
    return until;
  }

  markAuthFailed(accountId: string, cooldownMs = 10 * 60 * 1000): number {
    const until = Date.now() + cooldownMs;
    this.setCooldownEntry(accountId, until, "auth");
    return until;
  }

  clearCooldown(accountId: string): boolean {
    const memCleared = this.cooldowns.delete(accountId);
    const dbCleared = this.telemetry ? this.telemetry.clearPoolCooldown(accountId) : false;
    return memCleared || dbCleared;
  }

  hydrateCooldowns(rows: Array<{ account_id: string; window_type?: "5h" | "weekly"; resets_at: string | null; captured_at: string }>): void {
    const now = Date.now();
    for (const r of rows) {
      const ref = Date.parse(r.captured_at);
      const parsed = parseResetTimestampMs(r.resets_at, Number.isFinite(ref) ? ref : now);
      let until: number | null = null;
      if (parsed !== null) {
        if (parsed > now) until = parsed;
      } else if (Number.isFinite(ref) && now - ref < DEFAULT_COOLDOWN_MS) {
        until = ref + DEFAULT_COOLDOWN_MS;
      }
      if (until !== null) {
        const existing = this.getCooldownEntry(r.account_id, now);
        if (!existing || until > existing.until) {
          this.setCooldownEntry(r.account_id, until, "rate_limit");
        }
      }
    }
  }

  updateQuotaCache(accountId: string, parsed: ParsedUsageResult): CachedAccountQuota {
    const w5 = parsed.windows.find((w) => w.windowType === "5h");
    const ww = parsed.windows.find((w) => w.windowType === "weekly");
    const entry: CachedAccountQuota = {
      fiveHourUsedPct: w5?.usedPercent ?? null,
      fiveHourRemainingPct: w5?.remainingPercent ?? null,
      fiveHourResetsAt: w5?.resetsAt ?? null,
      weeklyUsedPct: ww?.usedPercent ?? null,
      weeklyRemainingPct: ww?.remainingPercent ?? null,
      weeklyResetsAt: ww?.resetsAt ?? null,
      isLimited: parsed.isLimited,
      capturedAtMs: Date.now(),
    };
    this.quotaCache.set(accountId, entry);
    const fiveHourExhausted = entry.fiveHourRemainingPct !== null && entry.fiveHourRemainingPct <= 1;
    const weeklyExhausted = entry.weeklyRemainingPct !== null && entry.weeklyRemainingPct <= 1;
    if (entry.isLimited || fiveHourExhausted || weeklyExhausted) {
      let limitingResetsAt: string | null = null;
      if (weeklyExhausted && !fiveHourExhausted) {
        limitingResetsAt = entry.weeklyResetsAt ?? entry.fiveHourResetsAt;
      } else if (fiveHourExhausted && !weeklyExhausted) {
        limitingResetsAt = entry.fiveHourResetsAt ?? entry.weeklyResetsAt;
      } else if (fiveHourExhausted && weeklyExhausted) {
        const now = Date.now();
        const ms5 = parseResetTimestampMs(entry.fiveHourResetsAt, now) ?? 0;
        const msw = parseResetTimestampMs(entry.weeklyResetsAt, now) ?? 0;
        limitingResetsAt = msw >= ms5 ? (entry.weeklyResetsAt ?? entry.fiveHourResetsAt) : (entry.fiveHourResetsAt ?? entry.weeklyResetsAt);
      } else {
        limitingResetsAt = entry.fiveHourResetsAt ?? entry.weeklyResetsAt;
      }
      this.markRateLimited(accountId, limitingResetsAt);
    } else {
      const fiveHourOk = entry.fiveHourRemainingPct === null || entry.fiveHourRemainingPct > 5;
      const weeklyOk = entry.weeklyRemainingPct === null || entry.weeklyRemainingPct > 5;
      const hasAnyWindow = entry.fiveHourRemainingPct !== null || entry.weeklyRemainingPct !== null;
      if (hasAnyWindow && fiveHourOk && weeklyOk) {
        const currentCooldown = this.getCooldownEntry(accountId);
        if (currentCooldown?.reason === "rate_limit") {
          this.cooldowns.delete(accountId);
          this.telemetry?.clearPoolCooldown(accountId, "rate_limit");
        }
      }
    }
    return entry;
  }

  getCachedQuota(accountId: string): CachedAccountQuota | null {
    return this.quotaCache.get(accountId) ?? null;
  }

  private effectiveFiveHourUsedPct(accountId: string, now: number): number {
    const q = this.quotaCache.get(accountId);
    if (!q || typeof q.fiveHourUsedPct !== "number") return 0;
    if (now - q.capturedAtMs > FIVE_HOUR_MS) return 0;
    const resetMs = parseResetTimestampMs(q.fiveHourResetsAt, q.capturedAtMs);
    if (resetMs !== null && resetMs <= now) return 0;
    return q.fiveHourUsedPct;
  }

  private effectiveWeeklyUsedPct(accountId: string, now: number): number {
    const q = this.quotaCache.get(accountId);
    if (!q || typeof q.weeklyUsedPct !== "number") return 0;
    if (now - q.capturedAtMs > WEEKLY_MS) return 0;
    const resetMs = parseResetTimestampMs(q.weeklyResetsAt, q.capturedAtMs);
    if (resetMs !== null && resetMs <= now) return 0;
    return q.weeklyUsedPct;
  }

  /**
   * Explains why selectCandidates() returned an empty set so the caller can
   * surface an actionable message instead of a bare "No healthy accounts".
   */
  explainNoCandidates(modelSpec: ModelSpec): string {
    const now = Date.now();
    if (modelSpec.pinnedAccountId) {
      const pinned = this.accounts.find((a) => a.id === modelSpec.pinnedAccountId);
      if (!pinned) return `Pinned account "${modelSpec.pinnedAccountId}" is not configured.`;
      const until = this.getCooldownUntil(pinned.id);
      if (until !== null) {
        return `Pinned account "${pinned.id}" is cooling down until ${new Date(until).toISOString()} (${this.cooldowns.get(pinned.id)?.reason ?? "rate_limit"}).`;
      }
      return `Pinned account "${pinned.id}" is unavailable or cooled down.`;
    }

    const sameTier = this.accounts.filter((a) => a.tier === modelSpec.tier);
    if (sameTier.length === 0) {
      return `No "${modelSpec.tier}" accounts are configured (${this.accounts.length} account(s) loaded); add one to accounts.json.`;
    }

    const supportsModel = sameTier.filter((a) => a.models.includes(modelSpec.accountModel));
    if (supportsModel.length === 0) {
      return `No "${modelSpec.tier}" account supports model "${modelSpec.accountModel}" (need ${modelSpec.accountModel} in its models list).`;
    }

    const cooled = supportsModel
      .map((a) => ({ id: a.id, until: this.getCooldownUntil(a.id), reason: this.cooldowns.get(a.id)?.reason }))
      .filter((a) => a.until !== null);
    if (cooled.length === supportsModel.length) {
      const soonest = cooled.reduce((min, a) => (a.until! < min ? a.until! : min), Number.POSITIVE_INFINITY);
      const detail = cooled.map((a) => `${a.id} (${a.reason})`).join(", ");
      return `All ${cooled.length} "${modelSpec.tier}" account(s) are cooling down for ${modelSpec.id}: ${detail}. Earliest recovery ${new Date(soonest).toISOString()} (in ${Math.max(1, Math.round((soonest - now) / 60000))}m).`;
    }

    return `No healthy "${modelSpec.tier}" accounts available for ${modelSpec.id}.`;
  }

  selectCandidates(modelSpec: ModelSpec, preferredAccountId?: string | null): AccountEntry[] {
    if (modelSpec.pinnedAccountId) {
      const pinned = this.accounts.find((a) => a.id === modelSpec.pinnedAccountId);
      if (!pinned) return [];
      return this.isCooledDown(pinned.id) ? [] : [pinned];
    }

    const now = Date.now();
    const eligible = this.accounts.filter(
      (a) =>
        a.tier === modelSpec.tier &&
        a.models.includes(modelSpec.accountModel) &&
        !this.isCooledDown(a.id, now),
    );

    const rrKey = `${modelSpec.tier}:${modelSpec.accountModel}`;
    const baseOrder = [...eligible].sort((a, b) => a.priority - b.priority);
    let rrOffset = 0;
    if (!preferredAccountId && baseOrder.length > 1) {
      if (this.telemetry) {
        rrOffset = this.telemetry.claimNextRrOffset(rrKey, baseOrder.length);
      } else {
        rrOffset = (this.rrCursor.get(rrKey) ?? 0) % baseOrder.length;
        this.rrCursor.set(rrKey, (rrOffset + 1) % baseOrder.length);
      }
    }
    const rrRank = new Map<string, number>();
    for (let i = 0; i < baseOrder.length; i += 1) {
      rrRank.set(baseOrder[(i + rrOffset) % baseOrder.length]!.id, i);
    }

    eligible.sort((a, b) => {
      if (preferredAccountId) {
        if (a.id === preferredAccountId) return -1;
        if (b.id === preferredAccountId) return 1;
      }
      // Bucket 5h usage into bands so untouched 0% accounts are preferred over used accounts,
      // while used accounts in the same 10% band still round-robin evenly.
      const pctA = this.effectiveFiveHourUsedPct(a.id, now);
      const pctB = this.effectiveFiveHourUsedPct(b.id, now);
      const bandA = pctA <= 0 ? 0 : Math.max(1, Math.floor(pctA / 10) * 10);
      const bandB = pctB <= 0 ? 0 : Math.max(1, Math.floor(pctB / 10) * 10);
      if (bandA !== bandB) return bandA - bandB;
      const wkA = this.effectiveWeeklyUsedPct(a.id, now);
      const wkB = this.effectiveWeeklyUsedPct(b.id, now);
      if (wkA !== wkB) return wkA - wkB;
      if (!preferredAccountId) {
        return (rrRank.get(a.id) ?? 0) - (rrRank.get(b.id) ?? 0);
      }
      return a.priority - b.priority;
    });

    return eligible;
  }

  async captureAccountUsage(
    account: AccountEntry,
    reason: QuotaTriggerReason = "manual",
    detail?: string | null,
  ): Promise<CachedAccountQuota | null> {
    try {
      const parsed = await fetchAccountUsage(this.client, this.bootstrap, account);
      const cached = this.updateQuotaCache(account.id, parsed);
      if (this.telemetry) {
        for (const w of parsed.windows) {
          if (w.windowType !== "5h" && w.windowType !== "weekly") continue;
          this.telemetry.recordQuotaSnapshot({
            account_id: account.id,
            window_type: w.windowType,
            used_percent: w.usedPercent,
            remaining_percent: w.remainingPercent,
            resets_at: w.resetsAt,
            raw_json: parsed.rawJson,
            trigger_reason: reason,
            trigger_detail: detail ?? null,
            source_rpc: "jSf9Qc",
          });
        }
      }
      return cached;
    } catch (err) {
      logStderr("gemini-http", `jSf9Qc failed for ${account.id}: ${String(err)}`);
      return null;
    }
  }

  async refreshUsage(accountId?: string, reason: QuotaTriggerReason = "manual"): Promise<number> {
    const targets = accountId
      ? this.accounts.filter((a) => a.id === accountId)
      : this.accounts;
    const results = await Promise.all(
      targets.map(async (acc) => {
        const res = await this.captureAccountUsage(acc, reason);
        return res ? (res.fiveHourUsedPct !== null ? 1 : 0) + (res.weeklyUsedPct !== null ? 1 : 0) : 0;
      }),
    );
    return results.reduce((sum, n) => sum + n, 0);
  }

  startKeepalive(): void {
    const profiles = this.accounts.map((a) => a.profile);
    this.client.startKeepalive(profiles, this.config.cookie_keepalive_sec);
  }

  dispose(): void {
    this.client.dispose();
  }
}
