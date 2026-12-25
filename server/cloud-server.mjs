/**
 * 云同步会话 — 云服务器端（可独立部署到任意云服务器，仅用 Node.js 内置模块，零第三方依赖）。
 *
 * 启动：
 *   node server/cloud-server.mjs                 # 监听 0.0.0.0:8787
 *   PORT=9000 HOST=0.0.0.0 CLOUD_SYNC_TOKEN=xxx DATA_DIR=/var/lib/dsh-cloud-sync node server/cloud-server.mjs
 * 也可以用环境变量文件：同目录 `cloud-sync.env`（见 cloud-sync.env.example）。
 *
 * 存储：<DATA_DIR>/sessions/<电脑名>/<sha256(id)>.json，每个会话一个 JSON 文件，按上传电脑名分目录、原子写入。
 *      旧版 <DATA_DIR>/sessions/<sha256(id)>.json 仍可读取/删除，并在写入时迁移到电脑名目录。
 * 接口（除 /health 外都需要 `Authorization: Bearer <TOKEN>`；TOKEN 为空表示不鉴权，仅建议内网测试使用）：
 *   GET  /health                              健康检查（无需令牌）→ { ok, service, protocol, version, time }
 *   GET  /api/v1/sessions                     所有电脑的会话索引（含 sourceHost/storageLayout）
 *   GET  /api/v1/sessions/:id?host=<电脑名>   读取指定电脑下的完整会话；无 host 时仅在没有重名 id 时可解析
 *   PUT  /api/v1/sessions/:id                 按 body.sourceHost 写入对应电脑目录（同 id 不同电脑互不覆盖）→ { ok, id, sourceHost, fp }
 *   DELETE /api/v1/sessions/:id?host=<电脑名> 删除指定电脑的会话；无 host 兼容旧行为
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { sanitizeIncomingSnapshot, SYNC_PROTOCOL_VERSION, isSyncableSummary, isSyncableSnapshot } from '../src/core.js'

const SERVICE_ID = 'dsh-cloud-sync'
const HERE = path.dirname(fileURLToPath(import.meta.url))

function loadEnvFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      let value = line.slice(eq + 1).trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
      if (process.env[key] === undefined) process.env[key] = value
    }
  } catch { /* 没有 env 文件就用默认值 */ }
}

loadEnvFile(path.join(HERE, 'cloud-sync.env'))

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '0.0.0.0'
const TOKEN = String(process.env.CLOUD_SYNC_TOKEN || '')
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(HERE, 'data'))
const SESSION_DIR = path.join(DATA_DIR, 'sessions')
const REQUEST_BODY_LIMIT = Number(process.env.CLOUD_SYNC_BODY_LIMIT || 128 * 1024 * 1024)
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/
const UNKNOWN_SOURCE_HOST = '未知电脑'

function log(...args) {
  console.log(`[cloud-sync ${new Date().toISOString()}]`, ...args)
}

function normalizeSourceHost(host) {
  const value = typeof host === 'string' ? host.trim() : ''
  return (value || UNKNOWN_SOURCE_HOST).slice(0, 120)
}
/** 用电脑名作为云服务器上的目录名；仅替换文件系统非法字符，保留可读性。 */
function hostDirName(host) {
  let name = normalizeSourceHost(host).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim()
  if (!name || name === '.' || name === '..') name = 'unknown-host'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `_${name}`
  return name.slice(0, 80)
}
function fileFor(id, host) {
  const name = `${crypto.createHash('sha256').update(id).digest('hex')}.json`
  return host ? path.join(SESSION_DIR, hostDirName(host), name) : path.join(SESSION_DIR, name)
}

function summaryOf(snap) {
  return {
    id: snap.id, title: snap.title, archived: !!snap.archived, createdAt: snap.createdAt, updatedAt: snap.updatedAt,
    messageCount: snap.messageCount, fp: snap.fp, origin: snap.origin,
    archivedAt: snap.archivedAt || 0, sourceHost: normalizeSourceHost(snap.sourceHost),
  }
}

async function readSnapshotFile(file) {
  try {
    const text = await fsp.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.messages)) return undefined
    return parsed
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function readSnapshot(id, host) {
  if (host) {
    const fresh = await readSnapshotFile(fileFor(id, host))
    if (fresh && fresh.id === id && normalizeSourceHost(fresh.sourceHost) === normalizeSourceHost(host)) return fresh
    // 旧版平铺文件回退（仅在来源电脑名匹配时）。
    const legacy = await readSnapshotFile(fileFor(id))
    if (legacy && legacy.id === id && normalizeSourceHost(legacy.sourceHost) === normalizeSourceHost(host)) return legacy
    return undefined
  }
  const candidates = []
  const legacy = await readSnapshotFile(fileFor(id))
  if (legacy && legacy.id === id) candidates.push(legacy)
  let dirents = []
  try { dirents = await fsp.readdir(SESSION_DIR, { withFileTypes: true }) } catch { /* 无目录 */ }
  for (const d of dirents) {
    if (!d.isDirectory()) continue
    const filename = `${crypto.createHash('sha256').update(id).digest('hex')}.json`
    const snap = await readSnapshotFile(path.join(SESSION_DIR, d.name, filename))
    if (snap && snap.id === id) candidates.push(snap)
  }
  // 同电脑同 id 新版覆盖旧版；不同电脑同 id 时要求调用方给出 host。
  const byHost = new Map()
  for (const snap of candidates) {
    const h = normalizeSourceHost(snap.sourceHost)
    if (!byHost.has(h) || snap.storageLayout === 'host') byHost.set(h, snap)
  }
  const unique = [...byHost.values()]
  return unique.length === 1 ? unique[0] : undefined
}

async function writeSnapshot(snap) {
  const host = normalizeSourceHost(snap.sourceHost)
  snap.sourceHost = host
  const hostDir = path.join(SESSION_DIR, hostDirName(host))
  await fsp.mkdir(hostDir, { recursive: true })
  const target = fileFor(snap.id, host)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(snap), 'utf8')
  await fsp.rename(tmp, target)
  // 迁移：同 id、同电脑的旧版平铺文件在新版写成功后移除。
  const legacy = await readSnapshotFile(fileFor(snap.id))
  if (legacy && legacy.id === snap.id && normalizeSourceHost(legacy.sourceHost) === host) {
    try { await fsp.rm(fileFor(snap.id), { force: true }) } catch { /* ignore */ }
  }
}

let writeChain = Promise.resolve()
/** 同一会话的写入串行化，避免并发 PUT 乱序覆盖。 */
function serialized(fn) {
  const run = writeChain.then(fn, fn)
  writeChain = run.catch(() => {})
  return run
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(payload)
}

function constantTimeEqual(a, b) {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) {
    // 仍做一次比较，避免长度差异的提前返回过于明显
    crypto.timingSafeEqual(ab, ab)
    return false
  }
  return crypto.timingSafeEqual(ab, bb)
}

function authorized(req) {
  if (!TOKEN) return true
  const header = String(req.headers.authorization || '')
  const m = header.match(/^Bearer\s+(.+)$/i)
  if (!m) return false
  return constantTimeEqual(m[1].trim(), TOKEN)
}

async function readJsonBody(req, limit = REQUEST_BODY_LIMIT) {
  return await new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let rejected = false
    req.on('data', chunk => {
      if (rejected) return
      total += chunk.length
      if (total > limit) {
        rejected = true
        const err = new Error('payload too large')
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (rejected) return
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : undefined)
      } catch (error) {
        const err = new Error('invalid JSON body')
        err.code = 'INVALID_JSON'
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

export function createCloudSyncServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const pathname = url.pathname
      const method = req.method || 'GET'

      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, version: '0.2.0', time: Date.now(), auth: TOKEN ? 'required' : 'none' })
      }
      if (!pathname.startsWith('/api/v1/')) {
        return sendJson(res, 404, { ok: false, error: 'not found. 云同步会话服务支持：/health、/api/v1/sessions' })
      }
      if (!authorized(req)) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="dsh-cloud-sync"' })
      }

      // GET /api/v1/sessions
      if (method === 'GET' && pathname === '/api/v1/sessions') {
        await fsp.mkdir(SESSION_DIR, { recursive: true })
        const byIdentity = new Map()
        const add = (snap, layout) => {
          if (!snap || typeof snap.id !== 'string' || !Array.isArray(snap.messages)) return
          const item = { ...summaryOf(snap), storageLayout: layout }
          if (!isSyncableSummary(item)) return
          byIdentity.set(`${item.sourceHost}\u0000${item.id}`, item)
        }
        const dirents = await fsp.readdir(SESSION_DIR, { withFileTypes: true })
        for (const d of dirents) {
          if (d.isFile() && d.name.endsWith('.json')) {
            try { add(JSON.parse(await fsp.readFile(path.join(SESSION_DIR, d.name), 'utf8')), 'legacy') } catch { /* 跳过损坏文件 */ }
          }
        }
        for (const d of dirents) {
          if (!d.isDirectory()) continue
          const dir = path.join(SESSION_DIR, d.name)
          for (const name of await fsp.readdir(dir)) {
            if (!name.endsWith('.json')) continue
            try { add(JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8')), 'host') } catch { /* 跳过损坏文件 */ }
          }
        }
        const sessions = [...byIdentity.values()]
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, time: Date.now(), sessions })
      }

      const m = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/)
      if (m) {
        let id
        try { id = decodeURIComponent(m[1]) } catch { return sendJson(res, 400, { ok: false, error: 'invalid id encoding' }) }
        if (!ID_PATTERN.test(id)) return sendJson(res, 400, { ok: false, error: 'invalid session id' })
        const hostParam = url.searchParams.get('host')
        const host = hostParam && hostParam.trim() ? normalizeSourceHost(hostParam) : ''

        if (method === 'GET') {
          const snap = await readSnapshot(id, host)
          if (!snap) return sendJson(res, 404, { ok: false, error: 'session not found' })
          if (!isSyncableSnapshot(snap)) return sendJson(res, 404, { ok: false, error: 'session is not a user-created conversation' })
          return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, time: Date.now(), session: snap })
        }
        if (method === 'PUT') {
          let body
          try { body = await readJsonBody(req) } catch (error) {
            return sendJson(res, error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, error: error.message })
          }
          const checked = sanitizeIncomingSnapshot(body, id)
          if (!checked.ok) return sendJson(res, 400, { ok: false, error: checked.error })
          const snap = checked.snapshot
          snap.sourceHost = normalizeSourceHost(snap.sourceHost)
          await serialized(async () => {
            const existing = await readSnapshot(id, snap.sourceHost)
            snap.protocol = SYNC_PROTOCOL_VERSION
            snap.serverReceivedAt = Date.now()
            // 归档时间：进入归档态时记录一次（用于“已归档”分类排序）
            snap.archivedAt = snap.archived ? (existing?.archived ? (existing.archivedAt || snap.updatedAt || Date.now()) : Date.now()) : 0
            if (existing) snap.syncGeneration = (existing.syncGeneration || 1) + 1
            else snap.syncGeneration = 1
            await writeSnapshot(snap)
          })
          return sendJson(res, 200, { ok: true, id, sourceHost: snap.sourceHost, fp: snap.fp, time: Date.now() })
        }
        if (method === 'DELETE') {
          await serialized(async () => {
            if (host) {
              try { await fsp.rm(fileFor(id, host), { force: true }) } catch { /* 不存在也返回成功 */ }
              const legacy = await readSnapshotFile(fileFor(id))
              if (legacy && legacy.id === id && normalizeSourceHost(legacy.sourceHost) === host) { try { await fsp.rm(fileFor(id), { force: true }) } catch { /* ignore */ } }
            } else {
              try { await fsp.rm(fileFor(id), { force: true }) } catch { /* 不存在也返回成功 */ }
              let dirents = []
              try { dirents = await fsp.readdir(SESSION_DIR, { withFileTypes: true }) } catch { /* ignore */ }
              const hashName = `${crypto.createHash('sha256').update(id).digest('hex')}.json`
              for (const d of dirents) if (d.isDirectory()) { try { await fsp.rm(path.join(SESSION_DIR, d.name, hashName), { force: true }) } catch { /* ignore */ } }
            }
          })
          return sendJson(res, 200, { ok: true, id, ...(host ? { sourceHost: host } : {}) })
        }
        return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      log('request failed:', error?.stack || error)
      return sendJson(res, 500, { ok: false, error: 'internal server error' })
    }
  })
}

/** 直接运行时启动监听。 */
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const server = createCloudSyncServer()
  server.requestTimeout = 0
  server.listen(PORT, HOST, () => {
    log(`云同步会话服务已启动：http://${HOST === '0.0.0.0' ? '<本机IP或公网IP>' : HOST}:${PORT}`)
    log(`数据目录：${DATA_DIR}`)
    log(`访问令牌：${TOKEN ? '已启用（Bearer）' : '未设置（任何人可读写，公网部署请务必设置 CLOUD_SYNC_TOKEN）'}`)
  })
  const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref() }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
