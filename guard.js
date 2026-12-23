import { AsyncLocalStorage } from 'node:async_hooks'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)

export function resolveDshHome(config = {}) {
  return path.resolve(config?.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
}

function normalizeRouteTarget(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = String(raw.provider || '').trim()
  const model = String(raw.model || '').trim()
  if (!provider || !model) return null
  const reasoningEffort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
    ? raw.reasoningEffort.trim()
    : undefined
  return { provider, model, reasoningEffort }
}

export function buildGuardConfig(raw = {}) {
  const dshHome = resolveDshHome(raw)
  const targets = {}
  const titleTarget = normalizeRouteTarget(raw.titleRoute ?? raw.routing?.targets?.title_generation)
  const compactionTarget = normalizeRouteTarget(raw.compactionRoute ?? raw.routing?.targets?.session_compaction)
  const memoryTarget = normalizeRouteTarget(raw.memoryRoute ?? raw.routing?.targets?.memory_extraction)
  if (titleTarget) targets.title_generation = titleTarget
  if (compactionTarget) targets.session_compaction = compactionTarget
  if (memoryTarget) targets.memory_extraction = memoryTarget

  return {
    dshHome,
    routing: {
      enabled: Boolean(raw.routingEnabled ?? raw.routing?.enabled ?? false),
      neverRerouteMainTurn: true,
      targets,
    },
    cacheGuard: {
      sortToolsDeterministically:
        raw.sortToolsDeterministically !== false && raw.cacheGuard?.sortToolsDeterministically !== false,
      pinReasoningEffort:
        raw.pinReasoningEffort !== false && raw.cacheGuard?.pinReasoningEffort !== false,
      alertMinTurn: Math.max(2, Number(raw.alertMinTurn ?? raw.cacheGuard?.alertMinTurn ?? 2)),
      minHitRateThreshold: Math.max(
        0.05,
        Math.min(0.99, Number(raw.minHitRateThreshold ?? raw.cacheGuard?.minHitRateThreshold ?? 0.6)),
      ),
      toolSchemaWarnTokens: Math.max(
        1000,
        Number(raw.toolSchemaWarnTokens ?? raw.cacheGuard?.toolSchemaWarnTokens ?? 18000),
      ),
      metricsFile: raw.metricsPath
        ? path.resolve(raw.metricsPath)
        : path.join(dshHome, 'storages', 'dsh-model-guard-metrics.jsonl'),
    },
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function extractSystemText(options = {}) {
  if (typeof options.system === 'string') return options.system
  if (Array.isArray(options.system)) {
    return options.system.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n')
  }
  const msgs = Array.isArray(options.messages) ? options.messages : []
  return msgs
    .filter((m) => m?.role === 'system')
    .map((m) => {
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) return m.content.map((c) => c?.text ?? '').join('\n')
      return ''
    })
    .join('\n')
}

export function classifyTask(options = {}) {
  const sysText = extractSystemText(options)
  const tools = Array.isArray(options.tools) ? options.tools : []
  const msgs = Array.isArray(options.messages) ? options.messages : []

  // 1. 对齐 DSH 0.3 session/title-llm-request 特征
  const hasTitleSource = msgs.some((m) => m?.source?.kind === 'dsh-session-title-llm')
  if (
    hasTitleSource ||
    (tools.length === 0 && /Create a concise title for an AI coding-assistant session/i.test(sysText))
  ) {
    return 'title_generation'
  }

  // 2. 会话上下文压缩/摘要
  if (tools.length === 0 && /(compact|compaction|summarize.*conversation|conversation summary)/i.test(sysText)) {
    return 'session_compaction'
  }

  // 3. 后台长期记忆抽取
  if (tools.length === 0 && /(extract.*memor|long-term memory|user preference.*extract)/i.test(sysText)) {
    return 'memory_extraction'
  }

  return 'main'
}

export function getRouteFields(options = {}) {
  return {
    provider: String(options.provider ?? options.config?.provider ?? 'unknown'),
    model: String(options.model ?? options.config?.model ?? 'unknown'),
    reasoningEffort: options.reasoningEffort ?? options.config?.reasoningEffort,
  }
}

export function estimateToolsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0
  try {
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
    return Math.ceil(bytes / 3.6)
  } catch {
    return 0
  }
}

export function computeFingerprint(options = {}, turn = 1) {
  const { provider, model, reasoningEffort } = getRouteFields(options)
  const systemText = extractSystemText(options)
  const tools = Array.isArray(options.tools) ? options.tools : []
  const toolNames = tools.map((t) => String(t?.name ?? '')).filter(Boolean)

  return {
    turn,
    provider,
    model,
    reasoningEffort,
    systemHash: sha256(systemText),
    toolsHash: sha256(canonicalJson(tools)),
    toolNames,
    estimatedToolTokens: estimateToolsTokens(tools),
    messageCount: Array.isArray(options.messages) ? options.messages.length : 0,
  }
}

/**
 * llm/stream 的 options 为 deep-frozen，只做浅拷贝（严禁 structuredClone，避免 AbortSignal 抛异常）
 */
export function preparePatchedOptions(options, config, pinnedReasoningEffort) {
  const taskKind = classifyTask(options)
  const appliedActions = []
  let next = options

  const ensureCloned = () => {
    if (next === options) next = { ...options }
    return next
  }

  // 1. 旁路任务模型分流（主线永不改写模型）
  if (config.routing.enabled && taskKind !== 'main') {
    const target = config.routing.targets[taskKind]
    if (target) {
      const current = getRouteFields(options)
      const needsChange =
        current.provider !== target.provider ||
        current.model !== target.model ||
        (target.reasoningEffort !== undefined && current.reasoningEffort !== target.reasoningEffort)

      if (needsChange) {
        const cloned = ensureCloned()
        if ('provider' in options || !options.config) {
          cloned.provider = target.provider
          cloned.model = target.model
          if (target.reasoningEffort !== undefined) cloned.reasoningEffort = target.reasoningEffort
        }
        if (options.config && typeof options.config === 'object') {
          cloned.config = {
            ...options.config,
            provider: target.provider,
            model: target.model,
            ...(target.reasoningEffort !== undefined ? { reasoningEffort: target.reasoningEffort } : {}),
          }
        }
        appliedActions.push(`reroute:${taskKind}->${target.provider}/${target.model}`)
      }
    }
  }

  // 2. 主线工具数组字典序稳定化
  if (
    taskKind === 'main' &&
    config.cacheGuard.sortToolsDeterministically &&
    Array.isArray(options.tools) &&
    options.tools.length > 1
  ) {
    let alreadySorted = true
    for (let i = 1; i < options.tools.length; i++) {
      const prevName = String(options.tools[i - 1]?.name ?? '')
      const currName = String(options.tools[i]?.name ?? '')
      if (prevName.localeCompare(currName) > 0) {
        alreadySorted = false
        break
      }
    }
    if (!alreadySorted) {
      const cloned = ensureCloned()
      cloned.tools = [...options.tools].sort((a, b) =>
        String(a?.name ?? '').localeCompare(String(b?.name ?? '')),
      )
      appliedActions.push('sort-tools')
    }
  }

  // 3. 主线 reasoningEffort 参数防丢失补齐
  if (taskKind === 'main' && config.cacheGuard.pinReasoningEffort && pinnedReasoningEffort) {
    const { reasoningEffort } = getRouteFields(next)
    if (!reasoningEffort) {
      const cloned = ensureCloned()
      if ('reasoningEffort' in options || !options.config) {
        cloned.reasoningEffort = pinnedReasoningEffort
      }
      if (options.config && typeof options.config === 'object') {
        cloned.config = { ...options.config, reasoningEffort: pinnedReasoningEffort }
      }
      appliedActions.push(`restore-reasoningEffort:${pinnedReasoningEffort}`)
    }
  }

  return {
    changed: appliedActions.length > 0,
    patchedOptions: next,
    taskKind,
    appliedActions,
  }
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null

  // 对齐 dsh-llm-pi-ai：inputTokens = 未命中缓存的新增输入，cacheReadTokens = 命中缓存的输入
  const inputTokens = Number(raw.inputTokens ?? raw.prompt_cache_miss_tokens ?? 0)
  const cacheReadTokens = Number(
    raw.cacheReadTokens ??
      raw.cache_read_input_tokens ??
      raw.prompt_cache_hit_tokens ??
      raw.prompt_tokens_details?.cached_tokens ??
      0,
  )
  const outputTokens = Number(raw.outputTokens ?? 0)
  const totalTokens = Number(raw.totalTokens ?? inputTokens + cacheReadTokens + outputTokens)
  const promptTotal = inputTokens + cacheReadTokens
  const hitRate = promptTotal > 0 ? cacheReadTokens / promptTotal : 0

  return { inputTokens, cacheReadTokens, outputTokens, totalTokens, hitRate }
}

export function diffFingerprints(prev, curr) {
  if (!prev) return ['first-observed-turn']
  const reasons = []

  if (prev.provider !== curr.provider || prev.model !== curr.model) {
    reasons.push(`model changed: ${prev.provider}/${prev.model} -> ${curr.provider}/${curr.model}`)
  }
  if (prev.reasoningEffort !== curr.reasoningEffort) {
    reasons.push(`reasoningEffort changed: ${prev.reasoningEffort ?? 'none'} -> ${curr.reasoningEffort ?? 'none'}`)
  }
  if (prev.systemHash !== curr.systemHash) {
    reasons.push(`system prompt hash changed (${prev.systemHash} -> ${curr.systemHash})`)
  }
  if (prev.toolsHash !== curr.toolsHash) {
    const prevSet = new Set(prev.toolNames)
    const currSet = new Set(curr.toolNames)
    const added = curr.toolNames.filter((n) => !prevSet.has(n))
    const removed = prev.toolNames.filter((n) => !currSet.has(n))
    if (added.length || removed.length) {
      reasons.push(`tools changed: +[${added.join(',')}] -[${removed.join(',')}]`)
    } else {
      reasons.push(`tools order or schema changed (${prev.toolsHash} -> ${curr.toolsHash})`)
    }
  }
  if (curr.messageCount < prev.messageCount) {
    reasons.push(`messages truncated/compacted (${prev.messageCount} -> ${curr.messageCount})`)
  }
  if (reasons.length === 0) {
    reasons.push('prefix hashes identical (upstream cache TTL eviction or dynamic message block mutation)')
  }
  return reasons
}

export class CacheSentinel {
  constructor(config) {
    this.config = config
    this.lastFingerprint = new Map()
    this.pinnedEffort = new Map()
    this.recentAlerts = []
    this.schemaWarnings = []
    this.stats = {
      startedAt: new Date().toISOString(),
      totalMainCalls: 0,
      totalReroutedCalls: 0,
      reroutedByTask: {},
      sumInputTokens: 0,
      sumCacheReadTokens: 0,
      sumOutputTokens: 0,
      lowHitAlerts: 0,
      toolSortFixes: 0,
      effortRestoreFixes: 0,
    }
  }

  pinSessionEffort(sessionId, effort) {
    if (sessionId && effort && !this.pinnedEffort.has(sessionId)) {
      this.pinnedEffort.set(sessionId, String(effort))
    }
  }

  getPinnedEffort(sessionId) {
    return this.pinnedEffort.get(sessionId)
  }

  recordReroute(taskKind) {
    this.stats.totalReroutedCalls += 1
    this.stats.reroutedByTask[taskKind] = (this.stats.reroutedByTask[taskKind] || 0) + 1
  }

  async onMainTurnSettled(sessionId, fp, usage, appliedActions = []) {
    this.stats.totalMainCalls += 1
    for (const act of appliedActions) {
      if (act === 'sort-tools') this.stats.toolSortFixes += 1
      if (act.startsWith('restore-reasoningEffort:')) this.stats.effortRestoreFixes += 1
    }

    const prev = this.lastFingerprint.get(sessionId)
    this.lastFingerprint.set(sessionId, fp)
    if (fp.reasoningEffort && !this.pinnedEffort.has(sessionId)) {
      this.pinnedEffort.set(sessionId, fp.reasoningEffort)
    }

    // 首轮检测工具 Schema 基座膨胀
    if (fp.turn === 1 && fp.estimatedToolTokens >= this.config.cacheGuard.toolSchemaWarnTokens) {
      this.schemaWarnings.unshift({
        timestamp: new Date().toISOString(),
        sessionId,
        toolCount: fp.toolNames.length,
        estimatedToolTokens: fp.estimatedToolTokens,
      })
      if (this.schemaWarnings.length > 20) this.schemaWarnings.pop()
    }

    if (!usage) return null
    this.stats.sumInputTokens += usage.inputTokens
    this.stats.sumCacheReadTokens += usage.cacheReadTokens
    this.stats.sumOutputTokens += usage.outputTokens

    let alert = null
    const promptTotal = usage.inputTokens + usage.cacheReadTokens
    const isLowHit =
      fp.turn >= this.config.cacheGuard.alertMinTurn &&
      promptTotal > 1000 &&
      usage.hitRate < this.config.cacheGuard.minHitRateThreshold

    if (isLowHit) {
      this.stats.lowHitAlerts += 1
      alert = {
        timestamp: new Date().toISOString(),
        sessionId,
        turn: fp.turn,
        provider: fp.provider,
        model: fp.model,
        hitRate: +usage.hitRate.toFixed(4),
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        reasons: diffFingerprints(prev, fp),
      }
      this.recentAlerts.unshift(alert)
      if (this.recentAlerts.length > 50) this.recentAlerts.pop()
    }

    await this.appendMetric({
      ts: new Date().toISOString(),
      sessionId,
      turn: fp.turn,
      provider: fp.provider,
      model: fp.model,
      reasoningEffort: fp.reasoningEffort ?? null,
      ...usage,
      appliedActions,
      alertReasons: alert?.reasons ?? null,
    })

    return alert
  }

  disposeSession(sessionId) {
    this.lastFingerprint.delete(sessionId)
    this.pinnedEffort.delete(sessionId)
  }

  getStatus() {
    const promptTotal = this.stats.sumInputTokens + this.stats.sumCacheReadTokens
    return {
      ...this.stats,
      overallHitRate: promptTotal > 0 ? +(this.stats.sumCacheReadTokens / promptTotal).toFixed(4) : 0,
      trackedSessions: this.lastFingerprint.size,
      pinnedSessions: this.pinnedEffort.size,
      recentAlerts: this.recentAlerts.slice(0, 10),
      schemaWarnings: this.schemaWarnings.slice(0, 5),
      metricsFile: this.config.cacheGuard.metricsFile,
    }
  }

  getSessionDiff(sessionId) {
    const alerts = sessionId
      ? this.recentAlerts.filter((a) => a.sessionId === sessionId)
      : this.recentAlerts.slice(0, 15)
    const fingerprint = sessionId ? this.lastFingerprint.get(sessionId) || null : null
    const pinnedEffort = sessionId ? this.pinnedEffort.get(sessionId) || null : null
    return { alerts, fingerprint, pinnedEffort }
  }

  async appendMetric(record) {
    try {
      await fs.mkdir(path.dirname(this.config.cacheGuard.metricsFile), { recursive: true })
      await fs.appendFile(this.config.cacheGuard.metricsFile, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // 落盘失败绝不阻塞主推理流
    }
  }
}

export function attachLlmGuard(ctx, config, sentinel, pluginName = 'dsh-model-guard') {
  const log = ctx.logger?.(pluginName) ?? console
  const rerouteGuard = new AsyncLocalStorage()
  const bypassedObjects = new WeakSet()
  const turnCounters = new Map()
  const disposers = []

  // 1. 监听落库事件，从首轮 request/header 锁定 reasoningEffort
  if (typeof ctx.on === 'function') {
    const d1 = ctx.on('session/event', (session, event) => {
      try {
        if (event?.type === 'request/header' && session?.id) {
          const effort = event?.data?.header?.config?.reasoningEffort
          if (typeof effort === 'string' && effort.trim()) {
            sentinel.pinSessionEffort(String(session.id), effort.trim())
          }
        }
      } catch {
        // never break host event pipeline
      }
    })
    if (typeof d1 === 'function') disposers.push(d1)

    // 2. 会话释放时清理内存状态
    const cleanupSession = (sessionId) => {
      if (!sessionId) return
      const id = String(sessionId)
      sentinel.disposeSession(id)
      turnCounters.delete(id)
    }
    const d2 = ctx.on('session/disposed', (session) => cleanupSession(session?.id))
    const d3 = ctx.on('api-session/removed', (sessionId) => cleanupSession(sessionId))
    if (typeof d2 === 'function') disposers.push(d2)
    if (typeof d3 === 'function') disposers.push(d3)

    // 3. llm/stream 同步 waterfall 拦截（不能写成 async）
    const d4 = ctx.on('llm/stream', function (options, next) {
      if (!options || typeof options !== 'object') return next()
      if (rerouteGuard.getStore() === true || bypassedObjects.has(options)) {
        return next()
      }

      const sessionId = String(options.sessionId || options.meta?.sessionId || 'ephemeral')
      const pinnedEffort = sentinel.getPinnedEffort(sessionId)
      const outcome = preparePatchedOptions(options, config, pinnedEffort)

      let upstreamStream
      if (outcome.changed && typeof ctx.llm?.stream === 'function') {
        if (outcome.taskKind !== 'main') {
          sentinel.recordReroute(outcome.taskKind)
          log.info(`[${pluginName}] ${outcome.appliedActions.join(', ')} (session=${sessionId})`)
        }
        bypassedObjects.add(outcome.patchedOptions)
        upstreamStream = rerouteGuard.run(true, () => ctx.llm.stream(outcome.patchedOptions))
      } else {
        upstreamStream = next()
      }

      const isMain = outcome.taskKind === 'main'
      const turn = isMain ? (turnCounters.get(sessionId) || 0) + 1 : 0
      if (isMain) turnCounters.set(sessionId, turn)
      const fingerprint = isMain ? computeFingerprint(outcome.patchedOptions, turn) : null

      return (async function* () {
        let lastUsage = null
        try {
          for await (const chunk of upstreamStream) {
            if (chunk?.type === 'usage' && chunk.usage) {
              lastUsage = chunk.usage
            }
            yield chunk
          }
        } finally {
          if (fingerprint) {
            const normalized = normalizeUsage(lastUsage)
            const alert = await sentinel.onMainTurnSettled(
              sessionId,
              fingerprint,
              normalized,
              outcome.appliedActions,
            )
            if (alert) {
              log.warn(
                `[${pluginName}] KV Cache drop on ${sessionId} turn ${alert.turn}: ` +
                  `hitRate=${(alert.hitRate * 100).toFixed(1)}% ` +
                  `(miss=${alert.inputTokens}, hit=${alert.cacheReadTokens}) -> ${alert.reasons.join('; ')}`,
              )
            }
          }
        }
      })()
    })
    if (typeof d4 === 'function') disposers.push(d4)
  }

  return () => {
    for (const fn of disposers) {
      try {
        fn()
      } catch {
        // ignore dispose error
      }
    }
    turnCounters.clear()
  }
}
