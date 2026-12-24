'use strict'

/**
 * Host-plane test: the /{prefix}/api route must sit behind the connection
 * trust fence (Host/Origin + browser auth) — cross-site calls get refused
 * with the rejection status before reaching any endpoint logic.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const plugin = require('../src/index.js')

function makeHarness(t, { rejection, hasRejection = true, config = '{}' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-host-'))
  const prevRoot = process.env.DSH_KB_ROOT
  const prevHome = process.env.DSH_HOME
  process.env.DSH_KB_ROOT = path.join(base, 'kb')
  process.env.DSH_HOME = path.join(base, 'home')

  const routes = []
  const routeTable = new Map()
  const disposables = []
  const webServer = {
    register(route) {
      const key = `${route.kind}:${route.path}`
      if (routeTable.has(key)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
      routeTable.set(key, route)
      routes.push(route)
      return () => {
        if (!routeTable.has(key)) return
        routeTable.delete(key)
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
  }

  function applyOnce() {
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      settings: { describe: () => [{ ns: 'dsh-kb', value: { autoDistill: {} } }] },
      connection: hasRejection ? { requestRejection: () => rejection } : {},
      effect: (factory) => { const d = factory(); if (typeof d === 'function') disposables.push(d); return d },
      on: () => () => {},
      get: () => undefined,
      sessions: {},
      webServer,
    }
    plugin.apply(ctx, config)
    return ctx
  }

  applyOnce()

  // apply() schedules a sweep setTimeout and registers its clearer via
  // ctx.effect; without running those cleanups the pending timer keeps
  // `node --test` alive after the assertions pass. t.after(dispose) clears it.
  const dispose = async () => {
    while (disposables.length) {
      const d = disposables.pop()
      try { await d() } catch {}
    }
  }
  t.after(async () => {
    await dispose()
    if (prevRoot === undefined) delete process.env.DSH_KB_ROOT
    else process.env.DSH_KB_ROOT = prevRoot
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { routes, routeTable, webServer, dispose, apply: applyOnce }
}

function fakeReq(url) { return { method: 'GET', url, headers: {} } }
function fakeRes() {
  const res = { statusCode: null, body: null }
  res.writeHead = (status) => { res.statusCode = status }
  res.end = (payload) => { res.body = payload }
  return res
}

test('plugin injects the connection service for the trust fence', () => {
  assert.ok(plugin.inject.includes('connection'))
})

test('every route sits behind the connection trust fence', async (t) => {
  const { routes } = makeHarness(t, { rejection: 401 })
  assert.ok(routes.length >= 1)
  for (const route of routes) {
    const res = fakeRes()
    await route.handler(fakeReq('/dsh-kb/api'), res)
    assert.equal(res.statusCode, 401, 'unauthenticated request must be refused')
  }
})

test('fenced route serves requests once the fence allows', async (t) => {
  const { routes } = makeHarness(t, { rejection: undefined })
  const res = fakeRes()
  await routes[0].handler(fakeReq('/dsh-kb/api/status'), res)
  assert.notEqual(res.statusCode, 401, 'allowed request must not be refused by the fence')
  assert.equal(res.statusCode, 200)
})

test('DSH 0.3 compatibility: connection without requestRejection still serves', async (t) => {
  const { routes } = makeHarness(t, { hasRejection: false })
  const res = fakeRes()
  await routes[0].handler(fakeReq('/dsh-kb/api/status'), res)
  assert.equal(res.statusCode, 200, '0.3 宿主无 requestRejection 时不得 400')
  assert.equal(JSON.parse(res.body).ok, true)
})

test('route effect returns the register disposer so hot reload can re-register', async (t) => {
  const { routes, routeTable, dispose, apply } = makeHarness(t, { rejection: undefined })
  assert.equal(routes.length, 1)
  assert.ok(routeTable.has('prefix:/dsh-kb/api'))

  await dispose()
  assert.equal(routes.length, 0, 'dispose 必须注销 /dsh-kb/api 前缀路由')
  assert.ok(!routeTable.has('prefix:/dsh-kb/api'))

  assert.doesNotThrow(() => apply(), '释放后同进程重新启用不得 duplicate')
  assert.equal(routes.length, 1)

  // 未释放直接重复注册仍应被宿主拒绝（验证 fake 与真实 webServer 同语义）
  assert.throws(() => apply(), /duplicate prefix route/)
})
