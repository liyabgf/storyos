import { StoryError, receiptOf } from './work-service.ts'
import { extractJson } from '../host/llm-client.ts'
import { newId, nowIso, safeJson, sha256 } from './text.ts'
import { RoleCaller } from '../host/r431-model.ts'

const EDIT_KINDS = ['ban_expression', 'prefer_expression', 'example', 'counterexample', 'word_choice', 'before_after', 'style_note']

/** R43.1 作者长期经验：观察只能从真实差异产生；重新认识只读原文；共享、方法与迁移显式可控。 */
export class LearningService {
  readonly store: any; readonly caller: RoleCaller
  constructor(readonly svc: any, readonly llm: any, readonly config: any = {}) { this.store = svc.works.store; this.caller = new RoleCaller(this.store, llm, config, (svc as any).dialogueMaterials) }

  // ─────────── 从实际改稿差异形成观察 ───────────
  collectAuthorEdits(workId: string, limit = 24): any[] {
    this.svc.works.requireWork(workId)
    const rows = this.store.all("SELECT id,seq,type,actor,source,summary,created_at,changes_json FROM operations WHERE work_id=? AND type='save_paragraph' AND actor='author' ORDER BY seq DESC LIMIT ?", workId, Math.max(limit * 2, 20))
    const out: any[] = []
    for (const op of rows) {
      if (String(op.source || '').startsWith('chat')) continue
      const changes: any[] = safeJson<any[]>(op.changes_json, [])
      for (const ch of changes) if (ch.table === 'paragraphs' && ch.kind === 'update' && typeof ch.before?.text === 'string' && typeof ch.after?.text === 'string' && ch.before.text.trim() && ch.after.text.trim() && ch.before.text !== ch.after.text) { out.push({ operationId: op.id, revisionId: this.store.one('SELECT revision_id FROM operations WHERE id=?', op.id)?.revision_id || null, seq: op.seq, paragraphId: ch.id, beforeText: ch.before.text, afterText: ch.after.text, source: op.source || 'editor', summary: op.summary || '', createdAt: op.created_at }); break }
      if (out.length >= limit) break
    }
    return out
  }

  /** 不按每个按键调用；只有作者主动问（或下一次相关委托明确需要）时才读真实修订，不预填任何结论。 */
  async discoverEditObservations(workId: string, opts: { query?: string; limit?: number } = {}): Promise<any> {
    this.svc.works.requireWork(workId)
    const edits = this.collectAuthorEdits(workId, Math.max(2, Math.min(30, Number(opts.limit) || 20)))
    if (edits.length < 2) return { observations: [], editsExamined: edits.length, modelCalls: 0, reason: '可比较的作者实际改稿不足两次，不能据此声称稳定倾向。' }
    const system = ['你是 StoryOS 的修订观察助手。你只分析下面给出的作者真实改前→改后记录，回答作者的问题；不得补造未提供的改稿、偏好或理由。','只有多次修改呈现出可复核的共同编辑选择时才提出暂定观察；若主要只是错字、标点、事实勘误，或方向不一致，应返回空 observations。要主动寻找反例：哪次改稿朝相反方向处理。','观察不是规则，不能直接长期生效；由作者之后决定本书照做、只限场景、一次例外或驳回。只输出 JSON：{"observations":[{"kind":"ban_expression|prefer_expression|example|counterexample|word_choice|before_after|style_note","content":"可被作者否掉的暂定倾向","evidenceOperationIds":["真实opId"],"counterexampleOperationIds":["真实opId（若有）"],"uncertainty":"仍不能确定的地方"}]}。没有稳定模式给 {"observations":[]}。'].join('\n')
    const prompt = ['【作者问题】' + (opts.query || '我最近老在改什么？有哪些可复核的改法？'), '【作品】《' + this.svc.works.requireWork(workId).title + '》', '【真实修订记录（只会来自作者手动保存；按时间倒序，仅这些证据可引用）】\n' + edits.map((e: any, i: number) => '#' + (i + 1) + ' op=' + e.operationId + ' paragraph=' + e.paragraphId + '\n改前：' + e.beforeText + '\n改后：' + e.afterText).join('\n\n')].join('\n\n')
    const comp = await this.caller.call({ workId, role: 'edit-observer', purpose: 'edit_observations', system, prompt, maxTokens: 3500 })
    // 哪怕是“没有发现”也要检查调用确实携带本次真实修订，而不是既有结论。
    const raw = extractJson<any>(comp.text); const editMap = new Map<string, any>(edits.map((e: any) => [e.operationId, e]))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.observations)) return { observations: [], editsExamined: edits.length, modelCalls: 1, invalidResult: true, reason: '观察模型没有返回合法结构，不写入任何偏好或观察。', runId: comp.runId }
    const created: any[] = []
    if (editMap.size) for (const it of raw.observations) {
      const ids = (Array.isArray(it.evidenceOperationIds) ? it.evidenceOperationIds : []).map(String).filter((id: string) => editMap.has(id)); const content = String(it.content || '').trim().slice(0, 500); if (!ids.length || !content) continue
      const primary = editMap.get(ids[0])!; const evidence = ids.map((id: string) => { const e = editMap.get(id)!; return { operationId: e.operationId, revisionId: e.revisionId, paragraphId: e.paragraphId, beforeText: e.beforeText, afterText: e.afterText } })
      const counterexamples = (Array.isArray(it.counterexampleOperationIds) ? it.counterexampleOperationIds : []).map(String).filter((id: string) => editMap.has(id) && !ids.includes(id) || false).map((id: string) => { const e = editMap.get(id)!; return { operationId: e.operationId, revisionId: e.revisionId, paragraphId: e.paragraphId, beforeText: e.beforeText, afterText: e.afterText } })
      const kind = EDIT_KINDS.includes(it.kind) ? it.kind : 'style_note'
      const res = this.svc.library.createObservation(workId, { kind, content, beforeText: primary.beforeText, afterText: primary.afterText, evidence, counterexamples, source: 'version_diff' })
      created.push({ ...res, uncertainty: String(it.uncertainty || '').slice(0, 300), runId: comp.runId })
    }
    return { observations: created, editsExamined: edits.length, modelCalls: 1, usage: comp.usage || {}, runId: comp.runId, notRules: true }
  }

  // ─────────── 从只读原文重新认识人物 ───────────
  async rereadCharacter(workId: string, entityId: string): Promise<any> {
    const work = this.svc.works.requireWork(workId); const entity = this.svc.world.requireEntity(workId, entityId, ['character'])
    const snap = this.svc.works.getSnapshot(workId); const appearances: any[] = []
    for (const ch of snap.chapters) for (const p of ch.paragraphs) if (String(p.text || '').includes(entity.name)) appearances.push({ paragraphId: p.id, chapterId: ch.id, chapterTitle: ch.title, paragraphOrder: p.orderIndex, version: p.version, text: p.text })
    if (!appearances.length) throw new StoryError('NO_APPEARANCE_SOURCE', '正文中没有该人物出场的原文，无法凭旧评价重新认识', 409, { entityId })
    // 新会话上下文完全从零构造：不读取旧 summary、旧 habits/claims、旧偏好、旧模型评价或标签；只带人物姓名和真正出场原文。
    const system = ['你从空会话第一次读这部作品，只为了重新认识这个人物。输入只有人物姓名与TA实际出场的原文；任何旧评价、摘要、性格标签、写作方法都不在本轮材料里。','请只依据原文判断：人物做了什么、说了什么、其他人如何称呼；不要把一次举动写成固定人格。每条观察给出逐字原句与段落ID，证据不足写不确定。','只输出 JSON：{"conclusion":"基于原文的独立认识","traits":[{"trait":"倾向/特征","quote":"逐字原句","paragraphId":"真实ID"}],"uncertainties":["不确定处"]}。不得改变任何作品设定。'].join('\n')
    const prompt = ['【人物姓名】' + entity.name, '【只读出场原文｜共 ' + appearances.length + ' 段】\n' + appearances.map((a: any) => '[段落 ' + a.paragraphId + '｜' + a.chapterTitle + '｜v' + a.version + '] ' + a.text).join('\n\n')].join('\n\n')
    const comp = await this.caller.call({ workId, role: 'fresh-reader', purpose: 'reread_character', system, prompt, maxTokens: 2800 })
    const raw = extractJson<any>(comp.text); if (!raw || typeof raw !== 'object') throw new StoryError('INVALID_REREAD_RESULT', '重新认识没有返回可解析结果；旧评价未被修改', 502)
    const byId = new Map<string, any>(appearances.map((a: any) => [a.paragraphId, a])); const evidence: any[] = []
    for (const t of Array.isArray(raw.traits) ? raw.traits : []) { const a = byId.get(String(t.paragraphId || '')); if (a && typeof t.quote === 'string' && t.quote && a.text.includes(t.quote)) evidence.push({ trait: String(t.trait || '').slice(0, 200), quote: t.quote, paragraphId: a.paragraphId, version: a.version }) }
    const resultId = newId('reread'), now = nowIso(); const conclusion = String(raw.conclusion || '').slice(0, 3000)
    this.store.run('INSERT INTO reread_results(id,work_id,entity_id,run_id,conclusion,evidence_json,old_eval_compared,message_id,provider,model,usage_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', resultId, workId, entityId, comp.runId, conclusion, JSON.stringify(evidence), 0, null, comp.provider || null, comp.model || null, JSON.stringify(comp.usage || {}), now)
    return { rereadId: resultId, entityId, name: entity.name, conclusion, evidence, uncertainties: Array.isArray(raw.uncertainties) ? raw.uncertainties.map(String) : [], sourceParagraphIds: appearances.map((a: any) => a.paragraphId), runId: comp.runId, oldEvaluationIncluded: false, authoritativeChanged: false, usage: comp.usage || {} }
  }
  getReread(id: string): any { const r = this.store.one('SELECT * FROM reread_results WHERE id=?', id); if (!r) throw new StoryError('REREAD_NOT_FOUND', '重新认识结果不存在', 404); return { ...r, evidence: safeJson<any[]>(r.evidence_json, []), oldEvaluationIncluded: false } }
  /** 只有独立新结论形成后才并排看旧判断；这里只读，不改写原决定。 */
  compareReread(id: string): any { const r = this.getReread(id); const oldEvaluations = this.store.all("SELECT id,channel,content,source_quote,created_at FROM claims WHERE work_id=? AND status='active' AND holder_id=? AND channel IN ('trait','behavior','self_explanation','believes','misbelieves')", r.work_id, r.entity_id).map((c: any) => ({ ...c, role: '旧模型/旧记录评价（仅对照）' })); const oldMethods = this.store.all('SELECT id,title,purpose,version,updated_at FROM method_assets WHERE source_work_id=?', r.work_id).map((m: any) => ({ ...m, role: '旧方法（仅对照）' })); this.store.run('UPDATE reread_results SET old_eval_compared=1 WHERE id=?', id); return { rereadId: id, independentConclusion: r.conclusion, newEvidence: r.evidence, oldEvaluations, oldMethods, comparedAfterIndependentResult: true, oldEvaluationsUsedInReread: false } }

  // ─────────── 明确共享资料（可撤销、临时、独立副本） ───────────
  createMaterialShare(input: { materialId: string; targetWorkId: string; mode?: 'revocable' | 'temporary'; ttlMs?: number; createdByMessageId?: string }): any {
    const m = this.store.one('SELECT * FROM materials WHERE id=?', input.materialId); if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '资料不存在', 404)
    if (!m.work_id) throw new StoryError('SHARE_NEEDS_OWNER', '只有明确归属某书的资料才可定向共享', 400)
    this.svc.works.requireWork(input.targetWorkId); if (m.work_id === input.targetWorkId) throw new StoryError('SHARE_SAME_WORK', '共享目标不能是来源书', 400)
    const mode = input.mode === 'temporary' ? 'temporary' : 'revocable'; const existing = this.store.one("SELECT * FROM material_shares WHERE material_id=? AND target_work_id=? AND status='active'", input.materialId, input.targetWorkId); if (existing) return { ...existing, reused: true }
    const id = newId('share'), now = nowIso(), expiresAt = mode === 'temporary' ? new Date(Date.now() + Math.max(1000, Number(input.ttlMs) || 60000)).toISOString() : null
    this.store.run('INSERT INTO material_shares(id,material_id,source_work_id,target_work_id,mode,status,created_at,created_by_message_id,expires_at) VALUES(?,?,?,?,?,?,?,?,?)', id, m.id, m.work_id, input.targetWorkId, mode, 'active', now, input.createdByMessageId ?? null, expiresAt)
    return { ...this.store.one('SELECT * FROM material_shares WHERE id=?', id), reused: false }
  }
  revokeMaterialShare(shareId: string): any { const s = this.store.one('SELECT * FROM material_shares WHERE id=?', shareId); if (!s) throw new StoryError('SHARE_NOT_FOUND', '共享记录不存在', 404); if (s.status === 'active') this.store.run("UPDATE material_shares SET status='revoked',revoked_at=? WHERE id=?", nowIso(), shareId); return this.store.one('SELECT * FROM material_shares WHERE id=?', shareId) }
  listMaterialShares(workId: string): any[] { return this.store.all('SELECT * FROM material_shares WHERE source_work_id=? OR target_work_id=? ORDER BY created_at DESC', workId, workId) }
  /** 目标书获得独立副本：之后来源撤回、改字都不影响副本；副本本身仍受目标书自己的作用域保护。 */
  copySharedMaterial(shareId: string, targetWorkId: string): any {
    const s = this.store.one('SELECT * FROM material_shares WHERE id=?', shareId); if (!s) throw new StoryError('SHARE_NOT_FOUND', '共享记录不存在', 404); if (s.target_work_id !== targetWorkId) throw new StoryError('SHARE_WRONG_TARGET', '共享不属于该书', 403)
    // 临时引用首次合法读取后可为 consumed；到期判断必须同时覆盖 active 与 consumed，不能因已读过就永久可复制。
    if ((s.status === 'active' || s.status === 'consumed') && s.expires_at && String(s.expires_at) <= nowIso()) { this.store.run("UPDATE material_shares SET status='expired' WHERE id=? AND status IN ('active','consumed')", shareId); s.status = 'expired' }
    if (s.status === 'expired') throw new StoryError('SHARE_EXPIRED', '临时引用已到期，不能再读取或复制', 403)
    if (s.status !== 'active' && s.status !== 'consumed') throw new StoryError('SHARE_REVOKED', '共享已收回，不能再读取或复制', 403)
    const m = this.store.one('SELECT * FROM materials WHERE id=?', s.material_id); if (!m) throw new StoryError('MATERIAL_NOT_FOUND', '来源资料已不存在', 404)
    const r = this.svc.library.addMaterial({ workId: targetWorkId, title: String(m.title), kind: m.kind, body: m.body, sourceUrl: m.source_url || undefined, data: { ...safeJson<any>(m.data_json, {}), independentCopy: { fromShareId: s.id, fromMaterialId: m.id, copiedAt: nowIso(), sourceVersion: m.version } }, visibility: 'work', origin: 'shared_copy' })
    return { ...r, independent: true, sourceMaterialId: m.id, sourceVersion: m.version, targetWorkId }
  }

  // ─────────── 可迁移方法（只带做法，不默认带原私稿） ───────────
  saveMethod(sourceWorkId: string | null, input: { title: string; purpose: string; applicability?: string; materialsNeeded?: string[]; steps?: string[]; failures?: string[]; counterexamples?: string[]; originMessageId?: string; meta?: any }): any {
    if (sourceWorkId) this.svc.works.requireWork(sourceWorkId); const title = String(input.title || '').trim(), purpose = String(input.purpose || '').trim(); if (!title || !purpose) throw new StoryError('BAD_REQUEST', '方法需要名称和用途', 400)
    // 方法只存抽象步骤/适用条件/失败，不复制原作品段落、人物画像或凭据；如模型误塞整段原文，由作者可见字段与导出范围控制。
    const id = newId('meth'), now = nowIso(), arr = (v: any) => Array.isArray(v) ? v.map(String) : []
    const steps = arr(input.steps).filter(Boolean); if (!steps.length) steps.push(purpose)
    this.store.run('INSERT INTO method_assets(id,source_work_id,title,purpose,applicability,materials_needed_json,steps_json,failures_json,counterexamples_json,status,version,created_at,updated_at,origin_message_id,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, sourceWorkId, title, purpose, String(input.applicability || ''), JSON.stringify(arr(input.materialsNeeded)), JSON.stringify(steps), JSON.stringify(arr(input.failures)), JSON.stringify(arr(input.counterexamples)), 'active', 1, now, now, input.originMessageId ?? null, JSON.stringify(input.meta || {}))
    return this.getMethod(id)
  }
  private mapMethod(r: any): any { return { ...r, materialsNeeded: safeJson<any[]>(r.materials_needed_json, []), steps: safeJson<any[]>(r.steps_json, []), failures: safeJson<any[]>(r.failures_json, []), counterexamples: safeJson<any[]>(r.counterexamples_json, []), meta: safeJson<any>(r.meta_json, {}) } }
  getMethod(id: string): any { const r = this.store.one('SELECT * FROM method_assets WHERE id=?', id); if (!r) throw new StoryError('METHOD_NOT_FOUND', '方法不存在', 404); return this.mapMethod(r) }
  listMethods(workId?: string | null): any[] { return (workId ? this.store.all('SELECT * FROM method_assets WHERE source_work_id=? ORDER BY created_at DESC', workId) : this.store.all('SELECT * FROM method_assets ORDER BY created_at DESC')).map((r: any) => this.mapMethod(r)) }
  /**
   * 更新本书拥有的方法。对 targetWorkId 只是借来的引用：原件只读，不写回来源书；作者在借阅书里的修订会另存为该书拥有的独立副本，
   * 同时撤回本次借阅引用，避免旧步骤继续进入此书后续请求。原件与其他书不受影响，之后撤回原件也不影响这份独立副本。
   */
  updateMethod(id: string, fields: { title?: string; purpose?: string; applicability?: string; materialsNeeded?: string[]; steps?: string[]; failures?: string[]; counterexamples?: string[] }, opts: { workId?: string } = {}): any {
    const m = this.getMethod(id); const target = opts.workId ? String(opts.workId) : null
    if (target) {
      this.svc.works.requireWork(target)
      const license = this.store.one("SELECT * FROM method_licenses WHERE method_id=? AND target_work_id=? AND status='active'", id, target)
      if (license) {
        const now = nowIso(); const next = {
          title: fields.title !== undefined ? String(fields.title) : m.title, purpose: fields.purpose !== undefined ? String(fields.purpose) : m.purpose, applicability: fields.applicability !== undefined ? String(fields.applicability) : m.applicability,
          materialsNeeded: fields.materialsNeeded !== undefined ? fields.materialsNeeded : m.materialsNeeded, steps: fields.steps !== undefined ? fields.steps : m.steps, failures: fields.failures !== undefined ? fields.failures : m.failures, counterexamples: fields.counterexamples !== undefined ? fields.counterexamples : m.counterexamples,
        }
        const copy = this.saveMethod(target, { ...next, originMessageId: m.origin_message_id || undefined, meta: { ...(m.meta || {}), forkedFromMethodId: m.id, forkedFromSourceWorkId: m.source_work_id || null, forkedFromVersion: m.version, forkedAt: now, originalLicenseId: license.id } })
        this.revokeMethodLicense(license.id)
        return { ...copy, editedCopy: true, forkedFromMethodId: m.id, revokedLicenseId: license.id, originalUnchanged: true }
      }
      if (m.source_work_id !== target) throw new StoryError('METHOD_READONLY', '借阅许可已撤回或不属于当前作品；不能修改来源书的方法', 403)
    }
    this.store.run('UPDATE method_assets SET title=?,purpose=?,applicability=?,materials_needed_json=?,steps_json=?,failures_json=?,counterexamples_json=?,version=version+1,updated_at=? WHERE id=?', fields.title !== undefined ? String(fields.title) : m.title, fields.purpose !== undefined ? String(fields.purpose) : m.purpose, fields.applicability !== undefined ? String(fields.applicability) : m.applicability, JSON.stringify(fields.materialsNeeded || m.materialsNeeded), JSON.stringify(fields.steps || m.steps), JSON.stringify(fields.failures || m.failures), JSON.stringify(fields.counterexamples || m.counterexamples), nowIso(), id); return this.getMethod(id)
  }

  /** borrow=可撤销的跨书引用；copy=独立副本，上游后续修改/删除不影响。 */
  grantMethod(methodId: string, targetWorkId: string, mode: 'borrow' | 'copy' = 'borrow'): any {
    const m = this.getMethod(methodId); this.svc.works.requireWork(targetWorkId); if (m.source_work_id === targetWorkId) throw new StoryError('METHOD_SAME_WORK', '目标已是方法所属书', 400)
    if (mode === 'copy') { const id = newId('meth'), now = nowIso(); this.store.run('INSERT INTO method_assets(id,source_work_id,title,purpose,applicability,materials_needed_json,steps_json,failures_json,counterexamples_json,status,version,created_at,updated_at,origin_message_id,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, targetWorkId, m.title, m.purpose, m.applicability, JSON.stringify(m.materialsNeeded), JSON.stringify(m.steps), JSON.stringify(m.failures), JSON.stringify(m.counterexamples), 'active', 1, now, now, m.origin_message_id, JSON.stringify({ ...m.meta, copiedFromMethodId: m.id, copiedAt: now, sourceVersion: m.version })); return { ...this.getMethod(id), modeUsed: 'copy', originMethodId: m.id } }
    const existing = this.store.one("SELECT * FROM method_licenses WHERE method_id=? AND target_work_id=? AND status='active'", methodId, targetWorkId); if (existing) return { ...existing, reused: true, modeUsed: 'borrow' }
    const now = nowIso(); const revoked = this.store.one("SELECT * FROM method_licenses WHERE method_id=? AND target_work_id=? AND status='revoked' ORDER BY created_at DESC LIMIT 1", methodId, targetWorkId)
    // 同一(方法,目标书)只保留一条许可记录：撤回后再次明确借用是恢复同一许可，保留历史 id 且不与旧 revoked 行冲突。
    if (revoked) { this.store.run("UPDATE method_licenses SET status='active', revoked_at=NULL, mode='borrow', created_at=? WHERE id=?", now, revoked.id); return { license: this.store.one('SELECT * FROM method_licenses WHERE id=?', revoked.id), method: m, modeUsed: 'borrow', reactivated: true } }
    const id = newId('mlic'); this.store.run('INSERT INTO method_licenses(id,method_id,target_work_id,mode,status,created_at) VALUES(?,?,?,?,?,?)', id, methodId, targetWorkId, 'borrow', 'active', now); return { license: this.store.one('SELECT * FROM method_licenses WHERE id=?', id), method: m, modeUsed: 'borrow' }
  }
  revokeMethodLicense(licenseId: string): any { const l = this.store.one('SELECT * FROM method_licenses WHERE id=?', licenseId); if (!l) throw new StoryError('LICENSE_NOT_FOUND', '方法授权不存在', 404); if (l.status === 'active') this.store.run("UPDATE method_licenses SET status='revoked',revoked_at=? WHERE id=?", nowIso(), licenseId); return this.store.one('SELECT * FROM method_licenses WHERE id=?', licenseId) }
  /** 当前书真正可取材的方法：自己保存的 + 有效借用的；独立副本只是自己的方法。不含其他书的人物/私稿/凭据。 */
  effectiveMethods(workId: string): any[] { const own = this.listMethods(workId); const borrowed = this.store.all("SELECT l.id AS licenseId, l.mode AS licenseMode, m.* FROM method_licenses l JOIN method_assets m ON m.id=l.method_id WHERE l.target_work_id=? AND l.status='active' ORDER BY l.created_at", workId).map((r: any) => ({ ...this.mapMethod(r), licenseId: r.licenseId, borrowed: true })); return [...own.map((m: any) => ({ ...m, borrowed: false })), ...borrowed] }
  renderMethodsForPrompt(workId: string): string { const ms = this.effectiveMethods(workId); if (!ms.length) return ''; return ms.map((m: any) => '- ' + m.title + '（' + (m.borrowed ? '可撤回借用' : '本书方法') + '）：用途 ' + m.purpose + (m.applicability ? '；适用 ' + m.applicability : '') + '；所需材料 ' + (m.materialsNeeded || []).join('、') + '；步骤 ' + (m.steps || []).join(' → ') + ((m.failures || []).length ? '；已知失败 ' + m.failures.join('；') : '') + ((m.counterexamples || []).length ? '；反例 ' + m.counterexamples.join('；') : '')).join('\n') }
}
