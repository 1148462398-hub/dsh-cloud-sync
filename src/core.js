/**
 * dsh-cloud-sync / core: 纯函数（不依赖 DSH 运行时，可单测）。
 *
 * 对话记录提取口径：
 *   - 用户消息：user/message 事件，取 text 块；只保留真实用户输入（source.kind === 'user'）、
 *     子 Agent 会话里的转述（source.kind === 'agent-message'）、定时任务输入（source.kind === 'schedule'）。
 *     系统注入（runtime-context / skill-catalog / time-context / dsh-mnemon / plugin:* /
 *     ptc-mode / model-selection / subagent-settled / tool-jobs / cua-activity / compact-checkpoint …）一律不进对话记录。
 *   - 助手消息：assistant/message 事件的 text 块（不含 reasoning、tool-call、tool 结果）。
 *   - 标题：取最后一个 session/title 事件；没有则用首条用户消息前 60 字。
 */
import crypto from 'node:crypto'

export const SESSION_FORMAT_VERSION = 4
export const SYNC_PROTOCOL_VERSION = 1

/** 仅同步用户亲手发出的消息；计划任务注入与子代理派活都不算。 */
const USER_MESSAGE_KIND = 'user'
const AUTOMATION_TITLE_SUFFIX = / · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/
const SCHEDULE_REMINDER = /^\s*\[SCHEDULE REMINDER\]\s*[\r\n]+This is a scheduled message from the user\b/i

/** 拼接 content 数组里的 text 块。 */
export function textOfBlocks(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n\n')
}

/** 该 user/message 事件是否属于需要同步的对话正文。 */
export function isConversationUserMessage(event, origin) {
  const data = event?.data
  if (!data) return false
  return data.source?.kind === USER_MESSAGE_KIND
}

/** 计划任务自动生成会话时，首条“用户消息”是这段系统提醒，并非真人输入。 */
export function isScheduleReminderText(text) {
  return typeof text === 'string' && SCHEDULE_REMINDER.test(text)
}

/**
 * 判断一份云端快照是否属于「用户自己创建的主会话」。
 * 排除：subagent/side/rewind 等带 origin 的派生会话、有父会话/委派深度的子会话、
 * 没有真实用户消息的会话、仅含计划任务提醒的自动化会话。
 */
export function classifySnapshot(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.messages) || snapshot.messages.length === 0) return 'empty'
  if (snapshot.origin && snapshot.origin !== 'user') return 'subagent'
  if (snapshot.parentSession || (Number(snapshot.delegationDepth) || 0) > 0) return 'subagent'
  const users = snapshot.messages.filter(m => m && m.role === 'user' && typeof m.text === 'string')
  if (users.length === 0) return 'automation'
  if (users.every(m => isScheduleReminderText(m.text))) return 'automation'
  return 'user'
}
export function isSyncableSnapshot(snapshot) { return classifySnapshot(snapshot) === 'user' }

/**
 * 云端索引只有摘要，没有正文。新版快照不会包含子代理/自动化；旧版遗留记录用 origin 与
 * 计划任务自动追加的时间后缀标题识别。手动创建并手动归档的用户会话不受影响。
 */
export function isSyncableSummary(summary) {
  if (!summary || !summary.id) return false
  if (summary.origin && summary.origin !== 'user') return false
  if (summary.parentSession || (Number(summary.delegationDepth) || 0) > 0) return false
  if (typeof summary.title === 'string' && AUTOMATION_TITLE_SUFFIX.test(summary.title)) return false
  return true
}

/**
 * 从会话事件流中提取对话消息与标题。
 * @param {readonly any[]} events 按 seq 升序的 SessionEvent（可含首行 session 头）
 * @param {{ origin?: string }} [options]
 * @returns {{ messages: Array<{role:'user'|'assistant', text:string, time:number}>, title: string, lastTime: number, lastEventSeq: number, userCount:number, assistantCount:number }}
 */
export function extractConversation(events, options = {}) {
  const origin = options.origin
  const messages = []
  let title = ''
  let lastTime = 0
  let lastSeq = -1
  let userCount = 0
  let assistantCount = 0
  if (!Array.isArray(events)) return { messages, title, lastTime, lastEventSeq: lastSeq, userCount, assistantCount }
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (!Number.isFinite(ev.seq)) continue // 首行 session 头没有 seq
    if (ev.seq > lastSeq) lastSeq = ev.seq
    if (Number.isFinite(ev.time) && ev.time > lastTime) lastTime = ev.time
    if (ev.type === 'session/title') {
      const t = ev.data?.title
      if (typeof t === 'string' && t.trim()) title = t.trim()
      continue
    }
    if (ev.type === 'user/message') {
      if (!isConversationUserMessage(ev, origin)) continue
      const text = textOfBlocks(ev.data?.content)
      if (!text.trim()) continue
      messages.push({ role: 'user', text, time: Number.isFinite(ev.time) ? ev.time : 0 })
      userCount += 1
      continue
    }
    if (ev.type === 'assistant/message') {
      const text = textOfBlocks(ev.data?.message?.content)
      if (!text.trim()) continue
      messages.push({ role: 'assistant', text, time: Number.isFinite(ev.time) ? ev.time : 0 })
      assistantCount += 1
    }
  }
  return { messages, title, lastTime, lastEventSeq: lastSeq, userCount, assistantCount }
}

/** 没有标题事件时的兜底标题。 */
export function fallbackTitle(messages, sessionId) {
  const firstUser = Array.isArray(messages) ? messages.find(m => m.role === 'user' && m.text.trim()) : undefined
  if (firstUser) {
    const flat = firstUser.text.replace(/\s+/g, ' ').trim()
    if (flat) return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat
  }
  const short = String(sessionId || '').slice(-8)
  return short ? `未命名会话 ${short}` : '未命名会话'
}

/** 对话内容指纹：标题 + 每条消息的角色/时间/正文。 */
export function fingerprintOf(snapshot) {
  const h = crypto.createHash('sha256')
  h.update(String(snapshot.title ?? ''))
  h.update('\u0000')
  for (const m of snapshot.messages ?? []) {
    h.update(m.role === 'assistant' ? 'A' : 'U')
    h.update('\u0001')
    h.update(m.text)
    h.update('\u0002')
  }
  return h.digest('hex').slice(0, 32)
}

/**
 * 由本机会话事件构造云端快照（不含 token、system prompt、工具输出）。
 */
export function buildSnapshot({ id, header, events, archived, host, now = Date.now() }) {
  const origin = header?.origin
  // 只同步用户自己创建的主会话：子代理/派生会话与自动化任务一律不上传。
  if (origin && origin !== 'user') return null
  if (header?.parentSession || (Number(header?.delegationDepth) || 0) > 0) return null
  const conv = extractConversation(events, { origin })
  if (conv.messages.length === 0 || conv.userCount === 0) return null
  if (conv.messages.filter(m => m.role === 'user').every(m => isScheduleReminderText(m.text))) return null
  const title = (conv.title || fallbackTitle(conv.messages, id)).slice(0, 300)
  const createdAt = Number.isFinite(header?.createdAt) ? header.createdAt : (conv.messages[0]?.time || now)
  const updatedAt = conv.lastTime || createdAt
  const snapshot = {
    protocol: SYNC_PROTOCOL_VERSION,
    id: String(id),
    title,
    archived: archived === true,
    createdAt,
    updatedAt,
    messageCount: conv.messages.length,
    lastEventSeq: conv.lastEventSeq,
    origin: typeof origin === 'string' ? origin : undefined,
    sourceHost: host || undefined,
    messages: conv.messages,
  }
  snapshot.fp = fingerprintOf(snapshot)
  return snapshot
}

/** 归一化用户输入的云服务器地址。空串表示断开。 */
export function normalizeCloudUrl(input) {
  let raw = String(input ?? '').trim()
  if (!raw) return { ok: true, url: '' }
  if (raw.length > 500) return { ok: false, error: '地址过长' }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `http://${raw}`
  let u
  try { u = new URL(raw) } catch { return { ok: false, error: '地址格式不正确，示例：http://1.2.3.4:8787' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: '只支持 http:// 或 https:// 开头的地址' }
  if (!u.hostname) return { ok: false, error: '地址缺少主机名' }
  let pathname = u.pathname.replace(/\/+$/, '')
  if (pathname === '/') pathname = ''
  return { ok: true, url: `${u.protocol}//${u.host}${pathname}` }
}

/** 请求云服务器。返回 { ok, status, data, error, latencyMs }。 */
export async function cloudRequest(baseUrl, path, options = {}) {
  const { method = 'GET', token = '', body, timeoutMs = 15000 } = options
  const started = Date.now()
  const url = `${baseUrl}${path}`
  const headers = { Accept: 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  let payload
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs))
  try {
    const res = await fetch(url, { method, headers, body: payload, signal: controller.signal })
    const latencyMs = Date.now() - started
    const text = await res.text()
    let data
    try { data = text ? JSON.parse(text) : null } catch { data = undefined }
    if (!res.ok) {
      const reason = data?.error || `HTTP ${res.status}`
      return { ok: false, status: res.status, error: friendlyHttpError(res.status, reason), latencyMs }
    }
    if (data === undefined) return { ok: false, status: res.status, error: '云端返回的不是 JSON，请确认地址指向云同步服务', latencyMs }
    return { ok: true, status: res.status, data, latencyMs }
  } catch (error) {
    const latencyMs = Date.now() - started
    return { ok: false, status: 0, error: friendlyNetworkError(error, timeoutMs), latencyMs }
  } finally {
    clearTimeout(timer)
  }
}

export function friendlyHttpError(status, reason) {
  if (status === 401) return '访问令牌不正确，请检查令牌后重试'
  if (status === 403) return '云服务器拒绝了请求（403）'
  if (status === 404) return '云服务器上不存在该接口，请确认地址和端口指向「云同步会话」服务'
  if (status === 413) return '单次上传内容过大被云服务器拒绝（413）'
  return `云服务器返回错误：${String(reason).slice(0, 200)}`
}

export function friendlyNetworkError(error, timeoutMs = 15000) {
  const name = error?.name || ''
  const cause = error?.cause || error
  const code = cause?.code || error?.code || ''
  if (name === 'AbortError' || name === 'TimeoutError') return `连接超时（${Math.round(timeoutMs / 1000)} 秒内没有响应），请检查地址、端口和防火墙`
  if (code === 'ECONNREFUSED') return '连接被拒绝：云服务器地址和端口上没有服务在监听'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '找不到云服务器主机，请检查地址拼写和域名解析'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '网络不可达，请检查云服务器公网 IP 与网络连接'
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return '与云服务器的连接中断或超时'
  if (/CERT|TLS|SSL/i.test(String(code))) return 'HTTPS 证书校验失败，请检查证书或改用 http:// 地址'
  return `连接云服务器失败：${String(error?.message || error).slice(0, 160)}`
}

/**
 * 由云端的对话快照构造一个全新的本地会话种子事件（v4 格式）。
 * 结构对齐 DSH 官方会话导入器：每个用户提问开一个 turn；若已有 turn 内再出现用户消息，
 * 该用户消息作为新一轮提问（同 turn 仅在助手分段时递增 step）。
 * 返回可直接传给 sessionData.create(header, { seed }) 的 events（seq 从 0 连续）与 header 元数据。
 */
export function buildImportSeed(snapshot, options = {}) {
  const now = options.now ?? Date.now()
  const newId = () => options.newId ? options.newId() : crypto.randomUUID()
  // 0.4 的会话校验要求事件 time 与 header.createdAt 是非负安全整数；云端来的时间可能缺失或带小数。
  const normalizeTime = (value, fallback = 0) => {
    const number = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(number) || number < 0) return fallback
    return Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER)
  }
  const messages = Array.isArray(snapshot?.messages) ? snapshot.messages.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string') : []
  const events = []
  let time = 0
  const push = (type, data, extra = {}) => {
    const seq = events.length
    events.push({ type, data, seq, time, ...extra })
    return seq
  }
  // 把消息切成 turns：每条 user 开启新 turn；其后的 assistant 归入该 turn（多段 = 多 step）
  const turns = []
  for (const m of messages) {
    const at = Number.isFinite(m.time) && m.time > 0 ? normalizeTime(m.time, time) : time
    time = Math.max(time, at)
    if (m.role === 'user') {
      turns.push({ user: m, replies: [] })
    } else {
      if (turns.length === 0) turns.push({ user: undefined, replies: [] })
      turns[turns.length - 1].replies.push(m)
    }
  }
  let title = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
  let turnNo = 0
  for (const turn of turns) {
    turnNo += 1
    let step = 1
    push('turn/start', { turn: turnNo })
    push('step/start', { turn: turnNo, step })
    if (turnNo === 1) {
      // 空 system 头占住 surface 节点 0，恢复会话时真实系统提示才会替换它
      push('system/message', {
        turn: turnNo, step,
        message: { id: newId(), role: 'system', content: [], source: { kind: 'system-prompt' } },
      }, { surfaceOp: 'append' })
    }
    if (turn.user) {
      time = Math.max(time, normalizeTime(turn.user.time, time))
      push('user/message', {
        id: newId(), role: 'user', content: [{ type: 'text', text: turn.user.text }], source: { kind: 'user' },
      }, { surfaceOp: 'append' })
    }
    for (let i = 0; i < turn.replies.length; i++) {
      if (i > 0) {
        step += 1
        push('step/start', { turn: turnNo, step })
      }
      const reply = turn.replies[i]
      time = Math.max(time, normalizeTime(reply.time, time))
      push('assistant/message', {
        turn: turnNo, step,
        message: {
          id: newId(), role: 'assistant', content: [{ type: 'text', text: reply.text }],
          source: { kind: 'model', provider: 'cloud-sync', model: 'cloud-sync' },
        },
        stream: [],
      }, { surfaceOp: 'append' })
    }
    push('step/end', { turn: turnNo, step })
    push('turn/end', { turn: turnNo, reason: { kind: 'completed' } })
    if (turnNo === 1 && title) push('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  }
  const createdAt = events[0]?.time > 0 ? events[0].time : normalizeTime(now, 0)
  const header = {
    version: SESSION_FORMAT_VERSION,
    id: options.sessionId || `session-${newId()}`,
    createdAt,
    cwd: options.cwd,
    isSeeded: false,
  }
  return { header, events }
}

/** 云端快照入参校验（云服务器端使用）。 */
export function sanitizeIncomingSnapshot(body, id) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body must be a JSON object' }
  if (String(body.id ?? '') !== id) return { ok: false, error: 'id mismatch' }
  if (!Array.isArray(body.messages)) return { ok: false, error: 'messages must be an array' }
  if (body.messages.length > 50000) return { ok: false, error: 'too many messages' }
  const messages = []
  for (const m of body.messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.text !== 'string') return { ok: false, error: 'invalid message' }
    if (m.text.length > 4 * 1024 * 1024) return { ok: false, error: 'message too large' }
    messages.push({ role: m.role, text: m.text, time: Number.isFinite(m.time) ? m.time : 0 })
  }
  const num = v => Number.isFinite(v) ? v : 0
  const snap = {
    protocol: SYNC_PROTOCOL_VERSION,
    id,
    title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 300) : fallbackTitle(messages, id),
    archived: body.archived === true,
    createdAt: num(body.createdAt),
    updatedAt: num(body.updatedAt),
    messageCount: messages.length,
    lastEventSeq: num(body.lastEventSeq),
    origin: typeof body.origin === 'string' ? body.origin.slice(0, 40) : undefined,
    sourceHost: typeof body.sourceHost === 'string' ? body.sourceHost.slice(0, 120) : undefined,
    messages,
    fp: typeof body.fp === 'string' && body.fp ? body.fp.slice(0, 64) : fingerprintOf({ title: body.title || '', messages }),
  }
  return { ok: true, snapshot: snap }
}
