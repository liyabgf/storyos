import { StoryError } from '../domain/work-service.ts'
import { newId, nowIso, safeJson } from '../domain/text.ts'

/** 画布视图编排：只影响呈现（位置/显隐/强调/顺序/分组），绝不改正文、世界记录或授权。提案先预览，作者保留后才生效，可取消/撤销/恢复初始布局。 */
export interface GraphViewPositionInput { entityId?: string; id?: string; name?: string; x?: number; y?: number; hidden?: boolean; emphasis?: boolean | 'high' | 'normal' | 'muted' }
export interface GraphViewGroup { label: string; entityIds: string[] }
export interface GraphViewChanges { runId?: string; sketchId?: string; positions: { entityId: string; x?: number; y?: number }[]; hidden: string[]; shown: string[]; emphasized: string[]; deEmphasized: string[]; order: string[] | null; focus: string[] | null; groups: GraphViewGroup[] | null }
export interface GraphLayoutState { positions: Record<string, { x: number; y: number }>; hidden: string[]; emphasis: string[]; order: string[] | null; focus: string[] | null; groups: GraphViewGroup[] | null; proposalId: string | null; updatedAt: string | null }
export interface GraphViewProposalView { proposalId: string; workId: string; view: string; status: string; instruction: string; summary: string; changes: GraphViewChanges; createdAt: string; appliedAt: string | null; undoneAt: string | null }

const VIEWS = ['overview', 'world', 'characters', 'events', 'outline', 'relations']
const MAX_POSITIONS = 240
function emptyState(): GraphLayoutState { return { positions: {}, hidden: [], emphasis: [], order: null, focus: null, groups: null, proposalId: null, updatedAt: null } }
function clampCoord(n: any): number | null { const v = Number(n); if (!Number.isFinite(v)) return null; return Math.max(-20000, Math.min(20000, Math.round(v * 100) / 100)) }
function uniq(list: any): string[] { return [...new Set((Array.isArray(list) ? list : []).map((x: any) => String(x)).filter(Boolean))] }

export function ensureGraphViewSchema(store: any): void {
  store.run("CREATE TABLE IF NOT EXISTS graph_layout_proposals (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, view TEXT NOT NULL, instruction TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', changes_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'preview', before_state_json TEXT, after_state_json TEXT, created_at TEXT NOT NULL, applied_at TEXT, undone_at TEXT, cancelled_at TEXT)")
  store.run('CREATE INDEX IF NOT EXISTS idx_graph_layout_proposals_work ON graph_layout_proposals(work_id, view, created_at)')
  store.run("CREATE TABLE IF NOT EXISTS graph_layout_state (work_id TEXT NOT NULL, view TEXT NOT NULL, state_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, PRIMARY KEY(work_id, view))")
}

export function readGraphLayoutState(store: any, workId: string, view: string): GraphLayoutState {
  try { const row = store.one('SELECT state_json, updated_at FROM graph_layout_state WHERE work_id=? AND view=?', workId, view); if (!row) return emptyState(); const raw = safeJson<any>(row.state_json, {}) || {}; const st = emptyState(); for (const [id, p] of Object.entries(raw.positions || {})) { const x = clampCoord((p as any)?.x), y = clampCoord((p as any)?.y); if (x !== null && y !== null) st.positions[id] = { x, y } } st.hidden = uniq(raw.hidden); st.emphasis = uniq(raw.emphasis); st.order = Array.isArray(raw.order) ? uniq(raw.order) : null; st.focus = Array.isArray(raw.focus) ? uniq(raw.focus) : null; st.groups = Array.isArray(raw.groups) ? raw.groups.map((g: any) => ({ label: String(g.label || ''), entityIds: uniq(g.entityIds) })).filter((g: any) => g.entityIds.length) : null; st.proposalId = raw.proposalId ? String(raw.proposalId) : null; st.updatedAt = row.updated_at || null; return st } catch { return emptyState() }
}
function writeState(store: any, workId: string, view: string, state: GraphLayoutState): void { const now = nowIso(); const { updatedAt: _u, ...rest } = state; store.run('INSERT INTO graph_layout_state(work_id,view,state_json,updated_at) VALUES(?,?,?,?) ON CONFLICT(work_id,view) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at', workId, view, JSON.stringify(rest), now); state.updatedAt = now }

/** 手动拖动某个节点时，若该视图已有编排叠加层，让手动位置覆盖叠加层坐标，避免拖了又跳回。 */
export function syncGraphLayoutManualPosition(store: any, workId: string, view: string, entityId: string, x: number, y: number): void {
  try { ensureGraphViewSchema(store); const row = store.one('SELECT 1 AS ok FROM graph_layout_state WHERE work_id=? AND view=?', workId, view); if (!row) return; const st = readGraphLayoutState(store, workId, view); const cx = clampCoord(x), cy = clampCoord(y); if (cx === null || cy === null) return; st.positions[entityId] = { x: cx, y: cy }; writeState(store, workId, view, st) } catch { /* 位置叠加层是呈现增强，不影响既有拖动保存 */ }
}

export class GraphViewService {
  constructor(readonly store: any, readonly works: any, readonly world: any) { ensureGraphViewSchema(store) }

  private mapRow(r: any): GraphViewProposalView { return { proposalId: r.id, workId: r.work_id, view: r.view, status: r.status, instruction: r.instruction || '', summary: r.summary || '', changes: safeJson<GraphViewChanges>(r.changes_json, { positions: [], hidden: [], shown: [], emphasized: [], deEmphasized: [], order: null, focus: null, groups: null }), createdAt: r.created_at, appliedAt: r.applied_at || null, undoneAt: r.undone_at || null } }

  private resolveEntities(workId: string, view: string, sketchId?:string): { map: Map<string, any>; byName: Map<string, any[]> } {
    const g = this.world.getGraph(workId, view); const map = new Map<string, any>(); const byName = new Map<string, any[]>()
    for (const e of g.entities || []) { map.set(String(e.id), e); const k = String(e.name || '').trim(); if (!byName.has(k)) byName.set(k, []); byName.get(k)!.push(e) }
    if (sketchId) {
      const rows=this.store.all("SELECT i.id,i.payload_json FROM proposal_items i JOIN proposals p ON p.id=i.proposal_id WHERE p.work_id=? AND p.id=? AND i.kind IN ('entity','outline') AND i.status='proposed'",workId,sketchId)
      for(const row of rows){
        const v=safeJson<any>(row.payload_json,{})
        const name=String(v.name||v.title||'')
        const e={id:row.id,name}
        map.set(row.id,e)
        byName.set(name,[...(byName.get(name)||[]),e])
      }
    }
    return { map, byName }
  }
  private resolveToken(token: any, ctx: { map: Map<string, any>; byName: Map<string, any[]> }, view: string): string {
    const t = String(token ?? '').trim(); if (!t) throw new StoryError('GRAPH_VIEW_BAD_ENTITY', '画布编排包含空对象标识', 400)
    if (ctx.map.has(t)) return t
    const hits = ctx.byName.get(t) || []
    if (hits.length === 1) return String(hits[0].id)
    if (hits.length > 1) throw new StoryError('GRAPH_VIEW_AMBIGUOUS_ENTITY', '画布视图 ' + view + ' 中有多个同名对象「' + t + '」，请用对象 ID 指明', 400, { name: t, ids: hits.map((h: any) => h.id) })
    throw new StoryError('GRAPH_VIEW_UNKNOWN_ENTITY', '对象「' + t + '」不在当前画布视图 ' + view + ' 中；只能编排可见对象，不能创建或改动作品对象', 404, { entity: t, view })
  }

  create(workId: string, input: { runId?:string; sketchId?:string; view?: any; instruction?: any; summary?: any; changes?: any }): GraphViewProposalView {
    this.works.requireWork(workId)
    const view = String(input?.view || 'overview'); if (!VIEWS.includes(view)) throw new StoryError('GRAPH_VIEW_BAD_VIEW', '未知画布视图：' + view + '（可用：' + VIEWS.join('、') + '）', 400)
    const ctx = this.resolveEntities(workId, view,input.sketchId)
    const raw: any = input?.changes && typeof input.changes === 'object' ? input.changes : (input || {})
    const changes: GraphViewChanges = { positions: [], hidden: [], shown: [], emphasized: [], deEmphasized: [], order: null, focus: null, groups: null }
    if(input.runId)changes.runId=input.runId
    if(input.sketchId)changes.sketchId=input.sketchId
    const rawPos = Array.isArray(raw.positions) ? raw.positions.slice(0, MAX_POSITIONS) : []
    const hidden = new Set<string>(), shown = new Set<string>()
    for (const p of rawPos) {
      const id = this.resolveToken(p?.entityId ?? p?.id ?? p?.name, ctx, view)
      const entry: any = { entityId: id }
      if (p?.x !== undefined) { const x = clampCoord(p.x); if (x === null) throw new StoryError('GRAPH_VIEW_BAD_POSITION', '对象「' + id + '」的横坐标无效', 400); entry.x = x }
      if (p?.y !== undefined) { const y = clampCoord(p.y); if (y === null) throw new StoryError('GRAPH_VIEW_BAD_POSITION', '对象「' + id + '」的纵坐标无效', 400); entry.y = y }
      if (typeof p?.hidden === 'boolean') { if (p.hidden) { hidden.add(id); shown.delete(id) } else { shown.add(id); hidden.delete(id) } }
      if (p?.emphasis === true || p?.emphasis === 'high' || p?.emphasis === 'normal') { if (!changes.emphasized.includes(id)) changes.emphasized.push(id); changes.deEmphasized = changes.deEmphasized.filter(x => x !== id) }
      if (p?.emphasis === false || p?.emphasis === 'muted' || p?.emphasis === 'low') { if (!changes.deEmphasized.includes(id)) changes.deEmphasized.push(id); changes.emphasized = changes.emphasized.filter(x => x !== id) }
      if (Object.keys(entry).length > 1 || p?.emphasis !== undefined) { if (Object.keys(entry).length > 1) changes.positions.push(entry) }
    }
    for (const t of Array.isArray(raw.hidden) ? raw.hidden : []) { const id = this.resolveToken(t, ctx, view); hidden.add(id); shown.delete(id) }
    for (const t of Array.isArray(raw.shown) ? raw.shown : []) { const id = this.resolveToken(t, ctx, view); shown.add(id); hidden.delete(id) }
    for (const t of Array.isArray(raw.emphasis) ? raw.emphasis : []) { const id = this.resolveToken(t, ctx, view); if (!changes.emphasized.includes(id)) changes.emphasized.push(id); changes.deEmphasized = changes.deEmphasized.filter(x => x !== id) }
    for (const t of Array.isArray(raw.deEmphasis) ? raw.deEmphasis : []) { const id = this.resolveToken(t, ctx, view); if (!changes.deEmphasized.includes(id)) changes.deEmphasized.push(id); changes.emphasized = changes.emphasized.filter(x => x !== id) }
    changes.hidden = [...hidden]; changes.shown = [...shown]
    if (Array.isArray(raw.order)) { const seen = new Set<string>(); changes.order = raw.order.slice(0, MAX_POSITIONS).map((t: any) => this.resolveToken(t, ctx, view)).filter((id: string) => { if (seen.has(id)) return false; seen.add(id); return true }) }
    if (Array.isArray(raw.focus)) { const seen = new Set<string>(); changes.focus = raw.focus.slice(0, 48).map((t: any) => this.resolveToken(t, ctx, view)).filter((id: string) => { if (seen.has(id)) return false; seen.add(id); return true }) }
    if (Array.isArray(raw.groups)) { changes.groups = []; for (const g of raw.groups.slice(0, 24)) { const label = String(g?.label || g?.name || '').trim().slice(0, 80); if (!label) throw new StoryError('GRAPH_VIEW_BAD_GROUP', '分组需要有名称', 400); const rawMembers = g?.entityIds ?? g?.entities ?? g?.ids ?? g?.members ?? []; const seen = new Set<string>(); const ids = (Array.isArray(rawMembers) ? rawMembers : []).slice(0, MAX_POSITIONS).map((t: any) => this.resolveToken(t, ctx, view)).filter((id: string) => { if (seen.has(id)) return false; seen.add(id); return true }); if (ids.length) changes.groups.push({ label, entityIds: ids }) } if (!changes.groups.length) changes.groups = null }
    const noop = !changes.positions.length && !changes.hidden.length && !changes.shown.length && !changes.emphasized.length && !changes.deEmphasized.length && !changes.order && !changes.focus && !changes.groups
    if (noop) throw new StoryError('GRAPH_VIEW_EMPTY', '这次编排没有产生任何视图变化（位置、显隐、强调、顺序或分组皆为空）', 400)
    const id = newId('gvw'), now = nowIso()
    this.store.run("INSERT INTO graph_layout_proposals(id,work_id,view,instruction,summary,changes_json,status,created_at) VALUES(?,?,?,?,?,?,'preview',?)", id, workId, view, String(input?.instruction || '').slice(0, 2000), String(input?.summary || '').slice(0, 1200), JSON.stringify(changes), now)
    return this.mapRow(this.store.one('SELECT * FROM graph_layout_proposals WHERE id=?', id))
  }

  list(workId: string, opts: { view?: string; status?: string; limit?: number } = {}): GraphViewProposalView[] {
    this.works.requireWork(workId)
    let rows = this.store.all('SELECT * FROM graph_layout_proposals WHERE work_id=? ORDER BY created_at DESC, rowid DESC', workId)
    if (opts.view) rows = rows.filter((r: any) => r.view === opts.view)
    if (opts.status) rows = rows.filter((r: any) => r.status === opts.status)
    return rows.slice(0, Math.max(1, Math.min(50, Number(opts.limit) || 20))).map((r: any) => this.mapRow(r))
  }
  get(workId: string, proposalId: string): any { this.works.requireWork(workId); const r = this.store.one('SELECT * FROM graph_layout_proposals WHERE id=? AND work_id=?', proposalId, workId); if (!r) throw new StoryError('GRAPH_VIEW_NOT_FOUND', '找不到这次画布编排提案', 404); return r }

  apply(workId: string, proposalId: string, opts: { positions?: GraphViewPositionInput[] } = {}): { proposal: GraphViewProposalView; view: string; layout: GraphLayoutState } {
    const r = this.get(workId, proposalId); if (r.status !== 'preview') throw new StoryError('GRAPH_VIEW_NOT_PREVIEW', r.status === 'applied' ? '这次画布编排已经保留' : '这次画布编排已取消或已撤销，不能重复应用', 409, { status: r.status })
    const view = r.view; this.world.getGraph(workId, view)
    const before = readGraphLayoutState(this.store, workId, view); const next: GraphLayoutState = JSON.parse(JSON.stringify(before)); next.positions = next.positions || {}
    const changes: GraphViewChanges = safeJson(r.changes_json, { positions: [], hidden: [], shown: [], emphasized: [], deEmphasized: [], order: null, focus: null, groups: null })
    // 作者在预览里亲手微调的位置优先于模型建议。
    const ctx = this.resolveEntities(workId, view)
    if (Array.isArray(opts.positions) && opts.positions.length) { const adj = this.create(workId, { view, sketchId:changes.sketchId, instruction: '预览微调', summary: '预览微调', changes: { positions: opts.positions } }); try { const adjChanges: GraphViewChanges = adj.changes; for (const p of adjChanges.positions) changes.positions = changes.positions.filter(x => x.entityId !== p.entityId).concat([p]); for (const id of adjChanges.hidden) { if (!changes.hidden.includes(id)) changes.hidden.push(id) } for (const id of adjChanges.shown) changes.hidden = changes.hidden.filter(x => x !== id); void ctx } finally { this.store.run("DELETE FROM graph_layout_proposals WHERE id=?", adj.proposalId) } }
    for (const p of changes.positions || []) { const cur = next.positions[p.entityId] || {}; if (p.x !== undefined) cur.x = p.x; if (p.y !== undefined) cur.y = p.y; if (cur.x === undefined || cur.y === undefined) continue; next.positions[p.entityId] = { x: cur.x, y: cur.y } }
    const hidden = new Set(next.hidden || []); for (const id of changes.shown || []) hidden.delete(id); for (const id of changes.hidden || []) hidden.add(id); next.hidden = [...hidden]
    const emph = new Set(next.emphasis || []); for (const id of changes.deEmphasized || []) emph.delete(id); for (const id of changes.emphasized || []) emph.add(id); next.emphasis = [...emph]
    if (changes.order) next.order = changes.order
    if (changes.focus) next.focus = changes.focus
    if (changes.groups) next.groups = changes.groups
    next.proposalId = proposalId
    const now = nowIso(); writeState(this.store, workId, view, next)
    this.store.run("UPDATE graph_layout_proposals SET status='applied', applied_at=?, before_state_json=?, after_state_json=?, changes_json=? WHERE id=?", now, JSON.stringify(before), JSON.stringify(next), JSON.stringify(changes), proposalId)
    return { proposal: this.mapRow(this.store.one('SELECT * FROM graph_layout_proposals WHERE id=?', proposalId)), view, layout: readGraphLayoutState(this.store, workId, view) }
  }
  cancel(workId: string, proposalId: string): { proposal: GraphViewProposalView; cancelled: boolean } { const r = this.get(workId, proposalId); if (r.status !== 'preview') return { proposal: this.mapRow(r), cancelled: false }; this.store.run("UPDATE graph_layout_proposals SET status='cancelled', cancelled_at=? WHERE id=?", nowIso(), proposalId); return { proposal: this.mapRow(this.store.one('SELECT * FROM graph_layout_proposals WHERE id=?', proposalId)), cancelled: true } }
  undo(workId: string, opts: { view?: string } = {}): { undone: GraphViewProposalView | null; view?: string; layout?: GraphLayoutState } {
    this.works.requireWork(workId)
    let rows = this.store.all("SELECT * FROM graph_layout_proposals WHERE work_id=? AND status='applied' ORDER BY applied_at DESC, rowid DESC", workId)
    if (opts.view) rows = rows.filter((r: any) => r.view === opts.view)
    const last = rows[0]; if (!last) return { undone: null }
    const before: GraphLayoutState = safeJson<any>(last.before_state_json, emptyState()) || emptyState()
    const restored: GraphLayoutState = { ...emptyState(), ...before, proposalId: before.proposalId || null }
    writeState(this.store, workId, last.view, restored)
    this.store.run("UPDATE graph_layout_proposals SET status='undone', undone_at=? WHERE id=?", nowIso(), last.id)
    return { undone: this.mapRow(this.store.one('SELECT * FROM graph_layout_proposals WHERE id=?', last.id)), view: last.view, layout: readGraphLayoutState(this.store, workId, last.view) }
  }
  restoreInitial(workId: string, view?: string): { restored: boolean; view: string | null; layout: GraphLayoutState | null; clearedManualPositions: number; undoneProposals: number } {
    this.works.requireWork(workId)
    if (view) { if (!VIEWS.includes(view)) throw new StoryError('GRAPH_VIEW_BAD_VIEW', '未知画布视图：' + view, 400); const manual = this.store.all('SELECT entity_id FROM graph_positions WHERE work_id=? AND view=?', workId, view).length; this.store.run('DELETE FROM graph_positions WHERE work_id=? AND view=?', workId, view); this.store.run('DELETE FROM graph_layout_state WHERE work_id=? AND view=?', workId, view); const now = nowIso(); const undone = this.store.all("SELECT id FROM graph_layout_proposals WHERE work_id=? AND view=? AND status='applied'", workId, view).length; this.store.run("UPDATE graph_layout_proposals SET status='undone', undone_at=? WHERE work_id=? AND view=? AND status='applied'", now, workId, view); return { restored: true, view, layout: emptyState(), clearedManualPositions: manual, undoneProposals: undone } }
    const manual = this.store.all('SELECT entity_id FROM graph_positions WHERE work_id=?', workId).length; this.store.run('DELETE FROM graph_positions WHERE work_id=?', workId); this.store.run('DELETE FROM graph_layout_state WHERE work_id=?', workId); const now = nowIso(); const undone = this.store.all("SELECT id FROM graph_layout_proposals WHERE work_id=? AND status='applied'", workId).length; this.store.run("UPDATE graph_layout_proposals SET status='undone', undone_at=? WHERE work_id=? AND status='applied'", now, workId); return { restored: true, view: null, layout: null, clearedManualPositions: manual, undoneProposals: undone }
  }
}

/** 模型工具 storyos_propose_graph_view 的参数摘要：只产出视图提案，不执行界面代码。 */
export function graphViewToolDescription(): string { return '作者明确要求换一种画法、重排/分组/突出/隐藏画布时，创建一个只影响呈现的可撤回预览。只能操作当前作品当前画布视图中真实存在的对象（用视图上下文里的对象 ID 或唯一姓名）；不得创建/修改作品对象、关系、正文或授权。changes 可组合 positions([{entityId,x,y,hidden?,emphasis?}])、order(对象ID/唯一姓名数组，表示呈现顺序)、focus(重点对象数组)、groups([{label,entityIds}])、hidden、shown、emphasis、deEmphasis。坐标使用画布视口单位：宽 0..1000、高 0..700，中心约为 (500,350)；请把节点放在大约 x 100..900、y 110..600 的可见范围内，避免重叠或被裁切。只给 order 时界面会自行按顺序排布；同时给 positions 时以 positions 的明确坐标为准。返回 proposalId 后由作者在界面预览、微调、保留或取消；不要声称已应用。' }
