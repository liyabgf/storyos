import React from 'react'
import CSS from './styles.css'
import THEME from './theme.css'
import icon from '../../icon.svg'
import { api, uid, downloadExport, base64FromBuffer, storageGet, storageSet } from './api.ts'
import { useState, useEffect, useRef, useCallback, useMemo } from './ui.tsx'
import { Icon, Dialog, LegacyPortal, LegacySheet, Spinner, bindingOfHealth, bindingReady, bindingMatches, msgCarryAllowed, carriedKey } from './r49/common.tsx'
import { Workspace } from './r49/Workspace.tsx'
import { ChatPanel } from './r49/ChatPanel.tsx'
import { WorldPanel } from './r49/WorldPanel.tsx'
import { ComparePanel } from './r49/ComparePanel.tsx'
import { LibraryPanel } from './r49/LibraryPanel.tsx'
import { FontDialog, ExportDialog, ImportDialog, HistoryDialog, HelpDialog, RenameDialog } from './r49/Dialogs.tsx'
import { ModelSettings } from './ModelSettings.tsx'
import { ComputePanel } from './ComputePanel.tsx'
import { Trials } from './Trials.tsx'
import { Archive } from './Archive.tsx'
import { Mandates } from './Mandates.tsx'

export const EMPTY_PENDING: any = { selection: null, includeCurrent: true, carriedExcerpts: [], pausedCarriedExcerpts: [], entityRefs: [], relationRefs: [], trialId: null, trialLabel: null, attachmentIds: [] }
const DEFAULT_WORLD: any = { view: 'overview', selectedId: null, filter: 'all', pan: { x: 0, y: 0 }, zoom: 1, positions: {}, undoStack: [], localExpanded: false }
function clone<T>(v: T): T { return JSON.parse(JSON.stringify(v)) }

function Root({ ctx, standalone = false }: any) {
  const [bootTick, setBootTick] = useState(0)
  const [loading, setLoading] = useState(true); const [fatal, setFatal] = useState(''); const [exited, setExited] = useState(false); const [busy, setBusy] = useState('')
  const [health, setHealth] = useState<any>(null); const [works, setWorks] = useState<any[]>([])
  const [workId, setWorkId] = useState<string | null>(null); const workIdRef = useRef<string | null>(null); const loadSeq = useRef(0)
  const [snapshot, setSnapshot] = useState<any>(null); const snapshotRef = useRef<any>(null)
  const [view, setViewState] = useState<'desk' | 'world' | 'library' | 'compare'>('desk'); const viewRef = useRef(view)
  const [drafts, setDrafts] = useState<Record<string, any>>({}); const draftsRef = useRef<Record<string, any>>({}); const saveTimers = useRef<Record<string, any>>({}); const draftTimers = useRef<Record<string, any>>({})
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null); const activeChapterRef = useRef<string | null>(null)
  const [activeParagraphId, setActiveParagraphId] = useState<string | null>(null); const activeParagraphIdRef = useRef<string | null>(null)
  const [editorSelection, setEditorSelectionState] = useState<any>(null); const editorSelectionRef = useRef<any>(null)
  const [focusRequest, setFocusRequest] = useState<any>(null); const [scrollResetTick, setScrollResetTick] = useState(0); const [fromWorld, setFromWorld] = useState(false)
  const [toasts, setToasts] = useState<any[]>([]); const toastSeq = useRef(0)
  const toast = useCallback((message: string, type = 'info') => { const id = ++toastSeq.current; setToasts((prev: any[]) => [...prev.slice(-1), { id, message, type }]); window.setTimeout(() => setToasts((prev: any[]) => prev.filter((t: any) => t.id !== id)), type === 'error' ? 7000 : 3600) }, [])
  const [draftSaveError, setDraftSaveError] = useState(''); const [draftSaving, setDraftSaving] = useState(0); const [exiting, setExiting] = useState(false); const [exitError, setExitError] = useState('')

  // ── 界面偏好（作者主动选择） ──
  const initUi = useRef<any>(typeof window !== 'undefined' ? storageGet('storyos49:ui', {}) : {})
  const [navPref, setNavPref] = useState<boolean | null>(initUi.current.navPref ?? null); const navPrefRef = useRef(navPref)
  const [chatPref, setChatPref] = useState<boolean | null>(initUi.current.chatPref ?? null); const chatPrefRef = useRef(chatPref)
  const [fontSize, setFontSizeState] = useState<number>(Number(initUi.current.font) || 19)
  const [width, setWidth] = useState<number>(typeof window !== 'undefined' ? window.innerWidth : 1440)
  const rootRef = useRef<any>(null)
  const saveUi = (patch: any) => { const cur = storageGet('storyos49:ui', {}); storageSet('storyos49:ui', { ...cur, ...patch }) }
  useEffect(() => { const el = rootRef.current; const apply = () => { const w = el ? el.getBoundingClientRect().width : window.innerWidth; if (w > 0) setWidth(w) }; apply(); let ro: any = null; if (typeof ResizeObserver !== 'undefined' && el) { ro = new ResizeObserver(apply); ro.observe(el) } window.addEventListener('resize', apply); return () => { if (ro) ro.disconnect(); window.removeEventListener('resize', apply) } }, [])
  const isNarrow = width < 1100; const isSmall = width <= 860
  const [navOverlayOpen, setNavOverlayOpen] = useState(false); useEffect(() => { if (!isNarrow) setNavOverlayOpen(false) }, [isNarrow])
  const navDocked = !isNarrow && navPref !== false; const navMode = isNarrow ? (navOverlayOpen ? 'overlay' : 'hidden') : (navDocked ? 'dock' : 'hidden'); const navAttr = navMode === 'dock' ? 'dock' : navMode === 'overlay' ? 'show' : 'hide'
  const [chatWide, setChatWideState] = useState(false)
  // 自动收起只隐藏当前对话、不改作者保存的 chatPref；统一由 isSmall（实测 root 宽度 ≤860）决定对话是否作为覆盖层。
  const [chatAutoHidden, setChatAutoHidden] = useState(false)
  const chatOverlay = isSmall && !chatWide
  const chatOpen = chatWide ? true : (!chatAutoHidden && (chatPref === null || chatPref === undefined ? !isSmall : !!chatPref))
  const chatOpenRef = useRef(chatOpen); chatOpenRef.current = chatOpen; const chatWideRef = useRef(chatWide); chatWideRef.current = chatWide; const isSmallRef = useRef(isSmall); isSmallRef.current = isSmall; const isNarrowRef = useRef(isNarrow); isNarrowRef.current = isNarrow
  const autoHideChat = () => { if (!chatOpenRef.current) return; setChatAutoHidden(true) }
  const toggleNav = () => { if (isNarrow) { setNavOverlayOpen((v: boolean) => !v); return } const nextPref = !(navPref === null ? true : navPref); navPrefRef.current = nextPref; setNavPref(nextPref); saveUi({ navPref: nextPref }) }
  const setChatOpen = (v: boolean) => { if (v) setChatAutoHidden(false); chatPrefRef.current = v; setChatPref(v); saveUi({ chatPref: v }); if (v) { if (!chatOpenRef.current) setChatFocusTick((x: number) => x + 1) } else { setChatWideState(false) } }
  const openChat = () => { if (!chatOpenRef.current) setChatOpen(true); else setChatAutoHidden(false); if (chatWideRef.current) setChatWideState(false) }
  const closeChat = () => { setChatOpen(false) }
  const toggleChat = () => { if (chatOpenRef.current) setChatOpen(false); else setChatOpen(true) }
  const setChatWide = (v: boolean) => { if (v) { setChatAutoHidden(false); setChatWideState(true); if (!chatOpenRef.current) setChatOpen(true) } else setChatWideState(false) }
  const [chatFocusTick, setChatFocusTick] = useState(0); const bumpChatFocus = () => setChatFocusTick((x: number) => x + 1)
  const [fontSizeState, _setFontSize] = [fontSize, setFontSizeState]; const setFontSize = (n: number) => { setFontSizeState(n); saveUi({ font: n }) }
  const [dialog, setDialog] = useState<any>(null); const openDialog = (name: string, payload?: any) => { setMoreOpen(false); setDialog({ name, payload }) }; const closeDialog = () => setDialog(null)
  const [legacySheet, setLegacySheet] = useState<any>(null); const openTrials = (payload: any) => setLegacySheet({ kind: 'trials', payload: payload || {} }); const openLegacy = (kind: string) => setLegacySheet({ kind })
  const [moreOpen, setMoreOpen] = useState(false); const moreRef = useRef<any>(null)
  useEffect(() => { if (!moreOpen) return; const onDown = (e: any) => { if (moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false) }; window.addEventListener('mousedown', onDown); return () => window.removeEventListener('mousedown', onDown) }, [moreOpen])

  // ── 作品 / 编辑器 ──
  const setSnap = (snap: any) => { snapshotRef.current = snap; setSnapshot(snap) }
  const findPara = (pid: string): { p: any, c: any } | null => { const snap = snapshotRef.current; if (!snap) return null; for (const c of snap.chapters || []) { const p = (c.paragraphs || []).find((x: any) => x.id === pid); if (p) return { p, c } } return null }
  const setDraftEntry = (pid: string, entry: any) => { const next = { ...draftsRef.current }; if (entry === null) delete next[pid]; else next[pid] = entry; draftsRef.current = next; setDrafts(next) }
  const pendingTimersClear = (pid: string) => { if (saveTimers.current[pid]) { clearTimeout(saveTimers.current[pid]); delete saveTimers.current[pid] } }
  const paragraphWrites = useRef(new Map<string, Promise<boolean>>())
  const saveParagraphNow = (pid: string, reason = 'manual'): Promise<boolean> => {
    const ongoing = paragraphWrites.current.get(pid)
    if (ongoing) return ongoing
    const task = writeParagraph(pid, reason).finally(() => paragraphWrites.current.delete(pid))
    paragraphWrites.current.set(pid, task)
    return task
  }
  const writeParagraph = async (pid: string, reason = 'manual'): Promise<boolean> => { const d = draftsRef.current[pid]; if (!d) return true; const wid = workIdRef.current; if (!wid) return false; const fp = findPara(pid); if (!fp) { setDraftEntry(pid, { ...d, error: '段落已变化，请先保留手改文字' }); return false } if (d.saving) { return false } pendingTimersClear(pid); if (d.text === fp.p.text) { setDraftEntry(pid, null); if (draftTimers.current[pid]) { clearTimeout(draftTimers.current[pid]); delete draftTimers.current[pid] } try { await api('/works/' + wid + '/drafts/' + pid, { method: 'DELETE' }) } catch {} return true }
    setDraftEntry(pid, { ...d, saving: true, error: undefined })
    try {
      const res = await api('/works/' + wid + '/paragraphs/' + pid, { method: 'PATCH', body: { text: d.text, expectedVersion: d.baseVersion, opId: uid('op_ui') } })
      const snap = snapshotRef.current
      if (snap && workIdRef.current === wid) { const oldLen = Array.from(String(fp.p.text)).length; let cur = fp.p.text; const newLen = Array.from(String(res?.text ?? d.text)).length; const chapters = (snap.chapters || []).map((c: any) => ({ ...c, paragraphs: (c.paragraphs || []).map((p: any) => { if (p.id !== pid) return p; cur = p.text; return { ...p, text: String(res?.text ?? d.text), version: res?.version ?? p.version } }) })); const next = { ...snap, chapters, stats: { ...(snap.stats || {}), characters: Math.max(0, Number(snap.stats?.characters || 0) - Array.from(String(cur)).length + newLen) } }; snapshotRef.current = next; setSnapshot(next) }
      if (res?.opId) pushOpTo(wid, { opId: res.opId, label: '保存正文' })
      const latest = draftsRef.current[pid]
      if (latest && latest.text === d.text) { if (draftTimers.current[pid]) { clearTimeout(draftTimers.current[pid]); delete draftTimers.current[pid] } setDraftEntry(pid, null) } else if (latest) { setDraftEntry(pid, { ...latest, baseVersion: res?.version ?? d.baseVersion, baseText: res?.text ?? d.text, saving: false, error: undefined }); scheduleSave(pid, 600); scheduleServerDraft(pid, { ...latest, baseVersion: res?.version, baseText: res?.text }) }
      return true
    } catch (e: any) {
      const latest = draftsRef.current[pid] || d
      const friendly = e.code === 'STALE' ? '原文已在别处变化，本次未覆盖；你的输入仍在草稿里' : e.code === 'LOCKED' ? '该段落已锁定，改动未写入；可先复制再移除' : (e.message || '保存失败')
      setDraftEntry(pid, { ...latest, saving: false, error: friendly })
      if (e.code === 'STALE' || e.code === 'LOCKED') toast(friendly, 'error')
      return false
    } }
  const scheduleSave = (pid: string, delay = 900) => { if (saveTimers.current[pid]) clearTimeout(saveTimers.current[pid]); saveTimers.current[pid] = setTimeout(() => { delete saveTimers.current[pid]; void saveParagraphNow(pid, 'debounce') }, delay) }
  const scheduleServerDraft = (pid: string, entry: any) => { if (draftTimers.current[pid]) clearTimeout(draftTimers.current[pid]); draftTimers.current[pid] = setTimeout(async () => { delete draftTimers.current[pid]; const e = draftsRef.current[pid]; const wid = workIdRef.current; if (!e || !wid) return; try { const r = await api('/works/' + wid + '/drafts/' + pid, { method: 'POST', body: { text: e.text, baseVersion: e.baseVersion, baseText: e.baseText, ...(e.token ? { draftToken: e.token } : {}) } }); const cur = draftsRef.current[pid]; if (cur && cur.text === e.text && r?.draftToken) setDraftEntry(pid, { ...cur, token: r.draftToken }) } catch { /* 临时草稿镜像失败不阻塞正式保存；下次输入或失焦重试 */ } }, 350) }
  const editParagraph = (pid: string, text: string, defer = false) => { const fp = findPara(pid); if (!fp) return; const cur = draftsRef.current[pid]; const base = cur || { text: fp.p.text, baseVersion: fp.p.version, baseText: fp.p.text }; if (text === fp.p.text && !base.saving) { pendingTimersClear(pid); if (draftTimers.current[pid]) { clearTimeout(draftTimers.current[pid]); delete draftTimers.current[pid] } setDraftEntry(pid, null); const wid = workIdRef.current; if (wid) void api('/works/' + wid + '/drafts/' + pid, { method: 'DELETE' }).catch(() => {}) ; return } const entry = { ...base, text, error: undefined }; setDraftEntry(pid, entry); scheduleServerDraft(pid, entry); if (defer) { pendingTimersClear(pid) } else scheduleSave(pid, 900) }
  const retryAllSaves = () => { for (const pid of Object.keys(draftsRef.current)) { const d = draftsRef.current[pid]; if (d?.error) { setDraftEntry(pid, { ...d, error: undefined }); void saveParagraphNow(pid, 'retry') } } }
  const flushAll = async () => {
    for (const pid of Object.keys(draftsRef.current)) {
      while (draftsRef.current[pid]) {
        if (!await saveParagraphNow(pid, 'flush')) return false
      }
    }
    return Object.keys(draftsRef.current).length === 0
  }
  const canLeaveWork = async () => {
    if (await flushAll()) {
      try {await flushAllDrafts();return true} catch(e:any) {toast(e.message,'error');return false}
    }
    toast('正文还没存好，已留在当前作品。请重试保存。', 'error')
    return false
  }
  const flushAllRef = useRef<any>(null); flushAllRef.current = flushAll
  const applyExternalSnapshot = (snap: any) => { const next = { ...draftsRef.current }; let changed = false; for (const pid of Object.keys(next)) { const p = (snap.chapters || []).flatMap((c: any) => c.paragraphs || []).find((x: any) => x.id === pid); if (p && p.text === next[pid].text && !next[pid].saving) { if (saveTimers.current[pid]) { clearTimeout(saveTimers.current[pid]); delete saveTimers.current[pid] } if (draftTimers.current[pid]) { clearTimeout(draftTimers.current[pid]); delete draftTimers.current[pid] } delete next[pid]; changed = true } } if (changed) { draftsRef.current = next; setDrafts(next) } snapshotRef.current = snap; setSnapshot(snap); const chs = snap.chapters || []; if (!chs.some((c: any) => c.id === activeChapterRef.current)) { const id = chs[0]?.id || null; activeChapterRef.current = id; setActiveChapterId(id) } const ch = chs.find((c: any) => c.id === activeChapterRef.current); if (!(ch?.paragraphs || []).some((p: any) => p.id === activeParagraphIdRef.current)) { const pid = ch?.paragraphs?.[0]?.id || null; activeParagraphIdRef.current = pid; setActiveParagraphId(pid) } }
  const refreshSnapshot = async (id = workIdRef.current, opts: any = {}) => { if (!id) return null; try { const snap = await api('/works/' + id); if (workIdRef.current === id) applyExternalSnapshot(snap); return snap } catch (e: any) { if (!opts.silent) toast('读取作品失败：' + e.message, 'error'); return null } }

  // ── 操作栈 / 撤销 ──
  const [opsByWork, setOpsByWork] = useState<Record<string, any[]>>(() => typeof window !== 'undefined' ? storageGet('storyos49:ops', {}) : {})
  const pushOpTo = (wid: string, op: any) => { if (!wid || !op || !op.opId) return; setOpsByWork((prev: any) => { const list = (prev[wid] || []).filter((x: any) => x.opId !== op.opId); const next = { ...prev, [wid]: [...list, op].slice(-30) }; storageSet('storyos49:ops', next); return next }) }
  const pushOp = (opId: string, groupId?: string, label?: string) => { if (workIdRef.current) pushOpTo(workIdRef.current, { opId, groupId: groupId || undefined, label: label || '上一操作', at: Date.now() }) }
  const ops = workId ? (opsByWork[workId] || []) : []; const undoCount = ops.length; const undoLabel = ops.length ? (ops[ops.length - 1].label || '上一操作') : ''
  const undoLast = async () => { const wid = workIdRef.current; if (!wid) return; const list = opsByWork[wid] || []; if (!list.length) { toast('暂无可撤销的操作', 'info'); return } const last = list[list.length - 1]; if (!await canLeaveWork()) return; setBusy('undo'); try { const r = last.groupId ? await api('/works/' + wid + '/groups/' + encodeURIComponent(last.groupId) + '/undo', { method: 'POST', body: { opId: uid('op_ui') } }) : await api('/works/' + wid + '/operations/' + encodeURIComponent(last.opId) + '/undo', { method: 'POST', body: { opId: uid('op_ui') } }); setOpsByWork((prev: any) => { const next = { ...prev, [wid]: (prev[wid] || []).filter((x: any) => x.opId !== last.opId) }; storageSet('storyos49:ops', next); return next }); void refreshPendingActions(wid); void refreshPlans(wid); toast(r?.conflicts?.length ? '已撤销可回退部分，' + r.conflicts.length + ' 处冲突保留未动' : (last.groupId ? '已撤销这组写入（' + (r?.undoneOpIds?.length || 1) + ' 项）' : '已撤销' + last.label), 'info'); await refreshSnapshot(wid, { silent: true }); await refreshBatches(wid, true) } catch (e: any) { toast('撤销失败：' + e.message, 'error') } finally { setBusy('') } }

  // ── 选中段落与焦点 / 光标 ──
  const cursorTimer = useRef<any>(null); const lastCursor = useRef<any>(null)
  const persistCursorNow = async (wid: string, ch: string | null, pid: string | null, off: number) => { if (!wid || !ch || !pid) return; try { await api('/works/' + wid + '/cursor', { method: 'POST', body: { chapterId: ch, paragraphId: pid, cursorOffset: Math.max(0, off || 0) } }) } catch (e: any) { toast('光标位置未记住：' + e.message, 'error') } }
  const persistCursor = (ch: string | null, pid: string | null, off: number, immediate = false) => { const wid = workIdRef.current; if (!wid || !ch || !pid) return; lastCursor.current = { wid, ch, pid, off: Math.max(0, off || 0) }; if (cursorTimer.current) clearTimeout(cursorTimer.current); if (immediate) { void persistCursorNow(wid, ch, pid, off) ; return } cursorTimer.current = setTimeout(() => { cursorTimer.current = null; const c = lastCursor.current; if (c) void persistCursorNow(c.wid, c.ch, c.pid, c.off) }, 650) }
  const focusParagraph = (pid: string, offset: number) => { const fp = findPara(pid); if (!fp) return; if (activeParagraphIdRef.current !== pid) { activeParagraphIdRef.current = pid; setActiveParagraphId(pid) } if (activeChapterRef.current !== fp.c.id) { activeChapterRef.current = fp.c.id; setActiveChapterId(fp.c.id) } persistCursor(fp.c.id, pid, offset) }
  const requestFocus = (pid: string, offset: number | null = null) => { const fp = findPara(pid); if (!fp) return; activeChapterRef.current = fp.c.id; setActiveChapterId(fp.c.id); activeParagraphIdRef.current = pid; setActiveParagraphId(pid); setFocusRequest({ paragraphId: pid, offset: offset ?? null, tick: Date.now() }) }
  const focusFirstParagraph = async () => { const snap = snapshotRef.current; const cid = activeChapterRef.current; const ch = (snap?.chapters || []).find((c: any) => c.id === cid); if (!ch) return; let pid = ch.paragraphs?.[0]?.id; if (!pid) { try { await flushAll(); const r = await api('/works/' + workIdRef.current + '/chapters/' + cid + '/paragraphs', { method: 'POST', body: { opId: uid('op_ui') } }); if (r?.opId) pushOp(r.opId, undefined, '新增段落'); await refreshSnapshot(workIdRef.current, { silent: true }); pid = r.paragraphId } catch (e: any) { toast('新建段落失败：' + e.message, 'error'); return } } if (pid) requestFocus(pid, 0) }
  const selectChapter = async (cid: string) => { const snap = snapshotRef.current; if (!snap) return; const ch = (snap.chapters || []).find((c: any) => c.id === cid); if (!ch) return; await flushAll(); setActiveChapterId(cid); activeChapterRef.current = cid; const pid = ch.paragraphs?.[0]?.id || null; setActiveParagraphId(pid); activeParagraphIdRef.current = pid; setEditorSelection(null); setFromWorld(false); setScrollResetTick((x: number) => x + 1); if (isNarrowRef.current) setNavOverlayOpen(false); persistCursor(cid, pid, 0, true); if (viewRef.current !== 'desk') { viewRef.current = 'desk'; setViewState('desk') } }
  const setEditorSelection = (sel: any) => { editorSelectionRef.current = sel; setEditorSelectionState(sel); if (sel && sel.text) { const key = activeConvIdRef.current || ('work:' + workIdRef.current); updatePendingFor(key, { selection: { paragraphId: sel.paragraphId, start: sel.start, end: sel.end, text: sel.text, paragraphVersion: sel.paragraphVersion } }) } }
  const saveSelectionAsIdea = async () => { const sel = editorSelectionRef.current; if (!sel || !sel.text || !workIdRef.current) { toast('先在正文里选中一句', 'info'); return } try { const r = await api('/works/' + workIdRef.current + '/favorites', { method: 'POST', body: { text: sel.text, sourceParagraphId: sel.paragraphId, note: '留作想法', opId: uid('op_ui') } }); if (r?.opId) pushOp(r.opId, undefined, '收藏好句'); toast('已留在资料 · 好句收藏'); setLibraryTick((x: number) => x + 1) } catch (e: any) { toast('留作想法失败：' + e.message, 'error') } }
  const openChatWithSelection = () => { openChat(); bumpChatFocus(); const sel = editorSelectionRef.current; if (sel?.text) toast('选区已带入待发；在对话里写下你想怎么用它') }

  // ── 对话 / 草稿 / 待发引用 ──
  const [conversations, setConversations] = useState<any[]>([]); const conversationsRef = useRef<any[]>([]); conversationsRef.current = conversations
  const [activeConvId, setActiveConvIdState] = useState<string | null>(null); const activeConvIdRef = useRef<string | null>(null)
  const [chatDrafts, setChatDrafts] = useState<Record<string, string>>({}); const chatDraftsRef = useRef<Record<string, string>>({})
  // R49 复核：每个草稿 key 一条串行写队列；latest 永远保留作者最新输入，只有服务器确认写入成功才推进 saved。旧请求不会晚到覆盖新值；失败保持 dirty，重试只发最新值。
  type DraftQ = { latest: string; saved: string; timer: any; running: boolean; promise: Promise<void> | null; error: string }
  const savedAt = useRef<Record<string, string | null>>({})
  const draftQueues = useRef<Record<string, DraftQ>>({})
  const draftQ = (key: string): DraftQ => { let q = draftQueues.current[key]; if (!q) { const init = chatDraftsRef.current[key] || ''; q = { latest: init, saved: init, timer: null, running: false, promise: null, error: '' }; draftQueues.current[key] = q } return q }
  const getDraft = (key: string) => chatDraftsRef.current[key] || ''
  const runDraftQueue = (key: string): Promise<void> => {
    const q = draftQ(key); if (q.running && q.promise) return q.promise
    q.running = true; setDraftSaving((n: number) => n + 1)
    const p = (async () => {
      try {
        while (true) {
          const value = q.latest; if (value === q.saved) break
          try {
            const res: any = await api('/chat/drafts', { method: 'POST', body: { key, value, expectedAt: savedAt.current[key] ?? null } })
            savedAt.current[key] = res.updatedAt ?? null
            if (res && typeof res === 'object' && res.saved === false && value !== '') throw new Error('服务端没有确认保存这份草稿')
            // 后端完整保存并返回 { saved:true, length }；长度不一致时绝不推进 saved、绝不假报已保存，保留 dirty 与原稿以便重试/退出拦截。
            if (res && typeof res === 'object' && Object.prototype.hasOwnProperty.call(res, 'length') && res.length !== undefined) {
              const got = Number(res.length), want = value.length
              if (!Number.isFinite(got) || got !== want) throw new Error('草稿保存不完整：服务端只确认 ' + (Number.isFinite(got) ? got.toLocaleString('zh-CN') : String(res.length)) + ' / ' + want.toLocaleString('zh-CN') + ' 字，原稿仍未保存成功')
            }
          }
          catch (e: any) { q.error = e?.message || '保存失败'; setDraftSaveError('草稿尚未保存到本机：' + q.error); throw e }
          q.saved = value; q.error = ''; setDraftSaveError('')
        }
      } finally { q.running = false; q.promise = null; setDraftSaving((n: number) => Math.max(0, n - 1)) }
    })()
    q.promise = p; return p
  }
  const persistDraft = (key: string, value: string): Promise<void> => { const q = draftQ(key); q.latest = value; return runDraftQueue(key) }
  const flushDraftKey = (key: string): Promise<void> => { const q = draftQ(key); if (q.timer) { clearTimeout(q.timer); q.timer = null } const latest = chatDraftsRef.current[key]; if (latest !== undefined) q.latest = latest; if (q.running && q.promise) return q.promise; if (q.latest === q.saved) return Promise.resolve(); return runDraftQueue(key) }
  const flushAllDrafts = async (): Promise<void> => { const keys = new Set<string>([...Object.keys(chatDraftsRef.current), ...Object.keys(draftQueues.current)]); const errs: string[] = []; for (const key of keys) { try { await flushDraftKey(key) } catch (e: any) { errs.push(e?.message || '保存失败') } } if (errs.length) throw new Error('对话草稿尚未保存到本机（' + errs.length + ' 份：' + errs[0] + '）') }
  const flushAllDraftsRef = useRef<any>(null); flushAllDraftsRef.current = flushAllDrafts
  const setDraft = (key: string, value: string) => {
    // 必须先取/建队列：draftQ 用“服务器已确认的旧值”初始化 saved；若先更新本地 ref，saved 会等于新 latest，防抖写入就被误判为无需保存。
    const q = draftQ(key)
    const next = { ...chatDraftsRef.current, [key]: value }; chatDraftsRef.current = next; setChatDrafts(next)
    q.latest = value; q.error = ''
    if (q.timer) clearTimeout(q.timer)
    q.timer = setTimeout(() => { q.timer = null; void runDraftQueue(key).catch((e: any) => toast('草稿未保存到本机服务：' + (e?.message || '保存失败'), 'error')) }, 420)
  }
  const retryDraftSave = (key?: string) => { const keys = key ? [key] : Array.from(new Set([...Object.keys(chatDraftsRef.current), ...Object.keys(draftQueues.current)])); for (const k of keys) { void flushDraftKey(k).catch((e: any) => toast('草稿仍未保存：' + (e?.message || '保存失败'), 'error')) } }
  const moveDraftKey = (src: string, dst: string) => {
    const val = chatDraftsRef.current[src] || ''; const qs0 = draftQ(src); if (qs0.timer) { clearTimeout(qs0.timer); qs0.timer = null }
    if (!val) { if (qs0.latest) { qs0.latest = ''; void runDraftQueue(src).catch(() => {}) } return }
    // 两个队列都要在更新本地 ref 之前初始化：dst 的 saved 是服务器上该会话的旧值，src 的 saved 是服务器上匿名旧值。
    const qs = draftQ(src); const qd = draftQ(dst); if (qd.timer) { clearTimeout(qd.timer); qd.timer = null }
    const next = { ...chatDraftsRef.current, [dst]: val, [src]: '' }; chatDraftsRef.current = next; setChatDrafts(next)
    qs.latest = ''; qd.latest = val
    // 先把文本落到真实会话 key，再清空匿名 work: key；两个 key 各自串行，旧值不会晚到复活。
    void (async () => { try { await runDraftQueue(dst); void runDraftQueue(src).catch((e: any) => toast('旧对话草稿键未清除：' + (e?.message || '保存失败'), 'error')); } catch (e: any) { toast('对话草稿尚未保存到本机：' + (e?.message || '保存失败'), 'error') } })()
  }
  const clearDraftAfterSend = async (key: string, sentRaw: string) => {
    if (getDraft(key) !== sentRaw) return
    setDraft(key, '')
    try { await flushDraftKey(key) }
    catch { toast('已发送，旧草稿清理未确认。请勿重复发送。', 'error') }
  }
  const takeRemoteDraft = async (key: string) => {
    const q = draftQ(key)
    if (q.running) return
    const local = getDraft(key)
    const result = await api('/chat/drafts')
    if (q.running || local !== getDraft(key)) return
    const remote = result.drafts.find((d: any) => d.key === key)
    if (local && !window.confirm('将用另一窗口的版本替换此处输入。请先复制需要保留的文字。')) return
    clearTimeout(q.timer); q.timer = null
    savedAt.current[key] = remote?.updatedAt ?? null
    q.saved = q.latest = remote?.value ?? ''; q.error = ''
    chatDraftsRef.current = { ...chatDraftsRef.current, [key]: q.saved }
    setChatDrafts(chatDraftsRef.current); setDraftSaveError('')
  }
  const [pendingByKey, setPendingByKey] = useState<Record<string, any>>(() => typeof window !== 'undefined' ? storageGet('storyos49:pending', {}) : {}); const pendingByKeyRef = useRef(pendingByKey)
  const setPendingState = (next: any) => { pendingByKeyRef.current = next; setPendingByKey(next); storageSet('storyos49:pending', next) }
  const pendingFor = (key: string) => ({ ...EMPTY_PENDING, ...(pendingByKeyRef.current[key] || {}) })
  const updatePendingFor = (key: string, patch: any) => { if (!key) return; const cur = { ...EMPTY_PENDING, ...(pendingByKeyRef.current[key] || {}) }; const part = typeof patch === 'function' ? patch(cur) : patch; if (!part || typeof part !== 'object') return; setPendingState({ ...pendingByKeyRef.current, [key]: { ...cur, ...part } }) }
  const syncAttachmentSelection = (convId: string, list: any[]) => { const p = pendingByKeyRef.current[convId]; if (!p || !(p.attachmentIds || []).length) return; const ok = new Set((list || []).filter((a: any) => a.status === 'ready' && a.deliveryMode !== 'off' && !a.removedAt && !(a.deliveryPausedAt || a.deliveryPausedReason)).map((a: any) => a.attachmentId)); const next = (p.attachmentIds || []).filter((id: string) => ok.has(id)); if (next.length !== p.attachmentIds.length) updatePendingFor(convId, { attachmentIds: next }) }
  // R49 复核：接收方/代次变化时，把所有会话（含未激活）的旧带入移入 pausedCarriedExcerpts，绝不发送；草稿保留。
  const healthRef = useRef<any>(null)
  const pauseActiveCarried = (key: string, reason: string): number => { const prev = pendingByKeyRef.current; const p = prev[key]; const active = Array.isArray(p?.carriedExcerpts) ? p.carriedExcerpts : []; if (!p || !active.length) return 0; const paused = [...(p.pausedCarriedExcerpts || [])]; const now = new Date().toISOString(); for (const c of active) { const item = { ...c, pausedReason: reason, pausedAt: now }; if (!paused.some((x: any) => carriedKey(x) === carriedKey(item))) paused.push(item) } setPendingState({ ...prev, [key]: { ...p, carriedExcerpts: [], pausedCarriedExcerpts: paused } }); return active.length }
  const reconcileCarried = (h: any): boolean => { const cur = bindingOfHealth(h); const prev = pendingByKeyRef.current; let changed = false; const next = { ...prev }; for (const k of Object.keys(prev)) { const p = prev[k]; if (!p) continue; const active = Array.isArray(p.carriedExcerpts) ? p.carriedExcerpts : []; if (!active.length) continue; const keep: any[] = []; const stale: any[] = []; const now = new Date().toISOString(); for (const c of active) { if (c && c.binding && bindingMatches(c.binding, cur)) keep.push(c); else stale.push({ ...c, pausedReason: !bindingReady(cur) ? '当前接收方尚未确认' : '接收方已变化', pausedAt: now }) } if (!stale.length) continue; changed = true; const paused = [...(p.pausedCarriedExcerpts || [])]; for (const s of stale) if (!paused.some((x: any) => carriedKey(x) === carriedKey(s))) paused.push(s); next[k] = { ...p, carriedExcerpts: keep, pausedCarriedExcerpts: paused } } if (changed) setPendingState(next); return changed }
  const [attachmentsTick, setAttachmentsTick] = useState(0); const bumpAttachmentsTick = () => setAttachmentsTick((x: number) => x + 1)
  const [libraryTick, setLibraryTick] = useState(0); const bumpLibraryTick = () => setLibraryTick((x: number) => x + 1)
  const [threadVersion, setThreadVersion] = useState(0); const bumpThread = () => setThreadVersion((v: number) => v + 1)
  const [runs, setRuns] = useState<Record<string, any>>({}); const runsRef = useRef<Record<string, any>>({}); const [convRunId, setConvRunIdState] = useState<Record<string, string>>({}); const convRunIdRef = useRef<Record<string, string>>({}); const pollTimers = useRef<Record<string, any>>({})
  const [openRuns, setOpenRuns] = useState<Record<string, boolean>>({}); const toggleRunDetails = (rid: string) => setOpenRuns((p: any) => ({ ...p, [rid]: !p[rid] }))
  // R49 复核：待作者决定的受保护建议（正式稿写入、长期规则、授权范围等；候选试写/分析在授权预算内直接进行）。只在当前作品/当前会话显示；stale 旧建议保留给服务端拒绝并显示原因，处理后保留结果摘要。
  const [actionsById, setActionsById] = useState<Record<string, any>>({}); const actionsRef = useRef<Record<string, any>>({}); actionsRef.current = actionsById
  const mergeActions = (list: any[]) => { if (!Array.isArray(list) || !list.length) return; let changed = false; const next = { ...actionsRef.current }; for (const a of list) { if (!a || !a.actionId) continue; const prev = next[a.actionId]; if(prev && prev.status!=='pending' && a.status==='pending')continue; const merged = { ...(prev || {}), ...a }; if (!prev || JSON.stringify(prev) !== JSON.stringify(merged)) { next[a.actionId] = merged; changed = true } } if (changed) { actionsRef.current = next; setActionsById(next) } }
  const setRun = (rid: string, run: any) => { if (run && Array.isArray(run.pendingActions)) mergeActions(run.pendingActions); runsRef.current = { ...runsRef.current, [rid]: run }; setRuns(runsRef.current) }
  const refreshPendingActions = async (wid = workIdRef.current, opts: any = {}) => { if (!wid) return [] as any[]; try { const r = await api('/works/' + wid + '/author-actions?status=all'); if (workIdRef.current !== wid) return [] as any[]; const list = Array.isArray(r?.actions) ? r.actions : []; mergeActions(list); return list } catch (e: any) { if (e.status !== 404 && e.status !== 405 && !opts.silent) toast('读取待确认建议失败：' + e.message, 'error'); return [] as any[] } }
  const confirmAuthorAction = async (actionId: string) => {
    const wid = workIdRef.current
    try {
      const r = await api('/author-actions/' + encodeURIComponent(actionId) + '/confirm', { method: 'POST', body: {} })
      if (wid!==workIdRef.current) return r
      const serverAct = r?.action && typeof r.action === 'object' ? r.action : {}
      const nextStatus = String(serverAct.status || 'executed')
      const prev = actionsRef.current[actionId] || {}
      if (nextStatus !== 'executed') {
        // 后端只返回 pending（通常 stale=true）或 failed 等未执行状态：如实并入，不宣称成功、不推进撤销栈/批次、不调用 onRunFinished。
        const held = { ...prev, ...serverAct, status: nextStatus }
        actionsRef.current = { ...actionsRef.current, [actionId]: held }; setActionsById(actionsRef.current)
        if (wid) void refreshPendingActions(wid, { silent: true })
        const why = String(held.staleMessage || held.error || (nextStatus === 'pending' ? '服务端尚未执行这条建议；如果它已失效，请移除旧建议并用当前服务重新选择。' : '服务端没有确认执行这条建议，请稍后重试。'))
        const er: any = new Error(why); er.code = 'ACTION_NOT_EXECUTED'; throw er
      }
      const summary = String(r?.resultSummary ?? serverAct.resultSummary ?? prev.resultSummary ?? '')
      const act = { ...prev, ...serverAct, resultSummary: summary, status: 'executed' }
      actionsRef.current = { ...actionsRef.current, [actionId]: act }; setActionsById(actionsRef.current)
      const eff = r?.effects || {}
      if (eff.opId && wid===workIdRef.current) pushOp(eff.opId, eff.groupId, act.title || '确认操作')
      toast('已确认：' + (summary || act.title || '操作已执行'))
      if (wid) {
        await Promise.allSettled([refreshPlans(wid),refreshSnapshot(wid, { silent: true }), refreshBatches(wid, true), refreshConversationsFor(wid), refreshPendingActions(wid, { silent: true }), refreshWorks().catch(() => {})])
        bumpLibraryTick(); bumpAttachmentsTick(); setThreadVersion((v: number) => v + 1); if (eff.batchId) setNewBatchId(eff.batchId)
      }
      return { ...r, action: act, resultSummary: summary, effects: eff }
    } catch (e: any) {
      // 409 ACTION_RECEIVER_CHANGED 等拒绝：若 details.action 带最新 stale 视图立即并入；再以 pending 列表复核。绝不触发成功路径。
      const detail = e?.details?.action
      if (detail && typeof detail === 'object' && detail.actionId) { const cur = actionsRef.current[actionId] || {}; const merged = { ...cur, ...detail }; if (JSON.stringify(cur) !== JSON.stringify(merged)) { actionsRef.current = { ...actionsRef.current, [actionId]: merged }; setActionsById(actionsRef.current) } }
      if (wid) void refreshPendingActions(wid, { silent: true })
      throw e
    }
  }
  const rejectAuthorAction = async (actionId: string) => {
    try {
      const r = await api('/author-actions/' + encodeURIComponent(actionId) + '/reject', { method: 'POST', body: {} })
      const serverAct = r?.action && typeof r.action === 'object' ? r.action : {}
      const act = { ...(actionsRef.current[actionId] || {}), ...serverAct, status: String(serverAct.status || 'rejected') }
      actionsRef.current = { ...actionsRef.current, [actionId]: act }; setActionsById(actionsRef.current)
      toast('已忽略这条建议，不会执行')
      void refreshPendingActions(workIdRef.current, { silent: true })
      return { ...r, action: act }
    } catch (e: any) {
      const detail = e?.details?.action
      if (detail && typeof detail === 'object' && detail.actionId) { const cur = actionsRef.current[actionId] || {}; const merged = { ...cur, ...detail }; if (JSON.stringify(cur) !== JSON.stringify(merged)) { actionsRef.current = { ...actionsRef.current, [actionId]: merged }; setActionsById(actionsRef.current) } }
      void refreshPendingActions(workIdRef.current, { silent: true })
      throw e
    }
  }
  const setConvRunId = (cid: string, rid: string) => { if (!cid || !rid) return; convRunIdRef.current = { ...convRunIdRef.current, [cid]: rid }; setConvRunIdState(convRunIdRef.current) }
  const ensureRun = async (rid: string, cid: string | null) => { if (!rid || runsRef.current[rid]?.status) return; try { const run = await api('/chat/runs/' + rid); setRun(rid, run); if (run.conversationId) setConvRunId(run.conversationId, rid) } catch (e: any) { setRun(rid, { id: rid, status: 'unknown', loadError: e.message, conversationId: cid }) } }
  const refreshConversationsFor = async (wid: string) => { if (!wid) return [] as any[]; try { const r = await api('/chat/conversations?workId=' + encodeURIComponent(wid)); if (workIdRef.current !== wid) return [] as any[]; const list = Array.isArray(r?.conversations) ? r.conversations : []; conversationsRef.current = list; setConversations(list); return list } catch (e: any) { toast('读取对话列表失败：' + e.message, 'error'); return [] as any[] } }
  const refreshConversations = async () => { const wid = workIdRef.current; if (wid) await refreshConversationsFor(wid) }
  const onRunFinished = async (run: any) => { if (!run) return; try { const applied = (run.toolCalls || []).filter((tc: any) => tc.result && tc.result.opId && !tc.isError); const rwid = run.workId || workIdRef.current; if (applied.length && rwid) { if (applied.length === 1) pushOpTo(rwid, { opId: applied[0].result.opId, label: '对话写入' }); else pushOpTo(rwid, { opId: 'run:' + run.id, groupId: run.id, label: '对话写入（' + applied.length + ' 项）' }) } } catch {} setThreadVersion((v: number) => v + 1); const wid = run.workId || workIdRef.current; if (wid && workIdRef.current === wid) { await refreshSnapshot(wid, { silent: true }); await refreshBatches(wid, true); await refreshConversationsFor(wid); await refreshPendingActions(wid, { silent: true }) } }
  const pollRun = async (runId: string, convId: string | null, opts: any = {}) => { if (!runId) return; if (pollTimers.current[runId] && !opts.fresh) return; if (pollTimers.current[runId]) { clearTimeout(pollTimers.current[runId]); delete pollTimers.current[runId] } let fails = 0
    const tick = async () => { delete pollTimers.current[runId]; try { const run = await api('/chat/runs/' + runId); fails = 0; setRun(runId, run); const cid = run.conversationId || convId; if (cid) setConvRunId(cid, runId); if (['queued', 'running'].includes(run.status)) { pollTimers.current[runId] = setTimeout(tick, 800) } else { await onRunFinished(run) } } catch (e: any) { if (e.status === 404) { const prev = runsRef.current[runId] || { id: runId }; const gone = { ...prev, status: 'unknown', error: '运行记录不存在（可能服务已重启）；未自动重发', conversationId: convId }; setRun(runId, gone); await onRunFinished(gone); return } fails++; const prev = runsRef.current[runId] || { id: runId, status: 'running', conversationId: convId }; if (fails <= 20) { setRun(runId, { ...prev, pollError: '与本地服务暂时失联，正在重试（第 ' + fails + ' 次）' }); pollTimers.current[runId] = setTimeout(tick, Math.min(5000, 1000 * fails)) } else { setRun(runId, { ...prev, pollError: '读取运行状态失败：' + (e.message || e) }) ; setThreadVersion((v: number) => v + 1) } } }
    await tick() }
  const setActiveConvId = (cid: string | null) => { if (activeConvIdRef.current === cid) return; if (activeConvIdRef.current) { const pk = 'r49:chat:' + activeConvIdRef.current; void flushDraftKey(pk).catch((e: any) => toast('刚离开的对话草稿尚未保存到本机：' + (e?.message || '保存失败') + '；输入仍保留，可稍后重试', 'error')) } activeConvIdRef.current = cid; setActiveConvIdState(cid); const wid = workIdRef.current; if (wid && cid) storageSet('storyos49:lastConv:' + wid, cid); const conv = (conversationsRef.current || []).find((c: any) => c.id === cid); if (conv?.pendingRun) void pollRun(conv.pendingRun, cid) }
  const hasPendingContent = (wid: string) => { const k = 'work:' + wid; const d = (chatDraftsRef.current['r49:chat:' + k] || '').trim(); const p = pendingByKeyRef.current[k]; return !!(d || (p && ((p.selection && p.selection.text) || (p.carriedExcerpts || []).length || (p.pausedCarriedExcerpts || []).length || (p.attachmentIds || []).length || (p.entityRefs || []).length || (p.relationRefs || []).length))) }
  const newConversation = async (): Promise<string | null> => {
    const wid = workIdRef.current; if (!wid) return null
    try {
      if (activeConvIdRef.current) void flushDraftKey('r49:chat:' + activeConvIdRef.current).catch((e: any) => toast('之前的对话草稿尚未保存到本机：' + (e?.message || '保存失败') + '；输入仍保留', 'error'))
      else if (hasPendingContent(wid)) {
        // 还没发出的话/引用属于“第一条对话”：先把它安顿成一条真实会话，再开一条全新的空对话。
        const first = await api('/chat/conversations', { method: 'POST', body: { workId: wid, title: '' } }); if (workIdRef.current !== wid) return null
        conversationsRef.current = [first, ...conversationsRef.current.filter((x: any) => x.id !== first.id)]; setConversations(conversationsRef.current)
        const srcKey = 'work:' + wid; const srcPending = pendingByKeyRef.current[srcKey]; if (srcPending) setPendingState({ ...pendingByKeyRef.current, [first.id]: { ...(pendingByKeyRef.current[first.id] || {}), ...srcPending }, [srcKey]: undefined })
        moveDraftKey('r49:chat:' + srcKey, 'r49:chat:' + first.id)
        activeConvIdRef.current = first.id; setActiveConvIdState(first.id); storageSet('storyos49:lastConv:' + wid, first.id)
      }
      const conv = await api('/chat/conversations', { method: 'POST', body: { workId: wid, title: '' } }); if (workIdRef.current !== wid) return null
      conversationsRef.current = [conv, ...conversationsRef.current.filter((x: any) => x.id !== conv.id)]; setConversations(conversationsRef.current)
      activeConvIdRef.current = conv.id; setActiveConvIdState(conv.id); storageSet('storyos49:lastConv:' + wid, conv.id); openChat(); bumpChatFocus(); return conv.id
    } catch (e: any) { toast('新建对话失败：' + e.message, 'error'); return null }
  }
  // 发送/转换长文时把当前未发草稿安顿进它所属的那一条对话并返回该 id；不能调用“新对话”（那会另开一个空对话并把草稿留在前一条）。
  const ensureConversation = async (): Promise<string> => {
    if (activeConvIdRef.current) return activeConvIdRef.current
    const wid = workIdRef.current; if (!wid) throw new Error('还没有打开作品')
    const existing = conversationsRef.current[0]
    let cid: string
    if (existing) { cid = existing.id }
    else {
      try { const conv = await api('/chat/conversations', { method: 'POST', body: { workId: wid, title: '' } }); if (workIdRef.current !== wid || activeConvIdRef.current) throw new Error('作品或对话已切换'); conversationsRef.current = [conv, ...conversationsRef.current.filter((x: any) => x.id !== conv.id)]; setConversations(conversationsRef.current); cid = conv.id }
      catch (e: any) { toast('新建对话失败：' + (e?.message || e), 'error'); throw e }
    }
    activeConvIdRef.current = cid; setActiveConvIdState(cid); storageSet('storyos49:lastConv:' + wid, cid)
    const srcKey = 'work:' + wid; const srcPending = pendingByKeyRef.current[srcKey]
    if (srcPending) setPendingState({ ...pendingByKeyRef.current, [cid]: { ...(pendingByKeyRef.current[cid] || {}), ...srcPending }, [srcKey]: undefined })
    moveDraftKey('r49:chat:' + srcKey, 'r49:chat:' + cid)
    return cid
  }

  // ── 批次 / 比较 ──
  const [batches, setBatches] = useState<any[]>([]); const [compareBatchId, setCompareBatchIdState] = useState<string | null>(null); const [newBatchId, setNewBatchId] = useState<string | null>(null); const knownBatchIds = useRef<Record<string, Set<string>>>({})
  const setCompareBatchId = (id: string | null) => { setCompareBatchIdState(id); const wid = workIdRef.current; if (wid && id) storageSet('storyos49:compareBatch:' + wid, id) }
  const refreshBatches = async (wid: string, silent = true) => { if (!wid) return [] as any[]; try { const r = await api('/works/' + wid + '/batches?limit=12'); if (workIdRef.current !== wid) return [] as any[]; const list = Array.isArray(r?.batches) ? r.batches : []; setBatches(list); const known = knownBatchIds.current[wid]; if (known && known.size >= 0 && known.has('__init__')) { const fresh = list.filter((b: any) => !known.has(b.id)); if (fresh.length) { const nb = fresh.find((b: any) => (b.candidates || []).length) || fresh[0]; setNewBatchId(nb.id); toast('有新的两版试写：点书稿顶部的“打开比较”查看'); for (const b of fresh) known.add(b.id) } } else { knownBatchIds.current[wid] = new Set(['__init__', ...list.map((b: any) => b.id)]) } return list } catch (e: any) { if (!silent) toast('读取试写批次失败：' + e.message, 'error'); return [] as any[] } }
  useEffect(() => { if (!workId) return; const active = Object.values(convRunId).map((rid: any) => runs[rid]).some((r: any) => r && ['queued', 'running'].includes(r.status)); const pendingBatch = (batches || []).some((b: any) => (b.candidates || []).some((c: any) => ['queued', 'running'].includes(c.status))); if (!active && !pendingBatch) return; const t = setInterval(() => { if (workIdRef.current) void refreshBatches(workIdRef.current, true) }, 2200); return () => clearInterval(t) }, [workId, runs, convRunId, batches])
  const openCompare = (bid?: string | null) => { flushAll(); void refreshBatches(workIdRef.current || '', true); setCompareBatchId(bid || compareBatchId || null); viewRef.current = 'compare'; setViewState('compare'); setFromWorld(false); setChatWideState(false); if (chatOpenRef.current) setChatOpen(false); setNewBatchId(null); setEditorSelection(null) }
  const setView = (v: 'desk' | 'world' | 'library' | 'compare') => { if (v === viewRef.current) return; void flushAll(); if (v === 'compare') { openCompare(); return } viewRef.current = v; setViewState(v); setFromWorld(false); if (v === 'desk' && isNarrowRef.current) setNavOverlayOpen(false) }

  // ── 世界状态 ──
  const [plans, setPlans] = useState<any[]>([])
  const planRequest = useRef(0)
  const refreshPlans = async (id = workIdRef.current) => {
    if (!id) return
    const request = ++planRequest.current
    try {
      const r = await api('/works/'+id+'/proposals?limit=500&includeWithdrawn=1')
      if (workIdRef.current === id && request === planRequest.current) setPlans(r.proposals || [])
    } catch (err:any) { if (request === planRequest.current) toast('读取世界草图失败：'+err.message,'error') }
  }
  useEffect(()=>{ if (!loading && workId) void refreshPlans(workId) }, [workId,loading,threadVersion,snapshot?.headRevision?.number,view])
  useEffect(()=>{
    if (!workId || loading || fatal) return
    storageSet('storyos49:view:'+workId,{view,wide:chatWide})
  },[workId,loading,view,chatWide,fatal])
  const [worldByWork, setWorldByWork] = useState<Record<string, any>>(() => typeof window !== 'undefined' ? storageGet('storyos49:world', {}) : {}); const worldRef = useRef<any>(DEFAULT_WORLD)
  const world = workId ? { ...DEFAULT_WORLD, ...(worldByWork[workId] || {}) } : DEFAULT_WORLD; worldRef.current = world
  const setWorld = (patchOrFn: any) => { const wid = workIdRef.current; if (!wid) return; setWorldByWork((prev: any) => { const cur = { ...DEFAULT_WORLD, ...(prev[wid] || {}) }; const part = typeof patchOrFn === 'function' ? patchOrFn(cur) : patchOrFn; const next = { ...prev, [wid]: { ...cur, ...part } }; storageSet('storyos49:world', next); return next }) }
  const openParagraphInDesk = (pid: string, opts: any = {}) => { const fp = findPara(pid); if (!fp) return false; if (opts.from === 'world') setFromWorld(true); viewRef.current = 'desk'; setViewState('desk'); setEditorSelectionState(null); editorSelectionRef.current = null; activeChapterRef.current = fp.c.id; setActiveChapterId(fp.c.id); activeParagraphIdRef.current = pid; setActiveParagraphId(pid); let off = 0; const t = String(fp.p.text || ''); if (opts.quote && t.includes(String(opts.quote))) off = t.indexOf(String(opts.quote)); else if (opts.offset !== undefined && opts.offset !== null) off = Number(opts.offset) || 0; setFocusRequest({ paragraphId: pid, offset: off, tick: Date.now() }); persistCursor(fp.c.id, pid, off, true); return true }
  const jumpToParagraphInDesk = (pid: string) => { if (!pid) { toast('没有可跳转的段落', 'info'); return } const ok = openParagraphInDesk(pid, {}); if (!ok) toast('段落已不存在，可能已被删改', 'error') }
  const backToWorld = () => { flushAll(); setFromWorld(false); viewRef.current = 'world'; setViewState('world'); setEditorSelectionState(null); editorSelectionRef.current = null }

  // ── 启动 / 作品加载 ──
  const refreshWorks = async () => { try { const r = await api('/works'); setWorks(Array.isArray(r?.works) ? r.works : []); return r.works } catch (e: any) { toast('读取作品列表失败：' + e.message, 'error'); throw e } }
  const refreshHealth = async (opts: any = {}): Promise<any> => { try { const h = await api('/health'); healthRef.current = h; setHealth(h); const moved = reconcileCarried(h); if (moved && !opts.quiet) toast('接收方已变化，之前带入的旧选段已暂停；草稿保留，可在新回复中重新选择。', 'info'); if (!opts.noBump) bumpAttachmentsTick(); void refreshPendingActions(workIdRef.current, { silent: true }); return h } catch (e: any) { if (!opts.silent) toast('读取模型状态失败：' + (e.message || '未知错误'), 'error'); return null } }
  // 接收方/代次监听：窗口回到前台或每 4 秒核对一次 /health；一旦变化，立即暂停所有会话的旧带入并刷新待确认建议。
  useEffect(() => { const check = async () => { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return; try { const h = await api('/health'); const prev = healthRef.current; if (!prev) { healthRef.current = h; setHealth(h); reconcileCarried(h); return } const prevSig = JSON.stringify(bindingOfHealth(prev)); const nextSig = JSON.stringify(bindingOfHealth(h)); if (nextSig !== prevSig) { healthRef.current = h; setHealth(h); const moved = reconcileCarried(h); if (moved) toast('接收方已变化，之前带入的旧选段已暂停；草稿保留，可在新回复中重新选择。', 'info'); bumpAttachmentsTick(); void refreshPendingActions(workIdRef.current, { silent: true }) } } catch { /* 后台检查失败不打扰作者；下次输入/发送/模型设置保存仍会再次核对 */ } }; const t = setInterval(check, 4000); const onFocus = () => { void check() }; const onVis = () => { if (document.visibilityState === 'visible') void check() }; window.addEventListener('focus', onFocus); document.addEventListener('visibilitychange', onVis); return () => { clearInterval(t); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVis) } }, [])
  const loadWork = async (id: string) => { if (!id) return; if (workIdRef.current && !await canLeaveWork()) {setLoading(false);return} const seq = ++loadSeq.current; workIdRef.current = id; setWorkId(id); saveUi({ lastWorkId: id }); void api('/editor/state', { method: 'POST', body: { lastWorkId: id } }).catch((e: any) => toast('记住上次作品失败：' + e.message, 'error')); setEditorSelectionState(null); editorSelectionRef.current = null; setFromWorld(false); setChatWideState(false); activeConvIdRef.current = null; setActiveConvIdState(null); conversationsRef.current = []; setConversations([]); setBatches([]); setNewBatchId(null); setCompareBatchIdState(null); actionsRef.current = {}; setActionsById({}); setPlans([]); setLoading(true); setFatal('')
    try {
      const snap = await api('/works/' + id); if (seq !== loadSeq.current) return
      snapshotRef.current = snap; setSnapshot(snap); setDrafts({}); draftsRef.current = {}
      const nextD: Record<string, any> = {}; for (const d of snap.drafts || []) { const p = (snap.chapters || []).flatMap((c: any) => c.paragraphs || []).find((x: any) => x.id === d.paragraphId); if (!p || !d.text || d.text === p.text) continue; nextD[d.paragraphId] = { text: d.text, baseVersion: d.baseVersion ?? p.version, baseText: d.baseText ?? p.text, token: d.draftToken, restored: true }; if (!d.draftToken) {} } if (Object.keys(nextD).length) { draftsRef.current = nextD; setDrafts(nextD); toast('已找回上次还没保存完的草稿（' + Object.keys(nextD).length + ' 段），继续写或等待保存即可') }
      const chId = (snap.chapters || []).some((c: any) => c.id === snap.work?.lastChapterId) ? snap.work.lastChapterId : (snap.chapters?.[0]?.id || null); activeChapterRef.current = chId; setActiveChapterId(chId); const ch = (snap.chapters || []).find((c: any) => c.id === chId); const pid = (ch?.paragraphs || []).some((p: any) => p.id === snap.work?.lastParagraphId) ? snap.work.lastParagraphId : (ch?.paragraphs?.[0]?.id || null); activeParagraphIdRef.current = pid; setActiveParagraphId(pid)
      if (pid) { const off = Number(snap.work?.lastCursorOffset || 0); const savedScroll = storageGet<any>('storyos49:scroll:' + id + ':' + chId, null); setFocusRequest(savedScroll !== null && savedScroll !== undefined ? { paragraphId: pid, offset: null, tick: Date.now() } : { paragraphId: pid, offset: Math.min(off, Number((ch.paragraphs.find((p: any) => p.id === pid)?.text || '').length)), tick: Date.now() }) }
      const savedView = storageGet<any>('storyos49:view:'+id, {})
      const nextView = ['world','library','compare'].includes(savedView.view) ? savedView.view : 'desk'
      viewRef.current = nextView; setViewState(nextView); setChatWideState(!!savedView.wide)
      const cb = storageGet<any>('storyos49:compareBatch:' + id, null); setCompareBatchIdState(cb || null)
      const list = await refreshConversationsFor(id); if (seq !== loadSeq.current) return; const lastConv = storageGet<any>('storyos49:lastConv:' + id, null); const conv = list.find((c: any) => c.id === lastConv) || list[0] || null; if (conv) { activeConvIdRef.current = conv.id; setActiveConvIdState(conv.id); if (conv.pendingRun) void pollRun(conv.pendingRun, conv.id) }
      await refreshBatches(id, true)
      await refreshPendingActions(id, { silent: true })
    } catch (e: any) { if (seq === loadSeq.current) { toast('读取作品失败：' + e.message, 'error'); setFatal('读取作品失败：' + e.message) } } finally { if (seq === loadSeq.current) setLoading(false) } }
  const createWork = async (title = '') => { if (busy === 'create' || !await canLeaveWork()) return; setBusy('create'); try { const r = await api('/works', { method: 'POST', body: { title: title || undefined, opId: uid('op_ui') } }); await refreshWorks(); setLoading(true); await loadWork(r.workId); toast('已开始新作品，第一段可以直接写') } catch (e: any) { toast('新建作品失败：' + e.message, 'error') } finally { setBusy('') } }

  // ── 文件：导入、拖入附件、退出 ──
  const fileRef = useRef<any>(null); const [importFile, setImportFile] = useState<any>(null); const attachFilesRef = useRef<any>(null); const [dragFiles, setDragFiles] = useState(false)
  const openImportFile = () => { setMoreOpen(false); fileRef.current?.click() }
  const onImportPick = (e: any) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; setImportFile(f); openDialog('import', { file: f }) }
  const performQuit = async () => { if (!standalone || exited || exiting) return; setMoreOpen(false); setExiting(true); setExitError(''); try { if (!await flushAll()) throw new Error('正文尚未保存，请重试。'); const unsaved = Object.values(draftsRef.current).filter((d: any) => d && d.error); if (unsaved.length) throw new Error('正文还有 ' + unsaved.length + ' 段没有保存成功'); await flushAllDrafts(); await api('/app/shutdown', { method: 'POST' }); setExited(true) } catch (e: any) { const msg = e?.message || '未知错误'; setExitError('未能退出：' + msg + '。窗口、输入与最新草稿都保留着；请检查本机服务后再试。'); toast('未能退出：' + msg + '；窗口与输入已保留', 'error') } finally { setExiting(false) } }
  const quitApp = async () => { if (!standalone || exited || exiting) return; setMoreOpen(false); if (typeof window !== 'undefined' && !window.confirm('退出 StoryOS？已保存的正文和草稿会保留，下次可以接着写。')) return; await performQuit() }
  const onWorkspaceDragOver = (e: any) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { e.preventDefault(); if (typeof e.dataTransfer.dropEffect === 'string') e.dataTransfer.dropEffect = 'copy'; setDragFiles(true) } }
  const onWorkspaceDrop = (e: any) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); setDragFiles(false); const files = Array.from(e.dataTransfer.files); const drop = (e.target as Element)?.closest?.('.r49-chat'); if (drop) return; /* ChatPanel 自己处理在对话上的投放 */ if (attachFilesRef.current) { if (!chatOpenRef.current) openChat(); void attachFilesRef.current(files) } else toast('对话还没准备好接收附件，请稍后再拖入', 'error') } }
  useEffect(() => { const onPaste = (e: any) => { const files = e.clipboardData?.files; if (!files || !files.length) return; const t = e.target as Element; if (t && t.closest && (t.closest('.r49-composer') || t.closest('input, textarea, [contenteditable]'))) return; if (attachFilesRef.current) { e.preventDefault(); void attachFilesRef.current(Array.from(files)) } }; window.addEventListener('paste', onPaste); return () => window.removeEventListener('paste', onPaste) }, [])

  // ── 启动、生命周期保存 ──
  useEffect(() => { let cancelled = false; (async () => { setLoading(true); setFatal(''); try { const [h, w, st, dr] = await Promise.all([api('/health'), api('/works'), api('/editor/state').catch(() => ({ lastWorkId: null })), api('/chat/drafts').catch(() => ({ drafts: [] }))]); if (cancelled) return; setHealth(h); healthRef.current = h; const moved0 = reconcileCarried(h); if (moved0) toast('接收方已变化，之前带入的旧选段已暂停；草稿保留，可在新回复中重新选择。', 'info'); const wl = Array.isArray(w?.works) ? w.works : []; setWorks(wl); const dm: Record<string, string> = {}; for (const d of dr?.drafts || []) { const k = String(d.key || ''); if (k.startsWith('r49:chat:') || k.startsWith('r49:edit:')) { dm[k] = String(d.value ?? ''); savedAt.current[k] = d.updatedAt } } chatDraftsRef.current = dm; setChatDrafts(dm); const saved = storageGet<any>('storyos49:ui', {}); const last = String(st?.lastWorkId || '') || saved.lastWorkId || ''; const pick = wl.find((x: any) => x.id === last)?.id || wl[0]?.id || null; if (pick) await loadWork(pick); else setLoading(false) } catch (e: any) { if (!cancelled) { setFatal(e.message || '无法初始化 StoryOS'); setLoading(false) } } })(); return () => { cancelled = true } }, [bootTick])
  useEffect(() => { const onBefore = () => { const wid = workIdRef.current; if (wid) { for (const pid of Object.keys(draftsRef.current)) { const d = draftsRef.current[pid]; try { fetch('/storyos/api/works/' + wid + '/paragraphs/' + pid, { method: 'PATCH', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: d.text, expectedVersion: d.baseVersion, opId: uid('op_ui') }) }) } catch {} } } for (const key of Object.keys(draftQueues.current)) { const q = draftQueues.current[key]; if (!q || q.latest === q.saved) continue; try { fetch('/storyos/api/chat/drafts', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value: q.latest, expectedAt: savedAt.current[key] ?? null }) }) } catch {} } }; const onVis = () => { if (document.visibilityState === 'hidden') { void flushAllRef.current?.(); void flushAllDraftsRef.current?.().catch(() => {}) } }; const onFlush = () => { void flushAllRef.current?.(); void flushAllDraftsRef.current?.().catch(() => {}) }; window.addEventListener('beforeunload', onBefore); window.addEventListener('pagehide', onBefore); document.addEventListener('visibilitychange', onVis); window.addEventListener('storyos:flush-editor', onFlush); return () => { window.removeEventListener('beforeunload', onBefore); window.removeEventListener('pagehide', onBefore); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('storyos:flush-editor', onFlush) } }, [])
  useEffect(() => { if (view !== 'desk' || !snapshot || !workId) return; const el = document.getElementById('r49-scroll'); if (!el) return; const wid = workId, cid = activeChapterId; const saved = storageGet<any>('storyos49:scroll:' + wid + ':' + cid, null); if (saved !== null && saved !== undefined && !scrollResetTick) { const t = setTimeout(() => { try { const e2 = document.getElementById('r49-scroll'); if (e2 && e2.scrollTop === 0 && saved > 0) e2.scrollTop = Number(saved) || 0 } catch {} }, 120); return () => clearTimeout(t) } }, [view, workId, snapshot === null, activeChapterId])
  useEffect(() => { if (view !== 'desk') return; const el = document.getElementById('r49-scroll'); if (!el) return; let t: any = null; const onScroll = () => { if (t) return; t = setTimeout(() => { t = null; const wid = workIdRef.current, cid = activeChapterRef.current; if (wid && cid) storageSet('storyos49:scroll:' + wid + ':' + cid, Math.round(el.scrollTop)) }, 260) }; el.addEventListener('scroll', onScroll, { passive: true }); return () => { el.removeEventListener('scroll', onScroll); if (t) clearTimeout(t) } }, [view, activeChapterId, workId])
  useEffect(() => { const h = (e: any) => { if (e.key !== 'Escape') return; if (dialog || legacySheet) return; if (moreOpen) { setMoreOpen(false); return } if (chatWideRef.current) { setChatWideState(false); return } if (navOverlayOpen) { setNavOverlayOpen(false); return } const t = e.target as HTMLElement; if (t && t.closest && (t.closest('.r49-composer') || t.closest('textarea') || t.closest('input'))) { if (chatWideRef.current) setChatWideState(false); return } }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h) }, [dialog, legacySheet, moreOpen, navOverlayOpen, chatOpen])
  useEffect(() => { const h = (e: any) => { if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return; const t = e.target as HTMLElement; if (t && t.closest && t.closest('input, textarea, [contenteditable]')) return; if (dialog || legacySheet) return; if (viewRef.current === 'desk' || viewRef.current === 'compare') { e.preventDefault(); void undoLastRef.current?.() } }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h) }, [dialog, legacySheet])
  const undoLastRef = useRef<any>(null); undoLastRef.current = undoLast

  const healthState = health?.modelStatus?.state || (health?.route?.model ? 'configured' : 'unconfigured'); const modelReady = healthState === 'configured' || !!health?.route?.model
  const modelLabel = !health ? '连接中…' : modelReady ? (health.route?.model || '模型已配置') : (healthState === 'unconfigured' ? '模型未配置' : ({ probing: '检测模型中', checking: '检测模型中', error: '模型异常', invalid: '模型配置无效', unknown: '模型状态未知' } as any)[healthState] || String(healthState))
  const era = { error: 'err' };
  const app: any = { icon, standalone, ctx, health, works, workId, workIdRef, snapshot, snapshotRef, view, setView, loading, fatal, exited, busy, toast, modelLabel, modelReady, healthState,
    navMode, navOverlayOpen, toggleNav, chatOpen, chatWide, chatAutoHidden, chatOverlay, autoHideChat, setChatWide, setChatOpen, openChat, closeChat, toggleChat, isNarrow, isSmall, width, fontSize, setFontSize, chatFocusTick, bumpChatFocus,
    openDialog, closeDialog, openTrials, openLegacy, openImportFile, setMoreOpen, moreOpen, moreRef, quitApp, createWork, loadWork, refreshWorks, refreshHealth,
    drafts, activeChapterId, activeParagraphId, activeParagraphIdRef, editorSelection, setEditorSelection, focusRequest, scrollResetTick, fromWorld, backToWorld, openParagraphInDesk, jumpToParagraphInDesk,
    editParagraph, saveParagraphNow, flushAll, retryAllSaves, pushOp, undoLast, undoCount, undoLabel, requestFocus, focusFirstParagraph, selectChapter, focusParagraph,
    savingCount: Object.values(drafts).filter((d: any) => d.saving).length, saveError: (Object.values(drafts).find((d: any) => d.error) as any)?.error || '',
    refreshSnapshot, applyExternalSnapshot, findPara, getParaText: (pid: string) => { const fp = findPara(pid); return fp ? (draftsRef.current[pid]?.text ?? fp.p.text) : '' }, saveSelectionAsIdea, openChatWithSelection,
    conversations, activeConvId, activeConvIdRef, setActiveConvId, newConversation, ensureConversation, refreshConversations, getDraft, setDraft, takeRemoteDraft, draftErrorFor: (key: string) => draftQueues.current[key]?.error, pendingFor, updatePendingFor, pendingByKey, syncAttachmentSelection, attachmentsTick, bumpAttachmentsTick, libraryTick, bumpLibraryTick,
    runs, convRunId, pollRun, ensureRun, setConvRunId, threadVersion, bumpThread, openRuns, toggleRunDetails, composingRef: { current: false } as any, attachFilesRef,
    batches, compareBatchId, newBatchId, openCompare, setCompareBatchId, refreshBatches, knownBatchIds,
    world, worldRef, setWorld, opsByWork, plans, refreshPlans,
    actionsById, mergeActions, confirmAuthorAction, rejectAuthorAction, refreshPendingActions, pauseActiveCarried,
    flushDraftKey, flushAllDrafts, clearDraftAfterSend, retryDraftSave, draftSaveError, draftSaving, exiting, exitError, performQuit, healthRef,
  }


  const trialPin = (id: string | null) => { const key = activeConvIdRef.current || ('work:' + workIdRef.current); if (id) updatePendingFor(key, { trialId: id, trialLabel: '试改 ' + String(id).slice(-6) }); else updatePendingFor(key, { trialId: null, trialLabel: null }) }

  const header = (<header className="r49-top">
    <div className="r49-brand"><img src={icon} alt="" draggable={false} /><span>StoryOS</span></div>
    {snapshot ? (<><i className="r49-sep r49-hide-small" /><div className="r49-bookpick"><select aria-label="切换作品" value={workId || ''} data-testid="work-picker" onChange={(e: any) => { const v = e.target.value; if (v === '__new') { void createWork() } else if (v && v !== workId) { void loadWork(v) } }}>{works.map((w: any) => <option key={w.id} value={w.id}>{w.title}</option>)}<option value="__new">＋ 新建作品…</option></select></div><button type="button" className="r49-ib" aria-label="修改书名" title="修改书名" onClick={() => app.openDialog('rename')}><Icon n="pen" size={15} /></button></>) : null}
    <div className="r49-tabs" role="tablist" aria-label="创作空间">{[['desk', '书稿', 'book'], ['world', '世界', 'world'], ['library', '资料', 'files']].map(([k, n, ic]) => <button type="button" role="tab" key={k} aria-selected={(view === 'compare' ? 'desk' : view) === k} data-testid={'tab-' + k} disabled={!snapshot} onClick={() => { setChatWideState(false); if (isSmall) autoHideChat(); setNavOverlayOpen(false); setView(k as 'desk' | 'world' | 'library') }}><Icon n={ic} size={15} />{n}</button>)}</div>
    <div className="r49-tools" ref={moreRef}>
      <span className={'r49-modelchip ' + (modelReady ? 'on' : (healthState !== 'unconfigured' && health ? 'warn' : ''))} title={'当前模型：' + modelLabel} data-testid="model-chip"><i />{modelLabel}</span>
      <button type="button" className="r49-line" onClick={() => { setMoreOpen(false); openDialog('model') }} data-testid="model-settings"><Icon n="spark" size={15} />模型设置</button>
      <button type="button" className={'r49-ib' + (moreOpen ? ' r49-soft' : '')} aria-label="更多" aria-haspopup="menu" aria-expanded={moreOpen} title="更多：导入、导出/备份、隔离计算、历史、退出" onClick={() => setMoreOpen((v: boolean) => !v)} data-testid="more-menu"><Icon n="more" /></button>
      <button type="button" className={'r49-line' + (chatOpen ? ' r49-soft' : '')} aria-pressed={chatOpen} disabled={!snapshot} onClick={toggleChat} data-testid="toggle-chat"><Icon n="chat" size={16} />对话{chatOpen ? '' : ' · 展开'}</button>
      {moreOpen ? (<div className="r49-more" role="menu" aria-label="书桌选项" data-testid="more-panel">
        <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); openImportFile() }}><Icon n="upload" size={15} />导入书稿…</button>
        <button type="button" role="menuitem" onClick={() => openDialog('export')}><Icon n="download" size={15} />导出 / 备份与恢复…</button>
        <button type="button" role="menuitem" onClick={() => openDialog('model')}><Icon n="spark" size={15} />模型设置…</button>
        <button type="button" role="menuitem" disabled={!snapshot} onClick={() => openDialog('compute')}><Icon n="key" size={15} />隔离计算…</button>
        <button type="button" role="menuitem" disabled={!snapshot} onClick={() => { setMoreOpen(false); openLegacy('mandates') }}><Icon n="clock" size={15} />托付与暂停…</button>
        <button type="button" role="menuitem" disabled={!snapshot} onClick={() => openDialog('history')}><Icon n="history" size={15} />修改记录 / 历史版本…</button>
        <button type="button" role="menuitem" disabled={!snapshot} onClick={() => openDialog('history', { tab: 'runs' })}><Icon n="clock" size={15} />运行记录…</button>
        <button type="button" role="menuitem" disabled={!snapshot} onClick={() => { setMoreOpen(false); openLegacy('archive') }}><Icon n="folder" size={15} />取舍归档…</button>
        <button type="button" role="menuitem" onClick={() => openDialog('help')}><Icon n="book" size={15} />自检与帮助…</button>
        {!standalone ? <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); try { ctx?.layout?.selectPanel(null) } catch (e: any) { toast('暂时无法返回 DSH 对话：' + String(e?.message || e), 'error') } }}><Icon n="back" size={15} />返回 DSH 对话</button> : null}
        {standalone ? <button type="button" role="menuitem" disabled={!snapshot || exiting} onClick={quitApp}><Icon n="close" size={15} />{exiting ? '正在保存并退出…' : '退出 StoryOS'}</button> : null}
      </div>) : null}
    </div>
  </header>)

  const welcomePage = (<div className="r49-welcomepage" data-testid="welcome-page"><div className="r49-welcomeinner"><div className="r49-eyebrow">StoryOS · 本地写作</div><h1>铺好纸，接着写</h1><p className="r49-lead">一个以作品为中心的本地写作环境。你可以只是聊聊、安静地写，也可以带一部作品来问、来试写、来比较。没有配置模型时，读写、搜索、导出照常。</p><div className="r49-row" style={{ marginTop: 18 }}><button type="button" className="r49-primary" disabled={busy === 'create'} onClick={() => void createWork()} data-testid="welcome-write"><Icon n="pen" size={16} />直接写</button><button type="button" className="r49-line" onClick={openImportFile}><Icon n="upload" size={16} />导入书稿</button><button type="button" className="r49-soft" disabled={busy === 'create'} onClick={async () => { await createWork(); openChat(); bumpChatFocus() }}><Icon n="chat" size={16} />先聊聊</button></div><p className="r49-small" style={{ marginTop: 16 }}>已有作品时，会接着上次离开的书、章、段落与光标；旧稿与历史不会被示例覆盖。</p></div></div>)
  const fatalPage = (<div className="r49-welcomepage"><div className="r49-welcomeinner" role="alert"><div className="r49-eyebrow">StoryOS 未能打开</div><h1>暂时无法读取书桌</h1><p className="r49-lead">{fatal || '无法连接本地 StoryOS 服务'}</p><p className="r49-small" style={{ marginTop: 10 }}>已保存的正文不会被改动。请确认本机 StoryOS 服务仍在运行、数据目录可写，然后重试。</p><div className="r49-row" style={{ marginTop: 16 }}><button type="button" className="r49-primary" onClick={() => setBootTick((n: number) => n + 1)} data-testid="boot-retry">重试打开</button></div></div></div>)
  const loadingPage = (<div className="r49-welcomepage"><div className="r49-welcomeinner"><p className="r49-lead"><Spinner />正在打开你的书桌…</p></div></div>)

  return (<div className={'storyos-root r49-root'} ref={rootRef} data-nav={navAttr} data-nav-mode={navMode} data-chatwide={chatWide ? '1' : '0'} data-small={isSmall ? '1' : '0'} data-chat-overlay={chatOverlay ? '1' : '0'} data-chat-open={chatOpen ? '1' : '0'} data-storyos-ready={!loading && !fatal && !exited ? '1' : '0'} style={{ ['--r-size' as any]: fontSize + 'px' }}>
    <style>{CSS + '\n' + THEME}</style>
    {header}
    <input ref={fileRef} type="file" hidden accept=".txt,.md,.markdown,text/plain,text/markdown" onChange={onImportPick} aria-hidden="true" />
    {exited ? (<div className="r49-welcomepage"><div className="r49-welcomeinner" role="status"><div className="r49-eyebrow">StoryOS</div><h1>已保存并退出</h1><p className="r49-lead">正文、修订和未保存草稿都留在本机。现在可以关闭这个标签页，下次打开应用会接着写。</p><p className="r49-small" style={{ marginTop: 8 }}>数据位置：{health?.dataDir || '本机独立数据目录'}</p></div></div>) : fatal ? fatalPage : loading ? loadingPage : !snapshot ? welcomePage : (
      <div className={'r49-workspace' + (dragFiles ? ' r49-drop' : '')} onDragOver={onWorkspaceDragOver} onDragLeave={(e: any) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragFiles(false) }} onDrop={onWorkspaceDrop}>
        {view === 'desk' ? <Workspace app={app} /> : view === 'world' ? <WorldPanel app={app} /> : view === 'library' ? <LibraryPanel app={app} /> : <ComparePanel app={app} />}
        <ChatPanel app={app} />
      </div>)}
    {editorSelection?.text && editorSelection.box && view === 'desk' && !chatWide ? (<div className="r49-pop r49-selpop" role="toolbar" aria-label="选区动作" data-testid="selection-toolbar" style={{ left: Math.max(8, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1200) - 236, editorSelection.box.x - 60)), top: Math.max(68, editorSelection.box.y - 50) }}><button type="button" onMouseDown={(e: any) => e.preventDefault()} onClick={() => openChatWithSelection()} data-testid="sel-talk"><Icon n="cliptext" size={15} />带去聊聊</button><button type="button" onMouseDown={(e: any) => e.preventDefault()} onClick={() => { void saveSelectionAsIdea() }} data-testid="sel-idea"><Icon n="bookmark" size={15} />留作想法</button></div>) : null}
    {exitError ? (<div className="r49-exit-error" role="alert" data-testid="exit-error"><div><strong>未能安全退出</strong><span>{exitError}</span></div><div className="r49-row"><button type="button" className="r49-primary" disabled={exiting} onClick={() => void performQuit()} data-testid="exit-retry">{exiting ? '正在重试…' : '重试退出'}</button><button type="button" className="r49-line" onClick={() => setExitError('')}>留在书桌</button></div></div>) : null}
    {toasts.length ? (<div className="r49-toasts" aria-live="polite">{toasts.map((t: any) => <div key={t.id} className={'r49-toast ' + (t.type === 'error' ? 'error' : '')} role={t.type === 'error' ? 'alert' : 'status'}><span>{t.message}</span><button type="button" onClick={() => setToasts((prev: any[]) => prev.filter((x: any) => x.id !== t.id))} aria-label="关闭提示">知道了</button></div>)}</div>) : null}
    {dialog?.name === 'font' ? <FontDialog app={app} onClose={closeDialog} /> : null}
    {dialog?.name === 'rename' ? <RenameDialog app={app} onClose={closeDialog} /> : null}
    {dialog?.name === 'export' ? <ExportDialog app={app} onClose={closeDialog} /> : null}
    {dialog?.name === 'import' ? <ImportDialog app={app} onClose={() => { closeDialog(); setImportFile(null) }} initialFile={dialog.payload?.file || importFile} /> : null}
    {dialog?.name === 'history' ? <HistoryDialog app={app} onClose={closeDialog} initialTab={dialog.payload?.tab} /> : null}
    {dialog?.name === 'help' ? <HelpDialog app={app} onClose={closeDialog} /> : null}
    {dialog?.name === 'model' ? <LegacyPortal><ModelSettings onClose={() => { closeDialog(); void refreshHealth({ silent: true }) }} onChanged={() => { void refreshHealth(); void refreshPendingActions(workIdRef.current, { silent: true }) }} /></LegacyPortal> : null}
    {dialog?.name === 'compute' ? <LegacyPortal><ComputePanel workId={workId} onClose={closeDialog} onJumpParagraph={(pid: string) => { closeDialog(); jumpToParagraphInDesk(pid) }} /></LegacyPortal> : null}
    {legacySheet?.kind === 'trials' ? <LegacySheet title="试改与假设检验" onClose={() => setLegacySheet(null)} testid="trials-sheet"><Trials workId={workId} snapshot={snapshot} activeParagraphId={activeParagraphId} selection={editorSelection} refreshSnapshot={refreshSnapshot} toast={toast} onJumpParagraph={(pid: string) => { setLegacySheet(null); jumpToParagraphInDesk(pid) }} onSelectedTrialChange={(id: string | null) => trialPin(id)} /></LegacySheet> : null}
    {legacySheet?.kind === 'archive' ? <LegacySheet title="取舍归档" onClose={() => setLegacySheet(null)} testid="archive-sheet"><Archive workId={workId} toast={toast} refreshSnapshot={refreshSnapshot} /></LegacySheet> : null}
    {legacySheet?.kind === 'mandates' ? <LegacySheet title="托付与暂停" onClose={() => setLegacySheet(null)} testid="mandates-sheet"><Mandates workId={workId} snapshot={snapshot} activeParagraphId={activeParagraphId} refreshSnapshot={refreshSnapshot} toast={toast} setBusyGlobal={setBusy} onAuthorOperation={(opId: string) => pushOp(opId, undefined, '托付写入')} /></LegacySheet> : null}
  </div>)
}

export function createStoryOSClient(ReactImpl: any) { return { inject: ['slots', 'layout'], apply(_ctx: any) {} } }
export { Root }
