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
  ) {}

  getAccount(accountId: string): AccountEntry | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  isCooledDown(accountId: string, now = Date.now()): boolean {
    const entry = this.cooldowns.get(accountId);
    if (!entry) return false;
    if (entry.until <= now) {
      this.cooldowns.delete(accountId);
      return false;
    }
    return true;
  }

  getCooldownUntil(accountId: string): number | null {
    return this.isCooledDown(accountId) ? (this.cooldowns.get(accountId)?.until ?? null) : null;
  }

  markRateLimited(accountId: string, resetsAt?: string | null, fallbackCooldownMs = DEFAULT_COOLDOWN_MS): number {
    const now = Date.now();
    const parsed = parseResetTimestampMs(resetsAt, now);
    const until = parsed && parsed > now ? parsed : now + fallbackCooldownMs;
    this.cooldowns.set(accountId, { until, reason: "rate_limit" });
    return until;
  }

  markDowngraded(accountId: string, cooldownMs = 15 * 60 * 1000): number {
    const until = Date.now() + cooldownMs;
    this.cooldowns.set(accountId, { until, reason: "downgrade" });
    return until;
  }

  markAuthFailed(accountId: string, cooldownMs = 10 * 60 * 1000): number {
    const until = Date.now() + cooldownMs;
    this.cooldowns.set(accountId, { until, reason: "auth" });
    return until;
  }

  clearCooldown(accountId: string): boolean {
    return this.cooldowns.delete(accountId);
  }

  hydrateCooldowns(rows: Array<{ account_id: string; resets_at: string | null; captured_at: string }>): void {
    const now = Date.now();
    for (const r of rows) {
      const ref = Date.parse(r.captured_at);
      const parsed = parseResetTimestampMs(r.resets_at, Number.isFinite(ref) ? ref : now);
      if (parsed !== null) {
        if (parsed > now) {
          this.cooldowns.set(r.account_id, { until: parsed, reason: "rate_limit" });
        }
      } else if (Number.isFinite(ref) && now - ref < DEFAULT_COOLDOWN_MS) {
        this.cooldowns.set(r.account_id, { until: ref + DEFAULT_COOLDOWN_MS, reason: "rate_limit" });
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
        const currentCooldown = this.cooldowns.get(accountId);
        if (currentCooldown?.reason === "rate_limit") {
          this.clearCooldown(accountId);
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
    const rrOffset = !preferredAccountId && baseOrder.length > 1 ? (this.rrCursor.get(rrKey) ?? 0) % baseOrder.length : 0;
    const rrRank = new Map<string, number>();
    for (let i = 0; i < baseOrder.length; i += 1) {
      rrRank.set(baseOrder[(i + rrOffset) % baseOrder.length]!.id, i);
    }

    eligible.sort((a, b) => {
      if (preferredAccountId) {
        if (a.id === preferredAccountId) return -1;
        if (b.id === preferredAccountId) return 1;
      }
      // Treat unprobed or stale/reset accounts as 0% used so new threads spread across fresh accounts.
      const effA = this.effectiveFiveHourUsedPct(a.id, now);
      const effB = this.effectiveFiveHourUsedPct(b.id, now);
      if (effA !== effB) return effA - effB;
      if (!preferredAccountId) {
        return (rrRank.get(a.id) ?? 0) - (rrRank.get(b.id) ?? 0);
      }
      return a.priority - b.priority;
    });

    if (!preferredAccountId && eligible.length > 1) {
      this.rrCursor.set(rrKey, (rrOffset + 1) % baseOrder.length);
    }

    return eligible;
  }

  async captureAccountUsage(
    account: AccountEntry,
    reason: QuotaTriggerReason = "manual",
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
