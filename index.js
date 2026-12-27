/**
 * 云同步会话 — Host 半边（运行在 DSH 进程内）。
 *
 * 职责：
 *   1. 把「云服务器地址 / 访问令牌 / 本机名称」持久化到 <DSH_HOME>/dsh-cloud-sync/config.json。
 *   2. 自动识别云端类型：
 *        · 自建 cloud-server.mjs（/health 返回 dsh-cloud-sync）→ REST /api/v1/sessions；
 *        · WorkBuddy 云服务（如 https://你的应用.app.workbuddy.host）→ 读取站点 cloud.js 的 endpoint + publishableKey，
 *          经 /.cloud/database/rest/qc_config 用专属命名空间 dsh_cloud_sync:* 读写（与应用自己的 key 互不干扰）。
 *   3. 实时上行：监听本机会话事件（session/event、session/flush、session/disposed、workspace/* 归档变化、agent/created），
 *      把对话正文（user/message 的真实用户输入 + assistant/message 的文本）提取成快照，防抖推送到云端。
 *      定时（reconcileMs）全量核对：新会话/断线期间漏掉的会话/归档状态变化都会被补传。
 *   4. 下行浏览：给浏览器半边提供 /plugins/dsh-cloud-sync/api/* 接口（同源、仅 Host owner），
 *      并暴露「从云端新建本地会话」：拉取云端快照 → 生成本地 v4 种子事件 → sessionData.create + agents.createFromData，
 *      挂到当前工作区，浏览器跳到该会话即可继续提问。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import fsSync from 'node:fs'
import {
  buildSnapshot, buildImportSeed, normalizeCloudUrl, cloudRequest, sanitizeIncomingSnapshot,
  fingerprintOf, SYNC_PROTOCOL_VERSION, isSyncableSnapshot, isSyncableSummary,
} from './src/core.js'
import { discoverWorkbuddySite, createWorkbuddyStore, normalizeSourceHost } from './src/workbuddy.js'

export const name = 'dsh-cloud-sync'

const ROUTE_ROOT = '/plugins/dsh-cloud-sync'
const CONFIG_FILE_NAME = 'config.json'
const CONNECT_TIMEOUT_MS = 8000

function safeMessage(error) { return error instanceof Error ? error.message : String(error) }
function sessionIdentity(session) { return `${normalizeSourceHost(session?.sourceHost)}\u0000${String(session?.id ?? '')}` }
/** 本地工作区目录名：取上传会话的电脑名，替换 Windows 非法路径字符。 */
function hostWorkspaceDirName(host) {
  let name = normalizeSourceHost(host).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim()
  if (!name || name === '.' || name === '..') name = 'unknown-computer'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `_${name}`
  return name.slice(0, 80)
}
/**
 * DSH 0.4 起工作区不再保存 path，主目录改由它拥有的默认环境给出。
 * 旧写法（workspace.path）保留为退路，便于诊断不完整的注册表实现。
 */
function workspaceMainDirectory(registry, workspace) {
  if (!workspace) return undefined
  try {
    const environments = registry?.environments
    if (environments && typeof environments.mainDirectory === 'function' && workspace.defaultEnvironmentId) {
      const dir = environments.mainDirectory(workspace.defaultEnvironmentId)
      if (typeof dir === 'string' && dir) return dir
    }
  } catch { /* 环境记录缺失时退回旧字段 / 调用方默认目录 */ }
  return typeof workspace.path === 'string' ? workspace.path : undefined
}
function comparablePath(value) {
  try {
    const resolved = path.resolve(String(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  } catch { return String(value) }
}

/** 自建 cloud-server.mjs 的存储适配器（与 WorkBuddy 适配器同接口）。 */
function createServerStore(baseUrl, token, timeoutMs) {
  const withHost = (pathName, host) => host ? `${pathName}${pathName.includes('?') ? '&' : '?'}host=${encodeURIComponent(normalizeSourceHost(host))}` : pathName
  return {
    kind: 'server', endpoint: baseUrl,
    async check() {
      const health = await cloudRequest(baseUrl, '/health', { token: '', timeoutMs: Math.min(timeoutMs, CONNECT_TIMEOUT_MS) })
      if (!health.ok) return { ok: false, stage: 'health', error: health.error, latencyMs: health.latencyMs }
      if (health.data?.service !== 'dsh-cloud-sync') return { ok: false, stage: 'health', error: '该地址不是「云同步会话」服务' }
      const list = await cloudRequest(baseUrl, '/api/v1/sessions', { token, timeoutMs: Math.min(timeoutMs, CONNECT_TIMEOUT_MS) })
      if (!list.ok) return { ok: false, stage: 'auth', error: list.error, latencyMs: list.latencyMs }
      return { ok: true, latencyMs: health.latencyMs || list.latencyMs, authRequired: health.data.auth === 'required' }
    },
    async list() {
      const r = await cloudRequest(baseUrl, '/api/v1/sessions', { token, timeoutMs })
      if (!r.ok) return r
      return { ok: true, latencyMs: r.latencyMs, sessions: r.data.sessions ?? [] }
    },
    async get(id, host) {
      const r = await cloudRequest(baseUrl, withHost(`/api/v1/sessions/${encodeURIComponent(id)}`, host), { token, timeoutMs })
      if (!r.ok) return r
      return { ok: true, session: r.data.session }
    },
    async put(id, snap) {
      const r = await cloudRequest(baseUrl, `/api/v1/sessions/${encodeURIComponent(id)}`, { method: 'PUT', token, body: snap, timeoutMs })
      if (!r.ok) return r
      return { ok: true, id, fp: r.data?.fp ?? snap.fp, latencyMs: r.latencyMs }
    },
    async remove(id, host) {
      const r = await cloudRequest(baseUrl, withHost(`/api/v1/sessions/${encodeURIComponent(id)}`, host), { method: 'DELETE', token, timeoutMs })
      return r.ok ? { ok: true, id } : r
    },
  }
}

/**
 * 识别一个地址指向哪种云端，并返回对应存储适配器。
 * @returns {Promise<{ok:boolean, kind?:'server'|'workbuddy', store?:object, endpoint?:string, error?:string, latencyMs?:number}>}
 */
async function resolveCloudStore(cloudUrl, token, timeoutMs) {
  const norm = normalizeCloudUrl(cloudUrl)
  if (!norm.ok) return { ok: false, error: norm.error }
  if (!norm.url) return { ok: false, error: '尚未设置云服务器地址' }
  const base = norm.url
  // 1) 先试自建 cloud-server（/health 带服务标识）
  const health = await cloudRequest(base, '/health', { timeoutMs: Math.min(timeoutMs, CONNECT_TIMEOUT_MS) })
  if (health.ok && health.data?.service === 'dsh-cloud-sync') {
    const store = createServerStore(base, token, timeoutMs)
    const chk = await store.check()
    if (!chk.ok) return { ok: false, kind: 'server', error: chk.error, latencyMs: chk.latencyMs }
    return { ok: true, kind: 'server', store, endpoint: base, latencyMs: chk.latencyMs }
  }
  // 2) 再试 WorkBuddy 云服务发布站点（cloud.js 里带 endpoint + publishableKey）
  try {
    const info = await discoverWorkbuddySite(base, Math.min(timeoutMs, CONNECT_TIMEOUT_MS))
    const store = createWorkbuddyStore({ endpoint: info.endpoint, publishableKey: info.publishableKey, timeoutMs })
    const chk = await store.check()
    if (!chk.ok) return { ok: false, kind: 'workbuddy', store, endpoint: info.endpoint, error: chk.error, latencyMs: chk.latencyMs }
    return { ok: true, kind: 'workbuddy', store, endpoint: info.endpoint, workbuddy: { oauthRelayBaseUrl: info.oauthRelayBaseUrl }, latencyMs: chk.latencyMs }
  } catch (error) {
    // 区分：地址能打开但既不是自建服务也不是 WorkBuddy 站点
    const hint = health.ok ? '该地址可以访问，但不是「云同步会话」自建服务，也不是 WorkBuddy 云服务发布站点（cloud.js 里没有 endpoint/publishableKey）' : `连不上云端：${health.error || safeMessage(error)}`
    return { ok: false, error: hint, latencyMs: health.latencyMs }
  }
}

export function apply(ctx, config = {}) {
  const log = (message) => { try { ctx.logger?.info?.(`dsh-cloud-sync: ${message}`) } catch { /* ignore */ } }
  const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  const dataDir = path.join(dshHome, 'dsh-cloud-sync')
  const configPath = path.join(dataDir, CONFIG_FILE_NAME)
  const timeoutMs = Number.isFinite(config.requestTimeoutMs) && config.requestTimeoutMs > 0 ? config.requestTimeoutMs : 20000
  const debounceMs = Number.isFinite(config.debounceMs) && config.debounceMs >= 0 ? config.debounceMs : 800
  const reconcileMs = Number.isFinite(config.reconcileMs) && config.reconcileMs > 0 ? config.reconcileMs : 60000
  const deleteGraceMs = Number.isFinite(config.deleteGraceMs) && config.deleteGraceMs >= 0 ? config.deleteGraceMs : 1500
  const hostName = (process.env.COMPUTERNAME || os.hostname() || 'unknown-host').slice(0, 80)
  const workspaceRoot = typeof config.workspaceRoot === 'string' && config.workspaceRoot.trim() && path.isAbsolute(config.workspaceRoot.trim())
    ? path.resolve(config.workspaceRoot.trim())
    : path.join(os.homedir(), 'Documents', 'DSH-Workspaces')

  // ───────────────────────── 配置 ─────────────────────────
  let state = { cloudUrl: '', token: '', deviceName: hostName }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (raw && typeof raw === 'object') {
      state.cloudUrl = typeof raw.cloudUrl === 'string' ? raw.cloudUrl : ''
      state.token = typeof raw.token === 'string' ? raw.token : ''
      state.deviceName = typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim().slice(0, 80) : hostName
    }
  } catch { /* 首次运行无配置 */ }

  async function saveConfig() {
    await fsp.mkdir(dataDir, { recursive: true })
    const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, ...state }, null, 2), { encoding: 'utf8', mode: 0o600 })
    await fsp.rename(tmp, configPath)
    try { await fsp.chmod(configPath, 0o600) } catch { /* Windows 上可能不支持，忽略 */ }
  }

  // ───────────────────────── 本机已上传会话的归属记录（用于本地删除→云端删除） ─────────────────────────
  // 只记录本机真实上传成功的 (云地址, 本机名, 会话 id)。其它电脑的云记录永远不会因本机缺文件而被删。
  const ownershipPath = path.join(dataDir, 'ownership.json')
  let ownership = { version: 1, targets: {} }
  try {
    const raw = JSON.parse(fsSync.readFileSync(ownershipPath, 'utf8'))
    if (raw && raw.version === 1 && raw.targets && typeof raw.targets === 'object') ownership = raw
  } catch { /* 首次运行无归属记录 */ }
  let ownershipTimer = null
  let ownershipChain = Promise.resolve()
  function ownedIds(cloudUrl, host, create = false) {
    if (!cloudUrl) return null
    let target = ownership.targets[cloudUrl]
    if (!target) { if (!create) return null; ownership.targets[cloudUrl] = target = { hosts: {} } }
    let ids = target.hosts[host]
    if (!ids) { if (!create) return null; target.hosts[host] = ids = [] }
    return ids
  }
  async function saveOwnership() {
    if (ownershipTimer) { clearTimeout(ownershipTimer); ownershipTimer = null }
    const payload = JSON.stringify(ownership, null, 2)
    const run = async () => {
      await fsp.mkdir(dataDir, { recursive: true })
      const tmp = `${ownershipPath}.${process.pid}.${Date.now()}.tmp`
      await fsp.writeFile(tmp, payload, 'utf8')
      await fsp.rename(tmp, ownershipPath)
    }
    ownershipChain = ownershipChain.catch(() => {}).then(run)
    return await ownershipChain
  }
  function scheduleOwnershipSave() {
    if (ownershipTimer) return
    ownershipTimer = setTimeout(() => { ownershipTimer = null; void saveOwnership().catch(() => {}) }, 150)
    ownershipTimer.unref?.()
  }
  function rememberOwned(cloudUrl, host, id) {
    const ids = ownedIds(cloudUrl, host, true)
    if (!ids || ids.includes(id)) return
    ids.push(id)
    scheduleOwnershipSave()
  }
  function forgetOwned(cloudUrl, host, id) {
    const ids = ownedIds(cloudUrl, host)
    if (!ids) return
    const at = ids.indexOf(id)
    if (at >= 0) { ids.splice(at, 1); scheduleOwnershipSave() }
  }

  // ───────────────────────── 云端适配器（按当前地址缓存） ─────────────────────────
  let store = null
  let storeKind = '' // '' | 'server' | 'workbuddy'
  let storeKey = '' // 由 cloudUrl|token 组成，地址或令牌变了就重建
  let storeResolving = null

  async function ensureStore(force = false) {
    if (!configured()) return { ok: false, error: '尚未设置云服务器地址' }
    const k = `${state.cloudUrl}|${state.token}`
    if (!force && store && storeKey === k) return { ok: true, store, kind: storeKind }
    if (storeResolving) return await storeResolving
    storeResolving = (async () => {
      const r = await resolveCloudStore(state.cloudUrl, state.token, timeoutMs)
      if (r.ok) {
        store = r.store; storeKind = r.kind; storeKey = k
        const prev = sync.phase
        if (prev === 'unconfigured' || prev === 'idle') sync.phase = 'idle'
        log(`云端已识别：${r.kind === 'workbuddy' ? 'WorkBuddy 云服务' : '自建云同步服务'}（${r.endpoint}）`)
      } else {
        store = null; storeKind = r.kind || ''; storeKey = ''
        sync.phase = 'offline'
        sync.lastError = r.error || '云端不可用'
      }
      return r
    })()
    try { return await storeResolving } finally { storeResolving = null }
  }

  function resetCloudState() {
    pushedFp.clear(); pushedArchived.clear(); dirty.clear(); lastErrors.clear()
    store = null; storeKind = ''; storeKey = ''; storeResolving = null
  }

  // ───────────────────────── 状态（仅本机内存） ─────────────────────────
  const sync = {
    phase: state.cloudUrl ? 'idle' : 'unconfigured', // unconfigured | idle | syncing | online | offline
    lastAttemptAt: 0, lastSuccessAt: 0, lastError: '',
    lastDeletedAt: 0,
    pendingCount: 0, cloudSummary: { total: 0, archived: 0, unarchived: 0 }, latencyMs: 0,
  }
  const pushedFp = new Map()
  const pushedArchived = new Map()
  const dirty = new Set()
  const inflight = new Map()
  const lastErrors = new Map()
  let timer = null
  let reconcileTimer = null
  let disposed = false
  let flushing = false
  let flushAgain = false

  function configured() { return !!(state.cloudUrl && normalizeCloudUrl(state.cloudUrl).ok) }
  function cloudSummaryFromList(sessions) {
    let archived = 0, unarchived = 0
    const byHost = {}
    for (const s of (sessions ?? []).filter(isSyncableSummary)) {
      if (s.archived) archived += 1; else unarchived += 1
      const host = normalizeSourceHost(s.sourceHost)
      if (!byHost[host]) byHost[host] = { host, total: 0, archived: 0, unarchived: 0 }
      byHost[host].total += 1
      if (s.archived) byHost[host].archived += 1; else byHost[host].unarchived += 1
    }
    return { total: sessions.length, archived, unarchived, hosts: Object.values(byHost).sort((a, b) => a.host.localeCompare(b.host)) }
  }
  function markSyncFailed(result) {
    sync.phase = 'offline'; sync.lastError = result.error || '云端不可用'; sync.latencyMs = result.latencyMs || 0
  }
  function markSyncOk() { sync.phase = 'online'; sync.lastError = ''; sync.lastSuccessAt = Date.now() }

  // ───────────────────────── 读取本机会话 ─────────────────────────
  function archivedSet() {
    try {
      const reg = ctx.get('workspaceRegistry')
      const ids = reg?.archivedSessionIds
      if (Array.isArray(ids)) return new Set(ids)
    } catch { /* ignore */ }
    return new Set()
  }
  function headerOf(session) { return session?.header ?? session?.data?.header ?? {} }
  function isSubagentHeader(header) { return header?.origin === 'subagent' }
  function eventRowsFromSession(session) {
    const rows = []
    for (const seq of session?.surface?.nodes ?? []) { const ev = session.eventAt(seq); if (ev) rows.push(ev) }
    return rows
  }
  function snapshotOfLive(session, archived) {
    const header = headerOf(session)
    const id = session?.id ?? header.id
    if (!id) return null
    let events
    try { events = session.snapshotEvents ? session.snapshotEvents() : eventRowsFromSession(session) } catch { events = eventRowsFromSession(session) }
    return buildSnapshot({ id, header, events, archived, host: state.deviceName })
  }

  const persistedCache = new Map() // id -> { sig, snap }
  async function readPersistedEvents(locationPath) {
    if (!locationPath) return null
    const ext = locationPath.endsWith('.zstd') ? 'zstd' : 'jsonl'
    let buf
    try { buf = await fsp.readFile(locationPath) } catch { return null }
    let text
    try { text = ext === 'zstd' ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8') } catch { return null }
    const events = []
    for (const line of text.split('\n')) { if (!line) continue; try { const ev = JSON.parse(line); if (ev && typeof ev === 'object') events.push(ev) } catch { /* 跳过损坏行 */ } }
    return events
  }

  async function listLocalSessions() {
    const out = new Map()
    const archived = archivedSet()
    const persistence = ctx.get('sessionPersistence')
    let persistenceListComplete = !!(persistence && typeof persistence.list === 'function')
    const live = ctx.get('sessions')?.list?.() ?? []
    const liveById = new Map()
    for (const s of live) { const id = s?.id ?? s?.header?.id; if (id) liveById.set(id, s) }
    if (persistence && typeof persistence.list === 'function') {
      try {
        const snaps = await persistence.list()
        for (const snap of snaps) {
          const h = snap?.header
          if (!h?.id) continue
          out.set(h.id, { id: h.id, header: h, live: liveById.get(h.id), location: snap.location?.path, persisted: true })
        }
      } catch (error) { persistenceListComplete = false; log(`sessionPersistence.list 失败：${safeMessage(error)}`) }
    }
    for (const [id, s] of liveById) {
      if (!out.has(id)) out.set(id, { id, header: headerOf(s), live: s, persisted: false })
      else out.get(id).live = s
    }
    const info = []
    for (const item of out.values()) {
      const id = item.id
      const session = item.live
      let snap = null
      if (session) snap = snapshotOfLive(session, archived.has(id))
      else if (item.location) {
        let sig = ''
        try { const st = fsSync.statSync(item.location); sig = `${st.size}:${st.mtimeMs}` } catch { sig = '' }
        const cached = persistedCache.get(id)
        if (cached && sig && cached.sig === sig) {
          snap = { ...cached.snap, archived: archived.has(id), sourceHost: state.deviceName }
          snap.fp = fingerprintOf(snap)
        } else {
          const events = await readPersistedEvents(item.location)
          if (events) {
            snap = buildSnapshot({ id, header: item.header, events, archived: archived.has(id), host: state.deviceName })
            if (snap && sig) persistedCache.set(id, { sig, snap })
          }
        }
      }
      if (!snap) continue
      info.push({ id, snap, archived: archived.has(id), title: snap.title, updatedAt: snap.updatedAt, messageCount: snap.messageCount, fp: snap.fp })
    }
    // 非枚举属性：只有本地持久层完整列出来时，才允许把“缺失”当成本地已删除。
    Object.defineProperty(info, 'complete', { value: persistenceListComplete, enumerable: false })
    return info
  }

  async function snapshotOfId(id) {
    const archived = archivedSet().has(id)
    const live = ctx.get('sessions')?.get?.(id)
    if (live) return snapshotOfLive(live, archived)
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) return null
    let snapInfo
    try { snapInfo = await persistence.stat(id) } catch { return null }
    if (!snapInfo?.header) return null
    const events = await readPersistedEvents(snapInfo.location?.path)
    if (!events) return null
    return buildSnapshot({ id, header: snapInfo.header, events, archived, host: state.deviceName })
  }

  // ───────────────────────── 推送 ─────────────────────────
  function requestFlush(delay = debounceMs) {
    if (disposed || !configured()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void flushDirty() }, Math.max(50, delay))
  }

  async function pushOne(id) {
    if (disposed || !configured()) return false
    if (inflight.has(id)) { dirty.add(id); return false }
    const work = (async () => {
      try {
        const st = await ensureStore()
        if (!st.ok) { dirty.add(id); markSyncFailed(st); return false }
        const snap = await snapshotOfId(id)
        if (!snap) { dirty.delete(id); return true }
        if (pushedFp.get(id) === snap.fp && pushedArchived.get(id) === snap.archived) { dirty.delete(id); return true }
        const res = await st.store.put(id, snap)
        if (!res.ok) { markSyncFailed(res); lastErrors.set(id, res.error); dirty.add(id); return false }
        rememberOwned(state.cloudUrl, snap.sourceHost, id)
        pushedFp.set(id, snap.fp); pushedArchived.set(id, snap.archived); dirty.delete(id); lastErrors.delete(id)
        sync.lastSuccessAt = Date.now(); sync.latencyMs = res.latencyMs || 0
        if (sync.lastError === '') sync.phase = 'online'
        return true
      } catch (error) {
        sync.lastError = `同步会话失败：${safeMessage(error)}`; dirty.add(id); return false
      } finally { inflight.delete(id) }
    })()
    inflight.set(id, work)
    return await work
  }

  async function pushOneNow(id, snap, st) {
    const res = await st.store.put(id, snap)
    if (!res.ok) { markSyncFailed(res); lastErrors.set(id, res.error); dirty.add(id); return false }
    rememberOwned(state.cloudUrl, snap.sourceHost, id)
    pushedFp.set(id, snap.fp); pushedArchived.set(id, snap.archived); dirty.delete(id); lastErrors.delete(id)
    sync.lastSuccessAt = Date.now(); sync.latencyMs = res.latencyMs || 0
    if (sync.lastError === '') sync.phase = 'online'
    return true
  }

  /**
   * 本地删除 → 云端删除：只处理当前云地址 + 当前本机名下曾成功上传的会话。
   * 先等 deleteGraceMs 再完整重读一次本地持久层确认仍不存在，避免临时不可读误删。
   */
  async function reconcileDeletedSessions(locals, st) {
    const cloudUrl = state.cloudUrl
    const host = state.deviceName
    const owned = ownedIds(cloudUrl, host)
    if (!owned || owned.length === 0) return { deletedIds: [], failed: [] }
    if (locals.complete === false) return { deletedIds: [], failed: [], skipped: 'local-list-incomplete' }
    const localIds = new Set(locals.map(l => l.id))
    const missing = owned.filter(id => !localIds.has(id))
    if (missing.length === 0) return { deletedIds: [], failed: [] }
    if (deleteGraceMs > 0) await new Promise(resolve => setTimeout(resolve, deleteGraceMs))
    if (disposed) return { deletedIds: [], failed: [] }
    const again = await listLocalSessions()
    if (again.complete === false) return { deletedIds: [], failed: [], skipped: 'local-list-incomplete' }
    const stillThere = new Set(again.map(l => l.id))
    const stillMissing = missing.filter(id => !stillThere.has(id))
    const deletedIds = []
    const failed = []
    for (const id of stillMissing) {
      try {
        const res = await st.store.remove(id, host)
        if (res && res.ok) {
          forgetOwned(cloudUrl, host, id)
          deletedIds.push(id)
          log(`本地会话 ${id} 已删除，已同步删除 ${host} 在云端的副本`)
        } else {
          failed.push(id)
          log(`本地会话 ${id} 已删除，但云端删除失败：${res?.error || 'unknown error'}`)
        }
      } catch (error) {
        failed.push(id)
        log(`本地会话 ${id} 已删除，但云端删除异常：${safeMessage(error)}`)
      }
    }
    if (deletedIds.length > 0) {
      try { await saveOwnership() } catch (error) { log(`保存删除后的归属记录失败：${safeMessage(error)}`) }
    }
    return { deletedIds, failed }
  }

  /** 全量核对：把本机所有会话中云端缺少或指纹不同的补传上去；期间收到的新事件会在本轮结束后自动再跑一轮。 */
  async function flushDirty() {
    if (disposed || !configured()) return
    if (flushing) { flushAgain = true; return }
    flushing = true
    try {
      sync.lastAttemptAt = Date.now()
      sync.phase = 'syncing'
      const resolved = await ensureStore()
      if (!resolved.ok) { markSyncFailed(resolved); return }
      const st = resolved
      const listRes = await st.store.list()
      const cloudById = new Map()
      if (!listRes.ok) markSyncFailed(listRes)
      else for (const s of listRes.data?.sessions ?? listRes.sessions ?? []) cloudById.set(sessionIdentity(s), s)

      const locals = await listLocalSessions()
      const localIds = new Set(locals.map(l => l.id))
      for (const id of [...pushedFp.keys()]) if (!localIds.has(id)) { pushedFp.delete(id); pushedArchived.delete(id) }
      let attempted = 0, failed = 0
      for (const item of locals) {
        if (disposed) return
        const remote = cloudById.get(sessionIdentity(item.snap))
        const sameAsPushed = pushedFp.get(item.id) === item.snap.fp && pushedArchived.get(item.id) === item.snap.archived
        // 旧版未按电脑名分区的记录（storageLayout=legacy）即使内容相同也重写一次，自动迁移到该电脑的命名空间。
        const remoteMatches = !!remote && remote.fp === item.snap.fp && !!remote.archived === item.snap.archived && remote.storageLayout !== 'legacy'
        if (remoteMatches) {
          pushedFp.set(item.id, item.snap.fp); pushedArchived.set(item.id, item.snap.archived); dirty.delete(item.id)
          rememberOwned(state.cloudUrl, item.snap.sourceHost, item.id)
          continue
        }
        if (sameAsPushed && listRes.ok === false) continue
        attempted += 1
        const ok = await pushOneNow(item.id, item.snap, st)
        if (!ok) failed += 1
        cloudById.set(sessionIdentity(item.snap), { id: item.id, sourceHost: item.snap.sourceHost, fp: item.snap.fp, archived: item.snap.archived, storageLayout: 'host' })
      }
      let removal = { deletedIds: [], failed: [] }
      if (!disposed) {
        removal = await reconcileDeletedSessions(locals, st)
        for (const id of removal.deletedIds) cloudById.delete(sessionIdentity({ id, sourceHost: state.deviceName }))
        if (removal.failed?.length) { sync.phase = 'online'; sync.lastError = `有 ${removal.failed.length} 条本地已删除会话的云端副本删除失败，稍后重试` }
        if (removal.deletedIds?.length) sync.lastDeletedAt = Date.now()
      }
      if (sync.phase !== 'offline') {
        sync.cloudSummary = cloudSummaryFromList([...cloudById.values()])
        if (failed === 0 && listRes.ok && !(removal.failed?.length)) markSyncOk()
      }
      if (attempted > 0) log(`核对完成：本机会话 ${locals.length} 条，本次推送 ${attempted} 条，失败 ${failed} 条`)
    } catch (error) {
      sync.phase = 'offline'; sync.lastError = `同步核对失败：${safeMessage(error)}`
    } finally {
      flushing = false
      sync.pendingCount = dirty.size
      if (flushAgain && !disposed) { flushAgain = false; if (timer) { clearTimeout(timer); timer = null }; void flushDirty() }
    }
  }

  async function refreshCloudSummaryQuiet() {
    try {
      const st = await ensureStore()
      if (!st.ok) return
      const res = await st.store.list()
      if (res.ok) {
        sync.cloudSummary = cloudSummaryFromList(res.sessions ?? [])
        if (dirty.size === 0) markSyncOk()
      }
    } catch { /* ignore */ }
  }

  function queueId(id) {
    if (!id) return
    dirty.add(id); sync.pendingCount = dirty.size
    requestFlush()
  }

  // ───────────────────────── DSH 事件监听 ─────────────────────────
  ctx.on('session/event', (session) => { try { const id = session?.id ?? session?.header?.id; if (id && !disposed) queueId(id) } catch { /* ignore */ } })
  ctx.on('session/flush', (session) => { try { const id = session?.id ?? session?.header?.id; if (id) { dirty.add(id); requestFlush(200) } } catch { /* ignore */ } })
  ctx.on('session/disposed', (session) => { try { const id = session?.id ?? session?.header?.id; if (!id) return; if (dirty.has(id)) requestFlush(150); else scheduleReconcileSoon() } catch { /* ignore */ } })
  // DSH 没有单独的 session/deleted 事件；会话离开 live registry 后由持久层复查确认是否真的被本地删除。
  try { ctx.on('api-session/removed', () => { scheduleReconcileSoon() }) } catch { /* ignore */ }
  // DSH 0.4 的工作区事件：归档、将取消归档、永久删除。旧版 workspace/session-unarchived、
  // workspace/archived、workspace/changed、workspace/session-attached 已不再派发。
  for (const evt of ['workspace/session-archived', 'workspace/session-unarchiving', 'workspace/session-deleted', 'agent/created']) {
    try { ctx.on(evt, () => { scheduleReconcileSoon() }) } catch { /* ignore */ }
  }
  function scheduleReconcileSoon() {
    if (disposed || !configured()) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void flushDirty() }, 250)
  }

  // ───────────────────────── 定时器 ─────────────────────────
  if (configured()) { setTimeout(() => { void flushDirty() }, 1500).unref?.() }
  reconcileTimer = setInterval(() => {
    if (disposed || !configured()) return
    // 即使在线也做全量核对：本地删除只表现为会话从持久层消失，必须主动对比归属记录。
    if (flushing) { flushAgain = true; return }
    void flushDirty()
  }, Math.max(5000, reconcileMs))
  reconcileTimer.unref?.()

  ctx.effect?.(() => () => {
    disposed = true
    if (timer) { clearTimeout(timer); timer = null }
    if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null }
    if (ownershipTimer) { clearTimeout(ownershipTimer); ownershipTimer = null; void saveOwnership().catch(() => {}) }
  })

  // ───────────────────────── HTTP 接口（供浏览器半边调用） ─────────────────────────
  const json = (res, status, body) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload), 'Cache-Control': 'no-store' })
    res.end(payload)
  }

  let connScope = null
  let connScopeReady = false
  function ensureConnectionScope() {
    if (connScopeReady) return
    connScopeReady = true
    try {
      ctx.inject(['connection', 'connection:authentication'], (child) => {
        connScope = child
        return () => { if (connScope === child) connScope = null }
      })
    } catch { /* 旧版本或非 Web 环境无此服务时保持 null */ }
  }
  function ownerOnly(req) {
    ensureConnectionScope()
    try {
      const connection = (connScope ?? ctx).connection
      if (!connection || typeof connection.admit !== 'function') return false
      const request = { headers: req.headers, method: req.method, url: req.url, transport: 'http', socket: req.socket }
      const admission = connection.admit(request)
      if (!admission || typeof admission !== 'object' || 'rejection' in admission) return false
      return admission.peer?.principal?.kind === 'owner'
    } catch { return false }
  }

  async function readBody(req) {
    return await new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', c => { total += c.length; if (total > 4 * 1024 * 1024) { reject(new Error('body too large')); req.destroy() } else chunks.push(c) })
      req.on('end', () => { try { const t = Buffer.concat(chunks).toString('utf8'); resolve(t ? JSON.parse(t) : {}) } catch (e) { reject(e) } })
      req.on('error', reject)
    })
  }

  function statusPayload() {
    return {
      ok: true,
      configured: configured(),
      cloudUrl: state.cloudUrl,
      tokenSet: !!state.token,
      kind: storeKind || undefined,
      deviceName: state.deviceName,
      deviceHost: hostName,
      sync: { ...sync, pendingCount: dirty.size },
      configPath,
      syncedCount: pushedFp.size,
      protocol: SYNC_PROTOCOL_VERSION,
    }
  }

  function registerRoutes(scoped) {
    const routes = []
    const reg = (pathName, handler) => routes.push(scoped.webServer.register({ kind: 'exact', path: `${ROUTE_ROOT}${pathName}`, handler }))

    reg('/api/status', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      json(res, 200, statusPayload())
    })

    reg('/api/config', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      let body
      try { body = await readBody(req) } catch { return json(res, 400, { ok: false, error: 'invalid body' }) }
      const urlInput = typeof body.cloudUrl === 'string' ? body.cloudUrl : state.cloudUrl
      const normalized = normalizeCloudUrl(urlInput)
      if (!normalized.ok) return json(res, 400, { ok: false, error: normalized.error })
      const tokenInput = typeof body.token === 'string' ? body.token.trim() : state.token
      const deviceName = typeof body.deviceName === 'string' && body.deviceName.trim() ? body.deviceName.trim().slice(0, 80) : state.deviceName
      const changedTarget = normalized.url !== state.cloudUrl || tokenInput !== state.token
      state.cloudUrl = normalized.url; state.token = tokenInput; state.deviceName = deviceName
      try { await saveConfig() } catch (error) { return json(res, 500, { ok: false, error: `保存配置失败：${safeMessage(error)}` }) }
      if (changedTarget) {
        resetCloudState(); sync.lastError = ''; sync.phase = state.cloudUrl ? 'idle' : 'unconfigured'
        sync.cloudSummary = { total: 0, archived: 0, unarchived: 0 }; sync.lastSuccessAt = 0
        if (state.cloudUrl) { requestFlush(50) }
      }
      json(res, 200, statusPayload())
    })

    reg('/api/test', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      let body
      try { body = await readBody(req) } catch { return json(res, 400, { ok: false, error: 'invalid body' }) }
      let baseUrl = state.cloudUrl
      let token = state.token
      if (typeof body.cloudUrl === 'string' && body.cloudUrl.trim()) {
        const urlCheck = normalizeCloudUrl(body.cloudUrl)
        if (!urlCheck.ok) return json(res, 400, { ok: false, error: urlCheck.error })
        if (urlCheck.url !== state.cloudUrl) { baseUrl = urlCheck.url; token = typeof body.token === 'string' ? body.token.trim() : state.token }
      }
      if (!baseUrl) return json(res, 400, { ok: false, error: '请先填写云服务器地址' })
      const started = Date.now()
      const r = await resolveCloudStore(baseUrl, token, timeoutMs)
      if (!r.ok) return json(res, 200, { ok: false, kind: r.kind, stage: r.stage, error: r.error, latencyMs: Date.now() - started })
      const list = await r.store.list()
      if (!list.ok) return json(res, 200, { ok: false, kind: r.kind, error: list.error, latencyMs: Date.now() - started })
      json(res, 200, { ok: true, kind: r.kind, endpoint: r.endpoint, latencyMs: Date.now() - started, cloud: cloudSummaryFromList(list.sessions ?? []) })
    })

    reg('/api/sync-now', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      if (!configured()) return json(res, 400, { ok: false, error: '尚未设置云服务器地址' })
      if (flushing) return json(res, 200, { ...statusPayload(), busy: true })
      pushedFp.clear()
      await flushDirty()
      json(res, 200, { ...statusPayload() })
    })

    reg('/api/cloud/sessions', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      const st = await ensureStore()
      if (!st.ok) return json(res, 502, { ok: false, error: st.error })
      const list = await st.store.list()
      if (!list.ok) { markSyncFailed(list); return json(res, 502, { ok: false, error: list.error, upstreamStatus: list.status }) }
      const sessions = (list.sessions ?? []).filter(isSyncableSummary).map(s => {
        const sourceHost = normalizeSourceHost(s.sourceHost)
        return { ...s, sourceHost, localExists: localIdsCache.has(s.id), localImported: localImportedIds.has(`${sourceHost}\u0000${s.id}`) }
      })
      json(res, 200, { ok: true, time: Date.now(), cloudUrl: state.cloudUrl, kind: st.kind, sessions })
    })

    reg('/api/cloud/session', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      const q = new URL(req.url ?? '/', 'http://localhost').searchParams
      const id = String(q.get('id') ?? '')
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) return json(res, 400, { ok: false, error: 'invalid id' })
      const hostParam = String(q.get('host') ?? '').trim()
      if (hostParam.length > 120) return json(res, 400, { ok: false, error: 'invalid host' })
      const st = await ensureStore()
      if (!st.ok) return json(res, 502, { ok: false, error: st.error })
      const got = await st.store.get(id, hostParam || undefined)
      if (!got.ok) return json(res, got.status === 404 ? 404 : 502, { ok: false, error: got.error, upstreamStatus: got.status })
      const session = { ...got.session, sourceHost: normalizeSourceHost(got.session.sourceHost) }
      if (!isSyncableSnapshot(session)) return json(res, 404, { ok: false, error: '该会话属于自动化任务、子代理或派生会话，不同步也不显示' })
      json(res, 200, { ok: true, session, localExists: localIdsCache.has(id) })
    })

    reg('/api/import', async (req, res) => {
      if (!ownerOnly(req)) return json(res, 403, { ok: false, error: 'forbidden' })
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      let body
      try { body = await readBody(req) } catch { return json(res, 400, { ok: false, error: 'invalid body' }) }
      const cloudId = String(body.cloudSessionId ?? '')
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(cloudId)) return json(res, 400, { ok: false, error: 'invalid cloudSessionId' })
      try {
        const created = await importCloudSession(cloudId, body)
        json(res, 200, { ok: true, ...created })
      } catch (error) { json(res, 500, { ok: false, error: safeMessage(error) }) }
    })

    return () => { for (const dispose of routes) { try { dispose() } catch { /* ignore */ } } }
  }

  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => registerRoutes(scoped))
  })

  // ───────────────────────── 本地会话导入（云端 → 本机新会话） ─────────────────────────
  let localIdsCache = new Set()
  let localImportedIds = new Set()
  let cacheRefreshedAt = 0
  async function refreshLocalIds(force = false) {
    if (!force && Date.now() - cacheRefreshedAt < 2000) return
    const ids = new Set()
    try {
      const persistence = ctx.get('sessionPersistence')
      if (persistence?.list) for (const snap of await persistence.list()) if (snap?.header?.id) ids.add(snap.header.id)
    } catch { /* ignore */ }
    for (const s of ctx.get('sessions')?.list?.() ?? []) { const id = s?.id ?? s?.header?.id; if (id) ids.add(id) }
    localIdsCache = ids
    localImportedIds = new Set()
    try {
      const imported = JSON.parse(await fsp.readFile(path.join(dataDir, 'imported.json'), 'utf8'))
      if (imported && typeof imported === 'object') {
        for (const [cloudId, info] of Object.entries(imported)) {
          const localId = info && typeof info === 'object' ? info.localId : undefined
          if (localId && ids.has(localId)) localImportedIds.add(`${normalizeSourceHost(info.sourceHost)}\u0000${cloudId}`)
        }
      }
    } catch { /* 尚无导入记录 */ }
    cacheRefreshedAt = Date.now()
  }
  async function rememberImport(cloudId, localId, title, sourceHost, workspaceId, workspacePath) {
    let imported = {}
    try { imported = JSON.parse(await fsp.readFile(path.join(dataDir, 'imported.json'), 'utf8')) || {} } catch { /* new */ }
    imported[cloudId] = { localId, title, sourceHost: normalizeSourceHost(sourceHost), workspaceId, workspacePath, importedAt: Date.now() }
    await fsp.mkdir(dataDir, { recursive: true })
    await fsp.writeFile(path.join(dataDir, 'imported.json'), JSON.stringify(imported, null, 2), 'utf8')
    localIdsCache.add(localId); localImportedIds.add(`${normalizeSourceHost(sourceHost)}\u0000${cloudId}`)
  }

  const importing = new Map()
  async function importCloudSession(cloudId, options = {}) {
    if (importing.has(cloudId)) return await importing.get(cloudId)
    const work = (async () => {
      await refreshLocalIds(true)
      if (!configured()) throw new Error('尚未设置云服务器地址')
      const st = await ensureStore()
      if (!st.ok) throw new Error(st.error || '云端不可用')
      const requestedHost = typeof options.sourceHost === 'string' ? options.sourceHost.trim() : ''
      if (requestedHost.length > 120) throw new Error('上传会话的电脑名过长')
      const got = await st.store.get(cloudId, requestedHost || undefined)
      if (!got.ok) throw new Error(got.error || '读取云端会话失败')
      const snapshot = got.session
      if (!snapshot || !Array.isArray(snapshot.messages) || snapshot.messages.length === 0) throw new Error('云端会话没有可导入的对话内容')
      if (!isSyncableSnapshot(snapshot)) throw new Error('该会话由自动化任务或子代理生成，只允许导入用户自己创建的会话')
      const uploadHost = normalizeSourceHost(snapshot.sourceHost || requestedHost)

      const sessionData = ctx.get('sessionData')
      const agents = ctx.get('agents')
      const registry = ctx.get('workspaceRegistry')
      if (!sessionData || !agents) throw new Error('当前 DSH 未提供会话存储服务，无法新建会话')

      let workspace
      let cwd
      if (registry && typeof registry.create === 'function') {
        // 按上传会话的电脑名创建（或复用）本地工作区目录与 DSH 工作区，标题就是电脑名。
        const hostDir = path.join(workspaceRoot, hostWorkspaceDirName(uploadHost))
        await fsp.mkdir(hostDir, { recursive: true })
        workspace = await registry.create(hostDir, uploadHost)
        cwd = workspaceMainDirectory(registry, workspace) || hostDir
      } else {
        if (options.workspaceId && registry) workspace = registry.get?.(options.workspaceId)
        if (!workspace && registry?.list) {
          const list = registry.list()
          if (list.length > 0) {
            const cwdOfDefault = (() => { try { return ctx.get('workingDirectory')?.defaultDirectory } catch { return undefined } })()
            const defaultKey = cwdOfDefault ? comparablePath(cwdOfDefault) : ''
            workspace = list.find(w => {
              const dir = workspaceMainDirectory(registry, w)
              return !!dir && defaultKey !== '' && comparablePath(dir) === defaultKey
            }) ?? list[0]
          }
        }
        cwd = workspaceMainDirectory(registry, workspace)
        if (!cwd) {
          try { cwd = ctx.get('workingDirectory')?.defaultDirectory } catch { cwd = undefined }
          cwd = cwd || (typeof options.cwd === 'string' && path.isAbsolute(options.cwd) ? options.cwd : undefined) || process.cwd()
        }
      }

      const sourceTitle = typeof options.title === 'string' && options.title.trim() ? options.title.trim() : snapshot.title
      const newId = crypto.randomUUID()
      const title = `${sourceTitle}（云同步）`.slice(0, 120)
      const { header, events } = buildImportSeed(snapshot, { sessionId: `session-${newId}`, cwd, newId: () => crypto.randomUUID() })
      for (const ev of events) if (ev.type === 'session/title') ev.data = { ...ev.data, title }

      const data = await sessionData.create(header, { seed: events })
      // 0.4 起 createFromData 在进入时就接管 data（失败也会负责关闭），不再传 mode；
      // 若不再调用它，调用方才需要自行关闭 data。
      const handle = await agents.createFromData(data)
      let workspaceAttached = false
      if (workspace) {
        try { await workspace.attachSession(handle.agent.id); workspaceAttached = true } catch (error) { log(`新会话已创建，但挂入工作区「${uploadHost}」失败：${safeMessage(error)}`) }
      }
      try { await handle.dispose?.() } catch { /* ignore */ }
      const workspacePath = workspace ? cwd : undefined
      await rememberImport(cloudId, handle.agent.id, title, uploadHost, workspace?.id, workspacePath).catch(() => {})
      try { pushedFp.set(handle.agent.id, fingerprintOf({ title, messages: snapshot.messages })); pushedArchived.set(handle.agent.id, false) } catch { /* ignore */ }
      log(`已从云端导入会话「${sourceTitle}」（来自 ${uploadHost}）→ 本地会话 ${handle.agent.id}，工作区「${workspace?.title || uploadHost}」`)
      return { sessionId: handle.agent.id, title, workspaceId: workspace?.id, workspaceTitle: workspace?.title || uploadHost, workspacePath, workspaceAttached, sourceHost: uploadHost, messageCount: snapshot.messages.length }
    })()
    importing.set(cloudId, work)
    try { return await work } finally { importing.delete(cloudId) }
  }

  log(`已启用：本机名称 ${state.deviceName}，配置 ${configPath}${configured() ? `，云端 ${state.cloudUrl}` : '（尚未设置云服务器地址）'}`)
  void refreshLocalIds(true)
  return { importCloudSession, statusPayload }
}

export { buildSnapshot, buildImportSeed, normalizeCloudUrl, cloudRequest, sanitizeIncomingSnapshot, fingerprintOf, discoverWorkbuddySite, createWorkbuddyStore }
