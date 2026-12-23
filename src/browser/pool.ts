import { logStderr, type AccountEntry, type BrowserConfig, type ModelSpec } from "../config.ts";
import type { BrowserClient } from "./ardia-client.ts";
import { parseResetTimestampMs } from "./usage-scraper.ts";

export const DEFAULT_COOLDOWN_MS = 5 * 60 * 60 * 1000; // 5 hours default quota window.

export interface PooledTab {
  sessionId: string;
  account: AccountEntry;
  tabId: string;
  groupName: string;
  conversationUrl: string | null;
  lastUsedAt: number;
}

export function buildDevmodeUrl(userIndex: number): string {
  return `https://gemini.google.com/u/${userIndex}/devmode?pageId=none`;
}

/** Extracts a Gemini conversation hex ID from /app/<id> or /devmode/<id> URLs. */
export function extractConversationId(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /\/(?:app|devmode)\/([a-f0-9]{8,})/i.exec(url);
  return m?.[1] ?? null;
}

/** Normalizes any Gemini chat URL to the account's resumable DevMode URL. */
export function normalizeDevmodeConversationUrl(
  url: string | null | undefined,
  userIndex: number,
): string | null {
  const chatId = extractConversationId(url);
  return chatId ? `https://gemini.google.com/u/${userIndex}/devmode/${chatId}?pageId=none` : null;
}

export function groupNameForTier(tier: AccountEntry["tier"]): string {
  return tier === "pro" ? "Neon Pro Pool" : "Free Worker Pool";
}

/**
 * Multi-account /u/X tab group manager keyed by ACP `sessionId` so concurrent
 * threads never share a Gemini Web conversation tab, while enforcing Ardia's
 * <= 5 active tab cap, periodic keepalive holds, cooldowns, and failover.
 */
export class AccountPool {
  private readonly accounts: AccountEntry[];
  private readonly client: BrowserClient;
  private readonly config: BrowserConfig;
  private readonly activeTabs = new Map<string, PooledTab>(); // sessionId -> tab
  private readonly busySessions = new Set<string>(); // sessions currently running a turn
  private readonly cooldownUntil = new Map<string, number>(); // account.id -> epoch ms
  private readonly holdSessionKey = `gemini-web-acp-${process.pid}`;
  private heldAny = false;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private mutex: Promise<void> = Promise.resolve();

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  markSessionBusy(sessionId: string, busy: boolean): void {
    if (busy) {
      this.busySessions.add(sessionId);
      const tab = this.activeTabs.get(sessionId);
      if (tab) tab.lastUsedAt = Date.now();
    } else {
      this.busySessions.delete(sessionId);
    }
  }

  constructor(accounts: AccountEntry[], client: BrowserClient, config: BrowserConfig) {
    this.accounts = [...accounts].sort((a, b) => a.priority - b.priority);
    this.client = client;
    this.config = config;
  }

  startKeepalive(): void {
    if (this.keepaliveTimer) return;
    const ms = Math.max(60, this.config.keepalive_interval_sec) * 1000;
    // Also refresh tabs.hold every <= 4 min so Ardia's 300s hold never expires mid-session.
    const interval = Math.min(ms, 240_000);
    this.keepaliveTimer = setInterval(() => {
      void this.pingKeepalive();
    }, interval);
    this.keepaliveTimer.unref?.();
  }

  async pingKeepalive(): Promise<void> {
    const tabIds = [...this.activeTabs.values()].map((t) => t.tabId);
    if (tabIds.length === 0) return;
    try {
      await this.client.holdTabs(this.holdSessionKey, tabIds);
    } catch (err) {
      logStderr("pool", `Keepalive tabs.hold failed: ${String(err)}`);
    }
  }

  markCooldown(accountId: string, resetAtRaw?: string | null): void {
    const parsed = parseResetTimestampMs(resetAtRaw);
    const until = parsed !== null && parsed > Date.now()
      ? parsed
      : Date.now() + DEFAULT_COOLDOWN_MS;
    this.cooldownUntil.set(accountId, until);
    logStderr("pool", `Account ${accountId} placed in cooldown until ${new Date(until).toISOString()}`);
  }

  clearCooldown(accountId: string): boolean {
    return this.cooldownUntil.delete(accountId);
  }

  /** Hydrates cooldowns from recent SQLite quota exhaustion records across process restarts. */
  hydrateCooldowns(records: Array<{ account_id: string; resets_at: string | null; captured_at: string }>): number {
    let hydrated = 0;
    for (const r of records) {
      if (!this.accounts.some((a) => a.id === r.account_id)) continue;
      const capMs = Date.parse(r.captured_at);
      const parsedReset = parseResetTimestampMs(r.resets_at, Number.isFinite(capMs) ? capMs : Date.now());
      const fallbackUntil = Number.isFinite(capMs) ? capMs + 30 * 60 * 1000 : 0;
      const until = parsedReset !== null && parsedReset > Date.now() ? parsedReset : fallbackUntil;
      if (Number.isFinite(until) && until > Date.now()) {
        this.cooldownUntil.set(r.account_id, until);
        hydrated += 1;
      }
    }
    if (hydrated > 0) {
      logStderr("pool", `Hydrated ${hydrated} account cooldown(s) from SQLite quota snapshots`);
    }
    return hydrated;
  }

  isCoolingDown(accountId: string): boolean {
    const until = this.cooldownUntil.get(accountId);
    if (!until) return false;
    if (Date.now() >= until) {
      this.cooldownUntil.delete(accountId);
      return false;
    }
    return true;
  }

  selectCandidates(
    model: ModelSpec,
    excludeIds: Set<string> = new Set(),
    preferredAccountId?: string | null,
  ): AccountEntry[] {
    let list: AccountEntry[];
    if (model.pinnedAccountId) {
      const pinned = this.accounts.find((a) => a.id === model.pinnedAccountId);
      if (!pinned || excludeIds.has(pinned.id) || this.isCoolingDown(pinned.id)) return [];
      list = [pinned];
    } else {
      list = this.accounts.filter(
        (a) =>
          a.tier === model.tier &&
          // Free accounts are strictly restricted to Helium (Neon is locked on free accounts).
          (a.tier !== "free" || model.accountModel === "gemini-helium") &&
          (Array.isArray(a.models) ? a.models.includes(model.accountModel) : true) &&
          !excludeIds.has(a.id) &&
          !this.isCoolingDown(a.id),
      );
    }
    if (preferredAccountId) {
      const idx = list.findIndex((a) => a.id === preferredAccountId);
      if (idx > 0) {
        const [pref] = list.splice(idx, 1);
        list.unshift(pref!);
      }
    }
    return list;
  }

  async acquireTab(
    account: AccountEntry,
    opts?: { sessionId?: string; conversationUrl?: string | null; forceFresh?: boolean },
  ): Promise<PooledTab> {
    return this.withLock(async () => {
      const sessionId = opts?.sessionId ?? account.id;
      const targetUrl =
        normalizeDevmodeConversationUrl(opts?.conversationUrl, account.user_index) ??
        buildDevmodeUrl(account.user_index);
      const targetChatId = extractConversationId(targetUrl);

      const existing = this.activeTabs.get(sessionId);
      if (existing) {
        if (existing.account.id === account.id) {
          // Verify cached tab wasn't closed manually in Ardia before reusing it.
          // Distinguish CLI error (`null`) from a genuinely empty tab list (`[]`).
          const openTabs = await this.client.listTabs().catch(() => null);
          const stillAlive = openTabs === null || openTabs.some((t) => t.id === existing.tabId);
          if (stillAlive) {
            existing.lastUsedAt = Date.now();
            if (opts?.forceFresh) {
              const baseUrl = buildDevmodeUrl(account.user_index);
              await this.client.navigate(existing.tabId, baseUrl);
              existing.conversationUrl = null;
            } else if (targetChatId && extractConversationId(existing.conversationUrl) !== targetChatId) {
              await this.client.navigate(existing.tabId, targetUrl);
              existing.conversationUrl = targetUrl;
            }
            return existing;
          }
          logStderr("pool", `Cached tab ${existing.tabId} for ${sessionId} was closed; reopening`);
          this.activeTabs.delete(sessionId);
        } else {
          // Account rotated for this session — close old account's tab before opening failover tab.
          this.activeTabs.delete(sessionId);
          await this.client.closeTab(existing.tabId);
        }
      }

      const cap = Math.max(1, Math.min(5, this.config.max_concurrent_tabs));
      while (this.activeTabs.size >= cap) {
        // Prefer evicting idle tabs first so active mid-turn tabs are never killed under load.
        const idle = [...this.activeTabs.values()]
          .filter((t) => !this.busySessions.has(t.sessionId))
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        const lru =
          idle[0] ??
          [...this.activeTabs.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
        if (!lru) break;
        this.activeTabs.delete(lru.sessionId);
        await this.client.closeTab(lru.tabId);
      }

      const groupName = groupNameForTier(account.tier);
      let tabId: string | undefined;
      // Only reuse an open tab if it is already viewing this exact saved conversation ID.
      if (targetChatId) {
        const openTabs = await this.client.listTabs().catch(() => []);
        const ownedByUs = new Set([...this.activeTabs.values()].map((t) => t.tabId));
        const match = openTabs.find(
          (t) =>
            !ownedByUs.has(t.id) &&
            t.url.includes(`/u/${account.user_index}/`) &&
            extractConversationId(t.url) === targetChatId,
        );
        if (match) {
          tabId = match.id;
          if (!match.url.includes("/devmode/")) {
            await this.client.navigate(tabId, targetUrl);
          }
        }
      }
      if (!tabId) {
        tabId = await this.client.openTabInGroup(targetUrl, groupName, account.profile);
      }
      const pooled: PooledTab = {
        sessionId,
        account,
        tabId,
        groupName,
        conversationUrl: targetChatId ? targetUrl : null,
        lastUsedAt: Date.now(),
      };
      this.activeTabs.set(sessionId, pooled);
      await this.client.holdTabs(this.holdSessionKey, [...this.activeTabs.values()].map((t) => t.tabId));
      this.heldAny = true;
      return pooled;
    });
  }

  updateTabConversationUrl(sessionId: string, url: string | null): void {
    const tab = this.activeTabs.get(sessionId);
    if (tab && url) tab.conversationUrl = url;
  }

  async releaseSessionTab(sessionId: string): Promise<void> {
    return this.withLock(async () => {
      this.busySessions.delete(sessionId);
      const pooled = this.activeTabs.get(sessionId);
      if (!pooled) return;
      this.activeTabs.delete(sessionId);
      await this.client.closeTab(pooled.tabId);
      const remaining = [...this.activeTabs.values()].map((t) => t.tabId);
      if (remaining.length > 0) {
        await this.client.holdTabs(this.holdSessionKey, remaining).catch(() => {});
      } else if (this.heldAny) {
        await this.client.releaseTabs(this.holdSessionKey);
        this.heldAny = false;
      }
    });
  }

  getAllAccounts(): AccountEntry[] {
    return [...this.accounts];
  }

  getAccountById(accountId: string): AccountEntry | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  getActiveTabCount(): number {
    return this.activeTabs.size;
  }

  dispose(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.heldAny) {
      void this.client.releaseTabs(this.holdSessionKey);
      this.heldAny = false;
    }
    this.activeTabs.clear();
  }
}
