import { StoryError, camelRow } from './work-service.ts'
import { newId, nowIso, safeJson } from './text.ts'

/** 作品自己长出的描述维度：完全由数据定义，任何题材无需改代码；未确认定义仅留在当前草案/推演，不进入其他书。 */
export class OpenWorldService {
  readonly store: any
  constructor(readonly svc: any) { this.store = svc.works.store }
  private map(r: any) { if (!r) return null; return { ...r, appliesTo: safeJson<any[]>(r.applies_to_json, []), renamedFrom: safeJson<any[]>(r.renamed_from_json, []), sourceRefs: safeJson<any[]>(r.source_refs_json, []) } }
  private pos(r: any) { return { ...camelRow(r), sourceRefs: safeJson<any[]>(r.source_refs_json, []) } }
  private event(dimensionId: string, workId: string, kind: string, detail: any = {}, actor = 'author', opId?: string) { this.store.run('INSERT INTO dimension_events(id,dimension_id,work_id,kind,actor,detail_json,created_at,op_id) VALUES(?,?,?,?,?,?,?,?)', newId('dev'), dimensionId, workId, kind, actor, JSON.stringify(detail || {}), nowIso(), opId || null) }
  private validateSources(workId: string, refs: any[]): any[] {
    const out: any[] = []
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (!ref || typeof ref !== 'object') continue
      const p = this.store.one('SELECT id,version,text FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', String(ref.paragraphId || ''), workId)
      if (!p) throw new StoryError('SOURCE_NOT_FOUND', '维度依据段落不在当前作品或已删除', 404)
      if (typeof ref.quote === 'string' && ref.quote && !String(p.text).includes(ref.quote)) throw new StoryError('SOURCE_QUOTE_MISMATCH', '维度依据必须逐字存在于当前来源段落', 409)
      out.push({ paragraphId: p.id, version: p.version, quote: typeof ref.quote === 'string' ? ref.quote : String(p.text).slice(0, 160), textHash: undefined })
    }
    return out
  }
  private activeByName(workId: string, name: string, exceptId?: string): any { return this.store.one("SELECT * FROM custom_dimensions WHERE work_id=? AND status IN ('proposed','active') AND name=? ORDER BY created_at LIMIT 1", workId, name) && this.store.all("SELECT * FROM custom_dimensions WHERE work_id=? AND status IN ('proposed','active') AND name=?", workId, name).find((r: any) => r.id !== exceptId) }

  /** 模型或作者在当前讨论/推演中提出；只有作者明确保留（或作者自己创建并保留）才成为本书可查对象。 */
  proposeDimension(workId: string, input: { name: string; meaning?: string; appliesTo?: string[]; validTime?: string; unknownPolicy?: string; source?: 'model' | 'author' | 'inference'; author?: string; sourceRefs?: any[]; retain?: boolean; messageId?: string }): any {
    this.svc.works.requireWork(workId); const name = String(input.name || '').trim(); if (!name) throw new StoryError('EMPTY_NAME', '维度名称不能为空', 400)
    if (this.activeByName(workId, name)) throw new StoryError('DIMENSION_EXISTS', '这本书已有同名维度；请对原维度改名/加立场，或先撤回旧定义', 409)
    const refs = this.validateSources(workId, input.sourceRefs || []); const id = newId('dim'), now = nowIso(); const actor = input.source === 'model' ? 'model' : 'author'; const active = input.retain === true && input.source !== 'model'
    this.store.run('INSERT INTO custom_dimensions(id,work_id,name,meaning,applies_to_json,valid_time,unknown_policy,source,author,version,status,renamed_from_json,source_refs_json,created_at,updated_at,op_id,origin_message_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, name, String(input.meaning || ''), JSON.stringify((input.appliesTo || []).map(String)), String(input.validTime || ''), String(input.unknownPolicy || ''), input.source || 'author', input.author || actor, 1, active ? 'active' : 'proposed', '[]', JSON.stringify(refs), now, now, active ? newId('op_dim') : null, input.messageId || null)
    this.event(id, workId, active ? 'created_by_author' : 'proposed', { name, meaning: input.meaning || '', agentMayInfer: input.source === 'model' }, actor)
    return { ...this.map(this.store.one('SELECT * FROM custom_dimensions WHERE id=?', id)), positions: [] }
  }
  confirmDimension(dimensionId: string, opts: { authorConfirmed: boolean; name?: string; meaning?: string; appliesTo?: string[]; validTime?: string; unknownPolicy?: string }): any {
    if (opts.authorConfirmed !== true) throw new StoryError('AUTHOR_DECISION_REQUIRED', '只有作者明确保留才能把维度定义变成本书可查对象', 403)
    const d = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', dimensionId); if (!d) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404)
    if (d.status === 'active') return this.getDimension(dimensionId)
    if (d.status !== 'proposed') throw new StoryError('DIMENSION_WITHDRAWN', '已撤回的维度不能直接启用；请重新提出', 409)
    const name = opts.name !== undefined ? String(opts.name).trim() : d.name; if (!name) throw new StoryError('EMPTY_NAME', '维度名称不能为空', 400); if (this.activeByName(d.work_id, name, dimensionId)) throw new StoryError('DIMENSION_EXISTS', '已有同名维度', 409)
    const res = this.svc.works.execute({ workId: d.work_id, type: 'dimension_confirm', actor: 'author', source: 'dimension', summary: '作者保留维度「' + name + '」', request: { dimensionId, name, meaning: opts.meaning ?? null, appliesTo: opts.appliesTo ?? null, validTime: opts.validTime ?? null, unknownPolicy: opts.unknownPolicy ?? null } }, (rec: any, opId: string) => {
      rec.update('custom_dimensions', dimensionId, { name, meaning: opts.meaning !== undefined ? String(opts.meaning) : d.meaning, applies_to_json: JSON.stringify(opts.appliesTo ? opts.appliesTo.map(String) : safeJson<any[]>(d.applies_to_json, [])), valid_time: opts.validTime !== undefined ? String(opts.validTime) : d.valid_time, unknown_policy: opts.unknownPolicy !== undefined ? String(opts.unknownPolicy) : d.unknown_policy, status: 'active', author: 'author', updated_at: nowIso(), op_id: opId }, { touch: false }); return { dimensionId }
    })
    this.event(dimensionId, d.work_id, 'retained_by_author', { name, previousStatus: 'proposed' }, 'author', res.opId)
    return this.getDimension(dimensionId)
  }
  renameDimension(dimensionId: string, newName: string, opts: { authorConfirmed?: boolean } = {}): any {
    const d = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', dimensionId); if (!d) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404)
    if (opts.authorConfirmed === false) throw new StoryError('AUTHOR_DECISION_REQUIRED', '模型不能自行给正式维度改名', 403)
    const name = String(newName || '').trim(); if (!name) throw new StoryError('EMPTY_NAME', '新名称不能为空', 400); if (this.activeByName(d.work_id, name, dimensionId)) throw new StoryError('DIMENSION_EXISTS', '已有同名维度', 409)
    if (name === d.name) return this.getDimension(dimensionId)
    const history = safeJson<any[]>(d.renamed_from_json, []); history.push({ oldName: d.name, renamedAt: nowIso() })
    const res = this.svc.works.execute({ workId: d.work_id, type: 'dimension_rename', actor: 'author', source: 'dimension', summary: '维度改名：' + d.name + ' → ' + name, request: { dimensionId, name } }, (rec: any) => { rec.update('custom_dimensions', dimensionId, { name, renamed_from_json: JSON.stringify(history), updated_at: nowIso() }, { touch: false }); return { dimensionId } })
    this.event(dimensionId, d.work_id, 'renamed', { from: d.name, to: name }, 'author', res.opId); return this.getDimension(dimensionId)
  }
  withdrawDimension(dimensionId: string, reason = '作者撤回'): any {
    const d = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', dimensionId); if (!d) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404)
    if (d.status !== 'withdrawn') { const changedPositions = this.store.all("SELECT id FROM dimension_positions WHERE dimension_id=? AND status IN ('active','stale')", dimensionId).map((p: any) => p.id); const res = this.svc.works.execute({ workId: d.work_id, type: 'dimension_withdraw', actor: 'author', source: 'dimension', summary: '作者撤回维度「' + d.name + '」', request: { dimensionId, reason } }, (rec: any, opId: string) => { const now = nowIso(); rec.update('custom_dimensions', dimensionId, { status: 'withdrawn', updated_at: now, op_id: opId }, { touch: false }); for (const pid of changedPositions) rec.update('dimension_positions', pid, { status: 'withdrawn', updated_at: now, op_id: opId }, { touch: false }); return { dimensionId, positionIds: changedPositions } }); this.event(dimensionId, d.work_id, 'withdrawn', { reason, positionIds: changedPositions }, 'author', res.opId) }
    return this.getDimension(dimensionId)
  }
  addPosition(dimensionId: string, input: { subjectId: string; holderId?: string | null; stance: string; valueText: string; sourceRefs?: any[]; actor?: string }): any {
    const d = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', dimensionId); if (!d) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404)
    if (d.status !== 'active') throw new StoryError('DIMENSION_NOT_ACTIVE', '只有作者已保留、本书生效的维度才能登记立场', 409)
    this.svc.world.requireEntity(d.work_id, input.subjectId); if (input.holderId) this.svc.world.requireEntity(d.work_id, input.holderId)
    const valueText = String(input.valueText || '').trim(); if (!valueText) throw new StoryError('BAD_REQUEST', '立场/取值不能为空', 400)
    const refs = this.validateSources(d.work_id, input.sourceRefs || []); const now = nowIso(); const id = newId('dpos')
    const res = this.svc.works.execute({ workId: d.work_id, type: 'dimension_position_add', actor: input.actor || 'author', source: 'dimension', summary: '登记维度「' + d.name + '」的一条立场', request: { dimensionId, subjectId: input.subjectId, holderId: input.holderId ?? null, stance: input.stance || 'supports', valueText, sourceRefs: refs } }, (rec: any, opId: string) => { rec.insert('dimension_positions', { id, dimension_id: dimensionId, work_id: d.work_id, subject_id: input.subjectId, holder_id: input.holderId ?? null, stance: String(input.stance || 'supports'), value_text: valueText, status: 'active', source_refs_json: JSON.stringify(refs), version: 1, created_at: now, updated_at: now, op_id: opId }); return { positionId: id } })
    this.event(dimensionId, d.work_id, 'position_added', { positionId: id, subjectId: input.subjectId, holderId: input.holderId || null, stance: input.stance, valueText, sourceRefs: refs }, input.actor || 'author', res.opId)
    return this.pos(this.store.one('SELECT * FROM dimension_positions WHERE id=?', id))
  }
  listDimensions(workId: string, opts: { includeInactive?: boolean; withPositions?: boolean } = {}): any[] {
    this.svc.works.requireWork(workId); let rows = this.store.all('SELECT * FROM custom_dimensions WHERE work_id=? ORDER BY created_at, rowid', workId); if (!opts.includeInactive) rows = rows.filter((r: any) => r.status === 'active')
    return rows.map((r: any) => { const out = this.map(r); if (opts.withPositions !== false) out.positions = this.store.all('SELECT * FROM dimension_positions WHERE dimension_id=? ORDER BY created_at, rowid', r.id).filter((p: any) => opts.includeInactive || p.status === 'active').map((p: any) => this.pos(p)); return out })
  }
  getDimension(id: string): any { const r = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', id); if (!r) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404); const out = this.map(r); out.positions = this.store.all('SELECT * FROM dimension_positions WHERE dimension_id=? ORDER BY created_at, rowid', id).map((p: any) => this.pos(p)); out.events = this.store.all('SELECT * FROM dimension_events WHERE dimension_id=? ORDER BY created_at, rowid', id).map((e: any) => ({ ...camelRow(e, ['detail']) })); return out }
  /** 按来源重读：依据原句被改掉或删除的立场标 stale，不能继续当作已确认；来源仍逐字成立的部分保持。 */
  recheckDimensionSources(dimensionId: string): any {
    const d = this.store.one('SELECT * FROM custom_dimensions WHERE id=?', dimensionId); if (!d) throw new StoryError('DIMENSION_NOT_FOUND', '维度不存在', 404)
    const positions = this.store.all("SELECT * FROM dimension_positions WHERE dimension_id=? AND status='active'", dimensionId); const invalidated: any[] = []
    const stale: string[] = []
    for (const p of positions) { const refs: any[] = safeJson(p.source_refs_json, []); let ok = true; for (const ref of refs) { const cur = this.store.one('SELECT id,version,text,deleted_at FROM paragraphs WHERE id=? AND work_id=?', ref.paragraphId, d.work_id); if (!cur || cur.deleted_at || !String(cur.text).includes(String(ref.quote || ''))) { ok = false; break } } if (!ok) { invalidated.push(p.id); stale.push(p.id) } }
    if (stale.length) { const res = this.svc.works.execute({ workId: d.work_id, type: 'dimension_recheck', actor: 'system', source: 'source_recheck', summary: '维度「' + d.name + '」按来源重查', request: { dimensionId, stalePositionIds: stale } }, (rec: any, opId: string) => { const now = nowIso(); for (const pid of stale) rec.update('dimension_positions', pid, { status: 'stale', updated_at: now, op_id: opId }, { touch: false }); return { dimensionId, invalidatedPositionIds: stale } }); this.event(dimensionId, d.work_id, 'source_recheck_invalidated', { positionIds: invalidated }, 'system', res.opId) }
    return { dimensionId, checked: positions.length, invalidatedPositionIds: invalidated, dimension: this.getDimension(dimensionId) }
  }
  /** 不同角色/主体对同一维度的相反立场并列保存，不压成唯一真相；可由作者更正/撤回单条立场。 */
  withdrawPosition(positionId: string, reason = '作者撤回立场'): any { const p = this.store.one('SELECT * FROM dimension_positions WHERE id=?', positionId); if (!p) throw new StoryError('POSITION_NOT_FOUND', '立场记录不存在', 404); if (p.status !== 'withdrawn') { const res = this.svc.works.execute({ workId: p.work_id, type: 'dimension_position_withdraw', actor: 'author', source: 'dimension', summary: '作者撤回一条维度立场', request: { positionId, reason } }, (rec: any, opId: string) => { rec.update('dimension_positions', positionId, { status: 'withdrawn', updated_at: nowIso(), op_id: opId }, { touch: false }); return { positionId } }); this.event(p.dimension_id, p.work_id, 'position_withdrawn', { positionId, reason }, 'author', res.opId) } return this.pos(this.store.one('SELECT * FROM dimension_positions WHERE id=?', positionId)) }
}
