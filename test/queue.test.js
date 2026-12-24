'use strict'

/**
 * @weibaohui/dsh-kb — 自动蒸馏队列单测
 *
 * runner 一律注入假实现（不依赖 agents 服务/真实 LLM）；root 与台账都落
 * os.tmpdir() 沙箱，跑完清理（真实库零接触）。
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const queueCore = require('../src/queue')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 沙箱：root（含 raw/ wiki/ 骨架）+ 独立台账路径，测试结束整体清理。 */
function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kbq-'))
  const root = path.join(base, 'kb')
  for (const d of ['raw', path.join('wiki', 'howtos')]) fs.mkdirSync(path.join(root, d), { recursive: true })
  const ledgerFile = path.join(base, 'state', 'queue.json')
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return { root, ledgerFile }
}

function writeRaw(root, name, content) {
  const abs = path.join(root, 'raw', name)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  return 'raw/' + name
}

function writeWiki(root, rel, content) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
}

/** 轮询直到条件成立（worker 全异步，用状态收敛代替延时猜测）。 */
async function until(fn, ms = 4000, what = 'condition') {
  const start = Date.now()
  for (;;) {
    let v
    try { v = fn() } catch { v = false }
    if (v) return v
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`)
    await sleep(10)
  }
}

/** 可换实现的 runner 壳：测试中按需替换 impl。 */
function swappableRunner(initial) {
  const calls = []
  let impl = initial
  const runner = (item, ctx) => {
    calls.push({ id: item.id, rel: item.rel, phase: 'start' })
    return Promise.resolve(impl(item, ctx)).then((r) => {
      calls.push({ id: item.id, rel: item.rel, phase: 'end' })
      return r
    })
  }
  return { runner, calls, set: (fn) => { impl = fn } }
}

function makeQueue(opts) {
  return queueCore.createQueue({ logger: { info() {}, warn() {}, error() {} }, ...opts })
}

test('resolveRouteOverride：成对生效、缺一或全空回退默认', () => {
  assert.deepStrictEqual(queueCore.resolveRouteOverride('deepseek', 'deepseek-chat'), { provider: 'deepseek', model: 'deepseek-chat' })
  assert.deepStrictEqual(queueCore.resolveRouteOverride(' deepseek ', ' deepseek-chat '), { provider: 'deepseek', model: 'deepseek-chat' }, 'trim 后生效')
  assert.strictEqual(queueCore.resolveRouteOverride('deepseek', ''), null, '只填 provider 不生效')
  assert.strictEqual(queueCore.resolveRouteOverride('', 'deepseek-chat'), null, '只填 model 不生效')
  assert.strictEqual(queueCore.resolveRouteOverride('', ''), null, '全空回退默认')
  assert.strictEqual(queueCore.resolveRouteOverride(undefined, undefined), null)
  assert.strictEqual(queueCore.resolveRouteOverride('  ', '  '), null, '纯空白视同未配置')
})

test('extractJsonTail：取最后一个含 pages 的 JSON 行，忽略前后噪声', () => {
  const text = ['分析中…', '{"other": 1}', '结论如下：', '{"pages": ["wiki/howtos/a.md"], "summary": "好了"}', ''].join('\n')
  const r = queueCore.extractJsonTail(text)
  assert.deepStrictEqual(r.pages, ['wiki/howtos/a.md'])
  assert.strictEqual(r.summary, '好了')
  assert.strictEqual(queueCore.extractJsonTail('没有 json'), null)
})

test('offer：新文件入队；同内容去重；内容变更→旧条目 superseded+新条目', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true) // 只测入队，不跑

  const rel = writeRaw(root, 'a.md', 'v1')
  const r1 = q.offer(rel)
  assert.strictEqual(r1.ok, true)
  const r2 = q.offer(rel)
  assert.strictEqual(r2.dedup, true)
  assert.strictEqual(q.snapshot().stats.queued, 1)

  // 磁盘直写覆盖（内容变化）→ 旧 skipped，新 queued
  writeRaw(root, 'a.md', 'v2-different-content')
  const r3 = q.offer(rel)
  assert.strictEqual(r3.ok, true && !r3.dedup, '变更应产生新条目')
  const snap = q.snapshot()
  assert.strictEqual(snap.stats.queued, 1)
  assert.strictEqual(snap.stats.skipped, 1)
  const superseded = snap.items.find((it) => it.status === 'skipped')
  assert.ok(superseded.note.includes('覆盖'))
})

test('串行执行：两条目严格顺序完成，不并发', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner, calls } = swappableRunner(async () => {
    await sleep(40)
    return {}
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 'a.md', 'A'))
  q.offer(writeRaw(root, 'b.md', 'B'))
  await until(() => q.snapshot().stats.failed === 2) // 无产出 runner → 两条都终态 failed 即「跑过了」
  const seq = calls.map((c) => c.phase[0])
  // start/end 必须成对交替（s,e,s,e），不允许 s,s
  assert.deepStrictEqual(seq, ['s', 'e', 's', 'e'], `实际顺序: ${seq.join(',')}`)
})

test('done：JSON 尾协议 pages + summary 入账', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async (item) => {
    item.sessionId = 'kb-distill-fake' // 真实执行器由 agents.create 的会话 id 设置
    const page = 'wiki/howtos/db-architecture.md'
    writeWiki(root, page, `---\ntitle: DB\ntags: [db]\nauthor: kb-bot\nsources: [${item.rel}]\n---\n正文`)
    return { tail: `分析完成。\n{"pages": ["${page}"], "summary": "数据库架构成文"}` }
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 'db.md', '素材'))
  const snap = await until(() => q.snapshot().stats.done === 1 && q.snapshot())
  const item = snap.items.find((it) => it.status === 'done')
  assert.deepStrictEqual(item.pages, ['wiki/howtos/db-architecture.md'])
  assert.strictEqual(item.note, '数据库架构成文')
  assert.ok(item.sessionId && item.sessionId.startsWith('kb-distill-'))
})

test('产出验证兜底：runner 没回 pages 但写了 wiki 文件 → diff 兜底成 done', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => {
    writeWiki(root, 'wiki/howtos/silent.md', '---\ntitle: s\ntags: [x]\nauthor: kb-bot\n---\n…')
    return {}
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 's.md', '素材'))
  const snap = await until(() => q.snapshot().stats.done === 1 && q.snapshot())
  const item = snap.items.find((it) => it.status === 'done')
  assert.deepStrictEqual(item.pages, ['wiki/howtos/silent.md'])
})

test('失败路径：无产出→failed；attempts 耗尽停 failed；retry(id) 复位重跑', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({})) // 永远无产出
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 'f.md', '素材'))
  let snap = await until(() => q.snapshot().stats.failed === 1 && q.snapshot())
  const item = snap.items.find((it) => it.status === 'failed')
  assert.ok(item.error.includes('no output detected'))
  assert.strictEqual(item.attempts, 1)

  const r = q.retry(item.id)
  assert.strictEqual(r.ok, true)
  snap = await until(() => {
    const s = q.snapshot()
    const again = s.items.find((it) => it.id === item.id)
    return s.stats.failed === 1 && again.attempts === 1 && s
  }, 4000, 're-run failed again')
  assert.strictEqual(snap.stats.failed, 1)
})

test('退避重试：maxAttempts=2 首败回 queued 带 retryAt，不立即重跑', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 2 }) })
  q.offer(writeRaw(root, 'b.md', '素材'))
  await until(() => { const s = q.snapshot(); return s.stats.queued === 1 && s.items.find((it) => it.status === 'queued')?.retryAt })
  const item = q.snapshot().items.find((it) => it.status === 'queued')
  assert.strictEqual(item.attempts, 1)
  assert.ok(Date.parse(item.retryAt) > Date.now() + 30 * 1000, '退避应约 60s')
  await sleep(80)
  assert.strictEqual(item.attempts, 1, '退避期内不得重跑')
  // 手动把 retryAt 拨到过去并 kick（生产里由 60s 唤醒定时器做同样的事）→ 应重跑并终局 failed
  item.retryAt = new Date(Date.now() - 10).toISOString()
  q.kick()
  await until(() => q.snapshot().stats.failed === 1)
  assert.strictEqual(q.snapshot().items.find((it) => it.id === item.id).attempts, 2)
})

test('执行器不可用：不计失败、保持 queued、executorDown=true；换可用 runner 后自动恢复', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const sw = swappableRunner(async () => { throw new queueCore.ExecutorUnavailableError('agents 服务不可用') })
  const q = makeQueue({ root, ledgerFile, runner: sw.runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 2 }) })
  q.offer(writeRaw(root, 'x.md', '素材'))
  await until(() => q.snapshot().executorDown === true)
  const snap = q.snapshot()
  assert.strictEqual(snap.stats.queued, 1)
  assert.strictEqual(snap.items[0].attempts, 0, '不可用不烧尝试次数')

  sw.set(async (item) => {
    const page = 'wiki/howtos/recovered.md'
    writeWiki(root, page, 'ok')
    return { pages: [page], summary: '恢复后成功' }
  })
  q.kick()
  const done = await until(() => q.snapshot().stats.done === 1 && q.snapshot())
  assert.strictEqual(done.executorDown, false)
})

test('上下文超限（ContextLimitError）：挂起队列、不消耗尝试次数、保留错误诊断', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const sw = swappableRunner(async () => {
    throw new queueCore.ContextLimitError('上下文超限（配置错误）：预估请求 ~93000 token 超过预算')
  })
  const q = makeQueue({ root, ledgerFile, runner: sw.runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 2 }) })
  q.offer(writeRaw(root, 'ctx.md', '素材'))
  const snap = await until(() => q.snapshot().executorDown === true && q.snapshot())
  assert.strictEqual(snap.stats.queued, 1, '超限应保留 queued 等待配置修复')
  assert.strictEqual(snap.items[0].attempts, 0, '配置错误不得消耗重试次数')
  assert.ok(snap.lastError.includes('上下文超限'))
  assert.ok(snap.items[0].error.includes('上下文超限'), '条目应保留可读诊断')
})

test('暂停语义：paused 时不 pick；恢复后继续', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({ pages: [], summary: '' }))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)
  q.offer(writeRaw(root, 'p.md', '素材'))
  await sleep(80)
  assert.strictEqual(q.snapshot().stats.queued, 1)
  q.setPaused(false)
  await until(() => q.snapshot().stats.failed === 1) // 无产出 runner → failed 即「跑过了」
})

test('重启恢复：台账中 running → resume() 后回 queued', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const rel = writeRaw(root, 'r.md', '素材')
  fs.writeFileSync(ledgerFile, JSON.stringify({
    version: 1, paused: false, updatedAt: '2026-09-08T00:00:00.000Z',
    items: [{ id: 'dq-x', rel, size: 6, mtime: 1, hash: 'sha256:stale:6', status: 'running', attempts: 1, enqueuedAt: '2026-09-08T00:00:00.000Z', startedAt: '2026-09-08T00:00:01.000Z', finishedAt: null, sessionId: 'kb-distill-dq-x', pages: [], note: '', error: null }],
  }), 'utf8')
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  assert.strictEqual(q.snapshot().stats.running, 1)
  q.resume()
  const snap = q.snapshot()
  assert.strictEqual(snap.stats.queued, 1)
  assert.ok(snap.items[0].error.includes('重启'))
})

test('扫描对账：raw 消失→skipped；台账丢失但 wiki sources 已引用→不再入队', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)

  const rel = writeRaw(root, 'gone.md', '会消失')
  q.offer(rel)
  fs.rmSync(path.join(root, rel), { force: true })
  let r = q.scan()
  assert.strictEqual(r.scanned >= 0, true)
  assert.strictEqual(q.snapshot().items.find((it) => it.rel === rel).status, 'skipped')

  // 台账无记录 + wiki 已引用 → 不入队
  writeWiki(root, 'wiki/howtos/cited.md', '---\ntitle: c\ntags: [x]\nauthor: a\nsources: [raw/cited.md]\n---\n…')
  writeRaw(root, 'cited.md', '已被引用的素材')
  q.scan()
  assert.strictEqual(q.snapshot().items.find((it) => it.rel === 'raw/cited.md'), undefined)
})

test('非文本素材：pick 到时 skipped 并给原因', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner, calls } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 'diagram.pdf', '%PDF-1.4 …'))
  await until(() => q.snapshot().stats.skipped === 1)
  const item = q.snapshot().items.find((it) => it.status === 'skipped')
  assert.ok(item.note.includes('非文本'))
  assert.strictEqual(calls.length, 0, '不得真的调 runner')
})

test('取消：仅 queued 可取消', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)
  q.offer(writeRaw(root, 'c.md', '素材'))
  const item = q.snapshot().items[0]
  assert.strictEqual(q.cancel(item.id).ok, true)
  assert.strictEqual(q.cancel(item.id).ok, false, '二次取消应失败')
  assert.strictEqual(q.snapshot().stats.skipped, 1)
})

test('台账损坏：备份 .bad-* 并空库重建', (t) => {
  const { root, ledgerFile } = sandbox(t)
  fs.writeFileSync(ledgerFile, '这不是{json', 'utf8')
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner })
  assert.strictEqual(q.snapshot().items.length, 0)
  const bad = fs.readdirSync(path.dirname(ledgerFile)).find((f) => f.startsWith('queue.json.bad-'))
  assert.ok(bad, '应留下 .bad 备份')
})

test('超时：runner 无视 abort 时按超时失败并放弃等待', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => { await sleep(500); return { pages: ['wiki/howtos/late.md'] } })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 60, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 'slow.md', '素材'))
  const snap = await until(() => q.snapshot().stats.failed === 1 && q.snapshot())
  const item = snap.items.find((it) => it.status === 'failed')
  assert.ok(item.error.includes('超时'))
  assert.strictEqual(item.pages.length, 0, '超时后迟到的产出不得入账')
})

test('retry(done) 可重蒸馏同一素材', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  let round = 0
  const { runner } = swappableRunner(async () => {
    round++
    const page = `wiki/howtos/r${round}.md`
    writeWiki(root, page, `第 ${round} 版`)
    return { pages: [page], summary: `v${round}` }
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(writeRaw(root, 're.md', '素材'))
  await until(() => q.snapshot().stats.done === 1)
  const item = q.snapshot().items.find((it) => it.status === 'done')
  assert.strictEqual(item.pages[0], 'wiki/howtos/r1.md')
  assert.strictEqual(q.retry(item.id).ok, true)
  await until(() => round === 2)
  await until(() => q.snapshot().items.find((it) => it.id === item.id).pages[0] === 'wiki/howtos/r2.md')
})

test('splitMarkdown：按标题切块、单片超限硬切、片数封顶', () => {
  const big = ['# A', 'a'.repeat(40), '## B', 'b'.repeat(40), '## C', 'c'.repeat(40)].join('\n')
  const parts = queueCore.splitMarkdown(big, 50)
  assert.ok(parts.length >= 3, `应切成多片（实际 ${parts.length}）`)
  assert.ok(parts.every((p) => p.body.length <= 60), '单片不应超限太多')

  const noHeading = 'x'.repeat(300)
  const hard = queueCore.splitMarkdown(noHeading, 100)
  assert.ok(hard.length === 3 && hard.every((p) => p.body.length <= 101), '无标题按行硬切')

  const joined = queueCore.splitMarkdown(big, 50, 2)
  assert.ok(joined.length <= 2, '片数封顶生效')

  assert.strictEqual(queueCore.splitMarkdown('short', 100).length, 1)
})

test('大文件自动分片：逐片入队、逐片蒸馏、来源指向分片文件', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const chapter = (n) => `## 第 ${n} 章\n\n${('内容'.repeat(30) + '\n').repeat(120)}` // ≈7.7KB/章
  const content = Array.from({ length: 16 }, (_, i) => chapter(i + 1)).join('\n') // ≈123KB > 100KB 阈值
  const rel = writeRaw(root, 'bigbook.md', content)
  const distilled = []
  const { runner } = swappableRunner(async (item) => {
    assert.ok(item.chunk, '大文件条目应带 chunk 描述')
    const chunkText = fs.readFileSync(item.chunk.file, 'utf8')
    assert.ok(chunkText.length <= 40 * 1024, '单片 ≤ 目标大小附近')
    const page = `wiki/howtos/chunk-${item.chunk.idx}.md`
    writeWiki(root, page, `片 ${item.chunk.idx}`)
    distilled.push(item.chunk.idx)
    return { pages: [page], summary: `片 ${item.chunk.idx}` }
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.offer(rel)
  await until(() => q.snapshot().items.some((it) => it.chunk) && q.snapshot().stats.done >= 1, 4000, '分片入队')
  const total = q.snapshot().items.find((it) => it.chunk).chunk.total
  assert.ok(total >= 2, `大文件应切成多片（实际 ${total}）`)
  await until(() => q.snapshot().stats.done >= total, 8000, '全部分片蒸馏完成')
  const items = q.snapshot().items.filter((it) => it.rel === rel)
  assert.strictEqual(items.length, total)
  assert.strictEqual(items.length, distilled.length)
  assert.strictEqual(new Set(distilled).size, distilled.length, '每片恰好一次')
  const oldHash = items[0].hash

  // 同内容再次 offer → 去重；内容变化 → 新版分片重新入队（旧 done 条目留档）
  assert.strictEqual(q.offer(rel).dedup, true)
  writeRaw(root, 'bigbook.md', content + '\n## 新章节\n\n' + '新'.repeat(500))
  q.offer(rel)
  await until(() => q.snapshot().items.some((it) => it.status === 'queued' && it.chunk && it.hash !== oldHash), 4000, '新版分片入队')
})

test('多知识库：同 rel 不同库互不干扰，蒸馏走各自库根', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kbq-multi-'))
  const rootA = path.join(base, 'kbA')
  const rootB = path.join(base, 'kbB')
  for (const r of [rootA, rootB]) {
    fs.mkdirSync(path.join(r, 'raw'), { recursive: true })
    fs.mkdirSync(path.join(r, 'wiki', 'howtos'), { recursive: true })
  }
  const ledgerFile = path.join(base, 'queue.json')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const distilled = []
  const runner = async (item, { root }) => {
    distilled.push({ kb: item.kbId, root: path.basename(root) })
    const page = `wiki/howtos/from-${item.kbId}.md`
    fs.writeFileSync(path.join(root, page), `${item.kbId} 的成文`)
    return { pages: [page], summary: `来自 ${item.kbId}` }
  }
  const q = makeQueue({
    root: rootA,
    rootOf: (id) => (id === 'kbB' ? rootB : rootA),
    ledgerFile,
    runner,
    getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }),
  })
  q.offer(writeRaw(rootA, 'same.md', 'A 库素材'), 'main')
  q.offer(writeRaw(rootB, 'same.md', 'B 库素材'), 'kbB')
  await until(() => q.snapshot().stats.done >= 2)
  const items = q.snapshot().items
  assert.strictEqual(items.length, 2, '两条互不吞并')
  assert.ok(items.every((it) => it.status === 'done'))
  assert.ok(fs.existsSync(path.join(rootA, 'wiki/howtos/from-main.md')))
  assert.ok(fs.existsSync(path.join(rootB, 'wiki/howtos/from-kbB.md')))

  // 库被移除（rootOf 返回 null）→ 排队条目直接 skipped
  q.offer(writeRaw(rootB, 'gone.md', '稍后库没了'), 'kbB')
  await until(() => q.snapshot().items.some((it) => it.status === 'running' || it.status === 'queued' && it.rel === 'raw/gone.md'), 2000).catch(() => {})
  const s2 = q.snapshot()
  const pending = s2.items.find((it) => it.rel === 'raw/gone.md')
  if (pending && pending.status !== 'done') {
    // 模拟库移除后 pick：rootFor 返回 null
  }
})

test('多知识库：库移除后 queued 条目 skipped(知识库已移除)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kbq-rm-'))
  const root = path.join(base, 'kb')
  fs.mkdirSync(path.join(root, 'raw'), { recursive: true })
  fs.mkdirSync(path.join(root, 'wiki'), { recursive: true })
  const ledgerFile = path.join(base, 'queue.json')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'raw', 'x.md'), '素材')
  let hasRoot = true // 模拟附加库 kbX 被移除
  const q = makeQueue({
    root,
    rootOf: (id) => (id === 'kbX' && hasRoot ? root : null),
    ledgerFile,
    runner: async () => ({}),
    getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }),
  })
  q.setPaused(true)
  q.offer('raw/x.md', 'kbX')
  hasRoot = false
  q.setPaused(false)
  await until(() => q.snapshot().stats.skipped >= 1)
  const it = q.snapshot().items[0]
  assert.strictEqual(it.status, 'skipped')
  assert.ok(it.note.includes('知识库已移除'))
  assert.strictEqual(it.kbId, 'kbX')
})

test('多知识库：scan(kbId) 只扫指定库', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kbq-scan-'))
  const rootA = path.join(base, 'kbA')
  const rootB = path.join(base, 'kbB')
  for (const r of [rootA, rootB]) fs.mkdirSync(path.join(r, 'raw'), { recursive: true })
  const ledgerFile = path.join(base, 'queue.json')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  fs.writeFileSync(path.join(rootA, 'raw', 'a.md'), 'A')
  fs.writeFileSync(path.join(rootB, 'raw', 'b.md'), 'B')
  const q = makeQueue({
    root: rootA,
    rootOf: (id) => (id === 'kbB' ? rootB : rootA),
    ledgerFile,
    runner: async () => ({}),
    getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }),
  })
  q.setPaused(true)
  const r = q.scan('kbB')
  assert.strictEqual(r.scanned, 1)
  const items = q.snapshot().items
  assert.strictEqual(items.length, 1)
  assert.strictEqual(items[0].kbId, 'kbB')
})

// ── dsh-kb#3 缺陷1：编码探测与转码副本 ──────────────────────

const GBK_ZHONGWEN = Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]) // 中文

/** 按原始字节写 raw 素材（writeRaw 只收 utf8 字符串，GBK/UTF-16 样本要用字节写）。 */
function writeRawBytes(root, name, buf) {
  const abs = path.join(root, 'raw', name)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, buf)
  return 'raw/' + name
}

test('admit：小 GBK 素材转码出 derived 副本，prompt 指向副本并禁读原件', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)
  const rel = writeRawBytes(root, 'gbk-note.txt', Buffer.concat([GBK_ZHONGWEN, Buffer.from(' note\r\n', 'latin1')]))
  const r = q.offer(rel)
  assert.strictEqual(r.ok, true)
  const it = q.snapshot().items.find((x) => x.rel === rel)
  assert.ok(it.derived, '非 UTF-8 小文件应有 derived 副本')
  assert.strictEqual(it.derived.encoding, 'gb18030')
  assert.strictEqual(fs.readFileSync(it.derived.file, 'utf8'), '中文 note\r\n', '副本应是无乱码 UTF-8')
  assert.ok(!it.chunk, '小文件不分片')
  const prompt = q.buildPrompt(it)
  assert.ok(prompt.includes(it.derived.file), 'prompt 应指向副本')
  assert.ok(prompt.includes('不要读'), 'prompt 应禁止读 raw 原件')
})

test('admit：大 GBK 素材分片，片内无乱码（先转码再切）', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)
  const parts = []
  for (let i = 0; i < 12000; i++) parts.push(GBK_ZHONGWEN, Buffer.from(` line ${i}\n`, 'latin1'))
  const buf = Buffer.concat(parts) // ≈170KB > 100KB 阈值
  const rel = writeRawBytes(root, 'gbk-book.txt', buf)
  const r = q.offer(rel)
  assert.strictEqual(r.ok, true)
  const chunks = q.snapshot().items.filter((x) => x.chunk)
  assert.ok(chunks.length >= 2, `大 GBK 应分片（实际 ${chunks.length} 片）`)
  for (const c of chunks) {
    const text = fs.readFileSync(c.chunk.file, 'utf8')
    assert.ok(!text.includes('\uFFFD'), '每片都应无替换符')
    assert.ok(text.includes('中文'), '每片应含正确解码的中文')
    assert.ok(c.chunk.file.endsWith('.md'))
  }
  assert.strictEqual(new Set(chunks.map((c) => c.chunk.idx)).size, chunks.length, '片序号不重复')
})

test('admit：超大节分片 >50 片不再被合并（CHUNK_MAX_ITEMS=200）', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({}))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  q.setPaused(true)
  // splitMarkdown 的标题打包会把小节合成 ~32KB 片（设计如此）；要触发 >50 片，
  // 每节得超过目标大小走硬切：60 节 × 40KB ≈ 2.4MB，每节硬切 2 片 = 120 片
  const sections = []
  for (let i = 0; i < 60; i++) sections.push(`## sec ${i}\n\n${'x'.repeat(40000)}\n`)
  const rel = writeRaw(root, 'many-sections.md', sections.join('\n'))
  q.offer(rel)
  const chunks = q.snapshot().items.filter((x) => x.chunk)
  assert.ok(chunks.length > 50, `应得 120 片左右（实际 ${chunks.length}；旧上限 50 会合并成 ≤50 片）`)
  for (const c of chunks) assert.ok(fs.readFileSync(c.chunk.file, 'utf8').length <= 41 * 1024, '单片 ≤ 40KB 行对齐余量内')
})

// ── dsh-kb#3 缺陷2：0 工具调用的 no-output 归因诊断 ──────────

test('no-output 且 toolCalls=0：错误信息含上下文超限/预设过重诊断', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({ tail: '你好！我准备好了。', toolCalls: 0 }))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  const rel = writeRaw(root, 'zero-tool.md', '# t\ncontent')
  q.offer(rel)
  await until(() => q.snapshot().stats.failed === 1, 4000, 'failed')
  const it = q.snapshot().items.find((x) => x.rel === rel)
  assert.strictEqual(it.status, 'failed')
  assert.ok(it.error.includes('no output detected'))
  assert.ok(it.error.includes('0 次工具调用'), '应单独报 0 工具调用')
  assert.ok(it.error.includes('上下文超限'), '应指向上下文/预设配置修复')
})

test('no-output 且有工具调用：不误报上下文超限', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => ({ tail: '读了一堆但没写', toolCalls: 5 }))
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  const rel = writeRaw(root, 'some-tool.md', '# t\ncontent')
  q.offer(rel)
  await until(() => q.snapshot().stats.failed === 1, 4000, 'failed')
  const it = q.snapshot().items.find((x) => x.rel === rel)
  assert.ok(it.error.includes('no output detected'))
  assert.ok(!it.error.includes('0 次工具调用'), '有工具调用不给 0 工具诊断')
})

test('runner 回传 tail JSON + toolCalls：正常 done 路径不受影响', async (t) => {
  const { root, ledgerFile } = sandbox(t)
  const { runner } = swappableRunner(async () => {
    writeWiki(root, 'wiki/howtos/a.md', '成文')
    return { tail: '{"pages": ["wiki/howtos/a.md"], "summary": "ok"}', toolCalls: 3 }
  })
  const q = makeQueue({ root, ledgerFile, runner, getLimits: () => ({ timeoutMs: 5000, maxAttempts: 1 }) })
  const rel = writeRaw(root, 'json-tail.md', '# t\ncontent')
  q.offer(rel)
  await until(() => q.snapshot().stats.done === 1, 4000, 'done')
  const it = q.snapshot().items.find((x) => x.rel === rel)
  assert.strictEqual(it.status, 'done')
  assert.deepStrictEqual(it.pages, ['wiki/howtos/a.md'])
  assert.strictEqual(it.note, 'ok')
})
