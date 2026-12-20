import React from 'react'
import { api, uid, base64FromBuffer, storageGet, storageSet } from '../api.ts'
import { useState, useEffect, useRef, useMemo } from '../ui.tsx'
import { Icon, Dialog, Spinner, ATT_LABEL, RUN_LABEL, runClass, fmtSize, bindingOfHealth, bindingReady, bindingMatches, msgCarryAllowed, carriedKey } from './common.tsx'

const TOOL_LABEL: Record<string, string> = { storyos_find_text: '查找原文', storyos_read_paragraph: '读取段落', storyos_read_chapter: '读取章节', storyos_world_lookup: '查看世界资料', storyos_materials_search: '查找资料', storyos_read_material: '读取资料', storyos_get_work_overview: '查看作品结构', storyos_read_candidate: '查看候选', storyos_start_draft_batch: '启动候选试写', storyos_replace_selection: '替换选句', storyos_adopt_candidate: '采用候选', storyos_record_utterance: '登记自述', storyos_remember_preference: '记住本书偏好', storyos_add_favorite: '收藏好句', storyos_create_mandate: '建立持续托付', storyos_create_delegated_batch: '派发后台候选', storyos_read_mandates: '查看托付与剩余额度', storyos_control_mandate: '控制托付', storyos_read_presence: '核实现场', storyos_read_changes: '查看章后变化', storyos_infer_changes: '联合推演变化', storyos_read_dimensions: '查看自定义维度', storyos_query_dimensions: '按当前任务查找保留维度', storyos_query_methods: '查找有效方法', storyos_control_dimension: '按作者决定保留/撤回维度', storyos_list_works: '查看可指定目标书', storyos_list_methods: '查看可继承的方法', storyos_grant_method: '把方法共享给指定书', storyos_revoke_method: '撤回方法借用', storyos_propose_dimension: '提出自定义维度', storyos_save_method: '保存方法', storyos_share_material: '共享材料', storyos_lookup_preferences: '查看本书偏好', storyos_forget_preference: '停用本书偏好', storyos_reread_character: '重读人物原文', storyos_recall_decisions: '找回取舍归档', storyos_reopen_archived: '按当时假设重新试改', storyos_read_environment: '了解运行环境与能力' }
function toolLabel(name: string) { return TOOL_LABEL[name] || (/^storyos_/.test(String(name || '')) ? '创作辅助操作' : String(name || '辅助操作')) }
/** 把真实工具回执改写成作者能读懂的一行；原始参数、编号与 JSON 只在“技术明细”展开后出现。 */
function friendlyToolResult(tc: any): string { const r = tc && tc.result; if (r && typeof r === 'object') { if (r.status === 'awaiting_author') return '等待你确认：' + String(r.title || r.summary || '这项操作'); const parts: string[] = []; const push = (s: any) => { const t = String(s || '').trim(); if (t && !parts.includes(t)) parts.push(t) }; if (r.summary && typeof r.summary === 'string') push(r.summary); if (r.message && typeof r.message === 'string') push(r.message); if (r.title && typeof r.title === 'string') push(r.title); if (r.keepReason && typeof r.keepReason === 'string') push(r.keepReason); if (Array.isArray(r.adopted)) push('写入 ' + r.adopted.length + ' 处'); if (Array.isArray(r.conflicts) && r.conflicts.length) push(r.conflicts.length + ' 处冲突保留未动'); if (Array.isArray(r.adopted) && r.adopted.length) return parts.join(' · '); if (r.created === true) push('已记录'); if (r.batchId) push('已建立试写批次'); if (r.proposalId) push('已生成布局提案'); if (r.entityId) push('对象已写入'); if (r.paragraphId) push('已写入段落'); if (r.favoriteId) push('已收藏'); if (Array.isArray(r.items)) push('返回 ' + r.items.length + ' 项'); return parts.length ? parts.join(' · ') : (tc.isError ? '没有成功，可在技术明细里查看原因' : '已完成') } if (typeof r === 'string' && r.trim()) return clip(r.replace(/\b(?:ent|op|run|gvw|conv|cand|batch|msg|p|ch)_[A-Za-z0-9]+\b/g, '（内部编号）'), 140); return tc && tc.isError ? '没有成功' : '已完成' }
function usageLine(usage: any): string { if (!usage || typeof usage !== 'object' || !Object.keys(usage).length) return '未返回（未知）'; const total = usage.totalTokens ?? usage.total_tokens ?? usage.total; const inp = usage.inputTokens ?? usage.promptTokens ?? usage.prompt_tokens; const out = usage.outputTokens ?? usage.completionTokens ?? usage.completion_tokens; if (total !== undefined || inp !== undefined || out !== undefined) return [inp !== undefined ? '输入 ' + inp : '', out !== undefined ? '输出 ' + out : '', total !== undefined ? '合计 ' + total : ''].filter(Boolean).join(' · '); return '已返回用量记录（未含常用汇总字段）' }
function friendlyError(err: any): string { const t = String(err || '').replace(/\b(?:act|rcpt|run|conv|ent|op|gvw|gv|grp|batch|cand|msg|dim|trial|arc|pref|mat|rev|work|p|ch)_[0-9a-z]{4,}\b/gi, '（内部编号）'); return t.length > 500 ? t.slice(0, 500) + '…' : t }
function clip(s: any, n = 240) { const t = typeof s === 'string' ? s : JSON.stringify(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t }
/** 把助手回复按空行/列表项拆成可单独带入的片段，偏移相对回复正文的 UTF-16 位置。只提供动作，不自动带入。 */
function carrySegments(content: string): { text: string, start: number, end: number }[] {
  const text = String(content || ''); const out: { text: string, start: number, end: number }[] = []
  const marker = /^\s*(?:第?[一二三四五六七八九十百0-9]+[种版个条样]?[、.．:：)）]|[一二三四五六七八九十][、.．)）]|[0-9]+[、.．)）]|[-*•·]|[（(][一二三四五六七八九十0-9]+[）)])\s*/
  const push = (s: number, e: number) => { let a = s, b = e; while (a < b && /\s/.test(text[a]!)) a++; while (b > a && /\s/.test(text[b - 1]!)) b--; if (b > a) { const seg = { text: text.slice(a, b), start: a, end: b }; if (!out.some(x => x.start === seg.start && x.end === seg.end)) out.push(seg) } }
  let segStart = 0; let pos = 0
  while (pos <= text.length) {
    let nl = text.indexOf('\n', pos); if (nl < 0) nl = text.length
    const line = text.slice(pos, nl); const blank = line.trim() === ''
    if (blank) { if (pos > segStart) push(segStart, pos); segStart = Math.min(text.length, nl + 1) }
    else if (marker.test(line) && pos > segStart) { push(segStart, pos); segStart = pos }
    if (nl >= text.length) { push(segStart, text.length); break }
    pos = nl + 1
  }
  return out
}

function fileToBase64(file: any): Promise<string> { return file.arrayBuffer().then((buf: ArrayBuffer) => base64FromBuffer(buf)) }
const SEND_LIMIT = 20000
const LONG_DRAFT_GUIDE = '请先完整阅读这份材料，再按我的请求回应。'
function textToBase64(text: string): string { const bytes = new TextEncoder().encode(String(text)); const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); return base64FromBuffer(buf as ArrayBuffer) }
function longDraftFilename(): string { const d = new Date(); const p = (n: number) => String(n).padStart(2, '0'); const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()); return '长对话输入-' + stamp + '-' + Math.random().toString(36).slice(2, 6) + '.txt' }

/** R49 第三轮：待作者决定的受保护建议（正式稿写入、长期规则或授权范围等）；普通候选试写与分析在授权预算内直接进行。
 *  建议只在生成时的当前接收方/授权版本内有效。旧建议 stale=true 时保留卡片与 confirm 供服务端再核对并拒绝（409 ACTION_RECEIVER_CHANGED），
 *  前端不跳过服务端校验，也不因点击而宣称已执行；处理失败或失效后清除 busy，中文错误严格来自后端。 */
function AuthorActionCard({ app, action }: any) {
  const a = action || {}; const status = String(a.status || 'pending'); const stale = status === 'pending' && a.stale === true
  const [busy, setBusy] = useState(''); const [err, setErr] = useState(''); const [showDetails, setShowDetails] = useState(status==='pending' && !!a.details?.itemCount); const errRef = useRef<any>(null)
  useEffect(() => { if (status === 'executed' || status === 'rejected') setErr('') }, [status])
  useEffect(() => { if (!err) return; try { errRef.current?.scrollIntoView({ block: 'nearest' }) } catch {} }, [err])
  const confirm = async () => { if (busy || status !== 'pending') return; setBusy('confirm'); setErr(''); try { await app.confirmAuthorAction(a.actionId) } catch (e: any) { setErr(e?.message || '确认没有成功，请稍后重试') } finally { setBusy('') } }
  const reject = async () => { if (busy || !(status === 'pending' || status === 'failed')) return; setBusy('reject'); setErr(''); try { await app.rejectAuthorAction(a.actionId) } catch (e: any) { setErr(e?.message || (status === 'failed' ? '收起没有成功，请稍后重试' : (stale ? '移除旧建议没有成功，请稍后重试' : '忽略没有成功，请稍后重试'))) } finally { setBusy('') } }
  const detailsText = typeof a.details === 'string' ? a.details : (a.details && typeof a.details === 'object' ? String(a.details.summary || a.details.text || a.details.note || '') : '')
  const staleText = stale ? friendlyError(a.staleMessage || '接收方或授权版本已变化，这条旧建议已失效，不会向当前服务发送原文；你的草稿、旧稿与已有成果都保留。') : ''
  const label = a.undone ? '已撤销' : status === 'executed' ? '已确认' : status === 'rejected' ? '已忽略' : status === 'failed' ? '未完成' : stale ? '已失效' : '待你确认'
  const tone = status === 'executed' ? 'ok' : status === 'rejected' ? '' : status === 'failed' ? 'err' : stale ? 'stale' : 'warn'
  return (<div className={'r49-actioncard ' + status + (stale ? ' stale' : '')} data-anchor-id={a.actionId ? 'act-' + a.actionId : undefined} data-testid="author-action-card" data-action-id={a.actionId} data-status={status} data-stale={stale ? 'true' : 'false'} data-stale-reason={stale && a.staleReason ? String(a.staleReason) : undefined} role="group" aria-label={(stale ? '已失效的旧建议：' : '需要你决定的建议：') + (a.title || '操作建议')}>
    <div className="r49-actionhead"><span className="r49-eyebrow">{stale ? '旧建议已失效' : status === 'pending' ? '需要你决定' : status === 'failed' ? '执行结果' : '这条建议的记录'}</span><span className={'r49-draft-state ' + tone} data-testid={stale ? 'author-action-stale' : undefined}>{label}</span></div>
    <strong className="r49-actiontitle">{a.title || '这项操作'}</strong>
    {a.summary ? <p className="r49-actionsummary">{a.summary}</p> : null}
    {stale ? <p className="r49-actionstale" role="note" data-testid="author-action-stale-note">{staleText}</p> : null}
    {(status === 'pending' || status === 'failed') ? (<div className="r49-row r49-actionbtns">
      {status === 'pending' ? <button type="button" className={stale ? 'r49-line r49-stale-check' : 'r49-primary'} disabled={!!busy} onClick={() => void confirm()} data-testid="author-action-confirm" title={stale ? '点此由服务端再次核对并拒绝；不会向当前服务发送原文，也不会启动任务或改动任何内容' : undefined}>{busy === 'confirm' ? (stale ? '正在核对…' : '正在执行…') : (stale ? '已失效，不会执行' : (a.confirmLabel || '确认'))}</button> : null}
      <button type="button" className="r49-line" disabled={!!busy} onClick={() => void reject()} data-testid="author-action-reject">{busy === 'reject' ? (stale ? '正在移除…' : '正在忽略…') : (status === 'failed' ? '知道了' : stale ? '移除旧建议' : '不用了')}</button>
      {detailsText ? <button type="button" className="r49-small" aria-expanded={showDetails} onClick={() => setShowDetails((v: boolean) => !v)}>{showDetails ? '收起详情' : '看详情'}</button> : null}
    </div>) : null}
    {err ? <div ref={errRef} className="r49-chat-error" role="alert" data-testid="author-action-error"><span>{friendlyError(err)}</span><button type="button" className="r49-line" onClick={() => setErr('')}>知道了</button></div> : null}
    {stale && status === 'pending' ? <p className="r49-small r49-actionstalehelp" data-testid="author-action-stale-help">这条建议不会向当前服务发送原文，也不会启动试写或改动正文、偏好与记录。点“已失效，不会执行”只让服务端再核对并拒绝；点“移除旧建议”收起这张旧卡。</p> : null}
    {status === 'pending' && !stale ? <p className="r49-small" data-testid="author-action-scope-note">确认前不会写入。切换服务后需重新选择。</p> : null}
    {status === 'executed' ? <p className="r49-actionresult" role="status" data-testid="author-action-result">已确认：{a.resultSummary || '操作已完成'}</p> : null}
    {status === 'rejected' ? <p className="r49-actionresult muted" role="status" data-testid="author-action-result">已忽略，不会执行。</p> : null}
    {status === 'failed' && !err ? <p className="r49-actionresult err" role="alert" data-testid="author-action-failed">没有完成：{friendlyError(a.error || '执行失败')}。这条建议不会自动再次执行；可以点“知道了”收起。</p> : null}
    {status==='pending' && showDetails && detailsText ? <div className="r49-actiondetails">{detailsText}</div> : null}
  </div>)
}

export function ChatPanel({ app }: any) {
  const { workId, snapshot, activeConvId, conversations, runs, convRunId, health } = app
  const [messages, setMessages] = useState<any[]>([])
  const [threadConv, setThreadConv] = useState<any>(null)
  const [loadErr, setLoadErr] = useState('')
  const [attachments, setAttachments] = useState<any[]>([])
  const [attErr, setAttErr] = useState('')
  const [sendErr, setSendErr] = useState<any>(null)
  const editRevision = useRef(0)
  const [sending, setSending] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [threadsOpen, setThreadsOpen] = useState(false)
  const [attachOpen, setAttachOpen] = useState(false)
  const [pop, setPop] = useState<any>(null)
  const [carryMenu, setCarryMenu] = useState<any>(null); const carryRef = useRef<any>(null)
  const [dragOver, setDragOver] = useState(false)
  const [recvOpen, setRecvOpen] = useState(false)
  const chatRef = useRef<any>(null); const taRef = useRef<any>(null); const fileRef = useRef<any>(null); const popRef = useRef<any>(null)
  const logWrapRef = useRef<any>(null); const stickRef = useRef(true); const anchorRef = useRef<any>(null); const userScrollAtRef = useRef(0); const layoutGuardRef = useRef(0); const layoutSigRef = useRef('')
  const [showJump, setShowJump] = useState(false)
  const [readingWidth,setReadingWidth] = useState<number>(()=>storageGet('storyos49:column',86))
  const [indexOpen,setIndexOpen] = useState(app.width>=1120)
  useEffect(()=>{if(app.width<980)setIndexOpen(false)},[app.width<980,app.chatWide])
  const [search,setSearch] = useState('')
  const [reading,setReading] = useState('')
  const [folded,setFolded] = useState<Set<string>>(()=>new Set())
  const [returnPoint,setReturnPoint] = useState<any>(null)
  const prompts = useMemo(()=>messages.filter((m:any)=>m.role==='user'),[messages])
  const markTurn = () => {
    const log=getLog()
    if(!log || !app.chatWide) return
    const top=log.getBoundingClientRect().top
    const turns=Array.from(log.querySelectorAll('.r49-user')) as HTMLElement[]
    const cur=turns.filter(t=>t.getBoundingClientRect().top<=top+36).pop() || turns[0]
    if(cur)setReading(cur.dataset.anchorId || '')
  }
  const jumpTo = (id:string) => {
    const el=getLog()
    const target=Array.from(el.querySelectorAll('.r49-user')).find((t:any)=>t.dataset.anchorId===id) as HTMLElement
    if(!target)return
    setReturnPoint(captureLogAnchor())
    userScrollAtRef.current=Date.now()
    stickRef.current=false
    el.scrollTop+=target.getBoundingClientRect().top-el.getBoundingClientRect().top-10
    anchorRef.current=captureLogAnchor()
    setReading(id)
    if(app.width<980)setIndexOpen(false)
    storageSet('storyos49:reading:'+activeConvId,anchorRef.current)
    target.focus({preventScroll:true})
  }
  const openPlan=(p:any)=>{
    app.setWorld({sketch:p.items.some((i:any)=>i.status==='proposed')?p.proposalId:'formal',view:'overview',filter:'all',selectedId:null,zoom:1,pan:{x:0,y:0}})
    app.setChatWide(false)
    if(app.isSmall)app.autoHideChat()
    app.setView('world')
  }
  const [convertingLong, setConvertingLong] = useState(false); const [longDraftState, setLongDraftState] = useState<any>(null)
  const pendingKey = activeConvId || ('work:' + workId)
  const pending = app.pendingFor(pendingKey)
  const draftKey = 'r49:chat:' + pendingKey
  const draft = app.getDraft(draftKey) || ''
  const draftLen = draft.length; const overLimit = draftLen > SEND_LIMIT
  const layoutSig = [app.chatOpen, app.chatWide, app.width, activeConvId, workId].join('|'); if (layoutSigRef.current !== layoutSig) { layoutSigRef.current = layoutSig; layoutGuardRef.current = Date.now() + 180 }
  const conv = (conversations || []).find((c: any) => c.id === activeConvId) || (threadConv && threadConv.id === activeConvId ? threadConv : null)
  const unbound = !!conv && !conv.workId
  const title = conv?.title ? conv.title : (() => { const first = messages.find((m: any) => m.role === 'user'); const t = (first?.content || draft || '').trim(); return t ? t.slice(0, 24) : '新对话' })()
  const activeRunId = activeConvId ? convRunId[activeConvId] : null
  const activeRun = activeRunId ? runs[activeRunId] : null
  const curBinding = bindingOfHealth(health); const canBindCarry = bindingReady(curBinding)
  const staleCarryNote = !canBindCarry ? '当前接收方尚未确认，暂时不能带入旧回复' : ''
  const receiverText = health?.route ? (health.route.provider ? health.route.provider + ' · ' : '') + (health.route.model || '') : (health?.modelStatus?.state === 'configured' ? '已配置模型' : '模型未配置')
  const modelReady = !!(health?.route && health.route.model) || health?.modelStatus?.state === 'configured'
  const metaForMessage = (m: any) => { const live = m.runId ? runs[m.runId] : null; const lm = live && live.message && live.message.id === m.id ? live.message.meta : null; return { ...(m.meta || {}), ...(lm || {}) } }
  const carryAllowedFor = (m: any) => { if (!m) return false; const st = m.runId && runs[m.runId] ? runs[m.runId].status : (m.status || 'done'); if (!['done', undefined, null].includes(st)) return false; return msgCarryAllowed(metaForMessage(m), curBinding) }
  const getLog = (): any => { try { return document.getElementById('r49-chatlog') } catch { return null } }
  const captureLogAnchor = () => {
    const el = getLog(); if (!el) return null
    const top = el.getBoundingClientRect().top; const width = el.clientWidth
    const items = Array.from(el.querySelectorAll('[data-anchor-id]')) as HTMLElement[]
    for (const item of items) { const r = item.getBoundingClientRect(); if (r.bottom > top + 2) return { id: item.getAttribute('data-anchor-id'), relTop: r.top - top, height: r.height, width, ratio: r.height > 0 ? Math.min(1, Math.max(0, (top - r.top) / r.height)) : 0 } }
    return null
  }
  const restoreLogPosition = (forceBottom = false) => {
    const el = getLog(); if (!el || el.clientHeight === 0) return
    if (forceBottom || stickRef.current) { el.scrollTop = el.scrollHeight; return }
    const a = anchorRef.current; if (!a || !a.id) return
    let target: HTMLElement | null = null
    try { const esc = (window as any).CSS && (window as any).CSS.escape ? (window as any).CSS.escape(String(a.id)) : String(a.id); target = el.querySelector('[data-anchor-id="' + esc + '"]') as HTMLElement | null } catch { target = null }
    if (!target) return
    const logTop = el.getBoundingClientRect().top; const r = target.getBoundingClientRect(); const currentRel = r.top - logTop; const max = Math.max(0, el.scrollHeight - el.clientHeight)
    let next = el.scrollTop + currentRel - Number(a.relTop || 0); const clampedDiff = Math.abs(next - Math.max(0, Math.min(max, next)))
    const widthChanged = Math.abs(el.clientWidth - Number(a.width || el.clientWidth)) > 1; const heightChanged = Math.abs(r.height - Number(a.height ?? r.height)) > 1.5
    if ((widthChanged && heightChanged) || clampedDiff > 1) {
      // 换宽/收放面板使长消息重排时按消息内相对位置保持同一段阅读；避免因旧像素位置被夹到底部。
      const ratio = Math.min(1, Math.max(0, Number(a.ratio) || 0)); next = el.scrollTop + currentRel + ratio * r.height
    }
    const bounded = Math.max(0, Math.min(max, next))
    if (Math.abs(bounded - el.scrollTop) > 0.5) el.scrollTop = bounded
    setShowJump((prev: boolean) => { const want = el.scrollTop < max - 1; return prev === want ? prev : want })
    if (el.clientHeight > 0) anchorRef.current = captureLogAnchor()
  }
  const onLogScroll = () => {
    const el = getLog(); if (!el || el.clientHeight === 0 || !app.chatOpen) return
    markTurn()
    const now = Date.now(); const userRecent = now - userScrollAtRef.current < 320; const layoutRecent = now < layoutGuardRef.current
    // 布局变化（窗口/侧栏/展开/收放/流式增高）造成的滚动事件不是作者上滚：粘底者继续贴底，阅读者保持锚点。
    if (!userRecent && (stickRef.current || layoutRecent)) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    stickRef.current = atBottom; anchorRef.current = atBottom ? null : captureLogAnchor()
    if (activeConvId) storageSet('storyos49:reading:'+activeConvId,anchorRef.current)
    setShowJump((prev: boolean) => prev === !atBottom ? prev : !atBottom)
  }
  const scrollLogToBottom = () => { if(activeConvId)storageSet('storyos49:reading:'+activeConvId,null);stickRef.current = true; anchorRef.current = null; setShowJump(false); const el = getLog(); if (el) el.scrollTop = el.scrollHeight }

  const loadNumber = useRef(0)
  const loadThread = async (cid: string, wid: string, silent = false) => {
    if (!cid) { setMessages([]); setThreadConv(null); return }
    try {
      const ticket=++loadNumber.current
      const th = await api('/chat/thread?conversationId=' + encodeURIComponent(cid) + '&workId=' + encodeURIComponent(wid))
      if (ticket!==loadNumber.current || app.activeConvIdRef.current !== cid) return
      app.mergeActions((th.messages || []).flatMap((m:any)=>m.actions || [])); setMessages(th.messages || []); setThreadConv(th.conversation || null); setLoadErr('')
      for (const m of th.messages || []) {
        if (m.role === 'assistant' && ['pending','streaming'].includes(m.status) && m.runId) void app.pollRun(m.runId,cid)
      }
    } catch (e: any) { if (app.activeConvIdRef.current===cid) setLoadErr('读取这段对话失败：' + (e.message || e)) }
  }
  const loadAttachments = async (cid: string, wid: string) => {
    if (!cid) { setAttachments([]); return }
    try { const r = await api('/chat/conversations/' + encodeURIComponent(cid) + '/attachments?workId=' + encodeURIComponent(wid)); if (app.activeConvIdRef.current !== cid) return; const list = r.attachments || []; setAttachments(list); setAttErr(''); app.syncAttachmentSelection(cid, list) } catch (e: any) { setAttErr('读取附件列表失败：' + (e.message || e)) }
  }
  useEffect(() => {
    if (!workId) return; if (!activeConvId) { setMessages([]); setThreadConv(null); setAttachments([]); setLoadErr(''); setAttErr(''); return }
    setMessages([]);setAttachments([]);setPop(null); setSendErr(null); setLongDraftState(null)
    setCarryMenu(null)
    void loadThread(activeConvId, workId); void loadAttachments(activeConvId, workId)
  }, [activeConvId, workId])
  useEffect(() => {
    setSearch('');setReading('');setReturnPoint(null)
    const saved = activeConvId ? storageGet<any>('storyos49:reading:'+activeConvId,null) : null
    stickRef.current=!saved;anchorRef.current=saved;setShowJump(!!saved)
  },[activeConvId,workId])
  useEffect(()=>{
    if(!app.chatWide)return
    const frame=requestAnimationFrame(()=>{ restoreLogPosition();markTurn() })
    return ()=>cancelAnimationFrame(frame)
  },[app.chatWide,readingWidth,indexOpen,messages.length])
  useEffect(() => { if (activeConvId && workId && app.threadVersion) void loadThread(activeConvId, workId, true) }, [app.threadVersion])
  useEffect(() => { if (activeConvId && workId) void loadAttachments(activeConvId, workId) }, [app.attachmentsTick])
  useEffect(() => { if (taRef.current && app.chatFocusTick) { try { taRef.current.focus() } catch {} } }, [app.chatFocusTick])
  useEffect(() => {
    let el: any = null; try { el = document.getElementById('r49-chatlog') } catch {}
    const mark = () => { userScrollAtRef.current = Date.now() }
    const onPointer = (e: any) => { if (e.target === el) mark() }
    const onMove = (e: any) => { if (e.buttons && el && (e.target === el || el.contains(e.target))) mark() }
    const onKey = (e: any) => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'].includes(e.key)) mark() }
    const onResize = () => { layoutGuardRef.current = Date.now() + 180 }
    if (el) { el.addEventListener('wheel', mark, { passive: true }); el.addEventListener('touchstart', mark, { passive: true }); el.addEventListener('touchmove', mark, { passive: true }); el.addEventListener('pointerdown', onPointer); el.addEventListener('keydown', onKey) }
    window.addEventListener('pointermove', onMove, { passive: true }); window.addEventListener('keydown', onKey); window.addEventListener('resize', onResize)
    return () => { if (el) { el.removeEventListener('wheel', mark); el.removeEventListener('touchstart', mark); el.removeEventListener('touchmove', mark); el.removeEventListener('pointerdown', onPointer); el.removeEventListener('keydown', onKey) } window.removeEventListener('pointermove', onMove); window.removeEventListener('keydown', onKey); window.removeEventListener('resize', onResize) }
  }, [activeConvId, workId, app.chatOpen])
  useEffect(() => {
    const onDown = (e: any) => { if (popRef.current && !popRef.current.contains(e.target)) setPop(null) }
    const onKey = (e: any) => { if (e.key === 'Escape' && pop) { setPop(null); try { window.getSelection()?.removeAllRanges() } catch {} } }
    window.addEventListener('mousedown', onDown); window.addEventListener('keydown', onKey); return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey) }
  }, [pop])
  useEffect(() => { if (threadsOpen) { const h = (e: any) => { if (e.target.closest && !e.target.closest('.r49-threads') && !e.target.closest('[data-act="threads"]')) setThreadsOpen(false) }; window.addEventListener('mousedown', h); return () => window.removeEventListener('mousedown', h) } }, [threadsOpen])
  // 粘性底部：只有本来就在底部（或刚发送新消息）时跟随输出；作者上滚阅读时保持锚点，不因轮询/流式/收放强制拉底。
  useEffect(() => {
    if (!app.chatOpen) return
    const el = getLog(); if (!el || el.clientHeight === 0) return
    if (!stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [messages, activeRun?.status, activeRun?.message?.content?.length, app.chatOpen, app.threadVersion, activeConvId, workId])
  // 宽度/侧栏/展开/收放/滚动容器或内容高度改变后：粘底者继续贴底，阅读者按消息锚点恢复同一可见位置。
  useEffect(() => {
    if (!app.chatOpen) return
    const el = getLog(); const wrap = logWrapRef.current; if (!el || !wrap) return
    let raf: any = null; const schedule = () => { if (raf) cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { raf = null; restoreLogPosition() }) }
    let ro: any = null; if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(schedule); ro.observe(wrap); ro.observe(el) }
    schedule(); const t = setTimeout(schedule, 100)
    return () => { if (ro) ro.disconnect(); if (raf) cancelAnimationFrame(raf); clearTimeout(t) }
  }, [activeConvId, workId, app.chatOpen, app.chatWide, app.width, messages.length])
  useEffect(() => { if (!carryMenu) return; const onDown = (e: any) => { if (carryRef.current && !carryRef.current.contains(e.target) && !(e.target.closest && e.target.closest('[data-testid="carry-open"]'))) setCarryMenu(null) }; const onKey = (e: any) => { if (e.key === 'Escape') setCarryMenu(null) }; window.addEventListener('mousedown', onDown); window.addEventListener('keydown', onKey); return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey) } }, [carryMenu])

  const update = (patch: any) => app.updatePendingFor(pendingKey, patch)
  const supportsCarried = health?.capabilities?.carriedExcerpts === true
  const selectedAttachments = useMemo(() => (attachments || []).filter((a: any) => (pending.attachmentIds || []).includes(a.attachmentId) && a.status === 'ready' && a.deliveryMode !== 'off'), [attachments, pending.attachmentIds])

  const uploadFiles = async (files: any[]) => {
    if (!files || !files.length || uploading) return
    const ok = files.filter((f: any) => (/\.(txt|md|markdown|png)$/i.test(f.name) || ['image/png', 'text/plain', 'text/markdown'].includes(f.type)))
    if (!ok.length) { app.toast('这里接收 TXT、Markdown 或 PNG 参考文件', 'error'); return }
    setUploading(true); setAttErr('')
    try {
      const cid = await app.ensureConversation()
      const added: string[] = []
      for (const f of ok) {
        try { const b64 = await fileToBase64(f); const mime = f.type || (/[.]png$/i.test(f.name) ? 'image/png' : /[.]md$/i.test(f.name) || /[.]markdown$/i.test(f.name) ? 'text/markdown' : 'text/plain'); const r = await api('/chat/conversations/' + encodeURIComponent(cid) + '/attachments', { method: 'POST', body: { workId, filename: f.name, base64: b64, mime, scope: 'temp' } }); const att = r?.attachment || r?.view || r; if (att?.attachmentId && att.status === 'ready' && att.deliveryMode !== 'off') added.push(att.attachmentId); if (att?.status === 'failed') app.toast('「' + f.name + '」读取失败：' + (att.failure?.message || '格式不受支持'), 'error') }
        catch (e: any) { app.toast('添加「' + f.name + '」失败：' + (e.message || e), 'error') }
      }
      await app.refreshConversations()
      if (added.length) app.updatePendingFor(cid, (prev: any) => ({ attachmentIds: Array.from(new Set([...(prev.attachmentIds || []), ...added])) }))
      setAttachOpen(true)
      if (app.activeConvIdRef.current === cid) await loadAttachments(cid, workId); else app.bumpAttachmentsTick()
    } finally { setUploading(false) }
  }

  useEffect(() => { if (app.attachFilesRef) app.attachFilesRef.current = uploadFiles })

  const removeAttachment = async (a: any) => {
    try { await api('/dialogue-attachments/' + a.attachmentId + '?workId=' + encodeURIComponent(workId || ''), { method: 'DELETE' }); app.updatePendingFor(pendingKey, (prev: any) => ({ attachmentIds: (prev.attachmentIds || []).filter((x: string) => x !== a.attachmentId) })); if (activeConvId) await loadAttachments(activeConvId, workId) } catch (e: any) { setAttErr('移除附件失败：' + e.message) }
  }
  const setMode = async (a: any, mode: string) => {
    try { const r = await api('/dialogue-attachments/' + a.attachmentId + '/delivery-mode', { method: 'POST', body: { mode, workId } }); const na = r.attachment; setAttachments((prev: any[]) => prev.map((x: any) => x.attachmentId === a.attachmentId ? { ...x, ...na } : x)); if (mode === 'off') app.updatePendingFor(pendingKey, (prev: any) => ({ attachmentIds: (prev.attachmentIds || []).filter((id: string) => id !== a.attachmentId) })); if (mode !== 'off' && na?.deliveryBoundReceiver) app.updatePendingFor(pendingKey, (prev: any) => ({ attachmentIds: Array.from(new Set([...(prev.attachmentIds || []), a.attachmentId])) })); app.toast(mode === 'once' ? '这份材料仅随下一条送出' : mode === 'always' ? '这份材料持续交给当前接收方，直到你改回' : '已改为不带这份材料') } catch (e: any) { setAttErr('切换发送方式失败：' + e.message) }
  }
  const saveAsMaterial = async (a: any) => { try { const r = await api('/dialogue-attachments/' + a.attachmentId + '/scope', { method: 'POST', body: { scope: 'book_material', workId } }); app.toast('已留作本书资料'); if (activeConvId) await loadAttachments(activeConvId, workId); app.bumpLibraryTick() } catch (e: any) { setAttErr('存为本书资料失败：' + e.message) } }
  const toggleAttach = (a: any) => { if (a.status !== 'ready' || a.deliveryMode === 'off') { app.toast(a.deliveryMode === 'off' ? '这份材料当前为“不带”；先切到仅下一次或持续，才会随消息送出' : '这份材料尚未就绪，不能随消息发送', 'info'); return } app.updatePendingFor(pendingKey, (prev: any) => { const has = (prev.attachmentIds || []).includes(a.attachmentId); return { attachmentIds: has ? prev.attachmentIds.filter((id: string) => id !== a.attachmentId) : [...(prev.attachmentIds || []), a.attachmentId] } }) }

  /** 长草稿显式转为本次材料：原文按 UTF-8 逐字上传为 temp text/plain，只有材料 ready 且已加入本条待发后才替换输入为短引导语；任何失败保留/恢复原文，不自动调用模型。 */
  const convertLongDraftToMaterial = async () => {
    if (convertingLong) return
    const rawSnapshot = app.getDraft(draftKey) || draft || ''
    const charCount = rawSnapshot.length
    if (!charCount) { setLongDraftState({ kind: 'err', text: '当前输入是空的，没有可转为材料的文字。' }); return }
    setConvertingLong(true); setLongDraftState(null); setSendErr(null)
    try {
      let cid: string
      try { cid = await app.ensureConversation() } catch (e: any) { throw new Error('无法创建当前作品的对话：' + (e?.message || e)) }
      const cidKey = 'r49:chat:' + cid
      const rawNow = app.getDraft(cidKey) || app.getDraft(draftKey) || rawSnapshot
      if (!rawNow) throw new Error('输入框里已经没有可保存的原文')
      const filename = longDraftFilename()
      const r: any = await api('/chat/conversations/' + encodeURIComponent(cid) + '/attachments', { method: 'POST', body: { workId, filename, base64: textToBase64(rawNow), mime: 'text/plain', scope: 'temp' } })
      const att = r?.attachment || r?.view || r
      if (!att || !att.attachmentId) throw new Error(r?.error?.message || '本机服务没有返回材料记录')
      if (r?.ok === false || att.status !== 'ready') throw new Error(att?.failure?.message || '材料没有读取成功，尚未就绪')
      let usable: any = att
      if (usable.deliveryMode === 'off') { try { const modeRes: any = await api('/dialogue-attachments/' + usable.attachmentId + '/delivery-mode', { method: 'POST', body: { mode: 'once', workId } }); if (modeRes?.attachment) usable = modeRes.attachment } catch {} }
      if (usable.status !== 'ready' || usable.deliveryMode === 'off') throw new Error('材料已保存在本机列表，但当前接收方尚未确认，不能随这条消息交给模型；请先确认模型服务，再在材料列表里勾选这份材料，原文仍完整保留在输入框')
      app.updatePendingFor(cid, (prev: any) => ({ attachmentIds: Array.from(new Set([...(prev.attachmentIds || []), usable.attachmentId])) }))
      await loadAttachments(cid, workId)
      // 只有材料就绪并已选入本条之后才动输入。若上传期间作者又改了输入，保留新输入，不覆盖。
      const currentRaw = app.getDraft(cidKey) || app.getDraft(draftKey) || ''
      const sameAsUploaded = currentRaw === rawNow || (draftKey !== cidKey && app.getDraft(draftKey) === rawNow && !app.getDraft(cidKey))
      const matName = String(usable.filename || filename)
      if (sameAsUploaded) {
        app.setDraft(cidKey, LONG_DRAFT_GUIDE)
        try { await app.flushDraftKey(cidKey) } catch (e: any) { app.setDraft(cidKey, rawNow); throw new Error('材料已保存，但新的引导草稿没有写入本机；已恢复你的长原文（' + charCount.toLocaleString('zh-CN') + ' 字），材料也在待发列表中') }
        if (draftKey !== cidKey) { try { const oldVal = app.getDraft(draftKey); if (oldVal === rawNow || oldVal === LONG_DRAFT_GUIDE) { app.setDraft(draftKey, ''); await app.flushDraftKey(draftKey) } } catch {} }
        setLongDraftState({ kind: 'ok', text: '原文已完整保存在本次材料「' + matName + '」里（' + rawNow.length.toLocaleString('zh-CN') + ' 字），只随下一条交给当前接收方；现在没有调用模型。可以在输入框补充简短请求后发送。' })
        app.toast('长原文已转为本次材料；还没有调用模型')
        setTimeout(() => { try { taRef.current?.focus(); const n = (taRef.current?.value || '').length; try { taRef.current?.setSelectionRange(n, n) } catch {} } catch {} }, 0)
      } else {
        setLongDraftState({ kind: 'ok', text: '原文已完整保存在本次材料「' + matName + '」里（' + rawNow.length.toLocaleString('zh-CN') + ' 字），只随下一条交给当前接收方；你新输入的内容仍在输入框，没有被覆盖。' })
        app.toast('长原文已转为本次材料；新输入仍保留')
      }
    } catch (e: any) {
      setLongDraftState({ kind: 'err', text: '未能转为本次材料：' + (e?.message || e) + '。你的原文仍完整保留在输入框里（' + charCount.toLocaleString('zh-CN') + ' 字），可重试或继续编辑。' })
    } finally { setConvertingLong(false) }
  }
  const send = async () => {
    if (sending) return
    const rawBefore = app.getDraft(draftKey) || ''
    const curDraft = rawBefore.trim()
    if (!curDraft && !(pending.carriedExcerpts || []).length) { setSendErr({ message: '先写下想说的话，再发送。' }); try { taRef.current?.focus() } catch {} ; return }
    // 超过单条硬上限时不在前端偷偷截断、也不发出请求：保留完整草稿并呈现同一“转为本次材料”入口。
    if (rawBefore.length > SEND_LIMIT) { setSendErr(null); try { taRef.current?.focus() } catch {} ; return }
    // Capture the author's decision before creating a conversation or waiting for the service.
    const pp = app.pendingFor(pendingKey)
    const paragraphAtClick = app.activeParagraphIdRef.current
    const receiverAtClick = bindingOfHealth(health)
    const revision = editRevision.current
    setSending(true); setSendErr(null)
    let cid: string
    try { cid = await app.ensureConversation() } catch (e: any) { setSending(false); setSendErr({ message: '创建对话失败：' + (e.message || e) }); return }
    try {
      // 发送前再向本机服务核对当前接收方与代次；Root 会同步把所有会话里不匹配的旧带入移入“已暂停”，这里再按最新结果过滤一次，过期的绝不进请求。
      const fresh = await app.refreshHealth({ silent: true, noBump: true, quiet: true })
      const curB = bindingOfHealth(fresh || app.health)
      if (!fresh || (bindingReady(receiverAtClick) && !bindingMatches(receiverAtClick, curB)) || app.workIdRef.current!==workId) {
        setSendErr({message:'接收方已变化或暂时无法确认，未发送。请核对后重试。'})
        return
      }
      const activeNow = (pp.carriedExcerpts || []).filter((c: any) => bindingMatches(c.binding, curB))
      if (activeNow.length !== (pp.carriedExcerpts || []).length) {
        setSendErr({message:'选段授权已变化，未发送。请重新选择。'})
        return
      }
      const curDraft2 = curDraft
      const carriedFinal = activeNow
      const atts = (attachments || []).filter((a: any) => (pp.attachmentIds || []).includes(a.attachmentId) && a.status === 'ready' && a.deliveryMode !== 'off').map((a: any) => a.attachmentId)
      const supportsNow = (fresh || health)?.capabilities?.carriedExcerpts === true
      let text = curDraft2
      if (carriedFinal.length && !supportsNow) {
        text = carriedFinal.map((c: any) => '〔引用你上一条回复里的原文〕\n' + c.text).join('\n\n') + '\n\n' + (curDraft2 || (carriedFinal.length === 1 ? '接着这一段继续。' : '接着这些段落继续。'))
      } else if (!curDraft2) { text = carriedFinal.length === 1 ? '接着这一段继续。' : '接着这些段落继续。' }
      const sel = pp.selection && pp.selection.text ? { paragraphId: pp.selection.paragraphId, start: pp.selection.start, end: pp.selection.end, text: pp.selection.text } : null
      const body: any = { conversationId: cid, workId, text, sketch:pp.sketch ? {id:pp.sketch.id,version:pp.sketch.version,itemId:pp.sketch.itemId}:undefined, selection: sel, currentParagraphId: pp.includeCurrent === false ? null : paragraphAtClick, intendedReceiver: curB, selectedTrialId: pp.trialId || null, selectedEntityIds: (pp.entityRefs || []).map((e: any) => e.id), selectedRelationIds: (pp.relationRefs || []).map((r: any) => r.id), attachmentIds: atts, carriedExcerpts: carriedFinal.map((c: any) => ({ messageId: c.messageId, text: c.text, start: c.start, end: c.end, binding: c.binding })), autoGenerated: false }
      // Reuse the server's idempotent message id if the browser lost the receipt.
      const retryKey = 'r49:inflight:' + cid
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body))))).join('.')
      let prior: any = null
      try { prior = JSON.parse(sessionStorage.getItem(retryKey) || 'null') } catch {}
      body.clientMessageId = prior?.digest === digest ? prior.id : uid('msg')
      try { sessionStorage.setItem(retryKey, JSON.stringify({digest, id:body.clientMessageId})) } catch {}
      let r: any
      try {
        try { r = await api('/chat/send', { method: 'POST', body }) }
        catch (err: any) {
          if (err.status >= 400 && err.status < 500) throw err
          const th = await api('/chat/thread?conversationId='+encodeURIComponent(cid)+'&workId='+encodeURIComponent(workId)).catch(()=>null)
          const i = th?.messages?.findIndex((m:any)=>m.role==='user' && m.id===body.clientMessageId)
          const reply = i >= 0 ? th.messages[i+1] : null
          if (!reply?.runId || reply.role !== 'assistant') {
            setSendErr({message:'没有收到发送回执。重试原消息会先核对是否已送达。'})
            return
          }
          r = {runId:reply.runId, userMessageId:body.clientMessageId, assistantMessageId:reply.id}
        }
      } catch (e: any) {
        const code = String(e?.code || '')
        if (code.startsWith('CARRIED_EXCERPT') || /CARRIED_EXCERPT_/.test(String(e?.message || ''))) {
          const moved = app.pauseActiveCarried ? app.pauseActiveCarried(cid, '接收方或授权已变化') : 0
          app.toast('旧带入已暂停；草稿保留，请在当前服务的新回复中重新选择。', 'info')
          setSendErr({ message: (moved ? '已把 ' + moved + ' 段旧带入移入“已暂停”，没有发送。' : '') + '所引助手回复来自之前的接收方或授权版本，当前接收方不能再收到它；草稿保留，请在当前服务的新回复中重新选择。', code })
        } else if (code === 'MESSAGE_TOO_LONG') { setSendErr(null); setLongDraftState({ kind: 'err', text: '消息没有发出：' + (e?.message || '单条消息超过上限') + '。你的输入仍完整保留在输入框里，可把它转为本次材料再发送。' }) } else setSendErr({ message: '消息没有发出：' + (e?.message || e), code })
        return
      }
      try { sessionStorage.removeItem(retryKey) } catch {}
      const sentRaw = rawBefore
      app.setConvRunId(cid, r.runId)
      app.pollRun(r.runId, cid, { fresh: true })
      void app.refreshConversations()
      const keepAlways = (attachments || []).filter((a: any) => a.deliveryMode === 'always' && a.status === 'ready' && !a.removedAt && !(a.deliveryPausedAt || a.deliveryPausedReason) && (pp.attachmentIds || []).includes(a.attachmentId)).map((a: any) => a.attachmentId)
      app.updatePendingFor(cid, (current:any) => {
        const patch:any = {}
        for (const k of ['selection','trialId','trialLabel','includeCurrent','sketch']) {
          if (current[k] === pp[k]) patch[k] = k === 'includeCurrent' ? true : null
        }
        for (const k of ['carriedExcerpts','entityRefs','relationRefs','attachmentIds']) {
          patch[k] = (current[k] || []).filter((v:any)=>!(pp[k] || []).includes(v) || (k === 'attachmentIds' && keepAlways.includes(v)))
        }
        return patch
      })
      if(editRevision.current===revision || app.activeConvIdRef.current!==cid) await app.clearDraftAfterSend('r49:chat:' + cid, sentRaw)
      const optimisticUser = { id: r.userMessageId || uid('msg'), role: 'user', content: text, context: { selection: sel, carriedExcerpts: carriedFinal.map((c: any) => ({ messageId: c.messageId, text: c.text, start: c.start, end: c.end })), entityReferences: (pp.entityRefs || []).map((e: any) => ({ ...e })), relationReferences: (pp.relationRefs || []) } }
      const optimisticAssist = { id: r.assistantMessageId || uid('msg'), role: 'assistant', content: '', status: 'pending', runId: r.runId }
      if (app.activeConvIdRef.current === cid) { storageSet('storyos49:reading:'+cid,null); stickRef.current = true; anchorRef.current = null; setShowJump(false); setLongDraftState(null); setMessages((prev: any[]) => prev.some((m: any) => m.id === optimisticUser.id) ? prev : [...prev, optimisticUser, optimisticAssist]) }
      app.bumpThread()
      if (atts.length) app.bumpAttachmentsTick()
    } finally { setSending(false); if (app.activeConvIdRef.current === cid) taRef.current?.focus() }
  }
  const stopRun = async (rid: string) => { if (!rid) return; try { await api('/chat/runs/' + rid + '/cancel', { method: 'POST', body: { reason: '作者停止' } }); app.pollRun(rid, activeConvId, { fresh: true }); app.toast('已请求停止；已收到的文字保留') } catch (e: any) { setSendErr({ message: '停止失败：' + e.message }) } }

  const staleToastAt = useRef(0)
  const staleCarryToast = () => { const now = Date.now(); if (now - staleToastAt.current > 2500) { staleToastAt.current = now; app.toast('这条回复来自之前的服务或尚未完成，仅本机可看，不能带给当前接收方；请在当前服务的新回复中重新选择。', 'info') } }
  const bindingSnapshot = () => ({ receiverId: curBinding.receiverId, receiverConfirmed: true, receiverGeneration: curBinding.receiverGeneration })
  const onAssistantMouseUp = (e: any) => {
    try {
      const sel = window.getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) { setPop(null); return }
      const range = sel.getRangeAt(0); const node = range.commonAncestorContainer; const el = node.nodeType === 3 ? node.parentElement : node as Element; const host = el && el.closest ? el.closest('[data-msg-body]') : null
      if (!host || !host.contains(range.startContainer) || !host.contains(range.endContainer)) { setPop(null); return }
      const text = range.toString(); if (!text.trim()) { setPop(null); return }
      const messageId = host.getAttribute('data-msg-id'); const target = messages.find((x: any) => x.id === messageId)
      if (!target || !canBindCarry || !carryAllowedFor(target)) { setPop(null); staleCarryToast(); try { window.getSelection()?.removeAllRanges() } catch {} ; return }
      const pre = document.createRange(); pre.selectNodeContents(host); pre.setEnd(range.startContainer, range.startOffset); const start = pre.toString().length; const end = start + text.length
      const rect = range.getBoundingClientRect()
      setPop({ messageId, start, end, text, x: rect.left + rect.width / 2, y: rect.top })
    } catch { setPop(null) }
  }
  const openCarryMenu = (e: any, m: any, content: string) => { const target = messages.find((x: any) => x.id === m.id); if (!target || !canBindCarry || !carryAllowedFor(target)) { staleCarryToast(); return } if (!content || !String(content).trim()) return; const segs = carrySegments(content); if (!segs.length) { app.toast('这条回复没有可带入的文字'); return } const rect = e.currentTarget.getBoundingClientRect(); const w = Math.min(340, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 24); const left = Math.max(10, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1200) - w - 10, rect.left - w * 0.55)); const estH = Math.min(300, 86 + segs.length * 54); const vh = typeof window !== 'undefined' ? window.innerHeight : 900; const top = rect.top > estH + 20 ? Math.max(70, rect.top - estH - 8) : Math.min(vh - 140, rect.bottom + 6); setPop(null); setCarryMenu({ messageId: m.id, segments: segs, left, top, width: w }) }
  const carryOption = (messageId: string, seg: any) => { const target = messages.find((x: any) => x.id === messageId); if (!target || !canBindCarry || !carryAllowedFor(target)) { setCarryMenu(null); staleCarryToast(); return } const item: any = { messageId, text: seg.text, start: seg.start, end: seg.end, binding: bindingSnapshot(), createdAt: new Date().toISOString(), receiverLabel: receiverText }; app.updatePendingFor(pendingKey, (prev: any) => { const exists = (prev.carriedExcerpts || []).some((c: any) => carriedKey(c) === carriedKey(item)); const paused = (prev.pausedCarriedExcerpts || []).filter((x: any) => carriedKey(x) !== carriedKey(item)); return exists ? { pausedCarriedExcerpts: paused } : { carriedExcerpts: [...(prev.carriedExcerpts || []), item], pausedCarriedExcerpts: paused } }); setCarryMenu(null); try { window.getSelection()?.removeAllRanges() } catch {} ; app.toast('已带入本次待发：只含你点的这一项，仅随下一条交给当前接收方（' + receiverText + '）'); try { taRef.current?.focus() } catch {} }
  const carry = () => { if (!pop) return; const target = messages.find((x: any) => x.id === pop.messageId); if (!target || !canBindCarry || !carryAllowedFor(target)) { setPop(null); staleCarryToast(); return } const item: any = { messageId: pop.messageId, text: pop.text, start: pop.start, end: pop.end, binding: bindingSnapshot(), createdAt: new Date().toISOString(), receiverLabel: receiverText }; app.updatePendingFor(pendingKey, (prev: any) => { const exists = (prev.carriedExcerpts || []).some((c: any) => carriedKey(c) === carriedKey(item)); const paused = (prev.pausedCarriedExcerpts || []).filter((x: any) => carriedKey(x) !== carriedKey(item)); return exists ? { pausedCarriedExcerpts: paused } : { carriedExcerpts: [...(prev.carriedExcerpts || []), item], pausedCarriedExcerpts: paused } }); setPop(null); try { window.getSelection()?.removeAllRanges() } catch {} ; app.toast('已带入本次待发：只含你选中的这一部分原文，仅随下一条交给当前接收方（' + receiverText + '）'); try { taRef.current?.focus() } catch {} }

  if (!workId) return null
  const activeCarried = (pending.carriedExcerpts || []).filter((c: any) => c && c.binding && bindingMatches(c.binding, curBinding))
  const chips: any[] = []
  if(pending.sketch) chips.push({key:'sketch',label:'草图 · '+pending.sketch.title,onRemove:()=>update({sketch:null})})
  if (pending.selection && pending.selection.text) {
    const pid = pending.selection.paragraphId; let idx = 0, label = '正文' ; for (const c of (snapshot?.chapters || [])) { const i = (c.paragraphs || []).findIndex((p: any) => p.id === pid); if (i >= 0) { idx = i + 1; label = '第 ' + idx + ' 段'; break } }
    chips.push({ key: 'sel', cls: '', label: '选区 · ' + label, text: pending.selection.text, onRemove: () => update({ selection: null }) })
  }
  if (pending.includeCurrent !== false) {
    const pid = app.activeParagraphId; let label = ''
    for (const c of (snapshot?.chapters || [])) { const i = (c.paragraphs || []).findIndex((p: any) => p.id === pid); if (i >= 0) { const t = String(app.getParaText(pid) || '').trim(); label = '当前段落 · 第 ' + (i + 1) + ' 段' + (t ? '「' + t.slice(0, 14) + (t.length > 14 ? '…' : '') + '」' : '（空）'); break } }
    if (label) chips.push({ key: 'cur', cls: '', label, text: '', onRemove: () => update({ includeCurrent: false }) })
  }
  for (const c of activeCarried) { const ck = carriedKey(c); chips.push({ key: 'carry-' + ck, tid: 'carried-active', cls: 'carry', label: '带入原文 · 仅本次 → ' + receiverText, text: c.text, onRemove: () => update({ carriedExcerpts: (pending.carriedExcerpts || []).filter((x: any) => carriedKey(x) !== ck) }) }) }
  for (const c of (pending.pausedCarriedExcerpts || [])) { const ck = carriedKey(c); chips.push({ key: 'paused-' + ck + '-' + (c.pausedAt || ''), tid: 'carried-paused', cls: 'paused', label: '旧带入已暂停 · 接收方已变化', text: c.text, title: '旧带入已暂停，不会发送。' + (c.pausedReason ? '原因：' + c.pausedReason + '。' : '') + '草稿保留，可在当前服务的新回复中重新选择。', onRemove: () => update({ pausedCarriedExcerpts: (pending.pausedCarriedExcerpts || []).filter((x: any) => carriedKey(x) !== carriedKey(c)) }) }) }
  for (const e of (pending.entityRefs || [])) { chips.push({ key: 'ent-' + e.id, cls: '', label: '对象 · ' + e.name, text: e.summary || '', onRemove: () => update({ entityRefs: (pending.entityRefs || []).filter((x: any) => x.id !== e.id) }) }) }
  for (const r of (pending.relationRefs || [])) { chips.push({ key: 'rel-' + r.id, cls: '', label: '关系 · ' + (r.name || r.label || r.id), text: r.summary || '', onRemove: () => update({ relationRefs: (pending.relationRefs || []).filter((x: any) => x.id !== r.id) }) }) }
  if (pending.trialId) { chips.push({ key: 'trial', cls: 'warn', label: '试改 · ' + (pending.trialLabel || pending.trialId), text: '', onRemove: () => update({ trialId: null, trialLabel: null }) }) }
  for (const a of selectedAttachments) { chips.push({ key: 'att-' + a.attachmentId, cls: '', label: '附件 · ' + a.filename + (a.deliveryMode === 'always' ? '（持续）' : '（仅下一次）'), text: '', onRemove: () => update({ attachmentIds: (pending.attachmentIds || []).filter((x: string) => x !== a.attachmentId) }) }) }

  const allActions = Object.values(app.actionsById || {}) as any[]
  const convActions = allActions.filter((a: any) => { if (!a) return false; if (a.workId && a.workId !== workId) return false; if (a.conversationId) return a.conversationId === activeConvId; if (a.runId) { if (messages.some((m: any) => m.role === 'assistant' && m.runId === a.runId)) return true; const rr0 = runs[a.runId]; return !!(rr0 && rr0.conversationId === activeConvId) } return false }).sort((a: any, b: any) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  const actionForRun = (runId: any) => convActions.filter((a: any) => a.runId === runId)
  const orphanActions = convActions.filter((a: any) => !messages.some((m: any) => m.role === 'assistant' && m.runId && m.runId === a.runId))
  return (<aside className={'r49-chat' + (dragOver ? ' r49-drop' : '')} aria-label="创作对话" data-testid="chat-panel" ref={chatRef} hidden={!app.chatOpen}
    style={{'--r49-reading':readingWidth+'%'} as any} data-index={app.chatWide && indexOpen?'1':'0'}
    onDragOver={(e: any) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) { e.preventDefault(); setDragOver(true) } }}
    onDragLeave={(e: any) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false) }}
    onDrop={(e: any) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); setDragOver(false); void uploadFiles(Array.from(e.dataTransfer.files)) } }}>
    {app.chatWide && indexOpen && <div className="r49-index" role="navigation" aria-label="我的发言">
      <div className="r49-row"><strong>我的发言</strong><span className="r49-grow"/><button onClick={()=>setIndexOpen(false)} aria-label="隐藏发言索引"><Icon n="close"/></button></div>
      <input type="search" value={search} placeholder="查找我的话" aria-label="查找我的话" onChange={e=>setSearch(e.target.value)}/>
      <div className="r49-index-list">{prompts.map((m:any,i:number)=>{
        const value=String(m.content||'').trim().replace(/\s+/g,' ')
        const hit=value.toLowerCase().indexOf(search.toLowerCase().trim())
        if(hit<0)return null
        const start=Math.max(0,hit-8)
        return <button key={m.id} title={value.slice(0,180)} aria-current={reading===m.id?'true':undefined} onClick={()=>jumpTo(m.id)}>
          <small>{String(i+1).padStart(2,'0')}</small><span>{start?'…':''}{value.slice(start,start+48)||'带入的材料'}</span>
        </button>
      })}</div>
    </div>}
    <div className="r49-chat-head">
      {app.chatWide && <button className="r49-line" aria-expanded={indexOpen} onClick={()=>setIndexOpen(!indexOpen)}>发言索引</button>}
      <button type="button" className="r49-threadbtn" data-act="threads" aria-haspopup="listbox" aria-expanded={threadsOpen} title={'切换对话 · ' + title} onClick={() => setThreadsOpen((v: boolean) => !v)} data-testid="thread-title"><Icon n="history" size={15} /><span className="r49-threadname">{title}</span></button>
      <button type="button" className="r49-raise" onClick={app.newConversation} aria-label="新对话" title="新建当前作品的对话" data-testid="chat-new"><Icon n="plus" size={15} />新对话</button>
      <button type="button" className="r49-ib" aria-label={app.chatWide ? '返回工作区' : '展开对话'} title={app.chatWide ? '返回工作区' : '展开为纯对话'} onClick={() => app.setChatWide(!app.chatWide)} data-testid="chat-wide"><Icon n={app.chatWide ? 'back' : 'expand'} /></button>
      <button type="button" className="r49-ib" aria-label="收起对话" title="收起对话" onClick={app.closeChat} data-testid="chat-close"><Icon n="close" /></button>
    </div>
    {threadsOpen ? <div className="r49-threads" role="listbox" aria-label="对话记录" data-testid="thread-list">
      {(conversations || []).length === 0 ? <div className="r49-muted" style={{ padding: '10px 12px' }}>还没有历史对话。这里的“新对话”会新建一个当前作品的对话。</div> : null}
      {(conversations || []).map((c: any) => { const k = 'r49:chat:' + c.id; const d = app.getDraft(k) || ''; const pend = app.pendingByKey?.[c.id]; const wait = (d && d.trim()) || (pend && ((pend.selection && pend.selection.text) || (pend.carriedExcerpts || []).length || (pend.attachmentIds || []).length)) || c.pendingRun; return (<button type="button" role="option" aria-selected={c.id === activeConvId} key={c.id} className={'r49-threadrow' + (c.id === activeConvId ? ' on' : '')} onClick={() => { setThreadsOpen(false); app.setActiveConvId(c.id) }}><Icon n={c.id === activeConvId ? 'check' : 'chat'} size={15} /><span className="r49-tt">{c.title || <span className="r49-muted">新对话</span>}{!c.workId ? <span className="r49-badge" style={{ marginLeft: 6 }}>未归属讨论</span> : null}</span>{wait ? <span className="r49-badge warn">{c.pendingRun ? '进行中' : '待发'}</span> : null}<span className="r49-small">{String(c.updatedAt || '').slice(5, 16).replace('T', ' ')}</span></button>) })}
      <div style={{ padding: 6 }}><button type="button" className="r49-soft" style={{ width: '100%' }} onClick={() => { setThreadsOpen(false); app.newConversation() }}><Icon n="plus" size={15} />新对话</button></div>
    </div> : null}
    {app.chatWide && <div className="r49-reading-tools">
      {returnPoint && <button onClick={()=>{anchorRef.current=returnPoint;stickRef.current=false;restoreLogPosition();setReturnPoint(null);markTurn()}}>返回原处</button>}
      <label>栏宽<input type="range" min="40" max="100" step="1" aria-label="对话栏宽" value={readingWidth} onChange={e=>{
        const w=Number(e.target.value);setReadingWidth(w);storageSet('storyos49:column',w)
      }}/></label>
      <button onClick={()=>{setReadingWidth(100);storageSet('storyos49:column',100)}}>全宽</button>
    </div>}
    <div className="r49-logwrap" ref={logWrapRef}>
    <div className="r49-chatlog" id="r49-chatlog" data-testid="chat-log" role="log" aria-live="polite" aria-label="对话消息" onScroll={onLogScroll}>
      {loadErr ? <div className="r49-chat-error" role="alert">{loadErr}<button type="button" className="r49-line" onClick={() => activeConvId && void loadThread(activeConvId, workId)}>重试</button></div> : null}
      {!activeConvId && messages.length === 0 ? (<div className="r49-welcome"><Icon n="spark" /><h2>从哪儿聊起？</h2><p>可以从一句话开始，也可以拖入 TXT、Markdown 或 PNG 参考材料。<br />只带你选中的内容；还没发出的会留在这段对话里。</p><p className="r49-small" style={{ marginTop: 8 }}>新对话 · 还没有消息</p></div>) : null}
      {messages.map((m: any) => m.role === 'user' ? (<div key={m.id} className="r49-user" tabIndex={-1} data-testid="user-msg" data-anchor-id={m.id}>{m.context?.selection?.text ? <span className="r49-quote-ref">选区 · {m.context.selection.text}</span> : null}{(m.context?.carriedExcerpts || []).map((c: any, ci: number) => <span key={ci} className="r49-quote-ref">带入原文 · 「{c.text}」</span>)}{(m.context?.entityReferences || []).map((e: any) => <span key={e.id} className="r49-quote-ref">对象 · {e.name}</span>)}{(m.context?.relationReferences || []).map((r: any) => <span key={r.id} className="r49-quote-ref">关系 · {r.from} → {r.to}（{r.type}）</span>)}{m.content}</div>) : (() => {
        const live = m.runId ? runs[m.runId] : null
        const status = live?.status || m.status || 'done'
        const content = ['queued', 'running'].includes(status) ? ((live?.message?.content) || m.content || '') : ((m.content && m.content.trim()) ? m.content : (live?.message?.content || ''))
        const linked = (app.batches || []).filter((b: any) => b.runId && b.runId === m.runId || (b.runId && live && b.runId === live.id))
        const errText = friendlyError(live?.error || '')
        const showState = status !== 'done'
        const carryOk = carryAllowedFor({ ...m, status })
        const liveActions = m.runId ? actionForRun(m.runId) : []
        const acts = liveActions.length ? liveActions : m.actions || []
        const toolList = (live?.toolCalls) || []
        return (<div key={m.id} className="r49-msg" data-testid="assistant-msg" data-run-id={m.runId || undefined} data-anchor-id={m.id}>
          <div className="r49-avatar"><Icon n="spark" />StoryOS</div>
          {app.chatWide && content.length>640 && <button className="r49-fold" aria-expanded={!folded.has(m.id)} onClick={()=>{
            const next=new Set(folded); if(!next.delete(m.id))next.add(m.id)
            stickRef.current=false;setFolded(next)
          }}>{folded.has(m.id)?'展开回复':'收起长回复'}</button>}
          {app.plans.filter((p:any)=>p.runId===m.runId && p.status!=='withdrawn').map((p:any)=>
            <button key={p.proposalId} className="r49-raise r49-to-plan" onClick={()=>openPlan(p)}><Icon n="world"/>{p.status==='applied'?'查看世界':'查看草图'} · {p.title}</button>)}
          {content && !(app.chatWide && folded.has(m.id)) ? <p className="r49-assistant"  data-msg-body="1" data-msg-id={m.id} onMouseUp={onAssistantMouseUp}>{content}</p> : null}
          {!content && ['queued', 'running'].includes(status) ? <p className="r49-muted"><Spinner />{status === 'queued' ? '排队中，等待开始…' : '正在工作…文字会先到这里。'}</p> : null}
          {acts.map((a: any) => <AuthorActionCard key={a.actionId} app={app} action={a} />)}
          <div className="r49-msg-meta">
            {showState ? <span className={'r49-runstate ' + runClass(status)} role="status">{status === 'failed' ? '失败' : status === 'unknown' ? '状态未知' : status === 'cancelled' || status === 'cancelled_by_user' ? '已停止' : status === 'done' ? '已完成' : status === 'truncated' ? '回复被截断' : status === 'partial' ? '部分完成' : ['interrupted','unsupported','incomplete'].includes(status) ? '未完成' : '正在工作'}</span> : null}
            {linked.map((b: any) => <button type="button" key={b.id} className="r49-action" onClick={() => app.openCompare(b.id)}><Icon n="stack" size={14} />打开两版</button>)}
            {['pending','queued','running','streaming'].includes(status) && m.runId ? <button type="button" className="r49-line" onClick={() => void stopRun(m.runId)} data-testid="stop-run"><Icon n="minus" size={14} />停止</button> : null}
            {content ? (carryOk ? <button type="button" className="r49-small" data-testid="carry-open" aria-haspopup="dialog" aria-expanded={carryMenu?.messageId === m.id ? 'true' : 'false'} onClick={(e: any) => { if (carryMenu?.messageId === m.id) setCarryMenu(null); else openCarryMenu(e, m, content) }}><Icon n="cliptext" size={14} />带入这段回复…</button> : <span className="r49-carryoff" data-testid="carry-stale-note" title={staleCarryNote || '只能在产生这条回复的当前服务与当前授权代次内带入；旧回复仍留在本机可读。'}>{status === 'done' ? '旧服务的回复，仅本机可看，不能带给当前接收方' : '未完成的文字保留在本机'}</span>) : null}
            {m.runId ? <button type="button" className="r49-small" onClick={() => { if (!live) app.ensureRun(m.runId, activeConvId); app.toggleRunDetails(m.runId) }} aria-expanded={app.openRuns?.[m.runId] ? 'true' : 'false'}>{app.openRuns?.[m.runId] ? '收起过程与用量' : '过程、用量与来源'}</button> : null}
          </div>
          {errText ? <div className="r49-draft-err" style={{ marginTop: 8, marginBottom: 0 }} role="alert">{status === 'unknown' ? '状态未知：' : status === 'failed' ? '调用失败：' : '说明：'}{errText}</div> : null}
          {m.runId && app.openRuns?.[m.runId] ? (<div className="r49-details" style={{ padding: '10px 12px' }} data-testid="run-details">
            {!live ? <p className="r49-muted"><Spinner />正在读取运行记录…</p> : (<div>
              <div className="r49-small">状态：{RUN_LABEL[live.status] || '处理中'}{live.provider || live.model ? ' · ' + [live.provider, live.model].filter(Boolean).join(' / ') : ''}</div>
              <div className="r49-small">用量：{usageLine(live.usage || live.tokens)} · 费用：未知（未返回计费）</div>
              <div className="r49-small" style={{ marginTop: 4 }}>实际工具调用：{toolList.length} 次</div>
              {toolList.length === 0 ? <p className="r49-small">这次没有调用工具。</p> : null}
              {toolList.map((tc: any) => { const fr = friendlyToolResult(tc); return (<div key={tc.id} className={'r49-tool' + (tc.isError ? ' err' : '')}><strong>{toolLabel(tc.name)}</strong> · {tc.isError ? '未成功' : fr.startsWith('等待你确认') ? '等待你确认' : '已完成'}<br />{fr}</div>) })}
              <details className="r49-tech" data-testid="run-tech"><summary>技术明细（内部编号与原始回执，供排查）</summary>
                <div className="r49-small">{toolList.length ? '工具原始记录：' : '无工具原始记录。'}</div>
                {toolList.map((tc: any) => (<div key={'raw-' + tc.id} className={'r49-tool' + (tc.isError ? ' err' : '')}><strong>{tc.name}</strong>{tc.isError ? ' · 失败' : ''}{tc.readOnly ? ' · 只读' : ''}<br /><span className="r49-small">参数：</span>{clip(tc.args, 260)}<br /><span className="r49-small">原始回执：</span>{clip(tc.result, 420)}</div>))}
                {(live.llmCalls || []).length ? (<div className="r49-small" style={{ marginTop: 6 }}>模型调用：{(live.llmCalls || []).map((l: any) => (l.model || l.provider || '模型') + ' · ' + l.status + (l.latencyMs != null ? ' · ' + l.latencyMs + 'ms' : '') + (l.error ? ' · ' + clip(l.error, 100) : '')).join('；')}</div>) : null}
                {live.id ? <div className="r49-small">运行编号：{live.id}</div> : null}
              </details>
            </div>)}
          </div>) : null}
        </div>)
      })())}
      {orphanActions.map((a: any) => <AuthorActionCard key={'orphan-' + a.actionId} app={app} action={a} />)}
    </div>
    {showJump ? <button type="button" className="r49-jumpbottom" data-testid="scroll-bottom" onClick={scrollLogToBottom} aria-label="回到对话底部">↓ 回到底部</button> : null}
    </div>
    <div className="r49-composer" data-testid="composer">
      {chips.length || attachments.length ? (<div className="r49-chips" aria-label="待发引用与材料" data-testid="pending-chips">
        {chips.map((c: any) => (<span key={c.key} className={'r49-chip ' + (c.cls || '')} data-testid={c.tid || undefined} title={c.title || c.text || c.label}><b>{c.label}</b>{c.text ? <span>「{c.text.length > 28 ? c.text.slice(0, 28) + '…' : c.text}」</span> : null}{c.onRemove ? <button type="button" aria-label={'移除 ' + c.label} onClick={c.onRemove}><Icon n="close" /></button> : null}</span>))}
        {chips.length === 0 && attachments.length ? <span className="r49-small">未选任何附件随本条发送（下面可勾选或改发送方式）</span> : null}
      </div>) : null}
      <textarea ref={taRef} id="r49-prompt" aria-label="对话输入" placeholder={app.view === 'world' ? '聊聊故事，或说说画布怎么排……（Enter 发送，Shift+Enter 换行）' : '聊聊想法，或交给我试写……（Enter 发送，Shift+Enter 换行）'} value={draft} data-testid="chat-input"
        onChange={(e: any) => { const v = e.target.value; editRevision.current++; app.setDraft(draftKey, v); if (longDraftState && (longDraftState.kind !== 'ok' || v.length > SEND_LIMIT) && v.length <= SEND_LIMIT) setLongDraftState(null); if (longDraftState?.kind === 'ok' && v.length > SEND_LIMIT) setLongDraftState(null); if (sendErr?.code === 'MESSAGE_TOO_LONG') setSendErr(null) }}
        onCompositionStart={(e: any) => { app.composingRef.current = true }} onCompositionEnd={(e: any) => { app.composingRef.current = false }}
        onKeyDown={(e: any) => { if (e.key === 'Enter' && !e.shiftKey && !app.composingRef.current && !e.nativeEvent?.isComposing && e.keyCode !== 229) { e.preventDefault(); void send() } }}
        onPaste={(e: any) => { const files = e.clipboardData?.files; if (files && files.length) { e.preventDefault(); void uploadFiles(Array.from(files)) } }} />
      {(overLimit || longDraftState) ? (<div className={'r49-longdraft ' + (longDraftState?.kind === 'err' ? 'err' : overLimit ? 'warn' : 'ok')} data-testid={longDraftState?.kind === 'ok' && !overLimit ? 'long-draft-success' : 'long-draft-notice'} data-over-limit={overLimit ? '1' : '0'} role={longDraftState?.kind === 'err' ? 'alert' : 'status'}>
        <span>
          {overLimit ? <><strong>当前 {draftLen.toLocaleString('zh-CN')} 字，超过单条消息上限 {SEND_LIMIT.toLocaleString('zh-CN')} 字，尚未发送。</strong> 草稿完整保留；可以把它完整转成本次材料，再由你补一句请求发给模型。</> : null}
          {overLimit && longDraftState?.text ? ' ' : null}
          {longDraftState?.text || null}
        </span>
        {(overLimit || (longDraftState?.kind === 'err' && draftLen > 0)) ? <button type="button" className="r49-line" disabled={convertingLong} onClick={() => void convertLongDraftToMaterial()} data-testid="long-draft-to-material">{convertingLong ? '正在保存材料…' : longDraftState?.kind === 'err' ? '重试转为本次材料' : '转为本次材料'}</button> : null}
        {longDraftState?.kind === 'ok' ? <button type="button" className="r49-small" onClick={() => setLongDraftState(null)} aria-label="关闭长文材料提示">知道了</button> : null}
      </div>) : null}
      {app.draftSaveError ? (<div className="r49-chat-error" role="alert" data-testid="draft-save-error"><span>{app.draftSaveError}（你的输入仍保留在输入框，可重试保存）</span><button type="button" className="r49-line" onClick={() => app.retryDraftSave(draftKey)} data-testid="draft-save-retry">重试保存草稿</button>{app.draftErrorFor(draftKey)?.includes('另一窗口') && <button onClick={()=>void app.takeRemoteDraft(draftKey).catch((e:any)=>app.toast(e.message,'error'))}>取回另一窗口的版本</button>}</div>) : null}
      {sendErr ? (<div className="r49-chat-error" role="alert" data-testid="chat-error"><span>{sendErr.message}{sendErr.code === 'SELECTION_STALE' || sendErr.code === 'REFERENCE_STALE' || sendErr.code === 'ATTACHMENT_CONTEXT_FAILED' || sendErr.code === 'TRIAL_NOT_ACTIVE' ? '（可移除失效的引用/附件后重试）' : ''}</span><button type="button" className="r49-line" onClick={() => void send()} data-testid="chat-retry">重试发送</button><button type="button" className="r49-line" onClick={() => setSendErr(null)}>关闭</button></div>) : null}
      {attErr ? <div className="r49-chat-error" role="alert">{attErr}<button type="button" className="r49-line" onClick={() => { setAttErr(''); if (activeConvId) void loadAttachments(activeConvId, workId) }}>重试</button></div> : null}
      <div className="r49-composer-row">
        <button type="button" className="r49-line" onClick={() => fileRef.current?.click()} aria-label="添加参考文件" title="添加 TXT / Markdown / PNG；也可拖入或粘贴文件" data-testid="attach"><Icon n="plus" size={15} /></button>
        <button type="button" className="r49-line" onClick={() => setRecvOpen(true)} title="本次接收方与授权" data-testid="receiver"><span className="r49-small">接收方</span><span className="r49-receiver-name">{receiverText}{modelReady ? '' : '（离线可写）'}</span></button>
        {attachments.length ? <button type="button" className="r49-small" onClick={() => setAttachOpen((v: boolean) => !v)} aria-expanded={attachOpen} data-testid="toggle-attachments"><Icon n="clip" size={14} />材料 {attachments.length}{uploading ? ' · 上传中…' : ''}</button> : (uploading ? <span className="r49-small"><Spinner />正在读取材料…</span> : null)}
        <span className="r49-grow" />
        {draftLen >= 12000 ? <span className={'r49-draftcount' + (overLimit ? ' over' : draftLen >= 18000 ? ' near' : '')} data-testid="draft-length" title={'单条消息上限 ' + SEND_LIMIT.toLocaleString('zh-CN') + ' 字'}>{draftLen.toLocaleString('zh-CN')} / {SEND_LIMIT.toLocaleString('zh-CN')} 字{overLimit ? ' · 超出上限' : draftLen >= 18000 ? ' · 接近上限' : ''}</span> : null}
        {app.draftSaving > 0 ? <span className="r49-small" data-testid="draft-saving">草稿保存中…</span> : null}
        <button type="button" className="r49-primary" aria-label="发送" title="发送（Enter）" disabled={sending || (!draft.trim() && !activeCarried.length)} onClick={() => void send()} data-testid="send"><Icon n="up" size={16} /></button>
      </div>
      <input ref={fileRef} type="file" multiple hidden accept=".txt,.md,.markdown,.png,text/plain,text/markdown,image/png" onChange={(e: any) => { const files = Array.from(e.target.files || []); e.target.value = ''; void uploadFiles(files) }} data-testid="attach-input" />
      {(attachOpen || uploading) && attachments.length ? (<div className="r49-attach" data-testid="attachments">
        {attachments.map((a: any) => { const paused = !!(a.deliveryPausedAt || a.deliveryPausedReason); const removed = !!a.removedAt || a.status === 'removed'; const stateLabel = removed ? '已移除' : a.status === 'failed' ? '读取失败' : (a.status === 'reading' || a.status === 'pending') ? '读取中' : a.status === 'paused' || paused ? '仅本机可见 · 已暂停' : a.deliveryMode === 'off' ? '仅本机可见 · 不带' : (!a.deliveryBoundReceiver || ['author_choice_unbound', 'new_default_unbound', 'new_default_unconfirmed', 'legacy_unconfirmed', 'legacy_author_choice'].includes(a.deliveryOrigin)) ? '接收方未确认' : ((pending.attachmentIds || []).includes(a.attachmentId) ? '本次带上 · 接收方已确认' : '仅本机可见 · 可选用'); const cls = a.status === 'failed' || removed ? 'err' : (paused || stateLabel === '接收方未确认') ? 'warn' : (a.status === 'ready' && a.deliveryMode !== 'off' && (pending.attachmentIds || []).includes(a.attachmentId)) ? 'ok' : ''; const checked = (pending.attachmentIds || []).includes(a.attachmentId); return (<div key={a.attachmentId} className="r49-attach-row">
          <input type="checkbox" aria-label={'本条带上 ' + a.filename} checked={checked} disabled={a.status !== 'ready' || a.deliveryMode === 'off' || removed} onChange={() => toggleAttach(a)} />
          <span className="r49-aname" title={a.filename}>{a.filename}</span>
          <span className="r49-small">{fmtSize(a.size)} · v{a.version ?? 1} · {a.kind || a.mime}</span>
          <span className={'r49-badge ' + cls}>{stateLabel}</span>
          {a.status === 'failed' && a.failure?.message ? <span className="r49-small" style={{ color: '#8a3725' }}>{a.failure.message}</span> : null}
          {paused && a.deliveryPausedReason ? <span className="r49-small">原因：{a.deliveryPausedReason} · 需由你重新选择发送方式</span> : null}
          {!removed ? (<select aria-label={'发送方式 ' + a.filename} value={a.deliveryMode || 'once'} disabled={a.status !== 'ready'} onChange={(e: any) => void setMode(a, e.target.value)}><option value="once">仅下一次</option><option value="always">持续</option><option value="off">不带</option></select>) : null}
          {!removed && a.status === 'ready' && a.scope !== 'book_material' ? <button type="button" className="r49-small" onClick={() => void saveAsMaterial(a)}>留作本书资料</button> : null}
          {!removed ? <button type="button" className="r49-small" onClick={() => void removeAttachment(a)} aria-label={'移除 ' + a.filename}>移除</button> : null}
        </div>) })}
        <div className="r49-small">“仅下一次”在成功发出后自动关闭；“持续”保留到此对话结束或你改回“不带”。接收方改变时，服务端会暂停旧绑定，旧选择不会自动恢复。</div>
      </div>) : null}
    </div>
    {pop ? (<div ref={popRef} className="r49-pop" style={{ left: Math.max(8, Math.min((typeof window !== 'undefined' ? window.innerWidth : 1200) - 170, pop.x - 70)), top: Math.max(8, pop.y - 48) }} role="toolbar" aria-label="助手回复选区"><button type="button" onMouseDown={(e: any) => e.preventDefault()} onClick={carry} data-testid="carry-excerpt"><Icon n="cliptext" size={15} />带入本条</button></div>) : null}
    {carryMenu ? (<div ref={carryRef} className="r49-carrymenu" role="dialog" aria-label="从这条回复里带入一部分" data-testid="carry-menu" style={{ left: carryMenu.left, top: carryMenu.top, width: carryMenu.width }}>
      <div className="r49-carryhead"><strong>带入这段回复的一部分</strong><button type="button" className="r49-ib" aria-label="关闭带入选项" onClick={() => setCarryMenu(null)}><Icon n="close" size={14} /></button></div>
      <p className="r49-small">只带入你点的那一项，不会自动带入整条。它会显示为“带入原文”chip，仅随下一条交给当前接收方（{receiverText}）；不带附件、不延长附件授权。</p>
      <div className="r49-carrylist">{carryMenu.segments.map((s: any, i: number) => { const tag = /^(?:第?[一二三四五六七八九十百0-9]+[种版个条样]|[一二三四五六七八九十][、.．)）]|[0-9]+[、.．)）]|[-*•·]|[（(][一二三四五六七八九十0-9]+[）)])/.exec(s.text)?.[0] || ''; return (<div key={i} className="r49-carryitem"><div className="r49-carrytext">{s.text.length > 120 ? s.text.slice(0, 120) + '…' : s.text}</div><button type="button" className="r49-line" data-testid="carry-option" onClick={() => carryOption(carryMenu.messageId, s)}><Icon n="cliptext" size={14} />{tag ? '带入这一种' : '带入这段'}</button></div>) })}</div>
    </div>) : null}
    {recvOpen ? (<Dialog title="本次接收方与授权" onClose={() => setRecvOpen(false)} footer={<button type="button" className="r49-primary" onClick={() => setRecvOpen(false)}>知道了</button>}>
      <p>当前接收方：<strong>{receiverText}</strong>（{modelReady ? '已配置' : '未配置；读写和本地功能照常，发送会由服务端告知未配置'}）。</p>
      <p className="r49-small" style={{ marginTop: 8 }}>材料是否送出只由这里的勾选与发送方式决定；每次真正发送时由服务端按当时的接收方重新核对授权。切换模型/服务后，旧附件绑定会在列表里显示为“已暂停/未确认”，需要你重新选择才会再次带上。</p>
      <p className="r49-small" style={{ marginTop: 8 }}>模型与服务的地址、密钥在本机“模型设置”里修改；这里不会显示密钥。</p>
      <div style={{ marginTop: 10 }}><button type="button" className="r49-line" onClick={() => { setRecvOpen(false); app.openDialog('model') }}>打开模型设置</button></div>
    </Dialog>) : null}
  </aside>)
}
