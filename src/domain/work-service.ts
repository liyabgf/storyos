import { StoryStore, StorageError } from './store.ts'
import {
  newId, nowIso, sha256, shortHash, normalizeNewlines, applyNewline, validateSpan, TextError, safeJson,
  countCjkWords, countCharacters, snippet, parseManuscript, renderManuscript, decodeManuscript, threeWayMerge, lineDiff, splitSentences,
  alignForward, type ParsedChapter,
} from './text.ts'

export class StoryError extends Error {
  code: string; status: number; details?: any
  constructor(code: string, message: string, status = 400, details?: any) { super(message); this.code = code; this.status = status; this.details = details }
}

/** 可被统一撤销引擎逐字段还原的表。不含日志、运行索引、pending_sync、messages 等派生或追加记录。 */
const UNDOABLE = new Set(['works', 'chapters', 'paragraphs', 'entities', 'relations', 'claims', 'claim_evidence', 'preferences', 'materials', 'material_versions', 'favorites', 'material_usages', 'candidates', 'reviews', 'graph_positions', 'batch_meta', 'custom_dimensions', 'dimension_positions'])
const VERSIONED = new Set(['works', 'chapters', 'paragraphs', 'entities', 'relations', 'claims', 'preferences', 'materials', 'candidates', 'reviews', 'custom_dimensions', 'dimension_positions'])

export function camelKey(k: string): string { return k.replace(/_([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase()) }
export function camelRow<T extends Record<string, any> = any>(row: any, jsonFields: string[] = []): T {
  if (!row) return row
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(row)) {
    if (k.endsWith('_json') && jsonFields.includes(k.slice(0, -5))) continue
    out[camelKey(k)] = v
  }
  for (const f of jsonFields) {
    if (f + '_json' in row) out[camelKey(f)] = safeJson(row[f + '_json'], f === 'data' || f === 'settings' || f === 'meta' || f === 'target' || f === 'base' || f === 'usage' || f === 'tokens' ? {} : [])
  }
  return out as T
}
function pick(row: Record<string, any>, fields: string[]) { const o: Record<string, any> = {}; for (const f of fields) o[f] = row[f] ?? null; return o }
function eq(a: any, b: any): boolean { return a === b || (a === undefined && b === undefined) }

export interface Change { table: string; id: string; kind: 'insert' | 'update' | 'delete'; before?: Record<string, any> | null; after?: Record<string, any> | null }
export interface OpResult<T = any> { opId: string; revisionId?: string; revisionNumber?: number; result: T; deduped?: boolean; opSeq?: number; status?: string; groupId?: string }

/** 将请求参数稳定序列化后再计算指纹；对象键顺序不影响同一提交的核对。 */
function canonicalRequest(value: any): any {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalRequest)
  const out: Record<string, any> = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalRequest(value[key])
  }
  return out
}

/** 操作回执去重的唯一依据：原作品/范围、分支、动作及原始请求参数。仅模型自报或相同结果文字不参与。 */
export function operationFingerprint(input: Pick<OpInput, 'type' | 'workId' | 'branchId' | 'request' | 'requestWorkId'>): string {
  if (!input.request || typeof input.request !== 'object') return ''
  const scope = Object.prototype.hasOwnProperty.call(input, 'requestWorkId') ? input.requestWorkId : (input.workId ?? null)
  return sha256(JSON.stringify(canonicalRequest({ scheme: 'storyos.operation.v1', action: input.type, workId: scope ?? null, branchId: input.branchId || 'main', request: input.request })))
}

/** 所有公开写入的统一回执视图：成功、重放都返回同一修订与状态，不把结果藏在另一本书里。 */
export function receiptOf<T>(res: OpResult<T>): any {
  const base = res.result && typeof res.result === 'object' && !Array.isArray(res.result) ? res.result as Record<string, any> : { value: res.result }
  const out: Record<string, any> = { ...base, opId: res.opId, revisionId: res.revisionId, revisionNumber: res.revisionNumber, status: res.status || 'applied' }
  if (res.deduped === true) out.deduped = true
  if (res.groupId) out.groupId = res.groupId
  return out
}

export class OpRecorder {
  readonly changes: Change[] = []
  constructor(private svc: WorkService, readonly opId: string, readonly workId?: string) {}
  private isUndoable(table: string) { return UNDOABLE.has(table) }
  insert(table: string, row: Record<string, any>): void {
    const cols = Object.keys(row)
    this.svc.store.run('INSERT INTO ' + table + ' (' + cols.join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')', ...cols.map(c => normSql(row[c])))
    if (this.isUndoable(table)) this.changes.push({ table, id: String(row.id), kind: 'insert', before: null, after: { ...row } })
  }
  update(table: string, id: string, fields: Record<string, any>, options: { bumpVersion?: boolean; touch?: boolean } = {}): Record<string, any> {
    const before = this.svc.store.one('SELECT * FROM ' + table + ' WHERE id=?', id)
    if (!before) throw new StoryError('NOT_FOUND', '对象不存在：' + table + '/' + id, 404)
    const changedKeys: string[] = []
    const beforeSub: Record<string, any> = {}, afterSub: Record<string, any> = {}
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue
      if (!eq(before[k], v)) { changedKeys.push(k); beforeSub[k] = before[k] ?? null; afterSub[k] = v }
    }
    const bump = options.bumpVersion !== false && VERSIONED.has(table) && typeof before.version === 'number'
    if (bump) { afterSub.version = before.version + 1 }
    else if (Object.keys(afterSub).length) afterSub.version = before.version
    const sets: string[] = [], vals: any[] = []
    for (const k of changedKeys) { sets.push(k + '=?'); vals.push(normSql(fields[k])) }
    if (bump) { sets.push('version=?'); vals.push(before.version + 1) }
    if (options.touch === true && 'updated_at' in before && changedKeys.length) { sets.push('updated_at=?'); vals.push(nowIso()) }
    if (!sets.length) return before
    vals.push(id)
    this.svc.store.run('UPDATE ' + table + ' SET ' + sets.join(',') + ' WHERE id=?', ...vals)
    if (this.isUndoable(table) && changedKeys.length) this.changes.push({ table, id, kind: 'update', before: beforeSub, after: afterSub })
    return this.svc.store.one('SELECT * FROM ' + table + ' WHERE id=?', id)!
  }
  /** 从记录中移除某个字段变更（用于不进入撤销的标记字段）。 */
  excludeField(table: string, id: string, field: string): void {
    const c = [...this.changes].reverse().find(x => x.table === table && x.id === id && x.kind === 'update')
    if (c && c.before && c.after) { delete c.before[field]; delete c.after[field]; if (!Object.keys(c.after).length) this.changes.splice(this.changes.indexOf(c), 1) }
  }
  remove(table: string, id: string): void {
    const before = this.svc.store.one('SELECT * FROM ' + table + ' WHERE id=?', id)
    if (!before) return
    this.svc.store.run('DELETE FROM ' + table + ' WHERE id=?', id)
    if (this.isUndoable(table)) this.changes.push({ table, id, kind: 'delete', before: { ...before }, after: null })
  }
  /** 记录不撤销的变更（例如派生任务、消息），不进入 changes。 */
  updateSide(table: string, id: string, fields: Record<string, any>): void {
    const sets: string[] = [], vals: any[] = []
    for (const [k, v] of Object.entries(fields)) { if (v === undefined) continue; sets.push(k + '=?'); vals.push(normSql(v)) }
    if (!sets.length) return
    vals.push(id)
    this.svc.store.run('UPDATE ' + table + ' SET ' + sets.join(',') + ' WHERE id=?', ...vals)
  }
}
function normSql(v: any): any {
  if (v === undefined) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v !== null && typeof v === 'object') return JSON.stringify(v)
  return v
}

export interface OpInput {
  id?: string; workId?: string; branchId?: string; type: string; actor?: string; source?: string; summary?: string;
  targetMessageId?: string; undoOf?: string; redoOf?: string; makeRevision?: boolean;
  /** 同一作者动作/运行内多个写入共用的撤销组标识。 */
  groupId?: string;
  /** 原始请求的稳定参数（作品、目标、正文、范围等）；有 id 的提交必须提供。 */
  request?: Record<string, any>;
  /** 仅用于新建作品/导入：重试时 workId 会本地生成，归属范围按原始空作用域核对。 */
  requestWorkId?: string | null
}

export class WorkService {
  readonly store: StoryStore
  /** 由世界服务注入的段落证据协调器（同一事务内调用） */
  evidenceReconciler?: (rec: OpRecorder, paragraphId: string, newText: string | null, opId: string, workId: string) => void

  constructor(store: StoryStore) { this.store = store }

  /** 回读既有操作；只对同一作品/范围、分支、动作和原始请求的重复提交去重。 */
  replayExisting<T = any>(input: OpInput): OpResult<T> | undefined {
    if (!input.id) return undefined
    const existing = this.store.one('SELECT * FROM operations WHERE id=?', input.id)
    if (!existing) return undefined
    const expected = operationFingerprint(input)
    if (!expected || !existing.request_fingerprint || existing.request_fingerprint !== expected) {
      throw new StoryError('OP_ID_CONFLICT', '该操作编号已用于另一项提交或旧版记录，已拒绝重放；原作品未再次修改', 409, { opId: existing.id, reason: existing.request_fingerprint ? 'REQUEST_MISMATCH' : 'LEGACY_RECEIPT_UNVERIFIABLE' })
    }
    if (existing.status === 'undone') {
      throw new StoryError('OP_UNDONE', '该操作已经撤销，不能凭同一编号静默重放；若要再次修改请发起新操作', 409, { opId: existing.id, status: existing.status })
    }
    if (existing.status !== 'applied') throw new StoryError('OP_NOT_REPLAYABLE', '原操作当前状态不可重放', 409, { opId: existing.id, status: existing.status })
    let revisionId = existing.revision_id || undefined
    let revisionNumber: number | undefined
    if (revisionId) {
      const rev = this.store.one('SELECT id, number FROM revisions WHERE id=? AND op_id=?', revisionId, existing.id)
      if (!rev) throw new StoryError('OP_RECEIPT_BROKEN', '操作回执关联的原修订无法核验', 409, { opId: existing.id })
      revisionId = rev.id; revisionNumber = rev.number
    } else {
      // 兼容已安全回填的 v2 回执；若旧库无修订关联则明确区分“无修订操作”。
      const rev = this.store.one('SELECT id, number FROM revisions WHERE op_id=? ORDER BY number LIMIT 1', existing.id)
      if (rev) { revisionId = rev.id; revisionNumber = rev.number }
    }
    return { opId: existing.id, revisionId, revisionNumber, result: safeJson(existing.result_json, null as any), deduped: true, opSeq: existing.seq, status: existing.status, groupId: existing.group_id || undefined }
  }

  /** 所有正式写入的唯一入口：单一事务、原请求核对后的幂等、修订记录。 */
  execute<T>(input: OpInput, body: (rec: OpRecorder, opId: string) => T): OpResult<T> {
    const store = this.store
    return store.transaction(() => {
      if (input.id) {
        const replay = this.replayExisting<T>(input)
        if (replay) return replay
        if (!operationFingerprint(input)) throw new StoryError('OP_REQUEST_REQUIRED', '带操作编号的提交必须携带原始请求参数', 500, { opId: input.id })
      }
      const opId = input.id || newId('op')
      const now = nowIso()
      const branchId = input.branchId || 'main'
      const fingerprint = operationFingerprint(input) || null
      const inserted = store.run('INSERT INTO operations(id,work_id,branch_id,type,actor,source,summary,target_message_id,created_at,undo_of,redo_of,changes_json,status,request_fingerprint,group_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        opId, input.workId ?? null, branchId, input.type, input.actor || 'author', input.source ?? null, input.summary || '', input.targetMessageId ?? null, now, input.undoOf ?? null, input.redoOf ?? null, '[]', 'applied', fingerprint, input.groupId ?? null)
      const opSeq = Number(inserted.lastInsertRowid)
      const rec = new OpRecorder(this, opId, input.workId)
      const result = body(rec, opId)
      store.run('UPDATE operations SET changes_json=?, result_json=? WHERE id=?', JSON.stringify(rec.changes), JSON.stringify(result ?? null), opId)
      let revisionId: string | undefined, revisionNumber: number | undefined
      const workId = input.workId || rec.changes.find(c => c.table === 'works' && c.id)?.id
      if (workId && input.makeRevision !== false) {
        const work = store.one('SELECT * FROM works WHERE id=?', workId)
        if (work) {
          const max = store.one('SELECT COALESCE(MAX(number),0) AS n FROM revisions WHERE work_id=?', workId) as { n: number }
          revisionNumber = max.n + 1
          revisionId = newId('rev')
          const parentId = work.head_revision_id ?? null
          store.run('INSERT INTO revisions(id,work_id,branch_id,number,parent_id,op_id,op_seq,kind,source,summary,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
            revisionId, workId, branchId, revisionNumber, parentId, opId, opSeq, input.type, input.source ?? input.actor ?? 'author', input.summary || '', now)
          store.run('UPDATE works SET head_revision_id=? WHERE id=?', revisionId, workId)
          store.run('UPDATE operations SET revision_id=? WHERE id=?', revisionId, opId)
        }
      }
      return { opId, revisionId, revisionNumber, result, opSeq, status: 'applied', groupId: input.groupId }
    })
  }

  // ───────────────────────── 作品 ─────────────────────────
  listWorks(): any[] {
    const rows = this.store.all("SELECT * FROM works WHERE deleted_at IS NULL ORDER BY updated_at DESC")
    return rows.map(w => {
      const chCount = (this.store.one('SELECT COUNT(*) AS n FROM chapters WHERE work_id=? AND deleted_at IS NULL', w.id) as any).n
      const pCount = (this.store.one('SELECT COUNT(*) AS n FROM paragraphs WHERE work_id=? AND deleted_at IS NULL', w.id) as any).n
      const pending = (this.store.one("SELECT COUNT(*) AS n FROM pending_sync WHERE work_id=? AND status='pending'", w.id) as any).n
      const chars = (this.store.one('SELECT COALESCE(SUM(LENGTH(text)),0) AS n FROM paragraphs WHERE work_id=? AND deleted_at IS NULL', w.id) as any).n
      return { ...camelRow(w, ['settings']), chapterCount: chCount, paragraphCount: pCount, pendingSync: pending, characters: chars }
    })
  }

  createWork(input: { title?: string; opId?: string; actor?: string; description?: string } = {}): any {
    const workId = newId('work')
    const title = (input.title || '').trim() || '未命名作品'
    const now = nowIso()
    const res = this.execute({ id: input.opId, workId, requestWorkId: null, type: 'create_work', actor: input.actor || 'author', source: 'author', summary: '新建作品《' + title + '》', request: { title, description: input.description || '', actor: input.actor || 'author' } }, (rec) => {
      const work = { id: workId, title, description: input.description || '', created_at: now, updated_at: now, version: 1, head_revision_id: null, main_branch_id: 'main', import_format: 'txt', import_encoding: 'utf-8', import_bom: 0, import_newline: '\n', import_object_sha: null, import_original_size: 0, last_chapter_id: null, last_paragraph_id: null, last_cursor_offset: 0, settings_json: JSON.stringify({ blank: true }), deleted_at: null }
      rec.insert('works', work)
      const chapterId = newId('ch')
      rec.insert('chapters', { id: chapterId, work_id: workId, title: '第一章', volume: '', order_index: 1, preamble: 0, heading_raw: null, locked: 0, version: 1, created_at: now, updated_at: now, deleted_at: null, source_anchor: null })
      const paraId = newId('p')
      rec.insert('paragraphs', { id: paraId, work_id: workId, chapter_id: chapterId, order_index: 1, text: '', locked: 0, version: 1, origin: 'author', source_anchor: null, created_at: now, updated_at: now, deleted_at: null })
      rec.updateSide('works', workId, { last_chapter_id: chapterId, last_paragraph_id: paraId, last_cursor_offset: 0 })
      return { workId, chapterId, paragraphId: paraId }
    })
    return receiptOf(res)
  }

  requireWork(workId: string): any {
    const w = this.store.one('SELECT * FROM works WHERE id=? AND deleted_at IS NULL', workId)
    if (!w) throw new StoryError('WORK_NOT_FOUND', '作品不存在或已删除', 404)
    return w
  }

  getSnapshot(workId: string): any {
    const w = this.requireWork(workId)
    const chapters = this.store.all('SELECT * FROM chapters WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', workId)
    const paragraphs = this.store.all('SELECT * FROM paragraphs WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', workId)
    const byChapter: Record<string, any[]> = {}
    for (const p of paragraphs) (byChapter[p.chapter_id] ||= []).push(camelRow(p))
    const head = w.head_revision_id ? this.store.one('SELECT * FROM revisions WHERE id=?', w.head_revision_id) : null
    const pending = this.store.all("SELECT * FROM pending_sync WHERE work_id=? AND status IN ('pending','failed') ORDER BY created_at", workId)
    return {
      work: camelRow(w, ['settings']),
      chapters: chapters.map(c => ({ ...camelRow(c), paragraphs: byChapter[c.id] || [] })),
      headRevision: head ? camelRow(head) : null,
      pendingSync: pending.map(p => camelRow(p)),
      drafts: this.listEditorDrafts(workId),
      stats: { chapters: chapters.length, paragraphs: paragraphs.length, characters: paragraphs.reduce((n, p) => n + countCharacters(p.text), 0), words: paragraphs.reduce((n, p) => n + countCjkWords(p.text), 0), countUnit: 'unicode-code-points' },
    }
  }

  renameWork(workId: string, title: string, opts: { opId?: string; actor?: string; source?: string } = {}): any {
    const clean = title.trim()
    if (!clean) throw new StoryError('EMPTY_TITLE', '书名不能为空', 400)
    const op: OpInput = { id: opts.opId, workId, type: 'rename_work', actor: opts.actor || 'author', source: opts.source, summary: '改书名：' + clean, request: { workId, title: clean, actor: opts.actor || 'author', source: opts.source ?? null } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    this.requireWork(workId)
    const res = this.execute(op, (rec) => {
      rec.update('works', workId, { title: clean }, { touch: true })
      return { workId, title: clean }
    })
    return receiptOf(res)
  }

  setWorkDescription(workId: string, description: string, opts: { opId?: string } = {}): any {
    const op: OpInput = { id: opts.opId, workId, type: 'describe_work', summary: '更新作品简介', request: { workId, description } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.execute(op, rec => {
      rec.update('works', workId, { description }, { touch: true }); return { workId, description }
    })
    return receiptOf(res)
  }

  saveCursor(workId: string, pos: { chapterId?: string; paragraphId?: string; cursorOffset?: number }): void {
    this.requireWork(workId)
    const fields: Record<string, any> = {}
    let paragraph: any = null
    if (pos.paragraphId !== undefined && pos.paragraphId !== null && String(pos.paragraphId) !== '') {
      paragraph = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', pos.paragraphId, workId)
      if (!paragraph) throw new StoryError('PARAGRAPH_NOT_FOUND', '光标段落不存在或不属于当前作品', 404)
      fields.last_paragraph_id = paragraph.id
      fields.last_chapter_id = paragraph.chapter_id
    }
    if (pos.chapterId !== undefined) {
      if (pos.chapterId !== null && String(pos.chapterId) !== '') {
        const chapter = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', pos.chapterId, workId)
        if (!chapter) throw new StoryError('CHAPTER_NOT_FOUND', '光标章节不存在或不属于当前作品', 404)
        if (paragraph && paragraph.chapter_id !== chapter.id) throw new StoryError('BAD_REQUEST', '光标章节与段落不一致', 400)
        fields.last_chapter_id = chapter.id
        if (!paragraph) { fields.last_paragraph_id = null; fields.last_cursor_offset = 0 }
      } else if (pos.paragraphId === undefined) throw new StoryError('BAD_REQUEST', '光标章节不能为空', 400)
    }
    if (pos.cursorOffset !== undefined) fields.last_cursor_offset = Math.max(0, Math.floor(pos.cursorOffset))
    if (!Object.keys(fields).length) return
    const sets = Object.keys(fields).map(k => k + '=?').join(',')
    this.store.run('UPDATE works SET ' + sets + ' WHERE id=?', ...Object.values(fields), workId)
  }

  /** R45 编辑器临时草稿：只保存尚未成为正式修订的当前输入，不算作品版本、不触发任何模型或索引。 */
  listEditorDrafts(workId: string): any[] {
    this.requireWork(workId)
    return this.store.all('SELECT d.paragraph_id, d.text, d.base_version, d.base_text, d.draft_token, d.updated_at FROM r45_editor_drafts d JOIN paragraphs p ON p.id=d.paragraph_id AND p.work_id=d.work_id AND p.deleted_at IS NULL WHERE d.work_id=? ORDER BY d.updated_at', workId).map((d: any) => ({ paragraphId: d.paragraph_id, text: d.text, baseVersion: d.base_version, baseText: d.base_text ?? '', updatedAt: d.updated_at, ...(d.draft_token ? { draftToken: d.draft_token } : {}) }))
  }
  saveEditorDraft(workId: string, paragraphId: string, input: { text?: any; baseVersion?: any; baseText?: any; draftToken?: any; expectedDraftToken?: any } = {}): any {
    this.requireWork(workId)
    if (typeof input.text !== 'string') throw new StoryError('BAD_REQUEST', '草稿正文必须为字符串', 400)
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId)
    if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '草稿对应段落不存在或已删除', 404)
    const now = nowIso()
    // 作者把输入撤回/撤销回正式原文时，这份临时草稿不再代表任何未保存改动，必须清掉，否则重开后会复活。
    // R46：如果客户端持有令牌（撤销自己的草稿），只清令牌相同的记录；另一窗口或更晚的手动撤销留下的新草稿不被旧回执清除。
    if (input.text === p.text) {
      if (typeof input.expectedDraftToken === 'string' && input.expectedDraftToken) {
        const cur = this.store.one('SELECT draft_token FROM r45_editor_drafts WHERE work_id=? AND paragraph_id=?', workId, paragraphId) as any
        if (!cur) return { saved: true, cleared: true, paragraphId, updatedAt: now, clearedExisting: false }
        if (cur.draft_token !== input.expectedDraftToken) return { saved: true, cleared: false, keptNewer: true, paragraphId, updatedAt: now, draftToken: cur.draft_token || null }
        this.store.run('DELETE FROM r45_editor_drafts WHERE work_id=? AND paragraph_id=? AND draft_token=?', workId, paragraphId, input.expectedDraftToken)
        return { saved: true, cleared: true, paragraphId, updatedAt: now, clearedExisting: true }
      }
      // 兼容旧调用：没有令牌时这是明确“回到原文”的请求，清除该段现有草稿（仅限同一工作与段落）。
      this.deleteEditorDraft(workId, paragraphId)
      return { saved: true, cleared: true, paragraphId, updatedAt: now }
    }
    const baseVersion = Number.isInteger(input.baseVersion) ? input.baseVersion : p.version
    const baseText = typeof input.baseText === 'string' ? input.baseText : p.text
    const token = typeof input.draftToken === 'string' && input.draftToken.trim() ? input.draftToken.trim().slice(0, 160) : newId('draft')
    this.store.run('INSERT INTO r45_editor_drafts(work_id,paragraph_id,text,base_version,base_text,draft_token,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(work_id,paragraph_id) DO UPDATE SET text=excluded.text, base_version=excluded.base_version, base_text=excluded.base_text, draft_token=excluded.draft_token, updated_at=excluded.updated_at', workId, paragraphId, input.text, baseVersion, baseText, token, now)
    return { saved: true, cleared: false, paragraphId, updatedAt: now, draftToken: token }
  }
  /** 只在草稿内容确实就是刚提交的正式文字时清理，避免另一窗口尚未提交的新输入被旧保存误删。 */
  deleteEditorDraftIfText(workId: string, paragraphId: string, text: string): void { this.store.run('DELETE FROM r45_editor_drafts WHERE work_id=? AND paragraph_id=? AND text=?', workId, paragraphId, text) }
  deleteEditorDraft(workId: string, paragraphId?: string, onlyWhenNotNewerThan?: string): void { if (paragraphId) this.store.run('DELETE FROM r45_editor_drafts WHERE work_id=? AND paragraph_id=?', workId, paragraphId); else this.store.run('DELETE FROM r45_editor_drafts WHERE work_id=?', workId) }
  /** 跨端口仍可找回上次打开的作品；只记录作者界面状态，不改变作品版本或隐私范围。 */
  getEditorState(): any { const last = this.store.one("SELECT value FROM r45_app_state WHERE key='last_work_id'") as any; return { lastWorkId: last?.value || null } }
  setEditorState(input: { lastWorkId?: any }): any { if (input.lastWorkId !== undefined && input.lastWorkId !== null && input.lastWorkId !== '') { const w = this.store.one('SELECT id FROM works WHERE id=? AND deleted_at IS NULL', String(input.lastWorkId)); if (!w) throw new StoryError('WORK_NOT_FOUND', '要记住的作品不存在', 404); this.store.run("INSERT INTO r45_app_state(key,value,updated_at) VALUES('last_work_id',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", String(input.lastWorkId), nowIso()) } return this.getEditorState() }

  // ───────────────────────── 章节与段落 ─────────────────────────
  private activeChapters(workId: string) { return this.store.all('SELECT * FROM chapters WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', workId) }
  private activeParagraphs(chapterId: string) { return this.store.all('SELECT * FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', chapterId) }
  private renumberChapters(rec: OpRecorder, workId: string, orderedIds: string[]): void {
    orderedIds.forEach((id, i) => {
      const c = this.store.one('SELECT * FROM chapters WHERE id=?', id)
      if (c && c.order_index !== i + 1) rec.update('chapters', id, { order_index: i + 1 }, { bumpVersion: false, touch: false })
    })
    this.syncClaimNarrativePositions(rec, workId)
  }
  private renumberParagraphs(rec: OpRecorder, chapterId: string, orderedIds: string[]): void {
    orderedIds.forEach((id, i) => {
      const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', id)
      if (p && p.order_index !== i + 1) rec.update('paragraphs', id, { order_index: i + 1 }, { bumpVersion: false, touch: false })
    })
    const ch = this.store.one('SELECT work_id FROM chapters WHERE id=?', chapterId)
    if (ch) this.syncClaimNarrativePositions(rec, ch.work_id)
  }
  /** 章节/段落重排后，既有说法的叙事位置随当前正文次序更新；来源章段 ID 与原文证据不变。 */
  private syncClaimNarrativePositions(rec: OpRecorder, workId: string): void {
    const chapters = this.store.all('SELECT id, order_index FROM chapters WHERE work_id=? AND deleted_at IS NULL', workId)
    const chPos = new Map<string, number>(chapters.map((c: any) => [c.id, Number(c.order_index)]))
    const paras = this.store.all('SELECT p.id, p.chapter_id, p.order_index FROM paragraphs p JOIN chapters c ON c.id=p.chapter_id WHERE c.work_id=? AND c.deleted_at IS NULL AND p.deleted_at IS NULL', workId)
    const paraPos = new Map<string, number>(paras.map((p: any) => [p.id, Number(chPos.get(p.chapter_id) || 0) * 1_000_000 + Number(p.order_index)]))
    const claims = this.store.all('SELECT id, narrative_pos, narrative_para_id, narrative_chapter_id FROM claims WHERE work_id=?', workId)
    for (const claim of claims) {
      let pos: number | null = null
      if (claim.narrative_para_id) pos = paraPos.get(claim.narrative_para_id) ?? null
      else if (claim.narrative_chapter_id && chPos.has(claim.narrative_chapter_id)) pos = Number(chPos.get(claim.narrative_chapter_id)) * 1_000_000
      if (pos !== null && pos !== claim.narrative_pos) rec.update('claims', claim.id, { narrative_pos: pos }, { bumpVersion: false, touch: false })
    }
  }
  private markDirty(rec: OpRecorder, workId: string): void {
    const w = this.store.one('SELECT * FROM works WHERE id=?', workId)
    if (!w) return
    const s = safeJson<Record<string, any>>(w.settings_json, {})
    if (s.importPristine) { s.importPristine = false; rec.update('works', workId, { settings_json: JSON.stringify(s) }, { bumpVersion: false, touch: false }) }
  }

  createChapter(workId: string, input: { title?: string; volume?: string; afterChapterId?: string; beforeChapterId?: string; preamble?: boolean; opId?: string; actor?: string; source?: string } = {}): any {
    this.requireWork(workId)
    const title = (input.title || '').trim() || '新章节'
    const now = nowIso()
    const op: OpInput = { id: input.opId, workId, type: 'create_chapter', actor: input.actor || 'author', source: input.source, summary: '新增章节《' + title + '》', request: { workId, title, volume: input.volume || '', afterChapterId: input.afterChapterId ?? null, beforeChapterId: input.beforeChapterId ?? null, preamble: input.preamble === true, actor: input.actor || 'author', source: input.source ?? null } }
    const res = this.execute(op, (rec) => {
      const list = this.activeChapters(workId).map(c => c.id)
      let pos = list.length
      if (input.afterChapterId) { const i = list.indexOf(input.afterChapterId); if (i < 0) throw new StoryError('NOT_FOUND', '插入位置章节不存在', 404); pos = i + 1 }
      else if (input.beforeChapterId) { const i = list.indexOf(input.beforeChapterId); if (i < 0) throw new StoryError('NOT_FOUND', '插入位置章节不存在', 404); pos = i }
      else if (input.preamble) pos = 0
      const id = newId('ch')
      const row = { id, work_id: workId, title, volume: input.volume || '', order_index: pos + 1, preamble: input.preamble ? 1 : 0, heading_raw: null, locked: 0, version: 1, created_at: now, updated_at: now, deleted_at: null, source_anchor: null }
      rec.insert('chapters', row)
      list.splice(pos, 0, id)
      this.renumberChapters(rec, workId, list)
      this.markDirty(rec, workId)
      // 无论是否序言，新建后的活动位置切到新章；撤销建章时由通用撤销恢复旧指针。
      rec.update('works', workId, { last_chapter_id: id, last_paragraph_id: null, last_cursor_offset: 0 }, { bumpVersion: false, touch: false })
      return { chapterId: id, orderIndex: pos + 1 }
    })
    return receiptOf(res)
  }

  /** 由一个文字大纲节点落成空白章节，并在同一可撤销操作中写回双向关联；撤销一次即同时撤回章节与该关联。 */
  createChapterFromOutline(workId: string, outlineNodeId: string, title: string, opts: { opId?: string } = {}): any {
    this.requireWork(workId)
    const node = this.store.one('SELECT * FROM entities WHERE id=? AND work_id=? AND kind=? AND deleted_at IS NULL', outlineNodeId, workId, 'outline')
    if (!node) throw new StoryError('NOT_FOUND', '大纲节点不存在', 404)
    const clean = (title || '').trim() || '未命名章节'; const now = nowIso()
    const op: OpInput = { id: opts.opId, workId, type: 'instantiate_outline', source: 'outline', summary: '由大纲落成空白章节《' + clean + '》', request: { workId, outlineNodeId, title: clean } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.execute(op, (rec) => {
      const list = this.activeChapters(workId).map(c => c.id); const pos = list.length; const id = newId('ch')
      rec.insert('chapters', { id, work_id: workId, title: clean, volume: '', order_index: pos + 1, preamble: 0, heading_raw: null, locked: 0, version: 1, created_at: now, updated_at: now, deleted_at: null, source_anchor: null })
      list.push(id); this.renumberChapters(rec, workId, list); this.markDirty(rec, workId)
      const data = safeJson<Record<string, any>>(node.data_json, {}); data.linkedChapterId = id
      rec.update('entities', outlineNodeId, { data_json: JSON.stringify(data) }, { touch: true })
      return { chapterId: id, orderIndex: pos + 1, nodeId: outlineNodeId }
    })
    return receiptOf(res)
  }

  renameChapter(workId: string, chapterId: string, title: string, opts: { opId?: string } = {}): any {
    const clean = title.trim(); if (!clean) throw new StoryError('EMPTY_TITLE', '章节标题不能为空', 400)
    const op: OpInput = { id: opts.opId, workId, type: 'rename_chapter', summary: '改章节名：' + clean, request: { workId, chapterId, title: clean } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
    if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const res = this.execute(op, rec => {
      rec.update('chapters', chapterId, { title: clean }, { touch: true }); return { chapterId, title: clean }
    })
    return receiptOf(res)
  }

  updateChapter(workId: string, chapterId: string, fields: { volume?: string; locked?: boolean }, opts: { opId?: string } = {}): any {
    const patch: Record<string, any> = {}
    if (fields.volume !== undefined) patch.volume = fields.volume
    if (fields.locked !== undefined) patch.locked = fields.locked ? 1 : 0
    const op: OpInput = { id: opts.opId, workId, type: 'update_chapter', summary: '更新章节属性', request: { workId, chapterId, ...patch } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
    if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const res = this.execute(op, rec => {
      rec.update('chapters', chapterId, patch, { touch: true }); return { chapterId, ...fields }
    })
    return receiptOf(res)
  }

  deleteChapter(workId: string, chapterId: string, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'delete_chapter', request: { workId, chapterId } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
    if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const now = nowIso()
    const res = this.execute({ ...pre, summary: '删除章节《' + ch.title + '》' }, rec => {
      const removedParagraphs: string[] = []
      for (const p of this.activeParagraphs(chapterId)) { rec.update('paragraphs', p.id, { deleted_at: now }, { touch: true }); removedParagraphs.push(p.id) }
      rec.update('chapters', chapterId, { deleted_at: now }, { touch: true })
      const list = this.activeChapters(workId).map(c => c.id)
      this.renumberChapters(rec, workId, list)
      this.markDirty(rec, workId)
      return { chapterId, removedParagraphs }
    })
    return receiptOf(res)
  }

  moveChapter(workId: string, chapterId: string, toIndex: number, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'move_chapter', request: { workId, chapterId, toIndex } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    const list = this.activeChapters(workId).map(c => c.id)
    const from = list.indexOf(chapterId); if (from < 0) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const target = Math.max(0, Math.min(list.length - 1, Math.trunc(toIndex)))
    if (from === target) return { chapterId, index: target, opId: null }
    const res = this.execute({ ...pre, summary: '调整章节顺序' }, rec => {
      const [id] = list.splice(from, 1); list.splice(target, 0, id!)
      this.renumberChapters(rec, workId, list)
      return { chapterId, index: target, order: list }
    })
    return receiptOf(res)
  }

  splitChapter(workId: string, chapterId: string, paragraphIndex: number, newTitle?: string, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'split_chapter', request: { workId, chapterId, paragraphIndex, newTitle: newTitle ?? null } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
    if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const paras = this.activeParagraphs(chapterId)
    if (paragraphIndex <= 0 || paragraphIndex >= paras.length) throw new StoryError('BAD_INDEX', '拆分位置必须位于段落之间且两侧非空', 400)
    if (!String(paras[paragraphIndex - 1]?.text || '').trim() || !String(paras[paragraphIndex]?.text || '').trim()) throw new StoryError('BAD_INDEX', '拆分位置两侧紧邻段落都必须有正文，不能在空段边界拆分', 400)
    const now = nowIso()
    const res = this.execute({ ...pre, summary: '拆分章节《' + ch.title + '》' }, rec => {
      const list = this.activeChapters(workId).map(c => c.id)
      const newIdCh = newId('ch')
      const pos = list.indexOf(chapterId) + 1
      rec.insert('chapters', { id: newIdCh, work_id: workId, title: newTitle?.trim() || ch.title + '（续）', volume: ch.volume, order_index: pos + 1, preamble: 0, heading_raw: null, locked: 0, version: 1, created_at: now, updated_at: now, deleted_at: null, source_anchor: chapterId })
      list.splice(pos, 0, newIdCh)
      this.renumberChapters(rec, workId, list)
      const moved = paras.slice(paragraphIndex)
      moved.forEach((p, i) => rec.update('paragraphs', p.id, { chapter_id: newIdCh, order_index: i + 1 }, { touch: true }))
      this.markDirty(rec, workId)
      return { chapterId, newChapterId: newIdCh, movedParagraphIds: moved.map(p => p.id) }
    })
    return receiptOf(res)
  }

  mergeChapters(workId: string, sourceChapterId: string, targetChapterId: string, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'merge_chapters', request: { workId, sourceChapterId, targetChapterId } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    if (sourceChapterId === targetChapterId) throw new StoryError('BAD_REQUEST', '不能把章节合并到自身', 400)
    const src = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', sourceChapterId, workId)
    const dst = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', targetChapterId, workId)
    if (!src || !dst) throw new StoryError('CHAPTER_NOT_FOUND', '待合并章节不存在', 404)
    if (dst.preamble) throw new StoryError('BAD_REQUEST', '序言不能作为合并目标章节', 400)
    const now = nowIso()
    const res = this.execute({ ...pre, summary: '合并章节《' + src.title + '》→《' + dst.title + '》' }, rec => {
      const dstParas = this.activeParagraphs(targetChapterId)
      const srcParas = this.activeParagraphs(sourceChapterId)
      let order = dstParas.length
      for (const p of srcParas) rec.update('paragraphs', p.id, { chapter_id: targetChapterId, order_index: ++order }, { touch: true })
      const list = this.activeChapters(workId).map(c => c.id)
      const idx = list.indexOf(sourceChapterId); if (idx >= 0) list.splice(idx, 1)
      rec.update('chapters', sourceChapterId, { deleted_at: now }, { touch: true })
      this.renumberChapters(rec, workId, list)
      this.markDirty(rec, workId)
      return { sourceChapterId, targetChapterId, movedParagraphIds: srcParas.map(p => p.id) }
    })
    return receiptOf(res)
  }

  addParagraph(workId: string, chapterId: string, input: { text?: string; afterParagraphId?: string; beforeParagraphId?: string; atStart?: boolean; origin?: string; opId?: string; actor?: string; source?: string; locked?: boolean; groupId?: string } = {}): any {
    const now = nowIso()
    const text = input.text ?? ''
    const op: OpInput = { id: input.opId, workId, type: 'add_paragraph', actor: input.actor || 'author', source: input.source, groupId: input.groupId, summary: '新增段落', request: { workId, chapterId, text, afterParagraphId: input.afterParagraphId ?? null, beforeParagraphId: input.beforeParagraphId ?? null, atStart: input.atStart === true, origin: input.origin || 'author', actor: input.actor || 'author', source: input.source ?? null, locked: input.locked === true } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    this.requireWork(workId)
    const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
    if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '章节不存在', 404)
    const res = this.execute(op, (rec, opId) => {
      const list = this.activeParagraphs(chapterId).map(p => p.id)
      let pos = list.length
      if (input.afterParagraphId) { const i = list.indexOf(input.afterParagraphId); if (i < 0) throw new StoryError('NOT_FOUND', '插入位置段落不存在', 404); pos = i + 1 }
      else if (input.beforeParagraphId) { const i = list.indexOf(input.beforeParagraphId); if (i < 0) throw new StoryError('NOT_FOUND', '插入位置段落不存在', 404); pos = i }
      else if (input.atStart) pos = 0
      const id = newId('p')
      rec.insert('paragraphs', { id, work_id: workId, chapter_id: chapterId, order_index: pos + 1, text, locked: input.locked ? 1 : 0, version: 1, origin: input.origin || 'author', source_anchor: null, created_at: now, updated_at: now, deleted_at: null })
      list.splice(pos, 0, id)
      this.renumberParagraphs(rec, chapterId, list)
      if (text.length) this.enqueueSync(rec, workId, 'index_paragraph', id, 1, opId)
      this.markDirty(rec, workId)
      rec.updateSide('works', workId, { last_chapter_id: chapterId, last_paragraph_id: id, last_cursor_offset: 0 })
      if (text.length && this.evidenceReconciler) this.evidenceReconciler(rec, id, text, opId, workId)
      return { paragraphId: id, chapterId, orderIndex: pos + 1 }
    })
    return receiptOf(res)
  }

  saveParagraph(workId: string, paragraphId: string, text: string, opts: { expectedVersion?: number; cursorOffset?: number; source?: string; actor?: string; opId?: string; summary?: string; targetMessageId?: string; groupId?: string } = {}): any {
    if (typeof text !== 'string') throw new StoryError('BAD_REQUEST', '正文必须为字符串', 400)
    const actor = opts.actor || 'author', source = opts.source || 'editor'
    const op: OpInput = { id: opts.opId, workId, type: 'save_paragraph', actor, source, summary: opts.summary || '保存正文', targetMessageId: opts.targetMessageId, groupId: opts.groupId, request: { workId, paragraphId, text, expectedVersion: opts.expectedVersion ?? null, cursorOffset: opts.cursorOffset ?? null, source, actor, summary: opts.summary ?? null, targetMessageId: opts.targetMessageId ?? null } }
    // 重复提交先按原始请求回读原修订，不能被“当前文字已相同/版本已变化/锁已变”误判成另一次保存。
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    this.requireWork(workId)
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId)
    if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '段落不存在或已删除', 404)
    if (p.locked) throw new StoryError('LOCKED', '该段落已锁定，未写入任何改动', 423, { paragraphId })
    if (opts.expectedVersion !== undefined && p.version !== opts.expectedVersion) throw new StoryError('STALE', '段落版本已变化，未覆盖当前稿', 409, { paragraphId, current: camelRow(p), expectedVersion: opts.expectedVersion })
    if (text === p.text) {
      if (opts.cursorOffset !== undefined) this.saveCursor(workId, { chapterId: p.chapter_id, paragraphId, cursorOffset: opts.cursorOffset })
      return { paragraphId, text, version: p.version, unchanged: true, opId: null }
    }
    const res = this.execute(op, (rec, opId) => {
      const cur = this.store.one('SELECT * FROM paragraphs WHERE id=?', paragraphId)!
      if (cur.locked) throw new StoryError('LOCKED', '该段落已锁定，未写入任何改动', 423)
      if (opts.expectedVersion !== undefined && cur.version !== opts.expectedVersion) throw new StoryError('STALE', '段落版本已变化，未覆盖当前稿', 409, { paragraphId, current: camelRow(cur) })
      const updated = rec.update('paragraphs', paragraphId, { text, origin: opts.actor === 'assistant' ? 'assistant' : 'author' }, { touch: true })
      this.enqueueSync(rec, workId, 'index_paragraph', paragraphId, updated.version, opId)
      this.markDirty(rec, workId)
      rec.updateSide('works', workId, { last_chapter_id: p.chapter_id, last_paragraph_id: paragraphId, last_cursor_offset: opts.cursorOffset ?? cur.text.length, updated_at: nowIso() })
      if (this.evidenceReconciler) this.evidenceReconciler(rec, paragraphId, text, opId, workId)
      return { paragraphId, text, version: updated.version }
    })
    return receiptOf(res)
  }

  /** 查找替换预览：只读当前正式稿，展示命中段落改前/改后；锁定段标示但不会替换。 */
  previewReplace(workId: string, query: string, replacement: string, opts: { chapterId?: string | null; onlyParagraphIds?: string[] } = {}): any {
    this.requireWork(workId)
    if (typeof query !== 'string' || typeof replacement !== 'string') throw new StoryError('BAD_REQUEST', '查找与替换文字必须为字符串', 400)
    const only = opts.onlyParagraphIds ? new Set(opts.onlyParagraphIds) : null
    const snap = this.getSnapshot(workId); const rows: any[] = []; let totalHits = 0, unlockedParagraphs = 0, lockedParagraphs = 0
    for (const c of snap.chapters) {
      if (opts.chapterId && c.id !== opts.chapterId) continue
      for (const p of c.paragraphs) {
        if (only && !only.has(p.id)) continue
        if (!query) continue
        const occurrences = p.text.split(query).length - 1; if (occurrences <= 0) continue
        const after = p.text.split(query).join(replacement); const locked = !!p.locked
        totalHits += occurrences; if (locked) lockedParagraphs++; else unlockedParagraphs++
        rows.push({ paragraphId: p.id, chapterId: c.id, chapterTitle: c.title, paragraphOrder: p.orderIndex, version: p.version, locked, occurrences, before: p.text, after })
      }
    }
    return { query, replacement, totalHits, matchedParagraphs: rows.length, unlockedParagraphs, lockedParagraphs, replaceableOccurrences: rows.filter(r => !r.locked).reduce((n, r) => n + r.occurrences, 0), paragraphs: rows }
  }

  /** 原子替换所有未锁定命中段：单次可撤销操作；版本过期时整批回滚，不静默覆盖。 */
  replaceAllText(workId: string, query: string, replacement: string, opts: { expectedVersions?: Record<string, number>; onlyParagraphIds?: string[]; chapterId?: string | null; opId?: string; actor?: string; summary?: string } = {}): any {
    if (!query) throw new StoryError('BAD_REQUEST', '查找文字不能为空', 400)
    if (typeof replacement !== 'string') throw new StoryError('BAD_REQUEST', '替换文字必须为字符串', 400)
    const actor = opts.actor || 'author'
    const op: OpInput = { id: opts.opId, workId, type: 'replace_text', actor, source: 'editor', summary: opts.summary || '查找替换', request: { workId, query, replacement, expectedVersions: opts.expectedVersions || {}, onlyParagraphIds: opts.onlyParagraphIds ?? null, chapterId: opts.chapterId ?? null, actor, summary: opts.summary ?? null } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    this.requireWork(workId)
    if (query === replacement) return { replaced: [], paragraphs: 0, occurrences: 0, unchanged: true, opId: null }
    const only = opts.onlyParagraphIds ? new Set(opts.onlyParagraphIds) : null; const expected = opts.expectedVersions || {}
    const targets: any[] = []
    for (const ch of this.activeChapters(workId)) {
      if (opts.chapterId && ch.id !== opts.chapterId) continue
      for (const p of this.activeParagraphs(ch.id)) {
        if (only && !only.has(p.id)) continue
        if (p.locked || !p.text.includes(query)) continue
        if (Object.prototype.hasOwnProperty.call(expected, p.id) && Number(expected[p.id]) !== p.version) throw new StoryError('STALE', '预览后原文已改变，未执行任何替换；请重新预览', 409, { paragraphId: p.id, currentVersion: p.version, expectedVersion: expected[p.id] })
        targets.push({ p, occurrences: p.text.split(query).length - 1, after: p.text.split(query).join(replacement) })
      }
    }
    if (!targets.length) return { replaced: [], paragraphs: 0, occurrences: 0, unchanged: true, opId: null }
    const totalOccurrences = targets.reduce((n, t) => n + t.occurrences, 0)
    op.summary = opts.summary || ('查找替换「' + query.slice(0, 24) + '」→「' + replacement.slice(0, 24) + '」：' + targets.length + ' 段 ' + totalOccurrences + ' 处')
    const res = this.execute(op, (rec, opId) => {
      const replaced: any[] = []
      for (const t of targets) {
        const p = t.p
        const updated = rec.update('paragraphs', p.id, { text: t.after, origin: opts.actor === 'assistant' ? 'assistant' : 'author' }, { touch: true })
        this.enqueueSync(rec, workId, 'index_paragraph', p.id, updated.version, opId)
        if (this.evidenceReconciler) this.evidenceReconciler(rec, p.id, t.after, opId, workId)
        replaced.push({ paragraphId: p.id, chapterId: p.chapter_id, version: updated.version, occurrences: t.occurrences, before: p.text, after: t.after })
      }
      this.markDirty(rec, workId)
      return { replaced, paragraphs: replaced.length, occurrences: totalOccurrences, unchanged: false }
    })
    return receiptOf(res)
  }

  deleteParagraph(workId: string, paragraphId: string, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'delete_paragraph', request: { workId, paragraphId } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId)
    if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '段落不存在', 404)
    if (p.locked) throw new StoryError('LOCKED', '该段落已锁定，无法删除', 423)
    const res = this.execute({ ...pre, summary: '删除段落' }, (rec, opId) => {
      rec.update('paragraphs', paragraphId, { deleted_at: nowIso() }, { touch: true })
      const list = this.activeParagraphs(p.chapter_id).map(x => x.id)
      this.renumberParagraphs(rec, p.chapter_id, list)
      this.enqueueSync(rec, workId, 'index_paragraph', paragraphId, p.version + 1, opId, { deleted: true })
      this.markDirty(rec, workId)
      if (this.evidenceReconciler) this.evidenceReconciler(rec, paragraphId, null, opId, workId)
      return { paragraphId, deleted: true }
    })
    return receiptOf(res)
  }

  setParagraphLock(workId: string, paragraphId: string, locked: boolean, opts: { opId?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'lock_paragraph', request: { workId, paragraphId, locked: locked === true } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId)
    if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '段落不存在', 404)
    const res = this.execute({ ...pre, summary: locked ? '锁定段落' : '解锁段落' }, (rec, opId) => {
      const updated = rec.update('paragraphs', paragraphId, { locked: locked ? 1 : 0 }, { touch: true })
      // 锁定/解锁会递增段落版本，因此必须同步重写同一版本的索引，否则锁定后全文搜索会失配。
      this.enqueueSync(rec, workId, 'index_paragraph', paragraphId, updated.version, opId)
      return { paragraphId, locked }
    })
    return receiptOf(res)
  }

  // ───────────────────────── 待同步与搜索索引 ─────────────────────────
  enqueueSync(rec: OpRecorder, workId: string, kind: string, targetId: string, baseVersion: number, opId: string, payload: Record<string, any> = {}): string {
    const id = newId('sync')
    const now = nowIso()
    rec.insert('pending_sync' as any, { id, work_id: workId, kind, target_id: targetId, base_version: baseVersion, status: 'pending', attempts: 0, last_error: null, op_id: opId, created_at: now, updated_at: now })
    return id
  }

  /** 处理器可被故障注入；只接受最新段落版本的同步。旧版本晚到只标 stale，不写索引。 */
  processPendingSync(workId?: string, pendingId?: string): { processed: number; synced: number; stale: number; failed: number } {
    let rows = pendingId
      ? this.store.all("SELECT * FROM pending_sync WHERE id=? AND status IN ('pending','failed')", pendingId)
      : this.store.all("SELECT * FROM pending_sync WHERE status='pending' ORDER BY created_at, id")
    if (workId) rows = rows.filter(r => r.work_id === workId)
    const out = { processed: 0, synced: 0, stale: 0, failed: 0 }
    // 整批一个 SQLite 事务：导入上千段时避免逐段 fsync；单段失败仍只标记该任务 failed，已成功任务保留。
    return this.store.transaction(() => {
    for (const job of rows) {
      out.processed++
      this.store.transaction(() => {
        const curJob = this.store.one('SELECT * FROM pending_sync WHERE id=?', job.id)
        if (!curJob || curJob.status === 'synced') return
        this.store.run('UPDATE pending_sync SET attempts=attempts+1, updated_at=? WHERE id=?', nowIso(), curJob.id)
      })
      try {
        if (this.store.faults.failIndexSync) throw new Error('模拟索引同步失败')
        if (job.kind === 'index_paragraph' || job.kind === 'index_paragraph_restore') {
          this.store.transaction(() => {
            const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', job.target_id)
            if (!p || p.version !== job.base_version) {
              this.store.run("UPDATE pending_sync SET status='stale', last_error=?, updated_at=? WHERE id=?", '段落版本已变化，丢弃过期索引更新', nowIso(), job.id)
              out.stale++; return
            }
            // 通过普通表映射 FTS rowid 精确删除；不可按 UNINDEXED paragraph_id 删除（会每次扫描整张 FTS 表，长篇首索引呈 O(n²)）。
            const mapped = this.store.one('SELECT fts_rowid FROM paragraph_fts_map WHERE paragraph_id=?', p.id)
            if (mapped) { this.store.run('DELETE FROM paragraph_fts WHERE rowid=?', mapped.fts_rowid); this.store.run('DELETE FROM paragraph_fts_map WHERE paragraph_id=?', p.id) }
            if (!p.deleted_at) {
              const inserted = this.store.run('INSERT INTO paragraph_fts(paragraph_id,work_id,version,text) VALUES(?,?,?,?)', p.id, p.work_id, String(p.version), p.text)
              this.store.run('INSERT INTO paragraph_fts_map(paragraph_id,fts_rowid) VALUES(?,?) ON CONFLICT(paragraph_id) DO UPDATE SET fts_rowid=excluded.fts_rowid', p.id, Number(inserted.lastInsertRowid))
            }
            this.store.run("UPDATE pending_sync SET status='synced', last_error=NULL, updated_at=? WHERE id=?", nowIso(), job.id)
            out.synced++
          })
        } else {
          this.store.run("UPDATE pending_sync SET status='synced', updated_at=? WHERE id=?", nowIso(), job.id); out.synced++
        }
      } catch (e: any) {
        this.store.run("UPDATE pending_sync SET status='failed', last_error=?, updated_at=? WHERE id=?", String(e?.message || e), nowIso(), job.id)
        out.failed++
      }
    }
    return out
    })
  }

  search(workId: string, query: string, opts: { limit?: number } = {}): any {
    this.requireWork(workId)
    const q = query ?? ''
    if (!q.trim()) return { query: q, indexed: true, results: [] }
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200))
    const normalize = (s: string) => normalizeNewlines(s)
    const queryText = normalize(q)
    const cpCount = Array.from(queryText).length
    let rows: any[] = []
    if (cpCount >= 3 && !/["'^*()\-:]/.test(queryText)) {
      const match = '"' + queryText.replace(/"/g, '""') + '"'
      rows = this.store.all(
        'SELECT p.id AS paragraph_id, p.chapter_id, p.text, p.version, p.order_index AS paragraph_order, c.title AS chapter_title, c.order_index AS chapter_order FROM paragraph_fts f JOIN paragraphs p ON p.id=f.paragraph_id AND CAST(f.version AS INTEGER)=p.version JOIN chapters c ON c.id=p.chapter_id AND c.deleted_at IS NULL WHERE f.work_id=? AND f.paragraph_fts MATCH ? AND p.work_id=? AND p.deleted_at IS NULL ORDER BY c.order_index, p.order_index LIMIT ?',
        workId, match, workId, limit)
    } else {
      const escaped = queryText.replace(/[\\%_]/g, m => '\\' + m)
      rows = this.store.all(
        "SELECT p.id AS paragraph_id, p.chapter_id, p.text, p.version, p.order_index AS paragraph_order, c.title AS chapter_title, c.order_index AS chapter_order FROM paragraphs p JOIN chapters c ON c.id=p.chapter_id AND c.deleted_at IS NULL WHERE p.work_id=? AND p.deleted_at IS NULL AND p.text LIKE ? ESCAPE '\\' ORDER BY c.order_index, p.order_index LIMIT ?",
        workId, '%' + escaped + '%', limit)
    }
    const results = rows.map(r => {
      const idx = r.text.indexOf(queryText)
      const sn = idx >= 0 ? snippet(r.text, queryText) : { before: r.text.slice(0, 30), match: '', after: r.text.slice(30, 60), offset: -1 }
      return { paragraphId: r.paragraph_id, chapterId: r.chapter_id, chapterTitle: r.chapter_title, paragraphOrder: r.paragraph_order, version: r.version, text: r.text, matchOffset: idx, snippet: sn }
    })
    return { query, indexed: cpCount >= 3, results }
  }

  // ───────────────────────── 导入、导出、备份 ─────────────────────────
  previewImport(bytes: Uint8Array, filename: string, format?: 'txt' | 'md'): any {
    const decoded = decodeManuscript(bytes)
    const fmt = format ?? (filename.toLowerCase().endsWith('.md') ? 'md' : 'txt')
    const parsed = parseManuscript(decoded.text, fmt)
    return { filename, format: fmt, encoding: decoded.encoding, bom: decoded.bom, newline: decoded.newline, bytes: bytes.length, sha256: sha256(bytes), suggestedTitle: parsed.documentTitle || filename.replace(/\.[^.]+$/, ''), documentTitle: parsed.documentTitle || null, chapters: parsed.chapters, stats: parsed.stats }
  }

  importWork(input: { filename: string; bytes: Uint8Array; format?: 'txt' | 'md'; title?: string; chapters?: ParsedChapter[]; opId?: string; actor?: string }): any {
    const bytes = input.bytes
    const decoded = decodeManuscript(bytes)
    const fmt = input.format ?? (input.filename.toLowerCase().endsWith('.md') ? 'md' : 'txt')
    const parsed = parseManuscript(decoded.text, fmt)
    let chapters = input.chapters ?? parsed.chapters
    if (input.chapters) {
      const flatOrig = parsed.chapters.flatMap(c => c.paragraphs)
      const flatNew = input.chapters.flatMap(c => c.paragraphs)
      if (JSON.stringify(flatOrig) !== JSON.stringify(flatNew)) throw new StoryError('PREVIEW_MISMATCH', '分章修正只能调整章节边界或标题，不能丢失、添加或改动原文段落；请重新预览', 400)
    }
    const workId = newId('work')
    const title = (input.title || '').trim() || parsed.documentTitle || input.filename.replace(/\.[^.]+$/, '') || '导入作品'
    const { sha256: objSha } = this.store.putObject(bytes)
    const now = nowIso()
    if (!chapters.length) chapters = [{ title: '未命名作品', preamble: false, paragraphs: [] }]
    const op: OpInput = { id: input.opId, workId, requestWorkId: null, type: 'import_work', actor: input.actor || 'author', source: 'import', summary: '导入《' + title + '》（' + input.filename + '）', request: { filename: input.filename, format: fmt, title, actor: input.actor || 'author', bytesSha256: objSha, chapters: chapters.map(c => ({ title: c.title || '', preamble: c.preamble === true, headingRaw: c.headingRaw ?? null, paragraphs: c.paragraphs })) } }
    const replay = this.replayExisting(op); if (replay) return receiptOf(replay)
    const res = this.execute(op, (rec, opId) => {
      rec.insert('works', { id: workId, title, description: '', created_at: now, updated_at: now, version: 1, head_revision_id: null, main_branch_id: 'main', import_format: fmt, import_encoding: decoded.encoding, import_bom: decoded.bom ? 1 : 0, import_newline: decoded.newline, import_object_sha: objSha, import_original_size: bytes.length, last_chapter_id: null, last_paragraph_id: null, last_cursor_offset: 0, settings_json: JSON.stringify({ importPristine: true, importFilename: input.filename }), deleted_at: null })
      let firstChapter: string | null = null, firstPara: string | null = null
      let chOrder = 0
      for (const c of chapters) {
        const chId = newId('ch'); chOrder++
        rec.insert('chapters', { id: chId, work_id: workId, title: c.title || '未命名章节', volume: '', order_index: chOrder, preamble: c.preamble ? 1 : 0, heading_raw: c.headingRaw ?? null, locked: 0, version: 1, created_at: now, updated_at: now, deleted_at: null, source_anchor: null })
        let pOrder = 0
        for (const text of c.paragraphs) {
          if (!text.trim()) continue
          const pId = newId('p'); pOrder++
          rec.insert('paragraphs', { id: pId, work_id: workId, chapter_id: chId, order_index: pOrder, text, locked: 0, version: 1, origin: 'import', source_anchor: null, created_at: now, updated_at: now, deleted_at: null })
          // 导入的每段也必须排队进入全文索引；API 请求提交后自动处理，直接调用服务者用 processPendingSync 同步。
          this.enqueueSync(rec, workId, 'index_paragraph', pId, 1, opId)
          if (!firstPara) firstPara = pId
        }
        if (!firstChapter) firstChapter = chId
      }
      rec.updateSide('works', workId, { last_chapter_id: firstChapter, last_paragraph_id: firstPara, last_cursor_offset: 0 })
      return { workId, title, chapters: chapters.length, paragraphs: chapters.reduce((n, c) => n + c.paragraphs.length, 0), sha256: objSha }
    })
    return receiptOf(res)
  }

  exportWork(workId: string, opts: { format?: 'original' | 'txt' | 'md'; encoding?: 'utf-8' | 'utf-8-bom' | 'utf-16le'; newline?: string } = {}): { bytes: Uint8Array; filename: string; format: string; encoding: string; manifest: any } {
    const w = this.requireWork(workId)
    const settings = safeJson<Record<string, any>>(w.settings_json, {})
    const ext = w.import_format === 'md' ? 'md' : 'txt'
    const requested = opts.format ?? 'original'
    if (requested === 'original' && w.import_object_sha && settings.importPristine) {
      const bytes = this.store.getObject(w.import_object_sha)
      if (!bytes) throw new StoryError('OBJECT_MISSING', '导入原件校验文件缺失，无法按原件导出；仍可按当前正文导出', 500)
      const parsed = parseManuscript(decodeManuscript(bytes).text, w.import_format as 'txt' | 'md')
      return { bytes, filename: (settings.importFilename || w.title + '.' + ext), format: w.import_format, encoding: w.import_encoding, manifest: { original: true, chapters: parsed.chapters.map(c => ({ title: c.title, paragraphs: c.paragraphs })) } }
    }
    const fmt: 'txt' | 'md' = requested === 'md' ? 'md' : requested === 'txt' ? 'txt' : (w.import_format as 'txt' | 'md')
    const snap = this.getSnapshot(workId)
    const chapters = snap.chapters.map((c: any) => ({ title: c.title, preamble: c.preamble === 1 || c.preamble === true, paragraphs: c.paragraphs.map((p: any) => p.text) }))
    const newline = opts.newline ?? (fmt === (w.import_format as string) ? w.import_newline : '\n')
    const text = renderManuscript(chapters, fmt, newline)
    let bytes: Uint8Array
    let encoding = opts.encoding ?? (w.import_bom ? 'utf-8-bom' : 'utf-8')
    if (encoding === 'utf-16le') {
      const buf = Buffer.alloc(2 + text.length * 2); buf[0] = 0xFF; buf[1] = 0xFE; buf.write(text, 2, 'utf16le'); bytes = buf; encoding = 'utf-16le'
    } else {
      const buf = Buffer.from(text, 'utf8')
      bytes = encoding === 'utf-8-bom' ? Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buf]) : buf
      encoding = 'utf-8'
    }
    return { bytes, filename: w.title + '.' + fmt, format: fmt, encoding, manifest: { original: false, newline, chapters } }
  }

  exportOpenFormat(workId: string): any {
    const snap = this.getSnapshot(workId)
    const safe = (t: string) => this.store.all('SELECT * FROM ' + t + ' WHERE work_id=? ORDER BY created_at', workId).map(r => camelRow(r, ['data', 'meta', 'usage', 'tokens', 'request', 'target', 'base']))
    return {
      format: 'storyos.open', formatVersion: 1, exportedAt: nowIso(), work: snap.work, chapters: snap.chapters,
      revisions: this.listRevisions(workId), operations: this.store.all('SELECT * FROM operations WHERE work_id=? ORDER BY seq', workId).map(r => ({ ...camelRow(r), changes: safeJson(r.changes_json, []), result: safeJson(r.result_json, null) })),
      claims: safe('claims'), claimEvidence: this.store.all('SELECT e.* FROM claim_evidence e JOIN claims c ON c.id=e.claim_id WHERE c.work_id=? ORDER BY e.created_at', workId).map(r => camelRow(r, ['data', 'meta'])), entities: safe('entities'), relations: safe('relations'),
      materials: this.store.all('SELECT * FROM materials WHERE work_id=? OR visibility IN (\'pool\',\'inbox\') OR work_id IS NULL ORDER BY created_at', workId).map(r => camelRow(r, ['data'])),
      preferences: this.store.all('SELECT * FROM preferences WHERE work_id=? OR scope=\'global\' ORDER BY created_at', workId).map(r => camelRow(r)),
      favorites: this.store.all('SELECT * FROM favorites WHERE work_id=? ORDER BY created_at', workId).map(r => camelRow(r)),
    }
  }

  backupTo(targetDir: string): { dir: string; files: string[]; sha256: Record<string, string> } {
    const out = this.store.backupTo(targetDir)
    const hashes: Record<string, string> = {}
    for (const f of out.files) { const fs = requireFs(); hashes[f] = sha256(fs.readFileSync(out.dir + '/' + f)) }
    return { ...out, sha256: hashes }
  }

  // ───────────────────────── 修订列表、撤销、重做、整书回退 ─────────────────────────
  listRevisions(workId: string): any[] {
    return this.store.all('SELECT r.*, o.status AS op_status FROM revisions r LEFT JOIN operations o ON o.id=r.op_id WHERE r.work_id=? ORDER BY r.number DESC', workId).map(r => camelRow(r))
  }

  getOperation(opId: string): any {
    const r = this.store.one('SELECT * FROM operations WHERE id=?', opId)
    if (!r) throw new StoryError('OP_NOT_FOUND', '操作记录不存在', 404)
    return { ...camelRow(r), changes: safeJson(r.changes_json, []), result: safeJson(r.result_json, null) }
  }

  /** 通用逐字段撤销：只回退该操作实际改写且当前仍等于其写入值的字段；其余列为冲突。 */
  undoOperation(opId: string, opts: { id?: string; actor?: string; source?: string } = {}): any {
    return this.store.transaction(() => {
      const op = this.store.one('SELECT * FROM operations WHERE id=?', opId)
      if (!op) throw new StoryError('OP_NOT_FOUND', '操作记录不存在', 404)
      if (opts.id) {
        const replay = this.replayExisting(this.inverseInput(op, opts))
        if (replay) return this.inverseReceipt(replay, op.id)
      }
      if (op.status === 'undone') return { opId, undoOpId: null, alreadyUndone: true, reverted: [], conflicts: [] }
      if (op.type === 'undo') return this.undoUndoRecord(op, opts)
      return this.applyInverse(op, 'undo', opts)
    })
  }
  private undoUndoRecord(op: any, opts: { id?: string; source?: string }): any {
    // 撤销一条撤销记录 = 重做它所撤销的原操作；只恢复该撤销记录实际回退过的字段。
    const result = this.applyInverse(op, 'undo', opts)
    if (op.undo_of) this.store.run("UPDATE operations SET status='applied' WHERE id=?", op.undo_of)
    return result
  }
  redoOperation(opId: string, opts: { id?: string; actor?: string; source?: string } = {}): any {
    return this.store.transaction(() => {
      const op = this.store.one('SELECT * FROM operations WHERE id=?', opId)
      if (!op) throw new StoryError('OP_NOT_FOUND', '操作记录不存在', 404)
      if (opts.id) {
        const existing = this.store.one('SELECT * FROM operations WHERE id=?', opts.id)
        if (existing) {
          const priorUndo = this.store.all('SELECT * FROM operations WHERE type=? AND undo_of=? AND redo_of=? AND seq<? ORDER BY seq DESC', 'undo', op.id, op.id, existing.seq)
          const replayInput = priorUndo.map(u => this.inverseInput(u, { ...opts, redoOf: op.id })).find(i => existing.request_fingerprint && operationFingerprint(i) === existing.request_fingerprint)
          if (replayInput) return this.inverseReceipt(this.replayExisting(replayInput)!, op.id)
          throw new StoryError('OP_ID_CONFLICT', '该操作编号已用于另一项提交，已拒绝重做', 409, { opId: existing.id })
        }
      }
      if (op.status === 'applied') return { opId, alreadyApplied: true, redoOpId: null, reverted: [], conflicts: [] }
      if (op.status === 'undone') {
        const undo = this.store.one("SELECT * FROM operations WHERE undo_of=? AND status='applied' ORDER BY seq DESC LIMIT 1", op.id)
        if (!undo) throw new StoryError('UNDO_NOT_FOUND', '找不到可重做的撤销记录', 409)
        const out = this.applyInverse(undo, 'undo', { ...opts, redoOf: op.id })
        this.store.run("UPDATE operations SET status='applied' WHERE id=?", op.id)
        return out
      }
      throw new StoryError('NOT_UNDONE', '该操作当前状态不可重做', 409)
    })
  }
  /** 按作者动作/运行撤回整组正式写入；每个字段仍只回退仍等于本组写入值的部分，后续无关手改保留并列冲突。 */
  undoGroup(workId: string, groupId: string, opts: { id?: string; actor?: string; source?: string } = {}): any {
    this.requireWork(workId)
    return this.store.transaction(() => {
      const ops = this.store.all("SELECT id FROM operations WHERE work_id=? AND group_id=? AND type<>'undo' AND status='applied' ORDER BY seq DESC", workId, groupId)
      if (!ops.length) return { groupId, undoneOpIds: [], undoOpIds: [], conflicts: [], alreadyUndone: true, reverted: [] }
      const undoneOpIds: string[] = [], undoOpIds: string[] = [], conflicts: any[] = [], reverted: any[] = [], revisions: any[] = []
      for (let i = 0; i < ops.length; i++) {
        const r = this.undoOperation(ops[i].id, { id: opts.id ? opts.id + '_' + i : undefined, actor: opts.actor, source: opts.source || 'undo_group' })
        undoneOpIds.push(ops[i].id); if (r.undoOpId) undoOpIds.push(r.undoOpId); if (r.conflicts?.length) conflicts.push(...r.conflicts); if (r.reverted?.length) reverted.push(...r.reverted); if (r.revisionId) revisions.push({ opId: r.undoOpId, revisionId: r.revisionId, revisionNumber: r.revisionNumber })
      }
      return { groupId, undoneOpIds, undoOpIds, conflicts, reverted, revisions, alreadyUndone: false }
    })
  }
  private inverseReceipt(res: OpResult<any>, originalOpId: string): any {
    const done = receiptOf(res)
    const redo = done.redoOf != null || done.reverted != null && res.opId !== originalOpId
    return { ...done, undoOpId: res.opId, originalOpId, ...(res.result?.undoneOperation ? { undoneOperation: res.result.undoneOperation, undoneType: res.result.undoneType } : {}) }
  }
  private inverseInput(op: any, opts: { id?: string; actor?: string; source?: string; redoOf?: string }): OpInput {
    const actor = opts.actor || 'author', source = opts.source || 'undo'
    const originalOpId = opts.redoOf ?? op.id
    return {
      id: opts.id, workId: op.work_id ?? undefined, type: 'undo', actor, source,
      summary: '撤销：' + (op.summary || op.type), undoOf: opts.redoOf ? undefined : op.id, redoOf: opts.redoOf ?? op.id,
      request: { direction: opts.redoOf ? 'redo' : 'undo', inverseOf: op.id, originalOpId, actor, source }
    }
  }
  private applyInverse(op: any, direction: 'undo', opts: { id?: string; actor?: string; source?: string; redoOf?: string }): any {
    const changes: Change[] = safeJson(op.changes_json, [])
    const input: OpInput = this.inverseInput(op, opts)
    const res = this.execute(input, (rec, opId) => {
      const reverted: any[] = [], conflicts: any[] = []
      const touchedParagraphs: string[] = [], touchedMaterials: string[] = []
      for (const c of changes) {
        if (!UNDOABLE.has(c.table)) continue
        if (c.table === 'paragraphs') touchedParagraphs.push(c.id)
        if (c.kind === 'update' && c.before && c.after) {
          const current = this.store.one('SELECT * FROM ' + c.table + ' WHERE id=?', c.id)
          if (!current) { conflicts.push({ table: c.table, id: c.id, reason: '对象已不存在', field: null }); continue }
          const revertFields: Record<string, any> = {}
          for (const f of Object.keys(c.after)) {
            if (!(f in c.before)) continue
            if (eq(current[f], c.after[f])) revertFields[f] = c.before[f]
            else if (c.table === 'paragraphs' && f === 'text' && typeof c.after.text === 'string' && typeof c.before.text === 'string' && typeof current.text === 'string') {
              // 旧采纳与新修订先后改在同一段的不同文字：先做字符级三方合并，只回退本操作涉及的片段，保留后续无关修改；重叠才列为冲突。
              const m = threeWayMerge(c.after.text, current.text, c.before.text)
              if (m.ok) { if (m.merged !== current.text) revertFields.text = m.merged }
              else conflicts.push({ table: c.table, id: c.id, field: f, reason: '该处的后续手改与要撤销的修改重叠，保留当前文字', current: current.text, wanted: c.before.text, conflicts: m.conflicts })
            } else if (!eq(current[f], c.before[f])) conflicts.push({ table: c.table, id: c.id, field: f, reason: '该处已被之后的修改改变', current: current[f], expected: c.after[f], wanted: c.before[f] })
          }
          if (Object.keys(revertFields).length) {
            rec.update(c.table, c.id, revertFields, { touch: true })
            if (c.table === 'materials') touchedMaterials.push(c.id)
            reverted.push({ table: c.table, id: c.id, fields: Object.keys(revertFields) })
          }
        } else if (c.kind === 'insert' && c.after) {
          const current = this.store.one('SELECT * FROM ' + c.table + ' WHERE id=?', c.id)
          if (!current) { conflicts.push({ table: c.table, id: c.id, field: null, reason: '对象已不存在' }); continue }
          const diffs = Object.keys(c.after).filter(f => !['version', 'updated_at'].includes(f) && !eq(current[f], c.after![f]))
          if (diffs.length) { conflicts.push({ table: c.table, id: c.id, field: diffs[0], reason: '新增后又被修改，保留改动并列入冲突', fields: diffs }); continue }
          // 资料版本是历史证据：撤销/重做资料正文不删除旧版；下面为新恢复内容追加新版本，保持当前version必有对应快照。
          if (c.table === 'material_versions' && (op.type === 'update_material' || op.type === 'undo' || op.type === 'redo')) { continue }
          rec.remove(c.table, c.id); reverted.push({ table: c.table, id: c.id, removed: true })
        } else if (c.kind === 'delete' && c.before) {
          const current = this.store.one('SELECT * FROM ' + c.table + ' WHERE id=?', c.id)
          if (current) {
            const diffs = Object.keys(c.before).filter(f => !['version', 'updated_at'].includes(f) && !eq(current[f], c.before![f]))
            if (diffs.length) { conflicts.push({ table: c.table, id: c.id, field: diffs[0], reason: '删除位置已被新对象占用' }); continue }
            reverted.push({ table: c.table, id: c.id, alreadyRestored: true })
          } else { rec.insert(c.table, c.before); reverted.push({ table: c.table, id: c.id, restored: true }) }
        }
      }
      for (const mid of [...new Set(touchedMaterials)]) {
        const m = this.store.one('SELECT * FROM materials WHERE id=?', mid)
        if (m && !this.store.one('SELECT id FROM material_versions WHERE material_id=? AND version=?', mid, m.version)) rec.insert('material_versions', { id: newId('mv'), material_id: mid, version: m.version, title: m.title, body: m.body, source_url: m.source_url, file_path: m.file_path, created_at: nowIso(), op_id: opId })
      }
      const workId = op.work_id
      if (workId && touchedParagraphs.length) {
        for (const pid of [...new Set(touchedParagraphs)]) {
          const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', pid)
          if (p) { this.enqueueSync(rec, workId, 'index_paragraph' + '_restore', pid, p.version, opId); if (this.evidenceReconciler) this.evidenceReconciler(rec, pid, p.deleted_at ? null : p.text, opId, workId) }
        }
      }
      return { reverted, conflicts, undoneOperation: op.id, undoneType: op.type, workId }
    })
    this.store.run("UPDATE operations SET status='undone' WHERE id=?", op.id)
    return this.inverseReceipt(res, op.id)
  }

  /** 重建某修订时的作品/章节/段落状态（重放截至该修订的操作变更）。 */
  stateAtRevision(workId: string, revisionId: string): { works: Map<string, any>; chapters: Map<string, any>; paragraphs: Map<string, any> } {
    const rev = this.store.one('SELECT * FROM revisions WHERE id=? AND work_id=?', revisionId, workId)
    if (!rev) throw new StoryError('REVISION_NOT_FOUND', '修订不存在', 404)
    const works = new Map<string, any>(), chapters = new Map<string, any>(), paragraphs = new Map<string, any>()
    const ops = this.store.all('SELECT * FROM operations WHERE work_id=? AND seq<=? ORDER BY seq', workId, rev.op_seq)
    for (const op of ops) {
      for (const c of safeJson<Change[]>(op.changes_json, [])) {
        const map = c.table === 'works' ? works : c.table === 'chapters' ? chapters : c.table === 'paragraphs' ? paragraphs : null
        if (!map) continue
        if (c.kind === 'insert' || c.kind === 'update') {
          if (c.kind === 'insert') map.set(c.id, { ...c.after })
          else { const row = map.get(c.id); if (row && c.after) for (const [k, v] of Object.entries(c.after)) row[k] = v }
        } else if (c.kind === 'delete') map.delete(c.id)
      }
    }
    return { works, chapters, paragraphs }
  }

  restoreRevision(workId: string, revisionId: string, opts: { opId?: string; actor?: string; source?: string } = {}): any {
    const pre: OpInput = { id: opts.opId, workId, type: 'restore_revision', actor: opts.actor || 'author', source: opts.source || 'restore', request: { workId, revisionId, actor: opts.actor || 'author', source: opts.source || 'restore' } }
    const replay = this.replayExisting(pre); if (replay) return receiptOf(replay)
    this.requireWork(workId)
    const targetRev = this.store.one('SELECT * FROM revisions WHERE id=? AND work_id=?', revisionId, workId)
    if (!targetRev) throw new StoryError('REVISION_NOT_FOUND', '修订不存在', 404)
    const state = this.stateAtRevision(workId, revisionId)
    const targetWork = state.works.get(workId)
    if (!targetWork) throw new StoryError('REVISION_EMPTY', '无法重建目标修订状态', 409)
    const res = this.execute({ ...pre, summary: '整书回退到修订 #' + targetRev.number }, (rec, opId) => {
      const changedParagraphs = new Set<string>()
      const curWork = this.store.one('SELECT * FROM works WHERE id=?', workId)!
      const workFields: Record<string, any> = {}
      for (const f of ['title', 'description', 'settings_json']) if (!eq(curWork[f], targetWork[f])) workFields[f] = targetWork[f]
      if (Object.keys(workFields).length) rec.update('works', workId, workFields, { touch: true })
      const curChapters = new Map<string, any>(this.store.all('SELECT * FROM chapters WHERE work_id=?', workId).map(r => [r.id, r]))
      const curParas = new Map<string, any>(this.store.all('SELECT * FROM paragraphs WHERE work_id=?', workId).map(r => [r.id, r]))
      const chFields = ['title', 'volume', 'order_index', 'preamble', 'heading_raw', 'locked', 'deleted_at', 'source_anchor']
      const pFields = ['chapter_id', 'order_index', 'text', 'locked', 'origin', 'deleted_at', 'source_anchor']
      for (const [id, t] of state.chapters) {
        const cur = curChapters.get(id)
        if (!cur) { rec.insert('chapters', { ...t }); continue }
        const patch: Record<string, any> = {}
        for (const f of chFields) if (!eq(cur[f], t[f])) patch[f] = t[f]
        if (Object.keys(patch).length) rec.update('chapters', id, patch, { touch: true })
      }
      for (const [id, t] of state.paragraphs) {
        const cur = curParas.get(id)
        if (!cur) { rec.insert('paragraphs', { ...t, version: Math.max(1, t.version) }); changedParagraphs.add(id); continue }
        const patch: Record<string, any> = {}
        for (const f of pFields) if (!eq(cur[f], t[f])) patch[f] = t[f]
        if (Object.keys(patch).length) { rec.update('paragraphs', id, patch, { touch: true }); changedParagraphs.add(id) }
      }
      for (const [id] of curChapters) if (!state.chapters.has(id)) rec.remove('chapters', id)
      for (const [id] of curParas) if (!state.paragraphs.has(id)) { rec.remove('paragraphs', id); changedParagraphs.add(id) }
      for (const pid of changedParagraphs) {
        const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', pid)
        if (p) {
          this.enqueueSync(rec, workId, 'index_paragraph', pid, p.version, opId)
          if (this.evidenceReconciler) this.evidenceReconciler(rec, pid, p.deleted_at ? null : p.text, opId, workId)
        }
      }
      return { restoredFrom: revisionId, changedParagraphs: [...changedParagraphs], workTitle: targetWork.title }
    })
    return receiptOf(res)
  }

  deleteWork(workId: string): any {
    const res = this.execute({ workId, type: 'delete_work', summary: '删除作品', makeRevision: false }, rec => {
      rec.update('works', workId, { deleted_at: nowIso() })
      return { workId, deleted: true }
    })
    return res.result
  }

  diffText(base: string, next: string): any { return { base, next, parts: lineDiff(base, next) } }
  threeWay(base: string, current: string, candidate: string): any { return threeWayMerge(base, current, candidate) }
  sentences(text: string): any[] { return splitSentences(text).map(s => ({ start: s.start, end: s.end, text: s.text })) }
}

import * as fs from 'node:fs'
function requireFs(): typeof fs { return fs }
export { StorageError, TextError }
