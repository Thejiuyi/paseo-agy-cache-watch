import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(candidate)) {
        return {
          url: pathToFileURL(candidate).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});

const metrics = await import("../shared/metrics.ts");
const protobuf = await import("../server/protobuf.ts");
const dbReader = await import("../server/db-reader.ts");

function encodeVarint(num: number): number[] {
  const out: number[] = [];
  let n = Math.floor(num);
  while (n >= 0x80) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function encodeFieldVarint(fieldNum: number, value: number): number[] {
  return [...encodeVarint(fieldNum * 8 + 0), ...encodeVarint(value)];
}

function encodeFieldBytes(fieldNum: number, bytes: number[]): number[] {
  return [...encodeVarint(fieldNum * 8 + 2), ...encodeVarint(bytes.length), ...bytes];
}

function buildTimestampMsg(ms: number): number[] {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return [...encodeFieldVarint(1, seconds), ...encodeFieldVarint(2, nanos)];
}

function buildUsageMsg(params: {
  modelId: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}): number[] {
  const out: number[] = [];
  out.push(...encodeFieldVarint(1, params.modelId));
  out.push(...encodeFieldVarint(2, params.inputTokens));
  out.push(...encodeFieldVarint(3, params.outputTokens));
  if (params.cacheReadTokens > 0) {
    out.push(...encodeFieldVarint(5, params.cacheReadTokens));
  }
  // Include a synthetic text field (field 7) to ensure decoder ignores it safely
  out.push(...encodeFieldBytes(7, [0x73, 0x65, 0x63, 0x72, 0x65, 0x74]));
  return out;
}

function buildStepMetadataBlob(params: {
  createdAtMs?: number;
  completedAtMs?: number;
  modelId?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}): Uint8Array {
  const bytes: number[] = [];
  if (params.createdAtMs !== undefined) {
    bytes.push(...encodeFieldBytes(1, buildTimestampMsg(params.createdAtMs)));
  }
  if (params.completedAtMs !== undefined) {
    bytes.push(...encodeFieldBytes(8, buildTimestampMsg(params.completedAtMs)));
  }
  bytes.push(
    ...encodeFieldBytes(
      9,
      buildUsageMsg({
        modelId: params.modelId ?? 1537,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        cacheReadTokens: params.cacheReadTokens,
      }),
    ),
  );
  return Uint8Array.from(bytes);
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cache-watch-test-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("metrics: hit rate & warm hit rate", () => {
  it("computes hit rate using cacheRead / (input + cacheRead)", () => {
    assert.equal(metrics.computeHitRate(0, 0), 0);
    assert.equal(metrics.computeHitRate(0, 31717), 0);
    assert.ok(Math.abs(metrics.computeHitRate(49481, 2495) - 49481 / (49481 + 2495)) < 1e-12);
    assert.equal(metrics.computeHitRate(100, 0), 1);
  });

  it("handles single cold-start turn with warmHitRate = null", () => {
    const analyzed = metrics.analyzeSessionTurns(
      [
        {
          stepIndex: 1,
          modelId: 1537,
          inputTokens: 30000,
          cacheReadTokens: 0,
          outputTokens: 400,
          createdAtMs: 1_700_000_000_000,
          completedAtMs: 1_700_000_005_000,
        },
      ],
      [],
      null,
      15,
    );

    assert.equal(analyzed.summary?.totalTurns, 1);
    assert.equal(analyzed.summary?.overallHitRate, 0);
    assert.equal(analyzed.summary?.warmTurns, 0);
    assert.equal(analyzed.summary?.warmHitRate, null);
    assert.equal(analyzed.recentTurns.length, 1);
    assert.equal(analyzed.recentTurns[0]?.invalidation, "cold_start");
  });

  it("computes weighted warmHitRate excluding turn 0", () => {
    const analyzed = metrics.analyzeSessionTurns(
      [
        {
          stepIndex: 1,
          modelId: 1537,
          inputTokens: 20000,
          cacheReadTokens: 0,
          outputTokens: 100,
          createdAtMs: 1_000,
          completedAtMs: 2_000,
        },
        {
          stepIndex: 3,
          modelId: 1537,
          inputTokens: 5000,
          cacheReadTokens: 20000,
          outputTokens: 150,
          createdAtMs: 3_000,
          completedAtMs: 4_000,
        },
        {
          stepIndex: 5,
          modelId: 1537,
          inputTokens: 2000,
          cacheReadTokens: 25000,
          outputTokens: 200,
          createdAtMs: 5_000,
          completedAtMs: 6_000,
        },
      ],
      [],
      null,
      15,
    );

    assert.equal(analyzed.summary?.totalTurns, 3);
    assert.equal(analyzed.summary?.warmTurns, 2);
    assert.ok(
      Math.abs(analyzed.summary!.overallHitRate! - 45000 / (45000 + 27000)) < 1e-12,
    );
    assert.ok(
      Math.abs(analyzed.summary!.warmHitRate! - 45000 / (45000 + 7000)) < 1e-12,
    );
    // recentTurns ordered newest first
    assert.deepEqual(
      analyzed.recentTurns.map((t) => t.stepIndex),
      [5, 3, 1],
    );
  });
});

describe("metrics: TTL tri-state & pill formatting", () => {
  it("distinguishes warm, warning (ratio & <=2m), expired, and unknown", () => {
    const base = 1_700_000_000_000;

    // 15m window, 5m idle -> 10m remaining (66.7% > 30%, > 2m) => warm
    const warm = metrics.computeTtlEstimate(base, base + 5 * 60_000, 15);
    assert.equal(warm.state, "warm");
    assert.equal(warm.overdueMs, 0);

    // 15m window, 11m idle -> 4m remaining (26.7% <= 30%) => warning
    const warnRatio = metrics.computeTtlEstimate(base, base + 11 * 60_000, 15);
    assert.equal(warnRatio.state, "warning");

    // 5m window, 3m01s idle -> 1m59s remaining (39.7% > 30%, but <= 2m!) => warning
    const warnAbs = metrics.computeTtlEstimate(base, base + (3 * 60 + 1) * 1000, 5);
    assert.equal(warnAbs.state, "warning");

    // 30m window, 28m01s idle -> 1m59s remaining => warning
    const warn30 = metrics.computeTtlEstimate(base, base + (28 * 60 + 1) * 1000, 30);
    assert.equal(warn30.state, "warning");

    // 15m window, 18m idle -> 3m overdue => expired
    const expired = metrics.computeTtlEstimate(base, base + 18 * 60_000, 15);
    assert.equal(expired.state, "expired");
    assert.equal(expired.overdueMs, 3 * 60_000);

    // Unknown timestamp
    const unknown = metrics.computeTtlEstimate(null, base, 15);
    assert.equal(unknown.state, "unknown");
  });

  it("formats standard, compact, overdue, and empty pill labels in en and zh-CN", () => {
    const base = 1_700_000_000_000;
    const warm12 = metrics.computeTtlEstimate(base, base + (2 * 60 + 20) * 1000, 15);
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: warm12,
        compact: false,
        locale: "zh-CN",
      }),
      "缓存 95% · ~12m",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: warm12,
        compact: true,
        locale: "zh-CN",
      }),
      "95% · ~12m40s",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: warm12,
        compact: false,
        locale: "en",
      }),
      "Cache 95% · ~12m",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: warm12,
        compact: true,
        locale: "en",
      }),
      "95% · ~12m40s",
    );

    const expired3 = metrics.computeTtlEstimate(base, base + 18 * 60_000, 15);
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: expired3,
        compact: false,
        locale: "zh-CN",
      }),
      "缓存 95% · 超时 3m",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: expired3,
        compact: true,
        locale: "zh-CN",
      }),
      "95% · 超时3m",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: expired3,
        compact: false,
        locale: "en",
      }),
      "Cache 95% · 3m over",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "ready",
        hitRate: 0.952,
        ttl: expired3,
        compact: true,
        locale: "en",
      }),
      "95% · +3m",
    );

    const unknown = metrics.computeTtlEstimate(null, base, 15);
    assert.equal(
      metrics.formatPillLabel({
        status: "not_found",
        hitRate: null,
        ttl: unknown,
        compact: false,
        locale: "zh-CN",
      }),
      "缓存 --",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "not_found",
        hitRate: null,
        ttl: unknown,
        compact: false,
        locale: "en",
      }),
      "Cache --",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "busy",
        hitRate: null,
        ttl: unknown,
        compact: false,
        locale: "en",
      }),
      "Cache N/A",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "busy",
        hitRate: null,
        ttl: unknown,
        compact: true,
        locale: "en",
      }),
      "N/A",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "busy",
        hitRate: null,
        ttl: unknown,
        compact: false,
        locale: "zh-CN",
      }),
      "缓存 暂不可读",
    );
    assert.equal(
      metrics.formatPillLabel({
        status: "no_session",
        hitRate: null,
        ttl: unknown,
        compact: true,
        locale: "zh-CN",
      }),
      "--",
    );

    assert.equal(metrics.formatInvalidationLabel("cold_start", "en"), "Cold start");
    assert.equal(metrics.formatInvalidationLabel("cold_start", "zh-CN"), "首轮冷启");
    assert.equal(
      metrics.formatInvalidationLabel("ttl_expired", "en"),
      "Inferred · Likely TTL expired",
    );
    assert.equal(
      metrics.formatInvalidationLabel("compaction_reset", "zh-CN"),
      "推断 · 疑似压缩重置",
    );
    assert.equal(
      metrics.formatInvalidationLabel("prefix_changed", "en"),
      "Inferred · Prefix changed",
    );
  });

  it("validates custom TTL minutes input with errorCode", () => {
    assert.deepEqual(metrics.parseTtlMinutesInput("15"), { minutes: 15 });
    assert.deepEqual(metrics.parseTtlMinutesInput("20m"), { minutes: 20 });
    assert.deepEqual(metrics.parseTtlMinutesInput(" 30 分钟 "), { minutes: 30 });
    const emptyErr = metrics.parseTtlMinutesInput("");
    assert.ok("errorCode" in emptyErr && emptyErr.errorCode === "empty");
    const zeroErr = metrics.parseTtlMinutesInput("0");
    assert.ok("errorCode" in zeroErr && zeroErr.errorCode === "out_of_range");
    const highErr = metrics.parseTtlMinutesInput("241");
    assert.ok("errorCode" in highErr && highErr.errorCode === "out_of_range");
    const floatErr = metrics.parseTtlMinutesInput("12.5");
    assert.ok("errorCode" in floatErr && floatErr.errorCode === "invalid_format");
  });
});

describe("metrics: post-hoc invalidation inference", () => {
  const ttlMs = 15 * 60_000;

  it("labels cold start on first turn with 0 cache", () => {
    assert.equal(
      metrics.inferInvalidationReason({
        isFirstTurn: true,
        prev: null,
        curr: {
          stepIndex: 1,
          modelId: 1537,
          inputTokens: 10000,
          cacheReadTokens: 0,
          hitRate: 0,
          createdAtMs: 1000,
          completedAtMs: 2000,
        },
        hasCheckpointBetween: false,
        ttlMs,
      }),
      "cold_start",
    );
  });

  it("infers ttl_expired when idle gap >= TTL and cache drops", () => {
    assert.equal(
      metrics.inferInvalidationReason({
        isFirstTurn: false,
        prev: {
          stepIndex: 10,
          modelId: 1537,
          inputTokens: 2000,
          cacheReadTokens: 38000,
          hitRate: 0.95,
          createdAtMs: 1000,
          completedAtMs: 2000,
        },
        curr: {
          stepIndex: 12,
          modelId: 1537,
          inputTokens: 41000,
          cacheReadTokens: 0,
          hitRate: 0,
          createdAtMs: 2000 + 20 * 60_000,
          completedAtMs: 2000 + 20 * 60_000 + 1000,
        },
        hasCheckpointBetween: false,
        ttlMs,
      }),
      "ttl_expired",
    );
  });

  it("infers compaction_reset on checkpoint step or context shrink > 35%", () => {
    assert.equal(
      metrics.inferInvalidationReason({
        isFirstTurn: false,
        prev: {
          stepIndex: 10,
          modelId: 1537,
          inputTokens: 2000,
          cacheReadTokens: 380000,
          hitRate: 0.99,
          createdAtMs: 1000,
          completedAtMs: 2000,
        },
        curr: {
          stepIndex: 14,
          modelId: 1537,
          inputTokens: 31717,
          cacheReadTokens: 0,
          hitRate: 0,
          createdAtMs: 2000 + 60_000,
          completedAtMs: 2000 + 65_000,
        },
        hasCheckpointBetween: true,
        ttlMs,
      }),
      "compaction_reset",
    );
  });

  it("infers prefix_changed on short gap and non-shrinking context", () => {
    assert.equal(
      metrics.inferInvalidationReason({
        isFirstTurn: false,
        prev: {
          stepIndex: 10,
          modelId: 1537,
          inputTokens: 2000,
          cacheReadTokens: 40000,
          hitRate: 0.95,
          createdAtMs: 1000,
          completedAtMs: 2000,
        },
        curr: {
          stepIndex: 12,
          modelId: 1557,
          inputTokens: 43000,
          cacheReadTokens: 0,
          hitRate: 0,
          createdAtMs: 2000 + 15_000,
          completedAtMs: 2000 + 20_000,
        },
        hasCheckpointBetween: false,
        ttlMs,
      }),
      "prefix_changed",
    );
  });

  it("returns null on normal warm continuation", () => {
    assert.equal(
      metrics.inferInvalidationReason({
        isFirstTurn: false,
        prev: {
          stepIndex: 10,
          modelId: 1537,
          inputTokens: 3000,
          cacheReadTokens: 45000,
          hitRate: 0.9375,
          createdAtMs: 1000,
          completedAtMs: 2000,
        },
        curr: {
          stepIndex: 12,
          modelId: 1537,
          inputTokens: 2500,
          cacheReadTokens: 48000,
          hitRate: 48000 / 50500,
          createdAtMs: 2000 + 10_000,
          completedAtMs: 2000 + 15_000,
        },
        hasCheckpointBetween: false,
        ttlMs,
      }),
      null,
    );
  });
});

describe("metrics: session ID extraction & safety", () => {
  it("extracts sessionId from pluginProviderPersistence and plugin: JSON strings", () => {
    assert.equal(
      metrics.extractAgySessionId({
        persistence: {
          metadata: {
            pluginProviderPersistence: {
              version: 1,
              data: { sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
            },
          },
        },
      }),
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );

    assert.equal(
      metrics.extractAgySessionId({
        runtimeInfo: {
          sessionId:
            'plugin:{"version":1,"data":{"sessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}}',
        },
      }),
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );

    assert.equal(metrics.isSafeSessionId("../evil"), false);
    assert.equal(metrics.isSafeSessionId("a/b"), false);
    assert.equal(metrics.extractAgySessionId({ runtimeInfo: { sessionId: "../evil" } }), null);
  });
});

describe("server/protobuf: numeric metadata decoding", () => {
  it("decodes created_at, completed_at, and usage fields without reading text", () => {
    const createdMs = 1_798_105_105_800;
    const completedMs = 1_798_105_122_123;
    const blob = buildStepMetadataBlob({
      createdAtMs: createdMs,
      completedAtMs: completedMs,
      modelId: 1537,
      inputTokens: 2495,
      outputTokens: 117,
      cacheReadTokens: 49481,
    });
    const parsed = protobuf.parseStepMetadataBlob(blob);
    assert.ok(parsed);
    assert.equal(parsed.createdAtMs, createdMs);
    assert.equal(parsed.completedAtMs, completedMs);
    assert.equal(parsed.modelId, 1537);
    assert.equal(parsed.inputTokens, 2495);
    assert.equal(parsed.outputTokens, 117);
    assert.equal(parsed.cacheReadTokens, 49481);
    assert.equal(parsed.hasUsage, true);
  });

  it("safely returns null on empty, truncated, or garbage blobs", () => {
    assert.equal(protobuf.parseStepMetadataBlob(null), null);
    assert.equal(protobuf.parseStepMetadataBlob(new Uint8Array([])), null);
    assert.equal(protobuf.parseStepMetadataBlob(new Uint8Array([0xff, 0xff, 0xff])), null);
    assert.equal(protobuf.parseStepMetadataBlob(new Uint8Array([0x0a, 0x50, 0x01])), null);
  });
});

describe("server/db-reader: degradation & caching", () => {
  it("returns not_found for missing DB file", async () => {
    const dir = makeTempDir();
    const snap = await dbReader.readSessionCacheSnapshot({
      sessionId: "00000000-0000-0000-0000-000000000000",
      conversationsDir: dir,
      ttlMinutes: 15,
    });
    assert.equal(snap.status, "not_found");
    assert.equal(snap.messageCode, "not_found");
    assert.equal(snap.latestTurn, null);
  });

  it("returns empty for DB without steps table or empty steps table", async () => {
    const dir = makeTempDir();
    const noTableId = "11111111-1111-1111-1111-111111111111";
    const db1 = new DatabaseSync(path.join(dir, `${noTableId}.db`));
    db1.exec("CREATE TABLE other (id INTEGER PRIMARY KEY);");
    db1.close();

    const snap1 = await dbReader.readSessionCacheSnapshot({
      sessionId: noTableId,
      conversationsDir: dir,
      ttlMinutes: 15,
    });
    assert.equal(snap1.status, "empty");
    assert.equal(snap1.messageCode, "missing_steps_table");

    const emptyStepsId = "22222222-2222-2222-2222-222222222222";
    const db2 = new DatabaseSync(path.join(dir, `${emptyStepsId}.db`));
    db2.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);");
    db2.close();

    const snap2 = await dbReader.readSessionCacheSnapshot({
      sessionId: emptyStepsId,
      conversationsDir: dir,
      ttlMinutes: 15,
    });
    assert.equal(snap2.status, "empty");
    assert.equal(snap2.messageCode, "empty");
  });

  it("returns error cleanly for corrupt non-SQLite file", async () => {
    const dir = makeTempDir();
    const badId = "33333333-3333-3333-3333-333333333333";
    fs.writeFileSync(path.join(dir, `${badId}.db`), "not a sqlite database");

    const snap = await dbReader.readSessionCacheSnapshot({
      sessionId: badId,
      conversationsDir: dir,
      ttlMinutes: 15,
    });
    assert.equal(snap.status, "error");
    assert.equal(snap.messageCode, "read_error");
  });

  it("falls back to mtime when protobuf timestamps are absent and hits mtime+size cache", async () => {
    dbReader.clearDbReaderCache();
    const dir = makeTempDir();
    const sid = "44444444-4444-4444-4444-444444444444";
    const dbPath = path.join(dir, `${sid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);");
    const blob = buildStepMetadataBlob({
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 9000,
    });
    db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)").run(
      10,
      15,
      3,
      blob,
    );
    db.close();

    const snap1 = await dbReader.readSessionCacheSnapshot({
      sessionId: sid,
      conversationsDir: dir,
      ttlMinutes: 15,
    });
    assert.equal(snap1.status, "ready");
    assert.equal(snap1.lastCallTimestampSource, "mtime");
    assert.ok(snap1.lastCallTimestampMs !== null);
    assert.equal(snap1.latestTurn?.hitRate, 0.9);
    const statsAfterFirst = dbReader.getDbCacheStats();
    assert.equal(statsAfterFirst.dbQueries, 1);

    // Second call with unchanged mtime+size must hit cache without re-querying SQLite
    const snap2 = await dbReader.readSessionCacheSnapshot({
      sessionId: sid,
      conversationsDir: dir,
      ttlMinutes: 30,
    });
    assert.equal(snap2.status, "ready");
    const statsAfterSecond = dbReader.getDbCacheStats();
    assert.equal(statsAfterSecond.dbQueries, 1);
    assert.equal(statsAfterSecond.cacheHits, 1);
  });
});

describe("server/db-reader: WAL multi-turn fixture & zero-text boundary", () => {
  it("reads WAL multi-turn fixture strictly read-only with compaction detection and no conversation text", async () => {
    const dir = makeTempDir();
    const sid = "55555555-5555-5555-5555-555555555555";
    const dbPath = path.join(dir, `${sid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);");

    const insert = db.prepare(
      "INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)",
    );
    insert.run(
      10,
      15,
      3,
      buildStepMetadataBlob({
        createdAtMs: 1_798_100_000_000,
        completedAtMs: 1_798_100_005_000,
        inputTokens: 20000,
        outputTokens: 150,
        cacheReadTokens: 0,
      }),
    );
    insert.run(
      12,
      15,
      3,
      buildStepMetadataBlob({
        createdAtMs: 1_798_100_020_000,
        completedAtMs: 1_798_100_025_000,
        inputTokens: 3000,
        outputTokens: 200,
        cacheReadTokens: 20000,
      }),
    );
    insert.run(13, 23, 3, null);
    insert.run(
      15,
      15,
      3,
      buildStepMetadataBlob({
        createdAtMs: 1_798_100_060_000,
        completedAtMs: 1_798_100_065_000,
        inputTokens: 12000,
        outputTokens: 180,
        cacheReadTokens: 0,
      }),
    );
    insert.run(
      17,
      15,
      3,
      buildStepMetadataBlob({
        createdAtMs: 1_798_100_090_000,
        completedAtMs: 1_798_100_095_000,
        inputTokens: 1000,
        outputTokens: 120,
        cacheReadTokens: 12000,
      }),
    );
    db.close();

    const snap = await dbReader.readSessionCacheSnapshot({
      sessionId: sid,
      conversationsDir: dir,
      ttlMinutes: 15,
      forceRefresh: true,
    });

    assert.equal(snap.status, "ready");
    assert.equal(snap.messageCode, null);
    assert.equal(snap.lastCallTimestampSource, "db");
    assert.ok(snap.latestTurn);
    assert.equal(snap.latestTurn.stepIndex, 17);
    assert.equal(snap.latestTurn.cacheReadTokens, 12000);
    assert.equal(snap.latestTurn.inputTokens, 1000);
    assert.equal(snap.latestTurn.outputTokens, 120);
    assert.ok(Math.abs(snap.latestTurn.hitRate - 12000 / 13000) < 1e-9);

    const compactedTurn = snap.recentTurns[1];
    assert.ok(compactedTurn);
    assert.equal(compactedTurn.stepIndex, 15);
    assert.equal(compactedTurn.invalidation, "compaction_reset");

    assert.equal(snap.summary?.totalTurns, 4);
    assert.equal(snap.summary?.warmTurns, 3);

    // Ensure snapshot exposes no conversation text fields
    const allowedTopKeys = new Set([
      "status",
      "sessionId",
      "latestTurn",
      "summary",
      "recentTurns",
      "lastCallTimestampMs",
      "lastCallTimestampSource",
      "stale",
      "messageCode",
      "message",
      "checkedAtMs",
    ]);
    for (const k of Object.keys(snap)) {
      assert.ok(allowedTopKeys.has(k), `Unexpected snapshot key: ${k}`);
    }
  });
});

function flattenLocaleLeaves(
  obj: Record<string, unknown>,
  prefix = "",
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ck, cv] of flattenLocaleLeaves(v as Record<string, unknown>, key)) {
        out.set(ck, cv);
      }
    } else if (typeof v === "string") {
      out.set(key, v);
    } else {
      throw new Error(`Invalid locale value at ${key}`);
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)].map((m) => m[1]!))].sort();
}

describe("registry readiness & i18n integrity", () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  it("ships valid OVERVIEW.md and OVERVIEW.zh-CN.md without banned install commands", () => {
    const banned = [
      /paseo\s+plugin\s+(?:add|install)/i,
      /\bnpm\s+install\b/i,
      /\bnpm\s+i\b/i,
    ];
    for (const name of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
      const filePath = path.join(rootDir, name);
      assert.ok(fs.existsSync(filePath), `Missing ${name}`);
      const content = fs.readFileSync(filePath, "utf8").trim();
      assert.ok(content.length >= 100, `${name} is too short`);
      for (const re of banned) {
        assert.equal(re.test(content), false, `${name} must not match ${re}`);
      }
    }
  });

  it("keeps en and zh-CN locale catalogs in exact key and placeholder parity", () => {
    const enRaw = JSON.parse(
      fs.readFileSync(path.join(rootDir, "client/locales/en.json"), "utf8"),
    ) as Record<string, unknown>;
    const zhRaw = JSON.parse(
      fs.readFileSync(path.join(rootDir, "client/locales/zh-CN.json"), "utf8"),
    ) as Record<string, unknown>;
    const enLeaves = flattenLocaleLeaves(enRaw);
    const zhLeaves = flattenLocaleLeaves(zhRaw);

    assert.deepEqual([...enLeaves.keys()].sort(), [...zhLeaves.keys()].sort());
    for (const [key, enVal] of enLeaves.entries()) {
      const zhVal = zhLeaves.get(key)!;
      assert.ok(enVal.trim().length > 0, `Empty en value for ${key}`);
      assert.ok(zhVal.trim().length > 0, `Empty zh-CN value for ${key}`);
      assert.deepEqual(
        extractPlaceholders(zhVal),
        extractPlaceholders(enVal),
        `Placeholder mismatch for ${key}`,
      );
    }
  });

  it("has valid manifest metadata, PNG icon, and localized media assets", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(rootDir, "paseo-plugin.json"), "utf8"),
    ) as {
      id: string;
      name: string;
      description: string;
      icon?: string;
      media?: string[];
      requirements?: { paseo?: string };
      translations?: Record<string, { name?: string; description?: string; media?: string[] }>;
    };
    assert.equal(manifest.id, "paseo-agy-cache-watch");
    assert.ok(manifest.name.trim().length > 0);
    assert.ok(manifest.description.trim().length > 0);
    assert.ok(manifest.requirements?.paseo);
    assert.ok(manifest.translations?.["zh-CN"]?.name?.trim());
    assert.ok(manifest.translations?.["zh-CN"]?.description?.trim());
    assert.ok(manifest.icon);
    const iconPath = path.join(rootDir, manifest.icon);
    assert.ok(fs.existsSync(iconPath), `Missing icon at ${iconPath}`);
    const header = fs.readFileSync(iconPath).subarray(0, 8);
    assert.equal(header.toString("hex"), "89504e470d0a1a0a");

    assert.ok(Array.isArray(manifest.media) && manifest.media.length >= 1, "Missing default media");
    assert.ok(
      Array.isArray(manifest.translations?.["zh-CN"]?.media) &&
        manifest.translations["zh-CN"].media.length >= 1,
      "Missing zh-CN media",
    );
    for (const rel of [...manifest.media, ...manifest.translations["zh-CN"].media]) {
      const mediaPath = path.resolve(rootDir, rel);
      assert.ok(mediaPath.startsWith(rootDir + path.sep), `Media escapes root: ${rel}`);
      assert.ok(fs.existsSync(mediaPath), `Missing media asset: ${rel}`);
      const sig = fs.readFileSync(mediaPath).subarray(0, 8).toString("hex");
      assert.equal(sig, "89504e470d0a1a0a", `Invalid PNG header for ${rel}`);
    }
  });

  it("enforces client/server runtime import boundaries and React Native primitives", () => {
    const clientFiles = [
      "index.client.tsx",
      ...fs
        .readdirSync(path.join(rootDir, "client"))
        .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"))
        .map((f) => path.join("client", f)),
    ];
    for (const rel of clientFiles) {
      const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
      assert.equal(/["']node:/.test(content), false, `${rel} must not import node: modules`);
      assert.equal(/\.\.\/server\//.test(content), false, `${rel} must not import server/`);
      assert.equal(
        /<(?:div|span|button|input)\b/.test(content),
        false,
        `${rel} must not use HTML primitives`,
      );
    }

    const serverFiles = [
      "index.server.ts",
      ...fs
        .readdirSync(path.join(rootDir, "server"))
        .filter((f) => f.endsWith(".ts"))
        .map((f) => path.join("server", f)),
    ];
    for (const rel of serverFiles) {
      const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
      assert.equal(
        /from\s+["'](?:react|react-native)["']/.test(content),
        false,
        `${rel} must not import React or React Native`,
      );
      assert.equal(/\.\.\/client\//.test(content), false, `${rel} must not import client/`);
    }
  });
});
