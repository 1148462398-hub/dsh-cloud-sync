// Host 端到端冒烟（用模拟 WorkBuddy 站点的内存 PostgREST，不碰真实云端）：
//   /api/config 保存一个 WorkBuddy 站点地址 → 自动识别 cloud.js → /api/sync-now 把本机假会话写进 qc_config 命名空间 →
//   /api/test 报告 kind=workbuddy 与 cloud 汇总 → /api/cloud/sessions 按未归档/已归档返回 → /api/cloud/session 读全文 → /api/import 新建本地会话。
// 运行：node tests/workbuddy.host.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok   ${name}`) }
  catch (error) { results.push({ name, ok: false, error }); console.log(`  FAIL ${name}\n       ${(error?.stack || error).toString().slice(0, 1200)}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ───────── 模拟 WorkBuddy Cloud（只实现本插件用到的接口） ─────────
const SITE = 'https://mock-wb.app.workbuddy.host'
const KEY = 'wbpk_mock_key_for_tests'
const CLOUD_JS = `var PUBLIC_CONFIG = {\n  endpoint: '${SITE}',\n  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',\n  publishableKey: '${KEY}'\n};`
const kv = new Map([['projects', { key: 'projects', value: ['颅内血管支架'], updated_at: '2026-10-29T18:06:52.26+08:00' }]])
const calls = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url))
  if (u.hostname !== 'mock-wb.app.workbuddy.host') return realFetch(url, init)
  const method = (init.method || 'GET').toUpperCase()
  calls.push({ method, path: u.pathname + u.search })
  if (u.pathname === '/cloud.js') return new Response(CLOUD_JS, { status: 200 })
  if (u.pathname === '/health') return new Response('404', { status: 404 })
  if ((init.headers || {})['x-wb-webapp-access-key'] !== KEY) return new Response('{"message":"bad key"}', { status: 401 })
  if (u.pathname.startsWith('/.cloud/database/rest/cloud_sync_sessions')) return new Response('{"code":"DATABASE_PGRST205","message":"Could not find the table"}', { status: 404 })
  const m = /^\/\.cloud\/database\/rest\/qc_config$/.exec(u.pathname)
  if (!m) return new Response('404', { status: 404 })
  const p = u.searchParams
  const body = init.body ? JSON.parse(init.body) : undefined
  const prefer = init.headers?.Prefer || init.headers?.prefer || ''
  if (method === 'GET') {
    let rows = [...kv.values()].map(r => ({ ...r }))
    if (p.get('select') && p.get('select') !== '*') { const cols = p.get('select').split(','); rows = rows.map(r => Object.fromEntries(cols.filter(c => c in r).map(c => [c, r[c]]))) }
    for (const [k, v] of p.entries()) { if (v.startsWith('eq.') && k !== 'select') rows = rows.filter(r => String(r[k]) === decodeURIComponent(v.slice(3))) }
    for (const [k, v] of p.entries()) { if (v.startsWith('like.')) { const pat = decodeURIComponent(v.slice(5)); const re = new RegExp('^' + pat.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'); rows = rows.filter(r => re.test(String(r[k]))) } }
    if (p.get('order')) { const [col, dir] = p.get('order').split('.'); rows.sort((a, b) => dir === 'desc' ? String(b[col] ?? '').localeCompare(String(a[col] ?? '')) : String(a[col] ?? '').localeCompare(String(b[col] ?? ''))) }
    if (p.get('offset')) rows = rows.slice(Number(p.get('offset')))
    if (p.get('limit')) rows = rows.slice(0, Number(p.get('limit')))
    return new Response(JSON.stringify(rows), { status: 200 })
  }
  if (method === 'POST' && prefer.includes('merge-duplicates')) {
    const items = Array.isArray(body) ? body : [body]
    for (const item of items) kv.set(item.key, { ...item })
    return new Response(null, { status: 201 })
  }
  if (method === 'DELETE') {
    for (const [k, v] of [...kv.entries()]) { let ok = true; for (const [col, val] of p.entries()) if (val.startsWith('eq.') && String(v[col]) !== decodeURIComponent(val.slice(3))) ok = false; if (ok) kv.delete(k) }
    return new Response(null, { status: 204 })
  }
  return new Response('bad', { status: 405 })
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-wbhost-'))
process.env.DSH_HOME = tmpHome
const plugin = await import('../index.js')

const listeners = new Map(); const routes = new Map(); const liveSessions = new Map(); const workspaces = []; const environments = new Map(); const disposers = []
const services = {}
const ctx = {
  logger: { info: () => {}, warn: console.warn },
  effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  on: (evt, fn) => { if (!listeners.has(evt)) listeners.set(evt, []); listeners.get(evt).push(fn); return () => {} },
  get: name => services[name],
  inject: (deps, cb) => { const scoped = { webServer: services.webServer, connection: ctx.connection, effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d } }; cb(scoped) },
  connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  webServer: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
}
services.webServer = ctx.webServer
const fakeWorkspace = { id: 'ws-1', defaultEnvironmentId: 'env-ws-1', title: 'mock-ws', sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
environments.set('env-ws-1', tmpHome)
workspaces.push(fakeWorkspace)
const workspaceRoot = path.join(tmpHome, 'DSH-Workspaces')
services.sessions = { list: () => [...liveSessions.values()].map(x => x.session), get: id => liveSessions.get(id)?.session }
services.sessionPersistence = { list: async () => [] }
services.sessionData = { create: async (header, opts) => ({ header, seed: opts.seed, close: async () => {} }) }
services.agents = { createFromData: async (data) => { const id = data.header.id; const session = { id, header: data.header, snapshotEvents: () => data.seed }; liveSessions.set(id, { session }); return { agent: { id, header: data.header }, dispose: async () => {} } } }
services.workspaceRegistry = {
  archivedSessionIds: [], list: () => workspaces, get: id => workspaces.find(w => w.id === id),
  environments: {
    get: id => environments.has(id) ? { id, resources: [{ kind: 'dir', path: environments.get(id) }] } : undefined,
    mainDirectory: id => {
      const dir = environments.get(id)
      if (!dir) throw new Error(`unknown environment ${id}`)
      return dir
    },
  },
  async create(dir, title) {
    if (!fs.statSync(dir).isDirectory()) throw new Error('not a directory')
    let existing = workspaces.find(w => path.resolve(environments.get(w.defaultEnvironmentId)).toLowerCase() === path.resolve(dir).toLowerCase())
    if (existing) return existing
    const n = workspaces.length
    const envId = `env-host-${n}`
    environments.set(envId, dir)
    const ws = { id: `ws-host-${n}`, defaultEnvironmentId: envId, title, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
    workspaces.unshift(ws)
    return ws
  },
}
services.workingDirectory = { defaultDirectory: tmpHome }

const handle = plugin.apply(ctx, { debounceMs: 60, reconcileMs: 600000, requestTimeoutMs: 8000, workspaceRoot, deleteGraceMs: 80 })
await sleep(80)
const ROOT = '/plugins/dsh-cloud-sync'
async function call(sub, body, method = 'POST') {
  const route = routes.get(ROOT + sub.split('?')[0]); assert.ok(route, `route ${sub}`)
  let status = 0, payload = ''
  const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method; req.url = ROOT + sub; req.headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' }; req.socket = {}
  const res = { writableEnded: false, writeHead(s) { status = s }, end(p) { payload = p; this.writableEnded = true } }
  await route.handler(req, res)
  return { status, body: payload ? JSON.parse(payload) : null }
}
function ud(seq, text) { return { type: 'user/message', seq, time: 5000 + seq * 10, data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, surfaceOp: 'append' } }
function ad(seq, text) { return { type: 'assistant/message', seq, time: 5005 + seq * 10, data: { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'x', model: 'y' } }, stream: [] }, surfaceOp: 'append' } }

await test('WorkBuddy site configured via /api/config; /api/test recognises it', async () => {
  const r0 = await call('/api/test', { cloudUrl: SITE, token: '' })
  assert.equal(r0.body.ok, true, JSON.stringify(r0.body)); assert.equal(r0.body.kind, 'workbuddy')
  const saved = await call('/api/config', { cloudUrl: SITE, token: '', deviceName: '测试机WB' })
  assert.equal(saved.body.configured, true)
  for (let i = 0; i < 30; i++) { await sleep(120); if (calls.some(c => c.path.includes('dsh_cloud_sync'))) break }
})

await test('live session syncs into WorkBuddy qc_config namespace (PUSH), list & detail readable', async () => {
  const sid = 'session-wblive-1'
  const session = { id: sid, header: { version: 4, id: sid, createdAt: 5000, cwd: tmpHome, isSeeded: false }, snapshotEvents: () => [ud(0, '在 WorkBuddy 云端同步的第一问'), ad(1, '这是助手的回答，含代码：\n```js\nconsole.log(1)\n```')] }
  liveSessions.set(sid, { session })
  services.sessions.list = () => [session]; services.sessions.get = id => id === sid ? session : undefined
  for (const fn of listeners.get('session/event') ?? []) fn(session)
  let listed
  for (let i = 0; i < 50; i++) { await sleep(150); listed = await call('/api/cloud/sessions', undefined, 'GET'); if (listed.body.sessions?.some(s => s.id === sid)) break }
  const item = listed.body.sessions.find(s => s.id === sid)
  assert.ok(item, 'session appears in cloud list; last body=' + JSON.stringify(listed.body).slice(0, 300))
  assert.equal(item.title, '在 WorkBuddy 云端同步的第一问'); assert.equal(item.messageCount, 2); assert.equal(item.archived, false); assert.equal(item.sourceHost, '测试机WB')
  const detail = await call(`/api/cloud/session?id=${sid}`, undefined, 'GET')
  assert.equal(detail.status, 200); assert.equal(detail.body.session.messages.length, 2); assert.ok(detail.body.session.messages[1].text.includes('console.log(1)'))
  // 命名空间隔离：原有 projects key 不变
  assert.deepEqual(kv.get('projects').value, ['颅内血管支架'])
  assert.ok([...kv.keys()].some(k => k.startsWith('dsh_cloud_sync:v2:head:')), 'new rows are stored in the computer-name namespace')
  assert.ok(!kv.has('dsh_cloud_sync:s:' + sid), 'new writes do not use the legacy flat key')
})

await test('archive state propagates and 已归档/未归档 grouping works', async () => {
  const sid = 'session-wblive-1'
  services.workspaceRegistry.archivedSessionIds = [sid]
  for (const fn of listeners.get('session/event') ?? []) fn(liveSessions.get(sid).session)
  let list
  for (let i = 0; i < 50; i++) { await sleep(150); list = await call('/api/cloud/sessions', undefined, 'GET'); if (list.body.sessions?.find(s => s.id === sid)?.archived) break }
  assert.equal(list.body.sessions.find(s => s.id === sid).archived, true)
})

await test('import from WorkBuddy cloud creates a local session inside a workspace named after the uploading computer', async () => {
  const before = workspaces.length
  const r = await call('/api/import', { cloudSessionId: 'session-wblive-1', sourceHost: '测试机WB' })
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.ok, true)
  assert.ok(r.body.sessionId && r.body.sessionId !== 'session-wblive-1')
  assert.equal(r.body.messageCount, 2)
  assert.equal(r.body.sourceHost, '测试机WB')
  assert.equal(r.body.workspaceTitle, '测试机WB')
  assert.equal(r.body.workspaceAttached, true)
  assert.equal(workspaces.length, before + 1, 'a dedicated host workspace was created')
  const hostWorkspace = workspaces.find(w => w.title === '测试机WB')
  assert.ok(hostWorkspace); assert.equal('path' in hostWorkspace, false, '0.4 workspaces no longer carry path')
  const hostDir = services.workspaceRegistry.environments.mainDirectory(hostWorkspace.defaultEnvironmentId)
  assert.equal(path.basename(hostDir), '测试机WB'); assert.equal(path.dirname(hostDir), workspaceRoot)
  assert.ok(fs.statSync(hostDir).isDirectory())
  const local = liveSessions.get(r.body.sessionId).session
  assert.deepEqual(local.snapshotEvents().filter(e => e.type === 'user/message' || e.type === 'assistant/message').map(e => e.data.message ? e.data.message.content[0].text : e.data.content[0].text), ['在 WorkBuddy 云端同步的第一问', '这是助手的回答，含代码：\n```js\nconsole.log(1)\n```'])
  assert.equal(local.header.cwd, hostDir)
  assert.equal(r.body.workspacePath, hostDir)
  assert.ok(hostWorkspace.sessionIds.includes(r.body.sessionId))
  assert.ok(!fakeWorkspace.sessionIds.includes(r.body.sessionId), 'must not go into the default workspace')
})

await test('sync-now reconciles; status shows WorkBuddy kind & online', async () => {
  const r = await call('/api/sync-now', {})
  assert.equal(r.status, 200); assert.equal(r.body.ok, true)
  for (let i = 0; i < 20; i++) { await sleep(150); if (r.body.sync?.phase === 'online' || (await call('/api/status', undefined, 'GET')).body.sync?.phase === 'online') break }
  const st = await call('/api/status', undefined, 'GET')
  assert.equal(st.body.kind, 'workbuddy')
  assert.ok((st.body.sync?.cloudSummary?.total ?? 0) >= 1)
})

await test('same cloud session id from two computer names is grouped and imported into the matching host workspace', async () => {
  const sid = 'session-wblive-1'
  const saved = await call('/api/config', { cloudUrl: SITE, token: '', deviceName: '第二台电脑' })
  assert.equal(saved.body.deviceName, '第二台电脑')
  const synced = await call('/api/sync-now', {})
  assert.equal(synced.status, 200)
  for (let i = 0; i < 20; i++) { await sleep(120); const l = await call('/api/cloud/sessions', undefined, 'GET'); if (new Set(l.body.sessions.filter(s => s.id === sid).map(s => s.sourceHost)).size === 2) break }
  const listed = await call('/api/cloud/sessions', undefined, 'GET')
  const sameId = listed.body.sessions.filter(s => s.id === sid)
  assert.equal(sameId.length, 2, 'same id on two hosts must yield two cloud rows')
  assert.deepEqual(sameId.map(s => s.sourceHost).sort(), ['第二台电脑', '测试机WB'].sort())
  assert.ok(sameId.every(s => s.storageLayout === 'host'))
  const dOld = await call(`/api/cloud/session?id=${sid}&host=${encodeURIComponent('测试机WB')}`, undefined, 'GET')
  const dNew = await call(`/api/cloud/session?id=${sid}&host=${encodeURIComponent('第二台电脑')}`, undefined, 'GET')
  assert.equal(dOld.body.session.sourceHost, '测试机WB'); assert.equal(dNew.body.session.sourceHost, '第二台电脑')
  const imp = await call('/api/import', { cloudSessionId: sid, sourceHost: '第二台电脑' })
  assert.equal(imp.status, 200, JSON.stringify(imp.body)); assert.equal(imp.body.sourceHost, '第二台电脑'); assert.equal(imp.body.workspaceTitle, '第二台电脑'); assert.equal(imp.body.workspaceAttached, true)
  const wsOld = workspaces.find(w => w.title === '测试机WB'); const wsNew = workspaces.find(w => w.title === '第二台电脑')
  assert.ok(wsOld && wsNew && wsOld.id !== wsNew.id)
  const wsNewDir = services.workspaceRegistry.environments.mainDirectory(wsNew.defaultEnvironmentId)
  assert.equal(path.basename(wsNewDir), '第二台电脑'); assert.ok(fs.statSync(wsNewDir).isDirectory())
  assert.ok(wsNew.sessionIds.includes(imp.body.sessionId)); assert.ok(!wsOld.sessionIds.includes(imp.body.sessionId))
  const importedLocal = liveSessions.get(imp.body.sessionId).session
  assert.equal(importedLocal.header.cwd, wsNewDir)
  assert.equal((await call('/api/status', undefined, 'GET')).body.sync.cloudSummary.hosts.length, 2)
})

await test('deleting a local session removes only this computer cloud copy; another computer record with same id survives', async () => {
  const sid = 'session-wblive-1'
  const before = await call('/api/cloud/sessions', undefined, 'GET')
  assert.deepEqual(before.body.sessions.filter(s => s.id === sid).map(s => s.sourceHost).sort(), ['第二台电脑', '测试机WB'].sort())
  // 模拟用户在本地删除原会话：live/persistence 都不再包含它。
  const removed = liveSessions.get(sid); assert.ok(removed)
  liveSessions.delete(sid)
  services.sessions.list = () => [...liveSessions.values()].map(x => x.session)
  services.sessions.get = id => liveSessions.get(id)?.session
  const sync = await call('/api/sync-now', {})
  assert.equal(sync.status, 200)
  const after = await call('/api/cloud/sessions', undefined, 'GET')
  const sameId = after.body.sessions.filter(s => s.id === sid)
  assert.equal(sameId.length, 1, 'only the deleted owner computer copy should be removed; after=' + JSON.stringify(sameId.map(s => [s.sourceHost, s.storageLayout])) + ' status=' + JSON.stringify(sync.body.sync))
  assert.equal(sameId[0].sourceHost, '测试机WB', 'another computer same-id session must remain untouched')
  const detailGone = await call(`/api/cloud/session?id=${sid}&host=${encodeURIComponent('第二台电脑')}`, undefined, 'GET')
  assert.equal(detailGone.status, 404)
  const ownership = JSON.parse(fs.readFileSync(path.join(tmpHome, 'dsh-cloud-sync', 'ownership.json'), 'utf8'))
  const owned = ownership.targets[SITE].hosts['第二台电脑']
  assert.ok(Array.isArray(owned)); assert.ok(!owned.includes(sid), 'deleted id removed from persisted ownership')
})

for (const d of disposers) { try { d() } catch {} }
globalThis.fetch = realFetch
try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
