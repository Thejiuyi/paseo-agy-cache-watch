import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createCacheWatchPill } from "./client/cache-pill";
import { CacheWatchSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const openCacheSettings = () => {
    if (typeof client.openSettings === "function") {
      client.openSettings("cache-watch");
    }
  };

  const removeSettings = client.addSettingsScreen({
    id: "cache-watch",
    title: "AGY 缓存监控",
    icon: "Database",
    Component: CacheWatchSettingsScreen,
  });

  const removePill = client.addComposerPillItem({
    id: "agy-cache-watch",
    title: "AGY 缓存监控",
    Component: createCacheWatchPill(openCacheSettings),
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-cache-watch-settings",
    title: "打开 AGY 缓存监控设置",
    icon: "Database",
    keywords: ["agy", "antigravity", "cache", "ttl", "缓存", "命中率"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("cache-watch");
    },
  });

  return () => {
    removeSettings();
    removePill();
    removeCommand();
  };
}
