'use strict'

/**
 * dsh-kb#3 缺陷2：插件 apply 时注册精简预设 dsh-kb-bot，并在卸载时注销（HMR 不残留）。
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const plugin = require('../src/index.js')
const { KB_PRESET_ID } = plugin

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 1000) {
  const start = Date.now()
  for (;;) {
    if (fn()) return
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition')
    await sleep(5)
  }
}

function makeApplyHarness(t, { useInject = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-preset-'))
  const prevRoot = process.env.DSH_KB_ROOT
  const prevHome = process.env.DSH_HOME
  process.env.DSH_KB_ROOT = path.join(base, 'kb')
  process.env.DSH_HOME = path.join(base, 'home')

  const calls = { registered: [], unregistered: false, injected: [] }
  const presets = {
    register: async (def) => {
      calls.registered.push(def)
      return async () => { calls.unregistered = true }
    },
    resolve: async (id) => ({ id: id === undefined ? 'standard' : id }),
    mount: async () => ({ id: KB_PRESET_ID }),
  }
  const disposables = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    settings: { describe: () => [{ ns: 'dsh-kb', value: { autoDistill: {} } }] },
    connection: { requestRejection: () => undefined },
    effect: (factory) => { const d = factory(); if (typeof d === 'function') disposables.push(d); return d },
    on: () => () => {},
    get: (name) => (!useInject && name === 'agentPresets' ? presets : undefined),
    inject: useInject
      ? (deps, cb) => {
        calls.injected.push(deps)
        cb({ get: (name) => (name === 'agentPresets' ? presets : undefined) })
      }
      : undefined,
    sessions: {},
    webServer: { register: () => () => {} },
  }
  plugin.apply(ctx, {})

  t.after(async () => {
    while (disposables.length) {
      const d = disposables.pop()
      try { await d() } catch {}
    }
    if (prevRoot === undefined) delete process.env.DSH_KB_ROOT
    else process.env.DSH_KB_ROOT = prevRoot
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { calls, disposables }
}

test('apply 注册精简预设 dsh-kb-bot，卸载时调用返回的 disposer', async (t) => {
  const { calls, disposables } = makeApplyHarness(t)
  await until(() => calls.registered.length === 1)
  const def = calls.registered[0]
  assert.strictEqual(def.id, KB_PRESET_ID)
  assert.ok(Array.isArray(def.plugins))
  const byName = new Map(def.plugins.map((p) => [p.name, p]))
  assert.deepStrictEqual(byName.get('@deepseek-ai/dsh-tool-fs').config, {
    read: true, readImage: false, write: true, edit: true, applyPatch: false,
  })
  assert.strictEqual(byName.get('@deepseek-ai/dsh-tool-fs-search').config.sampleOverCapGlobResults, false)
  assert.strictEqual(byName.get('@deepseek-ai/dsh-persona').config.complete, true)
  assert.strictEqual(byName.get('@deepseek-ai/dsh-persona').config.includeRuntimeContext, false)

  while (disposables.length) {
    const d = disposables.pop()
    await d()
  }
  assert.strictEqual(calls.unregistered, true, '插件卸载必须注销预设，避免 HMR 后 duplicate')
})

test('apply 时 agentPresets 尚未就绪：经 ctx.inject 延迟注册', async (t) => {
  const { calls } = makeApplyHarness(t, { useInject: true })
  await until(() => calls.registered.length === 1)
  assert.deepStrictEqual(calls.injected, [['agentPresets']])
  assert.strictEqual(calls.registered[0].id, KB_PRESET_ID)
})
