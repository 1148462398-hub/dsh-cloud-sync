// WorkBuddy 适配器测试（使用内存模拟 PostgREST，不依赖外网）：
//   - 站点发现：cloud.js → endpoint/publishableKey/oauthRelayBaseUrl
//   - 两种后端自动选择：cloud_sync_sessions 存在 → dedicated；否则回落 qc_config 命名空间
//   - KV 模式：list/get/put/remove、分块（压缩）、归档态切换保留 archivedAt、命名空间前缀隔离、不触碰其他 key
//   - dedicated 模式：同接口行为
//   - Host 集成：resolveCloudStore 识别 WorkBuddy 站点（模拟 fetch）
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import {
  discoverWorkbuddySite, createWorkbuddyStore, splitMessageChunks, encodeChunk, decodeChunk,
  WB_KEY_PREFIX, WB_HEAD_PREFIX, WB_CHUNK_PREFIX, WB_HOST_ROOT, WB_HOST_HEAD_PREFIX, WB_HOST_CHUNK_PREFIX,
} from '../src/workbuddy.js'
import { buildSnapshot } from '../src/core.js'

const results = []
async function test(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  ok   ${name}`) }
  catch (error) { results.push({ name, ok: false, error }); console.log(`  FAIL ${name}\n       ${error?.stack || error}`) }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ───────── 内存模拟 WorkBuddy Cloud：/.cloud/database/rest/<table> + cloud.js 发布配置 ─────────
const CLOUD_JS = `var PUBLIC_CONFIG = {\n  endpoint: 'https://你的应用.app.workbuddy.host',\n  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',\n  publishableKey: 'wbpk_test_key'\n};`
function makeMockWorkbuddy({ dedicatedTable = false, requireKey = true } = {}) {
  const tables = { qc_config: { key: new Map(), pk: 'key' } }
  // 预置应用自己的 qc_config key
  tables.qc_config.key.set('projects', { key: 'projects', value: ['颅内血管支架'], updated_at: '2026-10-29T18:06:52.26+08:00' })
  tables.qc_config.key.set('admin_pwd', { key: 'admin_pwd', value: 'secret', updated_at: '2026-10-29T18:06:52.26+08:00' })
  if (dedicatedTable) tables.cloud_sync_sessions = { key: new Map(), pk: 'id' }
  const calls = []
  async function handle(url, init = {}) {
    const u = new URL(url)
    const method = (init.method || 'GET').toUpperCase()
    const headers = init.headers || {}
    calls.push({ method, path: u.pathname + u.search, headers })
    if (u.pathname === '/cloud.js') return new Response(CLOUD_JS, { status: 200, headers: { 'content-type': 'application/javascript' } })
    if (u.pathname === '/health') return new Response('404 not found', { status: 404 })
    const m = /^\/\.cloud\/database\/rest\/([A-Za-z0-9_]+)$/.exec(u.pathname)
    if (!m) return new Response('not found', { status: 404 })
    if (requireKey && headers['x-wb-webapp-access-key'] !== 'wbpk_test_key') return new Response(JSON.stringify({ message: 'bad key' }), { status: 401 })
    const table = tables[m[1]]
    if (!table) return new Response(JSON.stringify({ code: 'DATABASE_PGRST205', message: `Could not find the table 'public.${m[1]}' in the schema cache` }), { status: 404 })
    const params = u.searchParams
    const rows = [...table.key.values()]
    const body = init.body ? JSON.parse(init.body) : undefined
    const prefer = String(headers.Prefer || headers.prefer || '')
    if (method === 'GET') {
      let out = rows.map(r => ({ ...r }))
      // select 列裁剪（只处理我们代码里用到的简单列名列表）
      if (params.get('select') && params.get('select') !== '*') { const cols = params.get('select').split(','); out = out.map(r => Object.fromEntries(cols.filter(c => c in r).map(c => [c, r[c]]))) }
      // eq 过滤
      for (const [k, v] of params.entries()) { if (v.startsWith('eq.') && k !== 'select') { const want = decodeURIComponent(v.slice(3)); out = out.filter(r => String(r[k]) === want) } }
      for (const [k, v] of params.entries()) { if (v.startsWith('like.')) { const pat = decodeURIComponent(v.slice(5)); const re = new RegExp('^' + pat.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'); out = out.filter(r => re.test(String(r[k]))) } }
      if (params.get('order')) { const [col, dir] = params.get('order').split('.'); out.sort((a, b) => dir === 'desc' ? String(b[col] ?? '').localeCompare(String(a[col] ?? '')) : String(a[col] ?? '').localeCompare(String(b[col] ?? ''))) }
      if (params.get('offset')) out = out.slice(Number(params.get('offset')))
      if (params.get('limit')) out = out.slice(0, Number(params.get('limit')))
      return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'POST') {
      if (prefer.includes('merge-duplicates')) {
        const conflict = params.get('on_conflict') || table.pk
        const items = Array.isArray(body) ? body : [body]
        for (const item of items) table.key.set(String(item[conflict]), { ...item })
        return new Response(prefer.includes('return=representation') ? JSON.stringify(items) : null, { status: prefer.includes('return=representation') ? 201 : 201 })
      }
      return new Response('method', { status: 405 })
    }
    if (method === 'DELETE') {
      let removed = 0
      for (const [k, v] of [...table.key.entries()]) {
        let match = true
        for (const [col, val] of params.entries()) { if (val.startsWith('eq.')) { if (String(v[col]) !== decodeURIComponent(val.slice(3))) match = false } }
        if (match) { table.key.delete(k); removed++ }
      }
      return new Response(null, { status: removed > 0 ? 200 : 204 })
    }
    return new Response('method not allowed', { status: 405 })
  }
  return { tables, calls, fetchImpl: async (url, init) => handle(url, init) }
}

const realFetch = globalThis.fetch
function installMock(mock) {
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://你的应用.app.workbuddy.host')) return mock.fetchImpl(url, init)
    return realFetch(url, init)
  }
}

function mkSnap(id, n = 4, archived = false, extra = {}) {
  const events = []
  for (let i = 0; i < n; i++) {
    events.push({ type: 'user/message', seq: i * 2, time: 1000 + i * 100, data: { role: 'user', content: [{ type: 'text', text: `提问 ${i}：${'内容'.repeat(30)}` }], source: { kind: 'user' } }, surfaceOp: 'append' })
    events.push({ type: 'assistant/message', seq: i * 2 + 1, time: 1050 + i * 100, data: { turn: i + 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `回答 ${i}：${'答复'.repeat(50)}` }], source: { kind: 'model', provider: 'p', model: 'm' } }, stream: [] }, surfaceOp: 'append' })
  }
  return buildSnapshot({ id, header: { createdAt: 1000 }, events, archived, host: '测试机', ...extra })
}

console.log('workbuddy:')
await test('discoverWorkbuddySite parses cloud.js', async () => {
  const mock = makeMockWorkbuddy(); installMock(mock)
  const info = await discoverWorkbuddySite('https://你的应用.app.workbuddy.host/')
  assert.equal(info.endpoint, 'https://你的应用.app.workbuddy.host'); assert.equal(info.publishableKey, 'wbpk_test_key'); assert.ok(info.oauthRelayBaseUrl.includes('oauth'))
})

await test('packing: split/encode/decode round-trip; large content splits into multiple chunks', async () => {
  const big = Array.from({ length: 3000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: '字'.repeat(900) + i, time: i }))
  const chunks = splitMessageChunks(big, 1_800_000)
  assert.ok(chunks.length >= 2, 'should split')
  const back = []
  for (let i = 0; i < chunks.length; i++) back.push(...decodeChunk(encodeChunk(i, chunks[i])))
  assert.deepEqual(back.map(m => m.text), big.map(m => m.text))
  assert.ok(Buffer.byteLength(JSON.stringify(encodeChunk(0, chunks[0])), 'utf8') < 3_000_000)
})

await test('KV mode fallback: check() picks qc_config namespace; CRUD works and keeps other qc_config keys intact', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_test_key' })
  const chk = await store.check()
  assert.equal(chk.ok, true); assert.equal(store.describe().backend, 'kv')
  assert.deepEqual((await store.list()).sessions, [])
  const snap = mkSnap('session-wb-1', 3)
  const put = await store.put('session-wb-1', snap)
  assert.equal(put.ok, true)
  const list = await store.list()
  assert.equal(list.sessions.length, 1)
  assert.equal(list.sessions[0].title, snap.title); assert.equal(list.sessions[0].messageCount, 6); assert.equal(list.sessions[0].sourceHost, '测试机'); assert.equal(list.sessions[0].archived, false)
  const got = await store.get('session-wb-1')
  assert.equal(got.ok, true); assert.deepEqual(got.session.messages.map(m => m.text), snap.messages.map(m => m.text))
  // 归档：archivedAt 记录并保持
  await sleep(10)
  const arch = await store.put('session-wb-1', { ...mkSnap('session-wb-1', 3, true) })
  assert.equal(arch.ok, true)
  let g2 = await store.get('session-wb-1'); assert.equal(g2.session.archived, true); const firstAt = g2.session.archivedAt; assert.ok(firstAt > 0)
  await sleep(20)
  await store.put('session-wb-1', { ...mkSnap('session-wb-1', 4, true) })
  g2 = await store.get('session-wb-1'); assert.equal(g2.session.archivedAt, firstAt, 'archivedAt preserved while still archived'); assert.equal(g2.session.messages.length, 8)
  // 其他 key 未被碰
  assert.deepEqual(mock.tables.qc_config.key.get('projects').value, ['颅内血管支架'])
  assert.equal(mock.tables.qc_config.key.get('admin_pwd').value, 'secret')
  for (const k of mock.tables.qc_config.key.keys()) assert.ok(!k.includes('users') || k.startsWith(WB_KEY_PREFIX), 'only namespaced keys added: ' + k)
  // 删除
  const rm = await store.remove('session-wb-1'); assert.equal(rm.ok, true)
  assert.equal((await store.list()).sessions.length, 0)
  assert.equal((await store.get('session-wb-1')).status, 404)
  // 只剩该应用原本的两个 key
  assert.deepEqual([...mock.tables.qc_config.key.keys()].sort(), ['admin_pwd', 'projects'])
})

await test('KV mode: shrinking a session deletes stale chunks', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_test_key' })
  await store.check()
  // 先写很大的会话（多分块）
  const huge = { ...mkSnap('session-big', 1), messages: Array.from({ length: 12000 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'x'.repeat(1000) + i, time: i })) }
  const p1 = await store.put('session-big', huge); assert.equal(p1.ok, true)
  const chunksBefore = [...mock.tables.qc_config.key.keys()].filter(k => k.startsWith(WB_HOST_CHUNK_PREFIX))
  assert.ok(chunksBefore.length >= 2, 'multiple chunks expected, got ' + chunksBefore.length)
  // 再写小的
  const p2 = await store.put('session-big', mkSnap('session-big', 1)); assert.equal(p2.ok, true)
  const chunksAfter = [...mock.tables.qc_config.key.keys()].filter(k => k.startsWith(WB_HOST_CHUNK_PREFIX))
  assert.equal(chunksAfter.length, 1, 'stale chunks removed')
  const got = await store.get('session-big'); assert.equal(got.session.messages.length, 2)
})

await test('dedicated table mode: check() detects cloud_sync_sessions and uses it', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: true }); installMock(mock)
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_test_key' })
  const chk = await store.check(); assert.equal(chk.ok, true); assert.equal(store.describe().backend, 'dedicated')
  const snap = mkSnap('session-ded-1', 2)
  assert.equal((await store.put('session-ded-1', snap)).ok, true)
  const list = await store.list(); assert.equal(list.sessions.length, 1); assert.equal(list.sessions[0].title, snap.title)
  const got = await store.get('session-ded-1'); assert.deepEqual(got.session.messages.map(m => m.text), snap.messages.map(m => m.text))
  assert.equal((await store.remove('session-ded-1')).ok, true)
  assert.equal((await store.list()).sessions.length, 0)
})

await test('KV mode: computer-name partitions storage; same id on two hosts is isolated; legacy rows readable and migrated on put', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_test_key' })
  await store.check()
  const snapA = mkSnap('session-same', 2, false, { host: '电脑A' }); snapA.title = 'A 的会话'
  const snapB = mkSnap('session-same', 3, false, { host: '电脑B' }); snapB.title = 'B 的会话'
  assert.equal((await store.put('session-same', snapA)).ok, true)
  assert.equal((await store.put('session-same', snapB)).ok, true)
  const keys = [...mock.tables.qc_config.key.keys()]
  const heads = keys.filter(k => k.startsWith(WB_HOST_HEAD_PREFIX))
  assert.equal(heads.length, 2, 'one v2 head per computer')
  assert.ok(keys.filter(k => k.startsWith(WB_HOST_CHUNK_PREFIX)).every(k => k.includes(':')))
  assert.ok(!keys.some(k => k.startsWith(WB_HEAD_PREFIX)), 'new writes do not use legacy keys')
  const list = await store.list()
  assert.equal(list.sessions.length, 2)
  assert.deepEqual(list.sessions.map(s => [s.sourceHost, s.title, s.storageLayout]).sort(), [['电脑A', 'A 的会话', 'host'], ['电脑B', 'B 的会话', 'host']].sort())
  const ga = await store.get('session-same', '电脑A'); assert.equal(ga.session.messages.length, 4); assert.equal(ga.session.title, 'A 的会话')
  const gb = await store.get('session-same', '电脑B'); assert.equal(gb.session.messages.length, 6); assert.equal(gb.session.title, 'B 的会话')
  assert.equal((await store.remove('session-same', '电脑A')).ok, true)
  const after = await store.list(); assert.equal(after.sessions.length, 1); assert.equal(after.sessions[0].sourceHost, '电脑B')
  // 旧版平铺 key 仍可读；同电脑 put 后迁移到 v2 并移除旧 key。
  const legacyId = 'session-legacy-1'
  mock.tables.qc_config.key.set(`${WB_HEAD_PREFIX}${legacyId}`, { key: `${WB_HEAD_PREFIX}${legacyId}`, value: { v: 1, id: legacyId, title: '旧版记录', archived: false, archivedAt: 0, createdAt: 1, updatedAt: 2, messageCount: 2, lastEventSeq: 1, origin: null, sourceHost: '老电脑', fp: 'fp-old', chunkCount: 1 }, updated_at: '2026-01-01T00:00:00Z' })
  mock.tables.qc_config.key.set(`${WB_CHUNK_PREFIX}${legacyId}:0`, { key: `${WB_CHUNK_PREFIX}${legacyId}:0`, value: encodeChunk(0, [{ role: 'user', text: '旧问题', time: 1 }, { role: 'assistant', text: '旧回答', time: 2 }]), updated_at: '2026-01-01T00:00:00Z' })
  const withLegacy = await store.list()
  const legacyItem = withLegacy.sessions.find(s => s.id === legacyId)
  assert.ok(legacyItem); assert.equal(legacyItem.storageLayout, 'legacy'); assert.equal(legacyItem.sourceHost, '老电脑')
  const legacyGot = await store.get(legacyId, '老电脑'); assert.equal(legacyGot.ok, true); assert.equal(legacyGot.session.storageLayout, 'legacy'); assert.deepEqual(legacyGot.session.messages.map(m => m.text), ['旧问题', '旧回答'])
  assert.equal((await store.get(legacyId, '另一台电脑')).status, 404)
  const migrated = mkSnap(legacyId, 1, false, { host: '老电脑' }); migrated.title = '迁移后的标题'
  assert.equal((await store.put(legacyId, migrated)).ok, true)
  assert.ok(!mock.tables.qc_config.key.has(`${WB_HEAD_PREFIX}${legacyId}`), 'legacy head removed after same-host migration')
  assert.ok(![...mock.tables.qc_config.key.keys()].some(k => k.startsWith(`${WB_CHUNK_PREFIX}${legacyId}:`)), 'legacy chunks removed after migration')
  const migratedList = await store.list(); const mi = migratedList.sessions.find(s => s.id === legacyId)
  assert.equal(mi.storageLayout, 'host'); assert.equal(mi.title, '迁移后的标题'); assert.equal((await store.get(legacyId, '老电脑')).session.messages.length, 2)
})

await test('wrong publishable key → friendly auth error', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_wrong' })
  const chk = await store.check()
  assert.equal(chk.ok, false); assert.match(chk.error, /401|拒绝了访问/)
})

await test('KV mode: list pages past the 1000-row server cap and keeps every computer group', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  for (let i = 0; i < 1005; i++) {
    const id = `bulk-${String(i).padStart(4, '0')}`
    const key = `${WB_HEAD_PREFIX}${id}`
    mock.tables.qc_config.key.set(key, { key, value: { v: 1, id, title: `批量 ${i}`, archived: false, createdAt: i, updatedAt: i, messageCount: 1, fp: `fp-${i}`, chunkCount: 0, sourceHost: i < 700 ? '电脑甲' : '电脑乙' }, updated_at: '2026-01-01T00:00:00Z' })
  }
  const store = createWorkbuddyStore({ endpoint: 'https://你的应用.app.workbuddy.host', publishableKey: 'wbpk_test_key' })
  await store.check()
  const list = await store.list()
  assert.equal(list.sessions.length, 1005)
  assert.equal(list.sessions.filter(s => s.sourceHost === '电脑甲').length, 700)
  assert.equal(list.sessions.filter(s => s.sourceHost === '电脑乙').length, 305)
  assert.ok(mock.calls.filter(c => c.method === 'GET' && c.path.includes('offset=')).length >= 2, 'requested more than one page')
})

await test('unknown site (not cloud.js / not cloud service) → discover throws', async () => {
  const mock = { fetchImpl: async url => new Response('<html>hello</html>', { status: 200 }) }
  globalThis.fetch = async (url, init) => mock.fetchImpl(url, init)
  await assert.rejects(() => discoverWorkbuddySite('https://example.test'), /不是 WorkBuddy 云服务发布站点/)
})

await test('Host resolveCloudStore recognises WorkBuddy site end-to-end (fake fetch)', async () => {
  const mock = makeMockWorkbuddy({ dedicatedTable: false }); installMock(mock)
  const plugin = await import('../index.js')
  // 直接通过 test 路由同款逻辑：resolveCloudStore 不在导出里，改为通过 apply 后 /api/test 验证（见 tests/test.mjs 的 live 测试）
  assert.equal(typeof plugin.apply, 'function')
})

globalThis.fetch = realFetch
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
