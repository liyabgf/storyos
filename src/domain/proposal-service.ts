import { WorkService, StoryError, receiptOf, type OpInput, type OpResult } from './work-service.ts'
import { ENTITY_KINDS } from './world-service.ts'
import { newId, nowIso, safeJson, sha256 } from './text.ts'
import type { WorldService } from './world-service.ts'

export interface StructureItemInput {
  id?: string; ref?: string; tempRef?: string; kind: 'entity' | 'relation' | 'outline';
  entityKind?: string; name?: string; summary?: string; data?: Record<string, any>; title?: string; content?: string; nodeType?: string; parentRef?: string | null;
  fromRef?: string; toRef?: string; type?: string; label?: string; directed?: boolean; semantic?: 'causal' | 'association'; causal?: boolean; conditions?: string; condition?: string; cost?: string; inactiveReason?: string; consequences?: string;
  targetId?: string; action?: 'create' | 'reuse'; unresolved?: string[] | string;
}
export interface StructurePlanInput { title?: string; note?: string; conversationId?: string | null; originMessageId?: string | null; runId?: string | null; items: StructureItemInput[] }

const text = (v: any) => typeof v === 'string' ? v.trim() : ''
const uniq = (a: any[]) => [...new Set(a.filter(x => typeof x === 'string' && x.trim()))]

/** 讨论中的作品结构方案：稳定项引用、版本、依赖和正式落地共用这一份记录。方案本身不进入世界资产，确认落地才在同一事务写出。 */
export class ProposalService {
  readonly store: any
  constructor(readonly works: WorkService, readonly world: WorldService) { this.store = works.store }

  private normalizeItem(input: StructureItemInput, ordinal: number): any {
    const kind = input?.kind
    const unresolved = Array.isArray(input?.unresolved) ? input!.unresolved!.map(String).filter(Boolean) : input?.unresolved ? [String(input.unresolved)] : []
    const common = { kind, action: input?.action === 'reuse' ? 'reuse' : 'create', targetId: text(input?.targetId) || null, unresolved }
    if (kind === 'entity') {
      const entityKind = text(input?.entityKind || input?.kind === 'entity' && (input as any).entity_kind) || ''
      if (!entityKind || entityKind === 'outline' || !(ENTITY_KINDS as readonly string[]).includes(entityKind)) throw new StoryError('PLAN_BAD_ENTITY_KIND', '方案中的实体类型无效：' + entityKind, 400)
      const name = text(input?.name); if (!name) throw new StoryError('PLAN_EMPTY_NAME', '方案中的实体需要名称', 400)
      const ref = text(input?.ref || input?.tempRef) || 'entity_' + ordinal
      return { ...common, tempRef: ref, payload: { name, entityKind, summary: typeof input?.summary === 'string' ? input.summary : '', data: input?.data && typeof input.data === 'object' ? input.data : {}, unresolved } }
    }
    if (kind === 'outline') {
      const title = text(input?.title || input?.name) || '未命名大纲'; const ref = text(input?.ref || input?.tempRef) || 'outline_' + ordinal
      return { ...common, tempRef: ref, payload: { title, content: typeof input?.content === 'string' ? input.content : (typeof input?.summary === 'string' ? input.summary : ''), nodeType: text(input?.nodeType) || 'chapter', parentRef: text(input?.parentRef) || null, unresolved } }
    }
    if (kind === 'relation') {
      const fromRef = text(input?.fromRef || (input as any).from), toRef = text(input?.toRef || (input as any).to), type = text(input?.type); if (!fromRef || !toRef || !type) throw new StoryError('PLAN_BAD_RELATION', '方案中的关系需要起点、终点和关系类型', 400)
      if (fromRef === toRef) throw new StoryError('PLAN_SELF_RELATION', '关系起点与终点不能是同一个对象', 400)
      const semantic = input?.semantic === 'causal' || input?.causal === true ? 'causal' : 'association'
      const data: any = { ...(input?.data && typeof input.data === 'object' ? input.data : {}) }
      for (const k of ['conditions', 'condition']) if (typeof input?.conditions === 'string' || typeof input?.condition === 'string') data.conditions = text(input?.conditions ?? input?.condition)
      if (typeof input?.cost === 'string') data.cost = input.cost
      if (typeof input?.inactiveReason === 'string') data.inactiveReason = input.inactiveReason
      if (typeof input?.consequences === 'string') data.consequences = input.consequences
      if (input?.unresolved) data.unresolved = unresolved
      return { ...common, tempRef: text(input?.ref || input?.tempRef) || null, payload: { fromRef, toRef, type, label: typeof input?.label === 'string' ? input.label : '', directed: input?.directed !== false, semantic, data, unresolved } }
    }
    throw new StoryError('PLAN_BAD_ITEM_KIND', '方案项类型必须是 entity、relation 或 outline', 400)
  }

  private entityExists(workId: string, id: string): boolean { return !!this.store.one('SELECT id FROM entities WHERE id=? AND work_id=? AND deleted_at IS NULL', id, workId) }
  private validateRefs(workId: string, items: any[], existingOnly = false) {
    const refs = new Map<string, any>()
    for (const it of items) {
      if (it.kind !== 'entity' || it.status === 'withdrawn' || it.action === 'reuse') continue
      if (!it.tempRef) throw new StoryError('PLAN_MISSING_REF', '方案实体缺少可引用的临时编号', 400)
      if (refs.has(it.tempRef)) throw new StoryError('PLAN_DUPLICATE_REF', '同一方案内临时编号重复：' + it.tempRef, 409)
      refs.set(it.tempRef, it)
    }
    for (const it of items) {
      if (it.kind !== 'relation' || it.status === 'withdrawn') continue
      for (const endpoint of [it.payload?.fromRef, it.payload?.toRef]) {
        if (typeof endpoint !== 'string' || !endpoint) throw new StoryError('PLAN_ENDPOINT_MISSING', '关系缺少端点', 400)
        const viaRef = refs.has(endpoint) || (existingOnly && items.some((x: any) => x.kind === 'entity' && x.tempRef === endpoint && x.applied_id && this.entityExists(workId, x.applied_id)))
        if (!viaRef && !this.entityExists(workId, endpoint)) throw new StoryError('PLAN_ENDPOINT_MISSING', '关系端点既不在本次方案里，也不是当前作品的既有对象：' + endpoint, 409, { endpoint })
      }
    }
  }

  propose(workId: string, input: StructurePlanInput): any {
    this.works.requireWork(workId)
    const rawItems = Array.isArray(input?.items) ? input.items : []
    if (!rawItems.length) throw new StoryError('PLAN_EMPTY', '结构方案至少要有一项可核对的内容', 400)
    const normalized = rawItems.map((it, i) => ({ id: newId('pi'), ...this.normalizeItem(it, i + 1), ordinal: i + 1, status: 'proposed', appliedId: null }))
    this.validateRefs(workId, normalized)
    const id = newId('prop'), now = nowIso(); const title = text(input.title) || '作品结构方案'
    this.store.transaction(() => {
      this.store.run('INSERT INTO proposals(id,work_id,conversation_id,origin_message_id,run_id,title,note,version,status,applied_op_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, input.conversationId ?? null, input.originMessageId ?? null, input.runId ?? null, title, text(input.note), 1, 'open', null, now, now)
      for (const it of normalized) this.store.run('INSERT INTO proposal_items(id,proposal_id,ordinal,kind,action,temp_ref,target_id,payload_json,source_json,depends_on_json,unresolved_json,status,applied_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', it.id, id, it.ordinal, it.kind, it.action, it.tempRef ?? null, it.targetId ?? null, JSON.stringify(it.payload), JSON.stringify({ kind: 'discussion', authorMessageId: input.originMessageId ?? null, proposalVersion: 1 }), JSON.stringify(it.kind === 'relation' ? uniq([it.payload?.fromRef, it.payload?.toRef]) : []), JSON.stringify(it.unresolved ?? it.payload?.unresolved ?? []), 'proposed', null, now, now)
    })
    return this.get(id)
  }

  private raw(id: string): any { const p = this.store.one('SELECT * FROM proposals WHERE id=?', id); if (!p) throw new StoryError('PROPOSAL_NOT_FOUND', '结构方案不存在', 404); return p }
  private rawItems(proposalId: string): any[] { return this.store.all('SELECT * FROM proposal_items WHERE proposal_id=? ORDER BY ordinal, id', proposalId) }
  // A proposal can be adopted in several operations. Resolve each item against
  // its own write receipt, including old books that only stored the last op on the plan.
  private effectiveItems(p: any): any[] {
    const rows = this.rawItems(p.id)
    if (!rows.some((r:any) => r.status === 'applied')) return rows
    const undone = new Set<string>()
    for (const op of this.store.all("SELECT result_json FROM operations WHERE work_id=? AND type='build_structure' AND status='undone'", p.work_id)) {
      const result = safeJson<any>(op.result_json, {})
      if (result.proposalId === p.id) for (const item of result.applied || []) undone.add(item.itemId + '/' + item.id)
    }
    return rows.map((r:any) => {
      if (r.status !== 'applied' || !undone.has(r.id + '/' + r.applied_id)) return r
      // An object retained by a conflicting hand edit is still the same object.
      const table = r.kind === 'relation' ? 'relations' : 'entities'
      if (this.store.one('SELECT id FROM ' + table + ' WHERE work_id=? AND id=? AND deleted_at IS NULL',p.work_id,r.applied_id)) return r
      return { ...r, status: 'proposed', applied_id: null }
    })
  }
  private effectiveOp(proposal: any): any { return proposal.applied_op_id ? this.store.one('SELECT id,status FROM operations WHERE id=?', proposal.applied_op_id) : null }

  get(proposalId: string): any {
    const p = this.raw(proposalId); const op = this.effectiveOp(p)
    const undone = !!(op && op.status === 'undone')
    const items = this.effectiveItems(p).map((r: any) => {
      const payload: any = safeJson(r.payload_json, {} as any); const source = safeJson(r.source_json, {}); const deps = safeJson(r.depends_on_json, []); const unresolved = safeJson(r.unresolved_json, [])
      const status = r.status
      return { itemId: r.id, proposalId: r.proposal_id, ordinal: r.ordinal, kind: r.kind, action: r.action, ref: r.temp_ref || undefined, targetId: r.target_id || undefined, ...payload, source, dependsOn: deps, unresolved: unresolved.length ? unresolved : (payload?.unresolved || []), status, appliedId: r.applied_id || undefined, version: p.version }
    })
    let status = p.status
    if (p.status !== 'withdrawn' && p.applied_op_id) {
      const live = items.filter((i: any) => i.status !== 'withdrawn'); const anyWithdrawn = items.some((i: any) => i.status === 'withdrawn'); status = live.length && live.every((i: any) => i.status === 'applied') ? (anyWithdrawn ? 'partially_applied' : 'applied') : (live.some((i: any) => i.status === 'applied') ? 'partially_applied' : 'open')
    }
    return { proposalId: p.id, workId: p.work_id, conversationId: p.conversation_id, originMessageId: p.origin_message_id, runId: p.run_id, title: p.title, note: p.note, version: p.version, status, appliedOpId: undone ? null : p.applied_op_id, appliedUndone: undone, createdAt: p.created_at, updatedAt: p.updated_at, items }
  }

  list(workId: string, opts: { conversationId?: string | null; includeWithdrawn?: boolean; limit?: number } = {}): any[] {
    this.works.requireWork(workId)
    let rows = this.store.all('SELECT id FROM proposals WHERE work_id=? ORDER BY updated_at DESC, created_at DESC', workId)
    const out: any[] = []
    for (const r of rows) { const p = this.get(r.id); if (opts.conversationId !== undefined && p.conversationId !== opts.conversationId) continue; if (!opts.includeWithdrawn && p.status === 'withdrawn') continue; out.push(p); if (opts.limit && out.length >= opts.limit) break }
    return out
  }

  amend(proposalId: string, input: { expectedVersion?: number; changes?: Record<string, Partial<StructureItemInput>>; add?: StructureItemInput[]; removeItemIds?: string[]; note?: string; title?: string; originMessageId?: string | null }): any {
    const p = this.raw(proposalId)
    if (p.status === 'withdrawn') throw new StoryError('PLAN_WITHDRAWN', '方案已撤回，不能继续修改', 409)
    if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== Number(p.version)) throw new StoryError('STALE_PROPOSAL_VERSION', '方案已在别处更新；请先读取最新版本再改口', 409, { currentVersion: p.version })
    const items = this.effectiveItems(p); const byId = new Map(items.map((r: any) => [r.id, r]))
    const now = nowIso(); const oldVersion = p.version, newVersion = oldVersion + 1
    let nextOrdinal = Math.max(0, ...items.map((r: any) => r.ordinal)) + 1
    this.store.transaction(() => {
      for (const rid of input.removeItemIds || []) {
        const it: any = byId.get(rid); if (!it) throw new StoryError('PLAN_ITEM_NOT_FOUND', '方案项不存在：' + rid, 404)
        if (it.status !== 'proposed') throw new StoryError('PLAN_ITEM_NOT_EDITABLE', '已落地或已撤回的项不能再从方案中移除：' + rid, 409)
        this.store.run("UPDATE proposal_items SET status='withdrawn', updated_at=? WHERE id=?", now, rid)
      }
      for (const [rid, change] of Object.entries(input.changes || {})) {
        const it: any = byId.get(rid); if (!it) throw new StoryError('PLAN_ITEM_NOT_FOUND', '方案项不存在：' + rid, 404)
        if (it.status !== 'proposed') throw new StoryError('PLAN_ITEM_NOT_EDITABLE', '已落地或已撤回的项不能再改口：' + rid, 409)
        const oldPayload = safeJson(it.payload_json, {}); const merged: any = { ...oldPayload, action:it.action, targetId:it.target_id, ...change }
        // 保留稳定 itemId；变更仅覆盖被指定的字段并产生新版本来源。
        const kind = it.kind
        const normalized = this.normalizeItem((kind === 'entity' ? { kind, name: merged.name, entityKind: merged.entityKind, summary: merged.summary, data: merged.data, action: merged.action, targetId: merged.targetId, unresolved: merged.unresolved } : kind === 'outline' ? { kind, title: merged.title, content: merged.content, nodeType: merged.nodeType, parentRef: merged.parentRef, unresolved: merged.unresolved } : { kind, type: merged.type, fromRef: merged.fromRef, toRef: merged.toRef, label: merged.label, directed: merged.directed, semantic: merged.semantic, causal: merged.causal, data: merged.data, conditions: merged.conditions, cost: merged.cost, inactiveReason: merged.inactiveReason, consequences: merged.consequences, unresolved: merged.unresolved }) as any, it.ordinal)
        this.store.run('UPDATE proposal_items SET status=\'proposed\', applied_id=NULL, payload_json=?, action=?, target_id=?, source_json=?, unresolved_json=?, updated_at=? WHERE id=?', JSON.stringify(normalized.payload), normalized.action, normalized.targetId, JSON.stringify({ kind: 'author_revision', authorMessageId: input.originMessageId ?? null, proposalVersion: newVersion, previousVersion: oldVersion }), JSON.stringify(normalized.unresolved || normalized.payload?.unresolved || []), now, rid)
      }
      for (const raw of input.add || []) {
        const id = newId('pi'); const normalized = this.normalizeItem(raw, nextOrdinal++)
        this.store.run('INSERT INTO proposal_items(id,proposal_id,ordinal,kind,action,temp_ref,target_id,payload_json,source_json,depends_on_json,unresolved_json,status,applied_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, proposalId, nextOrdinal - 1, normalized.kind, normalized.action, normalized.tempRef ?? null, normalized.targetId ?? null, JSON.stringify(normalized.payload), JSON.stringify({ kind: 'author_revision', authorMessageId: input.originMessageId ?? null, proposalVersion: newVersion }), JSON.stringify(normalized.kind === 'relation' ? uniq([normalized.payload.fromRef, normalized.payload.toRef]) : []), JSON.stringify(normalized.unresolved || normalized.payload?.unresolved || []), 'proposed', null, now, now)
      }
      const updatedRaw = this.rawItems(proposalId).map((x: any) => ({ ...x, payload: safeJson(x.payload_json, {}), tempRef: x.temp_ref, action: x.action, applied_id: x.applied_id }))
      this.validateRefs(p.work_id, updatedRaw)
      this.store.run('UPDATE proposals SET version=?, title=?, note=?, updated_at=? WHERE id=?', newVersion, input.title !== undefined ? (text(input.title) || p.title) : p.title, input.note !== undefined ? text(input.note) : p.note, now, proposalId)
    })
    return this.get(proposalId)
  }

  withdraw(proposalId: string, opts: { itemIds?: string[]; reason?: string; expectedVersion?: number } = {}): any {
    const p = this.raw(proposalId)
    if (opts.expectedVersion !== undefined && Number(opts.expectedVersion) !== Number(p.version)) throw new StoryError('STALE_PROPOSAL_VERSION', '方案版本已变化，未撤回', 409, { currentVersion: p.version })
    const now = nowIso(); const items = this.effectiveItems(p)
    const targets = opts.itemIds?.length ? opts.itemIds : null
    if (targets) for (const id of targets) if (!items.some((i: any) => i.id === id)) throw new StoryError('PLAN_ITEM_NOT_FOUND', '要撤回的方案项不存在：' + id, 404)
    this.store.transaction(() => {
      for (const it of items) { if (it.status !== 'proposed') continue; if (targets && !targets.includes(it.id)) continue; this.store.run("UPDATE proposal_items SET status='withdrawn', updated_at=? WHERE id=?", now, it.id) }
      const remaining = this.effectiveItems(p).filter((i: any) => i.status === 'proposed' || i.status === 'applied')
      if (!remaining.length) this.store.run("UPDATE proposals SET status='withdrawn', version=version+1, updated_at=? WHERE id=?", now, proposalId)
      else this.store.run('UPDATE proposals SET version=version+1, updated_at=? WHERE id=?', now, proposalId)
    })
    return this.get(proposalId)
  }

  apply(proposalId: string, opts: { itemIds?: string[]; expectedVersion?: number; opId?: string; groupId?: string; actor?: string; messageId?: string; proposalVersion?: number } = {}): any {
    const p = this.raw(proposalId); const workId = p.work_id; this.works.requireWork(workId)
    const before = this.get(proposalId)
    if (before.status === 'withdrawn') throw new StoryError('PLAN_WITHDRAWN', '方案已撤回，不能落地', 409)
    if (opts.expectedVersion !== undefined && Number(opts.expectedVersion) !== Number(p.version)) throw new StoryError('STALE_PROPOSAL_VERSION', '方案已更新，不能用旧版本落地', 409, { currentVersion: p.version })
    const raw = this.effectiveItems(p); const opState = this.effectiveOp(p); const undone = !!(opState && opState.status === 'undone')
    const proposed = raw.filter((r: any) => r.status === 'proposed')
    const appliedReceipt = (requestedOpId?: string) => { const prevOp: any = p.applied_op_id ? this.store.one('SELECT id,status FROM operations WHERE id=?', p.applied_op_id) : null; const prevRev: any = p.applied_op_id ? this.store.one('SELECT id,number FROM revisions WHERE op_id=?', p.applied_op_id) : null; return { ...before, alreadyApplied: true, opId: p.applied_op_id, revisionId: prevRev?.id, revisionNumber: prevRev?.number, status: prevOp?.status || before.status, deduped: requestedOpId && requestedOpId === p.applied_op_id ? true : undefined, appliedItems: raw.filter((r: any) => r.status === 'applied').map((r: any) => ({ itemId: r.id, ordinal: r.ordinal, kind: r.kind, id: r.applied_id, ref: r.temp_ref || undefined })) } }
    const selectedIds = opts.itemIds?.length ? [...new Set(opts.itemIds)] : proposed.map((r: any) => r.id)
    if (!selectedIds.length) {
      if (p.applied_op_id && !undone && raw.some((r: any) => r.status === 'applied')) return appliedReceipt(opts.opId)
      throw new StoryError('PLAN_EMPTY', '没有可落地的方案项', 400)
    }
    const selectedRaw: any[] = []
    for (const id of selectedIds) {
      const r: any = raw.find((x: any) => x.id === id); if (!r) throw new StoryError('PLAN_ITEM_NOT_FOUND', '方案项不存在：' + id, 404)
      if (r.status === 'withdrawn') throw new StoryError('PLAN_ITEM_WITHDRAWN', '所选项已撤回：' + id, 409)
      if (r.status === 'applied') continue
      selectedRaw.push(r)
    }
    if (!selectedRaw.length && p.applied_op_id && !undone) return appliedReceipt(opts.opId)
    for (const r of selectedRaw) r._payload = safeJson(r.payload_json, {})
    // 部分采用时，模型为某个已选对象生成的摘要/提纲正文可能顺带写入未选人物、未落地关系的内容。只落已选项：移除命中未选名称/关系类型的整句，并回执说明；完整采用不受此清洗影响。
    const chosenIds = new Set(selectedRaw.map((r: any) => r.id)); const blocked = raw.filter((r: any) => !chosenIds.has(r.id) && r.status !== 'applied')
    const blockedMarkers = new Set<string>()
    for (const r of blocked) { const pl: any = safeJson<any>(r.payload_json, {}); for (const v of [r.temp_ref, pl.name, pl.title, pl.type, pl.label]) { const s = String(v || '').trim(); if (s.length >= 2) blockedMarkers.add(s) } }
    const markers = [...blockedMarkers].sort((a, b) => b.length - a.length); const sanitized: any[] = []
    if (markers.length) for (const r of selectedRaw) {
      if (r.kind !== 'entity' && r.kind !== 'outline') continue
      const field = r.kind === 'entity' ? 'summary' : 'content'; const original = String(r._payload[field] || ''); if (!original.trim()) continue
      const sentences = original.match(/[^；;。！？!?\n]+[；;。！？!?]?/g) || [original]
      const kept = sentences.filter((sentence: string) => { const low = sentence.toLowerCase(); return !markers.some(marker => sentence.includes(marker) || low.includes(marker.toLowerCase())) })
      const cleaned = kept.join('').trim(); if (cleaned === original.trim()) continue
      r._payload = { ...r._payload, [field]: cleaned }; sanitized.push({ itemId: r.id, ordinal: r.ordinal, name: r.kind === 'entity' ? r._payload.name : r._payload.title, field, before: original, after: cleaned, reason: '部分采用：已移除提及未选中人物/关系/内容的片段，避免借已选对象把未落地设定带入正式作品。' })
    }
    const actor = opts.actor || 'assistant', messageId = opts.messageId || p.origin_message_id || null
    const fingerprintItems = selectedRaw.map((r: any) => ({ id: r.id, kind: r.kind, payload: r._payload, ordinal: r.ordinal }))
    const op: OpInput = { id: opts.opId, workId, groupId: opts.groupId, type: 'build_structure', actor, source: 'conversation_proposal', summary: '落地结构方案「' + p.title + '」：' + selectedRaw.length + ' 项', targetMessageId: messageId || undefined, request: { workId, proposalId, proposalVersion: p.version, itemIds: selectedRaw.map((r: any) => r.id), items: fingerprintItems, actor, messageId: messageId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return { ...receiptOf(replay), alreadyApplied: true }
    const res: OpResult<any> = this.works.execute(op, (rec, opId) => {
      const now = nowIso(); const applied: any[] = []; const idByRef = new Map<string, string>()
      // 之前批次已落地且未被撤销的端点仍可作为稳定复用目标。
      for (const r of raw) if (r.status === 'applied' && r.temp_ref && r.applied_id && this.entityExists(workId, r.applied_id)) idByRef.set(r.temp_ref, r.applied_id)
      const selectedSet = new Set(selectedRaw.map((r: any) => r.id))
      for (const r of selectedRaw.filter((x: any) => x.kind === 'entity' || x.kind === 'outline')) {
        const pl = r._payload; let id: string
        if (r.action === 'reuse' || r.target_id) {
          id = r.target_id || ''; if (!id || !this.entityExists(workId, id)) throw new StoryError('PLAN_REUSE_TARGET_MISSING', '要复用的对象不存在：' + (id || r.id), 404)
        } else {
          id = newId('ent')
          if (r.kind === 'entity') {
            const data = { ...(pl.data || {}), unresolved: pl.unresolved || [], _source: { kind: 'conversation_proposal', proposalId, proposalVersion: p.version, itemId: r.id, authorMessageId: messageId, unresolved: pl.unresolved || [] } }
            rec.insert('entities', { id, work_id: workId, kind: pl.entityKind, name: pl.name, summary: pl.summary || '', data_json: JSON.stringify(data), version: 1, created_at: now, updated_at: now, created_by: actor, source_paragraph_id: null, chapter_id: null, deleted_at: null, op_id: opId })
          } else {
            const parentId = pl.parentRef ? (idByRef.get(pl.parentRef) || (this.entityExists(workId, pl.parentRef) ? pl.parentRef : null)) : null
            if (pl.parentRef && !parentId) throw new StoryError('PLAN_ENDPOINT_MISSING', '大纲父节点未建立：' + pl.parentRef, 409)
            const siblings = this.store.all("SELECT data_json FROM entities WHERE work_id=? AND kind='outline' AND deleted_at IS NULL", workId).map((e: any) => safeJson(e.data_json, {})).filter((d: any) => (d.parentId ?? null) === parentId)
            const order = siblings.reduce((m: number, d: any) => Math.max(m, Number(d.order) || 0), 0) + 1
            const linkedChapterId = pl.nodeType === 'chapter' || pl.nodeType === 'volume' ? null : null
            const data = { nodeType: pl.nodeType || 'chapter', parentId, order, content: pl.content || '', linkedChapterId, status: 'planned', sourceProposalId: proposalId, sourceItemId: r.id, unresolved: pl.unresolved || [] }
            rec.insert('entities', { id, work_id: workId, kind: 'outline', name: pl.title || '未命名大纲', summary: pl.content || '', data_json: JSON.stringify(data), version: 1, created_at: now, updated_at: now, created_by: actor, source_paragraph_id: null, chapter_id: null, deleted_at: null, op_id: opId })
          }
        }
        if (r.temp_ref) idByRef.set(r.temp_ref, id)
        if (r.action !== 'reuse' && !r.target_id) {
          this.store.run('INSERT OR IGNORE INTO graph_positions(work_id,view,entity_id,x,y) SELECT work_id,view,?,x,y FROM graph_positions WHERE work_id=? AND entity_id=?',id,workId,r.id)
        }
        this.store.run("UPDATE proposal_items SET status='applied', applied_id=?, updated_at=? WHERE id=?", id, now, r.id)
        applied.push({ itemId: r.id, ordinal: r.ordinal, kind: r.kind, id, name: r.kind === 'entity' ? pl.name : pl.title, ref: r.temp_ref || undefined })
      }
      for (const r of selectedRaw.filter((x: any) => x.kind === 'relation')) {
        const pl = r._payload
        const resolve = (ref: string) => { const mapped = idByRef.get(ref); if (mapped && this.entityExists(workId, mapped)) return mapped; if (this.entityExists(workId, ref)) return ref; throw new StoryError('PLAN_ENDPOINT_MISSING', '关系端点未在本次已选项或既有对象中：' + ref, 409, { endpoint: ref, itemId: r.id }) }
        const fromId = resolve(pl.fromRef), toId = resolve(pl.toRef)
        const id = newId('rel'); const maxOrder = Number((this.store.one('SELECT COALESCE(MAX(order_index),0) AS m FROM relations WHERE work_id=?', workId) as any)?.m || 0)
        const data = { ...(pl.data || {}), unresolved: pl.unresolved || [], _source: { kind: 'conversation_proposal', proposalId, proposalVersion: p.version, itemId: r.id, authorMessageId: messageId, unresolved: pl.unresolved || [] } }
        rec.insert('relations', { id, work_id: workId, from_id: fromId, to_id: toId, type: pl.type, label: pl.label || '', directed: pl.directed === false ? 0 : 1, semantic: pl.semantic === 'causal' ? 'causal' : 'association', data_json: JSON.stringify(data), version: 1, order_index: maxOrder + 1, created_at: now, updated_at: now, created_by: actor, source_paragraph_id: null, deleted_at: null, op_id: opId })
        this.store.run("UPDATE proposal_items SET status='applied', applied_id=?, updated_at=? WHERE id=?", id, now, r.id)
        applied.push({ itemId: r.id, ordinal: r.ordinal, kind: 'relation', id, type: pl.type, fromId, toId, ref: r.temp_ref || undefined })
      }
      const remaining = this.rawItems(proposalId).filter((x: any) => x.status === 'proposed').length
      const appliedTotal = this.effectiveItems(p).filter((x: any) => x.status === 'applied').length
      this.store.run('UPDATE proposals SET applied_op_id=?, status=?, updated_at=? WHERE id=?', opId, remaining === 0 && appliedTotal > 0 ? 'applied' : 'partially_applied', now, proposalId)
      const readback = { entities: applied.filter((a: any) => a.kind === 'entity').map((a: any) => ({ itemId: a.itemId, id: a.id, name: a.name })), outline: applied.filter((a: any) => a.kind === 'outline').map((a: any) => ({ itemId: a.itemId, id: a.id, title: a.name })), relations: applied.filter((a: any) => a.kind === 'relation').map((a: any) => ({ itemId: a.itemId, id: a.id, fromId: a.fromId, toId: a.toId, type: a.type })) }
      return { proposalId, proposalVersion: p.version, applied, readback, appliedItemIds: applied.map((a: any) => a.itemId), remainingProposed: remaining, authorMessageId: messageId, sanitized }
    })
    return { ...receiptOf(res), appliedItems: res.result.applied, readback: res.result.readback, remainingProposed: res.result.remainingProposed, sanitized: res.result.sanitized || [] }
  }
}
