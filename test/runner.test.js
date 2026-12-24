'use strict'

/**
 * @weibaohui/dsh-kb — 蒸馏 runner 单测（真 runner + 假 agent 服务，dsh-kb#3 缺陷3 回归）
 *
 * ctx.agents/agentDefaultModel/sessions 全部注入内存假实现；事件时间线可编排——
 * followup 同步推首批事件，whenIdle 先返回、末批事件延迟入列，复现
 * 「whenIdle 返回早于末批事件入列」的竞态（v0.7.18 96 个会话全部 out=0B 的根因）。
 */

const test = require('node:test')
const assert = require('node:assert')

const { createAgentRunner, KB_PRESET_ID, LEAN_TOOL_NAMES } = require('../src/index')
const queueCore = require('../src/queue')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const logger = { info() {}, warn() {}, error() {} }

/** 假 agent：事件时间线可编排，snapshotEvents 与宿主 0.1.5+ 形状一致。 */
function fakeAgent({ lateDelayMs = 400, withTool = true, headerTools = 0 } = {}) {
  const events = []
  let seq = 0
  const push = (type, data) => events.push({ seq: ++seq, type, data })
  const lateBatch = [
    ['assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '完毕\n{"pages": ["wiki/howtos/a.md"], "summary": "好"}' }] } }],
  ]
  if (withTool) lateBatch.push(['tool/call', { call: { tool: 'read_file' } }])
  const agent = {
    followupCount: 0,
    session: { seq: 0, agentPreset: 'test', append() {}, snapshotEvents: () => events.slice() },
    followup() {
      this.followupCount++
      if (headerTools > 0) {
        push('request/header', {
          header: { tools: Array.from({ length: headerTools }, (_, i) => ({ name: i === 0 ? 'cua_run_code' : `tool${i}` })) },
        })
      }
      push('assistant/chunk', { chunk: { type: 'text-delta', text: '开工…' } })
      // 复现竞态：whenIdle 已返回，末批事件（含 JSON 结论尾）lateDelayMs 后才入列
      setTimeout(() => { for (const [type, data] of lateBatch) push(type, data) }, lateDelayMs)
    },
    whenIdle: () => sleep(50),
    stop() {},
  }
  return agent
}

function fakeCtx(agent) {
  return {
    agents: { create: async () => ({ agent }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
    sessions: { flush: async () => {} },
    get: () => undefined,
  }
}

const ROOT = '/tmp/kb-runner-test'

test('runner：whenIdle 后迟到的事件被 quiesce 收进 tail，toolCalls 正确计数', async () => {
  const agent = fakeAgent({})
  const run = createAgentRunner({ ctx: fakeCtx(agent), rootAbs: ROOT, readAuto: () => ({}), logger })
  const item = { id: 'dq-runner1', rel: 'raw/a.md', kbId: 'main' }
  const res = await run(item, { signal: null, root: ROOT })
  assert.ok(item.sessionId && item.sessionId.startsWith('kb-distill-'), 'sessionId 已回填')
  assert.ok(res.tail.includes('{"pages": ["wiki/howtos/a.md"]'), '迟到的 JSON 结论尾应进 tail（旧实现此处是空串）')
  assert.strictEqual(res.toolCalls, 1)
  assert.ok(res.diag.includes('tools=1'), 'diag 应带工具计数')
})

test('runner：无 tool 事件时 toolCalls=0（no-output 归因的输入）', async () => {
  const agent = fakeAgent({ withTool: false })
  const run = createAgentRunner({ ctx: fakeCtx(agent), rootAbs: ROOT, readAuto: () => ({}), logger })
  const res = await run({ id: 'dq-runner2', rel: 'raw/b.md', kbId: 'main' }, { signal: null, root: ROOT })
  assert.ok(res.tail.includes('{"pages"'), '零工具会话的 JSON 尾照常进 tail')
  assert.strictEqual(res.toolCalls, 0)
  assert.ok(res.diag.includes('tools=0'))
})

// ── dsh-kb#3 缺陷2：精简预设 + 工具收敛 + 上下文预检 ────────────

const LEAN_SCHEMAS = [
  { name: 'read', description: 'Read a UTF-8 text file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
  { name: 'write', description: 'Create or replace a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
  { name: 'edit', description: 'Edit a file by replacing text', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
  { name: 'glob', description: 'Find files by glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  { name: 'grep', description: 'Search file contents', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
]

function makeHostCtx({
  contextWindow = 128000,
  extraTools = [],
  presetBehavior = {},
  withPresetService = true,
  headerTools = 0,
} = {}) {
  let visibleTools = LEAN_SCHEMAS.concat(extraTools).map((t) => ({ ...t }))
  const calls = { mounted: [], restricted: [], assembled: 0, unregistered: false, agent: null }
  const agentCtx = {
    get(name) {
      if (name === 'tools') {
        return {
          restrict(filter) {
            calls.restricted.push(filter)
            if (filter && Array.isArray(filter.allow)) {
              const allow = new Set(filter.allow)
              visibleTools = visibleTools.filter((t) => allow.has(t.name))
            }
          },
        }
      }
      if (name === 'systemPrompt') {
        return {
          assemble: async () => {
            calls.assembled++
            return { sections: [{ name: 'persona', text: '你是 dsh-kb 的知识库加工 bot。' }], contexts: [], tools: visibleTools.map((t) => ({ ...t })) }
          },
        }
      }
      return undefined
    },
  }
  const presets = {
    register: async () => async () => { calls.unregistered = true },
    resolve: async (id) => {
      const wanted = id === undefined ? 'standard' : id
      if (wanted === KB_PRESET_ID && presetBehavior.leanBroken) return { id: wanted, broken: 'boom' }
      if (wanted === KB_PRESET_ID || wanted === 'standard' || wanted === 'custom') return { id: wanted }
      throw new Error(`unknown preset: ${wanted}`)
    },
    mount: async (ctx, id) => {
      calls.mounted.push(id)
      const fail = presetBehavior.mountFail && presetBehavior.mountFail[id]
      if (fail) throw new Error(fail)
      return { id }
    },
  }
  const ctx = {
    agents: {
      create: async (opts) => {
        const agent = {
          ...fakeAgent({ lateDelayMs: 20, headerTools }),
          ctx: agentCtx,
        }
        calls.agent = agent
        agent.session = { ...agent.session, agentPreset: null }
        await opts.setup(agentCtx, agent)
        return { agent }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'fake', model: 'fake-model' }) },
    sessions: { flush: async () => {} },
    get(name) {
      if (name === 'agentPresets') return withPresetService ? presets : undefined
      if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow } }) }
      return undefined
    },
  }
  return { ctx, calls, visibleTools: () => visibleTools }
}

test('runner：默认装配精简预设 dsh-kb-bot，并把全局多余工具收敛到五件套', async () => {
  const { ctx, calls, visibleTools } = makeHostCtx({
    extraTools: [{ name: 'mcp__heavy__tool', description: 'noise'.repeat(100), parameters: { type: 'object', properties: {} } }],
  })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const item = { id: 'dq-lean1', rel: 'raw/lean.md', kbId: 'main' }
  const res = await run(item, { signal: null, root: ROOT })
  assert.deepStrictEqual(calls.mounted, [KB_PRESET_ID], '默认应挂插件精简预设')
  assert.strictEqual(calls.restricted.length, 1, '应调用 tools.restrict 收敛继承的全局工具')
  assert.deepStrictEqual(calls.restricted[0].allow, LEAN_TOOL_NAMES)
  assert.deepStrictEqual(visibleTools().map((t) => t.name), LEAN_TOOL_NAMES)
  assert.ok(calls.assembled >= 2, '收敛前 + 预检各组装一次')
  assert.ok(res.diag.includes(`preset=${KB_PRESET_ID}`))
  assert.ok(res.diag.includes('est='), 'diag 应带上下文预估')
})

test('runner：显式设置自定义预设时优先挂载且不强制收敛', async () => {
  const { ctx, calls } = makeHostCtx()
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: 'custom' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  await run({ id: 'dq-custom', rel: 'raw/c.md', kbId: 'main' }, { signal: null, root: ROOT })
  assert.deepStrictEqual(calls.mounted, ['custom'])
  assert.strictEqual(calls.restricted.length, 0)
})

test('runner：精简预设不可用时回退宿主默认预设，不误用 restrict', async () => {
  const { ctx, calls } = makeHostCtx({ presetBehavior: { leanBroken: true } })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  await run({ id: 'dq-fallback', rel: 'raw/f.md', kbId: 'main' }, { signal: null, root: ROOT })
  assert.deepStrictEqual(calls.mounted, ['standard'])
  assert.strictEqual(calls.restricted.length, 0)
})

test('runner：上下文超限抛 ContextLimitError（不进入 followup、不设 sessionId）', async () => {
  const { ctx, calls } = makeHostCtx({ contextWindow: 512 })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const item = { id: 'dq-ctx-over', rel: 'raw/huge.md', kbId: 'main' }
  await assert.rejects(
    () => run(item, { signal: null, root: ROOT }),
    (e) => e instanceof queueCore.ContextLimitError && /上下文超限/.test(e.message) && /512/.test(e.message)
  )
  assert.strictEqual(item.sessionId, undefined)
  assert.ok(calls.mounted.includes(KB_PRESET_ID))
})

test('runner：所有候选预设都挂载失败 → 抛 ExecutorUnavailableError（保留最后错误、不 followup）', async () => {
  const { ctx, calls } = makeHostCtx({
    presetBehavior: { mountFail: { [KB_PRESET_ID]: 'lean mount failed', standard: 'default mount failed' } },
  })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const item = { id: 'dq-allfail', rel: 'raw/allfail.md', kbId: 'main' }
  await assert.rejects(
    () => run(item, { signal: null, root: ROOT }),
    (e) => e instanceof queueCore.ExecutorUnavailableError
      && /default mount failed/.test(e.message)
      && e.cause instanceof Error
      && e.cause.message === 'default mount failed'
  )
  assert.deepStrictEqual(calls.mounted, [KB_PRESET_ID, 'standard'])
  assert.strictEqual(item.sessionId, undefined, '无可用预设时不应回填 sessionId')
  assert.strictEqual(calls.agent.followupCount, 0, '挂载失败不得进入 followup')
})

test('runner：精简预设 mount 失败但宿主默认预设挂载成功 → 正常返回（fallback-success）', async () => {
  const { ctx, calls } = makeHostCtx({
    presetBehavior: { mountFail: { [KB_PRESET_ID]: 'lean mount failed' } },
  })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const item = { id: 'dq-fallback-mount', rel: 'raw/fm.md', kbId: 'main' }
  const res = await run(item, { signal: null, root: ROOT })
  assert.deepStrictEqual(calls.mounted, [KB_PRESET_ID, 'standard'])
  assert.strictEqual(calls.restricted.length, 0, '回退到宿主预设后不得套用精简 allow 列表')
  assert.ok(item.sessionId && item.sessionId.startsWith('kb-distill-'))
  assert.ok(res.tail.includes('{"pages"'))
  assert.ok(res.diag.includes('preset=standard'))
})

test('runner：旧宿主无 agentPresets 服务 → 兼容路径继续运行（不抛错、不 restrict）', async () => {
  const { ctx, calls } = makeHostCtx({ withPresetService: false })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const item = { id: 'dq-oldhost', rel: 'raw/old.md', kbId: 'main' }
  const res = await run(item, { signal: null, root: ROOT })
  assert.deepStrictEqual(calls.mounted, [])
  assert.strictEqual(calls.restricted.length, 0)
  assert.ok(item.sessionId && item.sessionId.startsWith('kb-distill-'))
  assert.ok(res.tail.includes('{"pages"'))
})

test('runner：diag 的 toolsSchema 取 request/header 实际工具数（0.3 CUA 注入不误报 5）', async () => {
  const { ctx } = makeHostCtx({ headerTools: 6 })
  const run = createAgentRunner({ ctx, rootAbs: ROOT, readAuto: () => ({ preset: '' }), logger, presetRegistrar: { ready: Promise.resolve(true) } })
  const res = await run({ id: 'dq-header', rel: 'raw/h.md', kbId: 'main' }, { signal: null, root: ROOT })
  assert.ok(res.diag.includes('toolsSchema=6'), `diag 应报实际 6 个工具：${res.diag}`)
  assert.ok(res.diag.includes('headerBytes='), 'diag 应带实际请求头字节数')
})
