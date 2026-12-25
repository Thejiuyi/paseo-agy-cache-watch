import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Loading,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  cacheWatchSettings,
  getDiagnosticsRpc,
} from "../shared/contracts";
import {
  MAX_TTL_MINUTES,
  MIN_TTL_MINUTES,
  TTL_PRESET_MINUTES,
  parseTtlMinutesInput,
} from "../shared/metrics";
import { messages } from "./messages";

export function CacheWatchSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(cacheWatchSettings);
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchDiagnostics = useRpc(getDiagnosticsRpc);

  const diagnosticsQuery = useQuery({
    queryKey: ["paseo-agy-cache-watch", "diagnostics"],
    queryFn: () => fetchDiagnostics({}),
  });

  const ttlInputRef = useRef<SettingsInputHandle>(null);
  const dirInputRef = useRef<SettingsInputHandle>(null);

  const [ttlDraft, setTtlDraft] = useState("");
  const [ttlError, setTtlError] = useState<string | null>(null);
  const [dirDraft, setDirDraft] = useState("");

  const savedTtl = settings.status === "ready" ? settings.values.ttlMinutes : null;
  const savedDir = settings.status === "ready" ? settings.values.conversationsDir : null;

  useEffect(() => {
    if (savedTtl === null) return;
    const text = String(savedTtl);
    setTtlDraft(text);
    setTtlError(null);
    ttlInputRef.current?.replaceText(text);
  }, [savedTtl]);

  useEffect(() => {
    if (savedDir === null) return;
    setDirDraft(savedDir);
    dirInputRef.current?.replaceText(savedDir);
  }, [savedDir]);

  const styles = useMemo(
    () => ({
      root: {
        gap: layout.compact ? 16 : 20,
      },
      chipsWrap: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        paddingTop: 6,
      },
      chip: (selected: boolean, disabled: boolean) => ({
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }),
      chipText: (selected: boolean) => ({
        fontSize: 13,
        fontWeight: "600" as const,
        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      }),
      btnRow: {
        flexDirection: "row" as const,
        justifyContent: "flex-end" as const,
        gap: 8,
        paddingTop: 8,
      },
      primaryBtn: (disabled: boolean) => ({
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        opacity: disabled ? 0.45 : 1,
      }),
      primaryBtnText: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.accentForeground,
      },
      secondaryBtn: (disabled: boolean) => ({
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        opacity: disabled ? 0.45 : 1,
      }),
      secondaryBtnText: {
        fontSize: 13,
        fontWeight: "500" as const,
        color: theme.colors.foreground,
      },
      valueText: {
        fontSize: 13,
        color: theme.colors.foregroundMuted,
        fontVariant: ["tabular-nums"] as ("tabular-nums")[],
      },
      statusText: (ok: boolean) => ({
        fontSize: 13,
        fontWeight: "600" as const,
        color: ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
      }),
      errorBanner: {
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface1,
      },
      errorText: {
        fontSize: 13,
        color: theme.colors.statusDanger,
      },
      noteCard: {
        padding: layout.compact ? 14 : 18,
        gap: 10,
      },
      noteTitle: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: theme.colors.foreground,
      },
      noteBody: {
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.foregroundMuted,
      },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status === "error") {
    return (
      <SettingsSection title={t("settings.sectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.loadError")}
            hint={settings.error}
            actionLabel={t("settings.retry")}
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("settings.sectionTitle")}>
        <SettingsCard>
          <SettingsAction
            label={t("settings.invalidTitle")}
            hint={settings.error}
            actionLabel={t("settings.resetDefault")}
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) {
                toast.show(t("settings.toastReset"), { variant: "success" });
              }
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const { values, revision } = settings;

  async function savePatch(patch: Partial<typeof values>, message?: string) {
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (ok) {
      void queryClient.invalidateQueries({ queryKey: ["paseo-agy-cache-watch"] });
      if (message) {
        toast.show(message, { variant: "success" });
      }
    }
    return ok;
  }

  async function handleApplyTtl() {
    const raw = ttlInputRef.current?.getText() ?? ttlDraft;
    const parsed = parseTtlMinutesInput(raw);
    if ("errorCode" in parsed) {
      setTtlError(
        t(`ttlError.${parsed.errorCode}`, {
          min: MIN_TTL_MINUTES,
          max: MAX_TTL_MINUTES,
        }),
      );
      return;
    }
    setTtlError(null);
    await savePatch(
      { ttlMinutes: parsed.minutes },
      t("settings.toastTtlUpdated", { minutes: parsed.minutes }),
    );
  }

  async function handleApplyDir() {
    const raw = (dirInputRef.current?.getText() ?? dirDraft).trim();
    await savePatch(
      { conversationsDir: raw },
      raw ? t("settings.toastDirUpdated") : t("settings.toastDirReset"),
    );
  }

  const diag = diagnosticsQuery.data;

  return (
    <View style={styles.root}>
      {settings.saveError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>
            {t("settings.saveFailed", { error: settings.saveError })}
          </Text>
        </View>
      ) : null}

      <SettingsSection title={t("settings.ttlSection")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.presetsLabel")}
            hint={t("settings.presetsHint")}
          >
            <View style={styles.chipsWrap}>
              {TTL_PRESET_MINUTES.map((preset) => {
                const selected = values.ttlMinutes === preset;
                return (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    disabled={settings.saving}
                    onPress={() =>
                      void savePatch(
                        { ttlMinutes: preset },
                        t("settings.toastTtlUpdated", { minutes: preset }),
                      )
                    }
                    style={styles.chip(selected, settings.saving)}
                  >
                    <Text style={styles.chipText(selected)}>{preset}m</Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsRow>

          <SettingsInput
            ref={ttlInputRef}
            label={t("settings.customMinutesLabel")}
            hint={t("settings.customMinutesHint", {
              min: MIN_TTL_MINUTES,
              max: MAX_TTL_MINUTES,
            })}
            placeholder="15"
            initialValue={String(values.ttlMinutes)}
            error={ttlError}
            disabled={settings.saving}
            onChangeText={(text) => {
              setTtlDraft(text);
              if (ttlError) setTtlError(null);
            }}
          >
            <View style={styles.btnRow}>
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving}
                onPress={() => void handleApplyTtl()}
                style={styles.primaryBtn(settings.saving)}
              >
                <Text style={styles.primaryBtnText}>{t("settings.apply")}</Text>
              </Pressable>
            </View>
          </SettingsInput>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.pillSection")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.compactLabel")}
            hint={t("settings.compactHint")}
            value={values.compactPill}
            disabled={settings.saving}
            onValueChange={(next) =>
              void savePatch(
                { compactPill: next },
                next ? t("settings.toastCompactOn") : t("settings.toastCompactOff"),
              )
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.dirSection")}>
        <SettingsCard>
          <SettingsInput
            ref={dirInputRef}
            label={t("settings.dirLabel")}
            hint={t("settings.dirHint")}
            placeholder={diag?.defaultConversationsDir ?? "~/.gemini/antigravity-cli/conversations"}
            initialValue={values.conversationsDir}
            disabled={settings.saving}
            onChangeText={setDirDraft}
          >
            <View style={styles.btnRow}>
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving || !values.conversationsDir}
                onPress={() => {
                  dirInputRef.current?.replaceText("");
                  setDirDraft("");
                  void savePatch({ conversationsDir: "" }, t("settings.toastDirReset"));
                }}
                style={styles.secondaryBtn(settings.saving || !values.conversationsDir)}
              >
                <Text style={styles.secondaryBtnText}>{t("settings.restoreDefault")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving}
                onPress={() => void handleApplyDir()}
                style={styles.primaryBtn(settings.saving)}
              >
                <Text style={styles.primaryBtnText}>{t("settings.apply")}</Text>
              </Pressable>
            </View>
          </SettingsInput>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.diagSection")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.effectiveDirLabel")}
            hint={diag?.effectiveConversationsDir ?? t("settings.loading")}
          >
            <Text style={styles.statusText(Boolean(diag?.dirExists))}>
              {diag
                ? diag.dirExists
                  ? t("settings.dirExists")
                  : t("settings.dirMissing")
                : t("settings.checking")}
            </Text>
          </SettingsRow>
          <SettingsRow
            label={t("settings.sqliteDriverLabel")}
            hint={t("settings.sqliteDriverHint", { version: diag?.nodeVersion ?? "--" })}
          >
            <Text style={styles.statusText(Boolean(diag?.sqliteAvailable))}>
              {diag
                ? diag.sqliteAvailable
                  ? t("settings.sqliteAvailable")
                  : t("settings.sqliteUnavailable")
                : t("settings.checking")}
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("settings.notesSection")}>
        <SettingsCard>
          <View style={styles.noteCard}>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>{t("settings.formulaNoteTitle")}</Text>
              <Text style={styles.noteBody}>{t("settings.formulaNoteBody")}</Text>
            </View>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>{t("settings.ttlNoteTitle")}</Text>
              <Text style={styles.noteBody}>{t("settings.ttlNoteBody")}</Text>
            </View>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>{t("settings.privacyNoteTitle")}</Text>
              <Text style={styles.noteBody}>{t("settings.privacyNoteBody")}</Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
