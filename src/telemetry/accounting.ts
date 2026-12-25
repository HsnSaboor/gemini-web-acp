import type { AccountTier } from "../config.ts";
import { getActiveTokenizerId, type TokenizerId } from "./tokenizer.ts";

export type CanonicalModelId = "gemini-4-neon" | "gemini-4-helium" | "gemini-4-carbon";
export type EffortLevel = "xhigh" | "high" | "medium" | "low" | "minimal" | "none";
export type ThinkingEstimationMethod = "effort_ratio" | "tool_aware_ratio" | "latency_clamped" | "none";

export const KV_CACHE_TTL_MS = 300_000;
export const PARALLEL_MCP_WINDOW_MS = 1_500;
/** Google's minimum context prefix size before implicit 95% cache-read discount applies. */
export const IMPLICIT_CACHE_MIN_TOKENS = 4_096;
/** Unified context window ceiling for Pro models (1M tokens). */
export const MAX_CONTEXT_WINDOW_TOKENS = 1_048_576;
/** Effective date (UTC) when Google cache-write billing takes effect. */
export const CACHE_WRITE_EFFECTIVE_ISO = "2027-01-12T00:00:00Z";
export const CACHE_WRITE_EFFECTIVE_MS = Date.parse(CACHE_WRITE_EFFECTIVE_ISO);
/** Typical per-step TTFT / non-decode latency overhead excluded from decode-ceiling clamping. */
const TTFT_OVERHEAD_MS_PER_STEP = 1_200;

export const THINKING_RATIOS: Record<CanonicalModelId, Record<EffortLevel, number>> = {
  "gemini-4-neon": {
    xhigh: 3.8,
    high: 2.35,
    medium: 1.1,
    low: 0.35,
    minimal: 0,
    none: 0,
  },
  "gemini-4-helium": {
    xhigh: 2.2,
    high: 1.4,
    medium: 0.7,
    low: 0.25,
    minimal: 0,
    none: 0,
  },
  "gemini-4-carbon": {
    xhigh: 4.0,
    high: 2.5,
    medium: 1.2,
    low: 0.4,
    minimal: 0,
    none: 0,
  },
};

/**
 * Tool-argument thinking multipliers. Tool payloads (JSON/code patches/file writes)
 * carry far less hidden reasoning per emitted token than prose responses.
 */
export const TOOL_ARG_THINKING_RATIOS: Record<CanonicalModelId, Record<EffortLevel, number>> = {
  "gemini-4-neon": {
    xhigh: 1.1,
    high: 0.65,
    medium: 0.35,
    low: 0.15,
    minimal: 0,
    none: 0,
  },
  "gemini-4-helium": {
    xhigh: 0.65,
    high: 0.4,
    medium: 0.2,
    low: 0.1,
    minimal: 0,
    none: 0,
  },
  "gemini-4-carbon": {
    xhigh: 1.15,
    high: 0.7,
    medium: 0.38,
    low: 0.16,
    minimal: 0,
    none: 0,
  },
};

/**
 * Max decode throughput ceiling (tokens/sec) for latency-based thinking clamping.
 * - gemini-4-neon: 110 tok/s (Artificial Analysis measured throughput; OpenRouter conservative ref: 83 tok/s)
 */
export const MODEL_DECODE_TPS: Record<CanonicalModelId, number> = {
  "gemini-4-neon": 110,
  "gemini-4-helium": 210,
  "gemini-4-carbon": 95,
};

export interface ModelPricingPerMillion {
  freshInput: number;
  cachedInput: number;
  /** Effective 2027-01-12T00:00:00Z; null when N/A for the model. */
  cacheWrite: number | null;
  output: number;
  thinking: number;
}

export const MODEL_PRICING_USD_PER_M: Record<CanonicalModelId, ModelPricingPerMillion> = {
  "gemini-4-neon": {
    freshInput: 3.0,
    cachedInput: 0.15,
    cacheWrite: 3.75,
    output: 15.0,
    thinking: 15.0,
  },
  "gemini-4-helium": {
    freshInput: 1.5,
    cachedInput: 0.075,
    cacheWrite: 1.875,
    output: 7.5,
    thinking: 7.5,
  },
  "gemini-4-carbon": {
    freshInput: 4.0,
    cachedInput: 0.2,
    cacheWrite: null,
    output: 20.0,
    thinking: 20.0,
  },
};

export interface McpCallForAccounting {
  arg_tokens: number;
  result_tokens: number;
  duration_ms: number;
  created_at?: string | null;
  created_at_ms?: number | null;
  round_step?: number | null;
}

export interface McpToolBatch {
  stepIndex: number;
  argTokens: number;
  resultTokens: number;
  maxDurationMs: number;
  callCount: number;
}

export interface SessionKvState {
  contextTokens: number;
  lastTurnEndMs: number | null;
}

export interface TurnAccountingInput {
  observed_model?: string | null;
  requested_model?: string | null;
  account_tier?: AccountTier | string | null;
  account_billing_kind?: string | null;
  thinking_level?: string | null;
  prompt_tokens: number;
  mcp_result_tokens: number;
  text_output_tokens: number;
  mcp_call_tokens: number;
  total_output_tokens?: number;
  mcp_call_count: number;
  latency_ms: number;
  created_at?: string | null;
  created_at_ms?: number | null;
  usage_weekly_delta_pct?: number | null;
  tokenizer_id?: TokenizerId | string | null;
  mcp_calls?: McpCallForAccounting[];
}

export interface TurnAccountingResult {
  canonical_model: CanonicalModelId;
  tokenizer_id: string;
  account_billing_kind: string;
  llm_step_count: number;
  context_tokens_before: number;
  context_tokens_after: number;
  context_overflow: boolean;
  was_downgraded: boolean;
  fresh_input_tokens: number;
  cached_input_tokens: number;
  cache_hit_rate: number;
  cache_warm: boolean;
  estimated_thinking_tokens: number;
  thinking_low_tokens: number;
  thinking_high_tokens: number;
  thinking_ratio_used: number;
  thinking_estimation_method: ThinkingEstimationMethod;
  total_effective_output_tokens: number;
  total_effective_tokens: number;
  cost_cached_input_usd: number;
  cost_fresh_input_usd: number;
  cost_cache_write_usd: number;
  cost_output_usd: number;
  cost_thinking_usd: number;
  estimated_api_cost_usd: number;
  usage_weekly_delta_pct: number | null;
  next_kv_state: SessionKvState;
}

export function mapSlugToCanonical(slug: string | null | undefined): CanonicalModelId | null {
  if (typeof slug !== "string") return null;
  const lower = slug.toLowerCase();
  if (lower.includes("carbon")) return "gemini-4-carbon";
  if (lower.includes("helium") || lower.includes("flash")) return "gemini-4-helium";
  if (lower.includes("neon") || lower.includes("pro") || lower.includes("task") || lower.includes("argon")) {
    return "gemini-4-neon";
  }
  return null;
}

/**
 * Strips newlines, rejects prompt-echo garbage (>80 chars or containing spaces/brackets),
 * and normalizes to canonical `gemini-4-neon`, `gemini-4-helium`, or `gemini-4-carbon`.
 */
export function normalizeObservedModel(
  raw: string | null | undefined,
  requestedModel?: string | null,
): CanonicalModelId {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/[\r\n]+/g, "").trim();
    const isGarbage =
      cleaned.length === 0 ||
      cleaned.length > 80 ||
      /[\s\[\](){}<>]/.test(cleaned);
    if (!isGarbage) {
      const mapped = mapSlugToCanonical(cleaned);
      if (mapped) return mapped;
    }
  }
  if (typeof requestedModel === "string") {
    const reqCleaned = requestedModel.replace(/[\r\n]+/g, "").trim();
    const mapped = mapSlugToCanonical(reqCleaned);
    if (mapped) return mapped;
  }
  return "gemini-4-neon";
}

export function normalizeEffortLevel(level: string | null | undefined): EffortLevel {
  const norm = (level ?? "").trim().toLowerCase();
  if (norm === "xhigh" || norm === "extra_high" || norm === "max") return "xhigh";
  if (norm === "high") return "high";
  if (norm === "medium" || norm === "med") return "medium";
  if (norm === "low") return "low";
  if (norm === "minimal" || norm === "min") return "minimal";
  if (norm === "none" || norm === "off") return "none";
  return "high";
}

export function resolveBillingKind(
  accountBillingKind: string | null | undefined,
  accountTier: AccountTier | string | null | undefined,
): string {
  const explicit = (accountBillingKind ?? "").trim();
  if (explicit.length > 0) return explicit;
  return accountTier === "free" ? "free" : "subscription_pro";
}

export function isCacheWriteBillingActive(turnEndMs: number | null): boolean {
  return turnEndMs !== null && turnEndMs >= CACHE_WRITE_EFFECTIVE_MS;
}

function parseTimestampMs(ts?: string | null, explicitMs?: number | null): number | null {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs)) return explicitMs;
  if (!ts) return null;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Groups `mcp_calls` into logical LLM tool rounds.
 * - Uses explicit `round_step` when provided on calls.
 * - Otherwise groups calls whose start times (`created_at - duration_ms`) fall within a 1.5s window,
 *   ensuring parallel tool calls issued in a single model step are never double-counted as separate KV-cache re-reads.
 */
export function batchMcpCalls(
  calls: McpCallForAccounting[],
  windowMs = PARALLEL_MCP_WINDOW_MS,
): McpToolBatch[] {
  if (calls.length === 0) return [];

  const withExplicitStep = calls.filter(
    (c) => typeof c.round_step === "number" && Number.isFinite(c.round_step),
  );
  const withoutExplicitStep = calls.filter(
    (c) => !(typeof c.round_step === "number" && Number.isFinite(c.round_step)),
  );

  const batches: McpToolBatch[] = [];

  if (withExplicitStep.length > 0) {
    const byStep = new Map<number, McpCallForAccounting[]>();
    for (const c of withExplicitStep) {
      const key = Math.floor(c.round_step!);
      const list = byStep.get(key) ?? [];
      list.push(c);
      byStep.set(key, list);
    }
    const sortedSteps = [...byStep.keys()].sort((a, b) => a - b);
    for (const step of sortedSteps) {
      const group = byStep.get(step)!;
      batches.push({
        stepIndex: batches.length,
        argTokens: group.reduce((s, c) => s + Math.max(0, c.arg_tokens), 0),
        resultTokens: group.reduce((s, c) => s + Math.max(0, c.result_tokens), 0),
        maxDurationMs: group.reduce((m, c) => Math.max(m, Math.max(0, c.duration_ms)), 0),
        callCount: group.length,
      });
    }
  }

  if (withoutExplicitStep.length > 0) {
    const enriched = withoutExplicitStep.map((c, idx) => {
      const endMs = parseTimestampMs(c.created_at, c.created_at_ms);
      const dur = Math.max(0, c.duration_ms);
      const startMs = endMs !== null ? endMs - dur : null;
      return { call: c, startMs, idx };
    });

    enriched.sort((a, b) => {
      if (a.startMs !== null && b.startMs !== null) {
        return a.startMs !== b.startMs ? a.startMs - b.startMs : a.idx - b.idx;
      }
      if (a.startMs !== null) return -1;
      if (b.startMs !== null) return 1;
      return a.idx - b.idx;
    });

    let currentGroup: McpCallForAccounting[] = [];
    let groupStartMs: number | null = null;

    const flush = () => {
      if (currentGroup.length === 0) return;
      batches.push({
        stepIndex: batches.length,
        argTokens: currentGroup.reduce((s, c) => s + Math.max(0, c.arg_tokens), 0),
        resultTokens: currentGroup.reduce((s, c) => s + Math.max(0, c.result_tokens), 0),
        maxDurationMs: currentGroup.reduce((m, c) => Math.max(m, Math.max(0, c.duration_ms)), 0),
        callCount: currentGroup.length,
      });
      currentGroup = [];
      groupStartMs = null;
    };

    for (const item of enriched) {
      if (currentGroup.length === 0) {
        currentGroup.push(item.call);
        groupStartMs = item.startMs;
        continue;
      }
      if (
        item.startMs !== null &&
        groupStartMs !== null &&
        item.startMs - groupStartMs <= windowMs
      ) {
        currentGroup.push(item.call);
      } else if (item.startMs === null && groupStartMs === null) {
        // Without timestamps, cluster conservatively into a single parallel batch.
        currentGroup.push(item.call);
      } else {
        flush();
        currentGroup.push(item.call);
        groupStartMs = item.startMs;
      }
    }
    flush();
  }

  return batches;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

const MODEL_TIER_RANK: Record<CanonicalModelId, number> = {
  "gemini-4-carbon": 3,
  "gemini-4-neon": 2,
  "gemini-4-helium": 1,
};

/**
 * Computes all S-tier telemetry fields deterministically for a single turn,
 * advancing the per-(account_id, session_id, interaction_mode) KV-cache state.
 */
export function computeTurnAccounting(
  input: TurnAccountingInput,
  prevState: SessionKvState = { contextTokens: 0, lastTurnEndMs: null },
): TurnAccountingResult {
  const canonicalModel = normalizeObservedModel(input.observed_model, input.requested_model);
  const requestedCanonical = mapSlugToCanonical(input.requested_model);
  const wasDowngraded =
    requestedCanonical !== null && MODEL_TIER_RANK[canonicalModel] < MODEL_TIER_RANK[requestedCanonical];
  const effort = normalizeEffortLevel(input.thinking_level);
  const tokenizerId = input.tokenizer_id ?? getActiveTokenizerId();
  const billingKind = resolveBillingKind(input.account_billing_kind, input.account_tier);

  const promptTokens = Math.max(0, Math.floor(input.prompt_tokens));
  const textOutputTokens = Math.max(0, Math.floor(input.text_output_tokens));
  const mcpCallTokens = Math.max(0, Math.floor(input.mcp_call_tokens));
  const mcpResultTokens = Math.max(0, Math.floor(input.mcp_result_tokens));
  const visibleOutputTokens = textOutputTokens + mcpCallTokens;
  const totalOutputTokens = Math.max(
    0,
    Math.floor(input.total_output_tokens ?? visibleOutputTokens),
  );
  const observedThoughtTokens = Math.max(0, totalOutputTokens - visibleOutputTokens);
  const latencyMs = Math.max(0, Math.floor(input.latency_ms));

  const turnEndMs = parseTimestampMs(input.created_at, input.created_at_ms);
  const turnStartMs = turnEndMs !== null ? turnEndMs - latencyMs : null;

  const contextBefore = Math.max(0, Math.floor(prevState.contextTokens));
  const cacheWarm =
    contextBefore >= IMPLICIT_CACHE_MIN_TOKENS &&
    prevState.lastTurnEndMs !== null &&
    turnStartMs !== null &&
    turnStartMs - prevState.lastTurnEndMs <= KV_CACHE_TTL_MS;

  // Group MCP calls into logical LLM rounds (explicit round_step or legacy 1.5s parallel window).
  let batches = batchMcpCalls(input.mcp_calls ?? []);
  if (batches.length === 0 && input.mcp_call_count > 0) {
    batches = [
      {
        stepIndex: 0,
        argTokens: mcpCallTokens,
        resultTokens: mcpResultTokens,
        maxDurationMs: 0,
        callCount: input.mcp_call_count,
      },
    ];
  }

  const numRounds = batches.length;
  const llmStepCount = numRounds + 1;

  let cachedInputTokens = 0;
  let freshInputTokens = 0;
  let cacheWriteTokens = 0;

  // Step 0: user prompt + prior conversation context (enforce 4,096-token implicit cache min).
  if (cacheWarm) {
    cachedInputTokens += contextBefore;
    freshInputTokens += promptTokens;
    cacheWriteTokens += promptTokens;
  } else {
    freshInputTokens += contextBefore + promptTokens;
    if (contextBefore + promptTokens >= IMPLICIT_CACHE_MIN_TOKENS) {
      cacheWriteTokens += contextBefore + promptTokens;
    }
  }

  let runningContext = contextBefore + promptTokens;
  if (numRounds === 0) {
    runningContext += textOutputTokens;
  } else {
    runningContext += batches[0]!.argTokens;
    for (let k = 1; k <= numRounds; k += 1) {
      const prevBatch = batches[k - 1]!;
      const intraTurnWarm =
        runningContext >= IMPLICIT_CACHE_MIN_TOKENS &&
        prevBatch.maxDurationMs <= KV_CACHE_TTL_MS;
      if (intraTurnWarm) {
        cachedInputTokens += runningContext;
        freshInputTokens += prevBatch.resultTokens;
        cacheWriteTokens += prevBatch.resultTokens;
      } else {
        freshInputTokens += runningContext + prevBatch.resultTokens;
        if (runningContext + prevBatch.resultTokens >= IMPLICIT_CACHE_MIN_TOKENS) {
          cacheWriteTokens += runningContext + prevBatch.resultTokens;
        }
      }
      runningContext += prevBatch.resultTokens;
      if (k < numRounds) {
        runningContext += batches[k]!.argTokens;
      } else {
        runningContext += textOutputTokens;
      }
    }
  }

  const contextAfter = runningContext;
  const contextOverflow = contextAfter > MAX_CONTEXT_WINDOW_TOKENS;
  const totalStepInput = cachedInputTokens + freshInputTokens;
  const cacheHitRate =
    totalStepInput > 0 ? Math.round((cachedInputTokens / totalStepInput) * 10_000) / 10_000 : 0;

  // Hidden-thinking estimation: separate tool-argument-aware vs prose-heavy ratios.
  const baseRatio = THINKING_RATIOS[canonicalModel][effort];
  const toolArgRatio = TOOL_ARG_THINKING_RATIOS[canonicalModel][effort];
  const decodeTps = MODEL_DECODE_TPS[canonicalModel];
  const totalToolWaitMs = batches.reduce((s, b) => s + b.maxDurationMs, 0);

  const rawToolAwareThinking = Math.round(
    mcpCallTokens * toolArgRatio + textOutputTokens * baseRatio,
  );
  const rawHighThinking = Math.round(visibleOutputTokens * baseRatio);
  const thinkingLowTokens = Math.max(0, rawToolAwareThinking - observedThoughtTokens);
  const thinkingHighTokens = Math.max(0, rawHighThinking - observedThoughtTokens);

  let estimatedThinkingTokens = 0;
  let thinkingRatioUsed = 0;
  let thinkingEstimationMethod: ThinkingEstimationMethod = "none";

  if (baseRatio > 0 && visibleOutputTokens > 0) {
    let targetTotalThinking = rawToolAwareThinking;
    const isToolDominated = mcpCallTokens > textOutputTokens;
    let clamped = false;

    if (latencyMs > 0) {
      const modelTimeMs = Math.max(0, latencyMs - totalToolWaitMs);
      const stepOverheadMs = Math.min(modelTimeMs * 0.5, llmStepCount * TTFT_OVERHEAD_MS_PER_STEP);
      const toolWaitDominated = totalToolWaitMs / latencyMs >= 0.85;
      const burstTooShort = modelTimeMs <= llmStepCount * TTFT_OVERHEAD_MS_PER_STEP;

      if (!toolWaitDominated && !burstTooShort) {
        const decodeTimeMs = Math.max(0, modelTimeMs - stepOverheadMs);
        const maxGenTokens = Math.floor((decodeTimeMs / 1000) * decodeTps);
        const maxThinkingFromLatency = Math.max(0, maxGenTokens - visibleOutputTokens);
        if (targetTotalThinking > maxThinkingFromLatency) {
          targetTotalThinking = maxThinkingFromLatency;
          clamped = true;
        }
      }
    }

    // Always subtract observedThoughtTokens BEFORE adding estimated hidden thinking.
    estimatedThinkingTokens = Math.max(0, targetTotalThinking - observedThoughtTokens);
    if (estimatedThinkingTokens === 0 && observedThoughtTokens > 0) {
      thinkingEstimationMethod = "none";
      thinkingRatioUsed = 0;
    } else if (clamped) {
      thinkingEstimationMethod = "latency_clamped";
      thinkingRatioUsed =
        visibleOutputTokens > 0
          ? Math.round((estimatedThinkingTokens / visibleOutputTokens) * 10_000) / 10_000
          : 0;
    } else {
      thinkingEstimationMethod = isToolDominated ? "tool_aware_ratio" : "effort_ratio";
      thinkingRatioUsed =
        visibleOutputTokens > 0
          ? Math.round((estimatedThinkingTokens / visibleOutputTokens) * 10_000) / 10_000
          : 0;
    }
  }

  const totalEffectiveOutputTokens = totalOutputTokens + estimatedThinkingTokens;
  const totalEffectiveTokens = freshInputTokens + cachedInputTokens + totalEffectiveOutputTokens;

  // API-equivalent cost calculation (USD), with Jan 12, 2027 cache-write billing schedule.
  const rates = MODEL_PRICING_USD_PER_M[canonicalModel];
  const cacheWriteActive = isCacheWriteBillingActive(turnEndMs) && rates.cacheWrite !== null;
  const billedFreshTokens = cacheWriteActive
    ? Math.max(0, freshInputTokens - cacheWriteTokens)
    : freshInputTokens;
  const billedCacheWriteTokens = cacheWriteActive ? cacheWriteTokens : 0;

  const costFreshInputUsd = roundUsd((billedFreshTokens / 1_000_000) * rates.freshInput);
  const costCacheWriteUsd = cacheWriteActive
    ? roundUsd((billedCacheWriteTokens / 1_000_000) * rates.cacheWrite!)
    : 0;
  const costCachedInputUsd = roundUsd((cachedInputTokens / 1_000_000) * rates.cachedInput);
  const costOutputUsd = roundUsd((totalOutputTokens / 1_000_000) * rates.output);
  const costThinkingUsd = roundUsd((estimatedThinkingTokens / 1_000_000) * rates.thinking);
  const estimatedApiCostUsd = roundUsd(
    costFreshInputUsd + costCacheWriteUsd + costCachedInputUsd + costOutputUsd + costThinkingUsd,
  );

  return {
    canonical_model: canonicalModel,
    tokenizer_id: tokenizerId,
    account_billing_kind: billingKind,
    llm_step_count: llmStepCount,
    context_tokens_before: contextBefore,
    context_tokens_after: contextAfter,
    context_overflow: contextOverflow,
    was_downgraded: wasDowngraded,
    fresh_input_tokens: freshInputTokens,
    cached_input_tokens: cachedInputTokens,
    cache_hit_rate: cacheHitRate,
    cache_warm: cacheWarm,
    estimated_thinking_tokens: estimatedThinkingTokens,
    thinking_low_tokens: thinkingLowTokens,
    thinking_high_tokens: thinkingHighTokens,
    thinking_ratio_used: thinkingRatioUsed,
    thinking_estimation_method: thinkingEstimationMethod,
    total_effective_output_tokens: totalEffectiveOutputTokens,
    total_effective_tokens: totalEffectiveTokens,
    cost_cached_input_usd: costCachedInputUsd,
    cost_fresh_input_usd: costFreshInputUsd,
    cost_cache_write_usd: costCacheWriteUsd,
    cost_output_usd: costOutputUsd,
    cost_thinking_usd: costThinkingUsd,
    estimated_api_cost_usd: estimatedApiCostUsd,
    usage_weekly_delta_pct: input.usage_weekly_delta_pct ?? null,
    next_kv_state: {
      contextTokens: contextAfter,
      lastTurnEndMs: turnEndMs ?? prevState.lastTurnEndMs,
    },
  };
}
