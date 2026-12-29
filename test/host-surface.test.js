import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import YAML from 'yaml'
import { setItemFolders } from '../lib/store.js'
import { loadPreference } from '../lib/preference.js'

// 测试自清（终审 #21）：家目录登记进 homes；makeCtx 的 provide 顺手记下每次 apply 开出的
// 库句柄——Windows 上 node:sqlite 句柄不关，rmSync 会 EPERM，所以收尾先关库再删目录。
// 断言都在测试体内读目录，after 晚于它们跑，没有断言还要回头读这里。
const homes = []
const dbs = []
const freshHome = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'baleen-host-'))
  homes.push(d)
  return d
}
after(() => {
  for (const db of dbs) db.close()
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true })
})

function fakeRes() {
  return {
    code: 0, headers: null, body: '',
    writeHead(code, headers) { this.code = code; this.headers = headers },
    end(s) { this.body = s }
  }
}

/** 假请求直接给 rawBody，不 mock EventEmitter（readBody 两种都吃） */
const bodyOf = (o) => ({ rawBody: JSON.stringify(o) })

function makeCtx(home, { withServer = true, timers = [] } = {}) {
  const provided = new Map()
  const effects = []
  const disposes = []
  const registered = []
  // M3 起工具面与注入段走 ctx.inject([服务名], 回调)（dsh-mneme 在当前宿主的实测形态）：
  // 这里记录声明即可，注册与注入行为分别在 test/tools.test.js 与 test/inject.test.js 里测
  const injects = []
  const webServer = withServer ? { register: (def) => { registered.push(def); return () => { def.__disposed = true } } } : undefined
  const logs = []
  process.env.BALEEN_HOME = home
  return {
    registered, provided, effects, disposes, logs, timers, injects,
    get: (n) => (n === 'webServer' ? webServer : undefined),
    on: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn) },
    inject: (services, callback) => { injects.push({ services, callback }) },
    webServer,
    provide: (n, v) => { provided.set(n, v); if (n === 'baleen' && v && v.db) dbs.push(v.db) },
    effect: (fn, label) => {
      const d = fn()
      effects.push(label)
      if (typeof d === 'function') disposes.push(d)
    },
    setInterval: (fn, ms) => { timers.push({ kind: 'set', ms }); return { id: timers.length } },
    clearInterval: (h) => { timers.push({ kind: 'clear', h }) },
  }
}

test('宿主半导出形状固定', async () => {
  const host = await import('../index.js')
  assert.equal(host.name, 'dsh-baleen')
  // M3 起 inject 带 'tools'：工具面由 lib/tools.js 注册，collect/folder/feedback/run 永不进清单
  assert.deepEqual(host.inject, ['tools', 'systemPrompt', 'webServer'])
  assert.equal(typeof host.apply, 'function')
})

test('package.json 的宿主契约：engines.dsh 写明兼容范围，客户端不声明失效的注入包', async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  // 宿主按 engines.dsh 判兼容（含预发布），缺了就等于「任意版本都加载」，0.4 的接口变化不会被拦
  assert.equal(pkg.engines?.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  // 客户端只 require react（基线模块），不 import 任何宿主服务；inject 指向不存在的包会被加载器静默跳过
  assert.equal(pkg.dsh?.client?.inject, undefined)
})

test('apply 建好家目录、库与偏好文件，并注册服务与前缀路由', async () => {
  const home = freshHome()
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  const baleen = apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  assert.ok(fs.existsSync(path.join(home, 'baleen.sqlite')), '库没落在指定家目录')
  assert.ok(fs.existsSync(path.join(home, 'preference.yaml')), '偏好模板没生成')
  assert.ok(fs.existsSync(path.join(home, 'out')), 'ensureHome 没建 out/')
  assert.equal(ctx.provided.get('baleen'), baleen)
  assert.deepEqual(ctx.registered.map(r => r.path), ['/api/dsh-baleen'])
  assert.equal(ctx.registered[0].kind, 'prefix')
  // 路由带写动作（collect/folder/run/feedback），鉴权必须显式要 required，不靠宿主缺省
  assert.equal(ctx.registered[0].auth, 'required')
  assert.deepEqual(ctx.effects, ['dsh-baleen: api', 'dsh-baleen: service', 'dsh-baleen: scheduler', 'dsh-baleen: xhs-mcp'])
})

test('GET /state 返回可渲染的状态，家目录写成占位符', async () => {
  const home = freshHome()
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const res = fakeRes()
  await ctx.registered[0].handler({ url: '/api/dsh-baleen/state', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.home, '<HOME>')
  assert.deepEqual(body.counts, { new: 0, judged: 0, digest: 0, archived: 0, total: 0 })
  assert.equal(body.digest_count, 0)
  assert.deepEqual(body.digests, [], 'M3 起 /state 带最近汇报（stats 已解成对象）；空库就是空数组')
  assert.deepEqual(body.sources, [])
  assert.deepEqual(body.preference_errors, [])
  assert.equal(body.last_run, null)
})

test('GET /items 消毒查询参数；未知路由 404；不把宿主拖崩', async () => {
  const home = freshHome()
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const h = ctx.registered[0].handler
  const r1 = fakeRes()
  await h({ url: '/api/dsh-baleen/items?limit=7', method: 'GET' }, r1)
  assert.equal(r1.code, 200)
  assert.deepEqual(JSON.parse(r1.body).items, [])
  const rAbc = fakeRes()
  await h({ url: '/api/dsh-baleen/items?limit=abc&offset=-5', method: 'GET' }, rAbc)
  assert.equal(rAbc.code, 200)                                    // 参数写坏按默认值走，不是 500
  assert.deepEqual(JSON.parse(rAbc.body).items, [])
  const r2 = fakeRes()
  await h({ url: '/api/dsh-baleen/nope', method: 'GET' }, r2)
  assert.equal(r2.code, 404)
  const r3 = fakeRes()
  await h({ url: null, method: 'GET' }, r3)   // 畸形请求也走"没有这条路由"，不抛
  assert.equal(r3.code, 404)
})

// 终审 #11 的防回退钉子：既有 /items 测试全是空库断言 []，limit 的语义根本没被罩住。
// num() 现状即正确（缺席走默认 100，limit=0 明确取空），这两条首发即绿，钉住别退。
test('GET /items 不带 limit 时非空：缺席走默认值，不是被 Number(null) 收成 0', async () => {
  const { h, baleen } = await apiOf(freshHome())
  seedItem(baleen, { external_id: 'a' })
  seedItem(baleen, { external_id: 'b' })
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/items', method: 'GET' }, res)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).items.length, 2, '不带 limit 拿到空列表，列表页就成了白纸')
})

test('GET /items?limit=0 明确取空：0 是合法的限量值，不是被当成缺席', async () => {
  const { h, baleen } = await apiOf(freshHome())
  seedItem(baleen)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/items?limit=0', method: 'GET' }, res)
  assert.equal(res.code, 200)
  assert.deepEqual(JSON.parse(res.body).items, [])
})

test('POST /run 走一次调度；没有源时也是 done，且没有网络请求', async () => {
  const home = freshHome()
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const res = fakeRes()
  await ctx.registered[0].handler({ url: '/api/dsh-baleen/run', method: 'POST' }, res)
  const body = JSON.parse(res.body)
  assert.equal(body.skipped, false)
  assert.equal(body.status, 'done')
  assert.equal(body.state.last_run.status, 'done')
  assert.equal(body.state.gaps.total_dropped, 0)     // gaps 必须落库并回传，「今天」靠它写诚实的那行
})

test('拿不到 webServer 时不抛，只记一条错误日志', async () => {
  const home = freshHome()
  const ctx = makeCtx(home, { withServer: false })
  const { apply } = await import('../index.js')
  const baleen = apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  assert.equal(ctx.registered.length, 0)
  const logFile = path.join(home, 'logs', 'diagnostics.jsonl')
  assert.match(fs.readFileSync(logFile, 'utf8'), /no_webserver/)
  assert.equal(baleen.state().home, '<HOME>')
})

test('effect 的 dispose 会清掉定时器（禁用插件后不再偷偷抓取）', async () => {
  const home = freshHome()
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, tickMin: 2, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  assert.deepEqual(ctx.timers.filter(t => t.kind === 'set').map(t => t.ms), [120000])
  for (const d of ctx.disposes) d()
  assert.equal(ctx.timers.filter(t => t.kind === 'clear').length, 1)
})

test('启动就把偏好里的源镜像进表（不用等第一轮跑完）', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), [
    'version: 1',
    'sources:',
    '  - id: blog-a',
    '    type: rss',
    '    url: https://example.com/feed',
    '    interval_min: 720',
    '    weight: 0.8',
    ''
  ].join('\n'))
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  const baleen = apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const s = baleen.state()
  assert.deepEqual(s.sources.map(x => x.id), ['blog-a'])
  assert.equal(s.sources[0].interval_min, 720)
  assert.equal(s.sources[0].cursor, null)
})

test('POST /feedback 只改 tuning，themes 与 sources 原样不动', async () => {
  const home = freshHome()
  const yaml = [
    'version: 1',
    'themes:',
    '  - group: AI',
    '    any: [MCP]',
    '    weight: 1.0',
    'sources:',
    '  - id: blog-a',
    '    type: rss',
    '    url: https://example.com/feed',
    ''
  ].join('\n')
  fs.writeFileSync(path.join(home, 'preference.yaml'), yaml)
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const res = fakeRes()
  await ctx.registered[0].handler(
    { url: '/api/dsh-baleen/feedback', method: 'POST', ...bodyOf({ source_id: 'blog-a', action: 'dismiss' }) }, res)
  assert.equal(res.code, 200)
  const out = JSON.parse(res.body)
  assert.deepEqual(out.tuning, { 'blog-a': -0.1 })
  // 用户的 yaml 必须一字未动：YAML 重排会吃掉注释，那两个按钮没资格改他的文件
  assert.equal(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'), yaml)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'tuning.json'), 'utf8')), { 'blog-a': -0.1 })
  // 再点一次是累加，限幅由 bumpTuningFile 管
  const r2 = fakeRes()
  await ctx.registered[0].handler({ url: '/api/dsh-baleen/feedback', method: 'POST', ...bodyOf({ source_id: 'blog-a', action: 'dismiss' }) }, r2)
  assert.deepEqual(JSON.parse(r2.body).tuning, { 'blog-a': -0.2 })
})

test('feedback 的未知动作、缺 source_id、不存在的源都被拒且不写文件', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), 'version: 1\nsources:\n  - id: real\n    type: rss\n    url: https://e.com/f\n')
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  const before = fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8')
  const h = ctx.registered[0].handler
  for (const body of [{ source_id: 'real', action: 'like' }, { action: 'save' }, { source_id: 'ghost', action: 'save' }]) {
    const r = fakeRes()
    await h({ url: '/api/dsh-baleen/feedback', method: 'POST', ...bodyOf(body) }, r)
    assert.equal(r.code, 400, JSON.stringify(body))
    assert.equal(JSON.parse(r.body).ok, false)
  }
  assert.equal(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'), before, '被拒的反馈不该动文件')
  assert.equal(fs.existsSync(path.join(home, 'tuning.json')), false, '被拒的反馈也不该写 tuning.json')
})

test('tick 在窗外不抓取；runNow 无视窗', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'),
    'version: 1\nsources: []\nschedule:\n  windows: ["03:00-03:01"]\n  max_per_run: 5\n')
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  const baleen = apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval })
  assert.deepEqual(baleen.tick(), { skipped: true, why: 'window' })
  const r = await baleen.runNow()
  assert.equal(r.skipped, false)
})

// cfg 透传给 apply（M5 Task 2 起 env-check 要注 spawnImpl 桩，与 fetchImpl 同一手法）
const apiOf = async (home, cfg = {}) => {
  const ctx = makeCtx(home)
  const { apply } = await import('../index.js')
  const baleen = apply(ctx, { now: () => 1000, setInterval: ctx.setInterval, clearInterval: ctx.clearInterval, ...cfg })
  return { h: ctx.registered[0].handler, baleen, ctx }
}

test('GET /folders 至少带回那个删不掉的默认夹', async () => {
  const { h } = await apiOf(freshHome())
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/folders', method: 'GET' }, res)
  const body = JSON.parse(res.body)
  assert.equal(res.code, 200)
  assert.equal(body.ok, true)
  assert.deepEqual(body.folders, [{ id: 1, name: '默认', is_default: 1, count: 0 }])
})

test('POST /folder 建夹：成功就回整个列表', async () => {
  const { h } = await apiOf(freshHome())
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '公共管理' }) }, res)
  const body = JSON.parse(res.body)
  assert.equal(res.code, 200)
  assert.equal(body.folder.name, '公共管理')
  assert.equal(body.folder.is_default, 0)
  assert.deepEqual(body.folders.map(f => f.name), ['默认', '公共管理'])
})

test('建夹的失败路径给的是人话状态码，不是 500', async () => {
  const { h } = await apiOf(freshHome())
  const cases = [
    [{ action: 'create', name: '  ' }, 400, 'bad_name'],
    [{ action: 'create', name: 'x'.repeat(41) }, 400, 'name_too_long'],
    [{ action: 'create', name: '默认' }, 409, 'name_taken'],
    [{ action: 'nope' }, 400, 'unknown_action'],
    [{ action: 'delete', id: 1 }, 403, 'default_folder'],
    [{ action: 'delete', id: 999 }, 404, 'no_folder'],
    [{ action: 'rename', id: 999, name: 'x' }, 404, 'no_folder'],
    [{}, 400, 'unknown_action'],
    [{ action: 'create' }, 400, 'bad_name']
  ]
  for (const [payload, code, error] of cases) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf(payload) }, res)
    assert.equal(res.code, code, JSON.stringify(payload) + ' 的状态码不对')
    assert.equal(JSON.parse(res.body).error, error, JSON.stringify(payload))
    assert.equal(JSON.parse(res.body).ok, false)
  }
})

test('删自建夹：条目一条不少，夹列表变短', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home)
  const created = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '要精读' }) }, created)
  const fid = JSON.parse(created.body).folder.id
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
    VALUES ('s1', 'e1', 'article', 't', 'https://e.com/1', 'full', 1000, 'new')`).run()
  const iid = baleen.db.prepare('SELECT id FROM items').get().id
  setItemFolders(baleen.db, iid, [fid])
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 1, '收藏关系没建起来，下面那句 folder_items == 0 就是永真')
  const del = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'delete', id: fid }) }, del)
  assert.equal(del.code, 200)
  assert.equal(JSON.parse(del.body).folders.length, 1)
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM items').get().n, 1, '删夹把条目删了')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 0)
})

test('folder 事件进日志时只有动作与夹 id，不含夹名也不含标题', async () => {
  const home = freshHome()
  const { h } = await apiOf(home)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '考研专业课' }) }, res)
  // 本仓日志固定落 <home>/logs/diagnostics.jsonl（lib/diag.js 的 makeLogger），不是 <home>/*.log
  const logFile = path.join(home, 'logs', 'diagnostics.jsonl')
  const blob = fs.readFileSync(logFile, 'utf8')
  // 钉死事件名：只匹配 "folder" 子串的话，一个只写 folder_failed 的实现也能过
  assert.match(blob, /"event":"folder"/, '建夹没记日志')
  assert.doesNotMatch(blob, /考研专业课/, '日志里出现了夹名')
})

test('把夹名塞进 id 字段建夹：照样 200，但日志里只许出现 store 给的夹 id', async () => {
  const home = freshHome()
  const { h } = await apiOf(home)
  const res = fakeRes()
  // create 分支从不读 body.id（lib/store.js 的 createFolder 只有 db/raw/now 三个参数），
  // 所以这个字段是纯客户端可控内容：它进了 detail 就是把夹名写进了 diagnostics.jsonl。
  await h({
    url: '/api/dsh-baleen/folder', method: 'POST',
    ...bodyOf({ action: 'create', name: '考研专业课', id: '考研专业课' })
  }, res)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).folder.name, '考研专业课')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"folder"/, '建夹没记日志')
  assert.doesNotMatch(blob, /考研专业课/, '客户端可控的 id 字段被原样写进了日志')
  assert.match(blob, /"detail":"create #2"/, 'detail 里该是 store 返回的夹 id（默认夹占 1，新建的是 2）')
})

const seedItem = (baleen, over = {}) => {
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
    VALUES ('s1', @external_id, 'article', 't', 'https://e.com/x', 'full', 1000, 'new')`)
    .run({ external_id: over.external_id ?? 'e1' })
  return baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
}

test('POST /collect 是全量替换，重复提交同一集合结果不变', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '一' }) }, mk)
  const oneId = JSON.parse(mk.body).folder.id
  const iid = seedItem(baleen)
  const r1 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [oneId] }) }, r1)
  assert.equal(r1.code, 200)
  assert.deepEqual(JSON.parse(r1.body).folder_ids, [oneId])
  const r2 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [oneId, oneId] }) }, r2)
  assert.deepEqual(JSON.parse(r2.body).folder_ids, [oneId], '重复 id 没去重')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 1)
})

test('/collect 的 new_folder 与收藏在同一次请求里做完，不留空夹', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const iid = seedItem(baleen)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [], new_folder: '新起的' }) }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  const created = body.folders.find((f) => f.name === '新起的')
  assert.ok(created, '夹没建成')
  assert.deepEqual(body.folder_ids, [created.id], '夹建好了但条目没进去')
})

test('/collect 的失败路径：夹没了、条目没了、载荷坏了各说各话', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '二' }) }, mk)
  const goneId = JSON.parse(mk.body).folder.id
  const iid = seedItem(baleen)
  // 先删掉它，goneId 才真的是"没了的夹"：下面 410 报的 missing 里才有它。
  // 简报把这一步 delete 写在 r5 之前才执行，可那样 r1 时 goneId 还活着，missing 永远凑不出 [goneId, 999]。
  const del = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'delete', id: goneId }) }, del)
  assert.equal(del.code, 200, '前置删除没成功，goneId 不是"没了的夹"')
  const r1 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [goneId, 999] }) }, r1)
  assert.equal(r1.code, 410)
  assert.deepEqual(JSON.parse(r1.body).missing, [goneId, 999])
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 0, '失败的那次写出了半套关系')

  const r2 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: 99999, folder_ids: [goneId] }) }, r2)
  assert.equal(r2.code, 404)
  assert.equal(JSON.parse(r2.body).error, 'no_item')

  const r3 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid }) }, r3)
  assert.equal(r3.code, 400)
  assert.equal(JSON.parse(r3.body).error, 'bad_payload')

  const r4 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf('坏掉的') }, r4)
  assert.equal(r4.code, 400)

  const r5 = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [], new_folder: '  ' }) }, r5)
  assert.equal(r5.code, 400)
  assert.equal(JSON.parse(r5.body).error, 'bad_name')
})

// 终审 #7：missing 是要回显给面板"哪些夹没了"的清单，同一 id 写两遍就念两遍。
// 去重保首次出现顺序；既有断言 missing: [goneId, 999] 的语义不变。
test('/collect 的 missing 去重：同一夹 id 重复出现只报一次，保首次出现顺序', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '五' }) }, mk)
  const goneId = JSON.parse(mk.body).folder.id
  const iid = seedItem(baleen)
  const del = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'delete', id: goneId }) }, del)
  assert.equal(del.code, 200, '前置删除没成功，goneId 不是"没了的夹"')
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [goneId, goneId, 999] }) }, res)
  assert.equal(res.code, 410)
  assert.deepEqual(JSON.parse(res.body).missing, [goneId, 999], '重复的夹 id 原样带出，面板会念两遍')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 0, '失败的那次写出了半套关系')
})

test('/collect 没带 folder_ids、new_folder 又是空串：400，不清空已有收藏', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const iid = seedItem(baleen)
  const seed = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [1] }) }, seed)
  assert.equal(seed.code, 200, '前置收藏没建起来')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items WHERE item_id = ?').get(iid).n, 1)
  // 空串 new_folder 不是"要建夹"，folder_ids 缺席也不是"清空"。这种没内容的请求必须响：
  // 放过去就是 wanted ?? [] 全量替换——静默抹掉该条目的全部收藏。
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, new_folder: '' }) }, res)
  assert.equal(res.code, 400)
  assert.equal(JSON.parse(res.body).error, 'bad_payload')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items WHERE item_id = ?').get(iid).n, 1, '坏请求把收藏清空了')
})

test('/collect 的 item_id 要整数：true 不再被 Number 收成 1 号条目', async () => {
  const { h, baleen } = await apiOf(freshHome())
  seedItem(baleen) // 1 号条目：Number(true) === 1 泄漏时收藏被写到的就是它
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: true, folder_ids: [1] }) }, res)
  assert.equal(res.code, 400)
  assert.equal(JSON.parse(res.body).error, 'bad_payload')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 0, 'true 被当成 1 号条目写进了收藏')
})

// 终审 #6：folder_ids 的元素此前仍走 .map(Number)，[true] 会被收成"1 号夹"。
// JSON 客户端与面板 view-api 都发数字，字符串与布尔一律响亮拒绝，不做脏转换。
test('/collect 的 folder_ids 元素要整数：true 与字符串 id 一律响亮拒绝', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const iid = seedItem(baleen)
  for (const bad of [[true], ['1']]) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: bad }) }, res)
    assert.equal(res.code, 400, JSON.stringify(bad))
    assert.equal(JSON.parse(res.body).error, 'bad_payload', JSON.stringify(bad))
  }
  // Number(true) === 1、Number('1') === 1：默认夹恰好是 1 号，脏转换放行就是静默收进默认夹
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 0, '脏元素被 Number 收成了真夹写进收藏')
})

test('GET /items?folder= 取该夹条目并带上所属夹，归档的也列得出', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '三' }) }, mk)
  const fid = JSON.parse(mk.body).folder.id
  const keep = seedItem(baleen, { external_id: 'keep' })
  const other = seedItem(baleen, { external_id: 'other' })
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: keep, folder_ids: [fid] }) }, fakeRes())
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: other, folder_ids: [fid] }) }, fakeRes())
  baleen.db.prepare("UPDATE items SET status='archived', archived_reason='stale:20 天前' WHERE id=?").run(other)
  const res = fakeRes()
  await h({ url: `/api/dsh-baleen/items?folder=${fid}`, method: 'GET' }, res)
  const body = JSON.parse(res.body)
  assert.equal(res.code, 200)
  assert.equal(body.items.length, 2, '归档的条目从收藏页消失了')
  assert.deepEqual(body.items.map((i) => i.folders).sort(), [[fid], [fid]])
  assert.deepEqual(body.items[0].folder_names, ['三'])
})

test('/items?folder= 的应答真的带收藏时间：added_at 来自 folder_items 的投影，不是视图自造', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '收过' }) }, mk)
  const fid = JSON.parse(mk.body).folder.id
  const iid = seedItem(baleen)
  const c = fakeRes()
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [fid] }) }, c)
  assert.equal(c.code, 200, '前置收藏没建起来')
  // 把关系时间改成与 fetched_at(1000) 不同的值：added_at 若是从条目列"顺手抄来"的，这里就露馅
  baleen.db.prepare('UPDATE folder_items SET added_at = 4321 WHERE item_id = ?').run(iid)
  const res = fakeRes()
  await h({ url: `/api/dsh-baleen/items?folder=${fid}`, method: 'GET' }, res)
  const body = JSON.parse(res.body)
  const item = body.items.find((i) => i.id === iid)
  assert.ok(item, '条目没在这一夹的应答里')
  assert.equal(typeof item.added_at, 'number', '视图读 item.added_at；取数路径不投影这个字段，每张卡都只能显示（时间未知）')
  assert.equal(item.added_at, 4321, '收藏时间必须是 folder_items.added_at 本身，不是任何条目列的化名')
})

test('/items 的脏 folder 参数当没带，不把 Number 的脏转换喂给 store', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '四' }) }, mk)
  const fid = JSON.parse(mk.body).folder.id
  const iid = seedItem(baleen)
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [fid] }) }, fakeRes())
  // 1 号是默认夹：往里再放一条。folder 若被 Number(true) 之类的脏收成 1，列表会从
  // "全量"缩成这一条——下面的脏值迭代这才真抓得到泄漏，而不是只靠 store 的兜底。
  const inDefault = seedItem(baleen, { external_id: 'def' })
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: inDefault, folder_ids: [1] }) }, fakeRes())
  const one = fakeRes()
  await h({ url: '/api/dsh-baleen/items?folder=1', method: 'GET' }, one)
  assert.equal(one.code, 200)
  assert.deepEqual(JSON.parse(one.body).items.map((i) => i.id), [inDefault], 'folder=1 的正路过滤本身不对')
  // Number('') === 0、Number(true) === 1：脏值不校验就进 store，'' 会变成"筛 0 号夹"（恒空）、
  // 'true' 会变成"筛 1 号夹"。脏值必须当这个参数不存在——视图与不带 folder 时一致。
  for (const dirty of ['', 'true', '-1', '1.5', 'abc']) {
    const res = fakeRes()
    await h({ url: `/api/dsh-baleen/items?folder=${encodeURIComponent(dirty)}`, method: 'GET' }, res)
    assert.equal(res.code, 200, dirty)
    assert.equal(JSON.parse(res.body).items.length, 2, `脏值 folder=${dirty} 被当成了过滤条件`)
  }
})

test('collect 不注册成 agent 工具：inject 只声明 tools 与 webServer，面板动作仍只走路由', async () => {
  const host = await import('../index.js')
  // 收藏三条路由只走面板 → 宿主（AGENTS.md 红线 11）；工具清单恰好六个的逐字钉子在 test/tools.test.js
  assert.deepEqual(host.inject, ['tools', 'systemPrompt', 'webServer'])
})

/* ---------------- M5 Task 1：preference 读写路由（设置页的宿主半） ---------------- */

test('GET /preference 返回 ok/pref/errors，tuning 随之透出（只读展示）', async () => {
  const { h } = await apiOf(freshHome())
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.deepEqual(body.errors, [])
  assert.deepEqual(body.pref.tuning, { source_delta: {} }, 'tuning 要随 GET 透出，设置页只读展示')
  assert.equal(body.pref.require_theme_hit, true)
})

test('GET /preference 在坏文件上把 errors 透出来，pref 仍是完整默认', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), 'schedule:\n  windows: ["7am-9am"]\n')
  const { h } = await apiOf(home)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, false)
  assert.ok(body.errors.some(e => e.startsWith('schedule.windows[0]')), body.errors.join('|'))
  assert.equal(body.pref.schedule.max_per_run, 25, '坏文件上也不许给半份用户配置')
})

test('PUT /preference 每个白名单节的合法值都落盘，新 loadPreference 一致', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), [
    'version: 1',
    'themes:',
    '  - group: 旧组',
    '    any: [旧词]',
    'sources:',
    '  - id: blog-a',
    '    type: rss',
    '    url: https://example.com/feed',
    ''
  ].join('\n'))
  const { h } = await apiOf(home)
  const sections = {
    follow: { feeds: ['https://example.com/rss'] },
    themes: [{ group: 'AI', any: ['MCP'], weight: 1 }],
    redlines: ['广告代理', '引流私聊'],
    schedule: { windows: ['05:00-06:00'], off_peak_only: false, max_per_run: 5, max_per_day: 10 },
    limits: { max_age_days: 7, min_duration_sec: 60, skip_kinds: ['note'] },
    charter: '只收长文',
    require_theme_hit: false,
    inject_prompt: false,
    sidebar_takeover: false,
    sidebar_crop: false,
    fulltext: false
  }
  for (const [section, value] of Object.entries(sections)) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section, value }) }, res)
    assert.equal(res.code, 200, section)
    assert.equal(JSON.parse(res.body).ok, true, section)
    // 读回文件：该节是新值，别人的节（version/sources）原样带走
    const onDisk = YAML.parse(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'))
    assert.deepEqual(onDisk[section], value, section)
    assert.equal(onDisk.version, 1)
    assert.equal(onDisk.sources[0].id, 'blog-a')
    // 重启加载一致：新 loadPreference 看到同一个节
    assert.deepEqual(loadPreference(home).pref[section], value, section)
  }
  // sources 单独验全量替换语义：整个数组换掉
  const res = fakeRes()
  await h({
    url: '/api/dsh-baleen/preference', method: 'PUT',
    ...bodyOf({ section: 'sources', value: [{ id: 'blog-b', type: 'rss', url: 'https://example.org/feed', interval_min: 30 }] })
  }, res)
  assert.equal(res.code, 200)
  const reloaded = loadPreference(home).pref.sources
  assert.deepEqual(reloaded.map(s => s.id), ['blog-b'])
  assert.equal(reloaded[0].interval_min, 30)
  // 原子写不许在目录里留 tmp 残骸
  assert.equal(fs.readdirSync(home).filter(f => f.includes('.tmp-')).length, 0, 'tmp 文件没清干净')
})

test('PUT /preference 校验不过：400 带错误清单，文件一个字节未动', async () => {
  const home = freshHome()
  const yaml0 = 'version: 1\nthemes:\n  - group: 旧组\n    any: [旧词]\nsources:\n  - id: blog-a\n    type: rss\n    url: https://e.com/f\n'
  fs.writeFileSync(path.join(home, 'preference.yaml'), yaml0)
  const { h } = await apiOf(home)
  const before = fs.readFileSync(path.join(home, 'preference.yaml'))
  const bad = [
    { section: 'themes', value: [{ group: 'AI', weight: 9 }] },
    { section: 'sources', value: [{ id: 'a', type: 'rss', url: 'https://x/f' }, { id: 'a', type: 'rss', url: 'https://y/f' }] },
    { section: 'schedule', value: { windows: ['7am-9am'] } },
    { section: 'require_theme_hit', value: 'yes' },
    { section: 'sidebar_crop', value: 'nope' }
  ]
  for (const { section, value } of bad) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section, value }) }, res)
    assert.equal(res.code, 400, section)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, false, section)
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0, section)
  }
  // 错误要点名字段路径，设置页要拿它标到具体行
  const r = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section: 'themes', value: [{ group: 'AI', weight: 9 }] }) }, r)
  assert.ok(JSON.parse(r.body).errors.some(e => e.startsWith('themes[0].weight')), JSON.parse(r.body).errors.join('|'))
  assert.deepEqual(fs.readFileSync(path.join(home, 'preference.yaml')), before, '被拒的 PUT 不许碰文件')
  assert.equal(fs.readdirSync(home).filter(f => f.includes('.tmp-')).length, 0)
})

test('PUT sources 后 sources 表镜像进库（与启动同一套 syncSources）', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), 'version: 1\nsources:\n  - id: blog-a\n    type: rss\n    url: https://e.com/f\n')
  const { h, baleen } = await apiOf(home)
  assert.deepEqual(baleen.state().sources.map(s => s.id), ['blog-a'])
  const res = fakeRes()
  await h({
    url: '/api/dsh-baleen/preference', method: 'PUT',
    ...bodyOf({
      section: 'sources',
      value: [
        { id: 'blog-a', type: 'rss', url: 'https://e.com/f', enabled: false },
        { id: 'yt-1', type: 'yt', url: 'https://www.youtube.com/@x/videos' }
      ]
    })
  }, res)
  assert.equal(res.code, 200)
  const s = baleen.state().sources
  assert.deepEqual(s.map(x => x.id), ['blog-a', 'yt-1'], '写完没有镜像进表，面板要等下一轮才看得到')
  assert.equal(s[0].enabled, false, 'enabled=false 没落库')
  assert.equal(s[1].interval_min, 720, 'interval_min 缺省该走表默认 720')
})

test('PUT tuning / version 一律 400 readonly_section，文件不动', async () => {
  const home = freshHome()
  const yaml0 = 'version: 1\nthemes: []\n'
  fs.writeFileSync(path.join(home, 'preference.yaml'), yaml0)
  const { h } = await apiOf(home)
  for (const section of ['tuning', 'version']) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section, value: {} }) }, res)
    assert.equal(res.code, 400, section)
    assert.equal(JSON.parse(res.body).error, 'readonly_section', section)
  }
  assert.equal(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'), yaml0)
})

test('PUT /preference 的坏载荷：非 JSON、非对象、缺字段、节外节都 400', async () => {
  const { h } = await apiOf(freshHome())
  const cases = [
    [{ rawBody: '坏掉的' }, 'bad_payload'],
    [bodyOf('字符串'), 'bad_payload'],
    [bodyOf({ value: [] }), 'bad_payload'],
    [bodyOf({ section: 'themes' }), 'bad_payload'],
    [bodyOf({ section: 'nope', value: [] }), 'unknown_section'],
    [bodyOf({ section: 'network', value: {} }), 'unknown_section'],
    [bodyOf({ section: 'yt_dlp_path', value: 'x' }), 'unknown_section']
  ]
  for (const [req, error] of cases) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...req }, res)
    assert.equal(res.code, 400, JSON.stringify(req.rawBody ?? ''))
    assert.equal(JSON.parse(res.body).error, error, JSON.stringify(req.rawBody ?? ''))
  }
})

test('PUT /preference 在解析不了的 yaml 上 400，不把用户文件抹成默认', async () => {
  const home = freshHome()
  const broken = 'themes: [\n  unclosed\n'
  fs.writeFileSync(path.join(home, 'preference.yaml'), broken)
  const { h } = await apiOf(home)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section: 'themes', value: [] }) }, res)
  assert.equal(res.code, 400)
  assert.equal(JSON.parse(res.body).error, 'preference_invalid')
  assert.equal(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'), broken, 'PUT 把用户的坏文件抹掉了')
})

test('writePreference 保住用户的首行注释，没有就带回模板那句', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), '# 我的私人配置，别乱动\nversion: 1\nthemes: []\n')
  const { h } = await apiOf(home)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section: 'charter', value: '只收长文' }) }, res)
  assert.equal(res.code, 200)
  assert.ok(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8').startsWith('# 我的私人配置，别乱动\n'), '用户的首行注释被丢了')
  // 没有注释头的文件带回模板那句（apply 建出来的模板本来就带）
  const home2 = freshHome()
  fs.writeFileSync(path.join(home2, 'preference.yaml'), 'version: 1\nthemes: []\n')
  const api2 = await apiOf(home2)
  const res2 = fakeRes()
  await api2.h({ url: '/api/dsh-baleen/preference', method: 'PUT', ...bodyOf({ section: 'charter', value: '只收长文' }) }, res2)
  assert.equal(res2.code, 200)
  assert.ok(fs.readFileSync(path.join(home2, 'preference.yaml'), 'utf8').startsWith('# 改这里'), '没有注释头时该带默认那句')
})

test('POST /tuning-reset 归零 source_delta，之后 /feedback 再 +0.1 正常', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'), 'version: 1\nsources:\n  - id: blog-a\n    type: rss\n    url: https://e.com/f\n')
  const { h } = await apiOf(home)
  const fb = fakeRes()
  await h({ url: '/api/dsh-baleen/feedback', method: 'POST', ...bodyOf({ source_id: 'blog-a', action: 'dismiss' }) }, fb)
  assert.equal(fb.code, 200)
  const before = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'GET' }, before)
  assert.deepEqual(JSON.parse(before.body).pref.tuning.source_delta, { 'blog-a': -0.1 }, '前置：归零前 source_delta 非空')
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/tuning-reset', method: 'POST', ...bodyOf({}) }, res)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  // tuning.json 是按钮的落点、加载合并里 json 赢——不清它，归零就是个谎言
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'tuning.json'), 'utf8')), {}, 'tuning.json 没清')
  const after = fakeRes()
  await h({ url: '/api/dsh-baleen/preference', method: 'GET' }, after)
  assert.deepEqual(JSON.parse(after.body).pref.tuning.source_delta, {})
  // 归零不是报废：按钮再按 +0.1 照常工作
  const again = fakeRes()
  await h({ url: '/api/dsh-baleen/feedback', method: 'POST', ...bodyOf({ source_id: 'blog-a', action: 'save' }) }, again)
  assert.equal(again.code, 200)
  assert.deepEqual(JSON.parse(again.body).tuning, { 'blog-a': 0.1 })
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"tuning_reset"/, '归零没记日志')
  assert.match(blob, /"detail":"清零 1 项"/, 'detail 只带条数')
})

test('tuning-reset 连 yaml 里手写的 source_delta 一起清（没有 tuning.json 也行）', async () => {
  const home = freshHome()
  fs.writeFileSync(path.join(home, 'preference.yaml'),
    'version: 1\ntuning:\n  source_delta:\n    blog-a: -0.2\nsources:\n  - id: blog-a\n    type: rss\n    url: https://e.com/f\n')
  const { h } = await apiOf(home)
  assert.deepEqual(loadPreference(home).pref.tuning.source_delta, { 'blog-a': -0.2 }, '前置：yaml 手写的 delta 生效')
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/tuning-reset', method: 'POST', ...bodyOf({}) }, res)
  assert.equal(res.code, 200)
  assert.deepEqual(loadPreference(home).pref.tuning.source_delta, {})
  assert.deepEqual(YAML.parse(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8')).tuning, { source_delta: {} })
})

test('tuning-reset 在解析不了的 yaml 上 400 不写：防把坏文件抹成默认', async () => {
  const home = freshHome()
  const broken = 'themes: [\n  unclosed\n'
  fs.writeFileSync(path.join(home, 'preference.yaml'), broken)
  fs.writeFileSync(path.join(home, 'tuning.json'), '{"blog-a":-0.3}')
  const { h } = await apiOf(home)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/tuning-reset', method: 'POST', ...bodyOf({}) }, res)
  assert.equal(res.code, 400)
  assert.equal(JSON.parse(res.body).ok, false)
  assert.equal(fs.readFileSync(path.join(home, 'preference.yaml'), 'utf8'), broken, '归零把用户的坏文件抹掉了')
  assert.equal(fs.readFileSync(path.join(home, 'tuning.json'), 'utf8'), '{"blog-a":-0.3}', '归零顺手清了 tuning.json')
})

/* ---------------- M5 Task 2：凭据与环境路由（设置页的宿主半） ---------------- */

// 假凭据：足够独特，日志/应答里出现它就是泄漏；不用真 SESSDATA 的形态之外的任何真值
const SECRET = 'SESSDATA=f4k3-s3cr3t-n3v3r-l34k; buvid3=f4k3'

test('凭据链路零回显零日志：状态翻转、文件逐字、应答与 diagnostics 都不含内容', async () => {
  const home = freshHome()
  const { h } = await apiOf(home)
  const before = fakeRes()
  await h({ url: '/api/dsh-baleen/credential-status', method: 'GET' }, before)
  assert.equal(before.code, 200)
  assert.equal(JSON.parse(before.body).ok, true)
  assert.deepEqual(JSON.parse(before.body).bili, { present: false, updated_at: null }, '没写过的凭据该报 absent')
  const put = fakeRes()
  await h({ url: '/api/dsh-baleen/credential', method: 'PUT', ...bodyOf({ which: 'bili', content: SECRET }) }, put)
  assert.equal(put.code, 200)
  const putBody = JSON.parse(put.body)
  assert.equal(putBody.ok, true)
  assert.equal(putBody.bili.present, true)
  assert.equal(typeof putBody.bili.updated_at, 'number')
  // 文件内容逐字（测试自己读文件比对）
  assert.equal(fs.readFileSync(path.join(home, 'credentials', 'bili-cookie.txt'), 'utf8'), SECRET)
  // 零回显：PUT 应答与 GET 状态的 JSON 序列化都不含凭据内容
  assert.equal(put.body.includes('f4k3-s3cr3t'), false, 'PUT 应答回显了凭据内容')
  const after = fakeRes()
  await h({ url: '/api/dsh-baleen/credential-status', method: 'GET' }, after)
  assert.equal(after.code, 200)
  assert.equal(after.body.includes('f4k3-s3cr3t'), false, '状态应答回显了凭据内容')
  assert.equal(JSON.parse(after.body).bili.present, true)
  assert.equal(JSON.parse(after.body).bili.updated_at, putBody.bili.updated_at, 'updated_at 该是文件 mtime')
  // 零日志泄漏：全文不含内容串也不含 SESSDATA 字样；credential 事件只带 which 与字节数
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.equal(blob.includes('f4k3-s3cr3t'), false, '凭据内容泄进了 diagnostics.jsonl')
  assert.equal(blob.includes('SESSDATA'), false, '日志里连 SESSDATA 字样都不该有')
  assert.match(blob, /"event":"credential"/, '写入没记日志')
  assert.match(blob, /"detail":"PUT bili \d+ 字节"/, 'detail 只许有 which 与字节数')
})

test('PUT /credential 的 which 白名单与空 content 都 400，坏载荷一个字节不写', async () => {
  const home = freshHome()
  const { h } = await apiOf(home)
  const cases = [
    [{ rawBody: '坏掉的' }, 'bad_payload'],
    [bodyOf('字符串'), 'bad_payload'],
    [bodyOf({ which: 'xhs', content: 'x' }), 'unknown_which'],
    [bodyOf({ content: 'x' }), 'unknown_which'],
    [bodyOf({ which: 'BILI', content: 'x' }), 'unknown_which'],
    [bodyOf({ which: 'bili' }), 'bad_payload'],
    [bodyOf({ which: 'bili', content: '' }), 'bad_payload'],
    [bodyOf({ which: 'bili', content: '   ' }), 'bad_payload'],
    [bodyOf({ which: 'bili', content: 123 }), 'bad_payload']
  ]
  for (const [req, error] of cases) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/credential', method: 'PUT', ...req }, res)
    assert.equal(res.code, 400, JSON.stringify(req.rawBody ?? ''))
    assert.equal(JSON.parse(res.body).error, error, JSON.stringify(req.rawBody ?? ''))
    assert.equal(JSON.parse(res.body).ok, false)
  }
  assert.equal(fs.existsSync(path.join(home, 'credentials')), false, '被拒的请求不该建出 credentials 目录')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.equal(blob.includes('"event":"credential"'), false, '被拒的写入不该记 credential 日志')
})

/** env-check 探测桩的子进程：EventEmitter 形状对齐 runYtDlp 的用法，事件走微任务迟到 */
const fakeChild = ({ stdout = '', code = 0 } = {}) => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', stdout)
    child.emit('exit', code)
  })
  return child
}

test('GET /env-check 全只读探测：node/库大小/家目录可写/cookie 存在性 + yt_dlp 桩', async () => {
  const home = freshHome()
  const spawned = []
  const { h } = await apiOf(home, {
    spawnImpl: (bin, args) => {
      spawned.push({ bin, args })
      return fakeChild({ stdout: '2026.10.20\n' })
    }
  })
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/env-check', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.node, process.versions.node)
  assert.equal(body.yt_dlp, '2026.10.20')
  assert.equal(body.bili_cookie, false)
  assert.ok(Number.isInteger(body.db_bytes) && body.db_bytes > 0, '库文件大小没探出来')
  assert.equal(body.home_writable, true)
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].args, ['--version'], '探测只要 --version，别拿真视频 URL 打网络')
  assert.equal(spawned[0].bin.includes('yt-dlp'), true, '探测的是 yt-dlp 本体')
  // 探测结果进程内缓存 10 分钟：第二次 GET 不再 spawn
  const again = fakeRes()
  await h({ url: '/api/dsh-baleen/env-check', method: 'GET' }, again)
  assert.equal(JSON.parse(again.body).yt_dlp, '2026.10.20')
  assert.equal(spawned.length, 1, '缓存没生效，面板每次刷新都会开一个子进程')
})

test('env-check 的 yt_dlp 探测失败回 null 不 500；bili_cookie 随写入翻转', async () => {
  const home = freshHome()
  const { h } = await apiOf(home, {
    spawnImpl: () => { const e = new Error('spawn yt-dlp ENOENT'); e.code = 'ENOENT'; throw e }
  })
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/env-check', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.yt_dlp, null, '探测失败该是 null，不是报错也不是猜一个版本')
  const put = fakeRes()
  await h({ url: '/api/dsh-baleen/credential', method: 'PUT', ...bodyOf({ which: 'bili', content: 'SESSDATA=stub' }) }, put)
  assert.equal(put.code, 200, '前置写入没成功')
  const again = fakeRes()
  await h({ url: '/api/dsh-baleen/env-check', method: 'GET' }, again)
  assert.equal(JSON.parse(again.body).bili_cookie, true, 'cookie 写入后 env-check 该看到它')
})

test('GET /diagnostics-tail：逐行 redact、行数消毒与上限、文件不在空数组', async () => {
  const home = freshHome()
  const { h } = await apiOf(home)
  const logFile = path.join(home, 'logs', 'diagnostics.jsonl')
  // 夹具：两条可数的 JSON 行 + 一条带家目录路径的手写旧行（双保险脱敏要罩住的"历史行"形态）
  // 旧行必须显式写 os.homedir() 而不是 home：home 是 os.tmpdir() 下的临时目录，Windows 上
  // 它恰好在用户目录里（所以本地能过），Linux 上 /tmp 与 /home/runner 无关，那条断言就空了。
  fs.appendFileSync(logFile, [
    JSON.stringify({ level: 'info', event: 'fixture', detail: '第 0 行' }),
    JSON.stringify({ level: 'info', event: 'fixture', detail: '第 1 行' }),
    `2026-10-26 旧行：字幕缓存在 ${path.join(os.homedir(), 'baleen', 'tmp', 'yt-subs')} 已清`,
  ].join('\n') + '\n', 'utf8')
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/diagnostics-tail?lines=2', method: 'GET' }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.lines.length, 2, 'lines=2 没取最后两行')
  assert.match(body.lines[0], /第 1 行/)
  const old = body.lines[1]
  assert.equal(old.includes(os.homedir()), false, '家目录路径没被脱敏')
  assert.ok(old.includes('<HOME>'), '家目录该换成 <HOME> 占位')

  // 行数：脏参数走默认 50，上限 200（塞 250 行夹具让两个数都可见）
  const home2 = freshHome()
  const api2 = await apiOf(home2)
  const log2 = path.join(home2, 'logs', 'diagnostics.jsonl')
  const rows = Array.from({ length: 250 }, (_, i) => JSON.stringify({ level: 'info', event: 'fixture', detail: `行 ${i}` }))
  fs.appendFileSync(log2, rows.map(r => r + '\n').join(''), 'utf8')
  const dflt = fakeRes()
  await api2.h({ url: '/api/dsh-baleen/diagnostics-tail', method: 'GET' }, dflt)
  assert.equal(dflt.code, 200)
  const dfltBody = JSON.parse(dflt.body)
  assert.equal(dfltBody.lines.length, 50, '缺省该是 50 行')
  assert.match(dfltBody.lines[49], /行 249/, '尾部没对齐：要的是最后 N 行不是前 N 行')
  const capped = fakeRes()
  await api2.h({ url: '/api/dsh-baleen/diagnostics-tail?lines=99999', method: 'GET' }, capped)
  assert.equal(JSON.parse(capped.body).lines.length, 200, '上限该是 200 行')
  const dirty = fakeRes()
  await api2.h({ url: '/api/dsh-baleen/diagnostics-tail?lines=abc', method: 'GET' }, dirty)
  assert.equal(dirty.code, 200, '脏参数按默认走，不是 500')
  assert.equal(JSON.parse(dirty.body).lines.length, 50)
  // 文件不在：空数组，不是 500（日志可能还没写出第一行）
  fs.rmSync(log2)
  const gone = fakeRes()
  await api2.h({ url: '/api/dsh-baleen/diagnostics-tail', method: 'GET' }, gone)
  assert.equal(gone.code, 200)
  assert.deepEqual(JSON.parse(gone.body).lines, [])
})

/* ---------------- M5 Task 3：库管理路由（导出 / 清理 / 清空） ---------------- */

const DAY = 86400000
// 固定钟：导出文件名、备份文件名、cleanup 的删除截止线全由它决定，断言才写得死
const T = 1748000000000

/** Task 3 专用播种：status/档位/两个时间戳全可控（seedItem 固定 new + fetched_at 1000，测不动这些维度） */
let richSeq = 0
const seedRich = (baleen, over = {}) => {
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status, verdict_tier, verdict_why, published_at)
    VALUES (@source_id, @external_id, 'article', @title, @url, @body_state, @fetched_at, @status, @verdict_tier, @verdict_why, @published_at)`)
    .run({
      source_id: 's1', external_id: `e${++richSeq}`, title: '标题', url: 'https://e.com/x',
      body_state: 'full', fetched_at: T, status: 'new', verdict_tier: null, verdict_why: null, published_at: null,
      ...over
    })
  return baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
}

/** 与实现各写一遍的本地时间戳：钉住"文件名/日期念出来是用户的钟，不是 UTC" */
const localStamp = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const localWhen = (ms) => {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

test('POST /export：Markdown 按源分组落在 out/，标题档位与本地时间都在，应答只带文件名', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen, {
    source_id: 's1', title: '值得读的 MCP 长文', status: 'judged',
    verdict_tier: '值得看', verdict_why: '方法密度高', published_at: T - 3600000
  })
  seedRich(baleen, { source_id: 's2', title: '还没判的视频', body_state: 'subtitle' })
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/export', method: 'POST', ...bodyOf({}) }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.file, `baleen-export-${localStamp(T)}.md`, '文件名该是 yyyymmdd-HHmmss 的本地时间戳')
  assert.equal(/[/\\]/.test(body.file), false, '应答只带文件名，不许带路径')
  assert.equal(res.body.includes(home), false, '应答里出现了家目录绝对路径')
  const file = path.join(home, 'out', body.file)
  assert.ok(fs.existsSync(file), '导出文件没落在 out/')
  const md = fs.readFileSync(file, 'utf8')
  assert.match(md, /^## s1$/m, '缺 s1 的源分组头')
  assert.match(md, /^## s2$/m, '缺 s2 的源分组头')
  assert.ok(md.includes('值得读的 MCP 长文'), '标题没进导出')
  assert.ok(md.includes('值得看·方法密度高'), '档位与理由没进导出')
  assert.ok(md.includes('未判'), '未判条目没有档位标注')
  assert.ok(md.includes('subtitle'), 'body_state 没进导出')
  assert.ok(md.includes(localWhen(T - 3600000)), 'published_at 的本地时间没进导出')
  assert.equal(body.bytes, fs.statSync(file).size, 'bytes 与文件实际大小对不上')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"export"/, '导出没记日志')
  assert.ok(blob.includes(body.file), '日志该念到导出文件名')
  assert.equal(blob.includes(home), false, '日志里出现了家目录绝对路径')
})

test('POST /cleanup 只删过期归档：new/judged/新鲜归档都留着，备份先做且能用新连接打开数数', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen, { status: 'archived', fetched_at: T - 40 * DAY }) // 过期归档：该删
  seedRich(baleen, { status: 'archived', fetched_at: T - DAY })      // 新鲜归档：留着
  seedRich(baleen, { status: 'judged', fetched_at: T - 40 * DAY })   // 过期已判：留着（清理是磁盘卫生，不是记忆删除）
  seedRich(baleen, { status: 'new', fetched_at: T - 40 * DAY })      // 过期待判：留着
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/cleanup', method: 'POST', ...bodyOf({ days: 30 }) }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.removed, 1, '只该删掉 1 条过期归档')
  assert.match(body.backup, /^baleen-\d{8}-\d{6}(-\d+)?\.sqlite$/, '备份文件名形态不对')
  assert.equal(res.body.includes(home), false, '应答里出现了家目录绝对路径')
  // node:sqlite 的行是 null 原型对象，deepEqual 要先经 {...r} 归一成普通对象（listFolders 同款手法）
  assert.deepEqual(
    baleen.db.prepare('SELECT status, COUNT(*) n FROM items GROUP BY status ORDER BY status').all().map((r) => ({ ...r })),
    [{ status: 'archived', n: 1 }, { status: 'judged', n: 1 }, { status: 'new', n: 1 }],
    '清理动到了不该动的条目'
  )
  // 备份先于删除：删之前全库 4 条、默认夹都在里面，且是个能独立打开的真库
  const backup = new DatabaseSync(path.join(home, 'backups', body.backup))
  try {
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM items').get().n, 4, '备份不是删除前拍的')
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM folders').get().n, 1)
  } finally { backup.close() }
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"cleanup"/, '清理没记日志')
  assert.match(blob, /"detail":"30 天：删 1 条归档"/, 'detail 只带 days 与 removed')
  assert.equal(blob.includes(home), false, '日志里出现了家目录绝对路径')
})

test('POST /cleanup 的 days 非法一律 400 bad_payload：库不动，连 backups 目录都不建', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen, { status: 'archived', fetched_at: T - 40 * DAY })
  for (const days of [0, -1, 1.5, '7', true, undefined]) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/cleanup', method: 'POST', ...bodyOf({ days }) }, res)
    assert.equal(res.code, 400, `days=${JSON.stringify(days)} 该 400`)
    assert.equal(JSON.parse(res.body).error, 'bad_payload')
    assert.equal(JSON.parse(res.body).ok, false)
  }
  const raw = fakeRes()
  await h({ url: '/api/dsh-baleen/cleanup', method: 'POST', rawBody: '坏掉的' }, raw)
  assert.equal(raw.code, 400)
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM items').get().n, 1, '被拒的清理动了库')
  assert.equal(fs.existsSync(path.join(home, 'backups')), false, '被拒的清理建了备份目录')
})

test('POST /wipe：items/runs/digests 清空，folders 与默认夹保留，备份先做', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  const iid = seedRich(baleen, { title: '收过的长文' })
  seedRich(baleen)
  baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'manual', 'done')").run(T)
  baleen.db.prepare('INSERT INTO digests (run_id, created_at, headline) VALUES (1, ?, ?)').run(T, '判了 1 条')
  const mk = fakeRes()
  await h({ url: '/api/dsh-baleen/folder', method: 'POST', ...bodyOf({ action: 'create', name: '要精读' }) }, mk)
  const fid = JSON.parse(mk.body).folder.id
  await h({ url: '/api/dsh-baleen/collect', method: 'POST', ...bodyOf({ item_id: iid, folder_ids: [fid] }) }, fakeRes())
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/wipe', method: 'POST', ...bodyOf({ confirm: '清空库' }) }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.deepEqual(body.removed, { items: 2, runs: 1, digests: 1 })
  assert.match(body.backup, /^baleen-\d{8}-\d{6}(-\d+)?\.sqlite$/, '备份文件名形态不对')
  assert.equal(res.body.includes(home), false, '应答里出现了家目录绝对路径')
  const n = (t) => baleen.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n
  assert.equal(n('items'), 0)
  assert.equal(n('runs'), 0)
  assert.equal(n('digests'), 0)
  assert.equal(n('folder_items'), 0, '收藏关系没随 items 的外键级联清掉')
  // folders 保留：默认夹与自建夹一条不少——wipe 清的是流水，不是用户的抽屉
  assert.deepEqual(
    baleen.db.prepare('SELECT name, is_default FROM folders ORDER BY id').all().map((r) => ({ ...r })),
    [{ name: '默认', is_default: 1 }, { name: '要精读', is_default: 0 }]
  )
  // 备份先做：清空之前的库况（含 folders 与收藏关系）整份都在
  const backup = new DatabaseSync(path.join(home, 'backups', body.backup))
  try {
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM items').get().n, 2)
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM folders').get().n, 2)
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM digests').get().n, 1)
    assert.equal(backup.prepare('SELECT COUNT(*) n FROM folder_items').get().n, 1)
  } finally { backup.close() }
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"wipe"/, '清空没记日志')
  assert.match(blob, /"detail":"清空：items 2 · runs 1 · digests 1"/, 'detail 只带三表计数')
  assert.equal(blob.includes(home), false, '日志里出现了家目录绝对路径')
})

test('POST /wipe 字面量不对就 400 confirm_required：库未动、备份未做', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen)
  baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'manual', 'done')").run(T)
  for (const confirm of ['清空', '清空库 ', 'wipe', 123, null, undefined]) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/wipe', method: 'POST', ...bodyOf({ confirm }) }, res)
    assert.equal(res.code, 400, `confirm=${JSON.stringify(confirm)} 该 400`)
    assert.equal(JSON.parse(res.body).error, 'confirm_required')
    assert.equal(JSON.parse(res.body).ok, false)
  }
  const raw = fakeRes()
  await h({ url: '/api/dsh-baleen/wipe', method: 'POST', rawBody: '坏掉的' }, raw)
  assert.equal(raw.code, 400)
  assert.equal(JSON.parse(raw.body).error, 'bad_payload')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM items').get().n, 1, '被拒的清空动了库')
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM runs').get().n, 1)
  assert.equal(fs.existsSync(path.join(home, 'backups')), false, '被拒的清空不该先做备份')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.equal(blob.includes('"event":"wipe"'), false, '被拒的清空记了 wipe 日志')
})

test('抓取轮在跑时 cleanup 与 wipe 都 409 running：不删、不备份', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen, { status: 'archived', fetched_at: T - 40 * DAY })
  // createRun 起手就把 runs.status 写成 'running'，finishRun 才收尾——这就是"正在跑"在库侧的样子
  baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'manual', 'running')").run(T)
  const c = fakeRes()
  await h({ url: '/api/dsh-baleen/cleanup', method: 'POST', ...bodyOf({ days: 30 }) }, c)
  assert.equal(c.code, 409)
  assert.deepEqual(JSON.parse(c.body), { ok: false, error: 'running' })
  const w = fakeRes()
  await h({ url: '/api/dsh-baleen/wipe', method: 'POST', ...bodyOf({ confirm: '清空库' }) }, w)
  assert.equal(w.code, 409)
  assert.deepEqual(JSON.parse(w.body), { ok: false, error: 'running' })
  assert.equal(baleen.db.prepare('SELECT COUNT(*) n FROM items').get().n, 1, '与抓取并发时动了库')
  assert.equal(fs.existsSync(path.join(home, 'backups')), false, '被 409 的危险操作不该先做备份')
})

test('陈旧 running 假尸不再挡住 cleanup / wipe：进程被重启打断留下的那条不该永久 409', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  seedRich(baleen, { status: 'archived', fetched_at: T - 40 * DAY })
  // 进程被重启打断：finishRun 没机会跑，库里留下 finished_at 为 NULL 的 'running' 假尸。
  // 它永远不会自己愈合——只看 status 的话，清库会被一条早已死掉的记录挡到天荒地老。
  baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'manual', 'running')").run(T - 31 * 60000)
  const c = fakeRes()
  await h({ url: '/api/dsh-baleen/cleanup', method: 'POST', ...bodyOf({ days: 30 }) }, c)
  assert.equal(c.code, 200, '31 分钟前的 running 已经不算在跑，该放行')
  assert.equal(JSON.parse(c.body).ok, true)
  assert.equal(JSON.parse(c.body).removed, 1)
  assert.equal(fs.existsSync(path.join(home, 'backups')), true, '放行之后备份该照做')
})

test('假尸的边界是 30 分钟：29 分钟前开始的 running 仍然挡，31 分钟的放行', async () => {
  const fresh = async (agoMs) => {
    const home = freshHome()
    const { h, baleen } = await apiOf(home, { now: () => T })
    baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'manual', 'running')").run(T - agoMs)
    const c = fakeRes()
    await h({ url: '/api/dsh-baleen/wipe', method: 'POST', ...bodyOf({ confirm: '清空库' }) }, c)
    return c.code
  }
  assert.equal(await fresh(29 * 60000), 409, '29 分钟还在合理的一轮时长内，不许放行并发清库')
  assert.equal(await fresh(31 * 60000), 200, '超过 30 分钟判定为被打断的假尸')
})

test('state().last_run.status 把陈旧 running 报成 interrupted，面板不会把它说成"失败"', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { now: () => T })
  baleen.db.prepare("INSERT INTO runs (started_at, trigger, status) VALUES (?, 'schedule', 'running')").run(T - 40 * 60000)
  const r = fakeRes()
  await h({ url: '/api/dsh-baleen/state', method: 'GET' }, r)
  assert.equal(r.code, 200)
  assert.equal(JSON.parse(r.body).last_run.status, 'interrupted', '被打断不是失败，更不是"还在跑"')
})

test('POST /open：面板只报条目 id，URL 由宿主查库取并交给注入的 opener', async () => {
  const opened = []
  const { h, baleen } = await apiOf(freshHome(), { openExternal: async (u) => { opened.push(u) } })
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
    VALUES ('s1', 'e1', 'video', 't', 'https://www.bilibili.com/video/BV1xx', 'subtitle', 1000, 'new')`).run()
  const id = baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: id }) }, res)
  assert.equal(res.code, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  assert.deepEqual(opened, ['https://www.bilibili.com/video/BV1xx'])
})

test('POST /open 的拒绝路径：载荷坏、条目没了、scheme 出白名单、带凭据的 URL、opener 缺席各说各话', async () => {
  const { h, baleen } = await apiOf(freshHome())
  const insert = (url) => {
    baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
      VALUES ('s1', @eid, 'article', 't', @url, 'full', 1000, 'new')`).run({ eid: 'e' + Math.random(), url })
    return baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
  }
  const cases = [
    [{ url: '/api/dsh-baleen/open', method: 'POST', rawBody: '{坏' }, 400, 'bad_payload'],
    [{ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: '7' }) }, 400, 'bad_payload'],
    [{ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: 99999 }) }, 404, 'no_item'],
    [{ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: insert('ftp://e.com/x') }) }, 400, 'unsupported_scheme'],
    [{ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: insert('javascript:alert(1)') }) }, 400, 'unsupported_scheme'],
    [{ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: insert('https://user:pw@e.com/x') }) }, 400, 'unsupported_scheme']
  ]
  for (const [req, code, err] of cases) {
    const res = fakeRes()
    await h(req, res)
    assert.equal(res.code, code, JSON.stringify(req.rawBody || req.url))
    assert.equal(JSON.parse(res.body).error, err)
  }
  // opener 显式缺席（config 里 openExternal: null）：库里条目再正经也如实 500。
  // （不给键会走 electron → rundll32 解析链，win32 测试机上真会去拉系统浏览器。）
  const { h: hNoOpener, baleen: b2 } = await apiOf(freshHome(), { openExternal: null })
  b2.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
    VALUES ('s1', 'e1', 'article', 't', 'https://e.com/ok', 'full', 1000, 'new')`).run()
  const idOk = b2.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
  const res = fakeRes()
  await hNoOpener({ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: idOk }) }, res)
  assert.equal(res.code, 500)
  assert.equal(JSON.parse(res.body).error, 'open_unavailable')
})

test('POST /open 的 opener 抛错：如实 500 open_failed 并进诊断日志，URL 主机名可进日志（公开信息）', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, { openExternal: async () => { throw new Error('boom') } })
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, fetched_at, status)
    VALUES ('s1', 'e1', 'article', 't', 'https://e.com/x', 'full', 1000, 'new')`).run()
  const id = baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/open', method: 'POST', ...bodyOf({ item_id: id }) }, res)
  assert.equal(res.code, 500)
  assert.equal(JSON.parse(res.body).error, 'open_failed')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"open_external_failed"/, '失败要进诊断日志')
})

// ── POST /fulltext：面板里那条「抓取正文」按条目单次触发（不是 agent 工具）────────
// 语义契约：抓到了回 200 {ok:true}（面板 refresh 才看得到新正文）；抓不到回 502（非 2xx，
// 客户端 view-api 靠它把按钮收回来）；已经有正文就什么都不做，一次网络请求都不发。

const fakePage = (chars = 800) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'text/html; charset=utf-8' },
  text: async () => '<article>' + ('<p>' + '正文'.repeat(chars / 2) + '</p>').repeat(1) + '</article>'
})
const seedArticle = (baleen, { url = 'https://e.com/a', state = 'summary_only', text = '一句摘要' } = {}) => {
  baleen.db.prepare(`INSERT INTO items (source_id, external_id, kind, title, url, body_state, body_text, fetched_at, status)
    VALUES ('s1', @eid, 'article', 't', @url, @state, @text, 1000, 'new')`).run({ eid: 'e' + Math.random(), url, state, text })
  return baleen.db.prepare('SELECT id FROM items ORDER BY id DESC LIMIT 1').get().id
}

test('POST /fulltext 抓到正文：回 200，库里 body_state 抬到 full、body_text 换成长文', async () => {
  const urls = []
  const { h, baleen } = await apiOf(freshHome(), {
    fetchImpl: async (url) => { urls.push(url); return fakePage() }
  })
  const id = seedArticle(baleen)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/fulltext', method: 'POST', ...bodyOf({ item_id: id }) }, res)
  assert.equal(res.code, 200)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, true)
  assert.equal(body.body_state, 'full')
  assert.deepEqual(urls, ['https://e.com/a'], '回源用的是库里那条的 url')
  const row = baleen.db.prepare('SELECT body_state, body_text FROM items WHERE id = ?').get(id)
  assert.equal(row.body_state, 'full')
  assert.match(row.body_text, /正文/)
  assert.ok(row.body_text.length > 400, '存进去的是抽出来的正文，不是那句摘要')
})

test('POST /fulltext 已有正文：直接 200 already，不发第二个网络请求（重复点击不该重抓）', async () => {
  let calls = 0
  const { h, baleen } = await apiOf(freshHome(), { fetchImpl: async () => { calls++; return fakePage() } })
  const id = seedArticle(baleen, { state: 'full', text: '已有的全文' })
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/fulltext', method: 'POST', ...bodyOf({ item_id: id }) }, res)
  assert.equal(res.code, 200)
  assert.deepEqual(JSON.parse(res.body), { ok: true, body_state: 'full', already: true })
  assert.equal(calls, 0)
  assert.equal(baleen.db.prepare('SELECT body_text FROM items WHERE id = ?').get(id).body_text, '已有的全文')
})

test('POST /fulltext 抓不到：如实 502 + error_class，库里一个字不改（不谎报 full）', async () => {
  const home = freshHome()
  const { h, baleen } = await apiOf(home, {
    fetchImpl: async () => { throw Object.assign(new Error('HTTP 403'), { status: 403 }) }
  })
  const id = seedArticle(baleen)
  const res = fakeRes()
  await h({ url: '/api/dsh-baleen/fulltext', method: 'POST', ...bodyOf({ item_id: id }) }, res)
  assert.equal(res.code, 502)
  const body = JSON.parse(res.body)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'fetch_failed')
  assert.equal(body.error_class, 'http', '403 该被分类成 http，不是 unknown')
  const row = baleen.db.prepare('SELECT body_state, body_text FROM items WHERE id = ?').get(id)
  assert.equal(row.body_state, 'summary_only')
  assert.equal(row.body_text, '一句摘要')
  const blob = fs.readFileSync(path.join(home, 'logs', 'diagnostics.jsonl'), 'utf8')
  assert.match(blob, /"event":"fulltext_failed"/, '抓不到要进诊断日志')
})

test('POST /fulltext 的拒绝路径：载荷坏、条目没了、scheme 出白名单各说各话', async () => {
  const { h, baleen } = await apiOf(freshHome(), { fetchImpl: async () => fakePage() })
  const cases = [
    [{ rawBody: '{坏' }, 400, 'bad_payload'],
    [{ ...bodyOf({ item_id: '7' }) }, 400, 'bad_payload'],
    [{ ...bodyOf({}) }, 400, 'bad_payload'],
    [{ ...bodyOf({ item_id: 99999 }) }, 404, 'no_item'],
    [{ ...bodyOf({ item_id: seedArticle(baleen, { url: 'ftp://e.com/x' }) }) }, 400, 'unsupported_scheme'],
    [{ ...bodyOf({ item_id: seedArticle(baleen, { url: 'https://user:pw@e.com/x' }) }) }, 400, 'unsupported_scheme']
  ]
  for (const [payload, code, err] of cases) {
    const res = fakeRes()
    await h({ url: '/api/dsh-baleen/fulltext', method: 'POST', ...payload }, res)
    assert.equal(res.code, code, JSON.stringify(payload.rawBody || payload.body))
    assert.equal(JSON.parse(res.body).error, err)
  }
})
