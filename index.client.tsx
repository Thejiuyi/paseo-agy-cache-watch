import type { PluginClientContext } from "@getpaseo/plugin/client";
import { createCacheWatchPill } from "./client/cache-pill";
import { messages } from "./client/messages";
import { CacheWatchSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const openCacheSettings = () => {
    if (typeof client.openSettings === "function") {
      client.openSettings("cache-watch");
    }
  };

  const removeSettings = client.addSettingsScreen({
    id: "cache-watch",
    title: messages.message("nav.settingsTitle"),
    icon: "Database",
    Component: CacheWatchSettingsScreen,
  });

  const removePill = client.addComposerPillItem({
    id: "agy-cache-watch",
    title: messages.message("nav.pillTitle"),
    Component: createCacheWatchPill(openCacheSettings),
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-cache-watch-settings",
    title: messages.message("nav.commandTitle"),
    icon: "Database",
    keywords: ["agy", "antigravity", "cache", "ttl", "hit rate", "缓存", "命中率"],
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
