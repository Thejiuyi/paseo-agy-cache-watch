import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CacheMessageCode,
  type CacheSnapshot,
  type RawPlannerTurn,
  analyzeSessionTurns,
  isSafeSessionId,
} from "../shared/metrics";
import { parseStepMetadataBlob } from "./protobuf";

const MAX_CACHE_ENTRIES = 32;
const BUSY_RETRY_DELAYS_MS = [120, 300] as const;
const SQLITE_OPEN_TIMEOUT_MS = 1000;
const STEP_TYPE_PLANNER_RESPONSE = 15;
const STEP_TYPE_CHECKPOINT = 23;

interface CachedSessionData {
  signature: string;
  turns: RawPlannerTurn[];
  checkpointStepIndices: number[];
  fallbackMtimeMs: number;
}

interface SqliteStatementLike {
  all(): unknown[];
}

interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface SqliteModuleLike {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => SqliteDatabaseLike;
}

interface StepRow {
  idx: number;
  step_type: number;
  status: number;
  metadata: Uint8Array | null;
}

let sqliteModPromise: Promise<SqliteModuleLike | null> | null = null;
const sessionCache = new Map<string, CachedSessionData>();
let cacheHits = 0;
let dbQueries = 0;

export function getDbCacheStats(): { entries: number; cacheHits: number; dbQueries: number } {
  return { entries: sessionCache.size, cacheHits, dbQueries };
}

export function clearDbReaderCache(): void {
  sessionCache.clear();
  cacheHits = 0;
  dbQueries = 0;
}

export function getDefaultConversationsDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
}

export function resolveConversationsDir(customDir?: string): string {
  const trimmed = (customDir ?? "").trim();
  if (!trimmed) {
    return getDefaultConversationsDir();
  }
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export async function loadNodeSqlite(): Promise<SqliteModuleLike | null> {
  if (!sqliteModPromise) {
    sqliteModPromise = (async () => {
      try {
        const mod = (await import("node:sqlite")) as unknown as Partial<SqliteModuleLike>;
        if (typeof mod.DatabaseSync === "function") {
          return mod as SqliteModuleLike;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return sqliteModPromise;
}

function statOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function rememberCache(dbPath: string, entry: CachedSessionData): void {
  if (sessionCache.has(dbPath)) {
    sessionCache.delete(dbPath);
  }
  sessionCache.set(dbPath, entry);
  while (sessionCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
}

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /busy|locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

function isMissingStepsTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such table:\s*steps/i.test(msg);
}

function buildEmptySnapshot(
  status: CacheSnapshot["status"],
  sessionId: string | null,
  messageCode: CacheMessageCode | null,
  message: string | null,
  checkedAtMs: number,
): CacheSnapshot {
  return {
    status,
    sessionId,
    latestTurn: null,
    summary: null,
    recentTurns: [],
    lastCallTimestampMs: null,
    lastCallTimestampSource: null,
    stale: false,
    messageCode,
    message,
    checkedAtMs,
  };
}

function buildReadySnapshot(
  sessionId: string,
  cached: CachedSessionData,
  ttlMinutes: number,
  checkedAtMs: number,
  stale: boolean,
  messageCode: CacheMessageCode | null,
  message: string | null,
): CacheSnapshot {
  if (cached.turns.length === 0) {
    return buildEmptySnapshot(
      "empty",
      sessionId,
      messageCode ?? "empty",
      message ?? "No model calls recorded in this session yet.",
      checkedAtMs,
    );
  }

  const analyzed = analyzeSessionTurns(
    cached.turns,
    cached.checkpointStepIndices,
    cached.fallbackMtimeMs,
    ttlMinutes,
  );

  return {
    status: "ready",
    sessionId,
    latestTurn: analyzed.latestTurn,
    summary: analyzed.summary,
    recentTurns: analyzed.recentTurns,
    lastCallTimestampMs: analyzed.lastCallTimestampMs,
    lastCallTimestampSource: analyzed.lastCallTimestampSource,
    stale,
    messageCode,
    message,
    checkedAtMs,
  };
}

function queryDbReadOnly(
  sqlite: SqliteModuleLike,
  dbPath: string,
): { turns: RawPlannerTurn[]; checkpointStepIndices: number[] } {
  const db = new sqlite.DatabaseSync(dbPath, {
    readOnly: true,
    timeout: SQLITE_OPEN_TIMEOUT_MS,
  });
  try {
    const stmt = db.prepare(
      "SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (15, 23) ORDER BY idx ASC",
    );
    const rows = stmt.all() as StepRow[];

    const turns: RawPlannerTurn[] = [];
    const checkpointStepIndices: number[] = [];

    for (const row of rows) {
      if (row.step_type === STEP_TYPE_CHECKPOINT) {
        checkpointStepIndices.push(Number(row.idx));
        continue;
      }
      if (row.step_type !== STEP_TYPE_PLANNER_RESPONSE) {
        continue;
      }
      const parsed = parseStepMetadataBlob(row.metadata);
      if (!parsed || !parsed.hasUsage) {
        continue;
      }
      const hasAnyTokens =
        parsed.inputTokens + parsed.cacheReadTokens > 0 || parsed.outputTokens > 0;
      if (!hasAnyTokens) {
        continue;
      }
      turns.push({
        stepIndex: Number(row.idx),
        modelId: parsed.modelId,
        inputTokens: parsed.inputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        outputTokens: parsed.outputTokens,
        createdAtMs: parsed.createdAtMs,
        completedAtMs: parsed.completedAtMs,
      });
    }

    return { turns, checkpointStepIndices };
  } finally {
    db.close();
  }
}

export async function readSessionCacheSnapshot(params: {
  sessionId: string;
  conversationsDir: string;
  ttlMinutes: number;
  forceRefresh?: boolean;
}): Promise<CacheSnapshot> {
  const checkedAtMs = Date.now();
  const { sessionId, conversationsDir, ttlMinutes, forceRefresh = false } = params;

  if (!isSafeSessionId(sessionId)) {
    return buildEmptySnapshot(
      "error",
      null,
      "invalid_session_id",
      "Invalid session ID format; skipped read.",
      checkedAtMs,
    );
  }

  const dbPath = path.join(conversationsDir, `${sessionId}.db`);
  const dbStat = statOrNull(dbPath);
  if (!dbStat || !dbStat.isFile()) {
    return buildEmptySnapshot(
      "not_found",
      sessionId,
      "not_found",
      "Session database not found yet; waiting for flush.",
      checkedAtMs,
    );
  }

  const walStat = statOrNull(`${dbPath}-wal`);
  const walSig = walStat ? `${walStat.mtimeMs}:${walStat.size}` : "no-wal";
  const signature = `${dbPath}|${dbStat.mtimeMs}:${dbStat.size}|${walSig}`;
  const fallbackMtimeMs = Math.max(dbStat.mtimeMs, walStat?.mtimeMs ?? 0);

  const cached = sessionCache.get(dbPath);
  if (!forceRefresh && cached && cached.signature === signature) {
    cacheHits += 1;
    rememberCache(dbPath, cached);
    return buildReadySnapshot(sessionId, cached, ttlMinutes, checkedAtMs, false, null, null);
  }

  const sqlite = await loadNodeSqlite();
  if (!sqlite) {
    if (cached) {
      return buildReadySnapshot(
        sessionId,
        cached,
        ttlMinutes,
        checkedAtMs,
        true,
        "sqlite_unavailable_stale",
        "Runtime lacks node:sqlite support; showing previous snapshot.",
      );
    }
    return buildEmptySnapshot(
      "error",
      sessionId,
      "sqlite_unavailable",
      "Runtime lacks built-in node:sqlite support.",
      checkedAtMs,
    );
  }

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      dbQueries += 1;
      const result = queryDbReadOnly(sqlite, dbPath);
      const entry: CachedSessionData = {
        signature,
        turns: result.turns,
        checkpointStepIndices: result.checkpointStepIndices,
        fallbackMtimeMs,
      };
      rememberCache(dbPath, entry);
      return buildReadySnapshot(sessionId, entry, ttlMinutes, checkedAtMs, false, null, null);
    } catch (err) {
      if (isMissingStepsTableError(err)) {
        const entry: CachedSessionData = {
          signature,
          turns: [],
          checkpointStepIndices: [],
          fallbackMtimeMs,
        };
        rememberCache(dbPath, entry);
        return buildEmptySnapshot(
          "empty",
          sessionId,
          "missing_steps_table",
          "Session database has no steps table yet; waiting for first model call.",
          checkedAtMs,
        );
      }
      lastError = err;
      if (isBusyError(err) && attempt < BUSY_RETRY_DELAYS_MS.length) {
        await delay(BUSY_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      break;
    }
  }

  if (cached) {
    const busy = isBusyError(lastError);
    return buildReadySnapshot(
      sessionId,
      cached,
      ttlMinutes,
      checkedAtMs,
      true,
      busy ? "busy_stale" : "read_error_stale",
      busy
        ? "Session database is busy; showing previous snapshot."
        : "Failed to read session database; showing previous snapshot.",
    );
  }

  if (isBusyError(lastError)) {
    return buildEmptySnapshot(
      "busy",
      sessionId,
      "busy",
      "Session database is busy; waiting to retry automatically.",
      checkedAtMs,
    );
  }

  const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
  return buildEmptySnapshot(
    "error",
    sessionId,
    "read_error",
    errMsg.slice(0, 80),
    checkedAtMs,
  );
}
