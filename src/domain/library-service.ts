import { WorkService, StoryError, camelRow, receiptOf, type OpInput, type OpResult } from './work-service.ts'
import { newId, nowIso, safeJson } from './text.ts'
import * as fs from 'node:fs'

const MATERIAL_KINDS = ['note', 'text', 'md', 'link', 'file', 'image', 'audio']
const VISIBILITIES = ['work', 'pool', 'inbox']
const PREF_KINDS = ['ban_expression', 'prefer_expression', 'example', 'counterexample', 'word_choice', 'before_after', 'style_note']
const PREF_SOURCES = ['author_explicit', 'author_adopted', 'model_suggested', 'inferred']

/** 所有模型入口共用的规则语义：同一份记录在聊天、拟稿、审稿里必须同义，反例不得被当作范文。 */
export function preferenceInstruction(p: any): string {
  const c = String(p.content ?? '').trim()
  const kind = String(p.kind || 'style_note')
  const pair = (p.beforeText || p.before_text || p.afterText || p.after_text) ? '（改前「' + String(p.beforeText ?? p.before_text ?? '') + '」→改后「' + String(p.afterText ?? p.after_text ?? '') + '」）' : ''
  switch (kind) {
    // 禁用/偏爱规则也允许附作者反例/正例与改前/改后；三入口共用本渲染，不能只留规则而丢掉范例。
    case 'ban_expression': return '禁用表达：「' + c + '」——不要在主笔文字中使用或仿写。' + (pair ? '；作者给的改前/反例→改后/正例：' + pair + '（反例不仿写，正例只作方向参考，不必照抄）' : '')
    case 'prefer_expression': return '偏爱表达：「' + c + '」——在合适处优先使用，但不要生硬堆砌。' + (pair ? '；作者给的改前/反例→改后/正例：' + pair + '（反例不仿写，正例只作方向参考，不必照抄）' : '')
    case 'example': return '范例（正向参考其写法，不是要照抄原句）：「' + c + '」'
    case 'counterexample': return '反例（明确不要仿写这种写法）：「' + c + '」'
    case 'word_choice': return '用词选择：「' + c + '」' + pair
    case 'before_after': return '改前改后对照：「' + c + '」' + pair + '——按改后方向处理，不保留改前的问题。'
    case 'style_note': default: return '写作约束：' + c + pair
  }
}

export function renderPreferencesPrompt(prefs: any[]): string {
  const label: Record<string, string> = { global: '所有书明确授权', work: '本书', chapter: '仅指定章', scene: '仅指定场/落点' }
  return prefs.map((p: any) => '- [' + (label[p.scope] || p.scope) + '] ' + preferenceInstruction(p)).join('\n')
}

export class LibraryService {
  readonly store: any
  readonly works: WorkService
  constructor(works: WorkService) { this.works = works; this.store = works.store }

  private mapMaterial(r: any): any {
    if (!r) return r
    const out = camelRow(r, ['data'])
    const referenced = ['file', 'image', 'audio'].includes(r.kind) || !!r.file_path
    out.missingAttachment = !!(referenced && r.file_path && !fs.existsSync(r.file_path))
    out.referenceOnly = referenced
    return out
  }
  private allowedWhere(workId?: string, includeAll = false): { where: string; params: any[] } {
    if (includeAll && !workId) return { where: '1=1', params: [] }
    if (!workId) return { where: "(m.visibility IN ('pool','inbox') OR m.work_id IS NULL)", params: [] }
    // R43.1：只有明确授予当前书的共享（未撤销、未过期、非仅一次性已消费）才增加可见性；不改其他书私有资料。
    return { where: "(m.visibility IN ('pool','inbox') OR (m.visibility='work' AND m.work_id=?) OR m.id IN (SELECT material_id FROM material_shares WHERE target_work_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?)))", params: [workId, workId, nowIso()] }
  }

  addMaterial(input: { workId?: string | null; title?: string; kind?: string; body?: string; sourceUrl?: string; filePath?: string; mime?: string; visibility?: string; origin?: string; data?: Record<string, any>; opId?: string; actor?: string }): any {
    const kind = input.kind || 'note'
    if (!MATERIAL_KINDS.includes(kind)) throw new StoryError('BAD_KIND', '未知资料类型：' + kind, 400)
    if (input.workId) this.works.requireWork(input.workId)
    if (kind === 'link' && !input.sourceUrl?.trim()) throw new StoryError('BAD_REQUEST', '链接资料需要原始 URL', 400)
    if (['file', 'image', 'audio'].includes(kind) && !input.filePath?.trim()) throw new StoryError('BAD_REQUEST', '文件引用需要本地路径', 400)
    let visibility = input.visibility || (input.workId ? 'work' : 'inbox')
    if (!VISIBILITIES.includes(visibility)) throw new StoryError('BAD_VISIBILITY', '未知资料可见范围', 400)
    if (!input.workId && visibility === 'work') visibility = 'inbox'
    if (input.workId && visibility === 'inbox') visibility = 'work'
    if (kind === 'note' && !(input.title || '').trim() && !(input.body || '').trim()) throw new StoryError('BAD_REQUEST', '随手记的标题和正文不能同时为空', 400)
    if ((kind === 'text' || kind === 'md') && !(input.body || '').trim()) throw new StoryError('BAD_REQUEST', '资料正文不能为空', 400)
    const title = (input.title || '').trim() || (kind === 'note' ? '随手记' : input.filePath ? input.filePath.split('/').pop()! : input.sourceUrl || '未命名资料')
    const id = newId('mat'), now = nowIso()
    const actor = input.actor || 'author', origin = input.origin || 'author'
    const op: OpInput = { id: input.opId, workId: input.workId ?? undefined, type: 'add_material', actor, source: origin, summary: '收入资料「' + title + '」', makeRevision: false, request: { workId: input.workId ?? null, title, kind, body: input.body || '', sourceUrl: input.sourceUrl ?? null, filePath: input.filePath ?? null, mime: input.mime ?? null, visibility, origin, data: input.data || {}, actor } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec, opId) => {
      rec.insert('materials', { id, work_id: input.workId ?? null, title, kind, body: input.body || '', source_url: input.sourceUrl ?? null, file_path: input.filePath ?? null, mime: input.mime ?? null, visibility, origin: input.origin || 'author', created_by: input.actor || 'author', created_at: now, updated_at: now, version: 1, archived: 0, data_json: JSON.stringify(input.data || {}) })
      rec.insert('material_versions', { id: newId('mv'), material_id: id, version: 1, title, body: input.body || '', source_url: input.sourceUrl ?? null, file_path: input.filePath ?? null, created_at: now, op_id: opId })
      return { material: this.mapMaterial(this.store.one('SELECT * FROM materials WHERE id=?', id)) }
    })
    return receiptOf(res)
  }

  getMaterial(id: string, version?: number): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', id)
    if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    const out = this.mapMaterial(m)
    out.versions = this.store.all('SELECT * FROM material_versions WHERE material_id=? ORDER BY version DESC', id).map((v: any) => camelRow(v))
    if (version !== undefined) {
      const v = this.store.one('SELECT * FROM material_versions WHERE material_id=? AND version=?', id, version)
      if (!v) throw new StoryError('VERSION_NOT_FOUND', '资料版本不存在', 404)
      out.current = camelRow(v)
    } else out.current = { title: out.title, body: out.body, sourceUrl: out.sourceUrl, filePath: out.filePath, version: out.version }
    return out
  }

  updateMaterial(id: string, fields: { title?: string; body?: string; sourceUrl?: string; filePath?: string; mime?: string; data?: Record<string, any> }, opts: { opId?: string } = {}): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', id); if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    const patch: Record<string, any> = {}
    if (fields.title !== undefined) patch.title = fields.title.trim() || m.title
    if (fields.body !== undefined) patch.body = fields.body
    if (fields.sourceUrl !== undefined) patch.source_url = fields.sourceUrl
    if (fields.filePath !== undefined) patch.file_path = fields.filePath
    if (fields.mime !== undefined) patch.mime = fields.mime
    if (fields.data !== undefined) patch.data_json = JSON.stringify({ ...safeJson(m.data_json, {} as any), ...fields.data })
    if (!Object.keys(patch).length) return { material: this.mapMaterial(m), unchanged: true }
    const newVersion = m.version + 1, now = nowIso()
    const op: OpInput = { id: opts.opId, workId: m.work_id ?? undefined, type: 'update_material', summary: '修订资料「' + (patch.title || m.title) + '」v' + newVersion, makeRevision: false, request: { materialId: id, title: fields.title ?? null, body: fields.body ?? null, sourceUrl: fields.sourceUrl ?? null, filePath: fields.filePath ?? null, mime: fields.mime ?? null, data: fields.data ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec, opId) => {
      rec.update('materials', id, patch, { touch: true })
      const cur = this.store.one('SELECT * FROM materials WHERE id=?', id)
      rec.insert('material_versions', { id: newId('mv'), material_id: id, version: newVersion, title: cur.title, body: cur.body, source_url: cur.source_url, file_path: cur.file_path, created_at: now, op_id: opId })
      return { material: this.mapMaterial(cur), version: newVersion }
    })
    return receiptOf(res)
  }

  setMaterialVisibility(id: string, visibility: string, workId?: string | null, opts: { opId?: string } = {}): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', id); if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    if (!VISIBILITIES.includes(visibility)) throw new StoryError('BAD_VISIBILITY', '未知可见范围', 400)
    if (visibility === 'work' && !(workId ?? m.work_id)) throw new StoryError('BAD_REQUEST', '书内资料需要归属作品', 400)
    const scope = workId ?? m.work_id ?? undefined
    const op: OpInput = { id: opts.opId, workId: scope, type: 'set_material_visibility', summary: visibility === 'pool' ? '允许资料跨书使用' : '调整资料归属', makeRevision: false, request: { materialId: id, visibility, workId: workId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      const patch: Record<string, any> = { visibility }
      if (workId !== undefined) patch.work_id = workId
      if (visibility === 'inbox') patch.work_id = null
      rec.update('materials', id, patch, { touch: true })
      return { material: this.mapMaterial(this.store.one('SELECT * FROM materials WHERE id=?', id)) }
    })
    return receiptOf(res)
  }

  archiveMaterial(id: string, archived = true, opts: { opId?: string } = {}): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', id); if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    const op: OpInput = { id: opts.opId, type: 'archive_material', summary: archived ? '归档资料' : '恢复资料', makeRevision: false, request: { materialId: id, archived: archived === true } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => { rec.update('materials', id, { archived: archived ? 1 : 0 }, { touch: true }); return { materialId: id, archived } })
    return receiptOf(res)
  }

  /** 按当前作品筛选可读资料：本书书内资料 + 明确共享池 + 无归属灵感；其他书的私有资料不出现。 */
  listMaterials(opts: { workId?: string; query?: string; kind?: string; includeArchived?: boolean; includeAll?: boolean; limit?: number } = {}): any[] {
    if (opts.workId) this.works.requireWork(opts.workId)
    const scope = this.allowedWhere(opts.workId, opts.includeAll === true)
    let sql = 'SELECT m.* FROM materials m WHERE ' + scope.where
    const params: any[] = [...scope.params]
    if (!opts.includeArchived) sql += ' AND m.archived=0'
    if (opts.kind) { sql += ' AND m.kind=?'; params.push(opts.kind) }
    sql += ' ORDER BY m.updated_at DESC, m.created_at DESC'
    const q = (opts.query || '').trim()
    let rows = q ? this.store.all(sql.split(' ORDER BY')[0] + " AND (m.title LIKE ? ESCAPE '\\' OR m.body LIKE ? ESCAPE '\\' OR m.source_url LIKE ? ESCAPE '\\' OR m.file_path LIKE ? ESCAPE '\\') ORDER BY m.updated_at DESC", ...params, ...Array(4).fill('%' + q.replace(/[\\%_]/g, (m: string) => '\\' + m) + '%')) : this.store.all(sql, ...params)
    if (opts.limit) rows = rows.slice(0, opts.limit)
    return rows.map((r: any) => this.mapMaterial(r))
  }

  requireAccessible(id: string, workId: string): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', id)
    if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    this.works.requireWork(workId)
    if (m.visibility === 'work' && m.work_id !== workId) {
      const share = this.store.one("SELECT * FROM material_shares WHERE material_id=? AND target_work_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC LIMIT 1", id, workId, nowIso())
      if (!share) throw new StoryError('MATERIAL_FORBIDDEN', '该资料仅属于另一部作品，未获准跨书使用或共享已收回', 403)
    }
    return m
  }
  readMaterialForWork(workId: string, materialId: string, version?: number): any {
    this.requireAccessible(materialId, workId)
    const m = this.store.one('SELECT * FROM materials WHERE id=?', materialId)
    const v = version !== undefined ? this.store.one('SELECT * FROM material_versions WHERE material_id=? AND version=?', materialId, version) : this.store.one('SELECT * FROM material_versions WHERE material_id=? AND version=?', materialId, m.version)
    if (!v) throw new StoryError('VERSION_NOT_FOUND', '资料版本不存在', 404)
    const delivered = { ...this.mapMaterial(m), readVersion: v.version, title: v.title, body: v.body, sourceUrl: v.source_url, filePath: v.file_path }
    // 临时引用只供一次成功读取；之后即使仍持有 materialId 也无权再次取材。独立副本与可撤销共享不受此影响。
    const activeShare = m.visibility === 'work' && m.work_id !== workId ? this.store.one("SELECT * FROM material_shares WHERE material_id=? AND target_work_id=? AND status='active' ORDER BY created_at DESC LIMIT 1", materialId, workId) : null
    if (activeShare?.mode === 'temporary') this.store.run("UPDATE material_shares SET status='consumed', revoked_at=? WHERE id=?", nowIso(), activeShare.id)
    return delivered
  }

  recordUsage(workId: string, materialId: string, input: { quote?: string; paragraphId?: string; paragraphIds?: string[]; note?: string; version?: number; opId?: string; groupId?: string } = {}): any {
    const m = this.requireAccessible(materialId, workId)
    const v = this.store.one('SELECT * FROM material_versions WHERE material_id=? AND version=?', materialId, input.version ?? m.version)
    if (!v) throw new StoryError('VERSION_NOT_FOUND', '资料版本不存在', 404)
    const quote = input.quote ?? v.body.slice(0, 400)
    const loc = { paragraphId: input.paragraphId ?? null, paragraphIds: input.paragraphIds ?? [], note: input.note ?? '' }
    const op: OpInput = { id: input.opId, workId, type: 'cite_material', groupId: input.groupId, summary: '资料引用：' + v.title, makeRevision: false, request: { workId, materialId, version: input.version ?? null, quote, location: loc } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec, opId) => {
      const id = newId('use')
      rec.insert('material_usages', { id, material_id: materialId, material_version: v.version, work_id: workId, location_json: JSON.stringify(loc), quote, created_at: nowIso(), op_id: opId })
      return { usageId: id, materialId, materialVersion: v.version }
    })
    return receiptOf(res)
  }
  /** 引用资料并把它作为独立段落写入指定章节；使用量与操作同一记录，追踪原件版本。 */
  citeIntoParagraph(workId: string, materialId: string, input: { chapterId: string; afterParagraphId?: string; mode?: 'quote' | 'excerpt' | 'full'; version?: number; opId?: string; groupId?: string } = { chapterId: '' }): any {
    const m = this.requireAccessible(materialId, workId)
    // 作者在阅读窗明确选中的历史版本必须按其正文引用并记录该版本，不能静默改用现行版。
    const source = input.version !== undefined && input.version !== null ? this.store.one('SELECT * FROM material_versions WHERE material_id=? AND version=?', materialId, Number(input.version)) : m
    if (!source) throw new StoryError('VERSION_NOT_FOUND', '资料版本不存在', 404)
    const sourceBody = 'body' in source ? source.body : m.body, sourceTitle = source.title
    const text = input.mode === 'full' ? sourceBody : input.mode === 'excerpt' ? sourceBody.slice(0, 120) : '「' + (sourceBody.split('\n')[0] || sourceTitle).slice(0, 300) + '」'
    // 段落与引用记录共用稳定撤销组：一次引用是同一作者动作，反向撤销同时移除两者；重试沿用opId不重复插段/记使用。
    const base = input.opId || newId('cite'), groupId = input.groupId || base
    const p = this.works.addParagraph(workId, input.chapterId, { text, afterParagraphId: input.afterParagraphId, origin: 'material_reference', opId: base + '_paragraph', groupId })
    const usage = this.recordUsage(workId, materialId, { paragraphId: p.paragraphId, quote: text, note: input.version !== undefined && input.version !== null ? '引用入稿（历史版本 v' + input.version + '）' : '引用入稿', version: input.version !== undefined && input.version !== null ? Number(input.version) : undefined, opId: base + '_usage', groupId })
    return { paragraphId: p.paragraphId, version: p.version, usageId: usage.usageId, materialVersion: usage.materialVersion, opId: p.opId, usageOpId: usage.opId, groupId, requestOpId: base }
  }
  listUsages(workId: string): any[] {
    const rows = this.store.all('SELECT u.*, v.title AS version_title, v.body AS version_body, m.title AS material_title, m.visibility AS material_visibility, m.work_id AS material_work_id FROM material_usages u JOIN materials m ON m.id=u.material_id JOIN material_versions v ON v.material_id=u.material_id AND v.version=u.material_version WHERE u.work_id=? ORDER BY u.created_at DESC', workId)
    return rows.map((r: any) => ({ ...camelRow(r, ['location']), versionTitle: r.version_title, versionBody: r.version_body, materialTitle: r.material_title, location: safeJson(r.location_json, {}) }))
  }

  // ───────────────────────── 收藏与个人风格 ─────────────────────────
  addFavorite(workId: string, input: { text: string; sourceCandidateId?: string; sourceParagraphId?: string; note?: string; opId?: string }): any {
    this.works.requireWork(workId)
    if (!input.text?.trim()) throw new StoryError('BAD_REQUEST', '收藏文字不能为空', 400)
    const id = newId('fav'); const now = nowIso()
    const op: OpInput = { id: input.opId, workId, type: 'add_favorite', actor: 'author', source: 'author_explicit', summary: '收藏好句', makeRevision: false, request: { workId, text: input.text, sourceCandidateId: input.sourceCandidateId ?? null, sourceParagraphId: input.sourceParagraphId ?? null, note: input.note ?? '' } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => {
      rec.insert('favorites', { id, work_id: workId, text: input.text, source_candidate_id: input.sourceCandidateId ?? null, source_paragraph_id: input.sourceParagraphId ?? null, note: input.note ?? '', created_at: now, deleted_at: null, op_id: rec.opId })
      return { favoriteId: id }
    })
    return receiptOf(res)
  }
  listFavorites(workId: string, includeDeleted = false): any[] {
    return this.store.all('SELECT * FROM favorites WHERE work_id=?' + (includeDeleted ? '' : ' AND deleted_at IS NULL') + ' ORDER BY created_at DESC', workId).map((r: any) => camelRow(r))
  }
  removeFavorite(workId: string, favoriteId: string, opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'remove_favorite', summary: '取消收藏', makeRevision: false, request: { workId, favoriteId } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const f = this.store.one('SELECT * FROM favorites WHERE id=? AND work_id=? AND deleted_at IS NULL', favoriteId, workId); if (!f) throw new StoryError('NOT_FOUND', '收藏不存在', 404)
    const res = this.works.execute(op, rec => { rec.update('favorites', favoriteId, { deleted_at: nowIso() }); return { favoriteId, removed: true } })
    return receiptOf(res)
  }

  /** 只由作者明确设定/确认的观察写入正式偏好；从采纳、驳回或试写本身绝不自动学习。 */
  rememberPreference(workId: string | null, input: { kind?: string; content: string; beforeText?: string; afterText?: string; scope?: 'work' | 'global' | 'scene' | 'chapter'; source?: string; opId?: string; chapterId?: string; paragraphId?: string; priority?: number; expiresAt?: string; overridesId?: string; sourceMessageId?: string; reason?: string }): any {
    const scope = input.scope === 'global' ? 'global' : input.scope === 'chapter' ? 'chapter' : input.scope === 'scene' ? 'scene' : 'work'
    if (scope !== 'global') { if (!workId) throw new StoryError('BAD_REQUEST', '书内偏好需要当前作品', 400); this.works.requireWork(workId) }
    const kind = input.kind || 'ban_expression'
    if (!PREF_KINDS.includes(kind)) throw new StoryError('BAD_KIND', '未知偏好类型', 400)
    if (!input.content?.trim()) throw new StoryError('BAD_REQUEST', '偏好内容不能为空', 400)
    const source = input.source || 'author_explicit'
    if (!['author_explicit', 'author_confirmed_observation'].includes(source)) throw new StoryError('FORBIDDEN_SOURCE', '长期偏好只能由作者明确设定或确认观察', 403)
    let chapterId = input.chapterId || null, paragraphId = input.paragraphId || null
    if (scope === 'chapter') { if (!chapterId) throw new StoryError('BAD_REQUEST', '本章范围需要章 ID', 400); if (!this.store.one('SELECT id FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)) throw new StoryError('CHAPTER_NOT_FOUND', '偏好所属章节不存在', 404) }
    if (scope === 'scene') { if (!paragraphId) throw new StoryError('BAD_REQUEST', '仅本场范围需要落点段落 ID', 400); const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '偏好落点段落不存在', 404); chapterId = chapterId || p.chapter_id }
    if (chapterId && !this.store.one('SELECT id FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)) throw new StoryError('CHAPTER_NOT_FOUND', '偏好作用章节不存在', 404)
    if (input.overridesId && !this.store.one('SELECT id FROM preferences WHERE id=? AND (work_id=? OR scope=\'global\')', input.overridesId, workId)) throw new StoryError('PREFERENCE_NOT_FOUND', '被限定的原偏好不存在', 404)
    const id = newId('pref'); const now = nowIso()
    // 全局偏好只保存抽象规则，不携带或复制任何书内私稿例句/改前改后文本。
    const safeBefore = scope === 'global' ? '' : (input.beforeText ?? ''), safeAfter = scope === 'global' ? '' : (input.afterText ?? '')
    const op: OpInput = { id: input.opId, workId: scope === 'global' ? undefined : workId!, requestWorkId: scope === 'global' ? undefined : workId!, type: 'remember_preference', actor: 'author', source, summary: (scope === 'global' ? '记住全局' : scope === 'work' ? '记住本书' : scope === 'chapter' ? '记住仅本章' : '记住仅本场') + '：' + input.content.trim().slice(0, 30), makeRevision: false, request: { workId: scope === 'global' ? null : workId, scope, kind, content: input.content.trim(), beforeText: safeBefore, afterText: safeAfter, source, chapterId, paragraphId, priority: Number(input.priority) || 0, expiresAt: input.expiresAt ?? null, overridesId: input.overridesId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, (rec) => {
      rec.insert('preferences', { id, work_id: scope === 'global' ? null : workId, scope, kind, content: input.content.trim(), before_text: safeBefore, after_text: safeAfter, source, active: 1, created_at: now, updated_at: now, forgotten_at: null, op_id: rec.opId, source_message_id: input.sourceMessageId ?? null, priority: Number(input.priority) || 0, chapter_id: chapterId, paragraph_id: paragraphId, reason: input.reason ?? '', quarantined: 0, superseded_by: null, expires_at: input.expiresAt ?? null, overrides_id: input.overridesId ?? null })
      return { preferenceId: id, preference: camelRow(this.store.one('SELECT * FROM preferences WHERE id=?', id)) }
    })
    return receiptOf(res)
  }
  /** 按当前用途与场次返回生效规则：隔离待核旧全局项，过期/范围不符不投放，后续更具体规则可替代旧写法。 */
  effectivePreferences(workId: string | null, context: { chapterId?: string | null; paragraphId?: string | null; now?: string } = {}): any[] {
    const rows = workId
      ? this.store.all('SELECT rowid AS _seq, * FROM preferences WHERE active=1 AND quarantined=0 AND (scope=\'global\' OR work_id=?)', workId)
      : this.store.all("SELECT rowid AS _seq, * FROM preferences WHERE active=1 AND quarantined=0 AND scope='global'")
    const now = context.now || nowIso()
    const activeRuleIds = new Set(rows.map((r: any) => r.id))
    const applicable = rows.filter((r: any) => {
      // 一次章/场例外只是覆盖仍有效的旧规则；旧规则被作者遗忘或本书整体改法后，它的从属例外不得反过来压住后来的本书新规则。
      if (r.overrides_id && !activeRuleIds.has(r.overrides_id)) return false
      if (r.expires_at && String(r.expires_at) <= now) return false
      if (r.scope === 'global' || r.scope === 'work') return true
      if (r.scope === 'chapter') return !!context.chapterId && r.chapter_id === context.chapterId
      if (r.scope === 'scene') return !!context.paragraphId && r.paragraph_id === context.paragraphId
      return false
    })
    const rank: Record<string, number> = { global: 0, work: 1, chapter: 2, scene: 3 }
    const sorted = applicable.slice().sort((a: any, b: any) => (rank[a.scope] ?? 0) - (rank[b.scope] ?? 0) || (Number(a.priority) || 0) - (Number(b.priority) || 0) || String(a.created_at).localeCompare(String(b.created_at)) || Number(a._seq ?? 0) - Number(b._seq ?? 0) || String(a.id).localeCompare(String(b.id)))
    const overridden = new Set(sorted.filter((r: any) => r.overrides_id).map((r: any) => r.overrides_id))
    const chosen: any[] = []
    for (const r of sorted) {
      if (overridden.has(r.id)) continue
      if (r.kind === 'style_note') { for (let i = chosen.length - 1; i >= 0; i--) if (chosen[i].kind === 'style_note' && !chosen[i].overrides_id) { chosen.splice(i, 1); break } }
      if (r.kind === 'ban_expression' || r.kind === 'prefer_expression') { for (let i = chosen.length - 1; i >= 0; i--) if ((chosen[i].kind === 'ban_expression' || chosen[i].kind === 'prefer_expression') && String(chosen[i].content).trim() === String(r.content).trim()) { chosen.splice(i, 1); break } }
      chosen.push(r)
    }
    return chosen.map((r: any) => { const out = camelRow(r); delete out._seq; return out })
  }
  /** 兼容既有调用：不带用途时只返回本书/全局生效的规则，不把仅某章/某场例外扩散出去。 */
  activePreferences(workId: string | null): any[] {
    return this.effectivePreferences(workId).filter((p: any) => p.scope === 'global' || p.scope === 'work')
  }
  listPreferences(workId: string | null, opts: { includeInactive?: boolean } = {}): any[] {
    const inc = opts.includeInactive ? '' : ' AND active=1'
    if (!workId) return this.store.all("SELECT * FROM preferences WHERE scope='global'" + inc + ' ORDER BY created_at').map((r: any) => camelRow(r))
    return this.store.all("SELECT * FROM preferences WHERE (scope='global' OR work_id=?)" + inc + ' ORDER BY created_at', workId).map((r: any) => camelRow(r))
  }
  private assertPreferenceAccess(p: any, expectedWorkId?: string | null) { if (expectedWorkId === undefined) return; if (p.work_id === null) return; if (p.work_id !== expectedWorkId) throw new StoryError('PREFERENCE_WORK_MISMATCH', '该偏好属于另一部作品，不能从当前作品修改', 409) }
  forgetPreference(preferenceId: string, opts: { opId?: string; expectedWorkId?: string | null } = {}): any {
    const pre = this.store.one('SELECT * FROM preferences WHERE id=?', preferenceId); if (!pre) throw new StoryError('NOT_FOUND', '偏好不存在', 404)
    this.assertPreferenceAccess(pre, opts.expectedWorkId)
    const op: OpInput = { id: opts.opId, workId: pre.work_id ?? undefined, type: 'forget_preference', actor: 'author', summary: '忘记偏好：' + pre.content.slice(0, 24), makeRevision: false, request: { preferenceId } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const p = pre
    const res = this.works.execute(op, rec => {
      if (p.active) rec.update('preferences', preferenceId, { active: 0, forgotten_at: nowIso(), updated_at: nowIso() }, { touch: false })
      return { preferenceId, forgotten: true }
    })
    return receiptOf(res)
  }
  updatePreference(preferenceId: string, input: { content?: string; active?: boolean; quarantined?: boolean; scope?: string }, opts: { opId?: string; expectedWorkId?: string | null } = {}): any {
    const p = this.store.one('SELECT * FROM preferences WHERE id=?', preferenceId); if (!p) throw new StoryError('NOT_FOUND', '偏好不存在', 404)
    this.assertPreferenceAccess(p, opts.expectedWorkId)
    const patch: Record<string, any> = {}
    if (input.content !== undefined) { if (!input.content.trim()) throw new StoryError('BAD_REQUEST', '偏好内容不能为空', 400); patch.content = input.content.trim() }
    if (input.active !== undefined) { patch.active = input.active ? 1 : 0; patch.forgotten_at = input.active ? null : nowIso() }
    if (input.quarantined !== undefined) patch.quarantined = input.quarantined ? 1 : 0
    // 范围不能在 PATCH 中原地升级/漂移：书内规则改成全局必须另建并取得明确跨书授权；旧规则只可确认、停用、恢复或改文字。
    if (input.scope !== undefined) { if (!['work', 'global', 'chapter', 'scene'].includes(input.scope)) throw new StoryError('BAD_SCOPE', '未知偏好范围', 400); if (input.scope !== p.scope) throw new StoryError('PREFERENCE_SCOPE_IMMUTABLE', '不能原地修改偏好作用域；如需改变范围，请新建明确范围的规则并停用旧规则', 409); patch.scope = input.scope }
    patch.updated_at = nowIso()
    const op: OpInput = { id: opts.opId, workId: p.work_id ?? undefined, type: 'update_preference', actor: 'author', summary: '修改/恢复偏好', makeRevision: false, request: { preferenceId, content: input.content ?? null, active: input.active ?? null, quarantined: input.quarantined ?? null, scope: input.scope ?? null, expectedWorkId: opts.expectedWorkId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.works.execute(op, rec => { rec.update('preferences', preferenceId, patch, { touch: false }); return { preference: camelRow(this.store.one('SELECT * FROM preferences WHERE id=?', preferenceId)) } })
    return receiptOf(res)
  }

  /** 恢复备份后对隔离的旧全局项作明确作者决定：confirm 才解除隔离并生效；reject 停用且保留隔离，不投放；操作留审计可回读。 */
  resolveRestoredPreference(preferenceId: string, decision: 'confirm' | 'reject', opts: { opId?: string; expectedWorkId?: string | null } = {}): any {
    const p = this.store.one('SELECT * FROM preferences WHERE id=?', preferenceId); if (!p) throw new StoryError('NOT_FOUND', '偏好不存在', 404)
    this.assertPreferenceAccess(p, opts.expectedWorkId)
    if (decision !== 'confirm' && decision !== 'reject') throw new StoryError('BAD_RESTORE_DECISION', '恢复偏好只支持确认保留或拒绝恢复', 400)
    const now = nowIso()
    const op: OpInput = { id: opts.opId, workId: p.work_id ?? undefined, type: 'resolve_restored_preference', actor: 'author', summary: decision === 'confirm' ? '作者确认恢复后的旧全局偏好并允许投放' : '作者拒绝恢复后的旧全局偏好，继续隔离停用', makeRevision: false, request: { preferenceId, decision, quarantined: decision === 'reject', active: decision === 'confirm', expectedWorkId: opts.expectedWorkId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return receiptOf(replay)
    if (!p.quarantined || !p.active) throw new StoryError('NOT_RESTORED_PENDING', '这条偏好不是活跃的恢复后待核项；已拒绝的须先明确恢复为待核，才能再次作决定', 409)
    const res = this.works.execute(op, rec => { rec.update('preferences', preferenceId, { active: decision === 'confirm' ? 1 : 0, quarantined: decision === 'reject' ? 1 : 0, forgotten_at: decision === 'reject' ? now : null, updated_at: now }, { touch: false }); return { preference: camelRow(this.store.one('SELECT * FROM preferences WHERE id=?', preferenceId)), decision } })
    return receiptOf(res)
  }

  // ───────────────────────── 从修改经验形成待确认观察（E1） ─────────────────────────
  private normalizeObservationEvidence(workId: string, raw: any): any {
    if (!raw || typeof raw !== 'object') throw new StoryError('EVIDENCE_REQUIRED', '观察必须给出来源证据', 400)
    const out: any = { ...raw }
    if (raw.operationId) {
      const op = this.store.one('SELECT * FROM operations WHERE id=? AND work_id=?', raw.operationId, workId); if (!op) throw new StoryError('EVIDENCE_NOT_FOUND', '证据指向的操作不存在于当前作品：' + raw.operationId, 404)
      out.operationId = op.id; out.operationType = op.type; out.operationSummary = op.summary; out.revisionId = out.revisionId || op.revision_id || null
      const changes = safeJson<any[]>(op.changes_json, []); const pChange = changes.find((c: any) => c.table === 'paragraphs' && c.kind === 'update' && (!raw.paragraphId || c.id === raw.paragraphId))
      if (pChange) { out.paragraphId = out.paragraphId || pChange.id; if (out.beforeText === undefined) out.beforeText = pChange.before?.text ?? null; if (out.afterText === undefined) out.afterText = pChange.after?.text ?? null }
    }
    if (out.revisionId) { const rev = this.store.one('SELECT * FROM revisions WHERE id=? AND work_id=?', out.revisionId, workId); if (!rev) throw new StoryError('EVIDENCE_NOT_FOUND', '证据指向的修订不存在：' + out.revisionId, 404); out.revisionNumber = rev.number }
    if (out.paragraphId) { const para = this.store.one('SELECT id,version FROM paragraphs WHERE id=? AND work_id=?', out.paragraphId, workId); if (!para) throw new StoryError('EVIDENCE_NOT_FOUND', '证据指向的段落不存在：' + out.paragraphId, 404); out.paragraphVersion = para.version }
    if (!out.operationId && !out.revisionId && out.beforeText === undefined && out.afterText === undefined) throw new StoryError('EVIDENCE_REQUIRED', '观察证据需至少可追溯到操作、修订或具体改前改后文本', 400)
    return out
  }
  private mapObservation(r: any): any { return { ...camelRow(r, []), evidence: safeJson(r.evidence_json, []), counterexamples: safeJson(r.counterexamples_json, []) } }

  createObservation(workId: string, input: { kind?: string; content: string; beforeText?: string; afterText?: string; evidence: any[]; counterexamples?: any[]; source?: string }): any {
    this.works.requireWork(workId)
    const kind = input.kind || 'style_note'; if (!PREF_KINDS.includes(kind)) throw new StoryError('BAD_KIND', '未知观察类型', 400)
    const content = String(input.content || '').trim(); if (!content) throw new StoryError('BAD_REQUEST', '观察内容不能为空', 400)
    if (!Array.isArray(input.evidence) || !input.evidence.length) throw new StoryError('EVIDENCE_REQUIRED', '观察至少需要一条具体来源证据', 400)
    const evidence = input.evidence.map((e: any) => this.normalizeObservationEvidence(workId, e)); const counterexamples = (input.counterexamples || []).map((e: any) => this.normalizeObservationEvidence(workId, e))
    const existing = this.store.one('SELECT * FROM preference_observations WHERE work_id=? AND kind=? AND content=? ORDER BY created_at DESC LIMIT 1', workId, kind, content)
    if (existing) {
      // 已驳回的内容不反复打扰；相同证据的待确认项复用同一来源记录。
      if (existing.status === 'rejected') return { observation: this.mapObservation(existing), suppressed: true, reused: true, alreadyDecided: true }
      if (existing.status === 'pending') return { observation: this.mapObservation(existing), suppressed: false, reused: true }
    }
    const id = newId('obs'), now = nowIso()
    this.store.run('INSERT INTO preference_observations(id,work_id,kind,content,before_text,after_text,evidence_json,counterexamples_json,status,decision,suppressed,confirmed_preference_id,source,created_at,updated_at,decided_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, kind, content, input.beforeText ?? '', input.afterText ?? '', JSON.stringify(evidence), JSON.stringify(counterexamples), 'pending', null, 0, null, input.source || 'version_diff', now, now, null)
    return { observation: this.mapObservation(this.store.one('SELECT * FROM preference_observations WHERE id=?', id)), suppressed: false, reused: false }
  }
  listObservations(workId: string, opts: { includeDecided?: boolean } = {}): any[] {
    this.works.requireWork(workId)
    const rows = opts.includeDecided ? this.store.all('SELECT * FROM preference_observations WHERE work_id=? ORDER BY created_at DESC', workId) : this.store.all("SELECT * FROM preference_observations WHERE work_id=? AND status='pending' AND suppressed=0 ORDER BY created_at DESC", workId)
    return rows.map((r: any) => this.mapObservation(r))
  }
  decideObservation(observationId: string, decision: 'work' | 'scene' | 'once' | 'reject', opts: { opId?: string; anchorParagraphId?: string; messageId?: string; note?: string } = {}): any {
    const obs: any = this.store.one('SELECT * FROM preference_observations WHERE id=?', observationId); if (!obs) throw new StoryError('OBSERVATION_NOT_FOUND', '观察记录不存在', 404)
    const choice = decision === 'once' ? 'scene' : decision; if (!['work', 'scene', 'reject'].includes(choice)) throw new StoryError('BAD_DECISION', '请选择本书照做、只在这场或不必再提', 400)
    if (obs.status !== 'pending') return { observation: this.mapObservation(obs), preference: obs.confirmed_preference_id ? camelRow(this.store.one('SELECT * FROM preferences WHERE id=?', obs.confirmed_preference_id)) : null, alreadyDecided: true, suppressed: !!obs.suppressed }
    return this.store.transaction(() => {
      const now = nowIso(); let pref: any = null
      if (choice !== 'reject') {
        const evidence = safeJson<any[]>(obs.evidence_json, []); const anchor = opts.anchorParagraphId || evidence.find((e: any) => e.paragraphId)?.paragraphId
        pref = this.rememberPreference(obs.work_id, { kind: obs.kind, content: obs.content, beforeText: obs.before_text || '', afterText: obs.after_text || '', scope: choice === 'work' ? 'work' : 'scene', paragraphId: choice === 'scene' ? String(anchor || '') : undefined, source: 'author_confirmed_observation', sourceMessageId: opts.messageId, reason: '作者确认观察 ' + obs.id + (opts.note ? '：' + opts.note : ''), opId: opts.opId ? opts.opId + '_pref' : undefined })
      }
      this.store.run('UPDATE preference_observations SET status=?, decision=?, suppressed=?, confirmed_preference_id=?, updated_at=?, decided_at=? WHERE id=? AND status=\'pending\'', choice === 'reject' ? 'rejected' : 'confirmed', choice, choice === 'reject' ? 1 : 0, pref?.preferenceId ?? null, now, now, observationId)
      const updated: any = this.store.one('SELECT * FROM preference_observations WHERE id=?', observationId)
      return { observation: this.mapObservation(updated), preference: pref ? { ...(pref.preference || {}), preferenceId: pref.preferenceId, opId: pref.opId, revisionId: pref.revisionId, revisionNumber: pref.revisionNumber, status: pref.status } : null, alreadyDecided: false, suppressed: choice === 'reject' }
    })
  }
}
