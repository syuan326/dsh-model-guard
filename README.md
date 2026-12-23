# dsh-model-guard

Headless DeepSeek Harness middle layer for the `llm/stream` waterfall.

- Tools: `model_guard_status`, `model_guard_diff`
- Watches main-session KV cache usage, sorts tool definitions deterministically, and restores the pinned `reasoningEffort`.
- Optional side-task routing for `title_generation`, `session_compaction`, and `memory_extraction`; the main conversation route is never changed.
- Routing defaults to off. Configure `titleRoute` / `compactionRoute` / `memoryRoute` and set `routingEnabled: true` to enable it.
- Metrics append to `$DSH_HOME/storages/dsh-model-guard-metrics.jsonl`; a write failure never blocks inference.

By default `minHitRateThreshold` is 0.6 from turn 2 onward; `toolSchemaWarnTokens` warns from 18000 estimated tokens on the first turn.
