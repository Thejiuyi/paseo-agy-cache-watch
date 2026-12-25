import fs from "node:fs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type CacheWatchSettingsValues,
  cacheWatchSettings,
  getCacheSnapshotRpc,
  getDiagnosticsRpc,
} from "./shared/contracts";
import { DEFAULT_TTL_MINUTES } from "./shared/metrics";
import {
  getDefaultConversationsDir,
  loadNodeSqlite,
  readSessionCacheSnapshot,
  resolveConversationsDir,
} from "./server/db-reader";
import { resolveAgySessionId } from "./server/session-resolver";

const DEFAULT_SETTINGS: CacheWatchSettingsValues = {
  ttlMinutes: DEFAULT_TTL_MINUTES,
  compactPill: false,
  conversationsDir: "",
};

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(cacheWatchSettings);
  let currentSettings: CacheWatchSettingsValues = { ...DEFAULT_SETTINGS };

  void settings.read().then((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
    }
  }).catch(() => {
    // Keep defaults when settings are not yet initialized
  });

  const removeSettingsSub = settings.subscribe((next) => {
    if (next.status === "ready") {
      currentSettings = next.values;
    }
  });

  server.handle(getCacheSnapshotRpc, async (input, { paseo }) => {
    const sessionId = await resolveAgySessionId(input.agentId, paseo, {
      forceRefresh: input.forceRefresh,
    });
    if (!sessionId) {
      return {
        status: "no_session" as const,
        sessionId: null,
        latestTurn: null,
        summary: null,
        recentTurns: [],
        lastCallTimestampMs: null,
        lastCallTimestampSource: null,
        stale: false,
        messageCode: "no_session" as const,
        message: "This session is not linked to an Antigravity session ID yet.",
        checkedAtMs: Date.now(),
      };
    }

    const conversationsDir = resolveConversationsDir(currentSettings.conversationsDir);
    const ttlMinutes = input.ttlMinutes ?? currentSettings.ttlMinutes;

    return readSessionCacheSnapshot({
      sessionId,
      conversationsDir,
      ttlMinutes,
      forceRefresh: input.forceRefresh,
    });
  });

  server.handle(getDiagnosticsRpc, async () => {
    const defaultConversationsDir = getDefaultConversationsDir();
    const effectiveConversationsDir = resolveConversationsDir(currentSettings.conversationsDir);
    let dirExists = false;
    try {
      dirExists = fs.statSync(effectiveConversationsDir).isDirectory();
    } catch {
      dirExists = false;
    }
    const sqlite = await loadNodeSqlite();
    return {
      defaultConversationsDir,
      effectiveConversationsDir,
      dirExists,
      sqliteAvailable: sqlite !== null,
      nodeVersion: process.version,
    };
  });

  console.log(
    `[agy-cache-watch] Loaded (ttlMinutes=${currentSettings.ttlMinutes}, node=${process.version})`,
  );

  return () => {
    removeSettingsSub();
  };
}
