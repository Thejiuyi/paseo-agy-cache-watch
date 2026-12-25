export const DEFAULT_TTL_MINUTES = 15;
export const MIN_TTL_MINUTES = 1;
export const MAX_TTL_MINUTES = 240;
export const TTL_PRESET_MINUTES = [5, 15, 30] as const;

export const RECENT_TURNS_LIMIT = 8;
export const TTL_WARNING_RATIO = 0.3;
export const TTL_WARNING_MIN_MS = 120_000;

export type SupportedLocale = "en" | "zh-CN";

export function resolveLocale(locale?: string | null): SupportedLocale {
  return (locale ?? "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export type CacheMessageCode =
  | "no_session"
  | "invalid_session_id"
  | "not_found"
  | "empty"
  | "missing_steps_table"
  | "sqlite_unavailable"
  | "sqlite_unavailable_stale"
  | "busy"
  | "busy_stale"
  | "read_error"
  | "read_error_stale";

export type TtlInputErrorCode = "empty" | "invalid_format" | "out_of_range";

export type TimestampSource = "db" | "mtime";
export type InvalidationCode =
  | "cold_start"
  | "ttl_expired"
  | "compaction_reset"
  | "prefix_changed";
export type TtlState = "warm" | "warning" | "expired" | "unknown";
export type CacheSnapshotStatus =
  | "ready"
  | "no_session"
  | "not_found"
  | "empty"
  | "busy"
  | "error";

export interface RawPlannerTurn {
  stepIndex: number;
  modelId: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  createdAtMs: number | null;
  completedAtMs: number | null;
}

export interface TurnMetric {
  stepIndex: number;
  modelId: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalInputTokens: number;
  hitRate: number;
  timestampMs: number | null;
  timestampSource: TimestampSource;
  gapFromPrevMs: number | null;
  invalidation: InvalidationCode | null;
}

export interface SessionSummary {
  totalTurns: number;
  totalCacheReadTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  overallHitRate: number | null;
  warmTurns: number;
  warmHitRate: number | null;
}

export interface CacheSnapshot {
  status: CacheSnapshotStatus;
  sessionId: string | null;
  latestTurn: TurnMetric | null;
  summary: SessionSummary | null;
  recentTurns: TurnMetric[];
  lastCallTimestampMs: number | null;
  lastCallTimestampSource: TimestampSource | null;
  stale: boolean;
  messageCode: CacheMessageCode | null;
  message: string | null;
  checkedAtMs: number;
}

export interface TtlEstimate {
  state: TtlState;
  idleMs: number | null;
  remainingMs: number | null;
  overdueMs: number;
  remainingRatio: number;
  ttlMs: number;
}

export interface AnalyzedSessionTurns {
  latestTurn: TurnMetric | null;
  summary: SessionSummary | null;
  recentTurns: TurnMetric[];
  lastCallTimestampMs: number | null;
  lastCallTimestampSource: TimestampSource | null;
}

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function isSafeSessionId(id: string): boolean {
  if (!id || id === "." || id === "..") return false;
  if (id.includes("\0") || id.includes("/") || id.includes("\\")) return false;
  return SAFE_ID_RE.test(id);
}

function pickSessionIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as {
    data?: { sessionId?: unknown; conversationId?: unknown } | null;
    sessionId?: unknown;
    conversationId?: unknown;
  };
  const candidates = [
    obj.data?.sessionId,
    obj.data?.conversationId,
    obj.sessionId,
    obj.conversationId,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && isSafeSessionId(c)) {
      return c;
    }
  }
  return null;
}

export function extractAgySessionId(agentSnapshot: unknown): string | null {
  if (!agentSnapshot || typeof agentSnapshot !== "object") return null;
  const snap = agentSnapshot as {
    runtimeInfo?: { sessionId?: unknown } | null;
    persistence?: {
      sessionId?: unknown;
      metadata?: {
        pluginProviderPersistence?: {
          data?: { sessionId?: unknown; conversationId?: unknown } | null;
        } | null;
      } | null;
    } | null;
  };

  const direct = pickSessionIdFromPayload(
    snap.persistence?.metadata?.pluginProviderPersistence,
  );
  if (direct) return direct;

  const rawCandidates = [snap.runtimeInfo?.sessionId, snap.persistence?.sessionId];
  for (const raw of rawCandidates) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (raw.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(raw.slice("plugin:".length)) as unknown;
        const unwrapped = pickSessionIdFromPayload(parsed);
        if (unwrapped) return unwrapped;
      } catch {
        // Ignore malformed plugin persistence string
      }
      continue;
    }
    if (isSafeSessionId(raw)) {
      return raw;
    }
  }

  return null;
}

export function computeHitRate(cacheReadTokens: number, inputTokens: number): number {
  const safeCache = Number.isFinite(cacheReadTokens) ? Math.max(0, cacheReadTokens) : 0;
  const safeInput = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
  const total = safeCache + safeInput;
  if (total <= 0) return 0;
  const rate = safeCache / total;
  if (rate <= 0) return 0;
  if (rate >= 1) return 1;
  return rate;
}

export function inferInvalidationReason(params: {
  isFirstTurn: boolean;
  prev: {
    stepIndex: number;
    modelId: number | null;
    inputTokens: number;
    cacheReadTokens: number;
    hitRate: number;
    completedAtMs: number | null;
    createdAtMs: number | null;
  } | null;
  curr: {
    stepIndex: number;
    modelId: number | null;
    inputTokens: number;
    cacheReadTokens: number;
    hitRate: number;
    createdAtMs: number | null;
    completedAtMs: number | null;
  };
  hasCheckpointBetween: boolean;
  ttlMs: number;
}): InvalidationCode | null {
  const { isFirstTurn, prev, curr, hasCheckpointBetween, ttlMs } = params;

  if (isFirstTurn && curr.cacheReadTokens === 0) {
    return "cold_start";
  }
  if (!prev) {
    return null;
  }

  const prevTotal = prev.inputTokens + prev.cacheReadTokens;
  const currTotal = curr.inputTokens + curr.cacheReadTokens;

  const currTs = curr.createdAtMs ?? curr.completedAtMs;
  const prevTs = prev.completedAtMs ?? prev.createdAtMs;
  const gapMs = currTs !== null && prevTs !== null ? Math.max(0, currTs - prevTs) : null;

  const droppedToZero = curr.cacheReadTokens === 0 && prevTotal > 0;
  const sharpRateDrop = prev.hitRate >= 0.5 && curr.hitRate <= prev.hitRate - 0.25;
  const sharpVolumeDrop =
    prev.cacheReadTokens >= 5_000 && curr.cacheReadTokens < prev.cacheReadTokens * 0.5;

  if (!droppedToZero && !sharpRateDrop && !sharpVolumeDrop) {
    return null;
  }

  if (hasCheckpointBetween || (prevTotal >= 10_000 && currTotal < prevTotal * 0.65)) {
    return "compaction_reset";
  }

  if (
    gapMs !== null &&
    (gapMs >= ttlMs || (curr.cacheReadTokens === 0 && gapMs >= Math.min(ttlMs * 0.7, 5 * 60_000)))
  ) {
    return "ttl_expired";
  }

  return "prefix_changed";
}

function hasStepBetween(
  sortedCheckpoints: readonly number[],
  afterStep: number,
  beforeStep: number,
): boolean {
  if (sortedCheckpoints.length === 0) return false;
  // Binary search for first checkpoint > afterStep
  let lo = 0;
  let hi = sortedCheckpoints.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedCheckpoints[mid]! <= afterStep) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < sortedCheckpoints.length && sortedCheckpoints[lo]! < beforeStep;
}

export function analyzeSessionTurns(
  turns: readonly RawPlannerTurn[],
  checkpointStepIndices: readonly number[],
  fallbackMtimeMs: number | null,
  ttlMinutes: number,
  recentLimit = RECENT_TURNS_LIMIT,
): AnalyzedSessionTurns {
  if (turns.length === 0) {
    return {
      latestTurn: null,
      summary: null,
      recentTurns: [],
      lastCallTimestampMs: fallbackMtimeMs,
      lastCallTimestampSource: fallbackMtimeMs !== null ? "mtime" : null,
    };
  }

  const sortedCheckpoints = [...checkpointStepIndices].sort((a, b) => a - b);
  const ttlMs = Math.max(MIN_TTL_MINUTES, ttlMinutes) * 60_000;

  let totalCacheReadTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let warmCacheReadTokens = 0;
  let warmInputTokens = 0;

  const limit = Math.max(1, Math.min(recentLimit, turns.length));
  const recentStart = turns.length - limit;
  const recentMetrics: TurnMetric[] = [];
  let latestTurnMetric: TurnMetric | null = null;

  for (let i = 0; i < turns.length; i += 1) {
    const curr = turns[i]!;
    const safeInput = Math.max(0, curr.inputTokens);
    const safeCache = Math.max(0, curr.cacheReadTokens);
    const safeOutput = Math.max(0, curr.outputTokens);

    totalInputTokens += safeInput;
    totalCacheReadTokens += safeCache;
    totalOutputTokens += safeOutput;

    if (i > 0) {
      warmInputTokens += safeInput;
      warmCacheReadTokens += safeCache;
    }

    if (i >= recentStart) {
      const prevRaw = i > 0 ? turns[i - 1]! : null;
      const prevHitRate = prevRaw
        ? computeHitRate(prevRaw.cacheReadTokens, prevRaw.inputTokens)
        : 0;
      const hitRate = computeHitRate(safeCache, safeInput);
      const dbTs = curr.completedAtMs ?? curr.createdAtMs;
      const isLast = i === turns.length - 1;
      const timestampMs = dbTs !== null ? dbTs : isLast ? fallbackMtimeMs : null;
      const timestampSource: TimestampSource = dbTs !== null ? "db" : "mtime";

      const currStartTs = curr.createdAtMs ?? curr.completedAtMs;
      const prevEndTs = prevRaw ? (prevRaw.completedAtMs ?? prevRaw.createdAtMs) : null;
      const gapFromPrevMs =
        currStartTs !== null && prevEndTs !== null ? Math.max(0, currStartTs - prevEndTs) : null;

      const hasCheckpointBetween = prevRaw
        ? hasStepBetween(sortedCheckpoints, prevRaw.stepIndex, curr.stepIndex)
        : false;

      const invalidation = inferInvalidationReason({
        isFirstTurn: i === 0,
        prev: prevRaw
          ? {
              stepIndex: prevRaw.stepIndex,
              modelId: prevRaw.modelId,
              inputTokens: Math.max(0, prevRaw.inputTokens),
              cacheReadTokens: Math.max(0, prevRaw.cacheReadTokens),
              hitRate: prevHitRate,
              completedAtMs: prevRaw.completedAtMs,
              createdAtMs: prevRaw.createdAtMs,
            }
          : null,
        curr: {
          stepIndex: curr.stepIndex,
          modelId: curr.modelId,
          inputTokens: safeInput,
          cacheReadTokens: safeCache,
          hitRate,
          createdAtMs: curr.createdAtMs,
          completedAtMs: curr.completedAtMs,
        },
        hasCheckpointBetween,
        ttlMs,
      });

      const metric: TurnMetric = {
        stepIndex: curr.stepIndex,
        modelId: curr.modelId,
        inputTokens: safeInput,
        cacheReadTokens: safeCache,
        outputTokens: safeOutput,
        totalInputTokens: safeInput + safeCache,
        hitRate,
        timestampMs,
        timestampSource,
        gapFromPrevMs,
        invalidation,
      };
      recentMetrics.push(metric);
      if (isLast) {
        latestTurnMetric = metric;
      }
    }
  }

  recentMetrics.reverse();

  const totalPromptTokens = totalCacheReadTokens + totalInputTokens;
  const warmTurns = Math.max(0, turns.length - 1);
  const warmPromptTokens = warmCacheReadTokens + warmInputTokens;

  const summary: SessionSummary = {
    totalTurns: turns.length,
    totalCacheReadTokens,
    totalInputTokens,
    totalOutputTokens,
    overallHitRate: totalPromptTokens > 0 ? computeHitRate(totalCacheReadTokens, totalInputTokens) : null,
    warmTurns,
    warmHitRate:
      warmTurns > 0 && warmPromptTokens > 0
        ? computeHitRate(warmCacheReadTokens, warmInputTokens)
        : null,
  };

  const lastRaw = turns[turns.length - 1]!;
  const lastDbTs = lastRaw.completedAtMs ?? lastRaw.createdAtMs;
  const lastCallTimestampMs = lastDbTs !== null ? lastDbTs : fallbackMtimeMs;
  const lastCallTimestampSource: TimestampSource | null =
    lastDbTs !== null ? "db" : fallbackMtimeMs !== null ? "mtime" : null;

  return {
    latestTurn: latestTurnMetric,
    summary,
    recentTurns: recentMetrics,
    lastCallTimestampMs,
    lastCallTimestampSource,
  };
}

export function computeTtlEstimate(
  lastCallTimestampMs: number | null,
  nowMs: number,
  ttlMinutes: number,
): TtlEstimate {
  const safeMinutes = Number.isFinite(ttlMinutes) ? Math.max(MIN_TTL_MINUTES, ttlMinutes) : DEFAULT_TTL_MINUTES;
  const ttlMs = safeMinutes * 60_000;

  if (lastCallTimestampMs === null || !Number.isFinite(lastCallTimestampMs)) {
    return {
      state: "unknown",
      idleMs: null,
      remainingMs: null,
      overdueMs: 0,
      remainingRatio: 0,
      ttlMs,
    };
  }

  const idleMs = Math.max(0, nowMs - lastCallTimestampMs);
  const remainingMs = ttlMs - idleMs;
  const remainingRatio = ttlMs > 0 ? Math.max(0, Math.min(1, remainingMs / ttlMs)) : 0;

  if (remainingMs <= 0) {
    return {
      state: "expired",
      idleMs,
      remainingMs,
      overdueMs: Math.abs(remainingMs),
      remainingRatio: 0,
      ttlMs,
    };
  }

  if (remainingRatio <= TTL_WARNING_RATIO || remainingMs <= TTL_WARNING_MIN_MS) {
    return {
      state: "warning",
      idleMs,
      remainingMs,
      overdueMs: 0,
      remainingRatio,
      ttlMs,
    };
  }

  return {
    state: "warm",
    idleMs,
    remainingMs,
    overdueMs: 0,
    remainingRatio,
    ttlMs,
  };
}

export function formatTokensShort(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  if (safe >= 1_000_000) {
    const m = safe / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (safe >= 1_000) {
    const k = safe / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(safe));
}

export function formatPercent(rate: number | null, decimals = 1): string {
  if (rate === null || !Number.isFinite(rate)) return "--";
  const pct = Math.max(0, Math.min(1, rate)) * 100;
  return `${pct.toFixed(decimals)}%`;
}

export function formatDurationClock(
  ms: number,
  options?: { includeSecondsAlways?: boolean },
): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  if (minutes > 0) {
    if (options?.includeSecondsAlways || seconds > 0) {
      return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
    }
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

function formatOverdueShort(ms: number, compact: boolean): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return compact && minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${seconds}s`;
}

function formatRemainingShort(ms: number, compact: boolean): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return minutes > 0 ? `~${hours}h${minutes}m` : `~${hours}h`;
  }
  if (minutes === 0) {
    return `~${seconds}s`;
  }
  if (minutes < 10 || compact) {
    return `~${minutes}m${String(seconds).padStart(2, "0")}s`;
  }
  return `~${minutes}m`;
}

export function formatPillLabel(params: {
  status: CacheSnapshotStatus;
  hitRate: number | null;
  ttl: TtlEstimate;
  compact: boolean;
  locale?: string;
}): string {
  const { status, hitRate, ttl, compact, locale } = params;
  const isZh = resolveLocale(locale) === "zh-CN";

  if (hitRate === null || !Number.isFinite(hitRate)) {
    if (status === "busy" || status === "error") {
      if (isZh) return compact ? "暂不可读" : "缓存 暂不可读";
      return compact ? "N/A" : "Cache N/A";
    }
    if (isZh) return compact ? "--" : "缓存 --";
    return compact ? "--" : "Cache --";
  }

  const pct = `${Math.round(Math.max(0, Math.min(1, hitRate)) * 100)}%`;

  if (ttl.state === "expired") {
    const overdue = formatOverdueShort(ttl.overdueMs, compact);
    if (isZh) {
      return compact ? `${pct} · 超时${overdue}` : `缓存 ${pct} · 超时 ${overdue}`;
    }
    return compact ? `${pct} · +${overdue}` : `Cache ${pct} · ${overdue} over`;
  }

  if (ttl.state === "warm" || ttl.state === "warning") {
    const rem = formatRemainingShort(ttl.remainingMs ?? 0, compact);
    if (isZh) {
      return compact ? `${pct} · ${rem}` : `缓存 ${pct} · ${rem}`;
    }
    return compact ? `${pct} · ${rem}` : `Cache ${pct} · ${rem}`;
  }

  if (isZh) return compact ? pct : `缓存 ${pct}`;
  return compact ? pct : `Cache ${pct}`;
}

export function formatInvalidationLabel(
  code: InvalidationCode | null,
  locale?: string,
): string | null {
  const isZh = resolveLocale(locale) === "zh-CN";
  switch (code) {
    case "cold_start":
      return isZh ? "首轮冷启" : "Cold start";
    case "ttl_expired":
      return isZh ? "推断 · 疑似超时冷启" : "Inferred · Likely TTL expired";
    case "compaction_reset":
      return isZh ? "推断 · 疑似压缩重置" : "Inferred · Likely compacted";
    case "prefix_changed":
      return isZh ? "推断 · 前缀变更/重算" : "Inferred · Prefix changed";
    default:
      return null;
  }
}

export function parseTtlMinutesInput(
  raw: string,
): { minutes: number } | { errorCode: TtlInputErrorCode; error: string } {
  const cleaned = raw.trim().replace(/\s+/g, "");
  if (!cleaned) {
    return {
      errorCode: "empty",
      error: "Enter reference window minutes",
    };
  }
  const match = /^(\d+)(?:m|min|分钟)?$/i.exec(cleaned);
  if (!match) {
    return {
      errorCode: "invalid_format",
      error: "Enter a whole number of minutes (e.g. 15 or 15m)",
    };
  }
  const minutes = Number(match[1]);
  if (!Number.isInteger(minutes) || minutes < MIN_TTL_MINUTES || minutes > MAX_TTL_MINUTES) {
    return {
      errorCode: "out_of_range",
      error: `Must be between ${MIN_TTL_MINUTES} and ${MAX_TTL_MINUTES} minutes`,
    };
  }
  return { minutes };
}
