import { StoryError, camelRow } from './work-service.ts'
import { newId, nowIso, safeJson, validateSpan } from './text.ts'

export class PresenceService {
  constructor(readonly store: any, readonly works: any) {}
  private map(r: any) { if (!r) return null; return { ...camelRow(r, ['recentOperations', 'compare']), recentOperationIds: safeJson(r.recent_operation_ids_json, []), recentOperations: undefined, compare: safeJson(r.compare_json, {}), selection: safeJson(r.selection_json, null) } }
  setPresence(conversationId: string, input: { workId?: string; paragraphId?: string | null; selection?: any; recentOperationIds?: string[]; compare?: any; note?: string }): any {
    const conv = this.store.one('SELECT * FROM conversations WHERE id=?', conversationId); if (!conv) throw new StoryError('CONVERSATION_NOT_FOUND', '会话不存在', 404)
    const workId = input.workId || conv.work_id || null; if (!workId) throw new StoryError('BAD_REQUEST', '现场需要绑定当前作品', 400)
    this.works.requireWork(workId)
    if (conv.work_id && conv.work_id !== workId) throw new StoryError('CONVERSATION_SCOPE_MISMATCH', '不能在另一部作品的会话绑定当前书现场', 409)
    const existing = this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId)
    // 仅更新对照/撤销等线索时，继承同一本书里已绑定的当前段；会话 id 不是段落 id。换书或显式传 paragraphId/selection 才重新绑定。
    const inheritedPid = existing && existing.work_id === workId ? existing.paragraph_id : null
    let paragraphId = input.paragraphId !== undefined ? input.paragraphId : (input.selection?.paragraphId || inheritedPid || null)
    let selection: any = null
    if (paragraphId) { const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '现场段落不存在于当前书', 404) }
    if (input.selection) {
      const pid = input.selection.paragraphId || paragraphId
      if (!pid) throw new StoryError('BAD_REQUEST', '选区需要段落', 400)
      const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', pid, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '选区段落不属于当前书', 404)
      validateSpan(p.text, Number(input.selection.start), Number(input.selection.end))
      const actual = p.text.slice(input.selection.start, input.selection.end)
      if (input.selection.text !== undefined && input.selection.text !== actual) throw new StoryError('SELECTION_STALE', '选区文字与当前段落不一致，未保存旧现场', 409)
      selection = { paragraphId: pid, start: Number(input.selection.start), end: Number(input.selection.end), text: actual, paragraphVersion: p.version }
      paragraphId = pid
    }
    const current = existing
    // 换段落时不能把旧选区挂到新段落；明确清空或替换才可以。
    if (current && !input.selection && input.paragraphId !== undefined && input.paragraphId !== current.paragraph_id) selection = null
    if (current && !input.selection && input.paragraphId === undefined) selection = safeJson(current.selection_json, null)
    const recent = Array.isArray(input.recentOperationIds) ? input.recentOperationIds.map(String).slice(-8) : safeJson(current?.recent_operation_ids_json, [])
    const compare = input.compare !== undefined ? input.compare : safeJson(current?.compare_json, {})
    const version = (Number(current?.version) || 0) + 1; const now = nowIso()
    const note = input.note !== undefined ? String(input.note) : String(existing?.note || '')
    this.store.run('INSERT INTO author_presence(conversation_id,work_id,paragraph_id,selection_json,recent_operation_ids_json,compare_json,note,version,bound_at,updated_at,cleared_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET work_id=excluded.work_id,paragraph_id=excluded.paragraph_id,selection_json=excluded.selection_json,recent_operation_ids_json=excluded.recent_operation_ids_json,compare_json=excluded.compare_json,note=excluded.note,version=excluded.version,bound_at=excluded.bound_at,updated_at=excluded.updated_at,cleared_at=NULL', conversationId, workId, paragraphId, selection ? JSON.stringify(selection) : null, JSON.stringify(recent), JSON.stringify(compare || {}), note, version, now, now)
    return this.map(this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId))
  }
  getPresence(conversationId: string): any { return this.map(this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId)) }
  clearPresence(conversationId: string, reason = '作者清除'): any {
    const row = this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId)
    if (row) this.store.run("UPDATE author_presence SET work_id=NULL,paragraph_id=NULL,selection_json=NULL,recent_operation_ids_json='[]',compare_json='{}',note=?,version=version+1,updated_at=?,cleared_at=? WHERE conversation_id=?", reason, nowIso(), nowIso(), conversationId)
    return this.getPresence(conversationId)
  }
  /** 作者实际编辑/撤销后只更新已有现场的操作提示；浏览、滚动、停留不会调用本方法。 */
  noteOperation(workId: string, conversationId: string | null | undefined, opId: string): any {
    const rows = conversationId ? [this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId)].filter(Boolean) : this.store.all("SELECT * FROM author_presence WHERE work_id=? AND cleared_at IS NULL", workId)
    for (const r of rows as any[]) { const ids: string[] = safeJson(r.recent_operation_ids_json, []); if (!ids.includes(opId)) ids.push(opId); this.store.run('UPDATE author_presence SET recent_operation_ids_json=?, updated_at=? WHERE conversation_id=?', JSON.stringify(ids.slice(-8)), nowIso(), r.conversation_id) }
    return { updated: rows.length }
  }
  /** 冻结给当前轮模型的现场：只对当前书有效，已撤销引用/变更版本标记 stale，不构成改稿授权。 */
  presenceForModel(conversationId: string | null | undefined, workId: string | null): any {
    if (!conversationId || !workId) return null
    const r = this.store.one('SELECT * FROM author_presence WHERE conversation_id=?', conversationId); if (!r || !r.work_id) return null
    if (r.work_id !== workId) return { expired: true, reason: '现场属于另一部作品；旧引用不指向当前书' }
    const p = r.paragraph_id ? this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', r.paragraph_id, workId) : null
    const selection: any = safeJson(r.selection_json, null); let selectionState: any = null
    if (selection) { const sp = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', selection.paragraphId, workId); const valid = !!sp && sp.text.slice(selection.start, selection.end) === selection.text && Number(selection.paragraphVersion) === Number(sp.version); selectionState = { ...selection, valid, ...(valid ? {} : { stale: true, currentVersion: sp?.version ?? null, currentParagraphId: sp?.id ?? null }) } }
    const recentOps = safeJson<any[]>(r.recent_operation_ids_json, []).map((id: string) => this.store.one('SELECT id,type,summary,status,work_id,created_at FROM operations WHERE id=? AND work_id=?', id, workId)).filter(Boolean).map((o: any) => ({ opId: o.id, type: o.type, summary: o.summary, status: o.status, createdAt: o.created_at }))
    return { workId, paragraphId: p?.id || null, currentParagraph: p ? { paragraphId: p.id, version: p.version, text: p.text } : null, selection: selectionState, recentOperations: recentOps, compare: safeJson(r.compare_json, {}), note: r.note || '', updatedAt: r.updated_at, authorization: 'not-a-write-grant' }
  }
}

export class MandateService {
  constructor(readonly store: any, readonly works: any, readonly world: any, readonly explore: any) {}
  private map(row: any) { if (!row) return null; return { ...camelRow(row, ['reserved', 'allowedScopes', 'budget', 'used', 'checkpoint']), reserved: safeJson<any[]>(row.reserved_json, []), allowedScopes: safeJson<any[]>(row.allowed_scopes_json, []), budget: safeJson<any>(row.budget_json, {}), used: safeJson<any>(row.used_json, {}), checkpoint: safeJson<any>(row.checkpoint_json, {}) } }
  private event(id: string, kind: string, detail: any = {}, actor = 'system') { const now = nowIso(); const eid = newId('mev'); this.store.run('INSERT INTO mandate_events(id,mandate_id,kind,actor,detail_json,created_at) VALUES(?,?,?,?,?,?)', eid, id, kind, actor, JSON.stringify(detail || {}), now); this.store.run('UPDATE mandates SET updated_at=? WHERE id=?', now, id); return { eventId: eid, kind, detail, createdAt: now } }
  create(workId: string, input: { conversationId?: string; runId?: string; originMessageId?: string; authorText?: string; deliverable: string; reserved?: string[]; allowedScopes?: string[]; budget?: any }): any {
    this.works.requireWork(workId); const deliverable = String(input.deliverable || '').trim(); if (!deliverable) throw new StoryError('BAD_REQUEST', '托付需要说明约定交付物', 400)
    const id = newId('mand'), now = nowIso(), w = this.works.requireWork(workId); const base = w.head_revision_id ?? null
    const allowed = Array.isArray(input.allowedScopes) && input.allowedScopes.length ? input.allowedScopes.map(String) : ['structure', 'candidate']; const budget = { maxVersions: Number(input.budget?.maxVersions) > 0 ? Number(input.budget.maxVersions) : 3, maxBatches: Number(input.budget?.maxBatches) > 0 ? Number(input.budget.maxBatches) : (Number(input.budget?.maxVersions) > 0 ? Number(input.budget.maxVersions) : 3), maxModelCalls: Number(input.budget?.maxModelCalls) > 0 ? Number(input.budget.maxModelCalls) : 48, ...(input.budget || {}) }
    this.store.transaction(() => { this.store.run('INSERT INTO mandates(id,work_id,conversation_id,run_id,origin_message_id,author_text,deliverable,reserved_json,allowed_scopes_json,budget_json,used_json,status,base_revision_id,last_revision_id,checkpoint_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, input.conversationId ?? null, input.runId ?? null, input.originMessageId ?? null, String(input.authorText || ''), deliverable, JSON.stringify((input.reserved || []).map(String)), JSON.stringify(allowed), JSON.stringify(budget), JSON.stringify({ versions: 0, batches: 0 }), 'active', base, base, JSON.stringify({ lastRevisionId: base }), now, now); this.event(id, 'created', { deliverable, reserved: input.reserved || [], allowedScopes: allowed, budget }, 'author') })
    return this.get(id)
  }
  get(id: string): any { const r = this.store.one('SELECT * FROM mandates WHERE id=?', id); if (!r) throw new StoryError('MANDATE_NOT_FOUND', '托付记录不存在', 404); const out = this.map(r); out.events = this.listEvents(id); out.remaining = this.remaining(id); return out }
  list(workId: string): any[] { this.works.requireWork(workId); return this.store.all('SELECT * FROM mandates WHERE work_id=? ORDER BY created_at DESC', workId).map((r: any) => ({ ...this.map(r), remaining: this.remaining(r.id), events: this.listEvents(r.id).slice(-8) })) }
  listEvents(id: string): any[] { return this.store.all('SELECT * FROM mandate_events WHERE mandate_id=? ORDER BY created_at, rowid', id).map((e: any) => ({ ...camelRow(e, ['detail']) })) }
  private update(id: string, fields: Record<string, any>) { const row = this.store.one('SELECT * FROM mandates WHERE id=?', id); if (!row) throw new StoryError('MANDATE_NOT_FOUND', '托付记录不存在', 404); const sets: string[] = []; const vals: any[] = []; for (const [k, v] of Object.entries(fields)) { sets.push(k + '=?'); vals.push(v); } if (!sets.length) return; vals.push(id); this.store.run('UPDATE mandates SET ' + sets.join(',') + ' WHERE id=?', ...vals) }
  private remaining(id: string): any { const row = this.store.one('SELECT * FROM mandates WHERE id=?', id); const m = this.map(row); const batches = this.batchesFor(id); const calls = batches.length ? this.store.one('SELECT COUNT(*) AS n FROM llm_calls WHERE batch_id IN (' + batches.map(() => '?').join(',') + ')', ...batches.map((b: any) => b.id))?.n || 0 : 0; return { versions: Math.max(0, Number(m.budget.maxVersions || 0) - Number(m.used.versions || 0)), batches: Math.max(0, Number(m.budget.maxBatches || 1) - Number(m.used.batches || 0)), modelCalls: Math.max(0, Number(m.budget.maxModelCalls || 0) - Number(calls)), usedModelCalls: Number(calls) } }
  batchesFor(id: string): any[] { return this.store.all("SELECT * FROM batches WHERE work_id=(SELECT work_id FROM mandates WHERE id=?) AND meta_json LIKE ? ORDER BY created_at", id, '%"mandateId":"' + id + '"%') }
  assertCanAllocate(id: string, req: { versions: number; scope: string; category?: string }): any {
    const m = this.get(id); if (m.status !== 'active') throw new StoryError('MANDATE_NOT_ACTIVE', '这份托付当前不在可继续状态（' + m.status + '）；未派发新工作', 409, { status: m.status })
    const cat = req.category || (req.scope === 'paragraph' || req.scope === 'scene' || req.scope === 'chapter' ? 'candidate' : 'candidate')
    if (!m.allowedScopes.includes(cat) && !(cat === 'candidate' && m.allowedScopes.includes('draft'))) throw new StoryError('MANDATE_SCOPE_DENIED', '本次范围超出原托付允许的 ' + m.allowedScopes.join('/'), 403)
    const versions = Number(req.versions); if (!Number.isInteger(versions) || versions < 1 || versions > 3) throw new StoryError('BAD_VERSIONS', '一次只能委托 1–3 版', 400)
    const rem = m.remaining; if (versions > rem.versions || rem.batches < 1 || rem.modelCalls <= 0) { if (rem.versions <= 0 || rem.batches < 1 || rem.modelCalls <= 0) this.exhaust(id, rem); throw new StoryError('MANDATE_BUDGET_EXHAUSTED', '原托付的版本或额度已用尽，未追加计费派发；已交成果和断点保留给作者', 409, { remaining: rem, mandateId: id }) }
    return m
  }
  private exhaust(id: string, remaining: any): void { const cur = this.store.one('SELECT status FROM mandates WHERE id=?', id); if (cur && cur.status === 'active') { this.update(id, { status: 'exhausted', finished_at: nowIso() }); this.event(id, 'budget_exhausted', { remaining }, 'system') } }
  /** 每一条真实模型调用（候选及挂在该候选上的自动阅读）在发出前同步检查并占用同一额度；不先执行再事后记账。 */
  assertModelCallAllowed(batchId: string | null | undefined, purpose = '', candidateId: string | null | undefined = null): void {
    if (!batchId) return
    const row = this.store.one("SELECT json_extract(meta_json,'$.mandateId') AS mandateId FROM batches WHERE id=?", batchId); const id = row?.mandateId; if (!id) return
    const m = this.get(id)
    // 作者改了某处目标后，整份托付等待交还；但同一托付里尚未改到的其他候选可以继续完成。
    // 仅按书或批次拦截会误伤这些已在途的独立版本；按候选自身冻结目标逐项放行，不改任何预算。
    if (m.status === 'handback') {
      if (!this.handbackCallAllowed(m, batchId, candidateId)) throw new StoryError('MANDATE_NOT_ACTIVE', '原托付正在等待作者交还，且本次调用关联作者已改的目标；未发出新模型调用，已交成果和断点保留', 409, { status: m.status, mandateId: id, purpose })
    } else if (m.status !== 'active') throw new StoryError('MANDATE_NOT_ACTIVE', '原托付当前为 ' + m.status + '，未发出新模型调用；已交成果和断点保留', 409, { status: m.status, mandateId: id })
    const rem = m.remaining; if (rem.modelCalls <= 0) { this.exhaust(id, rem); throw new StoryError('MANDATE_BUDGET_EXHAUSTED', '原托付模型调用额度已用尽（' + rem.usedModelCalls + '/' + m.budget.maxModelCalls + '），已停止后续调用，未超发', 409, { remaining: rem, mandateId: id }) }
  }
  private handbackCallAllowed(m: any, batchId: string, candidateId: string | null | undefined): boolean {
    const protectedParagraphId = m?.checkpoint?.handover?.paragraphId || null; if (!protectedParagraphId) return false
    const allowed = (c: any) => { if (!c || ['cancelled', 'discarded'].includes(c.status)) return false; const plan: any = safeJson(c.target_json, {}); return !(Array.isArray(plan.targets) ? plan.targets : []).some((t: any) => t.paragraphId === protectedParagraphId) }
    if (candidateId) return allowed(this.store.one('SELECT id,status,target_json FROM candidates WHERE id=? AND batch_id=?', candidateId, batchId))
    const rows = this.store.all('SELECT id,status,target_json FROM candidates WHERE batch_id=?', batchId) as any[]
    return rows.some(c => allowed(c))
  }
  private recordBatch(id: string, batch: any): void { const m = this.store.one('SELECT * FROM mandates WHERE id=?', id); const used: any = safeJson(m.used_json, {}); used.versions = Number(used.versions || 0) + Number(batch.versions || 0); used.batches = Number(used.batches || 0) + 1; used.lastBatchId = batch.id; this.update(id, { used_json: JSON.stringify(used), checkpoint_json: JSON.stringify({ ...safeJson<any>(m.checkpoint_json, {}), lastBatchId: batch.id, lastBatchAt: nowIso() }) }); this.event(id, 'batch_started', { batchId: batch.id, versions: batch.versions, scope: batch.scope }, 'agent') }
  /** 在托付范围内派发真实后台候选；UI 离开不影响宿主内异步执行，批次仍受同一作品/版本/保留项约束。 */
  createDelegatedBatch(id: string, input: { scope?: string; versions?: number; instruction: string; directions?: string[]; targetChapterId?: string; targetParagraphId?: string; targetParagraphIds?: string[]; mode?: string; category?: string; extraMeta?: Record<string, any> }): any {
    const m = this.assertCanAllocate(id, { versions: Number(input.versions || 1), scope: input.scope || 'direction', category: input.category })
    const r = this.explore.createBatch({ workId: m.workId, conversationId: m.conversationId, userMessageId: m.originMessageId, runId: m.runId, scope: input.scope || 'direction', versions: Number(input.versions || 1), instruction: String(input.instruction || ''), ...(input.directions?.length ? { directions: input.directions.map(String) } : {}), targetChapterId: input.targetChapterId, targetParagraphId: input.targetParagraphId, ...(input.targetParagraphIds?.length ? { targetParagraphIds: input.targetParagraphIds } : {}), mode: input.mode, extraMeta: { mandateId: id, reserved: m.reserved, deliverable: m.deliverable, ...(input.extraMeta || {}) } })
    const meta = { ...(r.batch.meta || {}), mandateId: id, reserved: m.reserved, deliverable: m.deliverable, ...(input.extraMeta || {}) }
    this.store.run('UPDATE batches SET meta_json=? WHERE id=?', JSON.stringify(meta), r.batch.id); this.recordBatch(id, r.batch)
    return { mandate: this.get(id), batch: this.explore.batchView(r.batch.id), deduped: r.deduped }
  }
  pause(id: string, reason = '作者暂停'): any { const m = this.get(id); if (m.status !== 'active') return m; this.update(id, { status: 'paused' }); this.cancelOpenBatches(id, reason); this.event(id, 'paused', { reason }, 'author'); return this.get(id) }
  resume(id: string): any { const m = this.get(id); if (m.status !== 'paused') throw new StoryError('MANDATE_NOT_PAUSED', '只有明确暂停的托付才能由作者恢复', 409, { status: m.status }); this.update(id, { status: 'active' }); this.event(id, 'resumed', {}, 'author'); return this.get(id) }
  cancel(id: string, reason = '作者取消'): any { const m = this.get(id); if (['cancelled', 'exhausted'].includes(m.status)) return m; this.update(id, { status: 'cancelled', finished_at: nowIso() }); this.cancelOpenBatches(id, reason); this.event(id, 'cancelled', { reason }, 'author'); return this.get(id) }
  private cancelOpenBatches(id: string, reason: string): string[] { const cancelled: string[] = []; for (const b of this.batchesFor(id)) { const cur = this.explore.batchView(b.id); if (['queued', 'running', 'partial'].includes(cur.status) && cur.candidates.some((c: any) => ['queued', 'running'].includes(c.status))) { this.explore.cancelBatch(b.id, reason); cancelled.push(b.id) } } return cancelled }
  private candidatesForMandate(mandateId: string): any[] { const out: any[] = []; for (const b of this.batchesFor(mandateId)) out.push(...this.store.all('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx', b.id)); return out }
  private targetIds(candidate: any): string[] { const plan: any = safeJson(candidate.target_json, {}); return (Array.isArray(plan.targets) ? plan.targets : []).map((t: any) => String(t.paragraphId || t.id || '')).filter(Boolean) }
  /** 证明候选在生成时确实带入了这段远处文字：显式目标、冻结上下文里的邻段/近期原文，或真实只读工具回传。无法证明的不猜依赖，保留供比较。 */
  private evidenceReasonsFor(candidate: any, paragraphId: string): string[] {
    const plan: any = safeJson(candidate.target_json, {}); const targets: any[] = Array.isArray(plan.targets) ? plan.targets : []; const reasons: string[] = []
    if (targets.some((t: any) => t.paragraphId === paragraphId)) return reasons
    for (const t of targets) {
      const siblings = this.store.all('SELECT id,text FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', t.chapterId) as any[]
      const i = siblings.findIndex((p: any) => p.id === t.paragraphId)
      if (i > 0 && siblings[i - 1].id === paragraphId) reasons.push('候选目标段的上一段参考')
      if (i >= 0 && siblings[i + 1]?.id === paragraphId) reasons.push('候选目标段的下一段参考')
    }
    if (!targets.length && plan.anchorChapterId) {
      const chapters = this.store.all('SELECT id FROM chapters WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', candidate.work_id) as any[]
      const ci = chapters.findIndex((c: any) => c.id === plan.anchorChapterId)
      if (ci >= 0) {
        const siblings = this.store.all('SELECT id,text FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', plan.anchorChapterId) as any[]
        const recent = siblings.slice(-(plan.scope === 'direction' ? 4 : 8)).filter((p: any) => String(p.text || '').trim())
        if (recent.some((p: any) => p.id === paragraphId)) reasons.push('候选落点章节的近期原文')
        if (ci > 0 && recent.length < 2) { const prev = this.store.all('SELECT id,text FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', chapters[ci - 1].id) as any[]; if (prev.filter((p: any) => String(p.text || '').trim()).slice(-3).some((p: any) => p.id === paragraphId)) reasons.push('候选上一章的结尾参考') }
      }
    }
    const toolRows = this.store.all('SELECT name,args_json,result_json FROM tool_calls WHERE candidate_id=? AND read_only=1 AND is_error=0', candidate.id) as any[]
    for (const t of toolRows) if (String(t.args_json || '').includes(paragraphId) || String(t.result_json || '').includes(paragraphId)) reasons.push('真实只读调用 ' + t.name + ' 返回此段')
    return [...new Set(reasons)]
  }
  private annotateCandidate(candidateId: string, impact: any): void {
    const row = this.store.one('SELECT meta_json FROM candidates WHERE id=?', candidateId); if (!row) return
    const meta: any = safeJson(row.meta_json, {}); const list: any[] = Array.isArray(meta.authorImpacts) ? meta.authorImpacts : []; list.push(impact); meta.authorImpacts = list.slice(-20)
    this.store.run('UPDATE candidates SET meta_json=? WHERE id=?', JSON.stringify(meta), candidateId)
  }
  /** 作者接手实际修改：先落作者文本；受影响在途候选失效，其他未改工作保留不重跑。 */
  authorTakeover(mandateId: string | null, input: { paragraphId: string; text: string; expectedVersion?: number; note?: string }): any {
    const m = mandateId ? this.get(mandateId) : null; const workId = m?.workId; if (m && !['active', 'handback', 'needs_attention'].includes(m.status)) throw new StoryError('MANDATE_NOT_ACTIVE', '托付已暂停/取消，不能按其继续写入', 409)
    let wid = workId; if (!wid) { const p = this.store.one('SELECT work_id FROM paragraphs WHERE id=? AND deleted_at IS NULL', input.paragraphId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '段落不存在', 404); wid = p.work_id }
    const saved = this.works.saveParagraph(wid, input.paragraphId, String(input.text ?? ''), { expectedVersion: input.expectedVersion, actor: 'author', source: 'author_takeover', summary: '作者接手修改' })
    if (!saved.opId) return { saved, unchanged: true, mandate: m }
    const hooked = this.noteAuthorSaved(wid, input.paragraphId, saved, String(input.note || '作者接手'), { via: 'author_takeover' })
    const own = hooked.handovers.find((x: any) => x.mandateId === mandateId) || hooked.handovers[0] || null
    return { saved, handoverId: own?.handoverId || null, cancelledCandidateIds: hooked.cancelledCandidateIds, mandate: mandateId ? this.get(mandateId) : null, affected: hooked.affected }
  }
  /** 正常编辑器/界面保存：只影响真实依赖该段的托付与候选。
   * 直接改到候选的冻结目标 → 仅取消该托付里写这一处的在途稿，同批其余候选可完成，托付等待作者交还；
   * 只改到远处已带入的依据 → 标出受影响候选并保留可局部复读，不把整份托付误转为等待交还。
   */
  noteAuthorSaved(workId: string, paragraphId: string, saved: any, note = '作者在正常界面亲手改稿', opts: { via?: string } = {}): any {
    if (!saved?.opId) return { updated: 0, cancelledCandidateIds: [], handovers: [], affected: [] }
    const rawRows = this.store.all("SELECT * FROM mandates WHERE work_id=? AND status IN ('active','handback')", workId) as any[]
    const now = nowIso(); const handovers: any[] = []; const cancelledCandidateIds: string[] = []; const affected: any[] = []
    for (const raw of rawRows) {
      const m = this.map(raw); const candidates = this.candidatesForMandate(m.id)
      const direct = candidates.filter((c: any) => ['queued', 'running', 'done', 'adopted', 'partially_adopted'].includes(c.status) && this.targetIds(c).includes(paragraphId))
      const directIds = new Set(direct.map((c: any) => c.id))
      const evidence: { candidate: any; reasons: string[] }[] = []
      for (const c of candidates) { if (directIds.has(c.id) || !['queued', 'running', 'done', 'adopted', 'partially_adopted'].includes(c.status)) continue; const reasons = this.evidenceReasonsFor(c, paragraphId); if (reasons.length) evidence.push({ candidate: c, reasons }) }
      if (!direct.length && !evidence.length) continue
      const impactId = newId('mimp'); const via = opts.via || 'author_editor_save'
      if (direct.length) {
        const cancelled: string[] = []
        for (const c of direct.filter((x: any) => ['queued', 'running'].includes(x.status))) { try { this.explore.cancelCandidate(c.id, '作者已改到该候选的写作目标，旧稿只留比较'); cancelled.push(c.id) } catch {} }
        cancelledCandidateIds.push(...cancelled)
        const staleIds = direct.map((c: any) => c.id)
        const hid = newId('hand'); this.store.run('INSERT INTO handovers(id,mandate_id,work_id,paragraph_id,previous_version,new_version,author_text,protected_text,created_at,op_id) VALUES(?,?,?,?,?,?,?,?,?,?)', hid, m.id, workId, paragraphId, Math.max(0, Number(saved.version || 1) - 1), Number(saved.version || 1), String(saved.text ?? ''), String(saved.text ?? ''), now, saved.opId)
        const impact = { id: impactId, kind: 'target_edited', paragraphId, opId: saved.opId, version: saved.version, at: now, via, directCandidateIds: direct.map((c: any) => c.id), cancelledCandidateIds: cancelled, staleCandidateIds: staleIds, evidenceCandidateIds: evidence.map(x => x.candidate.id), evidenceReasons: evidence.map(x => ({ candidateId: x.candidate.id, reasons: x.reasons })), localRereadAvailable: evidence.length > 0, adoptionCheckRequired: true }
        const cp = { ...m.checkpoint, handover: { handoverId: hid, paragraphId, protectedVersion: saved.version, protectedText: saved.text, protectedAt: now, sourceOpId: saved.opId, via, lastAuthorOpId: saved.opId }, impacts: [...(Array.isArray(m.checkpoint.impacts) ? m.checkpoint.impacts : []), impact].slice(-50) }
        this.update(m.id, { status: 'handback', checkpoint_json: JSON.stringify(cp), last_revision_id: saved.revisionId || m.lastRevisionId })
        for (const c of direct) this.annotateCandidate(c.id, { id: impactId, mandateId: m.id, kind: cancelled.includes(c.id) ? 'target_edited_cancelled' : 'target_edited', paragraphId, opId: saved.opId, version: saved.version, at: now, via, stale: true, forComparison: true, adoptionCheckRequired: true, note: '作者已改到本候选的写作目标；旧稿保留供比较，不能无核对写入。' })
        for (const e of evidence) this.annotateCandidate(e.candidate.id, { id: impactId, mandateId: m.id, kind: 'evidence_changed', paragraphId, opId: saved.opId, version: saved.version, at: now, via, evidenceMayBeStale: true, forComparison: ['done', 'adopted', 'partially_adopted'].includes(e.candidate.status), adoptionCheckRequired: true, localRereadAvailable: true, reasons: e.reasons })
        this.event(m.id, 'author_took_over', { handoverId: hid, paragraphId, version: saved.version, sourceOpId: saved.opId, cancelledCandidateIds: cancelled, staleCandidateIds: staleIds, evidenceCandidateIds: impact.evidenceCandidateIds, via }, 'author')
        handovers.push({ mandateId: m.id, handoverId: hid, directCandidateIds: impact.directCandidateIds, cancelledCandidateIds: cancelled })
        affected.push({ mandateId: m.id, kind: 'target_edited', handoverId: hid, directCandidateIds: impact.directCandidateIds, cancelledCandidateIds: cancelled, evidenceCandidateIds: impact.evidenceCandidateIds })
      } else {
        const impact = { id: impactId, kind: 'evidence_changed', paragraphId, opId: saved.opId, version: saved.version, at: now, via, directCandidateIds: [], cancelledCandidateIds: [], staleCandidateIds: [], evidenceCandidateIds: evidence.map(x => x.candidate.id), evidenceReasons: evidence.map(x => ({ candidateId: x.candidate.id, reasons: x.reasons })), localRereadAvailable: true, adoptionCheckRequired: true }
        const cp = { ...m.checkpoint, impacts: [...(Array.isArray(m.checkpoint.impacts) ? m.checkpoint.impacts : []), impact].slice(-50) }
        this.update(m.id, { checkpoint_json: JSON.stringify(cp) })
        for (const e of evidence) this.annotateCandidate(e.candidate.id, { id: impactId, mandateId: m.id, kind: 'evidence_changed', paragraphId, opId: saved.opId, version: saved.version, at: now, via, evidenceMayBeStale: true, forComparison: ['done', 'adopted', 'partially_adopted'].includes(e.candidate.status), adoptionCheckRequired: true, localRereadAvailable: true, reasons: e.reasons })
        this.event(m.id, 'author_evidence_changed', { paragraphId, version: saved.version, sourceOpId: saved.opId, evidenceCandidateIds: impact.evidenceCandidateIds, evidenceReasons: impact.evidenceReasons, localRereadAvailable: true }, 'author')
        affected.push({ mandateId: m.id, kind: 'evidence_changed', evidenceCandidateIds: impact.evidenceCandidateIds, localRereadAvailable: true })
      }
    }
    return { updated: affected.length, handovers, cancelledCandidateIds: [...new Set(cancelledCandidateIds)], affected }
  }
  /** 作者说完“后面接着写”后的交还：只恢复可继续资格，不自动重跑任何未改或已取消工作。 */
  returnToModel(mandateId: string, note = '作者交还'): any {
    const m = this.get(mandateId); if (m.status !== 'handback') throw new StoryError('MANDATE_NOT_RETURNED', '当前没有等待交还的作者接管', 409, { status: m.status })
    const cp = { ...m.checkpoint, handover: { ...(m.checkpoint.handover || {}), returnedAt: nowIso(), returnNote: note } }; this.update(mandateId, { status: 'active', checkpoint_json: JSON.stringify(cp) }); this.event(mandateId, 'returned_to_model', { note, protected: m.checkpoint.handover || null, cancelledCandidates: m.checkpoint.cancelledCandidateIds || [] }, 'author')
    const batches = this.batchesFor(mandateId); const eligible: any[] = []; for (const b of batches) { const view = this.explore.batchView(b.id); for (const c of view.candidates) if (['done', 'adopted', 'partially_adopted'].includes(c.status)) eligible.push({ candidateId: c.id, batchId: b.id, idx: c.idx, status: c.status }) }
    const lastImpact = [...(Array.isArray(m.checkpoint.impacts) ? m.checkpoint.impacts : [])].reverse().find((x: any) => x.paragraphId === m.checkpoint.handover?.paragraphId) || null
    return { mandate: this.get(mandateId), continuation: { protectedParagraphId: m.checkpoint.handover?.paragraphId || null, protectedText: m.checkpoint.handover?.protectedText || null, protectedVersion: m.checkpoint.handover?.protectedVersion || null, sourceOpId: m.checkpoint.handover?.sourceOpId || null, reuseCandidates: eligible, affectedCandidates: lastImpact?.staleCandidateIds || [], evidenceAffectedCandidates: lastImpact?.evidenceCandidateIds || [], rerunAutomatically: false } }
  }
  /** 作者明确说“照这句接着写”后，一次性交还原托付并以最新的实改文字派发一版；不新建预算、不重发旧调用。 */
  continueAfterHandback(mandateId: string, input: { instruction?: string; versions?: number; note?: string } = {}): any {
    const m = this.get(mandateId); if (m.status !== 'handback') throw new StoryError('MANDATE_NOT_HANDBACK', '当前没有等待按作者新句继续的托付', 409, { status: m.status })
    const handover = m.checkpoint?.handover; if (!handover?.paragraphId) throw new StoryError('MANDATE_NOT_HANDBACK', '找不到作者最后一次实改的落点', 409, { status: m.status })
    const returned = this.returnToModel(mandateId, input.note || '作者明确说照这句接着写')
    const original = String(m.authorText || m.deliverable || '').trim()
    const instruction = String(input.instruction || '').trim() || ('照作者最后一次实改后的这句接着写，只续写这一处候选，保留作者新句，不恢复旧稿、不自动改正文。' + (original ? '原委托：' + original : ''))
    const dispatched = this.createDelegatedBatch(mandateId, { scope: 'paragraph', versions: Number(input.versions) || 1, instruction, targetParagraphId: handover.paragraphId, mode: 'continue', extraMeta: { continuedFromHandoverId: handover.handoverId, continuedFromOpId: handover.sourceOpId } })
    return { ...dispatched, returned, continuation: returned.continuation }
  }
  /** 只改到远处依据后的可选局部复读：作者明确发起时才派发，沿用原托付与剩余预算，只重读最新原文后收束受影响的一版。 */
  localRereadAfterAuthorEdit(mandateId: string, opts: { candidateId?: string; instruction?: string } = {}): any {
    const m = this.get(mandateId); if (m.status !== 'active') throw new StoryError('MANDATE_NOT_ACTIVE', '原托付当前为 ' + m.status + '，未发起局部复读', 409, { status: m.status })
    const impacts = (Array.isArray(m.checkpoint.impacts) ? m.checkpoint.impacts : []).filter((x: any) => x.kind === 'evidence_changed' && x.evidenceCandidateIds?.length).reverse()
    if (!impacts.length) throw new StoryError('NO_EVIDENCE_IMPACT', '没有已标出的远处依据变化可供局部复读', 409)
    const impact = opts.candidateId ? impacts.find((x: any) => x.evidenceCandidateIds.includes(opts.candidateId)) : impacts[0]
    if (!impact) throw new StoryError('IMPACT_CANDIDATE_NOT_FOUND', '该候选不在已标出的受影响范围，未额外派发', 409)
    const sourceId = opts.candidateId || impact.evidenceCandidateIds[impact.evidenceCandidateIds.length - 1]
    const src = this.store.one('SELECT * FROM candidates WHERE id=? AND work_id=?', sourceId, m.workId); if (!src) throw new StoryError('CANDIDATE_NOT_FOUND', '受影响的旧候选不存在', 404)
    const batch = this.store.one('SELECT * FROM batches WHERE id=?', src.batch_id); const plan: any = safeJson(src.target_json, {}); const targets: any[] = Array.isArray(plan.targets) ? plan.targets : []
    const instruction = String(opts.instruction || '').trim() || ('作者刚改了远处原文（段落 ' + impact.paragraphId + '，现为版本 ' + impact.version + '）。只局部复读受影响的旧候选所需的最新原文与依据，再按原委托独立收束一版；不重跑未受影响的版本，不沿用已被改掉的旧句。原委托：' + String(batch?.instruction || ''))
    const input: any = { scope: batch?.scope || plan.scope || 'direction', versions: 1, instruction, ...(batch?.scope === 'chapter' && plan.rewrite ? { mode: 'rewrite' } : {}), extraMeta: { rereadOfCandidateId: sourceId, sourceImpactId: impact.id } }
    if (targets.length) { if (targets.length === 1) input.targetParagraphId = targets[0].paragraphId; else input.targetParagraphIds = targets.map((t: any) => t.paragraphId) } else if (plan.anchorChapterId) input.targetChapterId = plan.anchorChapterId
    return this.createDelegatedBatch(mandateId, input)
  }
  /** 启动对账：绝不在重启后自动重发未知调用；把含在途批次的 active 托管标为待处理。 */
  reconcileAfterRestart(): any[] {
    const active = this.store.all("SELECT * FROM mandates WHERE status='active'").map((r: any) => this.map(r)); const affected: any[] = []
    for (const m of active) { const bs = this.batchesFor(m.id).map((b: any) => this.explore.batchView(b.id)); if (bs.some((b: any) => ['unknown', 'running', 'queued'].includes(b.status))) { this.update(m.id, { status: 'needs_attention' }); this.event(m.id, 'interrupted_needs_attention', { batches: bs.map((b: any) => ({ id: b.id, status: b.status })) }); affected.push(this.get(m.id)) } }
    return affected
  }
}