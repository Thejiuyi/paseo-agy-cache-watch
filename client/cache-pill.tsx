import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  Loading,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type CacheWatchSettingsValues,
  cacheWatchSettings,
  getCacheSnapshotRpc,
} from "../shared/contracts";
import {
  type CacheSnapshot,
  DEFAULT_TTL_MINUTES,
  type InvalidationCode,
  MAX_TTL_MINUTES,
  MIN_TTL_MINUTES,
  TTL_PRESET_MINUTES,
  type TtlEstimate,
  type TtlState,
  computeTtlEstimate,
  formatDurationClock,
  formatInvalidationLabel,
  formatPercent,
  formatPillLabel,
  formatTokensShort,
  parseTtlMinutesInput,
} from "../shared/metrics";
import { messages } from "./messages";

const DEFAULT_SETTINGS: CacheWatchSettingsValues = {
  ttlMinutes: DEFAULT_TTL_MINUTES,
  compactPill: false,
  conversationsDir: "",
};

const TABULAR = ["tabular-nums"] as ("tabular-nums")[];

function resolveTtlColor(
  state: TtlState,
  colors: PluginComposerPillItemProps["theme"]["colors"],
): string {
  switch (state) {
    case "warm":
      return colors.statusSuccess;
    case "warning":
      return colors.statusWarning;
    case "expired":
      return colors.statusDanger;
    default:
      return colors.foregroundMuted;
  }
}

type TranslateFn = ReturnType<typeof useTranslation<typeof messages>>["t"];

function resolveTtlStateText(state: TtlState, t: TranslateFn): string {
  switch (state) {
    case "warm":
      return t("ttlState.warm");
    case "warning":
      return t("ttlState.warning");
    case "expired":
      return t("ttlState.expired");
    default:
      return t("ttlState.unknown");
  }
}

function resolveSnapshotMessage(
  snapshot: CacheSnapshot | undefined,
  t: TranslateFn,
): string | null {
  if (!snapshot) return null;
  if (snapshot.messageCode === "read_error") {
    return t("statusMessage.read_error", { detail: snapshot.message ?? "" });
  }
  if (snapshot.messageCode) {
    return t(`statusMessage.${snapshot.messageCode}`);
  }
  return snapshot.message;
}

function resolveInvalidationColor(
  code: InvalidationCode,
  colors: PluginComposerPillItemProps["theme"]["colors"],
): string {
  switch (code) {
    case "ttl_expired":
      return colors.statusDanger;
    case "compaction_reset":
    case "prefix_changed":
      return colors.statusWarning;
    default:
      return colors.foregroundMuted;
  }
}

function formatClockTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "--:--:--";
  try {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  } catch {
    return "--:--:--";
  }
}

function buildPillTooltip(params: {
  snapshot: CacheSnapshot | undefined;
  ttl: TtlEstimate;
  ttlMinutes: number;
  t: TranslateFn;
}): string {
  const { snapshot, ttl, ttlMinutes, t } = params;
  if (!snapshot) return t("tooltip.loading");
  if (!snapshot.latestTurn) {
    return resolveSnapshotMessage(snapshot, t) ?? t("tooltip.emptyFallback");
  }
  const hit = formatPercent(snapshot.latestTurn.hitRate, 1);
  const parts = [t("tooltip.hitRate", { hit })];
  if (ttl.idleMs !== null) {
    const src = snapshot.lastCallTimestampSource === "mtime" ? " (mtime)" : "";
    parts.push(
      t("tooltip.idle", {
        duration: formatDurationClock(ttl.idleMs, { includeSecondsAlways: true }),
        source: src,
      }),
    );
  }
  if (ttl.state === "expired") {
    parts.push(
      t("tooltip.overdue", {
        duration: formatDurationClock(ttl.overdueMs, { includeSecondsAlways: true }),
        minutes: ttlMinutes,
      }),
    );
  } else if (ttl.state === "warm" || ttl.state === "warning") {
    parts.push(
      t("tooltip.remaining", {
        duration: formatDurationClock(ttl.remainingMs ?? 0, { includeSecondsAlways: true }),
        minutes: ttlMinutes,
      }),
    );
  }
  if (snapshot.stale) {
    parts.push(t("tooltip.stale"));
  }
  return parts.join(" · ");
}

function makeStatusDotIcon(color: string) {
  function StatusDotIcon({ size }: { size?: number; color?: string }) {
    const dotSize = Math.max(6, Math.min(8, Math.round((size ?? 14) * 0.55)));
    return (
      <View
        style={{
          width: dotSize,
          height: dotSize,
          borderRadius: 999,
          backgroundColor: color,
        }}
      />
    );
  }
  return StatusDotIcon;
}

function useSnapshotQueryKey(agentId: string | undefined, conversationsDir: string, ttlMinutes: number) {
  return useMemo(
    () => ["paseo-agy-cache-watch", "snapshot", agentId ?? "", conversationsDir, ttlMinutes] as const,
    [agentId, conversationsDir, ttlMinutes],
  );
}

function createCacheWatchPopover(onOpenSettings?: () => void) {
  return function CacheWatchPopover({
    agentId,
    theme,
    layout,
    close,
  }: PluginComposerPillPopoverProps) {
    const toast = useToast();
    const { t, locale } = useTranslation(messages);
    const queryClient = useQueryClient();
    const settings = useSettings(cacheWatchSettings);
    const settingsValues = settings.status === "ready" ? settings.values : DEFAULT_SETTINGS;
    const fetchSnapshot = useRpc(getCacheSnapshotRpc);
    const agent = useAgent(agentId ?? "", (a) => ({
      provider: a.provider,
      status: a.status,
      lastActivityAt: a.lastActivityAt,
    }));

    const queryKey = useSnapshotQueryKey(
      agentId,
      settingsValues.conversationsDir,
      settingsValues.ttlMinutes,
    );

    const query = useQuery({
      queryKey,
      enabled: Boolean(agentId),
      queryFn: () =>
        fetchSnapshot({
          agentId: agentId!,
          ttlMinutes: settingsValues.ttlMinutes,
        }),
      placeholderData: (prev) => prev,
      refetchInterval: agent?.status === "running" ? 4_000 : 15_000,
    });

    const snapshot = query.data;
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [isManualRefreshing, setIsManualRefreshing] = useState(false);
    const [customTtlInput, setCustomTtlInput] = useState(() => String(settingsValues.ttlMinutes));
    const [customTtlError, setCustomTtlError] = useState<string | null>(null);

    useEffect(() => {
      setCustomTtlInput(String(settingsValues.ttlMinutes));
      setCustomTtlError(null);
    }, [settingsValues.ttlMinutes]);

    const lastCallTs = snapshot?.lastCallTimestampMs ?? null;
    useEffect(() => {
      if (lastCallTs === null) return;
      setNowMs(Date.now());
      const timer = setInterval(() => {
        setNowMs(Date.now());
      }, 1000);
      return () => clearInterval(timer);
    }, [lastCallTs]);

    const ttl = useMemo(
      () => computeTtlEstimate(lastCallTs, nowMs, settingsValues.ttlMinutes),
      [lastCallTs, nowMs, settingsValues.ttlMinutes],
    );

    const ttlColor = resolveTtlColor(ttl.state, theme.colors);
    const ttlStateText = resolveTtlStateText(ttl.state, t);
    const resolvedMessage = resolveSnapshotMessage(snapshot, t);

    const handleManualRefresh = useCallback(async () => {
      if (!agentId || isManualRefreshing) return;
      setIsManualRefreshing(true);
      try {
        const next = await fetchSnapshot({
          agentId,
          forceRefresh: true,
          ttlMinutes: settingsValues.ttlMinutes,
        });
        queryClient.setQueryData(queryKey, next);
        setNowMs(Date.now());
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setIsManualRefreshing(false);
      }
    }, [agentId, isManualRefreshing, fetchSnapshot, settingsValues.ttlMinutes, queryClient, queryKey, toast]);

    const handleSaveTtlMinutes = useCallback(
      async (nextMinutes: number) => {
        if (settings.status !== "ready") return;
        const ok = await settings.save(
          { ...settings.values, ttlMinutes: nextMinutes },
          settings.revision,
        );
        if (ok) {
          toast.show(t("popover.toastTtlSaved", { minutes: nextMinutes }), { variant: "success" });
        }
      },
      [settings, toast, t],
    );

    const handleApplyCustomTtl = useCallback(async () => {
      const parsed = parseTtlMinutesInput(customTtlInput);
      if ("errorCode" in parsed) {
        setCustomTtlError(
          t(`ttlError.${parsed.errorCode}`, {
            min: MIN_TTL_MINUTES,
            max: MAX_TTL_MINUTES,
          }),
        );
        return;
      }
      setCustomTtlError(null);
      await handleSaveTtlMinutes(parsed.minutes);
    }, [customTtlInput, handleSaveTtlMinutes, t]);

    const fontSm = theme.fontSize?.sm ?? 12;
    const fontBase = theme.fontSize?.base ?? 14;
    const fontLg = theme.fontSize?.lg ?? 16;

    const styles = useMemo(
      () => ({
        root: {
          flex: 1,
          minHeight: 0,
          backgroundColor: theme.colors.surface0,
        },
        header: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        },
        headerTitleRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
          flexShrink: 1,
        },
        headerTitle: {
          color: theme.colors.foreground,
          fontSize: fontBase,
          fontWeight: "600" as const,
        },
        headerActions: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 4,
        },
        iconBtn: {
          width: 28,
          height: 28,
          borderRadius: 6,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        scrollContent: {
          padding: 12,
          gap: 10,
        },
        card: {
          backgroundColor: theme.colors.surface1,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: layout.compact ? 10 : 12,
          gap: 8,
        },
        banner: (color: string) => ({
          backgroundColor: theme.colors.surface1,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: color,
          paddingHorizontal: 10,
          paddingVertical: 8,
        }),
        bannerText: (color: string) => ({
          color,
          fontSize: fontSm,
          lineHeight: fontSm + 5,
        }),
        cardHeader: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 8,
        },
        cardTitle: {
          color: theme.colors.foreground,
          fontSize: fontSm + 1,
          fontWeight: "600" as const,
        },
        badge: (borderColor: string) => ({
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 999,
          borderWidth: 1,
          borderColor,
          backgroundColor: theme.colors.surface2,
        }),
        badgeText: (color: string) => ({
          color,
          fontSize: 10,
          fontWeight: "600" as const,
        }),
        twoCol: {
          flexDirection: "row" as const,
          gap: 8,
        },
        statBox: {
          flex: 1,
          minWidth: 0,
          backgroundColor: theme.colors.surface2,
          borderRadius: 8,
          paddingHorizontal: 9,
          paddingVertical: 7,
          gap: 2,
        },
        statLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
        },
        statValue: (color: string, large = false) => ({
          color,
          fontSize: large ? fontLg : fontBase,
          fontWeight: "700" as const,
          fontVariant: TABULAR,
        }),
        statSub: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          fontVariant: TABULAR,
        },
        barTrack: {
          height: 6,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          overflow: "hidden" as const,
        },
        barFill: (ratio: number, color: string) => ({
          height: "100%" as const,
          width: `${Math.max(0, Math.min(100, Math.round(ratio * 100)))}%` as `${number}%`,
          borderRadius: 999,
          backgroundColor: color,
        }),
        footnote: {
          color: theme.colors.foregroundMuted,
          fontSize: 10,
          lineHeight: 14,
        },
        ttlRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          flexWrap: "wrap" as const,
          gap: 6,
          paddingTop: 2,
        },
        chipsRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 5,
        },
        chip: (selected: boolean, disabled: boolean) => ({
          paddingHorizontal: 9,
          paddingVertical: 4,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
          opacity: disabled ? 0.5 : 1,
        }),
        chipText: (selected: boolean) => ({
          color: selected ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600" as const,
          fontVariant: TABULAR,
        }),
        customRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
        },
        customInput: {
          width: 78,
          height: 28,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          color: theme.colors.foreground,
          fontSize: 12,
          paddingHorizontal: 8,
          paddingVertical: 0,
        },
        applyBtn: (disabled: boolean) => ({
          height: 28,
          paddingHorizontal: 10,
          borderRadius: 6,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          backgroundColor: theme.colors.accent,
          opacity: disabled ? 0.5 : 1,
        }),
        applyBtnText: {
          color: theme.colors.accentForeground,
          fontSize: 11,
          fontWeight: "600" as const,
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: 11,
        },
        turnRow: (isLast: boolean) => ({
          paddingVertical: 6,
          borderBottomWidth: isLast ? 0 : 1,
          borderBottomColor: theme.colors.border,
          gap: 3,
        }),
        turnTop: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 6,
        },
        turnMetaLeft: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 6,
          flexShrink: 1,
        },
        turnTime: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "600" as const,
          fontVariant: TABULAR,
        },
        turnHit: {
          color: theme.colors.foreground,
          fontSize: 11,
          fontWeight: "700" as const,
          fontVariant: TABULAR,
        },
        turnSub: {
          color: theme.colors.foregroundMuted,
          fontSize: 11,
          fontVariant: TABULAR,
        },
        emptyWrap: {
          paddingVertical: 18,
          alignItems: "center" as const,
          gap: 6,
        },
        emptyTitle: {
          color: theme.colors.foreground,
          fontSize: fontBase,
          fontWeight: "600" as const,
        },
        emptyBody: {
          color: theme.colors.foregroundMuted,
          fontSize: fontSm,
          textAlign: "center" as const,
          lineHeight: fontSm + 6,
        },
      }),
      [theme, layout.compact, fontSm, fontBase, fontLg],
    );

    const latest = snapshot?.latestTurn ?? null;
    const summary = snapshot?.summary ?? null;
    const recentTurns = snapshot?.recentTurns ?? [];

    return (
      <View style={styles.root}>
        <View style={styles.header}>
          <View style={styles.headerTitleRow}>
            <Icon name="Database" size={15} color={ttlColor} />
            <Text style={styles.headerTitle}>{t("popover.headerTitle")}</Text>
          </View>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("popover.refreshLabel")}
              disabled={isManualRefreshing || !agentId}
              onPress={() => void handleManualRefresh()}
              style={styles.iconBtn}
            >
              <Icon
                name="RefreshCw"
                size={14}
                color={
                  isManualRefreshing ? theme.colors.foregroundMuted : theme.colors.foreground
                }
              />
            </Pressable>
            {onOpenSettings ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("popover.openSettingsLabel")}
                onPress={() => {
                  close();
                  onOpenSettings();
                }}
                style={styles.iconBtn}
              >
                <Icon name="Settings" size={14} color={theme.colors.foreground} />
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("popover.closeLabel")}
              onPress={close}
              style={styles.iconBtn}
            >
              <Icon name="X" size={14} color={theme.colors.foreground} />
            </Pressable>
          </View>
        </View>

        <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.scrollContent}>
          {query.isLoading && !snapshot ? (
            <Loading />
          ) : null}

          {query.isError ? (
            <View style={styles.banner(theme.colors.statusDanger)}>
              <Text style={styles.bannerText(theme.colors.statusDanger)}>
                {t("popover.loadError", {
                  error: query.error instanceof Error ? query.error.message : String(query.error),
                })}
              </Text>
            </View>
          ) : null}

          {snapshot && resolvedMessage && (snapshot.stale || snapshot.status === "busy" || snapshot.status === "error") ? (
            <View
              style={styles.banner(
                snapshot.status === "error"
                  ? theme.colors.statusDanger
                  : theme.colors.statusWarning,
              )}
            >
              <Text
                style={styles.bannerText(
                  snapshot.status === "error"
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning,
                )}
              >
                {resolvedMessage}
              </Text>
            </View>
          ) : null}

          {!query.isLoading &&
          snapshot &&
          (snapshot.status === "no_session" ||
            snapshot.status === "not_found" ||
            snapshot.status === "empty") ? (
            <View style={styles.card}>
              <View style={styles.emptyWrap}>
                <Text style={styles.emptyTitle}>{t("popover.emptyTitle")}</Text>
                <Text style={styles.emptyBody}>
                  {resolvedMessage ?? t("popover.emptyBody")}
                </Text>
              </View>
            </View>
          ) : null}

          {/* Card 1: Idle duration & local estimated TTL */}
          {snapshot && latest ? (
            <View style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.cardTitle}>{t("popover.keepaliveTitle")}</Text>
                <View style={styles.badge(ttlColor)}>
                  <Text style={styles.badgeText(ttlColor)}>
                    {t("popover.estimateBadge", { state: ttlStateText })}
                  </Text>
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>
                    {snapshot.lastCallTimestampSource === "mtime"
                      ? t("popover.idleLabelMtime")
                      : t("popover.idleLabelDb")}
                  </Text>
                  <Text style={styles.statValue(theme.colors.foreground, true)}>
                    {ttl.idleMs !== null
                      ? formatDurationClock(ttl.idleMs, { includeSecondsAlways: true })
                      : "--"}
                  </Text>
                  <Text style={styles.statSub}>
                    {t("popover.lastCallAt", {
                      time: formatClockTime(snapshot.lastCallTimestampMs),
                    })}
                  </Text>
                </View>

                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>
                    {ttl.state === "expired"
                      ? t("popover.overdueTitle")
                      : t("popover.remainingTitle")}
                  </Text>
                  <Text style={styles.statValue(ttlColor, true)}>
                    {ttl.state === "expired"
                      ? t("popover.overdueValue", {
                          duration: formatDurationClock(ttl.overdueMs, { includeSecondsAlways: true }),
                        })
                      : ttl.state === "warm" || ttl.state === "warning"
                        ? `~${formatDurationClock(ttl.remainingMs ?? 0, { includeSecondsAlways: true })}`
                        : "--"}
                  </Text>
                  <Text style={styles.statSub}>
                    {t("popover.refWindow", { minutes: settingsValues.ttlMinutes })}
                  </Text>
                </View>
              </View>

              <View style={styles.barTrack}>
                <View
                  style={styles.barFill(
                    ttl.state === "expired" ? 1 : ttl.remainingRatio,
                    ttlColor,
                  )}
                />
              </View>

              <Text style={styles.footnote}>
                {t("popover.ttlFootnote")}
              </Text>

              <View style={styles.ttlRow}>
                <View style={styles.chipsRow}>
                  {TTL_PRESET_MINUTES.map((preset) => {
                    const selected = settingsValues.ttlMinutes === preset;
                    const disabled = settings.status !== "ready" || settings.saving;
                    return (
                      <Pressable
                        key={preset}
                        accessibilityRole="button"
                        accessibilityLabel={t("popover.presetTtlLabel", { minutes: preset })}
                        disabled={disabled}
                        onPress={() => void handleSaveTtlMinutes(preset)}
                        style={styles.chip(selected, disabled)}
                      >
                        <Text style={styles.chipText(selected)}>{preset}m</Text>
                      </Pressable>
                    );
                  })}
                </View>

                <View style={styles.customRow}>
                  <TextInput
                    accessibilityLabel={t("popover.customTtlInputLabel")}
                    keyboardType="number-pad"
                    editable={settings.status === "ready" && !settings.saving}
                    value={customTtlInput}
                    onChangeText={(text) => {
                      setCustomTtlInput(text);
                      if (customTtlError) setCustomTtlError(null);
                    }}
                    placeholder={t("popover.minutesPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={styles.customInput}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("popover.applyCustomTtlLabel")}
                    disabled={settings.status !== "ready" || settings.saving}
                    onPress={() => void handleApplyCustomTtl()}
                    style={styles.applyBtn(settings.status !== "ready" || settings.saving)}
                  >
                    <Text style={styles.applyBtnText}>{t("popover.apply")}</Text>
                  </Pressable>
                </View>
              </View>

              {customTtlError ? <Text style={styles.errorText}>{customTtlError}</Text> : null}
            </View>
          ) : null}

          {/* Card 2: Latest request (Real read) */}
          {latest ? (
            <View style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.cardTitle}>{t("popover.latestTitle")}</Text>
                <View style={styles.badge(theme.colors.border)}>
                  <Text style={styles.badgeText(theme.colors.foregroundMuted)}>
                    {t("popover.realReadBadge")}
                  </Text>
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.cacheReadLabel")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatTokensShort(latest.cacheReadTokens)}
                  </Text>
                  <Text style={styles.statSub}>
                    {latest.cacheReadTokens.toLocaleString("en-US")}
                  </Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.uncachedInputLabel")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatTokensShort(latest.inputTokens)}
                  </Text>
                  <Text style={styles.statSub}>
                    {latest.inputTokens.toLocaleString("en-US")}
                  </Text>
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.outputLabel")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatTokensShort(latest.outputTokens)}
                  </Text>
                  <Text style={styles.statSub}>
                    {latest.outputTokens.toLocaleString("en-US")}
                  </Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.hitRateLabel")}</Text>
                  <Text style={styles.statValue(theme.colors.accent)}>
                    {formatPercent(latest.hitRate, 1)}
                  </Text>
                  <Text style={styles.statSub}>
                    step #{latest.stepIndex}
                  </Text>
                </View>
              </View>

              <Text style={[styles.footnote, { textAlign: "right" }]}>
                {t("popover.formulaFootnote")}
              </Text>
            </View>
          ) : null}

          {/* Card 3: Session summary (Real read) */}
          {summary ? (
            <View style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.cardTitle}>{t("popover.summaryTitle")}</Text>
                <View style={styles.badge(theme.colors.border)}>
                  <Text style={styles.badgeText(theme.colors.foregroundMuted)}>
                    {t("popover.summaryBadge", { turns: summary.totalTurns })}
                  </Text>
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.totalCacheRead")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatTokensShort(summary.totalCacheReadTokens)}
                  </Text>
                  <Text style={styles.statSub}>
                    {summary.totalCacheReadTokens.toLocaleString("en-US")}
                  </Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.totalNewInput")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatTokensShort(summary.totalInputTokens)}
                  </Text>
                  <Text style={styles.statSub}>
                    {summary.totalInputTokens.toLocaleString("en-US")}
                  </Text>
                </View>
              </View>

              <View style={styles.twoCol}>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.overallHitRate")}</Text>
                  <Text style={styles.statValue(theme.colors.foreground)}>
                    {formatPercent(summary.overallHitRate, 1)}
                  </Text>
                  <Text style={styles.statSub}>{t("popover.includesColdStart")}</Text>
                </View>
                <View style={styles.statBox}>
                  <Text style={styles.statLabel}>{t("popover.warmHitRate")}</Text>
                  <Text style={styles.statValue(theme.colors.accent)}>
                    {formatPercent(summary.warmHitRate, 1)}
                  </Text>
                  <Text style={styles.statSub}>
                    {summary.warmTurns > 0
                      ? t("popover.warmTurnsCount", { turns: summary.warmTurns })
                      : t("popover.needsTwoTurns")}
                  </Text>
                </View>
              </View>
            </View>
          ) : null}

          {/* Card 4: Recent turns trend */}
          {recentTurns.length > 0 ? (
            <View style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={styles.cardTitle}>
                  {t("popover.recentTitle", { count: recentTurns.length })}
                </Text>
                <Text style={styles.footnote}>{t("popover.recentFootnote")}</Text>
              </View>

              <View>
                {recentTurns.map((turn, idx) => {
                  const invLabel = formatInvalidationLabel(turn.invalidation, locale);
                  const invColor = turn.invalidation
                    ? resolveInvalidationColor(turn.invalidation, theme.colors)
                    : theme.colors.foregroundMuted;
                  return (
                    <View
                      key={turn.stepIndex}
                      style={styles.turnRow(idx === recentTurns.length - 1)}
                    >
                      <View style={styles.turnTop}>
                        <View style={styles.turnMetaLeft}>
                          <Text style={styles.turnTime}>
                            {formatClockTime(turn.timestampMs)}
                            {turn.timestampSource === "mtime" ? " (mtime)" : ""}
                          </Text>
                          <Text style={styles.turnHit}>
                            {t("popover.turnHit", { pct: Math.round(turn.hitRate * 100) })}
                          </Text>
                        </View>
                        {invLabel ? (
                          <View style={styles.badge(invColor)}>
                            <Text style={styles.badgeText(invColor)}>{invLabel}</Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.turnSub}>
                        {t("popover.turnStats", {
                          cache: formatTokensShort(turn.cacheReadTokens),
                          input: formatTokensShort(turn.inputTokens),
                          output: formatTokensShort(turn.outputTokens),
                        })}
                        {turn.gapFromPrevMs !== null && turn.gapFromPrevMs >= 60_000
                          ? ` · ${t("popover.turnGap", {
                              duration: formatDurationClock(turn.gapFromPrevMs),
                            })}`
                          : ""}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}
        </ScrollView>
      </View>
    );
  };
}

export function createCacheWatchPill(onOpenSettings?: () => void) {
  const PopoverContent = createCacheWatchPopover(onOpenSettings);

  return function CacheWatchPill({
    agentId,
    theme,
    openPopover,
  }: PluginComposerPillItemProps) {
    const agent = useAgent(agentId, (a) => ({
      provider: a.provider,
      status: a.status,
      lastActivityAt: a.lastActivityAt,
    }));
    const settings = useSettings(cacheWatchSettings);
    const { t, locale } = useTranslation(messages);
    const settingsValues = settings.status === "ready" ? settings.values : DEFAULT_SETTINGS;
    const fetchSnapshot = useRpc(getCacheSnapshotRpc);

    const isAntigravity = agent?.provider === "antigravity";
    const queryKey = useSnapshotQueryKey(
      agentId,
      settingsValues.conversationsDir,
      settingsValues.ttlMinutes,
    );

    const query = useQuery({
      queryKey,
      enabled: isAntigravity && Boolean(agentId),
      queryFn: () =>
        fetchSnapshot({
          agentId,
          ttlMinutes: settingsValues.ttlMinutes,
        }),
      placeholderData: (prev) => prev,
      refetchInterval: agent?.status === "running" ? 4_000 : 30_000,
    });

    // Auto-refresh immediately when agent status or lastActivityAt changes after initial mount.
    const prevTriggerRef = useRef<string | null>(null);
    const refetchFn = query.refetch;
    useEffect(() => {
      if (!isAntigravity) return;
      const key = `${agent?.status ?? ""}|${agent?.lastActivityAt ?? ""}`;
      if (prevTriggerRef.current === null) {
        prevTriggerRef.current = key;
        return;
      }
      if (prevTriggerRef.current !== key) {
        prevTriggerRef.current = key;
        void refetchFn();
      }
    }, [isAntigravity, agent?.status, agent?.lastActivityAt, refetchFn]);

    const lastCallTs = query.data?.lastCallTimestampMs ?? null;
    const [nowMs, setNowMs] = useState(() => Date.now());
    useEffect(() => {
      if (!isAntigravity || lastCallTs === null) return;
      setNowMs(Date.now());
      const timer = setInterval(() => {
        setNowMs(Date.now());
      }, 1000);
      return () => clearInterval(timer);
    }, [isAntigravity, lastCallTs]);

    const ttl = useMemo(
      () => computeTtlEstimate(lastCallTs, nowMs, settingsValues.ttlMinutes),
      [lastCallTs, nowMs, settingsValues.ttlMinutes],
    );

    const statusColor = resolveTtlColor(ttl.state, theme.colors);
    const statusIcon = useMemo(() => makeStatusDotIcon(statusColor), [statusColor]);

    if (!isAntigravity) {
      return null;
    }

    const label = formatPillLabel({
      status: query.data?.status ?? "no_session",
      hitRate: query.data?.latestTurn?.hitRate ?? null,
      ttl,
      compact: settingsValues.compactPill,
      locale,
    });

    const tooltip = buildPillTooltip({
      snapshot: query.data,
      ttl,
      ttlMinutes: settingsValues.ttlMinutes,
      t,
    });

    return (
      <ComposerPill
        icon={statusIcon}
        label={label}
        title={tooltip}
        onPress={() => openPopover(PopoverContent)}
      />
    );
  };
}
