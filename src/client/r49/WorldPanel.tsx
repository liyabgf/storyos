import React from 'react'
import { api, uid } from '../api.ts'
import { useState, useEffect, useRef, useMemo, useCallback } from '../ui.tsx'
import { Icon, Dialog, Spinner } from './common.tsx'

const VW = 1000, VH = 700, CX = 500, CY = 350
const KIND_LABEL: Record<string, string> = { character: '人物', location: '地点', item: '物件', clue: '线索', event: '事件', organization: '组织', faction: '派系', world_rule: '世界规则', concept: '设定概念', outline: '大纲节点' }
const KIND_COLOR: Record<string, string> = { character: '#19486b', location: '#177a79', item: '#996126', clue: '#62599b', event: '#8a4b7c', organization: '#5b6b3a', faction: '#5b6b3a', world_rule: '#516382', concept: '#516382', outline: '#4c6b8a' }
const KIND_GLYPH: Record<string, string> = { character: 'M0 -9a3 3 0 1 0 0 6a3 3 0 1 0 0-6M-7 9c0-5 3.5-7 7-7s7 2 7 7', location: 'M0 9S-6 1 0-9 6 1 0 9M-2.5-2a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0', item: 'M-6-4h12v9h-12zM-6-4l6 5 6-5', clue: 'M-7-5h14v10h-14zm0 0l7 6 7-6', event: 'M0-8l2.5 5.2 5.5.8-4 3.9 1 5.6L0 4.8l-5 2.7 1-5.6-4-3.9 5.5-.8z' }
const HEX = 'M-4 -54Q0 -56 4 -54L45 -30Q49 -28 49 -23V23Q49 28 45 30L4 54Q0 56 -4 54L-45 30Q-49 28 -49 23V-23Q-49 -28 -45 -30Z'
const VIEWS: [string, string][] = [['overview', '全书'], ['characters', '人物'], ['world', '世界'], ['events', '事件与线索'], ['outline', '大纲']]
const fmtKind = (k: string) => KIND_LABEL[k] || k || '对象'
const kcolor = (k: string) => KIND_COLOR[k] || '#4c6b8a'
const sortName = (s: string) => String(s || '').slice(0, 7) + (String(s || '').length > 7 ? '…' : '')

function defaultLayout(entities: any[]): Record<string, { x: number, y: number }> {
  const n = entities.length; const out: Record<string, { x: number, y: number }> = {}
  if (n === 1) { out[entities[0].id] = { x: CX, y: CY }; return out }
  const cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.6))); const rows = Math.ceil(n / cols)
  const stepX = Math.min(232, 780 / Math.max(1, cols - 1)); const stepY = Math.min(164, 470 / Math.max(1, rows - 1))
  entities.forEach((e: any, i: number) => { const r = Math.floor(i / cols), c = i % cols; out[e.id] = { x: Math.round(CX + (c - (cols - 1) / 2) * stepX), y: Math.round(CY + (r - (rows - 1) / 2) * stepY) } })
  return out
}

// Project the editable plan directly. Draft IDs never enter formal layout or fact tables.
function sketchLayer(graph:any,plan:any,view:string) {
  const entities = [...(graph?.entities || [])]
  const relations = [...(graph?.relations || [])]
  if (!plan) return {entities,relations}
  const refs = new Map<string,string>()
  for (const i of plan.items) {
    if (i.status==='withdrawn' || i.kind==='relation') continue
    const id = i.appliedId || i.targetId || i.itemId
    if (i.ref) refs.set(i.ref,id)
    const kind = i.entityKind || 'outline'
    if (i.status!=='proposed' || i.targetId || (view==='characters' && kind!=='character') ||
        (view==='events' && !['clue','event'].includes(kind)) || (view==='outline' && kind!=='outline')) continue
    entities.push({id,kind,name:i.name||i.title,summary:i.summary||i.content,draft:true})
  }
  const visible = new Set(entities.map(e=>e.id))
  for(const i of plan.items){
    if(i.status!=='proposed'||i.kind!=='relation')continue
    const fromId=refs.get(i.fromRef)||i.fromRef, toId=refs.get(i.toRef)||i.toRef
    if(visible.has(fromId)&&visible.has(toId))relations.push({...i,id:i.itemId,fromId,toId,draft:true})
  }
  return {entities,relations}
}

function applyChanges(base: Record<string, { x: number, y: number }>, ids: string[], changes: any, mx = CX, my = CY) {
  const pos = { ...base }; const hidden = new Set<string>(); const emphasis = new Set<string>(); const focus: string[] = Array.isArray(changes?.focus) ? changes.focus.map(String) : []; const groups: any[] = []
  if (!changes || typeof changes !== 'object') return { pos, hidden, emphasis, removedEmphasis: new Set<string>(), shown: new Set<string>(), focus, groups }
  if (Array.isArray(changes.order)) { const ord = changes.order.map(String).filter((id: string) => ids.includes(id)); if (ord.length > 1) { const rows = Math.ceil(ord.length / 2); const stepY = Math.min(78, 540 / Math.max(1, rows)); ord.forEach((id: string, i: number) => { const col = i % 2, row = Math.floor(i / 2); pos[id] = { x: mx + (col ? 180 : -180), y: my - (rows - 1) * stepY / 2 + row * stepY } }) } }
  const arr = Array.isArray(changes.positions) ? changes.positions : (changes.positions && typeof changes.positions === 'object' ? Object.keys(changes.positions).map((entityId: string) => ({ entityId, ...(changes.positions[entityId] || {}) })) : [])
  for (const p of arr) { const id = String(p?.entityId ?? p?.id ?? ''); if (!id || !ids.includes(id)) continue; if (p.hidden === true) hidden.add(id); if (p.hidden === false) hidden.delete(id); if (p.emphasis === true || p.emphasis === 'high' || p.emphasis === 'strong') emphasis.add(id); if (p.emphasis === false) emphasis.delete(id); if (p.x !== undefined || p.y !== undefined) { const cur = pos[id] || { x: mx, y: my }; const nx = Number.isFinite(Number(p.x)) && p.x !== null ? Number(p.x) : cur.x; const ny = Number.isFinite(Number(p.y)) && p.y !== null ? Number(p.y) : cur.y; pos[id] = { x: nx, y: ny } } }
  const shown = new Set<string>(); const removedEmphasis = new Set<string>()
  if (Array.isArray(changes.hidden)) for (const id of changes.hidden) { const v = String(typeof id === 'object' ? (id?.entityId ?? '') : id); if (v) hidden.add(v) }
  if (Array.isArray(changes.shown)) for (const id of changes.shown) { const v = String(typeof id === 'object' ? (id?.entityId ?? '') : id); if (v) { shown.add(v); hidden.delete(v) } }
  if (Array.isArray(changes.emphasis)) for (const id of changes.emphasis) { const v = typeof id === 'object' ? String(id?.entityId ?? '') : String(id); if (v) emphasis.add(v) }
  if (Array.isArray(changes.emphasized)) for (const id of changes.emphasized) { const v = typeof id === 'object' ? String(id?.entityId ?? '') : String(id); if (v) emphasis.add(v) }
  if (Array.isArray(changes.deEmphasis)) for (const id of changes.deEmphasis) { const v = typeof id === 'object' ? String(id?.entityId ?? '') : String(id); if (v) removedEmphasis.add(v) }
  if (Array.isArray(changes.deEmphasized)) for (const id of changes.deEmphasized) { const v = typeof id === 'object' ? String(id?.entityId ?? '') : String(id); if (v) removedEmphasis.add(v) }
  for (const id of removedEmphasis) emphasis.delete(id)
  if (Array.isArray(changes.groups)) for (const g of changes.groups) { const ent = Array.isArray(g?.entityIds) ? g.entityIds.map(String).filter((id: string) => ids.includes(id)) : []; if (ent.length) groups.push({ label: String(g?.label ?? '分组'), entityIds: ent }) }
  return { pos, hidden, emphasis, removedEmphasis, shown, focus, groups }
}
function viewSortKey(v: any) { return String(v.appliedAt || v.createdAt || '') }

export function WorldPanel({ app }: any) {
  const { workId, snapshot, health } = app
  const modelReady = !!(health?.route && health.route.model) || health?.modelStatus?.state === 'configured'
  const w = app.world
  const [graph, setGraph] = useState<any>(null)
  const [loadErr, setLoadErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [views, setViews] = useState<any[]>([])
  const [viewsErr, setViewsErr] = useState(''); const [viewsApiMissing, setViewsApiMissing] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  const [arrangeOpen, setArrangeOpen] = useState(false); const [instruction, setInstruction] = useState(''); const [arrangeErr, setArrangeErr] = useState(''); const [arranging, setArranging] = useState(false)
  const [watch, setWatch] = useState<any>(null); const [arrangeHint, setArrangeHint] = useState('')
  const [dragSel, setDragSel] = useState<string | null>(null); const [toastLocal, setToastLocal] = useState('')
  // R49 复核：预览期间的位置是独立临时覆盖层，绝不写手排 graph_positions，也不改已提交的 app.world.positions。
  const [previewPositions, setPreviewPositions] = useState<Record<string, { x: number, y: number }>>({}); const previewPositionsRef = useRef<Record<string, { x: number, y: number }>>({}); previewPositionsRef.current = previewPositions
  const previewUndoRef = useRef<any[]>([])
  const [settledPreviews, setSettledPreviews] = useState<Record<string, string>>({})
  const [previewBusy, setPreviewBusy] = useState('')
  const stageRef = useRef<any>(null); const [stageW, setStageW] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1200))
  useEffect(() => { const el = stageRef.current; if (!el) return; const measure = () => { const w = el.getBoundingClientRect().width; if (w > 0) setStageW((prev: number) => { const r = Math.round(w * 10) / 10; return Math.abs(prev - r) < 0.5 ? prev : r }) }; measure(); let ro: any = null; if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(measure); ro.observe(el) } window.addEventListener('resize', measure); return () => { if (ro) ro.disconnect(); window.removeEventListener('resize', measure) } }, [workId])
  // 统一的“让出画布”动作：只临时收起对话，不改作者保存的展开/收起偏好。
  const hideChatForCanvas = () => { if (!app.chatOpen) return; if (app.chatWide) app.setChatWide(false); if (app.autoHideChat) app.autoHideChat(); else app.setChatOpen(false) }
  const previewActiveRef = useRef(false); const previewYieldedRef = useRef<string | null>(null); const modelPosRef = useRef<Record<string, { x: number, y: number }>>({}); const visibleIdsRef = useRef<Set<string>>(new Set())
  const svgRef = useRef<any>(null); const dragRef = useRef<any>(null); const positionsRef = useRef<any>({}); const posTimer = useRef<Record<string, any>>({}); const localTimer = useRef<any>(null)
  const toast = (m: string) => { setToastLocal(m); window.setTimeout(() => setToastLocal(''), 2600) }
  const setW = (patch: any) => app.setWorld(patch)
  const view = w.view || 'overview'
  const drafts = app.plans.filter((p:any)=>p.items.some((i:any)=>i.status==='proposed'))
  const plan = w.sketch==='formal' ? null : drafts.find((p:any)=>p.proposalId===w.sketch) || drafts[0]
  const [review,setReview]=useState<any>(null)
  const [editing,setEditing]=useState<any>(null)
  const [issue,setIssue]=useState('')
  const [saving,setSaving]=useState(false)
  const savePlan = async (action:'apply'|'amend')=>{
    const p=action==='apply'?review:editing.plan
    setSaving(true);setIssue('')
    try {
      const body:any={expectedVersion:p.version}
      if(action==='apply'){
        body.itemIds=p.items.filter((i:any)=>i.status==='proposed').map((i:any)=>i.itemId)
        body.opId=p.opId
      }else{
        body.changes={[editing.item.itemId]:editing.item.kind==='relation'?{label:editing.name}:
          editing.item.kind==='outline'?{title:editing.name,content:editing.summary}:{name:editing.name,summary:editing.summary}}
      }
      const res=await api('/proposals/'+p.proposalId+'/'+action,{method:'POST',body})
      if(app.workIdRef.current!==workId)return
      if(action==='apply'){
        if(!res.opId)throw new Error('没有收到正式写入记录')
        if(!res.alreadyApplied)app.pushOp(res.opId,undefined,'采用世界草图')
        setW({sketch:'formal',selectedId:null,filter:'all'})
        toast(res.alreadyApplied?'这份草图已经采用':'已采用，可在书稿撤销')
      }
      setReview(null);setEditing(null)
      await Promise.all([app.refreshPlans(),app.refreshSnapshot()])
      setReloadTick((v:number)=>v+1)
    }catch(err:any){setIssue(err.message);void app.refreshPlans()}
    finally{setSaving(false)}
  }
  const editItem = (id:string)=>{
    const item=plan?.items.find((i:any)=>i.itemId===id && i.status==='proposed')
    if(item){setIssue('');setEditing({plan,item,name:item.name||item.title||item.label||item.type,summary:item.summary||item.content||''})}
  }
  const editWithModel = (id?:string)=>{
    if(!plan)return
    app.updatePendingFor(app.activeConvId||'work:'+workId,{sketch:{id:plan.proposalId,version:plan.version,itemId:id,title:plan.title}})
    app.openChat();app.bumpChatFocus()
  }

  useEffect(() => { setLoadErr(''); setViewsErr(''); setLoading(true); const wid = workId; const v = view; let cancelled = false; (async () => {
    try { const g = await api('/works/' + wid + '/graph?view=' + encodeURIComponent(v)); if (cancelled) return; setGraph(g); setViewsErr(''); const r = await api('/works/' + wid + '/graph/views').catch((e: any) => ({ __err: e })); if (cancelled) return; if (r && r.__err) { if (r.__err.status === 404 || r.__err.status === 405) setViewsApiMissing(true); else setViewsErr('读取布局记录失败：' + r.__err.message); setViews([]) } else { setViewsApiMissing(false); const list = Array.isArray(r?.views) ? r.views : []; setViews(list) } } catch (e: any) { if (!cancelled) { setLoadErr('读取世界图谱失败：' + (e.message || e)); if (!graph) setGraph(null) } } finally { if (!cancelled) setLoading(false) } })()
    return () => { cancelled = true }
  }, [workId, view, reloadTick, app.threadVersion, snapshot?.headRevision?.number, app.plans])
  useEffect(() => { setArrangeHint(''); setWatch(null); setArrangeErr('') }, [workId])
  const {entities,relations} = useMemo(()=>sketchLayer(graph,plan,view),[graph,plan,view])
  useEffect(()=>{if(graph && w.selectedId && !entities.some((e:any)=>e.id===w.selectedId))setW({selectedId:null})},[graph,entities])
  const ids = useMemo(() => entities.map((e: any) => e.id), [entities])
  const idsRef = useRef<string[]>([]); idsRef.current = ids
  const localPos: Record<string, { x: number, y: number }> = (w.positions && w.positions[view]) || {}
  const defaults = useMemo(() => defaultLayout(entities), [entities])
  // 服务端承认的视图位置（手排 graph_positions + 已应用画法叠加）；不含任何预览临时值。
  const basePositions = useMemo(() => { const out: Record<string, { x: number, y: number }> = { ...defaults }; for (const e of entities) { const sp = graph?.positions?.[e.id]; if (sp && Number.isFinite(Number(sp.x)) && Number.isFinite(Number(sp.y))) out[e.id] = { x: Number(sp.x), y: Number(sp.y) } } return out }, [defaults, graph, entities])
  const relevantViews = useMemo(() => views.filter((v: any) => (!v.view || v.view === view)), [views, view])
  // settledPreviews 只表示本地已决定的处理结果（applied/cancelled/undone/restored）：
  // 它用来压住尚未刷新掉的“旧 preview 状态”或已撤销的 applied 叠加；真正 applied 的提案必须继续显示“已应用…撤销应用”并参与叠加。
  const settledState = (id: any) => (id ? String(settledPreviews[String(id)] || '') : '')
  const settledInactive = ['undone', 'restored', 'cancelled']
  const isSettledPreview = (id: any) => !!settledState(id)
  const appliedViews = useMemo(() => { const out: any[] = []; const seen = new Set<string>(); for (const v of relevantViews) { if (v.status !== 'applied' || settledInactive.includes(settledState(v.proposalId))) continue; if (!v.view || v.view === view) { seen.add(String(v.proposalId)); out.push(v) } } const glv = Array.isArray(graph?.layoutViews) ? graph.layoutViews : []; for (const lv of glv) { if (!lv || lv.status !== 'applied' || !lv.proposalId || seen.has(String(lv.proposalId)) || settledInactive.includes(settledState(lv.proposalId))) continue; if (!lv.view || lv.view === view) { seen.add(String(lv.proposalId)); out.push(lv) } } return out.sort((a: any, b: any) => viewSortKey(a).localeCompare(viewSortKey(b))) }, [relevantViews, graph, view, settledPreviews,watch])
  const previewViews = useMemo(() => relevantViews.filter((v: any) => (!v.changes?.sketchId || v.changes.sketchId===plan?.proposalId) && v.status === 'preview' && !isSettledPreview(v.proposalId)).sort((a: any, b: any) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))), [relevantViews, settledPreviews,plan?.proposalId])
  const previewView = watch ? previewViews.find((v:any)=>v.changes?.runId===watch) : previewViews.at(-1)
  const activePreview = useMemo(() => { if (watch || previewView) return previewView; const arr = Array.isArray(graph?.layoutViews) ? graph.layoutViews : []; for (let i = arr.length - 1; i >= 0; i--) { const lv = arr[i]; if (lv && lv.status === 'preview' && !isSettledPreview(lv.proposalId) && (!lv.view || lv.view === view)) return { proposalId: lv.proposalId, view: lv.view || view, status: 'preview', changes: lv.changes || lv.layout || lv, summary: lv.summary, instruction: lv.instruction, createdAt: lv.createdAt } } const gl = graph?.layout; if (gl && typeof gl === 'object' && gl.status === 'preview' && !isSettledPreview(gl.proposalId)) return { proposalId: gl.proposalId, view: gl.view || view, status: 'preview', changes: gl.changes || gl, summary: gl.summary, instruction: gl.instruction, createdAt: gl.createdAt }; return null }, [previewView, graph, view, settledPreviews,watch])
  const previewActive = !!activePreview; previewActiveRef.current = previewActive
  const committed = useMemo(() => {
    let pos = { ...basePositions }; let hidden = new Set<string>(); let emphasis = new Set<string>(); let focus: string[] = []; let groups: any[] = []
    const layers: any[] = []
    const gl = graph?.layout
    if (gl && typeof gl === 'object' && gl.status !== 'preview' && gl.status !== 'cancelled' && gl.status !== 'undone' && !settledInactive.includes(settledState(gl.proposalId)) && !(activePreview && gl.proposalId && String(gl.proposalId) === String(activePreview.proposalId))) layers.push(gl)
    if (Array.isArray(graph?.layoutViews)) for (const lv of graph.layoutViews) { if (!lv || lv.status !== 'applied' || settledInactive.includes(settledState(lv.proposalId))) continue; layers.push(lv.changes || lv.layout || lv) }
    for (const v of appliedViews) layers.push(v.changes || {})
    for (const ch of layers) { const r = applyChanges(pos, ids, ch); pos = r.pos; hidden = new Set([...hidden, ...r.hidden]); for (const id of r.shown) hidden.delete(id); emphasis = new Set([...emphasis, ...r.emphasis]); for (const id of r.removedEmphasis) emphasis.delete(id); focus = r.focus.length ? r.focus : focus; groups = r.groups.length ? r.groups : groups }
    // 已提交的手排位置（作者真正拖过并 POST /graph/position 的值）在非预览时覆盖在已应用画法之上。
    for (const id of Object.keys(localPos)) { if (pos[id] && localPos[id] && Number.isFinite(localPos[id].x) && Number.isFinite(localPos[id].y)) pos[id] = { x: localPos[id].x, y: localPos[id].y } }
    return { pos, hidden, emphasis, focus, groups }
  }, [basePositions, graph, appliedViews, activePreview, ids, localPos, settledPreviews])
  const model = useMemo(() => {
    if (!activePreview) return committed
    const r = applyChanges(committed.pos, ids, activePreview.changes || {})
    const pos = { ...r.pos }
    for (const id of Object.keys(previewPositions)) { if (pos[id] && previewPositions[id] && Number.isFinite(previewPositions[id].x) && Number.isFinite(previewPositions[id].y)) pos[id] = { x: previewPositions[id].x, y: previewPositions[id].y } }
    const hidden = new Set([...committed.hidden, ...r.hidden]); for (const id of r.shown) hidden.delete(id)
    const emphasis = new Set([...committed.emphasis, ...r.emphasis]); for (const id of r.removedEmphasis) emphasis.delete(id)
    return { pos, hidden, emphasis, focus: r.focus.length ? r.focus : committed.focus, groups: r.groups.length ? r.groups : committed.groups }
  }, [committed, activePreview, ids, previewPositions])
  positionsRef.current = model.pos; modelPosRef.current = model.pos
  useEffect(() => { setPreviewPositions({}); previewUndoRef.current = []; setToastLocal(''); setPreviewBusy('') }, [activePreview?.proposalId, view, workId])
  useEffect(() => { setSettledPreviews({}); setPreviewPositions({}); previewUndoRef.current = [] }, [workId, view])
  // 窄屏（≤860）：进入预览时自动收起对话覆盖层，优先让画布可读。
  // 窄屏（≤860）进入预览或窗口缩到窄屏时，自动收起对话覆盖层，优先让画布与“取消/用这个布局”可达；之后作者仍可手动展开对话。
  // 预览进入或画布实际可用宽度不足时临时收起对话（不持久化偏好）；之后作者仍可手动展开对话。
  useEffect(() => {
    if (!activePreview) { previewYieldedRef.current = null; return }
    const pid = String(activePreview.proposalId || ''); if (previewYieldedRef.current === pid) return // 本次预览已自动收起过；作者手动重开对话不再抢走
    if (app.chatOpen && stageW < 860) { previewYieldedRef.current = pid; hideChatForCanvas() }
  }, [activePreview?.proposalId, stageW])
  // 从宽屏缩入覆盖层布局或窄屏进入世界页时，先让出画布；作者之后可手动打开对话（覆盖层）。
  useEffect(() => { if (app.chatOverlay && app.chatOpen) hideChatForCanvas() }, [app.chatOverlay, workId])
  const selectedId = w.selectedId; const selected = entities.find((e: any) => e.id === selectedId) || null
  const neighbors = useMemo(() => { if (!selectedId) return new Set<string>(); const s = new Set<string>(); for (const r of relations) { if (r.fromId === selectedId) s.add(r.toId); if (r.toId === selectedId) s.add(r.fromId) } return s }, [relations, selectedId])
  const visibleIds = useMemo(() => { const s = new Set<string>(); for (const id of ids) { if (model.hidden.has(id)) continue; if (w.filter === 'local' && selectedId && id !== selectedId && !neighbors.has(id)) continue; s.add(id) } return s }, [ids, model.hidden, w.filter, selectedId, neighbors])
  visibleIdsRef.current = visibleIds
  const visibleEntities = entities.filter((e: any) => visibleIds.has(e.id))
  const kindSet = Array.from(new Set(visibleEntities.map((e: any) => e.kind)))

  const persistPos = (entityId: string, x: number, y: number, immediate = false) => {
    const wid = workId, v = view; const run = async () => { try { await api('/works/' + wid + '/graph/position', { method: 'POST', body: { view: v, entityId, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 } }) } catch (e: any) { toast('节点位置保存失败：' + e.message) } }
    if (immediate) { if (posTimer.current[entityId]) { clearTimeout(posTimer.current[entityId]); delete posTimer.current[entityId] } void run() } else { if (posTimer.current[entityId]) clearTimeout(posTimer.current[entityId]); posTimer.current[entityId] = setTimeout(() => { delete posTimer.current[entityId]; void run() }, 320) }
  }
  // 手排：只有非预览时才写 app.world.positions[view] 并（结束时）POST /graph/position；预览期间只更新临时 previewPositions。
  const setPosition = (entityId: string, x: number, y: number, immediate = false) => {
    if (previewActiveRef.current) { setPreviewPositions((prev: any) => ({ ...prev, [entityId]: { x, y } })); return }
    app.setWorld((prev: any) => ({ ...prev, positions: { ...(prev.positions || {}), [view]: { ...((prev.positions || {})[view] || {}), [entityId]: { x, y } } } })); if (immediate) persistPos(entityId, x, y, true)
  }
  const pushLayoutUndo = () => { app.setWorld((prev: any) => { const stack = [...(prev.undoStack || []), { view, positions: { ...((prev.positions || {})[view] || {}) }, before: { ...modelPosRef.current } }].slice(-20); return { ...prev, undoStack: stack } }) }
  const pushPreviewUndo = () => { previewUndoRef.current = [...previewUndoRef.current, { ...previewPositionsRef.current }].slice(-30) }

  const onNodeKey = (e: any, ent: any) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelected(ent.id); return }
    const dmap: Record<string, number[]> = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }; const d = dmap[e.key]; if (!d) return; e.preventDefault(); const cur = model.pos[ent.id]; if (!cur) return; const step = e.shiftKey ? 20 : 5; const nx = cur.x + d[0] * step, ny = cur.y + d[1] * step
    if (!e.repeat) { if (previewActiveRef.current) pushPreviewUndo(); else pushLayoutUndo() }
    setPosition(ent.id, nx, ny, false)
  }
  const pt = (e: any) => { const svg = svgRef.current; const m = svg?.getScreenCTM(); if (!m) return { x: 0, y: 0 }; const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse()); return { x: p.x, y: p.y } }
  // 指针屏幕位移按 SVG 实际 CTM 换算成外层 viewBox 位移；节点在缩放的 g 内，再除以 zoom。
  const screenDeltaToSvg = (dx: number, dy: number) => { const svg = svgRef.current; const m = svg?.getScreenCTM(); if (!m) return { x: dx, y: dy }; const inv = m.inverse(); const o = new DOMPoint(0, 0).matrixTransform(inv); const p = new DOMPoint(dx, dy).matrixTransform(inv); return { x: p.x - o.x, y: p.y - o.y } }
  const onPointerDown = (e: any) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    const el = e.target?.closest ? e.target.closest('.r49-node') : null; const id = el ? el.getAttribute('data-entity-id') : null; const p = pt(e)
    dragRef.current = { pointerId: e.pointerId, entityId: id, start: p, cw: e.clientX, ch: e.clientY, zoom: (w.zoom || 1), basePos: id ? { ...(model.pos[id] || { x: 0, y: 0 }) } : null, basePan: { ...(w.pan || { x: 0, y: 0 }) }, moved: false, before: JSON.parse(JSON.stringify((w.positions || {})[view] || {})), previewBefore: { ...previewPositionsRef.current }, wasPreview: previewActiveRef.current, beforeAll: model.pos }
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
  }
  const onPointerMove = (e: any) => {
    const d = dragRef.current; if (!d || d.pointerId !== e.pointerId) return
    if (!d.moved && Math.hypot(e.clientX - d.cw, e.clientY - d.ch) < 4) return
    if (!d.moved) { d.moved = true; if (d.entityId) { if (previewActiveRef.current) pushPreviewUndo(); else pushLayoutUndo(); setDragSel(d.entityId) } }
    if (d.entityId) { const p = pt(e); const z = d.zoom || 1; setPosition(d.entityId, d.basePos.x + (p.x - d.start.x) / z, d.basePos.y + (p.y - d.start.y) / z, false) }
    else { const sd = screenDeltaToSvg(e.clientX - d.cw, e.clientY - d.ch); setW({ pan: { x: d.basePan.x + sd.x, y: d.basePan.y + sd.y } }) }
  }
  const endDrag = (e: any, cancelled = false) => {
    const d = dragRef.current; if (!d || d.pointerId !== e.pointerId) return; dragRef.current = null; setDragSel(null); try { e.currentTarget.releasePointerCapture(e.pointerId) } catch {}
    if (!d.moved) { if (d.entityId) setSelected(d.entityId); else if (e.type === 'pointerup') setSelected(null); return }
    if (!d.entityId) return
    if (d.wasPreview || previewActiveRef.current) {
      // 预览中的拖动/键盘微调只留临时层：取消拖动还原临时快照；绝不 POST /graph/position，也绝不改 committed。
      if (cancelled) { previewUndoRef.current = previewUndoRef.current.slice(0, -1); setPreviewPositions(d.previewBefore || {}) }
      return
    }
    if (cancelled) {
      app.setWorld((prev: any) => ({ ...prev, positions: { ...(prev.positions || {}), [view]: d.before || {} }, undoStack: (prev.undoStack || []).slice(0, -1) })); const old = d.before && d.before[d.entityId]; if (old) persistPos(d.entityId, old.x, old.y, true); else { const base = graph?.positions?.[d.entityId]; if (base && Number.isFinite(Number(base.x))) persistPos(d.entityId, Number(base.x), Number(base.y), true) }
      return
    }
    const cur = (app.worldRef?.current?.positions?.[view] || {})[d.entityId] || modelPosRef.current[d.entityId]; if (cur) persistPos(d.entityId, cur.x, cur.y, true)
  }
  useEffect(() => {
    const svg = svgRef.current; if (!svg) return
    const onWheel = (e: any) => { e.preventDefault(); const z = w.zoom || 1; const z2 = Math.max(0.3, Math.min(3, z * Math.exp(-e.deltaY * 0.0016))); if (Math.abs(z2 - z) < 1e-6) return; const p = pt(e); const pan = w.pan || { x: 0, y: 0 }; const wx = CX + (p.x - CX - pan.x) / z, wy = CY + (p.y - CY - pan.y) / z; const pan2 = { x: p.x - CX - z2 * (wx - CX), y: p.y - CY - z2 * (wy - CY) }; setW({ zoom: z2, pan: { x: Math.round(pan2.x * 100) / 100, y: Math.round(pan2.y * 100) / 100 } }) }
    svg.addEventListener('wheel', onWheel, { passive: false }); return () => svg.removeEventListener('wheel', onWheel)
  }, [w.zoom, w.pan, view])

  const zoomBy = (delta: number) => setW({ zoom: Math.max(0.3, Math.min(3, Math.round(((w.zoom || 1) + delta) * 100) / 100)) })
  const fit = () => { const list = visibleEntities.map((e: any) => model.pos[e.id]).filter(Boolean); if (!list.length) { setW({ zoom: 1, pan: { x: 0, y: 0 } }); return } const minX = Math.min(...list.map((p: any) => p.x)) - 70, maxX = Math.max(...list.map((p: any) => p.x)) + 70, minY = Math.min(...list.map((p: any) => p.y)) - 80, maxY = Math.max(...list.map((p: any) => p.y)) + 80; const z = Math.max(0.3, Math.min(1.35, Math.min(VW / (maxX - minX), VH / (maxY - minY)))) * 0.94; const bcx = (minX + maxX) / 2, bcy = (minY + maxY) / 2; setW({ zoom: z, pan: { x: -(bcx - CX) * z, y: -(bcy - CY) * z } }) }
  // 撤销已应用的画法：只回退视图叠加层，绝不消耗/误用作者手动拖动的本地撤销栈。
  const undoAppliedLayout = async () => { if (!appliedViews.length) { toast('还没有已应用的画法'); return } try { await api('/works/' + workId + '/graph/views/undo', { method: 'POST', body: { view } }); const latest = appliedViews[appliedViews.length - 1]; if (latest && latest.proposalId) { setSettledPreviews((p: any) => ({ ...p, [String(latest.proposalId)]: 'undone' })); setViews((prev: any[]) => prev.map((x: any) => x && x.proposalId === latest.proposalId ? { ...x, status: 'undone' } : x)) } setPreviewPositions({}); previewUndoRef.current = []; app.setWorld((prev: any) => ({ ...prev, positions: { ...(prev.positions || {}), [view]: {} } })); toast('已撤销上一次应用的画法；正文、事实与许可没有改动'); setReloadTick((x: number) => x + 1) } catch (e: any) { toast('撤销已应用画法失败：' + (e.message || e)) } }
  const undoLayout = async () => {
    if (previewActiveRef.current) { const stack = previewUndoRef.current; if (!stack.length) { toast('预览里还没有可以撤销的微调'); return } const last = stack[stack.length - 1]; previewUndoRef.current = stack.slice(0, -1); setPreviewPositions(last); return }
    if (appliedViews.length && !w.undoStack?.length) { await undoAppliedLayout(); return }
    const stack = w.undoStack || []
    if (stack.length) { const last = stack[stack.length - 1]; const before = last.before || {}; const curPos = { ...modelPosRef.current }; app.setWorld((prev: any) => ({ ...prev, undoStack: stack.slice(0, -1), positions: { ...(prev.positions || {}), [last.view || view]: last.positions || {} } })); for (const id of Object.keys(curPos)) { const b = before[id]; if (b && curPos[id] && (Math.abs(b.x - curPos[id].x) > 0.01 || Math.abs(b.y - curPos[id].y) > 0.01)) persistPos(id, b.x, b.y, true) } return }
    toast('还没有移动或换过布局')
  }
  const restoreInitial = async () => {
    if (previewActiveRef.current) { if (Object.keys(previewPositionsRef.current).length) { pushPreviewUndo(); setPreviewPositions({}) } toast('已把预览里的微调还原为模型建议；取消预览才会回到你原来的布局'); return }
    try { if (Object.keys(localPos).length) pushLayoutUndo(); if (!viewsApiMissing) { try { await api('/works/' + workId + '/graph/restore', { method: 'POST', body: { view } }); } catch (e: any) { if (e.status !== 404 && e.status !== 405) throw e } } setSettledPreviews((p: any) => { const n = { ...p }; for (const v of appliedViews) n[String(v.proposalId)] = 'restored'; return n }); app.setWorld((prev: any) => ({ ...prev, positions: { ...(prev.positions || {}), [view]: {} }, zoom: 1, pan: { x: 0, y: 0 } })); setPreviewPositions({}); previewUndoRef.current = []; setReloadTick((x: number) => x + 1); toast('已恢复初始布局，可撤销') } catch (e: any) { toast('恢复初始布局失败：' + (e.message || e)) }
  }

  // 采用：把作者当前实际看到的完整预览位置（含模型建议、order/focus 布局与预览中的手调）作为 positions 微调一次性交给后端；
  // 不写 graph_positions；成功后清空临时层与本地手排缓存，只按服务端返回的 layout/positions/views 渲染（刷新不跳回旧手排）。
  const applyPreview = async (v: any) => {
    if (!v || previewBusy) return
    setPreviewBusy('apply')
    try {
      await app.flushAll()
      const finalPositions: any[] = []
      for (const id of ids) { if (!visibleIds.has(id)) continue; const p = model.pos[id]; if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) finalPositions.push({ entityId: id, x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 }) }
      await api('/works/' + workId + '/graph/views/' + encodeURIComponent(v.proposalId) + '/apply', { method: 'POST', body: { view, positions: finalPositions } })
      setSettledPreviews((p: any) => ({ ...p, [String(v.proposalId)]: 'applied' })); setPreviewPositions({}); previewUndoRef.current = []; setViews((prev: any[]) => prev.map((x: any) => x && x.proposalId === v.proposalId ? { ...x, status: 'applied', appliedAt: new Date().toISOString() } : x)); app.setWorld((prev: any) => ({ ...prev, positions: { ...(prev.positions || {}), [view]: {} } })); toast('已保留这个布局；正文、事实与许可没有改动'); setReloadTick((x: number) => x + 1)
    } catch (e: any) { toast('应用布局失败：' + (e.message || e)) } finally { setPreviewPositions((p: any) => p); setPreviewBusy('') }
  }
  const cancelPreview = async (v: any) => {
    if (!v || previewBusy) return
    setPreviewBusy('cancel')
    try { await api('/works/' + workId + '/graph/views/' + encodeURIComponent(v.proposalId) + '/cancel', { method: 'POST', body: { workId } }); setSettledPreviews((p: any) => ({ ...p, [String(v.proposalId)]: 'cancelled' })); setPreviewPositions({}); previewUndoRef.current = []; setViews((prev: any[]) => prev.map((x: any) => x && x.proposalId === v.proposalId ? { ...x, status: 'cancelled' } : x)); toast('已取消预览，画面回到你原来的布局；后端手排位置没有改动'); setReloadTick((x: number) => x + 1) } catch (e: any) { toast('取消预览失败：' + (e.message || e)) } finally { setPreviewBusy('') }
  }

  const openArrange = () => { setInstruction(''); setArrangeErr(''); setArrangeOpen(true) }
  const sendArrange = async () => { const text = instruction.trim(); if (!text) { setArrangeErr('用一句话说说想怎么排，例如把某个人物放在中间、按章节排、分列。'); return } setArranging(true); setArrangeErr('')
    try { const cid = await app.ensureConversation(); const body = { conversationId: cid, workId, text, sketch: plan ? {id:plan.proposalId,version:plan.version,itemId:selected?.draft?selectedId:null}:null, selection: null, currentParagraphId: app.activeParagraphIdRef.current, clientMessageId: uid('msg'), selectedTrialId: app.pendingFor(cid).trialId || null, selectedEntityIds: selectedId && !selected?.draft ? [selectedId] : [], selectedRelationIds: [], attachmentIds: [], carriedExcerpts: [], autoGenerated: false, worldView: { space: 'world', view, selectedEntityId: selectedId || null } }; const r = await api('/chat/send', { method: 'POST', body }); app.setConvRunId(cid, r.runId); app.pollRun(r.runId, cid, { fresh: true }); if (app.activeConvIdRef.current !== cid) return; app.bumpThread(); if (app.isSmall) hideChatForCanvas(); else { app.setChatOpen(true); if (app.chatWide) app.setChatWide(false) } setArrangeOpen(false); setArrangeHint('已把画法发到对话，等模型返回布局预览…'); setWatch(r.runId) } catch (e: any) { setArrangeErr('发送失败：' + e.message) } finally { setArranging(false) } }

  // Follow the chat run that owns this request. No second timer or guessed "newest" result.
  const layoutRun = watch ? app.runs[watch] : null
  useEffect(()=>{
    if(!layoutRun) return
    if (layoutRun.toolCalls?.some((t:any)=>t.name==='storyos_propose_graph_view' && !t.isError && t.result?.proposalId)) {
      setReloadTick((n:number)=>n+1)
      setWatch(null); setArrangeHint('')
    } else if (!['queued','running'].includes(layoutRun.status)) {
      setWatch(null); setArrangeHint(layoutRun.error || '回复中没有新的布局，请在对话里继续。')
    }
  },[layoutRun])

  const jumpToSource = (pid: string | null | undefined, quote?: string) => { if (!pid) { toast('这个对象还没有可定位的原句'); return } const ok = app.openParagraphInDesk(pid, { quote, from: 'world' }); if (!ok) toast('原句所在段落已不存在，可能已被删改') }
  const sourceOf = (ent: any) => {
    let pid = ent.sourceParagraphId || null; let quote = ent.data?.sourceQuote || ent.data?.quote || ''; let relPid: string | null = null
    const myRels = relations.filter((r: any) => r.fromId === ent.id || r.toId === ent.id)
    if (!pid) { for (const r of myRels) if (r.sourceParagraphId) { relPid = r.sourceParagraphId; break } }
    const targetPid = pid || relPid; let chapter: any = null; let para: any = null
    if (targetPid) for (const c of snapshot?.chapters || []) { const p = (c.paragraphs || []).find((x: any) => x.id === targetPid); if (p) { chapter = c; para = p; break } }
    if (!para) { outer: for (const c of snapshot?.chapters || []) for (const p of (c.paragraphs || [])) { if (ent.name && String(p.text || '').includes(ent.name)) { chapter = c; para = p; break outer } } }
    if (!quote && para) { const t = String(para.text || ''); const at = ent.name ? t.indexOf(ent.name) : -1; if (at >= 0) { const s = Math.max(0, t.lastIndexOf('。', at) + 1); let e = t.indexOf('。', at + ent.name.length); if (e < 0) e = t.indexOf('\n', at); if (e < 0) e = Math.min(t.length, at + 80); else e += 1; quote = t.slice(s, e).trim().slice(0, 180) } else quote = t.slice(0, 120) }
    return { pid: para?.id || targetPid, chapter, quote: quote || '', para }
  }
  const pinEntity = (ent: any) => { const key = app.activeConvId || ('work:' + workId); app.updatePendingFor(key, (prev: any) => prev.entityRefs?.some((x: any) => x.id === ent.id) ? {} : { entityRefs: [...(prev.entityRefs || []), { id: ent.id, name: ent.name, kind: ent.kind, summary: ent.summary || '' }] }); app.setChatOpen(true); toast('已把「' + ent.name + '」放进本次待发引用') }
  const pinRelation = (r: any, other: any, fromName: string, toName: string) => { const key = app.activeConvId || ('work:' + workId); const item = { id: r.id, name: (other?.name || '对象') + ' · ' + (r.label || r.type || '关系'), summary: (r.label || r.type || '') + '：' + fromName + ' → ' + toName }; app.updatePendingFor(key, (prev: any) => prev.relationRefs?.some((x: any) => x.id === r.id) ? {} : { relationRefs: [...(prev.relationRefs || []), item] }); app.setChatOpen(true); toast('已把这条关系放进本次待发引用') }
  const askAbout = (ent: any) => { pinEntity(ent); app.setChatOpen(true); if (app.chatWide) app.setChatWide(false); app.bumpChatFocus(); toast('已选中「' + ent.name + '」，在对话里说说想怎么改它') }
  const setSelected = (id: string | null) => { setW({ selectedId: id, localExpanded: false }); if (id && !previewActiveRef.current && app.chatOpen && !app.chatWide && (app.chatOverlay || stageW < 800)) hideChatForCanvas() }

  const ticks = useMemo(() => Array.from({ length: 60 }, (_, i) => (<line key={i} x1={0} y1={-88} x2={0} y2={i % 5 === 0 ? -79 : -84} stroke={i % 5 === 0 ? '#4d758b' : '#9fafc2'} strokeWidth={i % 5 === 0 ? 1.2 : 0.8} transform={'rotate(' + (i * 6) + ')'} />)), [])
  const byId = useMemo(() => { const m: Record<string, any> = {}; for (const e of entities) m[e.id] = e; return m }, [entities])

  const renderNode = (ent: any) => {
    const p = model.pos[ent.id]; if (!p) return null
    const focused = ent.id === selectedId; const emphasized = model.emphasis.has(ent.id); const pinned = (app.pendingFor(app.activeConvId || ('work:' + workId)).entityRefs || []).some((x: any) => x.id === ent.id)
    const c = kcolor(ent.kind); const name = String(ent.name || '未命名'); const nm = focused ? (name.length > 10 ? name.slice(0, 9) + '…' : name) : (name.length > 7 ? name.slice(0, 6) + '…' : name)
    return (<g key={ent.id} className={'r49-node'+(ent.draft?' r49-sketch-node':'')} data-entity-id={ent.id} transform={'translate(' + p.x + ' ' + p.y + ')'} tabIndex={0} role="button" aria-label={'对象：' + name + '（' + fmtKind(ent.kind) + '）' + (focused ? '，已选中' : '')} aria-pressed={focused} onKeyDown={(e: any) => onNodeKey(e, ent)}>
      {ent.draft && <circle r={focused?102:59} fill="none" stroke="#b97622" strokeDasharray="5 4" strokeWidth={2}/>}
      <title>{name} · 拖动调整位置，点选查看；方向键微调</title>
      <g filter="url(#r49shade)">
        {focused ? (<g><circle r={97} fill="#fff" /><circle r={92} fill="url(#r49well)" stroke="#fff" strokeWidth={3} />{ticks}<circle r={78} fill="none" stroke="#a9c0d8" strokeWidth={1.2} opacity={0.8} /><circle r={71} fill="none" stroke={emphasized ? '#d98a1f' : '#7fa5d6'} strokeWidth={2} strokeDasharray="83 5 18 9 47 42 24 17" transform="rotate(-80)" />{pinned ? <circle r={98} fill="none" stroke="#2459be" strokeWidth={2.5} strokeDasharray="7 6" /> : null}</g>) : (<g><path d={HEX} fill="#c7d2df" transform="translate(0 4)" /><path d={HEX} fill="url(#r49milk)" stroke="#fff" strokeWidth={2} /><path d={HEX} transform="scale(.9)" fill="none" stroke={emphasized ? '#d98a1f' : c} strokeOpacity={emphasized ? 0.95 : 0.3} strokeWidth={emphasized ? 2.6 : 1.2} />{pinned ? <path d={HEX} transform="scale(1.06)" fill="none" stroke="#2459be" strokeWidth={2.4} strokeDasharray="7 6" /> : null}</g>)}
        <path d={HEX} fill="none" stroke="transparent" strokeWidth={6} className="r49-focusring" />
      </g>
      <g transform={focused ? 'translate(-15 -86)' : 'translate(-17 -36)'} stroke={c} fill="none" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d={KIND_GLYPH[ent.kind] || KIND_GLYPH.item} /></g>
      <text textAnchor="middle" fontSize={focused ? 23 : (nm.length > 6 ? 13.5 : 15.5)} fontWeight={650} fill="#193753" y={focused ? 13 : 17}>{nm}</text>
      {focused ? <text y={39} textAnchor="middle" fontSize={12} fill={c}>{fmtKind(ent.kind)} · {relations.filter((r: any) => r.fromId === ent.id || r.toId === ent.id).length} 条关联</text> : null}
    </g>)
  }

  const edges = () => {
    const out: any[] = []
    for (const r of relations) {
      if (!visibleIds.has(r.fromId) || !visibleIds.has(r.toId)) continue
      const a = model.pos[r.fromId], b = model.pos[r.toId]; if (!a || !b) continue
      const active = r.fromId === selectedId || r.toId === selectedId
      const inPending = (app.pendingFor(app.activeConvId || ('work:' + workId)).relationRefs || []).some((x: any) => x.id === r.id)
      const col = r.draft ? '#a06525' : inPending ? '#2459be' : active ? '#216a83' : '#7b91a6'; const width = active || inPending ? 2 : 1.25
      const label = String(r.label || r.type || '关系')
      const fa = byId[r.fromId], fb = byId[r.toId]
      if (r.fromId === r.toId) { out.push(<g key={r.id} className="r49-edge"><path d={'M' + (a.x + 40) + ' ' + (a.y - 60) + ' a34 34 0 1 1 38 20'} fill="none" stroke={col} strokeWidth={width} /><circle cx={a.x + 40} cy={a.y - 60} r={3} fill={col} /><circle cx={a.x + 78} cy={a.y - 40} r={3} fill={col} /><text x={a.x + 84} y={a.y - 72} style={{ fill: active ? col : '#50647a' }}>{label}</text></g>); continue }
      const dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx, dy) || 1; const ux = dx / len, uy = dy / len
      const ra = r.fromId === selectedId ? 96 : 57, rb = r.toId === selectedId ? 96 : 57
      const sx = a.x + ux * ra, sy = a.y + uy * ra, ex = b.x - ux * rb, ey = b.y - uy * rb
      const mx = (sx + ex) / 2, my = (sy + ey) / 2
      const arrow = r.directed ? (<polygon points={ex + ',' + ey + ' ' + (ex - ux * 11 - uy * 5.5) + ',' + (ey - uy * 11 + ux * 5.5) + ' ' + (ex - ux * 11 + uy * 5.5) + ',' + (ey - uy * 11 - ux * 5.5)} fill={col} />) : null
      out.push(<g key={r.id} className="r49-edge" data-relation-id={r.id}><title>{(fa?.name || '?') + (r.directed ? ' → ' : ' ↔ ') + (fb?.name || '?') + ' · ' + label}</title><line x1={sx} y1={sy} x2={ex} y2={ey} stroke={col} strokeWidth={width} strokeDasharray={r.semantic === 'causal' ? '6 4' : undefined} /><circle cx={sx} cy={sy} r={3.2} fill={col} /><circle cx={ex} cy={ey} r={3.2} fill={col} />{arrow}<text x={mx} y={my - 6}>{label.length > 12 ? label.slice(0, 11) + '…' : label}</text></g>)
    }
    return out
  }

  const groupRects = () => model.groups.map((g: any, i: number) => { const pts = g.entityIds.map((id: string) => model.pos[id]).filter(Boolean); if (!pts.length) return null; const minX = Math.min(...pts.map((p: any) => p.x)) - 66, maxX = Math.max(...pts.map((p: any) => p.x)) + 66, minY = Math.min(...pts.map((p: any) => p.y)) - 74, maxY = Math.max(...pts.map((p: any) => p.y)) + 74; return (<g key={'grp' + i} className="r49-groupbox"><rect x={minX} y={minY} width={maxX - minX} height={maxY - minY} rx={22} fill="#eef5ff55" stroke="#7da3d4" strokeWidth={1.3} strokeDasharray="7 6" /><text x={minX + 14} y={minY + 22} fontSize={13} fontWeight={600} fill="#3f6391">{g.label}</text></g>) })

  const myRels = selected ? relations.filter((r: any) => r.fromId === selected.id || r.toId === selected.id) : []
  const shownRels = w.localExpanded ? myRels : myRels.slice(0, 6)
  const src = selected && !selected.draft ? sourceOf(selected) : null
  const zoom = w.zoom || 1; const pan = w.pan || { x: 0, y: 0 }
  const pending = app.pendingFor(app.activeConvId || ('work:' + workId))

  return (<main className="r49-stage" data-view="world" aria-label="世界">
    <div className="r49-maphead" data-testid="world-head">
      {activePreview ? (<><div className="r49-prevtitle"><strong>预览 · {activePreview.summary || activePreview.instruction || '模型给出的布局'}</strong><span className="r49-small r49-previewextra">拖动节点可微调预览位置；点“用这个布局”才会保留，取消会回到你原来的布局（当前只是临时预览，未写入手排位置，也不改正文、事实与许可）。</span></div><span className="r49-grow" /><button type="button" className="r49-line" disabled={!!previewBusy} onClick={() => void cancelPreview(activePreview)} data-testid="layout-cancel">{previewBusy === 'cancel' ? '取消中…' : '取消'}</button><button type="button" className="r49-primary" disabled={!!previewBusy} onClick={() => void applyPreview(activePreview)} data-testid="layout-apply">{previewBusy === 'apply' ? <><Spinner />正在保留…</> : <><Icon n="check" size={15} />用这个布局</>}</button></>) : (<><strong>人物与线索</strong><div className="r49-mapfilters" role="group" aria-label="画布范围">{[['all', '全书'], ['local', '只看关联']].map(([k, t]) => <button type="button" key={k} aria-pressed={w.filter === k} className={w.filter === k ? 'on' : ''} onClick={() => setW({ filter: k })}>{t}</button>)}</div><div className="r49-seg r49-views-seg" role="group" aria-label="图谱视图">{VIEWS.map(([k, t]) => <button type="button" key={k} aria-pressed={view === k} className={view === k ? 'on' : ''} onClick={() => app.setWorld((prev: any) => ({ ...prev, view: k, selectedId: null, filter: 'all', localExpanded: false, undoStack: prev.undoStack || [] }))}>{t}</button>)}</div><span className="r49-grow" /><button type="button" className="r49-line" onClick={() => app.openTrials({ entity: selected?.draft ? null : selected })} data-testid="open-trials"><Icon n="pen" size={15} />试改与假设</button><button type="button" className="r49-raise" onClick={openArrange} data-testid="arrange"><Icon n="spark" size={15} />换个画法</button></>) }
    </div>
    {!!drafts.length && !activePreview && <div className="r49-sketchbar">
      <select aria-label="世界草图" value={plan?.proposalId || 'formal'} onChange={e=>setW({sketch:e.target.value,selectedId:null,filter:'all',zoom:1,pan:{x:0,y:0}})}>
        <option value="formal">仅看正式设定</option>
        {drafts.map((p:any)=><option key={p.proposalId} value={p.proposalId}>草图 · {p.title}</option>)}
      </select>
      {plan && <><span className="r49-small">虚线为构思 · 未定案</span>
        <button onClick={()=>editWithModel()}>接着聊</button>
        <button className="r49-raise" data-testid="review-plan" onClick={()=>{setIssue('');setReview({...plan,opId:uid('op_ui')})}}>查看与采用</button></>}
    </div>}
    {arrangeHint && !activePreview ? (<div className="r49-map-hintbar" role="status" data-testid="arrange-hint"><span>{watch ? <Spinner /> : null}{arrangeHint}</span><button type="button" className="r49-small" onClick={() => setArrangeHint('')} aria-label="关闭提示">✕</button></div>) : null}
    {viewsErr ? <div className="r49-map-hintbar" role="alert"><span>{viewsErr}</span><button type="button" className="r49-small" onClick={() => setReloadTick((x: number) => x + 1)}>重试</button></div> : null}
    {appliedViews.length && !activePreview ? (<div className="r49-map-hintbar" data-testid="applied-views"><span>已应用的画法：{appliedViews.map((v: any) => v.summary || v.instruction || '布局').join('；')}（只影响画布呈现，不改正文、事实与许可）</span><button type="button" className="r49-small" onClick={() => void undoAppliedLayout()}>撤销应用</button></div>) : null}
    <div className="r49-mapstage" data-preview={activePreview ? '1' : '0'} ref={stageRef}>
      <div className="r49-map">
        {loadErr ? (<div className="r49-chat-error" role="alert" style={{ position: 'absolute', zIndex: 5, left: 20, right: 20, top: 46 }}>{loadErr}<button type="button" className="r49-line" onClick={() => setReloadTick((x: number) => x + 1)}>重试</button></div>) : null}
        {loading && !graph ? <div className="r49-welcome" style={{ position: 'absolute', inset: 0 }}><Spinner /><span>正在读取世界图谱…</span></div> : null}
        {!graph && !loading && !loadErr ? null : (
          <svg ref={svgRef} className={'r49-mapsvg' + (dragSel ? ' moving' : '')} viewBox={'0 0 ' + VW + ' ' + VH} preserveAspectRatio="xMidYMid meet" role="application" aria-label="人物与线索关系画布：Tab 选择对象，方向键微调，Enter 查看详情；拖动空白平移，滚轮缩放" data-testid="world-canvas" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={(e: any) => endDrag(e, false)} onPointerCancel={(e: any) => endDrag(e, true)}>
            <defs>
              <filter id="r49shade" x="-80%" y="-80%" width="260%" height="260%"><feDropShadow dx="-4" dy="-5" stdDeviation="4.5" floodColor="#ffffff" floodOpacity="0.95" /><feDropShadow dx="4" dy="8" stdDeviation="6" floodColor="#223552" floodOpacity="0.2" /></filter>
              <linearGradient id="r49milk" x2="0.8" y2="0.9"><stop stopColor="#fff" /><stop offset="0.6" stopColor="#f1f5fa" /><stop offset="1" stopColor="#dce4ed" /></linearGradient>
              <radialGradient id="r49well" cx="0.58" cy="0.63" r="0.65"><stop stopColor="#fff" /><stop offset="0.76" stopColor="#f6f9fc" /><stop offset="0.9" stopColor="#e0e7ee" /><stop offset="1" stopColor="#bac6d3" /></radialGradient>
            </defs>
            <g transform={'translate(' + (CX + pan.x) + ' ' + (CY + pan.y) + ') scale(' + zoom + ') translate(' + (-CX) + ' ' + (-CY) + ')'}>
              {groupRects()}
              <g>{edges()}</g>
              {visibleEntities.map(renderNode)}
            </g>
          </svg>)
        }
        <div className="r49-maplegend">{kindSet.map((k: any) => <span key={k}><i className="r49-key" style={{ background: kcolor(k) }} />{fmtKind(k)}</span>)}</div>
        {!loading && graph && entities.length === 0 && !activePreview ? (<div className="r49-welcome" style={{ position: 'absolute', left: '50%', top: '42%', transform: 'translate(-50%,-50%)', margin: 0, width: 'min(420px,86%)', zIndex: 3 }}><Icon n="world" /><h2>这里还很安静</h2><p>关系画布会显示作品里的{VIEWS.find((v: any) => v[0] === view)?.[1] || '对象'}。可以先在对话里让助手梳理人物与线索，或稍后在资料里查看已有内容。</p><button type="button" className="r49-line" style={{ marginTop: 10 }} onClick={() => { app.setChatOpen(true); app.bumpChatFocus() }}><Icon n="chat" size={15} />去对话里聊聊</button></div>) : null}
        <div className="r49-maptools" role="toolbar" aria-label="画布工具">
          <button type="button" className="r49-ib" aria-label="缩小" title="缩小" onClick={() => zoomBy(-0.15)}><Icon n="minus" /></button><small data-testid="zoom">{Math.round(zoom * 100)}%</small><button type="button" className="r49-ib" aria-label="放大" title="放大" onClick={() => zoomBy(0.15)}><Icon n="plus" /></button>
          <button type="button" className="r49-ib" aria-label="适合画布" title="适合画布" onClick={fit}><Icon n="focus" /></button>
          <button type="button" className="r49-ib" aria-label="撤销布局" title="撤销布局" onClick={() => void undoLayout()} data-testid="undo-layout"><Icon n="undo" /></button>
          <button type="button" className="r49-ib" aria-label="恢复初始布局" title="恢复初始布局" onClick={() => void restoreInitial()} data-testid="restore-layout"><Icon n="history" /></button>
        </div>
        {!activePreview ? <small className="r49-maphint">拖动节点调整位置 · 拖动空白平移 · 滚轮缩放</small> : null}
        {toastLocal && !activePreview ? <div className="r49-map-toast" role="status">{toastLocal}</div> : null}
      </div>
      {selected && !activePreview ? (<div className="r49-mapinfo r49-mapdrawer" data-testid="world-detail" role="region" aria-label={'对象详情：' + (selected.name || '')}>
        <button type="button" className="r49-ib r49-drawer-close" aria-label="收起对象详情" title="收起详情，回到画布" onClick={() => setW({ selectedId: null })} data-testid="world-detail-close"><Icon n="close" size={16} /></button>
        <div>
          <div className="r49-eyebrow" style={{ color: kcolor(selected.kind) }}>{fmtKind(selected.kind)}　/　{snapshot?.work?.title || ''}</div>
          <h2>{selected.name}</h2>
          {selected.draft && <button className="r49-raise" onClick={()=>editItem(selected.id)}>编辑草图节点</button>}
          <p style={{ lineHeight: 1.85, color: '#33496a' }}>{selected.summary || '（还没有摘要；可以聊聊这个对象，或回原文找它的出场。）'}</p>
          <div className="r49-row"><button type="button" className="r49-soft" onClick={() => selected.draft ? editWithModel(selected.id) : askAbout(selected)} data-testid="ask-node"><Icon n="chat" size={15} />聊聊{selected.name}</button><button type="button" className="r49-line" aria-pressed={w.filter === 'local'} onClick={() => setW({ filter: w.filter === 'local' ? 'all' : 'local' })}><Icon n="focus" size={15} />{w.filter === 'local' ? '看全书' : '只看关联'}</button></div>
          <hr />
          {src && (src.chapter || src.quote) ? (<><div className="r49-eyebrow">{src.chapter ? '第 ' + (snapshot.chapters.indexOf(src.chapter) + 1) + ' 章 · ' + src.chapter.title : '来源'}</div>{src.quote ? <q data-testid="source-quote">{src.quote}</q> : <p className="r49-muted">这个对象还没有记录来源原句。</p>}{src.pid ? <button type="button" className="r49-line" onClick={() => jumpToSource(src.pid, src.quote)} data-testid="jump-source"><Icon n="arrow" size={15} />去原文</button> : null}</>) : (<p className="r49-muted">这个对象还没有记录来源原句；可先回原文或和助手聊聊它的出处。</p>)}
          <hr />
          <div className="r49-eyebrow">{myRels.length ? '关系 · ' + myRels.length + ' 条' : '关系'}</div>
          {myRels.length === 0 ? <p className="r49-muted" style={{ marginTop: 6 }}>暂时没有关联。可以和助手聊聊它与谁有关。</p> : (<div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 7 }}>{shownRels.map((r: any) => { const otherId = r.fromId === selected.id ? r.toId : r.fromId; const other = byId[otherId]; return (<div key={r.id} className="r49-relrow"><div style={{ minWidth: 0, flex: 1 }}><button type="button" className="r49-relname" onClick={() => setSelected(otherId)}>{other?.name || '（对象已移除）'}</button><div className="r49-small">{r.fromId === selected.id ? (r.directed ? '→ ' : '↔ ') : (r.directed ? '← ' : '↔ ')}{r.label || r.type}{r.semantic === 'causal' ? ' · 因果' : ''}</div></div><button type="button" className="r49-small" onClick={() => r.draft ? editWithModel(r.id) : pinRelation(r, other, byId[r.fromId]?.name || '?', byId[r.toId]?.name || '?')} aria-label={'引用与 ' + (other?.name || '') + ' 的关系'}>引用</button></div>) })}</div>)}
          {myRels.length > 6 ? <button type="button" className="r49-small" style={{ marginTop: 8 }} onClick={() => setW({ localExpanded: !w.localExpanded })}>{w.localExpanded ? '收起关联' : '局部展开全部 ' + myRels.length + ' 条关联'}</button> : null}
          <hr />
          {!selected.draft && <><div className="r49-eyebrow">试着改关系 / 假设检验</div>
          <p className="r49-muted" style={{ marginTop: 6 }}>临时试改只显示差异（琥珀色），不改正式正文。例：让两个人“小时候就认识”，先看会牵动什么，再决定保留或撤回。</p>
          <div className="r49-row"><button type="button" className="r49-line" onClick={() => app.openTrials({ entity: selected, label: selected.name })} data-testid="trial-relation"><Icon n="pen" size={15} />试着改关系…</button></div>
          </>}
          {pending.trialId ? <p className="r49-small" style={{ marginTop: 8, color: '#7e4e0c' }}>本次待发已带上试改：{pending.trialLabel || pending.trialId}（只作假设上下文，不改正式记录）。</p> : null}
        </div>
      </div>) : null}
    </div>
    {review && <Dialog title={review.title} onClose={()=>setReview(null)} footer={<>
      <button onClick={()=>setReview(null)}>继续构思</button>
      <button className="r49-primary" disabled={saving} data-testid="apply-plan" onClick={()=>void savePlan('apply')}>采用以下设定</button></>}>
      <p>以下内容将写入正式世界或大纲，不改正文。</p>
      {review.items.filter((i:any)=>i.status==='proposed').map((i:any)=>{
        const name=(ref:string)=>review.items.find((n:any)=>n.ref===ref)?.name || byId[ref]?.name || ref
        return <div key={i.itemId} className="r49-planitem">
          <button className="r49-line" onClick={()=>{setReview(null);editItem(i.itemId)}}>修改</button>
          <strong>{i.kind==='relation'?name(i.fromRef)+(i.directed===false?' ↔ ':' → ')+name(i.toRef)+' · '+i.type:i.name||i.title}</strong>
          <div>{i.label||i.summary||i.content}</div>
        </div>})}
      {issue && <p role="alert">{issue}</p>}
    </Dialog>}
    {editing && <Dialog title="修改草图" onClose={()=>setEditing(null)} footer={<>
      <button onClick={()=>setEditing(null)}>取消</button><button className="r49-primary" disabled={saving||!editing.name.trim()} onClick={()=>void savePlan('amend')}>保存草图</button></>}>
      <label>{editing.item.kind==='relation'?'关系说明':'名称'}<input aria-label="草图名称或关系" value={editing.name} onChange={e=>setEditing({...editing,name:e.target.value})}/></label>
      {editing.item.kind!=='relation' && <textarea aria-label="草图说明" value={editing.summary} onChange={e=>setEditing({...editing,summary:e.target.value})}/>}
      {issue && <p role="alert">{issue}</p>}
    </Dialog>}
    {arrangeOpen ? (<Dialog title="换个画法" onClose={() => setArrangeOpen(false)} footer={<><button type="button" className="r49-line" onClick={() => setArrangeOpen(false)} disabled={arranging}>取消</button><button type="button" className="r49-primary" disabled={arranging || !instruction.trim()} onClick={() => void sendArrange()} data-testid="send-arrange">{arranging ? <><Spinner />发送中…</> : <><Icon n="up" size={15} />发到对话</>}</button></>}>
      <p>用一句话说说想怎么排，比如“把{selected?.name || '主角'}放在中间”“按章节排”“人物和线索分列”。这句话会原样发到当前对话，由模型按它的理解给出布局提案。</p>
      <p className="r49-small" style={{ marginTop: 6 }}>模型返回后先在这里显示预览；你点“用这个布局”才会保留，也可取消。画法只影响画布呈现，不改正文、事实与许可。{!modelReady ? ' 当前模型未配置，仍会发给服务端，但可能不会得到回复。' : ''}</p>
      <textarea aria-label="描述画法" rows={3} autoFocus value={instruction} onChange={(e: any) => setInstruction(e.target.value)} placeholder="例如：把林安放在中间，其他人物围绕他" onKeyDown={(e: any) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) { e.preventDefault(); void sendArrange() } }} />
      {arrangeErr ? <div className="r49-chat-error" role="alert">{arrangeErr}</div> : null}
      <p className="r49-small">还没返回时不会假装完成；你可以收起对话框，回到对话里看真实进展。</p>
    </Dialog>) : null}
  </main>)
}
