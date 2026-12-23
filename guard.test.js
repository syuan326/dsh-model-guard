import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  CacheSentinel,
  attachLlmGuard,
  buildGuardConfig,
  classifyTask,
  normalizeUsage,
  preparePatchedOptions,
} from './guard.js'

test('dsh-model-guard: classifyTask, shallow clone preserves AbortSignal, sort tools & pin reasoningEffort', () => {
  const config = buildGuardConfig({
    routingEnabled: true,
    titleRoute: { provider: 'ai', model: 'deepseek-flash-mini', reasoningEffort: 'low' },
  })

  // 1. 标题旁路任务识别与安全浅拷贝（含不可克隆的 AbortSignal）
  const ac = new AbortController()
  const titleOpts = Object.freeze({
    provider: 'ai',
    model: 'deepseek-reasoner',
    reasoningEffort: 'max',
    signal: ac.signal,
    system: 'Create a concise title for an AI coding-assistant session from the supplied human messages.',
    messages: [{ role: 'user', source: { kind: 'dsh-session-title-llm' }, content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  })

  assert.equal(classifyTask(titleOpts), 'title_generation')
  const titleRes = preparePatchedOptions(titleOpts, config, 'max')
  assert.equal(titleRes.changed, true)
  assert.equal(titleRes.patchedOptions.model, 'deepseek-flash-mini')
  assert.equal(titleRes.patchedOptions.reasoningEffort, 'low')
  assert.equal(titleRes.patchedOptions.signal, ac.signal)

  // 2. 主线任务不切换模型，但排序 tools 并补齐丢失的 reasoningEffort
  const mainOpts = Object.freeze({
    provider: 'ai',
    model: 'deepseek-flash',
    signal: ac.signal,
    system: 'You are an AI agent powered by DeepSeek Harness.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'write' }, { name: 'bash' }, { name: 'read' }],
  })
  assert.equal(classifyTask(mainOpts), 'main')
  const mainRes = preparePatchedOptions(mainOpts, config, 'max')
  assert.equal(mainRes.changed, true)
  assert.equal(mainRes.patchedOptions.model, 'deepseek-flash')
  assert.equal(mainRes.patchedOptions.reasoningEffort, 'max')
  assert.deepEqual(
    mainRes.patchedOptions.tools.map((t) => t.name),
    ['bash', 'read', 'write'],
  )
})

test('dsh-model-guard: llm/stream anti-reentrancy and KV cache drop root-cause diff', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-guard-test-'))
  const config = buildGuardConfig({
    dshHome: tmpDir,
    routingEnabled: false,
    sortToolsDeterministically: true,
    pinReasoningEffort: true,
    alertMinTurn: 2,
    minHitRateThreshold: 0.6,
  })
  const sentinel = new CacheSentinel(config)

  // 模拟最小 Cordis ctx
  const listeners = new Map()
  let downstreamCalls = 0
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    llm: {
      stream(options) {
        const handler = listeners.get('llm/stream')[0]
        return handler.call(ctx.llm, options, () => {
          downstreamCalls += 1
          const usage =
            downstreamCalls === 1
              ? { inputTokens: 26000, cacheReadTokens: 0, outputTokens: 100, totalTokens: 26100 }
              : { inputTokens: 25000, cacheReadTokens: 1000, outputTokens: 100, totalTokens: 26100 }
          return (async function* () {
            yield { type: 'usage', usage }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        })
      },
    },
  }

  attachLlmGuard(ctx, config, sentinel)

  // 首轮触发工具排序短路，不应死循环（downstreamCalls 仅增加 1）
  const turn1Opts = Object.freeze({
    sessionId: 'sess-1',
    provider: 'ai',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
    system: 'System v1',
    messages: [{ role: 'user', content: 'q1' }],
    tools: [{ name: 'z_tool' }, { name: 'a_tool' }],
  })
  for await (const _ of ctx.llm.stream(turn1Opts)) {
    // drain
  }
  assert.equal(downstreamCalls, 1)

  // 第二轮修改 system 并新增工具，导致命中率骤降至 ~3.8%，应准确归因
  const turn2Opts = Object.freeze({
    sessionId: 'sess-1',
    provider: 'ai',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
    system: 'System v2 mutated',
    messages: [{ role: 'user', content: 'q1' }, { role: 'user', content: 'q2' }],
    tools: [{ name: 'a_tool' }, { name: 'b_added' }, { name: 'z_tool' }],
  })
  for await (const _ of ctx.llm.stream(turn2Opts)) {
    // drain
  }
  assert.equal(downstreamCalls, 2)

  const status = sentinel.getStatus()
  assert.equal(status.totalMainCalls, 2)
  assert.equal(status.toolSortFixes, 1)
  assert.equal(status.lowHitAlerts, 1)

  const diff = sentinel.getSessionDiff('sess-1')
  assert.equal(diff.alerts.length, 1)
  const reasonText = diff.alerts[0].reasons.join(' | ')
  assert.match(reasonText, /system prompt hash changed/)
  assert.match(reasonText, /\+\[b_added\]/)

  // 验证 usage 归一化计算
  const u = normalizeUsage({ inputTokens: 1116, cacheReadTokens: 26752, outputTokens: 210, totalTokens: 28078 })
  assert.ok(u.hitRate > 0.95)

  await fs.rm(tmpDir, { recursive: true, force: true })
})
