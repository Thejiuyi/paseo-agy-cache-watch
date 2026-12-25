Shows Antigravity context cache hit rate, idle duration, and a locally estimated TTL countdown above the chat composer in Paseo. It focuses strictly on cache metrics and does not duplicate Paseo's built-in context window or account quota indicators.

## How it works

- **Composer pill:** Renders a compact status pill for `antigravity` sessions with the latest hit rate, estimated remaining time or overdue duration, and a warm/warning/expired status dot. Click the pill to open the detail popover.
- **Actual reads:** Reads `steps.metadata` numeric fields from the session's SQLite database (`step_type IN (15, 23)`) to report the latest request (`cache_read_tokens`, `input_tokens`, `output_tokens`, hit rate), session totals, and weighted warm hit rate (excluding the first turn). Hit rate is calculated as `cache_read_tokens / (input_tokens + cache_read_tokens)` because Antigravity stores `input_tokens` separately from `cache_read_tokens`.
- **Local estimates and inferences:** Because servers usually do not report exact cache expiration timestamps, the TTL countdown is locally estimated as `reference window - idle duration` (using database timestamps when present, or file `mtime` marked as `(mtime)` when absent). Drop labels on the last 8 turns (likely TTL expired, likely compacted, prefix changed) are post-hoc inferences from gaps, compaction checkpoints, and hit-rate drops.
- **Bilingual UI:** Automatically follows Paseo's language setting in English (`en`) and Simplified Chinese (`zh-CN`).

## Setup

Requires Paseo 0.22.4 or later on a daemon host whose built-in Node runtime includes `node:sqlite`, plus an Antigravity CLI provider. No accounts, API tokens, external packages, or build steps are needed.

By default, the plugin looks up conversation databases in `~/.gemini/antigravity-cli/conversations`. You can override that path in **Settings > Plugins > AGY Cache Watch** or open it from the Command Center.

## Settings, data access, and limits

- **Settings:** Reference TTL window (`5m`, `15m`, `30m`, or custom `1–240` minutes, default `15m`), compact pill display mode, and optional custom conversation directory override. Settings are stored per host by Paseo.
- **Read-only local access:** Opens only the active session's `.db` file with SQLite `readOnly: true`, re-querying only when `.db` or `-wal` `mtime` and `size` change. When the SDK snapshot does not yet carry the Antigravity session ID, it falls back to a read-only lookup of that single agent's JSON file inside `~/.paseo/agents/` (or `PASEO_HOME/agents/`).
- **Privacy:** Only numeric timestamps and token counters are decoded. The plugin never parses or displays conversation text, modifies databases or files, calls external network endpoints, runs shell commands, or collects telemetry.
- **Limits:** Cache TTL values and invalidation tags are local estimates rather than server-reported guarantees. Sessions without a flushed database or model call show an empty waiting state. See the [README](README.md) for local development and usage details.
