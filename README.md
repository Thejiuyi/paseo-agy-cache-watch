# paseo-agy-cache-watch

独立的本地 Paseo 插件，仅针对 `antigravity` 会话在输入框胶囊栏实时显示**上下文缓存命中率、距上一轮调用闲置时长与本地估算 TTL 倒计时**。不重复 Paseo 原生上下文窗口占比与账号额度信息。

## 挂载位置说明

Paseo `0.22.4` 中：
- `addComposerItem` 的 `useComposer()` 不提供 `agentId`，无法按会话精确绑定 Antigravity 会话库。
- 本插件使用官方按会话挂载的 `addComposerPillItem` + `ComposerPill` + `openPopover`，可精确拿到 `agentId` 并打开详情弹窗。

## 指标口径（实证确认）

1. **Token 语义**：Antigravity `steps.metadata`（以及 `transcript.jsonl`）中的 `input_tokens` **不包含** `cache_read_tokens`。
   - **单轮缓存命中率** = `cache_read_tokens / (input_tokens + cache_read_tokens)`
   - **总命中率** = `累计 cache_read_tokens / (累计 input_tokens + 累计 cache_read_tokens)`
   - **暖命中率** = 排除会话首轮冷启（索引 0）后的加权命中率（会话至少 2 轮时显示）
2. **时间戳来源**：优先读取 `steps.metadata` protobuf 中的真实模型调用时间戳（`field 1` `created_at` / `field 8` `completed_at`），仅当表内缺失时间戳时才退回 `.db` / `-wal` 文件 `mtime` 并明确标注 `(mtime)`。
3. **只读与零正文保证**：使用 Paseo 内置 Node 运行时自带的 `node:sqlite` 以 `readOnly: true` 读取 `steps` 表（`step_type IN (15, 23)`），仅解码时间戳与 token 数值字段，不解析或展示任何对话正文，不修改数据库、不执行 `VACUUM` 或 `PRAGMA` 写入、不联网上报、不调用 `agy -p "/quota"`。

## 本地估算与推断局限

- **TTL 倒计时（本地估算）**：服务端通常不下发精确缓存过期时间戳，倒计时为 `参考窗口 - 已闲置时长` 的本地估算（默认 `15m`，支持快捷切换 `5m / 15m / 30m` 与自定义 `1–240` 分钟）。
  - 正常/温热：剩余 `> 30%` 且 `> 2 分钟`
  - 即将过期：剩余 `≤ 30%` 或 `≤ 2 分钟`
  - 已过参考窗口：剩余 `≤ 0`
- **失效原因标签（事后推断）**：最近 8 轮趋势中的 `推断 · 疑似超时冷启`、`推断 · 疑似压缩重置`、`推断 · 前缀变更/重算` 均为基于时间间隔、压缩边界（`step_type = 23` / 上下文缩减）与命中率骤降的事后推断。

## 配置项

界面语言自动跟随 Paseo 设置（支持英文 `en` 与简体中文 `zh-CN`）。在弹窗内或「设置 → 插件 → AGY 缓存监控」中配置：
- **TTL 参考窗口**：默认 `15` 分钟，支持 `5m / 15m / 30m` 与自定义分钟数（`1–240`）。
- **胶囊精简模式**：关闭显示 `缓存 95% · ~12m`（或 `缓存 95% · 超时 3m`），开启显示 `95% · ~12m40s`（或 `95% · 超时3m`）。
- **自定义会话目录覆盖**：留空默认读取 `~/.gemini/antigravity-cli/conversations`。

## 安装、更新、日志、测试与卸载

```powershell
# 运行单元测试（需要支持原生运行 TS 与 node:sqlite 的 Node 22.18+ / 24+）
npm test

# 从 GitHub 安装
paseo plugin install github:Thejiuyi/paseo-agy-cache-watch --ref main

# 或从本地目录安装
paseo plugin add /path/to/paseo-agy-cache-watch

# 查看状态与日志
paseo plugin ls
paseo plugin logs paseo-agy-cache-watch

# 修改源码后重载
paseo plugin reload paseo-agy-cache-watch

# 禁用 / 卸载（本地目录源码不会被删除）
paseo plugin disable paseo-agy-cache-watch
paseo plugin remove paseo-agy-cache-watch
```

## 许可证

[MIT](./LICENSE)
