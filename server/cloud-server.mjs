/**
 * 云同步会话 — 云服务器端（可独立部署到任意云服务器，仅用 Node.js 内置模块，零第三方依赖）。
 *
 * 启动：
 *   node server/cloud-server.mjs                 # 监听 0.0.0.0:8787
 *   PORT=9000 HOST=0.0.0.0 CLOUD_SYNC_TOKEN=xxx DATA_DIR=/var/lib/dsh-cloud-sync node server/cloud-server.mjs
 * 也可以用环境变量文件：同目录 `cloud-sync.env`（见 cloud-sync.env.example）。
 *
 * 存储：<DATA_DIR>/sessions/<sha256(id)>.json，每个会话一个 JSON 文件，原子写入（临时文件 + rename）。
 * 接口（除 /health 外都需要 `Authorization: Bearer <TOKEN>`；TOKEN 为空表示不鉴权，仅建议内网测试使用）：
 *   GET  /health                              健康检查（无需令牌）→ { ok, service, protocol, version, time }
 *   GET  /api/v1/sessions                     会话索引列表（不含正文）→ { sessions: [{ id, title, archived, createdAt, updatedAt, messageCount, fp, origin, sourceHost }] }
 *   GET  /api/v1/sessions/:id                 读取一个完整会话（含 messages）→ { session: {...} }
 *   PUT  /api/v1/sessions/:id                 整份写入/覆盖一个会话快照（对话记录按 id 为权威版本）→ { ok, id, fp }
 *   DELETE /api/v1/sessions/:id               从云端删除一个会话（本机不受影响）→ { ok }
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { sanitizeIncomingSnapshot, SYNC_PROTOCOL_VERSION } from '../src/core.js'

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

function log(...args) {
  console.log(`[cloud-sync ${new Date().toISOString()}]`, ...args)
}

function fileFor(id) {
  return path.join(SESSION_DIR, `${crypto.createHash('sha256').update(id).digest('hex')}.json`)
}

function summaryOf(snap) {
  return {
    id: snap.id, title: snap.title, archived: !!snap.archived, createdAt: snap.createdAt, updatedAt: snap.updatedAt,
    messageCount: snap.messageCount, fp: snap.fp, origin: snap.origin, sourceHost: snap.sourceHost,
    archivedAt: snap.archivedAt || 0,
  }
}

async function readSnapshot(id) {
  try {
    const text = await fsp.readFile(fileFor(id), 'utf8')
    const parsed = JSON.parse(text)
    if (!parsed || parsed.id !== id || !Array.isArray(parsed.messages)) return undefined
    return parsed
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function writeSnapshot(snap) {
  await fsp.mkdir(SESSION_DIR, { recursive: true })
  const target = fileFor(snap.id)
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(snap), 'utf8')
  await fsp.rename(tmp, target)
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
        return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, version: '0.1.0', time: Date.now(), auth: TOKEN ? 'required' : 'none' })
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
        const names = await fsp.readdir(SESSION_DIR)
        const sessions = []
        for (const name of names) {
          if (!name.endsWith('.json')) continue
          try {
            const snap = JSON.parse(await fsp.readFile(path.join(SESSION_DIR, name), 'utf8'))
            if (snap && typeof snap.id === 'string') sessions.push(summaryOf(snap))
          } catch { /* 跳过损坏文件 */ }
        }
        sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, time: Date.now(), sessions })
      }

      const m = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/)
      if (m) {
        let id
        try { id = decodeURIComponent(m[1]) } catch { return sendJson(res, 400, { ok: false, error: 'invalid id encoding' }) }
        if (!ID_PATTERN.test(id)) return sendJson(res, 400, { ok: false, error: 'invalid session id' })

        if (method === 'GET') {
          const snap = await readSnapshot(id)
          if (!snap) return sendJson(res, 404, { ok: false, error: 'session not found' })
          return sendJson(res, 200, { ok: true, service: SERVICE_ID, protocol: SYNC_PROTOCOL_VERSION, time: Date.now(), session: snap })
        }
        if (method === 'PUT') {
          let body
          try { body = await readJsonBody(req) } catch (error) {
            return sendJson(res, error.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { ok: false, error: error.message })
          }
          const checked = sanitizeIncomingSnapshot(body, id)
          if (!checked.ok) return sendJson(res, 400, { ok: false, error: checked.error })
          await serialized(async () => {
            const existing = await readSnapshot(id)
            const snap = checked.snapshot
            snap.protocol = SYNC_PROTOCOL_VERSION
            snap.serverReceivedAt = Date.now()
            // 归档时间：进入归档态时记录一次（用于“已归档”分类排序）
            snap.archivedAt = snap.archived ? (existing?.archived ? (existing.archivedAt || snap.updatedAt || Date.now()) : Date.now()) : 0
            if (existing) snap.syncGeneration = (existing.syncGeneration || 1) + 1
            else snap.syncGeneration = 1
            await writeSnapshot(snap)
          })
          return sendJson(res, 200, { ok: true, id, fp: checked.snapshot.fp, time: Date.now() })
        }
        if (method === 'DELETE') {
          await serialized(async () => {
            try { await fsp.rm(fileFor(id), { force: true }) } catch { /* 不存在也返回成功 */ }
          })
          return sendJson(res, 200, { ok: true, id })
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
