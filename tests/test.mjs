// 单元 + 集成测试：核心纯函数、云端服务、Host 插件（带假 ctx）全链路。
// 运行：node tests/test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  extractConversation, buildSnapshot, buildImportSeed, normalizeCloudUrl, cloudRequest, fingerprintOf, sanitizeIncomingSnapshot,
  classifySnapshot, isSyncableSnapshot, isSyncableSummary,
} from '../src/core.js'
// DATA_DIR 必须在模块求值前设置（cloud-server.mjs 顶层读取环境变量），因此动态导入
const cloudDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-cloud-data-'))
process.env.DATA_DIR = cloudDataDir
const { createCloudSyncServer } = await import('../server/cloud-server.mjs')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok   ${name}`) }
  catch (error) { results.push({ name, ok: false, error }); console.log(`  FAIL ${name}\n       ${error?.stack || error}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ───────────────────────── 1. 核心纯函数 ─────────────────────────
console.log('core:')
const userEvent = (seq, text, kind = 'user') => ({ type: 'user/message', seq, time: 1000 + seq, data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind } }, surfaceOp: 'append' })
const assistantEvent = (seq, blocks) => ({ type: 'assistant/message', seq, time: 2000 + seq, data: { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content: blocks, source: { kind: 'model', provider: 'x', model: 'y' } }, stream: [] }, surfaceOp: 'append' })

await test('extractConversation keeps real user + assistant text only', () => {
  const events = [
    { type: 'session', id: 'x', createdAt: 1 },
    userEvent(0, '真实提问一'),
    userEvent(1, '<system-reminder>系统注入</system-reminder>', 'runtime-context'),
    userEvent(2, '技能目录', 'skill-catalog'),
    userEvent(3, '时间', 'time-context'),
    userEvent(4, 'mnemon 检索', 'dsh-mnemon'),
    userEvent(5, '插件注入', 'plugin:hindsight'),
    assistantEvent(6, [{ type: 'reasoning', text: '内部思考不应出现' }, { type: 'text', text: '回答一' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]),
    { type: 'tool/result', seq: 7, time: 2007, data: { message: { role: 'tool', content: [{ type: 'text', text: '工具输出不应出现' }] } } },
    assistantEvent(8, [{ type: 'text', text: '回答二（续）' }]),
    userEvent(9, '真实提问二'),
    assistantEvent(10, [{ type: 'text', text: '最终回答' }]),
  ]
  const conv = extractConversation(events)
  assert.equal(conv.title, '')
  assert.deepEqual(conv.messages.map(m => [m.role, m.text]), [
    ['user', '真实提问一'], ['assistant', '回答一'], ['assistant', '回答二（续）'], ['user', '真实提问二'], ['assistant', '最终回答'],
  ])
  assert.equal(conv.userCount, 2)
  assert.equal(conv.assistantCount, 3)
  assert.equal(conv.lastEventSeq, 10)
  assert.equal(conv.lastTime, 2010)
})

await test('extractConversation excludes subagent relay and scheduled task injections (only real user input is conversation)', () => {
  const relay = [userEvent(0, '主 Agent 派活', 'agent-message'), assistantEvent(1, [{ type: 'text', text: '收到' }])]
  assert.equal(extractConversation(relay, { origin: 'subagent' }).userCount, 0, 'subagent relay is never a real user message')
  assert.equal(extractConversation(relay, { origin: 'subagent' }).messages.length, 1, 'only the assistant reply remains, and snapshot eligibility still rejects it')
  const sched = [userEvent(0, '[SCHEDULE REMINDER] 每日同步', 'schedule'), assistantEvent(1, [{ type: 'text', text: 'OK' }])]
  assert.equal(extractConversation(sched).userCount, 0, 'scheduled reminder is not a user-created conversation')
  assert.equal(buildSnapshot({ id: 's-sched', header: {}, events: sched, archived: true, host: 'PC-A' }), null)
})

await test('only user-created main sessions are syncable; manual archive is kept, subagent/automation excluded', () => {
  const userEvents = [userEvent(0, '我自己提的问题'), assistantEvent(1, [{ type: 'text', text: '回答' }])]
  const manualArchived = buildSnapshot({ id: 's-manual', header: {}, events: userEvents, archived: true, host: 'PC-A' })
  assert.ok(manualArchived); assert.equal(manualArchived.archived, true); assert.equal(classifySnapshot(manualArchived), 'user'); assert.equal(isSyncableSnapshot(manualArchived), true)
  assert.equal(buildSnapshot({ id: 's-sub', header: { origin: 'subagent', parentSession: 's-parent' }, events: [...userEvents, userEvent(2, '派活', 'agent-message')], archived: false, host: 'PC-A' }), null)
  assert.equal(buildSnapshot({ id: 's-child', header: { delegationDepth: 1 }, events: userEvents, archived: false, host: 'PC-A' }), null)
  // 旧版已上传的自动化记录：没有结构化 source 了，但首条 user 正文仍是 SCHEDULE REMINDER。
  const legacyScheduled = { id: 'legacy-sched', title: '每日知识库同步（坚果云+钉钉） · 2026-12-25 08:48', archived: true, origin: undefined, messages: [{ role: 'user', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "x"' }, { role: 'assistant', text: '同步完成' }] }
  assert.equal(classifySnapshot(legacyScheduled), 'automation'); assert.equal(isSyncableSnapshot(legacyScheduled), false)
  assert.equal(isSyncableSummary({ id: 'legacy-sched', title: legacyScheduled.title, origin: undefined }), false)
  assert.equal(isSyncableSummary({ id: 'legacy-sub', title: 'Mnemon · Idle review', origin: 'subagent' }), false)
  assert.equal(isSyncableSummary({ id: 'legacy-user', title: '每日知识库同步规则讨论', origin: undefined, archived: true }), true, 'manual user session is not excluded by keyword')
  assert.equal(isSyncableSummary({ id: 's-manual', title: '我自己提的问题', origin: undefined, archived: true }), true)
})

await test('extractConversation uses last session/title; fallbackTitle when none', () => {
  const events = [{ type: 'session/title', seq: 0, data: { title: '旧标题' } }, userEvent(1, '第一句话'), { type: 'session/title', seq: 2, data: { title: '新标题' } }]
  assert.equal(extractConversation(events).title, '新标题')
  const snap = buildSnapshot({ id: 'session-abc1234567', header: { createdAt: 5 }, events: [userEvent(0, '没有标题的会话\n第二行')], archived: false })
  assert.equal(snap.title, '没有标题的会话 第二行')
  assert.equal(snap.messages.length, 1)
})

await test('buildSnapshot: empty conversation → null; archived flag kept', () => {
  assert.equal(buildSnapshot({ id: 's1', header: {}, events: [userEvent(0, 'x', 'runtime-context')], archived: false }), null)
  const snap = buildSnapshot({ id: 's1', header: { createdAt: 100 }, events: [userEvent(0, 'hi'), assistantEvent(1, [{ type: 'text', text: 'hello' }])], archived: true })
  assert.equal(snap.archived, true)
  assert.equal(snap.fp, fingerprintOf(snap))
  assert.ok(!JSON.stringify(snap).includes('内部思考'))
})

await test('normalizeCloudUrl accepts IP/host/port/path, rejects bad input', () => {
  assert.equal(normalizeCloudUrl('1.2.3.4:8787').url, 'http://1.2.3.4:8787')
  assert.equal(normalizeCloudUrl(' https://sync.example.com/ ').url, 'https://sync.example.com')
  assert.equal(normalizeCloudUrl('http://sync.example.com:8787/base/').url, 'http://sync.example.com:8787/base')
  assert.equal(normalizeCloudUrl('   ').url, '')
  assert.equal(normalizeCloudUrl('ftp://x').ok, false)
  assert.equal(normalizeCloudUrl('http://[bad').ok, false)
})

await test('buildImportSeed: seq contiguous, alternation U/A, title event, system head first', () => {
  const snap = { title: '测试标题', messages: [
    { role: 'user', text: '问题1', time: 1000 }, { role: 'assistant', text: '回答1a', time: 2000 }, { role: 'assistant', text: '回答1b', time: 3000 },
    { role: 'user', text: '问题2', time: 4000 }, { role: 'assistant', text: '回答2', time: 5000 },
  ] }
  const { header, events } = buildImportSeed(snap, { sessionId: 'session-fixed', cwd: 'C:/tmp', newId: () => 'id' })
  assert.equal(header.id, 'session-fixed'); assert.equal(header.version, 4); assert.equal(header.cwd, 'C:/tmp'); assert.equal(header.isSeeded, false)
  events.forEach((e, i) => { assert.equal(e.seq, i); assert.ok(e.time >= events[i - 1]?.time || i === 0, 'time non-decreasing') })
  const types = events.map(e => e.type)
  assert.equal(types[0], 'turn/start')
  const systemIdx = types.indexOf('system/message')
  const userIdx = types.indexOf('user/message')
  assert.ok(systemIdx === 2 && userIdx === 3)
  assert.equal(events[systemIdx].data.message.content.length, 0)
  assert.equal(events[systemIdx].data.message.role, 'system')
  const turns = events.filter(e => e.type === 'turn/end')
  assert.equal(turns.length, 2)
  assert.equal(turns[0].data.reason.kind, 'completed')
  const title = events.find(e => e.type === 'session/title')
  assert.equal(title.data.title, '测试标题')
  assert.equal(title.data.source.kind, 'user')
  // 再次用 extractConversation 读回：正文与条数一致（不含 system）
  const conv = extractConversation(events)
  assert.deepEqual(conv.messages.map(m => [m.role, m.text]), snap.messages.map(m => [m.role, m.text]))
  assert.equal(conv.title, '测试标题')
  // 段内两个 assistant：第二个应开新 step
  const asst = events.filter(e => e.type === 'assistant/message')
  assert.equal(asst[0].data.step, 1); assert.equal(asst[1].data.step, 2); assert.equal(asst[2].data.turn, 2)
  const steps = events.filter(e => e.type === 'step/end')
  assert.equal(steps[0].data.step, 2, 'first turn closes at step 2')
})

await test('sanitizeIncomingSnapshot validates', () => {
  assert.equal(sanitizeIncomingSnapshot(null, 'x').ok, false)
  assert.equal(sanitizeIncomingSnapshot({ id: 'y', messages: [] }, 'x').ok, false)
  assert.equal(sanitizeIncomingSnapshot({ id: 'x', messages: [{ role: 'system', text: 'x' }] }, 'x').ok, false)
  const ok = sanitizeIncomingSnapshot({ id: 'x', title: '', messages: [{ role: 'user', text: 'hi', time: 5 }] }, 'x')
  assert.equal(ok.ok, true); assert.ok(ok.snapshot.title.length > 0); assert.equal(ok.snapshot.messageCount, 1); assert.ok(ok.snapshot.fp)
})

// ───────────────────────── 2. 云端服务 ─────────────────────────
console.log('cloud server:')
const cloud = createCloudSyncServer()
await new Promise(r => cloud.listen(0, '127.0.0.1', r))
const cloudPort = cloud.address().port
const CLOUD_URL = `http://127.0.0.1:${cloudPort}`
// 注意：模块顶层读取的 TOKEN 环境变量决定鉴权；测试环境未设置 → 不鉴权。鉴权逻辑另用单元级直接校验（见下）

await test('cloud /health + auth-disabled list', async () => {
  const health = await cloudRequest(CLOUD_URL, '/health')
  assert.equal(health.ok, true); assert.equal(health.data.service, 'dsh-cloud-sync')
  const list = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  assert.equal(list.ok, true); assert.deepEqual(list.data.sessions, [])
})

await test('cloud PUT → GET list/detail → fp + archivedAt', async () => {
  const snap = buildSnapshot({ id: 'session-a', header: { createdAt: 100 }, events: [userEvent(0, '你好'), assistantEvent(1, [{ type: 'text', text: '你好！' }])], archived: false, host: 'PC-A' })
  const put = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-a', { method: 'PUT', body: snap })
  assert.equal(put.ok, true)
  const list = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  assert.equal(list.data.sessions.length, 1)
  assert.equal(list.data.sessions[0].title, snap.title)
  assert.equal(list.data.sessions[0].sourceHost, 'PC-A')
  const detail = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-a')
  assert.equal(detail.data.session.messages.length, 2)
  // 归档状态变化：同 id 覆盖
  const archivedSnap = { ...snap, archived: true }
  await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-a', { method: 'PUT', body: archivedSnap })
  const list2 = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  assert.equal(list2.data.sessions[0].archived, true)
  assert.ok(list2.data.sessions[0].archivedAt > 0)
  // 不存在的 id → 404 → 友好错误
  const missing = await cloudRequest(CLOUD_URL, '/api/v1/sessions/nope')
  assert.equal(missing.ok, false); assert.equal(missing.status, 404)
})

await test('cloud rejects bad id / bad body / wrong path / DELETE', async () => {
  const bad = await cloudRequest(CLOUD_URL, '/api/v1/sessions/bad%20id')
  assert.equal(bad.status, 400)
  const badBody = await cloudRequest(CLOUD_URL, '/api/v1/sessions/good', { method: 'PUT', body: { id: 'good', messages: 'no' } })
  assert.equal(badBody.status, 400)
  const nf = await cloudRequest(CLOUD_URL, '/api/v2/x')
  assert.equal(nf.status, 404)
  const del = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-a', { method: 'DELETE' })
  assert.equal(del.ok, true)
  const list = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  assert.equal(list.data.sessions.length, 0)
})

await test('cloud concurrent PUTs for same id end with valid JSON', async () => {
  const mk = n => buildSnapshot({ id: 'session-race', header: { createdAt: 100 }, events: [userEvent(0, `消息${n}`), assistantEvent(1, [{ type: 'text', text: `回复${n}` }])], archived: n % 2 === 0 })
  await Promise.all([1, 2, 3, 4, 5].map(n => cloudRequest(CLOUD_URL, '/api/v1/sessions/session-race', { method: 'PUT', body: mk(n) })))
  const detail = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-race')
  assert.equal(detail.ok, true)
  assert.equal(detail.data.session.messages.length, 2)
})

await test('cloud stores same session id under different computer directories and resolves by host', async () => {
  const mk = (host, text) => buildSnapshot({ id: 'session-shared', header: { createdAt: 100 }, events: [userEvent(0, text), assistantEvent(1, [{ type: 'text', text: `回复-${host}` }])], archived: false, host })
  const a = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared', { method: 'PUT', body: mk('PC-A', '来自 A') })
  const b = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared', { method: 'PUT', body: mk('PC-B', '来自 B') })
  assert.equal(a.ok, true); assert.equal(b.ok, true); assert.equal(a.data.sourceHost, 'PC-A'); assert.equal(b.data.sourceHost, 'PC-B')
  const list = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  const rows = list.data.sessions.filter(s => s.id === 'session-shared')
  assert.equal(rows.length, 2); assert.deepEqual(rows.map(s => s.sourceHost).sort(), ['PC-A', 'PC-B']); assert.ok(rows.every(s => s.storageLayout === 'host'))
  const dirA = path.join(cloudDataDir, 'sessions', 'PC-A'); const dirB = path.join(cloudDataDir, 'sessions', 'PC-B')
  assert.ok(fs.statSync(dirA).isDirectory()); assert.ok(fs.statSync(dirB).isDirectory())
  assert.equal(fs.readdirSync(dirA).filter(n => n.endsWith('.json')).length, 1); assert.equal(fs.readdirSync(dirB).filter(n => n.endsWith('.json')).length, 1)
  const ga = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared?host=PC-A'); assert.equal(ga.data.session.sourceHost, 'PC-A'); assert.equal(ga.data.session.messages[0].text, '来自 A')
  const gb = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared?host=PC-B'); assert.equal(gb.data.session.sourceHost, 'PC-B'); assert.equal(gb.data.session.messages[0].text, '来自 B')
  const ambiguous = await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared'); assert.equal(ambiguous.status, 404, 'without host a duplicate id is ambiguous and not guessed')
  assert.equal((await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared?host=PC-A', { method: 'DELETE' })).ok, true)
  const after = (await cloudRequest(CLOUD_URL, '/api/v1/sessions')).data.sessions.filter(s => s.id === 'session-shared')
  assert.equal(after.length, 1); assert.equal(after[0].sourceHost, 'PC-B')
  assert.equal((await cloudRequest(CLOUD_URL, '/api/v1/sessions/session-shared?host=PC-B', { method: 'DELETE' })).ok, true)
})

// ───────────────────────── 3. Host 插件（假 ctx） ─────────────────────────
console.log('host plugin (fake ctx):')
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-'))
process.env.DSH_HOME = tmpHome
const plugin = await import('../index.js')
assert.equal(typeof plugin.apply, 'function')

function makeFakeCtx() {
  const listeners = new Map()
  const routes = new Map()
  const liveSessions = new Map()
  const stored = new Map()
  const workspaces = []
  const environments = new Map()
  const injectDeps = []
  const ctx = {
    logger: { info: () => {}, warn: console.warn },
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    on: (evt, fn) => { if (!listeners.has(evt)) listeners.set(evt, []); listeners.get(evt).push(fn); return () => {} },
    get: name => services[name],
    inject: (deps, cb) => {
      injectDeps.push([...deps])
      // 对齐真实 DSH 的 ctx.inject：作用域上下文自身带所注入的服务（webServer / connection），effect 可链式调用并返回清理函数
      const scoped = {
        webServer: services.webServer,
        connection: ctx.connection,
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
      }
      cb(scoped)
    },
    connection: { admit: req => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } },
  }
  const disposers = []
  const services = {
    webServer: ctx.webServer,
    sessions: { list: () => [...liveSessions.values()].map(x => x.session), get: id => liveSessions.get(id)?.session },
    sessionPersistence: { list: async () => [...stored.entries()].map(([id, s]) => ({ header: s.header, location: { path: path.join(tmpHome, 'fake', `${id}.json`) } })) },
    sessionData: { create: async (header, opts) => ({ header, seed: opts.seed }) },
    agents: { createFromData: async (data, opts) => { const ag = { id: data.header.id, header: data.header, events: data.seed }; liveSessions.set(ag.id, { session: { ...ag, snapshotEvents: () => ag.events, header: data.header } }); return { agent: { id: ag.id, header: data.header }, dispose: async () => {} } } },
    workspaceRegistry: {
      archivedSessionIds: [], list: () => workspaces,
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
    },
    workingDirectory: { defaultDirectory: tmpHome },
  }
  return { ctx, listeners, routes, liveSessions, stored, workspaces, environments, injectDeps, disposers, services }
}
const fake = makeFakeCtx()
const handle = plugin.apply(fake.ctx, { debounceMs: 60, reconcileMs: 600000, requestTimeoutMs: 5000, workspaceRoot: path.join(tmpHome, 'DSH-Workspaces'), deleteGraceMs: 80 })
await sleep(100)
const ROUTE = '/plugins/dsh-cloud-sync'

const { Readable } = await import('node:stream')
async function callRoute(sub, body, method = 'POST') {
  const route = fake.routes.get(ROUTE + sub.split('?')[0])
  assert.ok(route, `route ${sub} registered`)
  let status = 0; let payload = ''
  const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method; req.url = ROUTE + sub; req.headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' }; req.socket = {}
  const res = { writableEnded: false, writeHead(s) { status = s }, end(p) { payload = p; this.writableEnded = true } }
  await route.handler(req, res)
  return { status, body: payload ? JSON.parse(payload) : null }
}

await test('host routes registered under /plugins/dsh-cloud-sync/api', () => {
  for (const r of ['/api/status', '/api/config', '/api/test', '/api/sync-now', '/api/cloud/sessions', '/api/cloud/session', '/api/import']) {
    assert.ok(fake.routes.has(ROUTE + r), r)
  }
})

await test('host: initial status unconfigured; config saved with normalized URL', async () => {
  const s0 = await callRoute('/api/status', undefined, 'GET')
  assert.equal(s0.body.configured, false)
  const s1 = await callRoute('/api/config', { cloudUrl: CLOUD_URL.replace('http://', ''), token: '', deviceName: '测试机A' })
  assert.equal(s1.status, 200); assert.equal(s1.body.configured, true); assert.equal(s1.body.cloudUrl, CLOUD_URL)
  const savedFile = JSON.parse(fs.readFileSync(path.join(tmpHome, 'dsh-cloud-sync', 'config.json'), 'utf8'))
  assert.equal(savedFile.cloudUrl, CLOUD_URL); assert.equal(savedFile.deviceName, '测试机A')
  const bad = await callRoute('/api/config', { cloudUrl: 'ftp://nope' })
  assert.equal(bad.status, 400)
  const tested = await callRoute('/api/test', {})
  assert.equal(tested.body.ok, true)
})

await test('host: injects the 0.4 colon authentication key, not the legacy dotted key', () => {
  assert.ok(fake.injectDeps.some(deps => deps.includes('connection:authentication')), 'injects connection:authentication')
  assert.ok(!fake.injectDeps.some(deps => deps.includes('connection.authentication')), 'no legacy dotted key')
})

await test('host: live session events → PUT to cloud → visible in /api/cloud/sessions & detail', async () => {
  const sid = 'session-live-1'
  const header = { version: 4, id: sid, createdAt: 1000, cwd: tmpHome, isSeeded: false, agentPreset: 'cordis' }
  const events = [userEvent(0, '实时同步测试'), assistantEvent(1, [{ type: 'reasoning', text: 'sec' }, { type: 'text', text: '已收到。' }])]
  const session = { id: sid, header, snapshotEvents: () => events }
  fake.services.sessions.list = () => [session]; fake.services.sessions.get = id => id === sid ? session : undefined
  for (const fn of fake.listeners.get('session/event') ?? []) fn(session)
  // 等防抖推送完成
  for (let i = 0; i < 40; i++) { await sleep(100); const l = await cloudRequest(CLOUD_URL, '/api/v1/sessions'); if (l.data.sessions.some(s => s.id === sid)) break }
  const list = await callRoute('/api/cloud/sessions', undefined, 'GET')
  const item = list.body.sessions.find(s => s.id === sid)
  assert.ok(item, 'session synced to cloud')
  assert.equal(item.title, '实时同步测试'); assert.equal(item.messageCount, 2); assert.equal(item.archived, false); assert.equal(item.sourceHost, '测试机A')
  const detail = await callRoute(`/api/cloud/session?id=${sid}`, undefined, 'GET')
  assert.deepEqual(detail.body.session.messages.map(m => m.text), ['实时同步测试', '已收到。'])
  console.log('       (detail.body.session exists: ' + !!detail.body.session + ')')
})

await test('host: archive flag change propagates on next event/reconcile', async () => {
  const sid = 'session-live-1'
  fake.services.workspaceRegistry.archivedSessionIds = [sid]
  for (const fn of fake.listeners.get('session/event') ?? []) fn(fake.services.sessions.get(sid))
  for (let i = 0; i < 40; i++) { await sleep(100); const l = await cloudRequest(CLOUD_URL, '/api/v1/sessions'); if (l.data.sessions.some(s => s.id === sid && s.archived)) break }
  const list = await callRoute('/api/cloud/sessions', undefined, 'GET')
  assert.equal(list.body.sessions.find(s => s.id === sid).archived, true)
})

await test('host: import creates a new local session with seeded events and attaches workspace', async () => {
  const detail = await callRoute('/api/cloud/session?id=session-live-1', undefined, 'GET')
  const cloudSession = detail.body.session
  const created = await callRoute('/api/import', { cloudSessionId: 'session-live-1' })
  assert.equal(created.status, 200); assert.equal(created.body.ok, true)
  assert.ok(created.body.sessionId.startsWith('session-'))
  assert.notEqual(created.body.sessionId, 'session-live-1', 'new local id distinct from cloud id')
  assert.equal(created.body.messageCount, 2)
  const local = fake.liveSessions.get(created.body.sessionId).session
  const conv = extractConversation(local.events)
  assert.deepEqual(conv.messages.map(m => [m.role, m.text]), cloudSession.messages.map(m => [m.role, m.text]))
  assert.ok(conv.title.includes('云同步'))
  assert.equal(created.body.workspaceTitle, '测试机A'); assert.equal(created.body.workspaceAttached, true)
  const hostWorkspace = fake.workspaces.find(w => w.title === '测试机A')
  assert.ok(hostWorkspace); assert.equal('path' in hostWorkspace, false, '0.4 workspaces no longer carry path')
  const hostDir = fake.services.workspaceRegistry.environments.mainDirectory(hostWorkspace.defaultEnvironmentId)
  assert.equal(path.basename(hostDir), '测试机A')
  assert.ok(fs.statSync(hostDir).isDirectory()); assert.ok(hostWorkspace.sessionIds.includes(created.body.sessionId))
  assert.equal(local.header.version, 4); assert.equal(local.header.cwd, hostDir)
  assert.equal(created.body.workspacePath, hostDir)
})

await test('host: repeated import reuses the host workspace main directory', async () => {
  const before = fake.workspaces.length
  const created = await callRoute('/api/import', { cloudSessionId: 'session-live-1' })
  assert.equal(created.status, 200); assert.equal(created.body.ok, true)
  assert.equal(fake.workspaces.length, before, 'existing workspace is reused')
  const hostWorkspace = fake.workspaces.find(w => w.title === '测试机A')
  const hostDir = fake.services.workspaceRegistry.environments.mainDirectory(hostWorkspace.defaultEnvironmentId)
  assert.equal(created.body.workspaceId, hostWorkspace.id)
  assert.equal(created.body.workspacePath, hostDir)
  assert.ok(hostWorkspace.sessionIds.includes(created.body.sessionId))
  assert.equal(fake.liveSessions.get(created.body.sessionId).session.header.cwd, hostDir)
})

await test('host: importing unknown session returns error', async () => {
  const r = await callRoute('/api/import', { cloudSessionId: 'no-such-id' })
  assert.equal(r.body.ok, false); assert.match(r.body.error, /404|不存在|not found/i)
})

await test('host: sync-now forces full reconcile', async () => {
  const r = await callRoute('/api/sync-now', {})
  assert.equal(r.status, 200); assert.equal(r.body.ok, true)
})

await test('host: subagent and schedule-generated conversations are hidden from list/detail and refused by import', async () => {
  const now = Date.now()
  const legacySub = { protocol: 1, id: 'session-legacy-sub', title: 'Mnemon · Idle review', archived: true, createdAt: now, updatedAt: now, messageCount: 1, origin: 'subagent', sourceHost: 'PC-LEGACY', messages: [{ role: 'user', text: '你是子代理，执行审查', time: now }], fp: 'fp-sub' }
  const legacySched = { protocol: 1, id: 'session-legacy-sched', title: '每日知识库同步（坚果云+钉钉） · 2026-12-25 08:48', archived: true, createdAt: now, updatedAt: now, messageCount: 2, sourceHost: 'PC-LEGACY', messages: [{ role: 'user', text: '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nschedule_id_json: "schedule-x"', time: now }, { role: 'assistant', text: '同步完成', time: now + 1 }], fp: 'fp-sched' }
  for (const snap of [legacySub, legacySched]) { const put = await cloudRequest(CLOUD_URL, `/api/v1/sessions/${snap.id}`, { method: 'PUT', body: snap }); assert.equal(put.ok, true, JSON.stringify(put)) }
  const listed = await callRoute('/api/cloud/sessions', undefined, 'GET')
  assert.ok(!listed.body.sessions.some(s => s.id === legacySub.id || s.id === legacySched.id), 'excluded sessions must not appear in plugin list')
  const detailSub = await callRoute(`/api/cloud/session?id=${legacySub.id}&host=${encodeURIComponent('PC-LEGACY')}`, undefined, 'GET'); assert.equal(detailSub.status, 404)
  const detailSched = await callRoute(`/api/cloud/session?id=${legacySched.id}&host=${encodeURIComponent('PC-LEGACY')}`, undefined, 'GET'); assert.equal(detailSched.status, 404)
  const imp = await callRoute('/api/import', { cloudSessionId: legacySched.id, sourceHost: 'PC-LEGACY' }); assert.equal(imp.status, 500); assert.match(imp.body.error, /自动化|子代理|只允许|不存在|404/)
  for (const id of [legacySub.id, legacySched.id]) await cloudRequest(CLOUD_URL, `/api/v1/sessions/${id}?host=PC-LEGACY`, { method: 'DELETE' })
})

await test('host: deleting a local session triggers deletion of its cloud copy using persisted ownership', async () => {
  const sid = 'session-live-1'
  const before = await callRoute('/api/cloud/session?id=' + sid, undefined, 'GET')
  assert.equal(before.status, 200)
  // 删除本地会话：live registry + persistence 都不再列出它。
  const originalList = fake.services.sessions.list
  const originalGet = fake.services.sessions.get
  fake.liveSessions.delete(sid)
  fake.services.sessions.list = () => [...fake.liveSessions.values()].map(x => x.session).filter(s => s.id !== sid)
  fake.services.sessions.get = id => id === sid ? undefined : originalGet(id)
  const r = await callRoute('/api/sync-now', {})
  assert.equal(r.status, 200)
  assert.ok((r.body.sync?.lastDeletedAt ?? 0) > 0, 'sync status records a propagated deletion')
  const after = await callRoute('/api/cloud/session?id=' + sid, undefined, 'GET')
  assert.equal(after.status, 404, 'cloud copy is gone after local deletion')
  const raw = await cloudRequest(CLOUD_URL, '/api/v1/sessions')
  assert.ok(!raw.data.sessions.some(s => s.id === sid))
  const own = JSON.parse(fs.readFileSync(path.join(tmpHome, 'dsh-cloud-sync', 'ownership.json'), 'utf8'))
  assert.ok(!own.targets[CLOUD_URL].hosts['测试机A'].includes(sid))
  // 清理这个测试里其它 imported fixture 不影响后续断言；cloud server 仅本机测试实例。
})

await test('host: non-owner denied', async () => {
  const saved = fake.services.webServer // noop
  const original = fake.ctx.connection.admit
  fake.ctx.connection.admit = () => ({ rejection: 403 })
  const r = await callRoute('/api/status', undefined, 'GET')
  assert.equal(r.status, 403)
  fake.ctx.connection.admit = original
})

await test('host: token auth on separate cloud instance', async () => {
  // 启动带令牌的第二个云端实例：通过子进程，避免模块缓存的环境变量
  const { spawn } = await import('node:child_process')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-auth-'))
  const port = 18000 + Math.floor(Math.random() * 1000)
  const child = spawn(process.execPath, [path.join(HERE, '..', 'server', 'cloud-server.mjs')], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', CLOUD_SYNC_TOKEN: 'secret-token-123', DATA_DIR: dataDir }, stdio: 'ignore' })
  try {
    const url = `http://127.0.0.1:${port}`
    let up = false
    for (let i = 0; i < 40; i++) { await sleep(100); const h = await cloudRequest(url, '/health'); if (h.ok) { up = true; break } }
    assert.ok(up, 'auth cloud instance started')
    const noToken = await cloudRequest(url, '/api/v1/sessions')
    assert.equal(noToken.ok, false); assert.equal(noToken.status, 401)
    const wrong = await cloudRequest(url, '/api/v1/sessions', { token: 'wrong' })
    assert.equal(wrong.status, 401)
    const good = await cloudRequest(url, '/api/v1/sessions', { token: 'secret-token-123' })
    assert.equal(good.ok, true)
  } finally { try { child.kill() } catch {} }
})

// 清理
for (const d of fake.disposers) { try { d() } catch {} }
cloud.close()
try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}
try { fs.rmSync(cloudDataDir, { recursive: true, force: true }) } catch {}
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
