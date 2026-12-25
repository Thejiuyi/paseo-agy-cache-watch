import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_TTL_MINUTES,
  MAX_TTL_MINUTES,
  MIN_TTL_MINUTES,
} from "./metrics";

export const timestampSourceSchema = z.enum(["db", "mtime"]);

export const invalidationCodeSchema = z.enum([
  "cold_start",
  "ttl_expired",
  "compaction_reset",
  "prefix_changed",
]);

export const cacheMessageCodeSchema = z.enum([
  "no_session",
  "invalid_session_id",
  "not_found",
  "empty",
  "missing_steps_table",
  "sqlite_unavailable",
  "sqlite_unavailable_stale",
  "busy",
  "busy_stale",
  "read_error",
  "read_error_stale",
]);

export const cacheSnapshotStatusSchema = z.enum([
  "ready",
  "no_session",
  "not_found",
  "empty",
  "busy",
  "error",
]);

export const turnMetricSchema = z.object({
  stepIndex: z.number().int(),
  modelId: z.number().int().nullable(),
  inputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalInputTokens: z.number().nonnegative(),
  hitRate: z.number().min(0).max(1),
  timestampMs: z.number().nullable(),
  timestampSource: timestampSourceSchema,
  gapFromPrevMs: z.number().nonnegative().nullable(),
  invalidation: invalidationCodeSchema.nullable(),
});

export const sessionSummarySchema = z.object({
  totalTurns: z.number().int().nonnegative(),
  totalCacheReadTokens: z.number().nonnegative(),
  totalInputTokens: z.number().nonnegative(),
  totalOutputTokens: z.number().nonnegative(),
  overallHitRate: z.number().min(0).max(1).nullable(),
  warmTurns: z.number().int().nonnegative(),
  warmHitRate: z.number().min(0).max(1).nullable(),
});

export const cacheSnapshotSchema = z.object({
  status: cacheSnapshotStatusSchema,
  sessionId: z.string().nullable(),
  latestTurn: turnMetricSchema.nullable(),
  summary: sessionSummarySchema.nullable(),
  recentTurns: z.array(turnMetricSchema),
  lastCallTimestampMs: z.number().nullable(),
  lastCallTimestampSource: timestampSourceSchema.nullable(),
  stale: z.boolean(),
  messageCode: cacheMessageCodeSchema.nullable(),
  message: z.string().nullable(),
  checkedAtMs: z.number(),
});

export const cacheWatchSettingsSchema = z.object({
  ttlMinutes: z
    .number()
    .int()
    .min(MIN_TTL_MINUTES)
    .max(MAX_TTL_MINUTES)
    .default(DEFAULT_TTL_MINUTES),
  compactPill: z.boolean().default(false),
  conversationsDir: z.string().default(""),
});

export type CacheWatchSettingsValues = z.infer<typeof cacheWatchSettingsSchema>;

export const cacheWatchSettings = defineSettings({
  id: "cache-watch",
  scope: "host",
  version: 1,
  schema: cacheWatchSettingsSchema,
});

export const getCacheSnapshotRpc = defineRpc({
  name: "cache.snapshot",
  input: z.object({
    agentId: z.string().min(1),
    forceRefresh: z.boolean().optional(),
    ttlMinutes: z
      .number()
      .int()
      .min(MIN_TTL_MINUTES)
      .max(MAX_TTL_MINUTES)
      .optional(),
  }),
  output: cacheSnapshotSchema,
});

export const getDiagnosticsRpc = defineRpc({
  name: "cache.diagnostics",
  input: z.object({}),
  output: z.object({
    defaultConversationsDir: z.string(),
    effectiveConversationsDir: z.string(),
    dirExists: z.boolean(),
    sqliteAvailable: z.boolean(),
    nodeVersion: z.string(),
  }),
});
