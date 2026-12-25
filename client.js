/**
 * 云同步会话 — 浏览器半边（DSH Web Client 插件）。
 *
 *  UI：
 *   1) `sidebar.panellist` 图标入口「云同步会话」：点开进入 `main` 主面板（不占用左下角设置区域）。
 *   2) 主面板「云同步会话」：云服务器地址输入 / 连接状态 / 访问令牌 / 本机名称、未归档·已归档·全部 三类云端会话列表、
 *      选中后右侧显示对话全文，「新建本地会话并继续」把云端对话导入成本机新会话继续聊。
 *   3) 主面板左侧还会内嵌一列「云服务器 & 云端会话」导航（输入地址、未归档/已归档列表、点选即看全文），
 *      在插件自己的页面里完成，不再占用侧边栏左下角。
 *  所有数据经 Host 插件 `/plugins/dsh-cloud-sync/api/*`（同源、仅 Host owner）读写。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-cloud-sync',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React

    const PANEL_ID = 'cloud-sync'
    const API = '/plugins/dsh-cloud-sync/api'
    // 样式在模块加载时注入一次（随 client.js 卸载一起移除）；不使用内联 <style>，避免每次渲染重建
    let styleEl = null
    function ensureStyle() {
      try {
        if (styleEl && styleEl.isConnected) return
        styleEl = document.createElement('style')
        styleEl.id = 'dsh-cloud-sync-style'
        styleEl.textContent = CSS
        document.head.appendChild(styleEl)
      } catch { /* 非浏览器环境忽略 */ }
    }
    function removeStyle() { try { styleEl?.remove(); styleEl = null } catch { /* ignore */ } }

    // ───────────────────────── 共享状态（侧边栏组件与主面板共用） ─────────────────────────
    const store = {
      state: {
        status: null,          // 来自 /api/status
        statusError: '',
        sessions: [],          // 云端索引列表
        sessionsLoading: false,
        sessionsError: '',
        sessionsLoadedAt: 0,
        tab: 'unarchived',     // unarchived | archived | all
        search: '',
        selectedId: '',
        selectedHost: '',
        collapsedHosts: {},
        detail: null,
        detailLoading: false,
        detailError: '',
        expanded: true,        // 侧边栏列表是否展开
        urlDraft: '',
        tokenDraft: '',
        deviceDraft: '',
        draftTouched: false,
        saving: false,
        testing: false,
        testResult: null,
        syncing: false,
        importingId: '',
        notice: '',
        noticeTone: 'info',
      },
      listeners: new Set(),
    }
    function setState(patch) {
      store.state = { ...store.state, ...(typeof patch === 'function' ? patch(store.state) : patch) }
      for (const l of store.listeners) { try { l() } catch { /* ignore */ } }
    }
    function useCloudState() {
      const [, force] = useState(0)
      useEffect(() => {
        const fn = () => force(v => v + 1)
        store.listeners.add(fn)
        return () => { store.listeners.delete(fn) }
      }, [])
      return store.state
    }
    let noticeTimer = null
    function notify(text, tone = 'info') {
      setState({ notice: text, noticeTone: tone })
      if (noticeTimer) clearTimeout(noticeTimer)
      noticeTimer = setTimeout(() => { noticeTimer = null; setState({ notice: '' }) }, 5000)
    }

    async function api(path, init) {
      let res
      try {
        res = await fetch(`${API}${path}`, { credentials: 'same-origin', ...(init ?? {}), headers: { Accept: 'application/json', ...(init?.headers ?? {}) } })
      } catch (error) {
        throw new Error(`无法连接本地 DSH 服务：${error?.message || error}`)
      }
      const text = await res.text()
      let payload = null
      try { payload = text ? JSON.parse(text) : null } catch { payload = { ok: false, error: text.slice(0, 300) } }
      if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`)
      return payload
    }

    async function refreshStatus() {
      try {
        const status = await api('/status')
        setState(prev => {
          const patch = { status, statusError: '' }
          if (!prev.draftTouched && !prev.saving) {
            patch.urlDraft = status.cloudUrl || ''
            patch.deviceDraft = status.deviceName || ''
          }
          return patch
        })
        return status
      } catch (error) {
        setState({ statusError: error?.message || String(error) })
        return null
      }
    }

    async function refreshSessions(force = false) {
      const status = store.state.status
      if (!status?.configured) { setState({ sessions: [], sessionsError: '' }); return }
      if (store.state.sessionsLoading && !force) return
      setState({ sessionsLoading: true })
      try {
        const data = await api('/cloud/sessions')
        setState({ sessions: Array.isArray(data.sessions) ? data.sessions : [], sessionsError: '', sessionsLoading: false, sessionsLoadedAt: Date.now() })
        // 选中的会话被云端删除了就清掉详情
        const sel = store.state.selectedId
        const selHost = store.state.selectedHost
        if (sel && !(data.sessions || []).some(s => s.id === sel && (!selHost || hostOf(s) === selHost))) setState({ selectedId: '', selectedHost: '', detail: null })
      } catch (error) {
        setState({ sessionsLoading: false, sessionsError: error?.message || String(error) })
      }
    }

    async function loadDetail(id, host) {
      if (!id) { setState({ detail: null, detailError: '' }); return }
      const hostName = host || '未知电脑'
      setState({ detailLoading: true, detailError: '' })
      try {
        const data = await api(`/cloud/session?id=${encodeURIComponent(id)}&host=${encodeURIComponent(hostName)}`)
        if (store.state.selectedId === id && store.state.selectedHost === hostName) setState({ detail: data.session, detailLoading: false })
        else setState({ detailLoading: false })
      } catch (error) {
        if (store.state.selectedId === id && store.state.selectedHost === hostName) setState({ detailLoading: false, detailError: error?.message || String(error), detail: null })
      }
    }

    async function saveConfig(extra = {}) {
      const st = store.state
      setState({ saving: true, testResult: null })
      try {
        const status = await api('/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cloudUrl: st.urlDraft,
            ...(st.tokenDraft !== '' ? { token: st.tokenDraft } : {}),
            deviceName: st.deviceDraft,
            ...extra,
          }),
        })
        setState(prev => ({
          status, saving: false, tokenDraft: '', draftTouched: false,
          urlDraft: status.cloudUrl || '', deviceDraft: status.deviceName || '',
          sessions: [], sessionsError: '', detail: null, selectedId: '', selectedHost: '', collapsedHosts: {}, testResult: null,
          sessionsLoadedAt: 0,
        }))
        if (status.configured) {
          notify('已保存云服务器地址，开始同步会话', 'success')
          setTimeout(() => { void refreshSessions(true); void refreshStatus() }, 400)
        } else {
          notify('已断开云服务器', 'info')
        }
        return status
      } catch (error) {
        setState({ saving: false })
        notify(`保存失败：${error?.message || error}`, 'error')
        return null
      }
    }

    async function testConnection() {
      const st = store.state
      setState({ testing: true, testResult: null })
      try {
        const result = await api('/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cloudUrl: st.urlDraft, token: st.tokenDraft }),
        })
        const tone = result.ok ? 'success' : 'error'
        const message = result.ok
          ? `连接成功（${result.kind === 'workbuddy' ? 'WorkBuddy 云服务' : '自建云同步服务'}，${result.latencyMs} ms）· 云端已有 ${result.cloud.total} 条会话（未归档 ${result.cloud.unarchived} / 已归档 ${result.cloud.archived}）`
          : `连接失败：${result.error}`
        setState({ testing: false, testResult: { ok: !!result.ok, message } })
        notify(message, tone)
      } catch (error) {
        setState({ testing: false, testResult: { ok: false, message: error?.message || String(error) } })
        notify(`测试失败：${error?.message || error}`, 'error')
      }
    }

    async function syncNow() {
      if (store.state.syncing) return
      setState({ syncing: true })
      try {
        const status = await api('/sync-now', { method: 'POST' })
        setState({ syncing: false, status })
        notify(status.sync?.lastError ? `同步遇到问题：${status.sync.lastError}` : `同步完成：云端共 ${status.sync?.cloudSummary?.total ?? 0} 条会话`, status.sync?.lastError ? 'error' : 'success')
        await refreshSessions(true)
      } catch (error) {
        setState({ syncing: false })
        notify(`同步失败：${error?.message || error}`, 'error')
      }
    }

    async function importAndOpen(id, host) {
      if (store.state.importingId) return
      setState({ importingId: id })
      try {
        const result = await api('/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cloudSessionId: id, sourceHost: host || store.state.selectedHost || undefined }),
        })
        setState({ importingId: '' })
        const place = result.workspaceTitle || host || '未知电脑'
        if (result.workspaceAttached === false) notify(`已新建本地会话「${result.title}」，但未能挂入工作区「${place}」`, 'error')
        else notify(`已新建本地会话「${result.title}」，并放入工作区「${place}」`, 'success')
        await refreshStatus()
        await refreshSessions(true)
        // 跳到新会话：先选主面板「对话」，再打开会话
        try { ctxRef?.get?.('layout')?.selectPanel?.('conversation') } catch { /* ignore */ }
        try { ctxRef?.get?.('uiWorkspace')?.openSession?.(result.sessionId) } catch { /* 导航失败不影响会话已创建 */ }
        try { ctxRef?.get?.('sessions')?.refresh?.() } catch { /* ignore */ }
        return result
      } catch (error) {
        setState({ importingId: '' })
        notify(`新建会话失败：${error?.message || error}`, 'error')
        return null
      }
    }

    // ctx 引用：apply 时赋值，供事件处理里可选调用宿主服务（uiWorkspace / layout）
    let ctxRef = null

    // ───────────────────────── 样式（仅使用宿主主题 token；带兜底值） ─────────────────────────
    const CSS = `
      .cs-scope { color: var(--dsw-alias-label-primary, inherit); font-size: 12.5px; line-height: 1.5; box-sizing: border-box; }
      .cs-scope * { box-sizing: border-box; }
      .cs-muted { color: var(--dsw-alias-label-secondary, inherit); opacity: .78; }
      .cs-input { width: 100%; min-width: 0; font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-primary, inherit);
        background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
        border-radius: 7px; padding: 6px 8px; outline: none; }
      .cs-input::placeholder { color: var(--dsw-alias-label-secondary, #888); opacity: .75; }
      .cs-input:focus { border-color: var(--dsw-alias-brand-primary, #2563eb); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 22%, transparent); }
      .cs-btn { font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary, inherit); cursor: pointer; white-space: nowrap;
        background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.10)); border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
        border-radius: 7px; padding: 5px 10px; display: inline-flex; align-items: center; gap: 5px; }
      .cs-btn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary, #888) 12%, transparent); }
      .cs-btn:disabled { opacity: .5; cursor: default; }
      /* 主按钮（保存并连接 / 立即同步 / 新建本地会话并继续）：固定用白字 + 深蓝底，浅色与深色主题下对比度都 ≥ 5:1。
         之前用的是 --dsw-alias-brand-primary，该 token 在深色主题下接近白色，导致白底白字看不见。 */
      .cs-btn.primary { color: #ffffff; background: #2563eb; border-color: #2563eb; font-weight: 600; }
      .cs-btn.primary:hover { background: #1d4ed8; border-color: #1d4ed8; color: #ffffff; }
      .cs-btn.primary:active { background: #1e40af; border-color: #1e40af; }
      .cs-btn.primary:disabled { opacity: .55; }
      .cs-btn.primary:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }
      .cs-btn.ghost { background: transparent; border-color: transparent; padding: 4px 6px; }
      .cs-btn.danger-text { color: var(--dsw-alias-state-error-primary, #dc2626); }
      .cs-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex: none; background: var(--dsw-alias-state-idle-primary, #9ca3af); }
      .cs-dot.online { background: var(--dsw-alias-state-success-primary, #16a34a); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 25%, transparent); }
      .cs-dot.offline { background: var(--dsw-alias-state-error-primary, #dc2626); }
      .cs-dot.syncing { background: var(--dsw-alias-state-warn-primary, #d97706); animation: cs-pulse 1s ease-in-out infinite; }
      @keyframes cs-pulse { 50% { opacity: .35; } }
      .cs-spin { display: inline-block; width: 11px; height: 11px; border: 1.6px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: cs-rot .7s linear infinite; }
      @keyframes cs-rot { to { transform: rotate(360deg); } }

      /* ── 主面板 ── */
      .cs-page { height: 100%; min-height: 0; overflow: hidden; display: flex; flex-direction: column; padding: 16px 20px 14px; color: var(--dsw-alias-label-primary, inherit); font-size: 13px; line-height: 1.55; gap: 10px; }
      .cs-page-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; flex: none; }
      .cs-page-title { font-size: 18px; font-weight: 650; display: flex; align-items: center; gap: 8px; }
      .cs-pill { font-size: 11px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3)); color: var(--dsw-alias-label-secondary, inherit); white-space: nowrap; }
      .cs-pill.ok { color: var(--dsw-alias-state-success-primary, #16a34a); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 45%, transparent); }
      .cs-pill.warn { color: var(--dsw-alias-state-warn-primary, #d97706); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 45%, transparent); }
      .cs-pill.err { color: var(--dsw-alias-state-error-primary, #dc2626); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 45%, transparent); }
      .cs-card { border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.22)); background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.05)); border-radius: 10px; padding: 12px 14px; }
      .cs-config { flex: none; display: flex; flex-direction: column; gap: 8px; }
      .cs-config-grid { display: grid; grid-template-columns: minmax(220px, 2.2fr) minmax(140px, 1fr) minmax(110px, .9fr); gap: 8px; }
      .cs-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
      .cs-field label { font-size: 11.5px; color: var(--dsw-alias-label-secondary, inherit); opacity: .8; }
      .cs-config-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .cs-status-line { font-size: 12px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .cs-banner { border-radius: 8px; padding: 7px 11px; font-size: 12.5px; flex: none; overflow-wrap: anywhere; }
      .cs-banner.error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 40%, transparent); }
      .cs-banner.success { background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 12%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 40%, transparent); }
      .cs-banner.info { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 10%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 35%, transparent); }
      .cs-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex: none; }
      .cs-toolbar .cs-input { width: 220px; padding: 5px 9px; }
      .cs-split { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 1fr); gap: 10px; }
      /* 会话列表对齐 DSH 左下角工作区/会话列表：扁平行、无卡片边框，选中仅铺浅灰底，子项相对电脑名缩进 */
      .cs-list { min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; padding: 0 2px 4px 0; }
      .cs-host { display: flex; flex-direction: column; gap: 1px; margin-bottom: 5px; }
      .cs-host-head { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto; align-items: center; column-gap: 6px; row-gap: 1px; width: 100%; min-width: 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; padding: 7px 6px 4px 3px; text-align: left; }
      .cs-host-head:hover { color: #1d4ed8; }
      .cs-host-arrow { grid-column: 1; grid-row: 1 / span 2; width: 12px; font-size: 10px; opacity: .7; transition: transform .12s ease; }
      .cs-host-arrow.collapsed { transform: rotate(-90deg); }
      .cs-host-name { grid-column: 2; grid-row: 1; font-size: 12.5px; font-weight: 650; min-width: 0; overflow-wrap: anywhere; color: #2563eb; }
      .cs-host-head:hover .cs-host-name { color: #1d4ed8; }
      .cs-host-head .cs-pill { grid-column: 3; grid-row: 1; justify-self: end; }
      .cs-host-count { grid-column: 2 / span 2; grid-row: 2; font-size: 10.5px; color: var(--dsw-alias-label-secondary, inherit); opacity: .68; white-space: normal; }
      .cs-host-list { display: flex; flex-direction: column; gap: 1px; padding-left: 16px; }
      .cs-item { text-align: left; font: inherit; color: inherit; cursor: pointer; width: 100%; border: 0; background: transparent; border-radius: 7px; padding: 6px 8px; display: flex; flex-direction: column; gap: 1px; min-width: 0; transition: background .12s ease; }
      .cs-item:hover { background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08)); }
      .cs-item.active { background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.15)); }
      .cs-item-top { display: flex; align-items: flex-start; gap: 8px; width: 100%; min-width: 0; }
      .cs-item .t { flex: 1 1 auto; min-width: 0; font-size: 13px; font-weight: 550; line-height: 1.45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cs-item .time { flex: none; margin-top: 2px; font-size: 10.5px; line-height: 1.35; color: var(--dsw-alias-label-secondary, inherit); opacity: .58; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .cs-item .m { font-size: 10.5px; color: var(--dsw-alias-label-secondary, inherit); opacity: .72; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
      .cs-item .s { font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      /* 「全部」/「已归档」里的归档会话整条文字压灰，与未归档会话一眼区分 */
      .cs-item.archived .t { color: var(--dsw-alias-label-secondary, inherit); opacity: .62; font-weight: 500; }
      .cs-item.archived .time, .cs-item.archived .m, .cs-item.archived .s { opacity: .5; }
      .cs-item.archived:hover .t, .cs-item.archived.active .t { opacity: .74; }
      .cs-reader { min-height: 0; overflow-y: auto; border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.22)); background: var(--dsw-alias-bg-base, transparent); border-radius: 10px; padding: 12px 14px 16px; display: flex; flex-direction: column; gap: 10px; }
      .cs-reader-head { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; flex: none; }
      .cs-reader-head .grow { flex: 1 1 220px; min-width: 0; }
      .cs-reader-title { font-size: 15px; font-weight: 650; overflow-wrap: anywhere; }
      .cs-reader-meta { font-size: 11.5px; color: var(--dsw-alias-label-secondary, inherit); opacity: .8; overflow-wrap: anywhere; }
      .cs-msg { display: flex; flex-direction: column; gap: 3px; max-width: 100%; }
      .cs-msg.user { align-items: flex-end; }
      .cs-msg.assistant { align-items: flex-start; }
      .cs-msg-head { font-size: 11px; color: var(--dsw-alias-label-secondary, inherit); opacity: .72; display: flex; gap: 8px; align-items: center; }
      .cs-bubble { max-width: 86%; padding: 8px 11px; border-radius: 10px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; line-height: 1.6; }
      .cs-msg.user .cs-bubble { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 15%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 30%, transparent); }
      .cs-msg.assistant .cs-bubble { background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.07)); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2)); }
      .cs-bubble pre { margin: 6px 0; padding: 8px 10px; border-radius: 7px; background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.14)); overflow-x: auto; font-size: 12px; line-height: 1.5; white-space: pre; }
      .cs-bubble code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
      .cs-empty { padding: 28px 12px; text-align: center; color: var(--dsw-alias-label-secondary, inherit); opacity: .72; font-size: 12.5px; display: flex; flex-direction: column; gap: 6px; align-items: center; }
      .cs-more { text-align: center; font-size: 11.5px; color: var(--dsw-alias-label-secondary, inherit); opacity: .75; padding: 4px; }
      @media (max-width: 980px) {
        .cs-split { grid-template-columns: 1fr; grid-template-rows: minmax(120px, 34%) minmax(0, 1fr); }
        .cs-config-grid { grid-template-columns: 1fr; }
      }
    `

    // ───────────────────────── 工具函数 ─────────────────────────
    function pad2(n) { return String(n).padStart(2, '0') }
    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      if (Number.isNaN(d.getTime())) return '—'
      const now = new Date()
      const sameYear = d.getFullYear() === now.getFullYear()
      const base = `${sameYear ? '' : `${d.getFullYear()}-`}${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
      return base
    }
    function fmtFullTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      if (Number.isNaN(d.getTime())) return '—'
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    function relTime(ms) {
      if (!ms) return ''
      const diff = Date.now() - ms
      if (diff < 0) return '刚刚'
      const m = Math.floor(diff / 60000)
      if (m < 1) return '刚刚'
      if (m < 60) return `${m} 分钟前`
      const hr = Math.floor(m / 60)
      if (hr < 24) return `${hr} 小时前`
      const d = Math.floor(hr / 24)
      if (d < 30) return `${d} 天前`
      return fmtTime(ms)
    }
    function syncTone(status) {
      if (!status) return 'offline'
      if (!status.configured) return 'idle'
      const phase = status.sync?.phase
      if (phase === 'online') return 'online'
      if (phase === 'offline') return 'offline'
      if (phase === 'syncing' || (status.sync?.pendingCount ?? 0) > 0) return 'syncing'
      return 'idle'
    }
    function syncLabel(status) {
      if (!status) return '读取状态中…'
      if (!status.configured) return '未连接'
      const phase = status.sync?.phase
      if (phase === 'syncing') return '正在同步…'
      if (phase === 'offline') return '连接失败'
      if (phase === 'online') return '已连接 · 实时同步中'
      if ((status.sync?.pendingCount ?? 0) > 0) return '正在同步…'
      return '已连接 · 等待同步'
    }
    function firstUserSnippet(session) {
      const m = (session?.messages ?? []).find(x => x.role === 'user')
      return m ? m.text.replace(/\s+/g, ' ').slice(0, 120) : ''
    }
    function hostOf(session) {
      const host = typeof session?.sourceHost === 'string' ? session.sourceHost.trim() : ''
      return host || '未知电脑'
    }
    function identityKey(session) { return `${hostOf(session)}\u0000${session.id}` }

    // ───────────────────────── 图标 ─────────────────────────
    function CloudGlyph({ size = 16 }) {
      return h('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M7.2 18.5h9.9a3.9 3.9 0 0 0 .65-7.74 5.9 5.9 0 0 0-11.3-1.4A4.6 4.6 0 0 0 7.2 18.5Z' }),
        h('path', { d: 'M12 15.6V9.8M12 9.8l-2.4 2.4M12 9.8l2.4 2.4' }),
      )
    }
    /** sidebar.panellist 图标入口（接收 { size, active }） */
    function PanelIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 16
      return h('span', { style: { display: 'inline-flex' } }, h(CloudGlyph, { size: edge }))
    }

    // ───────────────────────── 主面板 ─────────────────────────
    function MessageBubble({ message, index }) {
      const role = message.role === 'user' ? 'user' : 'assistant'
      const parts = useMemo(() => {
        const out = []
        const re = /```([^\n`]*)\n?([\s\S]*?)```/g
        let last = 0; let m
        while ((m = re.exec(message.text)) !== null) {
          if (m.index > last) out.push({ type: 'text', text: message.text.slice(last, m.index) })
          out.push({ type: 'code', lang: m[1].trim(), text: m[2] })
          last = m.index + m[0].length
        }
        if (last < message.text.length) out.push({ type: 'text', text: message.text.slice(last) })
        return out
      }, [message.text])
      return h('div', { className: `cs-msg ${role}` },
        h('div', { className: 'cs-msg-head' }, h('span', null, role === 'user' ? '用户' : '助手'), h('span', null, fmtTime(message.time))),
        h('div', { className: 'cs-bubble' }, parts.map((p, i) => p.type === 'code' ? h('pre', { key: i }, h('code', null, p.text)) : h('span', { key: i }, p.text))),
      )
    }

    function DetailView({ detail, loading, error, importing, onImport }) {
      if (loading && !detail) return h('div', { className: 'cs-reader' }, h('div', { className: 'cs-empty' }, h('span', { className: 'cs-spin' }), '正在读取云端对话内容…'))
      if (error) return h('div', { className: 'cs-reader' }, h('div', { className: 'cs-banner error' }, `读取对话失败：${error}`))
      if (!detail) return h('div', { className: 'cs-reader' }, h('div', { className: 'cs-empty' }, h(CloudGlyph, { size: 26 }), '从左侧选择一个云端会话查看完整对话', h('span', { style: { fontSize: '11.5px', opacity: .8 } }, '也可以在这里新建本地会话，继续云端的对话记录')))
      const messages = detail.messages || []
      const LIMIT = 400
      const shown = messages.length > LIMIT ? messages.slice(-LIMIT) : messages
      return h('div', { className: 'cs-reader', 'data-cloud-sync': 'reader' },
        h('div', { className: 'cs-reader-head' },
          h('div', { className: 'grow' },
            h('div', { className: 'cs-reader-title' }, detail.title || '未命名会话'),
            h('div', { className: 'cs-reader-meta' },
              `${detail.archived ? '已归档' : '未归档'} · ${messages.length} 条消息（用户 ${messages.filter(m => m.role === 'user').length} / 助手 ${messages.filter(m => m.role === 'assistant').length}）· 更新 ${fmtTime(detail.updatedAt)}`,
              ` · 来自 ${hostOf(detail)}`,
              ' · 新建后放入以上传电脑名命名的工作区',
              h('br'),
              `云端会话 ID：${detail.id}`,
            ),
          ),
          h('button', {
            type: 'button', className: 'cs-btn primary', disabled: !!importing,
            onClick: () => onImport(detail.id, hostOf(detail)), title: `在本地工作区「${hostOf(detail)}」中新建一个会话并继续；新对话会继续实时同步回云端`,
          }, importing ? h('span', { className: 'cs-spin' }) : null, importing ? '正在新建本地会话…' : '新建本地会话并继续'),
        ),
        messages.length === 0 ? h('div', { className: 'cs-empty' }, '这个会话没有可显示的对话正文') : null,
        messages.length > LIMIT ? h('div', { className: 'cs-more' }, `对话较长，这里显示最近 ${LIMIT} 条，共 ${messages.length} 条（新建本地会话时会导入全部 ${messages.length} 条）`) : null,
        ...shown.map((m, i) => h(MessageBubble, { key: `${messages.length - shown.length + i}`, message: m, index: messages.length - shown.length + i })),
      )
    }

    function Page() {
      const st = useCloudState()
      const status = st.status
      const configured = !!status?.configured
      const tone = syncTone(status)
      const tab = st.tab
      const counts = useMemo(() => {
        const u = st.sessions.filter(s => !s.archived).length
        const a = st.sessions.filter(s => s.archived).length
        return { unarchived: u, archived: a, all: u + a }
      }, [st.sessions])
      const filtered = useMemo(() => {
        const q = st.search.trim().toLowerCase()
        return st.sessions.filter(s => {
          if (tab === 'archived' && !s.archived) return false
          if (tab === 'unarchived' && s.archived) return false
          if (!q) return true
          return String(s.title || '').toLowerCase().includes(q) || String(s.id || '').toLowerCase().includes(q) || String(s.sourceHost || '').toLowerCase().includes(q)
        })
      }, [st.sessions, tab, st.search])
      const groups = useMemo(() => {
        const hosts = new Map()
        for (const s of st.sessions) {
          const host = hostOf(s)
          if (!hosts.has(host)) hosts.set(host, { host, sessions: [], total: 0, unarchived: 0, archived: 0 })
          const g = hosts.get(host)
          g.total += 1
          if (s.archived) g.archived += 1; else g.unarchived += 1
        }
        const matched = new Map()
        for (const s of filtered) {
          const host = hostOf(s)
          if (!matched.has(host)) matched.set(host, [])
          matched.get(host).push(s)
        }
        const currentHost = String(status?.deviceName || '').trim()
        return [...matched.entries()].map(([host, list]) => ({ ...hosts.get(host), sessions: list })).sort((a, b) => {
          if (a.host === currentHost && b.host !== currentHost) return -1
          if (b.host === currentHost && a.host !== currentHost) return 1
          return a.host.localeCompare(b.host)
        })
      }, [filtered, st.sessions, status?.deviceName])

      // 首次进入拉一次状态与会话
      useEffect(() => { void refreshStatus(); void refreshSessions(true) }, [])

      const select = (session) => { const host = hostOf(session); setState({ selectedId: session.id, selectedHost: host }); void loadDetail(session.id, host) }
      const doImport = async (id, host) => { await importAndOpen(id, host) }
      const toggleHost = (host) => setState(prev => ({ collapsedHosts: { ...prev.collapsedHosts, [host]: !prev.collapsedHosts[host] } }))
      const pending = status?.sync?.pendingCount ?? 0
      const summary = status?.sync?.cloudSummary ?? { total: 0, archived: 0, unarchived: 0 }
      const syncedCount = status?.syncedCount ?? 0
      const kindLabel = status?.kind === 'workbuddy' ? 'WorkBuddy 云服务' : status?.kind === 'server' ? '自建云同步服务' : ''

      return h('div', { className: 'cs-scope cs-page', 'data-cloud-sync': 'page' },
        h('div', { className: 'cs-page-head' },
          h('div', { className: 'cs-page-title' }, h(CloudGlyph, { size: 20 }), '云同步会话'),
          h('span', { className: `cs-pill ${tone === 'online' ? 'ok' : tone === 'offline' ? 'err' : tone === 'syncing' ? 'warn' : ''}` }, h('span', { className: `cs-dot ${tone === 'idle' ? '' : tone}`, style: { marginRight: 5, verticalAlign: 'middle' } }), syncLabel(status)),
          h('span', { style: { flex: 1 } }),
          kindLabel ? h('span', { className: 'cs-pill' }, kindLabel) : null,
          h('span', { className: 'cs-muted', style: { fontSize: '11.5px' } }, '本机 ' + (status?.deviceName || '—')),
        ),
        h('div', { className: 'cs-card cs-config' },
          h('div', { className: 'cs-config-grid' },
            h('div', { className: 'cs-field' },
              h('label', { htmlFor: 'cs-url' }, '云服务器地址（自建 sync 服务或 WorkBuddy 云服务站点都可以）'),
              h('input', { id: 'cs-url', className: 'cs-input', type: 'text', spellCheck: false, autoComplete: 'off', placeholder: 'https://xxx.app.workbuddy.host 或 http://服务器IP:8787', value: st.urlDraft, onChange: e => setState({ urlDraft: e.target.value, draftTouched: true, testResult: null }), onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); void saveConfig() } } }),
            ),
            h('div', { className: 'cs-field' },
              h('label', { htmlFor: 'cs-token' }, '访问令牌（仅自建服务设置了 CLOUD_SYNC_TOKEN 时需要；WorkBuddy 留空）'),
              h('input', { id: 'cs-token', className: 'cs-input', type: 'password', autoComplete: 'off', placeholder: status?.tokenSet ? '已设置，留空保持不变' : '可留空', value: st.tokenDraft, onChange: e => setState({ tokenDraft: e.target.value, draftTouched: true, testResult: null }) }),
            ),
            h('div', { className: 'cs-field' },
              h('label', { htmlFor: 'cs-device' }, '本机名称（显示在云端来源里）'),
              h('input', { id: 'cs-device', className: 'cs-input', type: 'text', maxLength: 80, placeholder: status?.deviceHost || '本机', value: st.deviceDraft, onChange: e => setState({ deviceDraft: e.target.value, draftTouched: true }) }),
            ),
          ),
          h('div', { className: 'cs-config-actions' },
            h('button', { type: 'button', className: 'cs-btn primary', disabled: st.saving, onClick: () => { void saveConfig() } }, st.saving ? h('span', { className: 'cs-spin' }) : null, configured ? '保存并同步' : '保存并连接'),
            h('button', { type: 'button', className: 'cs-btn', disabled: st.testing || !st.urlDraft.trim(), onClick: () => { void testConnection() } }, st.testing ? h('span', { className: 'cs-spin' }) : null, '测试连接'),
            h('button', { type: 'button', className: 'cs-btn', disabled: !configured || st.syncing || st.saving, onClick: () => { void syncNow() } }, st.syncing ? h('span', { className: 'cs-spin' }) : null, '立即同步'),
            h('button', { type: 'button', className: 'cs-btn', disabled: !configured, onClick: () => { void refreshSessions(true); void refreshStatus() } }, st.sessionsLoading ? h('span', { className: 'cs-spin' }) : null, '刷新云端列表'),
            configured ? h('button', { type: 'button', className: 'cs-btn', onClick: () => { setState({ urlDraft: '', draftTouched: true }); void saveConfig({ cloudUrl: '' }) }, title: '断开本机与云端的同步（云端数据保留）' }, '断开连接') : null,
          ),
          h('div', { className: 'cs-status-line' },
            h('span', { className: 'cs-muted' }, `云端：共 ${summary.total} 条（未归档 ${summary.unarchived} / 已归档 ${summary.archived}）`),
            h('span', { className: 'cs-muted' }, '·'),
            h('span', { className: 'cs-muted' }, `本机已同步 ${syncedCount} 条`),
            pending > 0 ? h('span', { className: 'cs-pill warn' }, `待同步 ${pending}`) : null,
            status?.sync?.lastSuccessAt ? h('span', { className: 'cs-muted' }, `· 最近成功 ${fmtFullTime(status.sync.lastSuccessAt)}${status.sync.latencyMs ? `（${status.sync.latencyMs} ms）` : ''}`) : null,
            status?.sync?.lastError ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary, #dc2626)' } }, `· ${status.sync.lastError}`) : null,
            st.statusError ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary, #dc2626)' } }, `· ${st.statusError}`) : null,
          ),
        ),
        st.notice ? h('div', { className: `cs-banner ${st.noticeTone === 'error' ? 'error' : st.noticeTone === 'success' ? 'success' : 'info'}`, role: 'status' }, st.notice) : null,
        st.testResult && !st.notice ? h('div', { className: `cs-banner ${st.testResult.ok ? 'success' : 'error'}` }, st.testResult.message) : null,
        h('div', { className: 'cs-toolbar' },
          h('button', { type: 'button', className: `cs-tab${tab === 'unarchived' ? ' active' : ''}`, onClick: () => setState({ tab: 'unarchived' }) }, '未归档', h('span', { className: 'n' }, String(counts.unarchived))),
          h('button', { type: 'button', className: `cs-tab${tab === 'archived' ? ' active' : ''}`, onClick: () => setState({ tab: 'archived' }) }, '已归档', h('span', { className: 'n' }, String(counts.archived))),
          h('button', { type: 'button', className: `cs-tab${tab === 'all' ? ' active' : ''}`, onClick: () => setState({ tab: 'all' }) }, '全部', h('span', { className: 'n' }, String(counts.all))),
          h('span', { style: { flex: 1 } }),
          h('input', { className: 'cs-input', type: 'search', placeholder: '搜索标题、会话 ID 或来源电脑', 'aria-label': '搜索云端会话', value: st.search, onChange: e => setState({ search: e.target.value }) }),
        ),
        !configured
          ? h('div', { className: 'cs-card', style: { flex: '1 1 auto', minHeight: 0, display: 'flex' } },
              h('div', { className: 'cs-empty', style: { margin: 'auto' } },
                h(CloudGlyph, { size: 34 }),
                h('div', { style: { fontSize: '14px', fontWeight: 600 } }, status ? '还没有连接云服务器' : '正在读取插件状态…'),
                h('div', null, '① 自建云服务器：在上面「云服务器地址」填 http://服务器IP:8787（有令牌一并填），点「保存并连接」。'),
                h('div', null, '② WorkBuddy 云服务：填发布站地址，例如 https://你的应用.app.workbuddy.host，令牌留空，点「保存并连接」。'),
                h('div', null, '连上后，本机会话会自动实时同步到云端；在「未归档 / 已归档」里点开任意云端会话，即可查看全文并「新建本地会话并继续」。'),
              ),
            )
          : h('div', { className: 'cs-split' },
              h('div', { className: 'cs-list', role: 'listbox', 'aria-label': '云服务器上已同步的会话' },
                st.sessionsError ? h('div', { className: 'cs-banner error' }, `读取云端列表失败：${st.sessionsError}`) : null,
                filtered.length === 0
                  ? h('div', { className: 'cs-empty' }, st.sessionsLoading ? [h('span', { key: 's', className: 'cs-spin' }), '正在读取云端会话…'] : st.sessions.length === 0 ? ['云端还没有会话', '本机的新对话会在产生后自动出现在这里'] : (st.search ? '没有匹配的会话' : (tab === 'archived' ? '暂无已归档会话' : '暂无未归档会话')))
                  : groups.map(group => {
                      const collapsed = !!st.collapsedHosts[group.host]
                      const isCurrent = group.host === String(status?.deviceName || '').trim()
                      return h('div', { key: group.host, className: 'cs-host', 'data-cloud-sync-host': group.host },
                        h('button', {
                          type: 'button', className: 'cs-host-head', 'aria-expanded': collapsed ? 'false' : 'true',
                          title: collapsed ? `展开 ${group.host} 的会话列表` : `收起 ${group.host} 的会话列表`,
                          onClick: () => toggleHost(group.host),
                        },
                          h('span', { className: `cs-host-arrow${collapsed ? ' collapsed' : ''}`, 'aria-hidden': 'true' }, '▼'),
                          h('span', { className: 'cs-host-name' }, group.host),
                          isCurrent ? h('span', { className: 'cs-pill ok' }, '本机') : null,
                          h('span', { className: 'cs-host-count' }, `${group.total} 条 · 未归档 ${group.unarchived} / 已归档 ${group.archived}`),
                        ),
                        collapsed ? null : h('div', { className: 'cs-host-list' },
                          group.sessions.map(s => {
                            const host = hostOf(s)
                            const active = st.selectedId === s.id && st.selectedHost === host
                            return h('button', {
                              key: identityKey(s), type: 'button', role: 'option', 'aria-selected': active ? 'true' : 'false',
                              className: `cs-item${s.archived ? ' archived' : ''}${active ? ' active' : ''}`, onClick: () => select(s),
                              'data-archived': s.archived ? 'true' : 'false',
                            },
                              h('span', { className: 'cs-item-top' },
                                h('span', { className: 't', title: s.title || '未命名会话' }, s.title || '未命名会话'),
                                h('span', { className: 'time', title: fmtFullTime(s.updatedAt) }, fmtTime(s.updatedAt)),
                              ),
                              h('span', { className: 'm' },
                                h('span', null, `${s.messageCount} 条`),
                                s.archived ? h('span', { className: 'cs-pill' }, '已归档') : null,
                                s.localExists ? h('span', { className: 'cs-pill' }, '本机已有') : null,
                                s.storageLayout === 'legacy' ? h('span', { className: 'cs-pill' }, '旧版存储') : null,
                              ),
                              firstUserSnippet(s) ? h('span', { className: 's' }, firstUserSnippet(s)) : null,
                            )
                          }),
                        ),
                      )
                    }),
              ),
              h(DetailView, { detail: st.detail, loading: st.detailLoading, error: st.detailError, importing: st.importingId === st.selectedId && !!st.importingId, onImport: doImport }),
            ),
      )
    }

    // ───────────────────────── 插件入口 ─────────────────────────
    function apply(ctx) {
      ctxRef = ctx
      ensureStyle()
      try { ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, Page)) } catch (error) { console.error('[dsh-cloud-sync] 主面板注册失败:', error) }
      // 侧边栏只在导航里放一个图标 + 名称；地址输入 / 未归档·已归档列表全部在插件主面板内，不占用左下角设置区
      try { ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 36, label: () => '云同步会话' }, PanelIcon)) } catch (error) { console.error('[dsh-cloud-sync] 侧边栏入口注册失败:', error) }
      // 侧边栏导航里的「云同步会话」行尾角标：显示云端会话数（未归档+已归档），不占额外行
      function PanelTrailing({ wide }) {
        const st = useCloudState()
        const s = st.status
        if (!s?.configured) return null
        const sum = s.sync?.cloudSummary || { total: 0 }
        const offline = s.sync?.phase === 'offline'
        const text = offline ? '离线' : String(sum.total ?? 0)
        return h('span', {
          title: offline ? '云服务器连接失败' : `云端已同步 ${sum.total ?? 0} 条会话（未归档 ${sum.unarchived ?? 0} / 已归档 ${sum.archived ?? 0}）`,
          style: { fontSize: '11px', lineHeight: 1.3, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            color: offline ? 'var(--dsw-alias-state-error-primary, #dc2626)' : (sum.total ?? 0) > 0 ? 'var(--dsw-alias-label-secondary, inherit)' : 'var(--dsw-alias-label-secondary, inherit)',
            opacity: offline ? 1 : 0.7 },
        }, wide === false ? (offline ? '!' : '') : text)
      }
      try { ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({ name: 'sidebar.panellist.trailing', id: PANEL_ID, order: 0 }, PanelTrailing)) } catch (error) { /* 角标可选 */ }

      // 轻量轮询：状态 3 秒、云端列表 4 秒、当前详情 4 秒（实时反映新同步上来的内容）
      let disposed = false
      const tick = async () => {
        if (disposed) return
        const status = await refreshStatus()
        if (disposed) return
        if (status?.configured) {
          await refreshSessions()
          const sel = store.state.selectedId
          if (sel && !store.state.detailLoading) {
            // 只在该会话的索引指纹变化时重读全文，避免无谓传输
            const selHost = store.state.selectedHost
            const idx = store.state.sessions.find(s => s.id === sel && (!selHost || hostOf(s) === selHost))
            const cur = store.state.detail
            if (idx && (!cur || cur.fp !== idx.fp || hostOf(cur) !== hostOf(idx))) void loadDetail(sel, hostOf(idx))
          }
        }
      }
      const timer = setInterval(() => { void tick() }, 3500)
      try { ctx.effect?.(() => () => { disposed = true; clearInterval(timer); removeStyle() }) } catch { /* ignore */ }
      void tick()
    }

    exports.apply = apply
    exports.inject = ['slots']
    exports.name = 'dsh-cloud-sync'
    return module.exports
  },
})
