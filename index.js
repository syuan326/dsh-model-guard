import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { CacheSentinel, attachLlmGuard, buildGuardConfig } from './guard.js'

export const name = 'dsh-model-guard'
export const inject = ['tools', 'llm']

const RouteTargetSchema = Schema.object({
  provider: Schema.string().description('目标 Provider ID（如 ai）'),
  model: Schema.string().description('目标 Model ID（如 deepseek-flash）'),
  reasoningEffort: Schema.string().description('可选，目标推理深度（如 low）'),
})

export const Config = Schema.object({
  dshHome: Schema.string().description('可选，显式指定 DSH_HOME 目录（留空自动读取 DSH_HOME 或 ~/.dsh）'),
  routingEnabled: Schema.boolean()
    .default(false)
    .description('是否开启旁路任务降级路由（主线多轮对话永不自动切换模型）'),
  titleRoute: RouteTargetSchema.description('可选，会话标题生成任务的分流目标模型'),
  compactionRoute: RouteTargetSchema.description('可选，上下文压缩/摘要任务的分流目标模型'),
  memoryRoute: RouteTargetSchema.description('可选，后台记忆抽取任务的分流目标模型'),
  sortToolsDeterministically: Schema.boolean()
    .default(true)
    .description('主线请求前强制按 tool.name 字典序排序，消除多插件异步加载顺序导致的 KV Cache 击穿'),
  pinReasoningEffort: Schema.boolean()
    .default(true)
    .description('锁定每条会话首轮 reasoningEffort，在重试或压缩丢失该字段时自动补齐'),
  alertMinTurn: Schema.number()
    .default(2)
    .description('从第几轮主线请求起监控 KV Cache 命中率告警（默认第 2 轮）'),
  minHitRateThreshold: Schema.number()
    .default(0.6)
    .description('KV Cache 命中率低于该阈值（0~1）时记录归因 Diff 告警'),
  toolSchemaWarnTokens: Schema.number()
    .default(18000)
    .description('首轮工具 Schema 估算 Token 超过该值时记录基座膨胀提醒'),
  metricsPath: Schema.string().description('可选，指标 JSONL 文件路径（默认 $DSH_HOME/storages/dsh-model-guard-metrics.jsonl）'),
})

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function apply(ctx, rawConfig = {}) {
  const config = buildGuardConfig(rawConfig)
  const log = ctx.logger?.(name) ?? console
  const sentinel = new CacheSentinel(config)
  const dispose = attachLlmGuard(ctx, config, sentinel, name)

  ctx.effect?.(() => dispose)

  // 1. 查看路由分流与 KV Cache 总览
  ctx.tools.register(
    defineTool({
      name: 'model_guard_status',
      description:
        '查看 dsh-model-guard 运行状态：主线平均 KV Cache 命中率、旁路任务分流次数、自动修复次数（工具排序/参数补齐）、首轮工具 Schema 膨胀告警及最近缓存击穿事件。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() {
        const s = sentinel.getStatus()
        const lines = [
          `### DSH Model Guard 状态`,
          '',
          `- **启动时间**：${s.startedAt}`,
          `- **旁路路由**：${config.routing.enabled ? '已开启' : '未开启（仅监控护航）'}（已配置规则：${Object.keys(config.routing.targets).join(', ') || '无'}）`,
          `- **主线推理调用**：${s.totalMainCalls} 次 | **旁路分流**：${s.totalReroutedCalls} 次`,
          `- **主线整体 KV Cache 命中率**：**${(s.overallHitRate * 100).toFixed(1)}%**（命中 ${s.sumCacheReadTokens} / 新增未命中 ${s.sumInputTokens} / 输出 ${s.sumOutputTokens}）`,
          `- **自动护航修复**：工具字典序修正 ${s.toolSortFixes} 次，\`reasoningEffort\` 补齐 ${s.effortRestoreFixes} 次`,
          `- **活跃追踪会话**：${s.trackedSessions} 条（已锁定参数 ${s.pinnedSessions} 条）`,
          `- **低命中率告警数**：${s.lowHitAlerts} 次（阈值 < ${(config.cacheGuard.minHitRateThreshold * 100).toFixed(0)}%）`,
          `- **指标落盘**：\`${s.metricsFile}\``,
        ]

        if (s.schemaWarnings.length > 0) {
          lines.push(
            '',
            '#### 首轮工具 Schema 膨胀提醒（建议配合 dsh-mcp-hub 切换精简工具包）',
            ...s.schemaWarnings.map(
              (w) => `- \`${w.sessionId}\`：挂载 ${w.toolCount} 个工具，估算约 **${w.estimatedToolTokens} tokens**`,
            ),
          )
        }

        if (s.recentAlerts.length > 0) {
          lines.push(
            '',
            '#### 最近 KV Cache 命中率骤降告警',
            '',
            '| 时间 | Session ID | 轮次 | 命中率 | 归因 |',
            '| --- | --- | --- | --- | --- |',
            ...s.recentAlerts.map(
              (a) =>
                `| ${a.timestamp.slice(11, 19)} | \`${escapeCell(a.sessionId)}\` | #${a.turn} | ${(a.hitRate * 100).toFixed(1)}% | ${escapeCell(a.reasons.join('; '))} |`,
            ),
          )
        }

        return lines.join('\n')
      },
    }),
  )

  // 2. 查看指定会话的指纹与缓存击穿归因 Diff
  ctx.tools.register(
    defineTool({
      name: 'model_guard_diff',
      description:
        '查看指定会话（或全局最近）的 KV Cache 击穿归因 Diff 及当前锁定的前缀指纹（systemHash / toolsHash / reasoningEffort）。',
      parameters: {
        sessionId: {
          type: 'string',
          description: '可选，精确查询某条会话的指纹与告警记录；留空则返回最近 15 条全局告警。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const sid = args?.sessionId ? String(args.sessionId).trim() : undefined
        const res = sentinel.getSessionDiff(sid)
        const lines = [`### Model Guard 归因诊断${sid ? `（\`${sid}\`）` : ''}`, '']

        if (res.fingerprint) {
          const fp = res.fingerprint
          lines.push(
            '#### 最新前缀指纹',
            `- 路由：\`${fp.provider}/${fp.model}\`（当前 \`reasoningEffort\`: \`${fp.reasoningEffort ?? 'none'}\`，锁定值: \`${res.pinnedEffort ?? 'none'}\`）`,
            `- \`systemHash\`：\`${fp.systemHash}\` | \`toolsHash\`：\`${fp.toolsHash}\`（${fp.toolNames.length} 个工具，~${fp.estimatedToolTokens} tokens）`,
            `- 最近轮次：#${fp.turn}，消息条数：${fp.messageCount}`,
            '',
          )
        }

        if (res.alerts.length === 0) {
          lines.push('暂无 KV Cache 命中率低于阈值的异常记录。')
        } else {
          lines.push(
            '#### 命中率骤降归因列表',
            '',
            '| 时间 | Session ID | 轮次 | 模型 | 命中 / 未命中 | 命中率 | 变更归因 |',
            '| --- | --- | --- | --- | --- | --- | --- |',
            ...res.alerts.map(
              (a) =>
                `| ${a.timestamp.slice(11, 19)} | \`${escapeCell(a.sessionId)}\` | #${a.turn} | \`${escapeCell(`${a.provider}/${a.model}`)}\` | ${a.cacheReadTokens} / ${a.inputTokens} | ${(a.hitRate * 100).toFixed(1)}% | ${escapeCell(a.reasons.join('; '))} |`,
            ),
          )
        }

        return lines.join('\n')
      },
    }),
  )

  log.info(
    `[${name}] active (routing=${config.routing.enabled}, sortTools=${config.cacheGuard.sortToolsDeterministically}, pinEffort=${config.cacheGuard.pinReasoningEffort})`,
  )
}
