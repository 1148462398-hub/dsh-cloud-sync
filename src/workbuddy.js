/**
 * WorkBuddy Cloud（app.workbuddy.host，PostgreSQL + PostgREST）存储适配：让「云同步会话」直接使用 WorkBuddy 云服务的数据库。
 *
 * WorkBuddy 云服务数据面（从发布站点 web/cloud.js、cloud-sdk.js 与 WorkBuddy 官方 cloud-service 文档核对）：
 *   端点     ：https://<app>.app.workbuddy.host
 *   REST 路径：<endpoint>/.cloud/database/rest/<table>
 *   鉴权头   ：x-wb-webapp-access-key: <publishableKey>（网页应用发布密钥，只标识应用；能做什么由该表 RLS / GRANT 决定）
 *   读       ：GET    /.cloud/database/rest/<table>?select=*&<列>=eq.<值>
 *   写（增改）：POST   /.cloud/database/rest/<table>?on_conflict=<主键>   + Prefer: resolution=merge-duplicates,return=representation
 *   删       ：DELETE /.cloud/database/rest/<table>?<列>=eq.<值>
 *
 * 两种后端（按云端实际存在的表自动选择，无需用户配置）：
 *
 *  A. 专用表模式（推荐）：表 `cloud_sync_sessions` 存在时使用，一条会话一行，正文 JSONB。
 *     该表需要 WorkBuddy 管理端（云服务 MCP，mode:"migrate"）执行 DDL 创建 —— 见 docs/WORKBUDDY-DATABASE.md。
 *
 *  B. 复用 qc_config（默认立即生效）：该 app 的云库里已有 qc_config（key TEXT 主键 → value JSONB），对 anon 团队共享可读写。
 *     用专属命名空间 key（dsh_cloud_sync:…）存会话，绝不碰应用自己的 key（projects / order_seq / users / skills / org / admin_pwd / sessions / dingtalk_sync / lines …）：
 *        dsh_cloud_sync:s:<id>       会话头（小）：{ v, id, title, archived, archivedAt, createdAt, updatedAt, messageCount, lastEventSeq, origin, sourceHost, fp, chunkCount }
 *        dsh_cloud_sync:c:<id>:<n>   第 n 块正文：{ part: n, gz: base64(gzip(JSON([{role,text,time}]))) }
 *     列表 = 只读 `key like 'dsh_cloud_sync:s:*'` 的小行；正文 = 按 id 读分块再解压拼回。
 */
import zlib from 'node:zlib'
import { sanitizeIncomingSnapshot } from './core.js'

export const WB_DEFAULT_TABLE = 'qc_config'
export const WB_DEDICATED_TABLE = 'cloud_sync_sessions'
export const WB_KEY_PREFIX = 'dsh_cloud_sync:'
export const WB_HEAD_PREFIX = `${WB_KEY_PREFIX}s:`
export const WB_CHUNK_PREFIX = `${WB_KEY_PREFIX}c:`
/** 单块压缩前的原始字符上限 */
export const WB_MAX_CHUNK_CHARS = 1_800_000

export class WorkbuddyConfigError extends Error {
  constructor(message) { super(message); this.name = 'WorkbuddyConfigError'; this.code = 'WORKBUDDY_NOT_CONFIGURED' }
}

/** 从 WorkBuddy 发布站点读取公共配置（endpoint + publishableKey + oauthRelayBaseUrl）。 */
export async function discoverWorkbuddySite(siteUrl, timeoutMs = 10000) {
  const origin = String(siteUrl).replace(/\/+$/, '')
  const res = await fetch(`${origin}/cloud.js`, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`读取 ${origin}/cloud.js 失败：HTTP ${res.status}`)
  const text = await res.text()
  const endpoint = /endpoint:\s*'([^']+)'/.exec(text)?.[1]
  const publishableKey = /publishableKey:\s*'([^']+)'/.exec(text)?.[1]
  const oauthRelayBaseUrl = /oauthRelayBaseUrl:\s*'([^']+)'/.exec(text)?.[1]
  if (!endpoint || !publishableKey) throw new Error('该地址不是 WorkBuddy 云服务发布站点（cloud.js 里找不到 endpoint / publishableKey）')
  return { endpoint: endpoint.replace(/\/+$/, ''), publishableKey, oauthRelayBaseUrl }
}

/** 把消息按大小切成块（每块原始字符数 ≤ WB_MAX_CHUNK_CHARS）。 */
export function splitMessageChunks(messages, maxChars = WB_MAX_CHUNK_CHARS) {
  const chunks = []
  let cur = [], curChars = 0
  for (const m of messages || []) {
    const len = (m.text?.length || 0) + 48
    if (cur.length > 0 && curChars + len > maxChars) { chunks.push(cur); cur = []; curChars = 0 }
    cur.push({ role: m.role, text: m.text, time: Number.isFinite(m.time) ? m.time : 0 })
    curChars += len
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks
}

/** 把一段消息压成可存单行的 { part, gz }。 */
export function encodeChunk(part, messages) {
  return { part, gz: zlib.gzipSync(Buffer.from(JSON.stringify(messages), 'utf8')).toString('base64') }
}
/** 还原一个分块；兼容明文 messages 数组。 */
export function decodeChunk(value) {
  if (typeof value?.gz === 'string') {
    try { return JSON.parse(zlib.gunzipSync(Buffer.from(value.gz, 'base64')).toString('utf8')) } catch { return [] }
  }
  return Array.isArray(value?.messages) ? value.messages : []
}

function headOf(snap) {
  const n = Array.isArray(snap.messages) ? snap.messages.length : 0
  const chunks = splitMessageChunks(snap.messages)
  return {
    head: {
      v: 1, id: snap.id, title: snap.title, archived: !!snap.archived, archivedAt: snap.archivedAt || 0,
      createdAt: snap.createdAt || 0, updatedAt: snap.updatedAt || 0, messageCount: snap.messageCount ?? n,
      lastEventSeq: snap.lastEventSeq || 0, origin: snap.origin || null, sourceHost: snap.sourceHost || null,
      fp: snap.fp, chunkCount: chunks.length,
    },
    chunks,
  }
}
function summaryOf(head, row) {
  const h = row ? {
    id: row.id ?? row.session_id, title: row.title || '', archived: !!row.archived, archivedAt: row.archived_at ? Date.parse(row.archived_at) || 0 : (Number(row.archived_at_ms) || 0),
    createdAt: Number(row.created_at_ms) || 0, updatedAt: Number(row.updated_at_ms) || 0, messageCount: Number(row.message_count) || 0,
    fp: row.fingerprint || '', origin: row.origin || undefined, sourceHost: row.source_host || undefined,
  } : head
  return {
    id: h.id, title: h.title || '', archived: !!h.archived, archivedAt: h.archivedAt || 0,
    createdAt: h.createdAt || 0, updatedAt: h.updatedAt || 0, messageCount: h.messageCount || 0,
    fp: h.fp || '', origin: h.origin || undefined, sourceHost: h.sourceHost || undefined,
  }
}

/**
 * @param {{ endpoint: string, publishableKey: string, timeoutMs?: number }} config
 */
export function createWorkbuddyStore(config) {
  const endpoint = String(config?.endpoint || '').replace(/\/+$/, '')
  const key = String(config?.publishableKey || '')
  const timeoutMs = config?.timeoutMs || 20000
  if (!endpoint || !key) throw new WorkbuddyConfigError('尚未配置 WorkBuddy 云服务（endpoint / publishableKey）')

  function friendlyStatus(status, text) {
    if (status === 401 || status === 403) return `WorkBuddy 云服务拒绝了访问（发布密钥无效，或该表的 RLS / GRANT 未放行读写）：HTTP ${status}`
    if (status === 404) return `WorkBuddy 云数据库里没有对应的表：HTTP 404`
    return `WorkBuddy 云服务返回错误：HTTP ${status} ${String(text || '').slice(0, 160)}`
  }

  async function rest(pathAndQuery, options = {}) {
    const started = Date.now()
    const url = `${endpoint}/.cloud/database/rest/${pathAndQuery}`
    const headers = { 'x-wb-webapp-access-key': key, Accept: 'application/json' }
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (options.prefer) headers.Prefer = options.prefer
    try {
      const res = await fetch(url, { method: options.method || 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: AbortSignal.timeout(options.timeoutMs || timeoutMs) })
      const text = await res.text()
      const latencyMs = Date.now() - started
      let data
      try { data = text ? JSON.parse(text) : undefined } catch { data = undefined }
      if (!res.ok) return { ok: false, status: res.status, error: friendlyStatus(res.status, data?.message || text), latencyMs }
      return { ok: true, status: res.status, data, latencyMs }
    } catch (error) {
      const latencyMs = Date.now() - started
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      return { ok: false, status: 0, error: timeout ? '连接 WorkBuddy 云服务超时' : `连接 WorkBuddy 云服务失败：${error?.message || error}`, latencyMs }
    }
  }
  const enc = encodeURIComponent

  // ───────── A. 专用表 cloud_sync_sessions ─────────
  const dedicated = {
    name: WB_DEDICATED_TABLE,
    async list() {
      const r = await rest(`${WB_DEDICATED_TABLE}?select=id,title,archived,archived_at_ms,created_at_ms,updated_at_ms,message_count,fingerprint,origin,source_host,updated_at&order=updated_at.desc`)
      if (!r.ok) return r
      return { ok: true, latencyMs: r.latencyMs, sessions: (r.data || []).map(row => summaryOf(null, row)) }
    },
    async get(id) {
      const r = await rest(`${WB_DEDICATED_TABLE}?select=*&id=eq.${enc(id)}&limit=1`)
      if (!r.ok) return r
      const row = (r.data || [])[0]
      if (!row) return { ok: false, status: 404, error: '云端没有这条会话' }
      let messages = row.messages
      if (typeof messages === 'string') { try { messages = JSON.parse(messages) } catch { messages = [] } }
      if (!Array.isArray(messages)) messages = []
      return { ok: true, session: { ...summaryOf(null, row), messages: messages.map(m => ({ role: m.role, text: String(m.text ?? ''), time: Number.isFinite(m.time) ? m.time : 0 })) } }
    },
    async put(id, snap) {
      const row = {
        id: snap.id, title: snap.title, archived: !!snap.archived, archived_at_ms: snap.archivedAt || 0, created_at_ms: snap.createdAt || 0,
        updated_at_ms: snap.updatedAt || 0, message_count: snap.messageCount, last_event_seq: snap.lastEventSeq || 0,
        origin: snap.origin || null, source_host: snap.sourceHost || null, fingerprint: snap.fp, messages: snap.messages,
        updated_at: new Date().toISOString(),
      }
      const r = await rest(`${WB_DEDICATED_TABLE}?on_conflict=id`, { method: 'POST', prefer: 'resolution=merge-duplicates,return=representation', body: row })
      if (!r.ok) return r
      return { ok: true, status: 200, id, fp: snap.fp, latencyMs: r.latencyMs }
    },
    async remove(id) {
      const r = await rest(`${WB_DEDICATED_TABLE}?id=eq.${enc(id)}`, { method: 'DELETE', prefer: 'return=minimal' })
      return r.ok ? { ok: true, status: 200, id } : r
    },
  }

  // ───────── B. 复用 qc_config（KV 命名空间） ─────────
  async function getRow(k) {
    const r = await rest(`${WB_DEFAULT_TABLE}?select=key,value&key=eq.${enc(k)}&limit=1`)
    if (!r.ok) return r
    const row = (r.data || [])[0]
    return { ok: true, latencyMs: r.latencyMs, value: row ? row.value : undefined }
  }
  async function listByPrefix(prefix) {
    const r = await rest(`${WB_DEFAULT_TABLE}?select=key,value&key=like.${enc(prefix + '*')}`)
    if (!r.ok) return r
    return { ok: true, latencyMs: r.latencyMs, rows: (r.data || []).map(x => ({ key: x.key, value: x.value })) }
  }
  async function upsertRow(k, value) {
    return await rest(`${WB_DEFAULT_TABLE}?on_conflict=key`, { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: { key: k, value, updated_at: new Date().toISOString() } })
  }
  async function deleteRow(k) {
    return await rest(`${WB_DEFAULT_TABLE}?key=eq.${enc(k)}`, { method: 'DELETE', prefer: 'return=minimal' })
  }
  const kv = {
    name: WB_DEFAULT_TABLE,
    async list() {
      const r = await listByPrefix(WB_HEAD_PREFIX)
      if (!r.ok) return r
      const sessions = []
      for (const row of r.rows) { const v = row.value; if (v && typeof v === 'object' && typeof v.id === 'string') sessions.push(summaryOf(v)) }
      sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      return { ok: true, latencyMs: r.latencyMs, sessions }
    },
    async get(id) {
      const head = await getRow(`${WB_HEAD_PREFIX}${id}`)
      if (!head.ok) return head
      if (!head.value) return { ok: false, status: 404, error: '云端没有这条会话' }
      const chunks = await listByPrefix(`${WB_CHUNK_PREFIX}${id}:`)
      if (!chunks.ok) return chunks
      const messages = []
      for (const c of chunks.rows.map(x => x.value).filter(Boolean).sort((a, b) => (a.part ?? 0) - (b.part ?? 0))) messages.push(...decodeChunk(c))
      return { ok: true, session: { ...summaryOf(head.value), messageCount: messages.length, messages } }
    },
    async put(id, snap) {
      const prevHead = await getRow(`${WB_HEAD_PREFIX}${id}`)
      if (!prevHead.ok) return prevHead
      const prev = prevHead.value
      snap.archivedAt = snap.archived ? (prev?.archived && prev.archivedAt ? prev.archivedAt : Date.now()) : 0
      const { head, chunks } = headOf(snap)
      let last = null
      for (let i = 0; i < chunks.length; i++) {
        const r = await upsertRow(`${WB_CHUNK_PREFIX}${id}:${i}`, encodeChunk(i, chunks[i]))
        if (!r.ok) return r
        last = r
      }
      const hw = await upsertRow(`${WB_HEAD_PREFIX}${id}`, head)
      if (!hw.ok) return hw
      const oldCount = Number(prev?.chunkCount) || 0
      for (let i = chunks.length; i < oldCount; i++) { try { await deleteRow(`${WB_CHUNK_PREFIX}${id}:${i}`) } catch { /* ignore */ } }
      return { ok: true, status: 200, id, fp: snap.fp, latencyMs: hw.latencyMs }
    },
    async remove(id) {
      const rows = await listByPrefix(`${WB_CHUNK_PREFIX}${id}:`)
      if (rows.ok) for (const row of rows.rows) { await deleteRow(row.key) }
      const r = await deleteRow(`${WB_HEAD_PREFIX}${id}`)
      return r.ok ? { ok: true, status: 200, id } : r
    },
  }

  let backend = null // 'dedicated' | 'kv'
  return {
    kind: 'workbuddy', endpoint,
    describe() { return { backend: backend || 'unknown', table: backend === 'dedicated' ? WB_DEDICATED_TABLE : WB_DEFAULT_TABLE } },
    /** 连通性检查：优先探测专用表是否存在，否则回落到 qc_config；只做只读 SELECT。 */
    async check() {
      const started = Date.now()
      const probe = await rest(`${WB_DEDICATED_TABLE}?select=id&limit=1`)
      if (probe.ok) { backend = 'dedicated'; return { ok: true, latencyMs: Date.now() - started } }
      if (probe.status !== 404) return { ok: false, stage: probe.status === 401 || probe.status === 403 ? 'auth' : 'network', error: probe.error, latencyMs: Date.now() - started }
      const kvProbe = await getRow(`${WB_KEY_PREFIX}meta`)
      if (!kvProbe.ok) return { ok: false, stage: kvProbe.status === 401 || kvProbe.status === 403 ? 'auth' : kvProbe.status === 404 ? 'table' : 'network', error: kvProbe.error, latencyMs: Date.now() - started }
      backend = 'kv'
      return { ok: true, latencyMs: Date.now() - started, mode: 'qc_config 命名空间（如需独立表见 docs/WORKBUDDY-DATABASE.md）' }
    },
    _impl() { return backend === 'dedicated' ? dedicated : kv },
    async list() { return await this._impl().list() },
    async get(id) { return await this._impl().get(id) },
    async put(id, snap) { return await this._impl().put(id, snap) },
    async remove(id) { return await this._impl().remove(id) },
  }
}
