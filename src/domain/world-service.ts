import { WorkService, StoryError, OpRecorder, camelRow, camelKey, receiptOf, type OpInput } from './work-service.ts'
import { newId, nowIso, safeJson } from './text.ts'
import { readGraphLayoutState, syncGraphLayoutManualPosition } from '../host/graph-views.ts'

export const ENTITY_KINDS = ['character', 'location', 'faction', 'organization', 'item', 'event', 'clue', 'world_rule', 'concept', 'outline'] as const
export type EntityKind = typeof ENTITY_KINDS[number]
export const EPISTEMIC_CHANNELS = ['knows', 'heard', 'saw', 'believes', 'misbelieves', 'suspects', 'unknown', 'need', 'cost', 'trait', 'behavior', 'speech_sample', 'self_explanation', 'change_source', 'reader_seen']
export const CLAIM_CHANNELS = ['fact', 'said', 'claim', 'plan', 'speculation', 'disclosure', ...EPISTEMIC_CHANNELS] as const

const CN_DIGIT: Record<string, number> = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 }
function cnNumber(raw: string): number | null { if (/^[0-9０-９]+$/.test(raw)) return Number(raw.replace(/[０-９]/g, ch => String(ch.charCodeAt(0) - 0xFF10))); if (!raw) return null; let total = 0, current = 0; for (const ch of raw) { if (ch === '百') { total += (current || 1) * 100; current = 0 } else if (ch === '十') { total += (current || 1) * 10; current = 0 } else if (CN_DIGIT[ch] !== undefined) current = CN_DIGIT[ch]!; else return null } return total + current }
/** 故事时间只做保守排序提示：中文数字先归一，不认识的字符串不当作“已发生”；缺失时间在指定时点查询时排除。 */
export function normalizeStoryTime(value: string | null | undefined): string { return String(value ?? '').replace(/第([零〇一二两三四五六七八九十百0-9０-９]+)([日天夜更年月时])/g, (m, raw, unit) => { const n = cnNumber(String(raw)); return n === null ? m : '第' + String(n).padStart(8, '0') + unit }).replace(/[０-９]/g, ch => String(ch.charCodeAt(0) - 0xFF10)) }
export function compareStoryTime(a: string | null | undefined, b: string | null | undefined): number { const na = normalizeStoryTime(a), nb = normalizeStoryTime(b); return na.localeCompare(nb, 'zh-CN', { numeric: true }) }

const VIEW_KINDS: Record<string, string[] | null> = {
  overview: null,
  outline: ['outline'],
  world: ['world_rule', 'concept', 'location', 'faction', 'organization', 'item'],
  characters: ['character'],
  events: ['event', 'clue'],
}

export class WorldService {
  readonly store: any
  readonly works: WorkService
  constructor(works: WorkService) {
    this.works = works; this.store = works.store
    this.works.evidenceReconciler = (rec, paragraphId, newText, opId, workId) => this.reconcileParagraph(rec, paragraphId, newText, opId, workId)
  }

  requireEntity(workId: string, id: string, kinds?: string[]): any {
    const e = this.store.one('SELECT * FROM entities WHERE id=? AND work_id=? AND deleted_at IS NULL', id, workId)
    if (!e) throw new StoryError('ENTITY_NOT_FOUND', '对象不存在', 404)
    if (kinds && !kinds.includes(e.kind)) throw new StoryError('ENTITY_KIND', '对象类型不符', 400)
    return e
  }
  private mapEntity(r: any): any { return camelRow(r, ['data']) }
  private mapClaim(r: any): any {
    const out = camelRow(r, ['meta']); out.evidence = this.store.all('SELECT * FROM claim_evidence WHERE claim_id=? ORDER BY created_at', r.id).map((e: any) => camelRow(e)); out.basis = this.store.all('SELECT basis_claim_id FROM claim_basis WHERE claim_id=?', r.id).map((b: any) => b.basis_claim_id); return out
  }
  private narrativePosition(workId: string, paragraphId?: string | null, chapterId?: string | null): { pos: number | null; paraId: string | null; chapterId: string | null } {
    if (paragraphId) {
      const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId)
      if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '证据段落不存在', 404)
      const c = this.store.one('SELECT * FROM chapters WHERE id=? AND deleted_at IS NULL', p.chapter_id)
      if (!c) throw new StoryError('CHAPTER_NOT_FOUND', '证据所在章节不存在', 404)
      return { pos: Number(c.order_index) * 1_000_000 + Number(p.order_index), paraId: p.id, chapterId: c.id }
    }
    if (chapterId) {
      const c = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
      if (!c) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
      return { pos: Number(c.order_index) * 1_000_000, paraId: null, chapterId: c.id }
    }
    return { pos: null, paraId: null, chapterId: null }
  }

  // ───────────────────────── 实体与关系 ─────────────────────────
  createEntity(workId: string, input: { kind: string; name: string; summary?: string; data?: Record<string, any>; sourceParagraphId?: string; chapterId?: string; actor?: string; opId?: string; createdBy?: string }): any {
    this.works.requireWork(workId)
    if (!(ENTITY_KINDS as readonly string[]).includes(input.kind)) throw new StoryError('BAD_KIND', '未知对象类型：' + input.kind, 400)
    const name = (input.name || '').trim()
    if (!name) throw new StoryError('EMPTY_NAME', '名称不能为空', 400)
    if (input.sourceParagraphId) { const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', input.sourceParagraphId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '来源段落不存在', 404); input = { ...input, chapterId: input.chapterId || p.chapter_id } }
    const id = newId('ent'), now = nowIso()
    const actor = input.actor || 'author', createdBy = input.createdBy || 'author'
    const op: OpInput = { id: input.opId, workId, type: 'create_entity', actor, source: createdBy, summary: '建立' + kindLabel(input.kind) + '「' + name + '」', request: { workId, kind: input.kind, name, summary: input.summary || '', data: input.data || {}, sourceParagraphId: input.sourceParagraphId ?? null, chapterId: input.chapterId ?? null, actor, createdBy } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec, opId) => {
      const row = { id, work_id: workId, kind: input.kind, name, summary: input.summary || '', data_json: JSON.stringify(input.data || {}), version: 1, created_at: now, updated_at: now, created_by: input.createdBy || input.actor || 'author', source_paragraph_id: input.sourceParagraphId ?? null, chapter_id: input.chapterId ?? null, deleted_at: null, op_id: opId }
      rec.insert('entities', row)
      return { entityId: id, entity: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', id)) }
    })
    return receiptOf(res)
  }

  updateEntity(workId: string, entityId: string, fields: { name?: string; summary?: string; data?: Record<string, any>; kind?: string }, opts: { opId?: string; actor?: string } = {}): any {
    const e = this.requireEntity(workId, entityId)
    const patch: Record<string, any> = {}
    if (fields.name !== undefined) { const n = fields.name.trim(); if (!n) throw new StoryError('EMPTY_NAME', '名称不能为空', 400); patch.name = n }
    if (fields.summary !== undefined) patch.summary = fields.summary
    if (fields.kind !== undefined) { if (!(ENTITY_KINDS as readonly string[]).includes(fields.kind)) throw new StoryError('BAD_KIND', '未知对象类型', 400); patch.kind = fields.kind }
    if (fields.data !== undefined) patch.data_json = JSON.stringify({ ...safeJson(e.data_json, {}), ...fields.data })
    if (!Object.keys(patch).length) return { entityId, unchanged: true, entity: this.mapEntity(e) }
    const op: OpInput = { id: opts.opId, workId, type: 'update_entity', actor: opts.actor || 'author', summary: '更新' + kindLabel(e.kind) + '「' + (patch.name || e.name) + '」', request: { workId, entityId, name: fields.name ?? null, summary: fields.summary ?? null, kind: fields.kind ?? null, data: fields.data ?? null, actor: opts.actor || 'author' } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      rec.update('entities', entityId, patch, { touch: true })
      return { entityId, entity: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', entityId)) }
    })
    return receiptOf(res)
  }

  /** 局部改名或其他修改经同一服务撤销量化。 */
  renameEntity(workId: string, entityId: string, name: string, opts: { opId?: string } = {}): any { return this.updateEntity(workId, entityId, { name }, opts) }

  deleteEntity(workId: string, entityId: string, opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'delete_entity', request: { workId, entityId } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const e = this.requireEntity(workId, entityId)
    const now = nowIso()
    const res = this.works.execute({ ...op, summary: '删除' + kindLabel(e.kind) + '「' + e.name + '」' }, rec => {
      const rels = this.store.all('SELECT * FROM relations WHERE work_id=? AND (from_id=? OR to_id=?) AND deleted_at IS NULL', workId, entityId, entityId)
      for (const r of rels) rec.update('relations', r.id, { deleted_at: now }, { touch: true })
      rec.update('entities', entityId, { deleted_at: now }, { touch: true })
      return { entityId, deleted: true, removedRelationIds: rels.map((r: any) => r.id) }
    })
    return receiptOf(res)
  }

  createRelation(workId: string, input: { fromId: string; toId: string; type: string; label?: string; directed?: boolean; semantic?: 'causal' | 'association'; data?: Record<string, any>; sourceParagraphId?: string; orderIndex?: number; actor?: string; opId?: string; createdBy?: string }): any {
    this.requireEntity(workId, input.fromId); this.requireEntity(workId, input.toId)
    if (input.fromId === input.toId) throw new StoryError('SELF_RELATION', '关系起点与终点不能是同一对象', 400)
    if (!input.type?.trim()) throw new StoryError('EMPTY_TYPE', '关系类型不能为空', 400)
    if (input.semantic !== undefined && !['causal', 'association'].includes(input.semantic)) throw new StoryError('BAD_SEMANTIC', '关系语义只能是 causal（明确因果）或 association（普通关联）', 400)
    if (input.sourceParagraphId) this.requireEntitySource(workId, input.sourceParagraphId)
    const semantic = input.semantic === 'causal' ? 'causal' : 'association'
    const relationData: Record<string, any> = { ...(input.data || {}) }
    if (input.sourceParagraphId) { const src: any = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', input.sourceParagraphId, workId); relationData._sourceEvidence = { paragraphId: src.id, revisionVersion: src.version, chapterId: src.chapter_id, quote: typeof relationData.sourceQuote === 'string' ? relationData.sourceQuote : src.text } }
    if (relationData.conditions === undefined && relationData.condition !== undefined) relationData.conditions = relationData.condition
    if (relationData.inactiveReason === undefined && relationData.inactive_reason !== undefined) relationData.inactiveReason = relationData.inactive_reason
    const id = newId('rel'), now = nowIso()
    const maxOrder = (this.store.one('SELECT COALESCE(MAX(order_index),0) AS m FROM relations WHERE work_id=?', workId) as any).m
    const actor = input.actor || 'author', createdBy = input.createdBy || 'author'
    const op: OpInput = { id: input.opId, workId, type: 'create_relation', actor, source: createdBy, summary: '建立关系：' + input.type, request: { workId, fromId: input.fromId, toId: input.toId, type: input.type.trim(), label: input.label || '', directed: input.directed !== false, semantic, data: relationData, sourceParagraphId: input.sourceParagraphId ?? null, actor, createdBy } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf({ ...replay, result: replay.result && typeof replay.result === 'object' ? { relationId: replay.result.relationId, relation: replay.result.relation } : replay.result as any })
    const res = this.works.execute(op, (rec, opId) => {
      rec.insert('relations', { id, work_id: workId, from_id: input.fromId, to_id: input.toId, type: input.type.trim(), label: input.label || '', directed: input.directed === false ? 0 : 1, semantic, data_json: JSON.stringify(relationData), version: 1, order_index: input.orderIndex ?? (Number(maxOrder) + 1), created_at: now, updated_at: now, created_by: createdBy, source_paragraph_id: input.sourceParagraphId ?? null, deleted_at: null, op_id: opId })
      return { relationId: id, relation: camelRow(this.store.one('SELECT * FROM relations WHERE id=?', id), ['data']) }
    })
    return receiptOf(res)
  }
  private requireEntitySource(workId: string, paragraphId: string) { const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '来源段落不存在', 404) }

  updateRelation(workId: string, relationId: string, fields: { type?: string; label?: string; directed?: boolean; semantic?: 'causal' | 'association'; fromId?: string; toId?: string; data?: Record<string, any>; orderIndex?: number }, opts: { opId?: string } = {}): any {
    const r = this.store.one('SELECT * FROM relations WHERE id=? AND work_id=? AND deleted_at IS NULL', relationId, workId)
    if (!r) throw new StoryError('RELATION_NOT_FOUND', '关系不存在', 404)
    const patch: Record<string, any> = {}
    if (fields.type !== undefined) { if (!fields.type.trim()) throw new StoryError('EMPTY_TYPE', '关系类型不能为空', 400); patch.type = fields.type.trim() }
    if (fields.label !== undefined) patch.label = fields.label
    if (fields.directed !== undefined) patch.directed = fields.directed ? 1 : 0
    if (fields.semantic !== undefined) { if (!['causal', 'association'].includes(fields.semantic)) throw new StoryError('BAD_SEMANTIC', '关系语义无效', 400); patch.semantic = fields.semantic }
    if (fields.fromId !== undefined) { this.requireEntity(workId, fields.fromId); patch.from_id = fields.fromId }
    if (fields.toId !== undefined) { this.requireEntity(workId, fields.toId); patch.to_id = fields.toId }
    if (fields.fromId !== undefined || fields.toId !== undefined) { const fromId = fields.fromId ?? r.from_id, toId = fields.toId ?? r.to_id; if (fromId === toId) throw new StoryError('SELF_RELATION', '关系起点与终点不能是同一对象', 400) }
    if (fields.data !== undefined) {
      // 只写作者明确给出的可选字段；空值表示清除该字段，data:{} 表示把关系自身的语义字段全部清空。内部来源证据另行保留。
      const previous: any = safeJson(r.data_json, {})
      const next: any = {}
      const incoming = fields.data && typeof fields.data === 'object' && !Array.isArray(fields.data) ? fields.data : {}
      const partial = Object.keys(incoming).length > 0
      for (const [k, v] of Object.entries(previous)) if (k.startsWith('_') || partial) next[k] = v
      for (const [k, v] of Object.entries(incoming)) {
        if (k.startsWith('_')) continue
        if (v === undefined || v === null || v === '') delete next[k]
        else next[k] = v
      }
      if (next.conditions === undefined && next.condition !== undefined) next.conditions = next.condition
      if (next.inactiveReason === undefined && next.inactive_reason !== undefined) next.inactiveReason = next.inactive_reason
      if (next.conditions !== undefined) delete next.condition
      if (next.inactiveReason !== undefined) delete next.inactive_reason
      patch.data_json = JSON.stringify(next)
    }
    if (fields.orderIndex !== undefined) patch.order_index = fields.orderIndex
    if (!Object.keys(patch).length) return { relationId, unchanged: true }
    const op: OpInput = { id: opts.opId, workId, type: 'update_relation', summary: '更新关系', request: { workId, relationId, type: fields.type ?? null, label: fields.label ?? null, directed: fields.directed ?? null, semantic: fields.semantic ?? null, fromId: fields.fromId ?? null, toId: fields.toId ?? null, data: fields.data ?? null, orderIndex: fields.orderIndex ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => { rec.update('relations', relationId, patch, { touch: true }); return { relationId, relation: camelRow(this.store.one('SELECT * FROM relations WHERE id=?', relationId), ['data']) } })
    return receiptOf(res)
  }
  deleteRelation(workId: string, relationId: string, opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'delete_relation', summary: '删除关系', request: { workId, relationId } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const r = this.store.one('SELECT * FROM relations WHERE id=? AND work_id=? AND deleted_at IS NULL', relationId, workId)
    if (!r) throw new StoryError('RELATION_NOT_FOUND', '关系不存在', 404)
    const res = this.works.execute(op, rec => { rec.update('relations', relationId, { deleted_at: nowIso() }, { touch: true }); return { relationId, deleted: true } })
    return receiptOf(res)
  }
  reorderRelations(workId: string, orderedIds: string[], opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'reorder_relations', summary: '明确关系顺序', request: { workId, orderedIds } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      orderedIds.forEach((id, i) => { const r = this.store.one('SELECT * FROM relations WHERE id=? AND work_id=? AND deleted_at IS NULL', id, workId); if (!r) throw new StoryError('RELATION_NOT_FOUND', '关系不存在：' + id, 404); if (r.order_index !== i + 1) rec.update('relations', id, { order_index: i + 1 }, { bumpVersion: true, touch: false }) })
      return { orderedIds }
    })
    return receiptOf(res)
  }

  listEntities(workId: string, kind?: string): any[] {
    const rows = kind ? this.store.all('SELECT * FROM entities WHERE work_id=? AND kind=? AND deleted_at IS NULL ORDER BY created_at, id', workId, kind) : this.store.all('SELECT * FROM entities WHERE work_id=? AND deleted_at IS NULL ORDER BY created_at, id', workId)
    return rows.map((r: any) => this.mapEntity(r))
  }
  listRelations(workId: string, fromId?: string, toId?: string): any[] {
    let rows = this.store.all('SELECT * FROM relations WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', workId)
    if (fromId) rows = rows.filter((r: any) => r.from_id === fromId)
    if (toId) rows = rows.filter((r: any) => r.to_id === toId)
    return rows.map((r: any) => camelRow(r, ['data']))
  }

  // ───────────────────────── 大纲节点（实体 kind=outline） ─────────────────────────
  addOutlineNode(workId: string, input: { title: string; nodeType?: 'volume' | 'chapter' | 'scene' | 'beat'; parentId?: string | null; content?: string; afterNodeId?: string; linkedChapterId?: string; status?: string; actor?: string; opId?: string }): any {
    this.works.requireWork(workId)
    const title = String(input.title || '').trim() || '未命名大纲'; const parent = input.parentId ?? null
    const siblings = this.listEntities(workId, 'outline').filter((e: any) => (e.data.parentId ?? null) === parent).sort((a: any, b: any) => (a.data.order ?? 0) - (b.data.order ?? 0) || String(a.createdAt).localeCompare(String(b.createdAt)))
    let order = siblings.length + 1
    if (input.afterNodeId) { const i = siblings.findIndex((e: any) => e.id === input.afterNodeId); if (i < 0) throw new StoryError('NOT_FOUND', '大纲插入位置不存在', 404); order = i + 2 }
    // 中间插入时新节点与后续兄弟的 order 调整在同一操作中完成；否则新建后被重排的节点会被撤销误判为“新增后又修改”。
    const actor = input.actor || 'author'
    const op: OpInput = { id: input.opId, workId, type: input.afterNodeId ? 'insert_outline_after' : 'create_entity', actor, source: actor, summary: (input.afterNodeId ? '插入大纲节点「' : '建立大纲「') + title + '」', request: { workId, title, nodeType: input.nodeType || 'chapter', parentId: parent, content: input.content || '', afterNodeId: input.afterNodeId ?? null, linkedChapterId: input.linkedChapterId ?? null, status: input.status || 'planned', actor } }
    const res = this.works.execute(op, (rec, opId) => {
      const id = newId('ent'), now = nowIso(); const content = input.content || ''
      if (input.afterNodeId) {
        for (const sib of siblings.slice(order - 1)) { const sd: any = { ...(sib.data || {}) }; sd.order = Number(sd.order ?? 0) + 1; rec.update('entities', sib.id, { data_json: JSON.stringify(sd) }, { bumpVersion: true, touch: false }) }
      }
      rec.insert('entities', { id, work_id: workId, kind: 'outline', name: title, summary: content, data_json: JSON.stringify({ nodeType: input.nodeType || 'chapter', parentId: parent, order, content, linkedChapterId: input.linkedChapterId ?? null, status: input.status || 'planned' }), version: 1, created_at: now, updated_at: now, created_by: input.actor || 'author', source_paragraph_id: null, chapter_id: null, deleted_at: null, op_id: opId })
      return { entityId: id, entity: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', id)), node: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', id)) }
    })
    return receiptOf(res)
  }
  /** 一次正式操作追加作者勾选的大纲节点（如从提案/反推中选部分）；整批可被顶部一次撤销。 */
  addOutlineNodesBatch(workId: string, inputs: { title: string; nodeType?: 'volume' | 'chapter' | 'scene' | 'beat'; parentId?: string | null; content?: string; linkedChapterId?: string; status?: string; actor?: string }[], opts: { opId?: string } = {}): any {
    this.works.requireWork(workId)
    if (!inputs.length) throw new StoryError('BAD_REQUEST', '请至少选择一个提案节点', 400)
    const existing = this.listEntities(workId, 'outline'); const counts = new Map<string, number>()
    for (const e of existing) { const key = String(e.data?.parentId ?? ''); counts.set(key, (counts.get(key) || 0) + 1) }
    const op: OpInput = { id: opts.opId, workId, type: 'apply_outline_proposals', actor: 'author', source: 'outline_proposal', summary: '写入所选大纲节点（' + inputs.length + ' 个）', request: { workId, nodes: inputs.map(i => ({ title: String(i.title || '').trim() || '未命名大纲', nodeType: i.nodeType || 'chapter', parentId: i.parentId ?? null, content: i.content || '', linkedChapterId: i.linkedChapterId ?? null, status: i.status || 'planned', actor: i.actor ?? null })) } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec, opId) => {
      const nodes: any[] = []
      for (const input of inputs) {
        const title = String(input.title || '').trim() || '未命名大纲'; const parent = input.parentId ?? null; const key = String(parent ?? ''); const order = (counts.get(key) || 0) + 1; counts.set(key, order)
        const id = newId('ent'), now = nowIso(); const content = input.content || ''
        const data = { nodeType: input.nodeType || 'chapter', parentId: parent, order, content, linkedChapterId: input.linkedChapterId ?? null, status: input.status || 'planned' }
        rec.insert('entities', { id, work_id: workId, kind: 'outline', name: title, summary: content, data_json: JSON.stringify(data), version: 1, created_at: now, updated_at: now, created_by: 'author', source_paragraph_id: null, chapter_id: null, deleted_at: null, op_id: opId })
        nodes.push({ entityId: id, node: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', id)) })
      }
      return { nodes }
    })
    return receiptOf(res)
  }

  updateOutlineNode(workId: string, nodeId: string, fields: { title?: string; content?: string; nodeType?: string; status?: string; linkedChapterId?: string | null; parentId?: string | null }, opts: { opId?: string } = {}): any {
    const e = this.requireEntity(workId, nodeId, ['outline'])
    const data: any = safeJson(e.data_json, {})
    const patch: Record<string, any> = {}
    if (fields.title !== undefined) patch.name = fields.title.trim() || e.name
    if (fields.content !== undefined) { data.content = fields.content; patch.summary = fields.content }
    if (fields.nodeType !== undefined) data.nodeType = fields.nodeType
    if (fields.status !== undefined) data.status = fields.status
    if (fields.linkedChapterId !== undefined) data.linkedChapterId = fields.linkedChapterId
    if (fields.parentId !== undefined) data.parentId = fields.parentId
    patch.data_json = JSON.stringify(data)
    const op: OpInput = { id: opts.opId, workId, type: 'update_outline', summary: '更新大纲「' + (patch.name || e.name) + '」', request: { workId, nodeId, title: fields.title ?? null, content: fields.content ?? null, nodeType: fields.nodeType ?? null, status: fields.status ?? null, linkedChapterId: fields.linkedChapterId ?? null, parentId: fields.parentId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => { rec.update('entities', nodeId, patch, { touch: true }); return { nodeId, node: this.mapEntity(this.store.one('SELECT * FROM entities WHERE id=?', nodeId)) } })
    return receiptOf(res)
  }
  /** 顺序仅影响大纲呈现，不编辑正文。 */
  reorderOutline(workId: string, orderedIds: string[], opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'reorder_outline', summary: '调整大纲顺序', request: { workId, orderedIds } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      orderedIds.forEach((id, i) => {
        const e = this.requireEntity(workId, id, ['outline']); const data: any = safeJson(e.data_json, {}); if (data.order !== i + 1) { data.order = i + 1; rec.update('entities', id, { data_json: JSON.stringify(data) }, { bumpVersion: true, touch: false }) }
      })
      return { orderedIds }
    })
    return receiptOf(res)
  }
  moveOutlineNode(workId: string, nodeId: string, toIndex: number, opts: { opId?: string } = {}): any {
    const e = this.requireEntity(workId, nodeId, ['outline']); const pid = (safeJson(e.data_json, {}) as any).parentId ?? null
    const list = this.listEntities(workId, 'outline').filter((x: any) => (x.data.parentId ?? null) === pid).sort((a: any, b: any) => (a.data.order ?? 0) - (b.data.order ?? 0)).map((x: any) => x.id)
    const from = list.indexOf(nodeId); if (from < 0) throw new StoryError('NOT_FOUND', '大纲节点不存在', 404)
    const target = Math.max(0, Math.min(list.length - 1, Math.trunc(toIndex)))
    const [id] = list.splice(from, 1); list.splice(target, 0, id!)
    return this.reorderOutline(workId, list, opts)
  }
  splitOutlineNode(workId: string, nodeId: string, newTitle: string, content?: string, opts: { opId?: string } = {}): any {
    const e = this.requireEntity(workId, nodeId, ['outline']); const data: any = safeJson(e.data_json, {})
    const created = this.addOutlineNode(workId, { title: newTitle, nodeType: data.nodeType || 'chapter', parentId: data.parentId ?? null, content: content ?? '', afterNodeId: nodeId, opId: opts.opId })
    return { newNodeId: created.entityId, opId: created.opId, revisionId: created.revisionId }
  }
  mergeOutlineNodes(workId: string, sourceId: string, targetId: string, opts: { opId?: string } = {}): any {
    const src = this.requireEntity(workId, sourceId, ['outline']), dst = this.requireEntity(workId, targetId, ['outline'])
    const sd: any = safeJson(src.data_json, {}), dd: any = safeJson(dst.data_json, {})
    const combined = [dd.content, sd.content].filter((x: any) => x && String(x).trim()).join('\n')
    const op: OpInput = { id: opts.opId, workId, type: 'merge_outline', summary: '合并大纲节点', request: { workId, sourceId, targetId } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      rec.update('entities', targetId, { summary: combined, data_json: JSON.stringify({ ...dd, content: combined }) }, { touch: true })
      rec.update('entities', sourceId, { deleted_at: nowIso() }, { touch: true })
      return { targetId, sourceId, content: combined }
    })
    return receiptOf(res)
  }
  /** 从大纲节点生成空白正文章节（不写正文内容），保留双向映射。 */
  instantiateOutlineNode(workId: string, nodeId: string, opts: { opId?: string } = {}): any {
    const outline = this.requireEntity(workId, nodeId, ['outline'])
    if (opts.opId) {
      const clean = (outline.name || '').trim() || '未命名章节'
      const prior = this.works.replayExisting({ id: opts.opId, workId, type: 'instantiate_outline', request: { workId, outlineNodeId: nodeId, title: clean } })
      if (prior) return { ...prior.result, existing: false, opId: prior.opId, revisionId: prior.revisionId, revisionNumber: prior.revisionNumber, deduped: true, status: prior.status }
    }
    const e = outline; const data: any = safeJson(e.data_json, {})
    if (data.linkedChapterId) { const c = this.store.one('SELECT * FROM chapters WHERE id=? AND deleted_at IS NULL', data.linkedChapterId); if (c) return { nodeId, chapterId: c.id, existing: true } }
    const ch = this.works.createChapterFromOutline(workId, nodeId, e.name, { opId: opts.opId })
    return { nodeId, chapterId: ch.chapterId, existing: false, opId: ch.opId, revisionId: ch.revisionId, revisionNumber: ch.revisionNumber, status: ch.status, deduped: ch.deduped }
  }
  /** 正文与计划差异只给建议，不自动覆盖任一侧。 */
  outlineDeviations(workId: string): any[] {
    const out: any[] = []
    for (const node of this.listEntities(workId, 'outline')) {
      const d = node.data || {}
      if (!d.linkedChapterId) { out.push({ nodeId: node.id, kind: 'unrealized', suggestion: '计划尚未落到正文：' + node.name, planned: d.content || '' }); continue }
      const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', d.linkedChapterId, workId)
      if (!ch) { out.push({ nodeId: node.id, kind: 'missing-chapter', suggestion: '关联章节已不存在：' + node.name }); continue }
      if (ch.title !== node.name) out.push({ nodeId: node.id, kind: 'title-diff', suggestion: '正文标题「' + ch.title + '」与计划「' + node.name + '」不同；未自动改纲或改稿', chapterId: ch.id })
      const paras = this.store.all('SELECT text FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index', ch.id)
      if (d.content && d.content.trim() && paras.length === 0) out.push({ nodeId: node.id, kind: 'blank-chapter', suggestion: '正文仍是空白，计划内容保留：' + d.content, chapterId: ch.id })
    }
    return out
  }

  // ───────────────────────── 世界事实、说法与认知 ─────────────────────────
  createClaim(workId: string, input: { entityId?: string | null; holderId?: string | null; channel: string; predicate?: string; objectText?: string; content: string; storyTime?: string | null; knowledgeTime?: string | null; narrativeParaId?: string | null; narrativeChapterId?: string | null; sourceQuote?: string | null; derived?: boolean; createdBy?: string; importance?: string; evidence?: { paragraphId: string; quote?: string }[]; basisClaimIds?: string[]; meta?: Record<string, any>; actor?: string; opId?: string; groupId?: string; independent?: boolean }): any {
    const actor = input.actor || 'author', createdBy = input.createdBy || 'author'
    const op: OpInput = { id: input.opId, workId, type: 'create_claim', actor, source: createdBy, groupId: input.groupId, summary: channelLabel(input.channel) + '：' + clip(input.content || ''), request: { workId, entityId: input.entityId ?? null, holderId: input.holderId ?? null, channel: input.channel, predicate: input.predicate || '', objectText: input.objectText || '', content: input.content || '', storyTime: input.storyTime ?? null, knowledgeTime: input.knowledgeTime ?? null, narrativeParaId: input.narrativeParaId ?? null, narrativeChapterId: input.narrativeChapterId ?? null, sourceQuote: input.sourceQuote ?? null, derived: input.derived === true, createdBy, importance: input.importance || 'normal', evidence: input.evidence || [], basisClaimIds: input.basisClaimIds || [], meta: input.meta || {}, actor, independent: input.independent === true } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    this.works.requireWork(workId)
    if (!(CLAIM_CHANNELS as readonly string[]).includes(input.channel)) throw new StoryError('BAD_CHANNEL', '未知记录通道：' + input.channel, 400)
    if (!input.content?.trim()) throw new StoryError('EMPTY_CONTENT', '记录内容不能为空', 400)
    if (input.entityId) this.requireEntity(workId, input.entityId)
    if (input.holderId && !['reader', 'author', 'world'].includes(input.holderId)) this.requireEntity(workId, input.holderId)
    for (const id of input.basisClaimIds || []) { const c = this.store.one('SELECT id FROM claims WHERE id=? AND work_id=?', id, workId); if (!c) throw new StoryError('CLAIM_NOT_FOUND', '依据记录不存在：' + id, 404) }
    const evidenceInput: { paragraphId: string; quote: string; version: number; chapterId: string }[] = []
    const evList = [...(input.evidence || [])]
    if (input.narrativeParaId && (input.sourceQuote !== undefined || !evList.length)) evList.push({ paragraphId: input.narrativeParaId, quote: input.sourceQuote ?? undefined })
    for (const ev of evList) {
      const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', ev.paragraphId, workId)
      if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '证据段落不存在', 404)
      const quote = ev.quote && ev.quote.length ? ev.quote : p.text
      if (!quote.trim() || !p.text.includes(quote)) throw new StoryError('QUOTE_NOT_FOUND', '引文必须逐字存在于当前段落原文中', 409, { paragraphId: ev.paragraphId })
      evidenceInput.push({ paragraphId: ev.paragraphId, quote, version: p.version, chapterId: p.chapter_id })
    }
    const narrative = this.narrativePosition(workId, input.narrativeParaId, input.narrativeChapterId)
    const id = newId('clm'), now = nowIso()
    const res = this.works.execute(op, (rec, opId) => {
      rec.insert('claims', { id, work_id: workId, entity_id: input.entityId ?? null, holder_id: input.holderId ?? null, channel: input.channel, predicate: input.predicate || '', object_text: input.objectText || '', content: input.content, story_time: input.storyTime ?? null, knowledge_time: input.knowledgeTime ?? null, narrative_para_id: narrative.paraId, narrative_chapter_id: narrative.chapterId, narrative_pos: narrative.pos, source_revision_id: this.store.one('SELECT head_revision_id AS h FROM works WHERE id=?', workId)?.h ?? null, source_quote: input.sourceQuote ?? null, status: 'active', derived: (!input.independent && ((input.basisClaimIds?.length ?? 0) > 0 || input.derived === true)) ? 1 : 0, created_by: input.createdBy || input.actor || 'author', importance: input.importance || 'normal', created_at: now, updated_at: now, version: 1, retracted_at: null, retract_reason: null, op_id: opId, meta_json: JSON.stringify({ ...(input.meta || {}), independent: input.independent === true }) })
      for (const ev of evidenceInput) rec.insert('claim_evidence', { id: newId('ev'), claim_id: id, paragraph_id: ev.paragraphId, chapter_id: ev.chapterId, revision_id: this.store.one('SELECT head_revision_id AS h FROM works WHERE id=?', workId)?.h ?? null, quote: ev.quote, revision_version: ev.version, active: 1, created_at: now, removed_at: null, removed_reason: null, op_id: opId })
      for (const bid of input.basisClaimIds || []) rec.insert('claim_basis' as any, { claim_id: id, basis_claim_id: bid })
      return { claimId: id, claim: this.mapClaim(this.store.one('SELECT * FROM claims WHERE id=?', id)) }
    })
    return receiptOf(res)
  }

  /** 作者明说“她在场听到/读者看到”时一次登记说法、听闻与披露；不推导“相信”或“事实”。 */
  recordUtterance(workId: string, input: { speakerId: string; content: string; quote?: string; paragraphId: string; hearerIds?: string[]; readersSee?: boolean; storyTime?: string; knowledgeTime?: string; opId?: string; actor?: string; meta?: Record<string, any> }): any {
    const actor = input.actor || 'author'
    const op: OpInput = { id: input.opId, workId, type: 'record_utterance', actor, source: 'author_explicit', summary: '登记自述（说过/听过/读过）', targetMessageId: undefined, request: { workId, speakerId: input.speakerId, content: input.content, quote: input.quote ?? null, paragraphId: input.paragraphId, hearerIds: input.hearerIds || [], readersSee: input.readersSee !== false, storyTime: input.storyTime ?? null, knowledgeTime: input.knowledgeTime ?? null, actor, meta: input.meta || {} } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const speaker = this.requireEntity(workId, input.speakerId, ['character'])
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', input.paragraphId, workId)
    if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '来源段落不存在', 404)
    const quote = input.quote && input.quote.length ? input.quote : p.text
    if (!p.text.includes(quote)) throw new StoryError('QUOTE_NOT_FOUND', '自述引文不在当前段落原文中', 409)
    for (const h of input.hearerIds || []) this.requireEntity(workId, h, ['character'])
    const id = newId('clm'), now = nowIso()
    const res = this.works.execute(op, (rec, opId) => {
      const narrative = this.narrativePosition(workId, p.id)
      const revisionId = this.store.one('SELECT head_revision_id AS h FROM works WHERE id=?', workId)?.h ?? null
      const saidId = id
      rec.insert('claims', { id: saidId, work_id: workId, entity_id: input.speakerId, holder_id: input.speakerId, channel: 'said', predicate: 'said', object_text: '', content: input.content, story_time: input.storyTime ?? null, knowledge_time: input.knowledgeTime ?? null, narrative_para_id: p.id, narrative_chapter_id: p.chapter_id, narrative_pos: narrative.pos, source_revision_id: revisionId, source_quote: quote, status: 'active', derived: 0, created_by: 'author', importance: 'normal', created_at: now, updated_at: now, version: 1, retracted_at: null, retract_reason: null, op_id: opId, meta_json: JSON.stringify({ speakerId: input.speakerId, speakerName: speaker.name, ...(input.meta || {}) }) })
      rec.insert('claim_evidence', { id: newId('ev'), claim_id: saidId, paragraph_id: p.id, chapter_id: p.chapter_id, revision_id: revisionId, quote, revision_version: p.version, active: 1, created_at: now, removed_at: null, removed_reason: null, op_id: opId })
      const derivedIds: string[] = []
      for (const h of [...new Set(input.hearerIds || [])]) {
        const hid = newId('clm'); derivedIds.push(hid)
        rec.insert('claims', { id: hid, work_id: workId, entity_id: input.speakerId, holder_id: h, channel: 'heard', predicate: 'heard', object_text: '', content: input.content, story_time: input.storyTime ?? null, knowledge_time: input.knowledgeTime ?? null, narrative_para_id: p.id, narrative_chapter_id: p.chapter_id, narrative_pos: narrative.pos, source_revision_id: revisionId, source_quote: quote, status: 'active', derived: 1, created_by: 'system_derived', importance: 'normal', created_at: now, updated_at: now, version: 1, retracted_at: null, retract_reason: null, op_id: opId, meta_json: JSON.stringify({ speakerId: input.speakerId, basis: '在场听闻，不等同相信' }) })
        rec.insert('claim_basis' as any, { claim_id: hid, basis_claim_id: saidId })
      }
      if (input.readersSee !== false) {
        const rid = newId('clm'); derivedIds.push(rid)
        rec.insert('claims', { id: rid, work_id: workId, entity_id: input.speakerId, holder_id: 'reader', channel: 'reader_seen', predicate: 'seen', object_text: '', content: input.content, story_time: input.storyTime ?? null, knowledge_time: input.knowledgeTime ?? null, narrative_para_id: p.id, narrative_chapter_id: p.chapter_id, narrative_pos: narrative.pos, source_revision_id: revisionId, source_quote: quote, status: 'active', derived: 1, created_by: 'system_derived', importance: 'normal', created_at: now, updated_at: now, version: 1, retracted_at: null, retract_reason: null, op_id: opId, meta_json: JSON.stringify({ basis: '读者可见正文，不等同相信或事实' }) })
        rec.insert('claim_basis' as any, { claim_id: rid, basis_claim_id: saidId })
      }
      return { saidClaimId: saidId, derivedClaimIds: derivedIds, claims: derivedIds.concat(saidId).map((cid) => this.mapClaim(this.store.one('SELECT * FROM claims WHERE id=?', cid))) }
    })
    return receiptOf(res)
  }

  /** 明确记录相信/不信/知道等认知；必须单独给出依据，不从前一条听闻自动推导。 */
  recordCognition(workId: string, input: { holderId: string; channel: 'knows' | 'believes' | 'misbelieves' | 'suspects' | 'unknown' | 'saw' | 'need' | 'cost' | 'trait' | 'behavior' | 'speech_sample' | 'self_explanation' | 'change_source'; content: string; entityId?: string | null; objectText?: string; storyTime?: string; knowledgeTime?: string; narrativeParaId?: string; evidenceQuote?: string; basisClaimIds?: string[]; independent?: boolean; meta?: Record<string, any>; opId?: string }): any {
    return this.createClaim(workId, { ...input, channel: input.channel, entityId: input.entityId ?? input.holderId, holderId: input.holderId, narrativeParaId: input.narrativeParaId, sourceQuote: input.evidenceQuote, meta: input.meta, independent: input.independent })
  }
  retractClaim(workId: string, claimId: string, reason = '作者撤回', opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'retract_claim', request: { workId, claimId, reason } }
    const replay = this.works.replayExisting(pre); if (replay) return receiptOf(replay)
    const c = this.store.one('SELECT * FROM claims WHERE id=? AND work_id=?', claimId, workId)
    if (!c) throw new StoryError('CLAIM_NOT_FOUND', '记录不存在', 404)
    const res = this.works.execute({ ...pre, summary: '撤回记录：' + clip(c.content) }, (rec, opId) => {
      const propagated = this.retractWithDependencies(rec, workId, claimId, reason, opId)
      return { claimId, retracted: [claimId, ...propagated] }
    })
    return receiptOf(res)
  }
  private retractWithDependencies(rec: OpRecorder, workId: string, claimId: string, reason: string, opId: string): string[] {
    const now = nowIso(), retracted: string[] = []
    const retractOne = (id: string, why: string, dependent = false) => {
      const cur = this.store.one('SELECT * FROM claims WHERE id=?', id)
      if (!cur || cur.status !== 'active') return
      if (dependent && safeJson(cur.meta_json, {} as any)?.independent === true) return
      rec.update('claims', id, { status: 'retracted', retracted_at: now, retract_reason: why }, { touch: true })
      for (const ev of this.store.all('SELECT * FROM claim_evidence WHERE claim_id=? AND active=1', id)) rec.update('claim_evidence', ev.id, { active: 0, removed_at: now, removed_reason: why }, { touch: false })
      retracted.push(id)
      const dependents = this.store.all("SELECT * FROM claims WHERE work_id=? AND derived=1 AND status='active' AND id IN (SELECT claim_id FROM claim_basis WHERE basis_claim_id=?)", workId, id)
      for (const dep of dependents) {
        const bases = this.store.all('SELECT basis_claim_id FROM claim_basis WHERE claim_id=?', dep.id)
        const anyActive = bases.some((b: any) => { const bc = this.store.one('SELECT status FROM claims WHERE id=?', b.basis_claim_id); return bc && bc.status === 'active' })
        if (!anyActive) retractOne(dep.id, '依据已撤回：' + why, true)
      }
    }
    retractOne(claimId, reason)
    return retracted.filter(id => id !== claimId)
  }
  addEvidence(workId: string, claimId: string, input: { paragraphId: string; quote?: string }, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'add_evidence', request: { workId, claimId, paragraphId: input.paragraphId, quote: input.quote ?? null } }
    const replay = this.works.replayExisting(pre); if (replay) return receiptOf(replay)
    const c = this.store.one('SELECT * FROM claims WHERE id=? AND work_id=?', claimId, workId); if (!c) throw new StoryError('CLAIM_NOT_FOUND', '记录不存在', 404)
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', input.paragraphId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '证据段落不存在', 404)
    const quote = input.quote && input.quote.length ? input.quote : p.text
    if (!p.text.includes(quote)) throw new StoryError('QUOTE_NOT_FOUND', '引文必须逐字存在于当前段落原文中', 409)
    const res = this.works.execute({ ...pre, summary: '为记录补充原文依据' }, (rec, opId) => {
      const id = newId('ev'), now = nowIso(); rec.insert('claim_evidence', { id, claim_id: claimId, paragraph_id: p.id, chapter_id: p.chapter_id, revision_id: this.store.one('SELECT head_revision_id AS h FROM works WHERE id=?', workId)?.h ?? null, quote, revision_version: p.version, active: 1, created_at: now, removed_at: null, removed_reason: null, op_id: opId })
      if (c.status !== 'active') rec.update('claims', claimId, { status: 'active', retracted_at: null, retract_reason: null }, { touch: true })
      return { evidenceId: id, claimId }
    })
    return receiptOf(res)
  }
  removeEvidence(workId: string, evidenceId: string, reason = '作者移除该来源', opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'remove_evidence', request: { workId, evidenceId, reason } }
    const replay = this.works.replayExisting(pre); if (replay) return receiptOf(replay)
    const ev = this.store.one('SELECT * FROM claim_evidence WHERE id=?', evidenceId); if (!ev) throw new StoryError('EVIDENCE_NOT_FOUND', '证据不存在', 404)
    const c = this.store.one('SELECT * FROM claims WHERE id=? AND work_id=?', ev.claim_id, workId); if (!c) throw new StoryError('CLAIM_NOT_FOUND', '记录不存在', 404)
    const res = this.works.execute({ ...pre, summary: '移除一个原文来源' }, (rec, opId) => {
      const now = nowIso(); const removed: string[] = []
      if (ev.active) rec.update('claim_evidence', evidenceId, { active: 0, removed_at: now, removed_reason: reason }, { touch: false })
      const active = this.store.all('SELECT id FROM claim_evidence WHERE claim_id=? AND active=1 AND id<>?', ev.claim_id, evidenceId)
      if (active.length === 0) removed.push(...[ev.claim_id, ...this.retractWithDependencies(rec, workId, ev.claim_id, reason, opId)])
      return { evidenceId, claimId: ev.claim_id, stillSupported: active.length > 0, retracted: removed }
    })
    return receiptOf(res)
  }

  /** 由作品服务在段落变化或回退时于同一事务中调用。 */
  reconcileParagraph(rec: OpRecorder, paragraphId: string, newText: string | null, opId: string, workId: string): void {
    const evs = this.store.all('SELECT * FROM claim_evidence WHERE paragraph_id=? AND active=1', paragraphId)
    const touched = new Set<string>()
    for (const ev of evs) {
      const stillThere = newText !== null && ev.quote && newText.includes(ev.quote)
      // 段落被删除，或引文消失：证据失效
      if (newText === null || !ev.quote || !newText.includes(ev.quote)) {
        rec.update('claim_evidence', ev.id, { active: 0, removed_at: nowIso(), removed_reason: newText === null ? '来源段落已删除' : '原文已改写，引文不再存在' }, { touch: false })
        touched.add(ev.claim_id)
      } else void stillThere
    }
    if (!touched.size) return
    const retracted = new Set<string>()
    const now = nowIso()
    const handle = (claimId: string) => {
      if (retracted.has(claimId)) return
      const c = this.store.one('SELECT * FROM claims WHERE id=?', claimId)
      if (!c || c.status !== 'active') return
      const meta: any = safeJson(c.meta_json, {})
      if (meta.independent === true) return
      const remaining = this.store.all('SELECT id FROM claim_evidence WHERE claim_id=? AND active=1', claimId)
      if (remaining.length > 0) return
      const anyEvidence = this.store.all('SELECT id FROM claim_evidence WHERE claim_id=?', claimId)
      if (!anyEvidence.length) return
      rec.update('claims', claimId, { status: 'retracted', retracted_at: now, retract_reason: '原文依据已失效' }, { touch: true })
      retracted.add(claimId)
      const dependents = this.store.all("SELECT id FROM claims WHERE work_id=? AND derived=1 AND status='active' AND id IN (SELECT claim_id FROM claim_basis WHERE basis_claim_id=?)", workId, claimId)
      for (const dep of dependents) {
        const bases = this.store.all('SELECT basis_claim_id FROM claim_basis WHERE claim_id=?', dep.id)
        const anyActive = bases.some((b: any) => { const bc = this.store.one('SELECT status FROM claims WHERE id=?', b.basis_claim_id); return bc && bc.status === 'active' })
        if (!anyActive) {
          rec.update('claims', dep.id, { status: 'retracted', retracted_at: now, retract_reason: '所依据的说法失去原文证据' }, { touch: true })
          retracted.add(dep.id); handle(dep.id)
        }
      }
    }
    for (const id of touched) handle(id)
  }

  getClaim(workId: string, claimId: string): any {
    const r = this.store.one('SELECT * FROM claims WHERE id=? AND work_id=?', claimId, workId); if (!r) throw new StoryError('CLAIM_NOT_FOUND', '记录不存在', 404); return this.mapClaim(r)
  }
  listClaims(workId: string, filter: { channel?: string | string[]; channels?: string[]; holderId?: string; entityId?: string; status?: string; upToNarrativePos?: number; asOfStoryTime?: string; asOfKnowledgeTime?: string; includeInactive?: boolean; limit?: number } = {}): any[] {
    let rows = this.store.all('SELECT * FROM claims WHERE work_id=? ORDER BY COALESCE(narrative_pos, 9e15), created_at', workId)
    const chans = filter.channels ?? (filter.channel ? (Array.isArray(filter.channel) ? filter.channel : [filter.channel]) : null)
    rows = rows.filter((r: any) => {
      if (!filter.includeInactive && r.status !== 'active' && filter.status === undefined) return false
      if (filter.status !== undefined && r.status !== filter.status) return false
      if (chans && !chans.includes(r.channel)) return false
      if (filter.holderId && r.holder_id !== filter.holderId) return false
      if (filter.entityId && r.entity_id !== filter.entityId) return false
      if (filter.upToNarrativePos !== undefined && r.narrative_pos !== null && Number(r.narrative_pos) > filter.upToNarrativePos) return false
      if (filter.upToNarrativePos !== undefined && r.narrative_pos === null) return false
      if (filter.asOfStoryTime !== undefined && (r.story_time === null || compareStoryTime(r.story_time, filter.asOfStoryTime) > 0)) return false
      if (filter.asOfKnowledgeTime !== undefined && (r.knowledge_time === null || compareStoryTime(r.knowledge_time, filter.asOfKnowledgeTime) > 0)) return false
      return true
    })
    if (filter.limit) rows = rows.slice(0, filter.limit)
    return rows.map((r: any) => this.mapClaim(r))
  }
  /** 角色在给定叙事位置当时所知、所信、所疑、未知；只取当时已发生且未被撤回的记录。 */
  knowledgeAsOf(workId: string, holderId: string, upToNarrativePos?: number, opts: { includeUnpositioned?: boolean; asOfStoryTime?: string } = {}): any[] {
    const rows = this.store.all("SELECT * FROM claims WHERE work_id=? AND status='active' AND holder_id=? AND channel IN ('knows','heard','saw','believes','misbelieves','suspects','unknown','need','cost','trait','behavior','speech_sample','self_explanation','change_source') ORDER BY COALESCE(narrative_pos, 9e15), created_at", workId, holderId)
    return rows.filter((r: any) => {
      if (upToNarrativePos !== undefined) { if (r.narrative_pos === null) { if (opts.includeUnpositioned !== true) return false } else if (Number(r.narrative_pos) > upToNarrativePos) return false }
      if (opts.asOfStoryTime !== undefined && (r.story_time === null || compareStoryTime(r.story_time, opts.asOfStoryTime) > 0)) return false
      return true
    }).map((r: any) => this.mapClaim(r))
  }
  characterProfile(workId: string, entityId: string, asOfNarrativePos?: number): any {
    const e = this.requireEntity(workId, entityId, ['character'])
    const items = this.knowledgeAsOf(workId, entityId, asOfNarrativePos)
    const group = (channels: string[]) => items.filter((c: any) => channels.includes(c.channel))
    return {
      entity: this.mapEntity(e),
      situation: group(['knows', 'heard', 'saw']).filter((c: any) => c.predicate === 'situation' || c.predicate === 'current') || [],
      knows: group(['knows']), heard: group(['heard']), saw: group(['saw']), believes: group(['believes']), misbelieves: group(['misbelieves']), suspects: group(['suspects']), unknown: group(['unknown']),
      needs: group(['need']), costs: group(['cost']), selfExplanation: group(['self_explanation']), speechSamples: group(['speech_sample']), traits: group(['trait']), behaviors: group(['behavior']), changes: group(['change_source']),
      allActiveRecords: items,
      relations: this.listRelations(workId).filter((r: any) => r.fromId === entityId || r.toId === entityId),
    }
  }
  readerVisibleClaims(workId: string, upToNarrativePos?: number): any[] {
    return this.listClaims(workId, { channels: ['reader_seen'], upToNarrativePos, includeInactive: true }).filter((c: any) => c.status === 'active')
  }
  /** 受影响追踪：某实体的改名/变化会触及哪些记录、关系与段落。 */
  impactOf(workId: string, entityId: string): any {
    this.requireEntity(workId, entityId)
    const claims: any[] = []
    for (const c of this.listClaims(workId, { includeInactive: false })) {
      if (c.entityId === entityId || c.holderId === entityId || c.basis?.length) {
        const basisTouches = (c.basis || []).some((bid: string) => { const b = this.store.one('SELECT entity_id, holder_id FROM claims WHERE id=?', bid); return b && (b.entity_id === entityId || b.holder_id === entityId) })
        if (c.entityId === entityId || c.holderId === entityId || basisTouches) claims.push(c)
      }
    }
    const relations = this.listRelations(workId).filter((r: any) => r.fromId === entityId || r.toId === entityId)
    const paragraphs = new Map<string, any>()
    for (const c of claims) for (const ev of c.evidence || []) if (ev.active && ev.paragraph_id) { const p = this.store.one('SELECT p.id, p.text, p.chapter_id, c.title AS chapter_title FROM paragraphs p LEFT JOIN chapters c ON c.id=p.chapter_id WHERE p.id=?', ev.paragraph_id); if (p) paragraphs.set(p.id, { paragraphId: p.id, chapterId: p.chapter_id, chapterTitle: p.chapter_title, quote: ev.quote, text: p.text }) }
    const dependents = claims.filter((c: any) => c.basis?.length)
    return { entityId, claims, relations, paragraphs: [...paragraphs.values()], dependentClaims: dependents, counts: { claims: claims.length, relations: relations.length, paragraphs: paragraphs.size, dependentClaims: dependents.length } }
  }

  // ───────────────────────── 图谱读取与位置 ─────────────────────────
  getGraph(workId: string, view = 'overview'): any {
    this.works.requireWork(workId)
    const kinds = VIEW_KINDS[view] ?? null
    let entities = this.listEntities(workId).filter((e: any) => kinds === null || kinds.includes(e.kind))
    if (view === 'overview') entities = entities.filter((e: any) => e.kind !== 'outline')
    if (view === 'outline') {
      // 大纲的正式顺序是 data.order，而不是实体创建时间；按父子层级深度优先稳定输出，供界面与锚点回查使用。
      const children = new Map<any, any[]>()
      for (const e of entities) { const key = e.data?.parentId ?? null; if (!children.has(key)) children.set(key, []); children.get(key)!.push(e) }
      const cmp = (a: any, b: any) => Number(a.data?.order ?? 0) - Number(b.data?.order ?? 0) || String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id))
      for (const list of children.values()) list.sort(cmp)
      const sorted: any[] = [], seen = new Set<string>(); const visit = (parent: any) => { for (const e of children.get(parent) || []) { if (seen.has(e.id)) continue; seen.add(e.id); sorted.push(e); visit(e.id) } }; visit(null)
      for (const e of [...entities].sort(cmp)) if (!seen.has(e.id)) { seen.add(e.id); sorted.push(e) }
      entities = sorted
    }
    const ids = new Set(entities.map((e: any) => e.id))
    const relations = this.listRelations(workId).filter((r: any) => ids.has(r.fromId) && ids.has(r.toId) || (view === 'outline' && (ids.has(r.fromId) || ids.has(r.toId))))
    const basePositions = Object.fromEntries(this.store.all('SELECT entity_id, x, y FROM graph_positions WHERE work_id=? AND view=?', workId, view).map((p: any) => [p.entity_id, { x: p.x, y: p.y }]))
    // R49 画布编排只叠加呈现：位置/显隐/强调/顺序/分组来自作者保留的可撤回视图提案，不写回实体或关系。
    const layoutState = readGraphLayoutState(this.store, workId, view)
    const positions: Record<string, { x: number; y: number }> = { ...basePositions }
    for (const [id, pt] of Object.entries(layoutState.positions || {})) if (ids.has(id) || view === 'overview') positions[id] = { x: pt.x, y: pt.y }
    const layout = { positions: layoutState.positions || {}, hidden: layoutState.hidden || [], emphasis: layoutState.emphasis || [], order: layoutState.order || null, focus: layoutState.focus || null, groups: layoutState.groups || null, proposalId: layoutState.proposalId || null, updatedAt: layoutState.updatedAt || null }
    return { view, viewLabel: viewLabel(view), entities, relations, positions, layout, counts: { entities: entities.length, relations: relations.length } }
  }
  setGraphPosition(workId: string, view: string, entityId: string, x: number, y: number): void {
    if (!this.store.one("SELECT 1 FROM proposal_items i JOIN proposals p ON p.id=i.proposal_id WHERE p.work_id=? AND i.id=? AND i.kind IN ('entity','outline') AND i.status='proposed'",workId,entityId)) this.requireEntity(workId, entityId)
    this.store.run('INSERT INTO graph_positions(work_id,view,entity_id,x,y) VALUES(?,?,?,?,?) ON CONFLICT(work_id,view,entity_id) DO UPDATE SET x=excluded.x,y=excluded.y', workId, view, entityId, Number(x), Number(y))
    syncGraphLayoutManualPosition(this.store, workId, view, entityId, Number(x), Number(y))
  }

  // ───────────────────────── 世界同步：规则与纠错 ─────────────────────────
  raiseAmbiguityOnce(workId: string, key: string, message: string): any {
    const existing = this.store.one('SELECT * FROM ambiguity_prompts WHERE work_id=? AND key=?', workId, key)
    if (existing) return { prompt: camelRow(existing), created: false, suppressed: existing.status === 'resolved' }
    const id = newId('amb'); const now = nowIso()
    this.store.run('INSERT INTO ambiguity_prompts(id,work_id,key,message,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', id, workId, key, message, 'open', now, now)
    return { prompt: camelRow(this.store.one('SELECT * FROM ambiguity_prompts WHERE id=?', id)), created: true, suppressed: false }
  }
  postponeAmbiguity(id: string): any {
    const p = this.store.one('SELECT * FROM ambiguity_prompts WHERE id=?', id); if (!p) throw new StoryError('NOT_FOUND', '提示不存在', 404)
    if (p.status === 'open') this.store.run("UPDATE ambiguity_prompts SET status='postponed', updated_at=? WHERE id=?", nowIso(), id)
    return { prompt: camelRow(this.store.one('SELECT * FROM ambiguity_prompts WHERE id=?', id)) }
  }
  resolveAmbiguity(id: string, resolution: string): any {
    const p = this.store.one('SELECT * FROM ambiguity_prompts WHERE id=?', id); if (!p) throw new StoryError('NOT_FOUND', '提示不存在', 404)
    const now = nowIso(); this.store.run("UPDATE ambiguity_prompts SET status='resolved', resolution=?, updated_at=?, resolved_at=? WHERE id=?", resolution, now, now, id)
    return { prompt: camelRow(this.store.one('SELECT * FROM ambiguity_prompts WHERE id=?', id)) }
  }
  listAmbiguities(workId: string): any[] { return this.store.all('SELECT * FROM ambiguity_prompts WHERE work_id=? ORDER BY created_at', workId).map((r: any) => camelRow(r)) }
}

export function kindLabel(kind: string): string {
  return ({ character: '人物', location: '地点', faction: '派系', organization: '组织', item: '物件', event: '事件', clue: '线索', world_rule: '世界规则', concept: '设定概念', outline: '大纲节点' } as Record<string, string>)[kind] || kind
}
export function viewLabel(view: string): string {
  return ({ overview: '全书', outline: '大纲', world: '世界观', characters: '角色关系', events: '事件与线索' } as Record<string, string>)[view] || view
}
export function channelLabel(channel: string): string {
  return ({ fact: '事实', said: '说过', claim: '说法', plan: '计划', speculation: '推测', disclosure: '披露', knows: '知道', heard: '听过', saw: '见过', believes: '相信', misbelieves: '误信', suspects: '怀疑', unknown: '未知', need: '需求', cost: '行动代价', trait: '长期特点', behavior: '一时行为', speech_sample: '表达样本', self_explanation: '自我解释', change_source: '变化来源', reader_seen: '读者可见' } as Record<string, string>)[channel] || channel
}
function clip(s: string, n = 28): string { const a = Array.from(s); return a.length > n ? a.slice(0, n).join('') + '…' : s }
