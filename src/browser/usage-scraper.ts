import { logStderr } from "../config.ts";
import type { QuotaTriggerReason, TelemetryDB } from "../telemetry/db.ts";
import type { BrowserClient } from "./ardia-client.ts";

export interface ScrapedQuotaWindow {
  windowType: "5h" | "weekly";
  usedPercent: number | null;
  remainingPercent: number | null;
  resetsAt: string | null;
  rawText?: string;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Parses Gemini Web's human-readable reset strings into an epoch timestamp (ms):
 * - ISO / RFC dates: `"2026-12-23T18:00:00Z"`
 * - Relative durations: `"2h 15m"`, `"45m"`, `"1d 3h"`
 * - Local clock times: `"6:54 PM"`, `"19:16"`
 * - Month/day + time: `"Dec 25 at 9:54 AM"`, `"Jan 2, 14:30"`
 */
export function parseResetTimestampMs(raw: string | null | undefined, nowMs = Date.now()): number | null {
  const s = (raw ?? "").trim();
  if (!s) return null;

  // 1. Direct ISO / full date string (only when it contains a 4-digit year to avoid Date.parse quirks).
  if (/\b\d{4}\b/.test(s)) {
    const direct = Date.parse(s);
    if (Number.isFinite(direct)) return direct;
  }

  // 2. Relative duration (e.g. "2h 15m", "45 min", "1d 4h 10m").
  const relMatches = [...s.matchAll(/(\d+)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:utes?|s)?)?)\b/gi)];
  if (relMatches.length > 0 && !/[:]|am\b|pm\b/i.test(s)) {
    let deltaMs = 0;
    for (const m of relMatches) {
      const n = Number(m[1]);
      const unit = (m[2] ?? "").toLowerCase();
      if (!Number.isFinite(n)) continue;
      if (unit.startsWith("d")) deltaMs += n * 86_400_000;
      else if (unit.startsWith("h")) deltaMs += n * 3_600_000;
      else if (unit.startsWith("m")) deltaMs += n * 60_000;
    }
    if (deltaMs > 0) return nowMs + deltaMs;
  }

  const to24h = (hour: number, minute: number, mer?: string): [number, number] | null => {
    if (minute < 0 || minute > 59) return null;
    if (mer) {
      const m = mer.toLowerCase();
      if (hour < 1 || hour > 12) return null;
      const h24 = (hour % 12) + (m === "pm" ? 12 : 0);
      return [h24, minute];
    }
    if (hour < 0 || hour > 23) return null;
    return [hour, minute];
  };

  // 3. Month + day + time (e.g. "Dec 25 at 9:54 AM", "Jan 2, 19:16").
  const mdMatch = /\b([a-z]{3})[a-z]*\s+(\d{1,2})(?:\s*(?:,|at)\s*|\s+)(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i.exec(s);
  if (mdMatch) {
    const mon = MONTHS[mdMatch[1]!.toLowerCase()];
    const day = Number(mdMatch[2]);
    const hm = to24h(Number(mdMatch[3]), Number(mdMatch[4]), mdMatch[5]);
    if (mon !== undefined && day >= 1 && day <= 31 && hm) {
      const now = new Date(nowMs);
      let candidate = new Date(now.getFullYear(), mon, day, hm[0], hm[1], 0, 0);
      // Handle year wraparound (e.g. Dec 30 -> Jan 2).
      if (candidate.getTime() < nowMs - 30 * 86_400_000) {
        candidate = new Date(now.getFullYear() + 1, mon, day, hm[0], hm[1], 0, 0);
      }
      return candidate.getTime();
    }
  }

  // 4. Bare clock time (e.g. "6:54 PM", "19:16").
  const tmMatch = /^\s*(\d{1,2}):(\d{2})(?:\s*(am|pm))?\s*$/i.exec(s);
  if (tmMatch) {
    const hm = to24h(Number(tmMatch[1]), Number(tmMatch[2]), tmMatch[3]);
    if (hm) {
      const now = new Date(nowMs);
      const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hm[0], hm[1], 0, 0);
      if (candidate.getTime() <= nowMs - 60_000) {
        candidate.setDate(candidate.getDate() + 1);
      }
      return candidate.getTime();
    }
  }

  return null;
}

const SCRAPE_USAGE_EXPR = `(() => {
  const text = (document.body?.innerText || '').slice(0, 20000);
  return { url: location.href, text };
})()`;

/** Pure parser extracted for unit testing and reuse. */
export function parseUsageText(text: string): ScrapedQuotaWindow[] {
  const results: ScrapedQuotaWindow[] = [];
  const pctMatch = (re: RegExp): number | null => {
    const m = re.exec(text);
    if (!m?.[1]) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  };
  const resetMatch = (re: RegExp): string | null => {
    const m = re.exec(text);
    if (!m?.[1]) return null;
    const parsed = Date.parse(m[1].trim());
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : m[1].trim();
  };

  const fiveHourUsed =
    pctMatch(/5[\s-]*h(?:our)?[^%\n]{0,40}?(\d{1,3}(?:\.\d+)?)\s*%\s*used/i) ??
    pctMatch(/(\d{1,3}(?:\.\d+)?)\s*%\s*used[^.\n]{0,40}5[\s-]*h/i) ??
    pctMatch(/current\s+usage[\s\S]{0,60}?(\d{1,3}(?:\.\d+)?)\s*%\s*used/i);
  const fiveHourRem =
    pctMatch(/5[\s-]*h(?:our)?[^%\n]{0,40}?(\d{1,3}(?:\.\d+)?)\s*%\s*remaining/i) ??
    pctMatch(/current\s+usage[\s\S]{0,60}?(\d{1,3}(?:\.\d+)?)\s*%\s*remaining/i);

  if (fiveHourUsed !== null || fiveHourRem !== null) {
    const used = fiveHourUsed ?? (fiveHourRem !== null ? 100 - fiveHourRem : null);
    const rem = fiveHourRem ?? (fiveHourUsed !== null ? 100 - fiveHourUsed : null);
    results.push({
      windowType: "5h",
      usedPercent: used,
      remainingPercent: rem,
      resetsAt:
        resetMatch(/current\s+usage[\s\S]{0,100}?resets?\s*(?:at|in|:)\s*([^\n.;]+)/i) ??
        resetMatch(/resets?\s*(?:at|in|:)\s*([^\n.;]+)/i),
      rawText: text.slice(0, 1000),
    });
  }

  const weeklyUsed =
    pctMatch(/week(?:ly)?(?:\s+limit)?[\s\S]{0,80}?(\d{1,3}(?:\.\d+)?)\s*%\s*used/i) ??
    pctMatch(/(\d{1,3}(?:\.\d+)?)\s*%\s*used[^.\n]{0,40}week/i);
  const weeklyRem =
    pctMatch(/week(?:ly)?(?:\s+limit)?[\s\S]{0,80}?(\d{1,3}(?:\.\d+)?)\s*%\s*remaining/i);

  if (weeklyUsed !== null || weeklyRem !== null) {
    const used = weeklyUsed ?? (weeklyRem !== null ? 100 - weeklyRem : null);
    const rem = weeklyRem ?? (weeklyUsed !== null ? 100 - weeklyUsed : null);
    results.push({
      windowType: "weekly",
      usedPercent: used,
      remainingPercent: rem,
      resetsAt:
        resetMatch(/week(?:ly)?(?:\s+limit)?[\s\S]{0,60}?resets?\s*(?:at|:)?\s*([^\n.;]+)/i),
      rawText: text.slice(0, 1000),
    });
  }
  return results;
}

export async function captureUsageSnapshot(
  client: BrowserClient,
  tabId: string,
  accountId: string,
  reason: QuotaTriggerReason,
  telemetry: TelemetryDB,
  userIndex = 0,
): Promise<ScrapedQuotaWindow[]> {
  try {
    const prevUrl = await client.evalInTab<string>(tabId, "location.href", { timeoutMs: 8000 }).catch(() => "");
    await client.navigate(tabId, `https://gemini.google.com/u/${userIndex}/usage`);
    // Wait up to 8s for Angular to render the Usage limits cards on cold tabs.
    let payload: { url: string; text: string } = { url: "", text: "" };
    for (let i = 0; i < 16; i++) {
      await Bun.sleep(500);
      payload = await client
        .evalInTab<{ url: string; text: string }>(tabId, SCRAPE_USAGE_EXPR, { timeoutMs: 8000 })
        .catch(() => payload);
      if (/\d{1,3}(?:\.\d+)?\s*%\s*(?:used|remaining)/i.test(payload?.text ?? "")) break;
    }
    const windows = parseUsageText(payload?.text ?? "");
    for (const w of windows) {
      telemetry.recordQuotaSnapshot({
        account_id: accountId,
        window_type: w.windowType,
        used_percent: w.usedPercent,
        remaining_percent: w.remainingPercent,
        resets_at: w.resetsAt,
        raw_json: JSON.stringify({ url: payload?.url, sample: w.rawText }),
        trigger_reason: reason,
      });
    }
    if (prevUrl && !prevUrl.includes("/usage")) {
      await client.navigate(tabId, prevUrl).catch(() => {});
    }
    return windows;
  } catch (err) {
    logStderr("usage", `Failed capturing /usage for ${accountId}: ${String(err)}`);
    return [];
  }
}
