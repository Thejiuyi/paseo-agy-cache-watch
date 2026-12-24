import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { extractAgySessionId, isSafeSessionId } from "../shared/metrics";

const MAX_RESOLVED_CACHE = 128;
const resolvedSessionCache = new Map<string, string>();

function rememberSession(agentId: string, sessionId: string): void {
  if (resolvedSessionCache.has(agentId)) {
    resolvedSessionCache.delete(agentId);
  }
  resolvedSessionCache.set(agentId, sessionId);
  while (resolvedSessionCache.size > MAX_RESOLVED_CACHE) {
    const oldest = resolvedSessionCache.keys().next().value;
    if (oldest === undefined) break;
    resolvedSessionCache.delete(oldest);
  }
}

export function clearResolvedSession(agentId: string): void {
  resolvedSessionCache.delete(agentId);
}

/**
 * Strictly read-only fallback lookup inside `~/.paseo/agents/<workspace>/<agentId>.json`.
 * Never modifies files, never reads another agent's file, and never logs conversation text.
 */
function readSessionIdFromAgentFiles(agentId: string): string | null {
  if (!isSafeSessionId(agentId)) return null;

  const paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
  const agentsRoot = path.join(paseoHome, "agents");

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(agentsRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const targetFilename = `${agentId}.json`;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(agentsRoot, entry.name, targetFilename);
    try {
      if (!fs.existsSync(candidate)) continue;
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      const sessionId = extractAgySessionId(parsed);
      if (sessionId) return sessionId;
    } catch {
      // Ignore unreadable or malformed agent file and continue
    }
  }

  return null;
}

export async function resolveAgySessionId(
  agentId: string,
  paseo: PluginServerContext["paseo"] | null | undefined,
  options?: { forceRefresh?: boolean },
): Promise<string | null> {
  if (!isSafeSessionId(agentId)) return null;

  const cached = resolvedSessionCache.get(agentId);
  if (!options?.forceRefresh && cached) {
    rememberSession(agentId, cached);
    return cached;
  }

  if (paseo) {
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      const fromSdk = extractAgySessionId(refreshed?.agent);
      if (fromSdk) {
        rememberSession(agentId, fromSdk);
        return fromSdk;
      }
    } catch {
      // Fall back to strictly read-only agent JSON lookup
    }
  }

  const fromDisk = readSessionIdFromAgentFiles(agentId);
  if (fromDisk) {
    rememberSession(agentId, fromDisk);
    return fromDisk;
  }

  return null;
}
