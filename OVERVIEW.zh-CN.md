在 Paseo 聊天输入框上方显示 Antigravity 会话的上下文缓存命中率、距上一轮调用的闲置时长与本地估算 TTL 倒计时。插件只专注缓存指标，不重复 Paseo 原生的上下文窗口占比与账号额度显示。

## 工作原理

- **输入框胶囊**：仅在 `antigravity` 会话显示紧凑状态胶囊，展示上一轮命中率、估算剩余时间或已超参考窗口时长，以及温热/即将过期/已过参考窗口状态点。点击胶囊打开详情弹窗。
- **真实读取**：以严格只读方式读取当前会话 SQLite 数据库 `steps` 表（`step_type IN (15, 23)`）中 `metadata` 的数值字段，展示上一轮请求（`cache_read_tokens`、`input_tokens`、`output_tokens`、命中率）、累计汇总与暖命中率（排除首轮冷启后按加权和计算）。由于 Antigravity 记录的 `input_tokens` 不包含 `cache_read_tokens`，命中率按 `cache_read_tokens / (input_tokens + cache_read_tokens)` 计算。
- **本地估算与事后推断**：由于服务端通常不下发精确缓存过期时间戳，TTL 倒计时为“参考窗口 - 已闲置时长”的本地估算（优先使用表内时间戳，缺失时退回文件 `mtime` 并标注 `(mtime)`）。最近 8 轮趋势中的“疑似超时冷启 / 疑似压缩重置 / 前缀变更/重算”标签均为基于时间间隔、压缩边界与命中率骤降的事后推断。
- **双语界面**：自动跟随 Paseo 语言设置切换英文（`en`）与简体中文（`zh-CN`）。

## 前置条件与配置

需要 Paseo 0.22.4 或更高版本，daemon 主机内置 Node 运行时需包含 `node:sqlite`，并配置 Antigravity CLI Provider。无需额外账号、API Token、外部依赖或构建步骤。

插件默认在 `~/.gemini/antigravity-cli/conversations` 下按会话 ID 查找数据库，可在**设置 > 插件 > AGY 缓存监控**（或通过命令面板）中覆盖目录。

## 设置项、数据访问与限制

- **设置项**：参考 TTL 窗口（`5m`、`15m`、`30m` 或自定义 `1–240` 分钟，默认 `15m`）、底栏胶囊精简模式，以及可选的自定义会话目录覆盖。设置由 Paseo 按主机持久化保存。
- **只读本地访问**：仅以 SQLite `readOnly: true` 打开当前匹配会话的 `.db` 文件，且仅在 `.db` 或 `-wal` 的 `mtime` 和 `size` 变化时重新查询。当 SDK 快照暂未提供 Antigravity 会话 ID 时，会只读回退查询 `~/.paseo/agents/`（或 `PASEO_HOME/agents/`）下对应单个 Agent 的 JSON 文件。
- **隐私说明**：仅解码时间戳与 token 计数字段，不解析或展示对话正文，不修改任何数据库或文件，不发起任何外部网络请求，不执行 Shell 命令，也不收集遥测数据。
- **局限性**：TTL 倒计时与缓存失效原因标签均为本地估算或事后推断，并非服务端精确回报值。尚未落盘或暂无模型调用的会话会显示等待状态。开发与本地使用说明请参阅 [README](README.md)。
