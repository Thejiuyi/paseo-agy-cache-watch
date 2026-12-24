import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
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

export function CacheWatchSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(cacheWatchSettings);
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
      <SettingsSection title="AGY 缓存监控">
        <SettingsCard>
          <SettingsAction
            label="加载设置失败"
            hint={settings.error}
            actionLabel="重试"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "invalid") {
    return (
      <SettingsSection title="AGY 缓存监控">
        <SettingsCard>
          <SettingsAction
            label="设置数据格式无效"
            hint={settings.error}
            actionLabel="恢复默认"
            disabled={settings.saving}
            onPress={async () => {
              const ok = await settings.reset();
              if (ok) {
                toast.show("已恢复默认设置", { variant: "success" });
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
    if ("error" in parsed) {
      setTtlError(parsed.error);
      return;
    }
    setTtlError(null);
    await savePatch(
      { ttlMinutes: parsed.minutes },
      `参考 TTL 窗口已更新为 ${parsed.minutes} 分钟`,
    );
  }

  async function handleApplyDir() {
    const raw = (dirInputRef.current?.getText() ?? dirDraft).trim();
    await savePatch(
      { conversationsDir: raw },
      raw ? "已更新会话数据目录覆盖" : "已恢复默认会话数据目录",
    );
  }

  const diag = diagnosticsQuery.data;

  return (
    <View style={styles.root}>
      {settings.saveError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>保存失败：{settings.saveError}</Text>
        </View>
      ) : null}

      <SettingsSection title="TTL 参考窗口（本地估算）">
        <SettingsCard>
          <SettingsRow
            label="快捷预设"
            hint="服务端通常不下发精确过期时间戳，倒计时按所选参考窗口本地估算（默认 15 分钟）。"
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
                        `参考 TTL 已设为 ${preset} 分钟`,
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
            label="自定义分钟数"
            hint={`支持 ${MIN_TTL_MINUTES}–${MAX_TTL_MINUTES} 的整数分钟（如 15 或 20m）。`}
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
                <Text style={styles.primaryBtnText}>应用</Text>
              </Pressable>
            </View>
          </SettingsInput>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="底栏胶囊显示">
        <SettingsCard>
          <SettingsSwitch
            label="精简模式"
            hint="开启后省略“缓存”前缀（如 95% · ~12m40s）；关闭显示标准文案（如 缓存 95% · ~12m 或 超时 3m）。"
            value={values.compactPill}
            disabled={settings.saving}
            onValueChange={(next) =>
              void savePatch(
                { compactPill: next },
                next ? "已开启精简模式" : "已恢复标准模式",
              )
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="会话数据目录">
        <SettingsCard>
          <SettingsInput
            ref={dirInputRef}
            label="自定义会话目录覆盖"
            hint="留空时默认读取 ~/.gemini/antigravity-cli/conversations（仅严格只读打开 .db 文件）。"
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
                  void savePatch({ conversationsDir: "" }, "已恢复默认会话目录");
                }}
                style={styles.secondaryBtn(settings.saving || !values.conversationsDir)}
              >
                <Text style={styles.secondaryBtnText}>恢复默认</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                disabled={settings.saving}
                onPress={() => void handleApplyDir()}
                style={styles.primaryBtn(settings.saving)}
              >
                <Text style={styles.primaryBtnText}>应用</Text>
              </Pressable>
            </View>
          </SettingsInput>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="只读运行诊断">
        <SettingsCard>
          <SettingsRow label="生效目录" hint={diag?.effectiveConversationsDir ?? "读取中…"}>
            <Text style={styles.statusText(Boolean(diag?.dirExists))}>
              {diag ? (diag.dirExists ? "目录存在" : "目录不存在") : "检查中"}
            </Text>
          </SettingsRow>
          <SettingsRow label="SQLite 只读驱动" hint={`Paseo 子进程 Node ${diag?.nodeVersion ?? "--"}`}>
            <Text style={styles.statusText(Boolean(diag?.sqliteAvailable))}>
              {diag ? (diag.sqliteAvailable ? "node:sqlite 可用" : "不可用") : "检查中"}
            </Text>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="指标口径与隐私说明">
        <SettingsCard>
          <View style={styles.noteCard}>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>命中率公式（真实读取）</Text>
              <Text style={styles.noteBody}>
                Antigravity 记录的 input_tokens 不包含 cache_read_tokens，因此命中率按 cache_read_tokens / (input_tokens + cache_read_tokens) 计算。暖命中率排除会话首轮冷启后按加权和计算。
              </Text>
            </View>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>TTL 倒计时与异常标签（本地估算/推断）</Text>
              <Text style={styles.noteBody}>
                服务端通常不下发精确缓存过期时间戳，倒计时为“参考窗口 - 已闲置时长”的本地估算；最近轮次趋势中的“疑似超时冷启 / 疑似压缩重置 / 前缀变更/重算”标签为基于时间间隔、压缩边界与命中率骤降的事后推断。
              </Text>
            </View>
            <View style={{ gap: 3 }}>
              <Text style={styles.noteTitle}>严格只读与零正文读取</Text>
              <Text style={styles.noteBody}>
                插件仅以 SQLite readOnly 模式读取 steps 表的 step_type 与 metadata 数值字段（时间戳与 token 计数字段），不解析或展示对话正文，不修改数据库或任何文件，不联网上报。
              </Text>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
