import { WorkService, StoryError } from '../domain/work-service.ts'
import type { WorldService } from '../domain/world-service.ts'
import { renderPreferencesPrompt, type LibraryService } from '../domain/library-service.ts'
import { newId, nowIso, sha256, safeJson } from '../domain/text.ts'
import { LlmClient, extractJson, LlmCallError } from './llm-client.ts'
import type { ExploreService } from './explore-service.ts'
import type { AgentService } from './agent-service.ts'
import type { HostServices } from './read-tools.ts'
import { candidateModelGate } from './model-visibility.ts'
import { resolveDeliveryReceiver } from './receiver-identity.ts'

const ROLE_LABEL: Record<string, string> = { lead: '主创', editor: '专业审读', 'beta-reader': '独立试读读者', reader: '模拟读者', 'fact-check': '史实核对者', factcheck: '史实核对者', continuity: '连贯性审读', character: '角色', outline: '大纲助手', simulator: '推演助手' }

export class AssistantExtras {
  readonly store: any
  private controllers = new Map<string, AbortController>()
  constructor(readonly svc: HostServices, readonly llm: LlmClient, readonly explore: ExploreService, readonly agent: AgentService, readonly config: any) { this.store = svc.works.store; this.works = svc.works; this.world = svc.world; this.library = svc.library }
  readonly works: WorkService; readonly world: WorldService; readonly library: LibraryService
  attach(_api: any): void { /* 路由已由 StoryAPI.setExtras 调用 define 注册 */ }
  dispose(): void { for (const [id, ac] of this.controllers) { try { ac.abort('插件卸载') } catch {} this.controllers.delete(id) } }
  /** 审稿/核对上下文的记录行必须带归属：听过属于听者、说过属于说者，事实主体来自 entityId；否则模型只能看到无主记录。 */
  private claimNameMap(chars: any[]): Map<string, string> {
    const names = new Map<string, string>(); for (const c of chars) names.set(c.id, c.name)
    names.set('reader', '读者'); names.set('author', '作者'); names.set('world', '客观世界')
    return names
  }
  private claimAttribution(c: any, names: Map<string, string>): string {
    const who = (id: any) => { const key = String(id ?? ''); return names.get(key) || key || '未标注' }
    const holder = c.holderId ? who(c.holderId) : ''
    const subject = c.entityId && c.entityId !== c.holderId ? who(c.entityId) : ''
    const role = c.channel === 'heard' ? '听到者' : c.channel === 'said' ? '说话者' : c.channel === 'reader_seen' ? '可见范围归于' : c.channel === 'fact' ? '事实主体' : '归属'
    let out = ''
    if (holder) out += '｜' + role + '：' + holder
    if (subject) out += '｜对象或事实主体：' + subject
    return out
  }

  private async callRole(input: { workId?: string | null; role: string; purpose: string; system: string; messages: any[]; tools?: any[]; timeoutMs?: number; batchId?: string | null; candidateId?: string | null }): Promise<{ text: string; runId: string; callId: string; usage: any; durationMs: number }> {
    const runId = newId('run'); const started = nowIso(); const t0 = Date.now(); const route = this.llm.resolveRoute()
    this.store.run('INSERT INTO runs(id,work_id,purpose,status,phase,role,provider,model,batch_id,candidate_id,created_at,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', runId, input.workId ?? null, input.purpose, 'running', 'thinking', input.role, route.provider, route.model, input.batchId ?? null, input.candidateId ?? null, started, started)
    const req = { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort ?? null, system: input.system, messages: input.messages, tools: input.tools ?? [] }
    const callId = newId('call')
    this.store.run('INSERT INTO llm_calls(id,run_id,work_id,role,purpose,seq,provider,model,request_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', callId, runId, input.workId ?? null, input.role, input.purpose, 1, route.provider, route.model, JSON.stringify(req), 'running', started)
    const ac = new AbortController(); this.controllers.set(runId, ac)
    const timeoutMs = input.timeoutMs ?? (Number(this.config.reviewCallTimeoutMs) || 180000)
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)])
    try {
      const comp = await this.llm.complete({ route, system: input.system, messages: input.messages, tools: input.tools, signal, purpose: 'storyos_' + input.purpose, sessionId: runId })
      const ms = Date.now() - t0
      this.store.run('UPDATE llm_calls SET response_text=?, tool_calls_json=?, usage_json=?, status=?, latency_ms=?, finished_at=? WHERE id=?', comp.text, JSON.stringify(comp.toolCalls), JSON.stringify(comp.usage || {}), 'done', ms, nowIso(), callId)
      this.store.run("UPDATE runs SET status='done', phase='done', finished_at=?, tokens_json=? WHERE id=?", nowIso(), JSON.stringify(comp.usage || {}), runId)
      return { text: comp.text, runId, callId, usage: comp.usage || {}, durationMs: ms }
    } catch (e: any) {
      const timeout = !ac.signal.aborted && signal.aborted
      const code = timeout ? 'TIMEOUT' : (ac.signal.aborted || e?.code === 'ABORTED' ? 'CANCELLED' : (e?.code || 'FAILED'))
      const msg = timeout ? '模拟/审读调用超时（' + timeoutMs + 'ms）' : String(e?.message || e).slice(0, 600)
      this.store.run('UPDATE llm_calls SET status=?, error=?, latency_ms=?, finished_at=? WHERE id=?', code === 'CANCELLED' ? 'cancelled' : 'error', msg, Date.now() - t0, nowIso(), callId)
      this.store.run('UPDATE runs SET status=?, error=?, finished_at=? WHERE id=?', code === 'CANCELLED' ? 'cancelled' : 'failed', msg, nowIso(), runId)
      throw new StoryError(code === 'TIMEOUT' ? 'MODEL_TIMEOUT' : 'MODEL_FAILED', msg, 504, { runId })
    } finally { this.controllers.delete(runId) }
  }

  // ───────────────────────── 审稿与试读 ─────────────────────────
  private reviewContext(workId: string, role: string, text: string, extra?: { upToPos?: number; instruction?: string; candidate?: any; chapterId?: string | null; paragraphId?: string | null }): { system: string; prompt: string } {
    const snap = this.works.getSnapshot(workId)
    const prefs = role === 'editor' ? this.library.effectivePreferences(workId, { chapterId: extra?.chapterId || null, paragraphId: extra?.paragraphId || null }) : []
    const truth = role === 'fact-check' ? this.world.listClaims(workId, { includeInactive: false }) : role === 'editor' ? this.world.listClaims(workId, { includeInactive: false }).filter((c: any) => ['fact', 'world_rule', 'said', 'reader_seen', 'disclosure'].includes(c.channel) && !['author_only', 'author_private', 'secret'].includes(String(c.meta?.visibility || ''))) : []
    const chars = role === 'fact-check' || role === 'editor' ? this.world.listEntities(workId, 'character') : []
    const claimNames = this.claimNameMap(chars)
    if (role === 'beta-reader' || role === 'reader') {
      return { system: '你是独立试读的模拟读者，只读过截至指定位置已公开的正文。你看不到大纲、世界真相、其他候选稿、作者私密或后续情节；不知道答案时保持不知道，可以依据已读文字形成暂时印象并说明依据。这是模拟反应，不是作者结论。', prompt: '【截至目前的可见正文】\n' + text + '\n\n【审读任务】' + (extra?.instruction || '读完以上内容，指出阅读中的真实感受与可能的困惑，但要具体到原句。') }
    }
    if (role === 'fact-check') {
      return { system: '你是独立的史实/设定核对者。你获准查看当前作品已登记的世界记录与设定，但只核对给定文稿是否与这些记录有明确冲突或缺少依据；不得把推测当事实，不得改写正文，也不得虚构记录中没有的内容。', prompt: '【已登记的当前作品世界资料（仅供核对）】\n人物：' + chars.map((c: any) => c.name + '：' + c.summary).join('；') + '\n记录：' + truth.map((c: any) => c.channel + this.claimAttribution(c, claimNames) + '｜' + c.content + (c.sourceQuote ? '（原文：' + c.sourceQuote + '）' : '')).join('；') + '\n\n【待核对文稿】\n' + text + '\n\n【核对任务】' + (extra?.instruction || '核对文稿与已登记记录是否冲突；未登记不等于错误，不能据此断言事实。') }
    }
    return { system: '你是独立的专业文学审读。可以指出原文具体句子、依据、风险、另一种读法、可选改法；允许没有问题，不要为了显得有用而挑错。你不改稿，不替作者决定。审稿意见用可回到原句的方式表达。', prompt: '【作者/委托方原文】\n' + text + '\n\n' + (extra?.instruction ? '【审读要求】' + extra.instruction + '\n' : '') + (prefs.length ? '【本轮生效的写作偏好（与对话、拟稿共用同义规则；判断是否违背时可参考）】\n' + renderPreferencesPrompt(prefs) + '\n' : '') + (truth.length ? '【设定与情节记录（仅用于核对连贯性；未登记者不一定错）】\n' + truth.slice(0, 40).map((c: any) => c.channel + this.claimAttribution(c, claimNames) + '：' + String(c.content).slice(0, 160)).join('\n') + '\n' : '') + '\n请先默读，再输出严格 JSON：{"opinions":[{"stance":"objection"或"support"或"no_issue","quotedSentence":"必须逐字摘自上面待审原文的原句；若无具体原句可为空","reason":"依据与理由","risk":"可能造成的阅读风险，没有可为空","alternative":"另一种读法，没有可为空","suggestion":"可选改法，没有可为空"}]}。没有需要指出的问题就返回 {"opinions":[]}，不要凑意见。所有意见用中文。' }
  }

  async runReview(input: { workId?: string; targetKind: 'candidate' | 'paragraph' | 'text'; targetId?: string; candidateId?: string; role?: string; instruction?: string; text?: string; context?: any }): Promise<any> {
    const role = input.role || 'editor'
    if (!['editor', 'beta-reader', 'fact-check', 'continuity'].includes(role)) throw new StoryError('BAD_ROLE', '未知审读角色', 400)
    let workId = input.workId || ''
    let targetKind = input.targetKind || 'candidate', targetId = input.targetId || input.candidateId || ''
    let text = '', targetVersion = 1, batchId: string | null = null, candidateId: string | null = null, targetChapterId: string | null = null, targetParagraphId: string | null = null
    if (input.text !== undefined) { targetKind = 'text'; targetId = targetId || newId('text'); text = String(input.text) }
    else if (targetKind === 'candidate' || input.candidateId) {
      const c = this.store.one('SELECT * FROM candidates WHERE id=?', input.candidateId || targetId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
      if (!['done', 'adopted', 'partially_adopted'].includes(c.status)) throw new StoryError('CANDIDATE_NOT_READY', '候选尚未完成，不能审读', 409)
      if (workId && c.work_id !== workId) throw new StoryError('CANDIDATE_WORK_MISMATCH', '该候选属于另一部作品，不能用当前作品审读', 409)
      workId = workId || c.work_id; targetKind = 'candidate'; targetId = c.id; candidateId = c.id; batchId = c.batch_id; targetVersion = c.attempt; text = c.final_text || ''
      // R49：候选审读在任何模型请求前复用与 read_candidate 相同的来源/接收方/代次/重新获准门禁。换乙、同接收方撤销、撤回共享后都不发起含候选正文的请求。
      { const dm: any = (this.svc as any).dialogueMaterials || (this.agent as any).dialogueMaterials; const gate = candidateModelGate(this.store, dm, c, input.context, { runtimeReceiver: resolveDeliveryReceiver(this.llm) }); if (!gate.ok) throw new StoryError(gate.reason === 'revoked_shared_source' ? 'CANDIDATE_SOURCE_REVOKED' : 'CANDIDATE_MATERIAL_WITHHELD', (gate.notice || '这一版候选由当前未重新获准的受限来源派生；旧候选与旧审读只保留在本机界面，不会把其中的材料派生正文交给当前模型。'), 409, { candidateId: c.id, reason: gate.reason }) }
      try { const t0 = (safeJson(c.target_json, {}) as any)?.targets?.[0]; targetChapterId = t0?.chapterId || null; targetParagraphId = t0?.paragraphId || null } catch {}
    } else if (targetKind === 'paragraph') {
      const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', targetId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '待审段落不存在', 404)
      if (workId && p.work_id !== workId) throw new StoryError('PARAGRAPH_WORK_MISMATCH', '该段落属于另一部作品，不能用当前作品审读', 409)
      workId = workId || p.work_id; targetVersion = p.version; text = p.text; targetChapterId = p.chapter_id; targetParagraphId = p.id
    } else throw new StoryError('BAD_REQUEST', '请指定候选、段落或待审文字', 400)
    if (!text.trim()) throw new StoryError('BAD_REQUEST', '待审文字为空', 400)
    if (workId) this.works.requireWork(workId)
    let contextText = text
    if (role === 'beta-reader' && targetKind === 'candidate' && candidateId) {
      // 独立试读只看候选所在的假设文本；不提供其他候选、真相或后续正文。
      contextText = text
    }
    const ctx = this.reviewContext(workId, role, contextText, { instruction: input.instruction, chapterId: targetChapterId, paragraphId: targetParagraphId })
    const res = await this.callRole({ workId: workId || null, role, purpose: 'review', system: ctx.system, messages: [LlmClient.userMessage(ctx.prompt)], batchId, candidateId })
    const parsed = extractJson<any>(res.text)
    const opinions: any[] = Array.isArray(parsed?.opinions) ? parsed.opinions : (parsed && typeof parsed === 'object' && parsed.stance ? [parsed] : null) as any
    const now = nowIso(); const ids: string[] = []
    this.store.transaction(() => {
      if (!opinions) {
        const raw = String(res.text || '').trim().slice(0, 4000)
        const id = newId('rev'); ids.push(id)
        this.store.run('INSERT INTO reviews(id,work_id,batch_id,candidate_id,target_kind,target_id,target_version,target_hash,role,stance,quoted,reason,risk,alternative,suggestion,author_status,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId || null, batchId, candidateId, targetKind, targetId, targetVersion, sha256(text), role, raw ? 'note' : 'error', '', raw || '模型未返回可解析的审读内容', '', '', '', 'open', now, now, res.runId)
      } else if (opinions.length === 0) {
        const id = newId('rev'); ids.push(id)
        this.store.run('INSERT INTO reviews(id,work_id,batch_id,candidate_id,target_kind,target_id,target_version,target_hash,role,stance,quoted,reason,risk,alternative,suggestion,author_status,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId || null, batchId, candidateId, targetKind, targetId, targetVersion, sha256(text), role, 'no_issue', '', '审读后未发现需要提出的问题', '', '', '', 'open', now, now, res.runId)
      } else {
        for (const op of opinions) {
          const quoted = typeof op?.quotedSentence === 'string' ? op.quotedSentence.trim() : ''
          // 审稿定位必须真实存在于被审文本，否则不冒充定位；丢弃虚假引文
          if (quoted && !text.includes(quoted)) continue
          const stance = ['objection', 'support', 'no_issue'].includes(op?.stance) ? op.stance : 'note'
          const id = newId('rev'); ids.push(id)
          this.store.run('INSERT INTO reviews(id,work_id,batch_id,candidate_id,target_kind,target_id,target_version,target_hash,role,stance,quoted,reason,risk,alternative,suggestion,author_status,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId || null, batchId, candidateId, targetKind, targetId, targetVersion, sha256(text), role, stance, quoted, String(op?.reason || '').slice(0, 2000), String(op?.risk || '').slice(0, 1000), String(op?.alternative || '').slice(0, 1000), String(op?.suggestion || '').slice(0, 1000), 'open', now, now, res.runId)
        }
        if (!ids.length) { const id = newId('rev'); ids.push(id); this.store.run('INSERT INTO reviews(id,work_id,batch_id,candidate_id,target_kind,target_id,target_version,target_hash,role,stance,quoted,reason,risk,alternative,suggestion,author_status,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId || null, batchId, candidateId, targetKind, targetId, targetVersion, sha256(text), role, 'note', '', '模型返回的意见未引用被审文本中的原句，已标记为未能定位，不冒充原句审读', '', '', '', 'open', now, now, res.runId) }
      }
    })
    return { reviewIds: ids, reviews: ids.map(id => this.getReview(id)), runId: res.runId, usage: res.usage, durationMs: res.durationMs }
  }
  getReview(id: string): any {
    const r = this.store.one('SELECT * FROM reviews WHERE id=?', id); if (!r) throw new StoryError('REVIEW_NOT_FOUND', '审读意见不存在', 404)
    let stale = false, staleReason = '', currentText = '', currentVersion: number | null = null, currentHash = ''
    if (r.target_kind === 'candidate') { const c = this.store.one('SELECT final_text,attempt,status FROM candidates WHERE id=?', r.candidate_id || r.target_id); currentText = c?.final_text || ''; currentVersion = c?.attempt ?? null; currentHash = sha256(currentText); if (!c || sha256(currentText) !== r.target_hash) { stale = true; staleReason = '候选文字已变化，意见属于旧稿' } }
    else if (r.target_kind === 'paragraph') { const p = this.store.one('SELECT text,version,deleted_at FROM paragraphs WHERE id=?', r.target_id); currentText = p?.text || ''; currentVersion = p?.version ?? null; currentHash = sha256(currentText); if (!p || p.deleted_at || p.version !== r.target_version || currentHash !== r.target_hash) { stale = true; staleReason = '原段已修改或删除，意见属于旧稿' } }
    const quoteStillThere = !r.quoted || currentText.includes(r.quoted)
    if (!stale && !quoteStillThere) { stale = true; staleReason = '所引原句在当前文字中已不存在' }
    return { id: r.id, workId: r.work_id, batchId: r.batch_id, candidateId: r.candidate_id, targetKind: r.target_kind, targetId: r.target_id, targetVersion: r.target_version, role: r.role, stance: r.stance, quoted: r.quoted, reason: r.reason, risk: r.risk, alternative: r.alternative, suggestion: r.suggestion, authorStatus: r.author_status, authorNote: r.author_note, stale, staleReason, createdAt: r.created_at, runId: r.run_id, anchorOffset: r.quoted && currentText ? currentText.indexOf(r.quoted) : -1 }
  }
  listReviews(workId: string, filter: { targetKind?: string; targetId?: string; candidateId?: string; includeStale?: boolean } = {}): any[] {
    let rows = this.store.all('SELECT id FROM reviews WHERE work_id=? ORDER BY created_at', workId)
    let items = rows.map((r: any) => this.getReview(r.id))
    if (filter.targetKind) items = items.filter((r: any) => r.targetKind === filter.targetKind)
    if (filter.targetId) items = items.filter((r: any) => r.targetId === filter.targetId)
    if (filter.candidateId) items = items.filter((r: any) => r.candidateId === filter.candidateId)
    if (filter.includeStale === false) items = items.filter((r: any) => !r.stale)
    return items
  }
  respondReview(reviewId: string, input: { authorStatus?: string; authorNote?: string }): any {
    const r = this.store.one('SELECT * FROM reviews WHERE id=?', reviewId); if (!r) throw new StoryError('REVIEW_NOT_FOUND', '审读意见不存在', 404)
    const status = input.authorStatus || r.author_status
    if (!['open', 'accepted', 'rejected', 'noted'].includes(status)) throw new StoryError('BAD_STATUS', '意见处理状态无效', 400)
    this.store.run('UPDATE reviews SET author_status=?, author_note=?, updated_at=? WHERE id=?', status, input.authorNote ?? r.author_note, nowIso(), reviewId)
    return { review: this.getReview(reviewId) }
  }
  /** 作者写下自己的核对记录（主创自审），不改正文也不自动生成偏好。 */
  authorNoteReview(workId: string, input: { targetKind: 'candidate' | 'paragraph'; targetId?: string; candidateId?: string; note: string; quotedSentence?: string }): any {
    let text = '', targetKind = input.targetKind, targetId = input.targetId || input.candidateId || '', version = 1, candidateId: string | null = null, batchId: string | null = null
    if (targetKind === 'candidate') { const c = this.store.one('SELECT * FROM candidates WHERE id=? AND work_id=?', input.candidateId || targetId, workId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404); text = c.final_text || ''; version = c.attempt; candidateId = c.id; batchId = c.batch_id; targetId = c.id } else { const p = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', targetId, workId); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '段落不存在', 404); text = p.text; version = p.version }
    const quoted = input.quotedSentence && text.includes(input.quotedSentence) ? input.quotedSentence : ''
    const id = newId('rev'), now = nowIso()
    this.store.run('INSERT INTO reviews(id,work_id,batch_id,candidate_id,target_kind,target_id,target_version,target_hash,role,stance,quoted,reason,risk,alternative,suggestion,author_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, batchId, candidateId, targetKind, targetId, version, sha256(text), 'author', 'author_check', quoted, String(input.note || '').slice(0, 4000), '', '', '', 'noted', now, now)
    return { review: this.getReview(id) }
  }

  private posFromPoint(workId: string, point?: { chapterId?: string; paragraphId?: string } | null): number | undefined {
    if (!point) return undefined
    if (point.paragraphId) { const r = this.store.one('SELECT c.order_index AS co, p.order_index AS po FROM paragraphs p JOIN chapters c ON c.id=p.chapter_id WHERE p.id=? AND p.work_id=? AND p.deleted_at IS NULL', point.paragraphId, workId); if (!r) throw new StoryError('PARAGRAPH_NOT_FOUND', '位置段落不存在', 404); return Number(r.co) * 1_000_000 + Number(r.po) }
    if (point.chapterId) { const c = this.store.one('SELECT order_index FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', point.chapterId, workId); if (!c) throw new StoryError('CHAPTER_NOT_FOUND', '位置章节不存在', 404); return Number(c.order_index) * 1_000_000 + 999999 }
    return undefined
  }
  /** 模拟读者只读截至指定位置的正文，绝不注入真相/未来/偏好/其他候选。 */
  async simulateReader(input: { workId: string; question: string; upTo?: { chapterId?: string; paragraphId?: string } }): Promise<any> {
    const workId = input.workId; const snap = this.works.getSnapshot(workId)
    const flat: any[] = []; for (const c of snap.chapters) for (const p of c.paragraphs) flat.push({ chapterId: c.id, chapterTitle: c.title, paragraphId: p.id, order: p.orderIndex, text: p.text })
    let end = flat.length
    if (input.upTo?.paragraphId) { const i = flat.findIndex(p => p.paragraphId === input.upTo!.paragraphId); if (i < 0) throw new StoryError('PARAGRAPH_NOT_FOUND', '截止段落不存在', 404); end = i + 1 }
    else if (input.upTo?.chapterId) { const idxs = flat.map((p, i) => p.chapterId === input.upTo!.chapterId ? i : -1).filter(i => i >= 0); if (!idxs.length) throw new StoryError('CHAPTER_NOT_FOUND', '截止章节不存在或为空', 404); end = Math.max(...idxs) + 1 }
    const visible = flat.slice(0, end); const visibleText = visible.map(p => (p.order === 1 ? '【' + p.chapterTitle + '】\n' : '') + p.text).join('\n\n')
    const lastVisible = visible[visible.length - 1]
    const system = '你是独立试读的模拟读者。你只读过下方截至指定位置已经可见的正文；你看不到作者的大纲、设定真相、人物隐私、审稿意见、试写候选或后续情节。只根据已读文字回答，可以保留不确定与多种猜测；不要假装知道未读内容。这是模拟读者反应，不是事实，也不是作者偏好。'
    const prompt = '【已读正文（截至这里）】\n' + visibleText + '\n\n【读者此刻的想法或问题】' + input.question + '\n\n请以第一人称普通读者口吻简短回应，提及你依据的具体原文或情节；若问题涉及尚未读到/无法判断的真相，明确说“还不知道”或给出带条件的猜测。'
    const res = await this.callRole({ workId, role: 'reader', purpose: 'reader_sim', system, messages: [LlmClient.userMessage(prompt)] })
    const id = newId('sim'), now = nowIso()
    this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'reader', JSON.stringify({ question: input.question, upTo: input.upTo || null, visibleThrough: { paragraphId: lastVisible?.paragraphId ?? null, chapterId: lastVisible?.chapterId ?? null }, visibleParagraphIds: visible.map(p => p.paragraphId) }), JSON.stringify({ answer: res.text, usage: res.usage, durationMs: res.durationMs }), 'done', now, nowIso(), res.runId)
    return { simulationId: id, kind: 'reader', simulated: true, label: '模拟读者反应，不是真人试读', answer: res.text, visibleThrough: { paragraphId: lastVisible?.paragraphId ?? null, chapterTitle: lastVisible?.chapterTitle ?? null }, visibleParagraphCount: visible.length, runId: res.runId, usage: res.usage }
  }

  /** 历史时点角色交谈：仅注入该角色当时所知、误信、未知、需求与代价，不注入作者真相和未来。 */
  async simulateCharacter(input: { workId: string; entityId: string; question: string; at?: { narrativePos?: number; chapterId?: string; paragraphId?: string; storyTime?: string } }): Promise<any> {
    const workId = input.workId; const e = this.world.requireEntity(workId, input.entityId, ['character'])
    let pos = input.at?.narrativePos
    if (pos === undefined && (input.at?.paragraphId || input.at?.chapterId)) pos = this.posFromPoint(workId, input.at)
    // 角色在叙事位置试演仍须带上未定位的独立认知（如“一直知道自己是谁/误信什么”）；有时点限制时 knowledgeAsOf 仍会排除无时点或未来记录，不能把 timeless 当未来。
    const items = this.world.knowledgeAsOf(workId, e.id, pos, { includeUnpositioned: true, ...(input.at?.storyTime ? { asOfStoryTime: input.at.storyTime } : {}) })
    const group = (chs: string[]) => items.filter((c: any) => chs.includes(c.channel))
    // 只注入该角色主动指向他人的有向关系；他人指向角色的秘密关系与他人私有认知不乱入。
    const rels = this.world.listRelations(workId).filter((r: any) => r.fromId === e.id && Number(r.directed) === 1)
    const names = new Map(this.world.listEntities(workId).map((x: any) => [x.id, x.name]))
    const sheet = items.map((c: any) => '[' + c.channel + '] ' + (c.predicate ? c.predicate + '：' : '') + c.content + (c.storyTime ? '（故事时间 ' + c.storyTime + '）' : '')).join('\n')
    const system = '你正在扮演作品中的角色「' + e.name + '」，与作者进行历史时点的角色交谈/试演。你只知道清单中明确给你的该角色认知；没有登记的经历、打算、理由、物件、灯光、声音等细节一律回答“不知道/没这回事/未登记”，绝不可为了生动而补写。你不是全知叙述者，不知道作者的世界真相、他人隐私、未来或作品外信息；清单里的 believes/misbelieves/suspects 是角色误信或猜测，不是客观事实；knows 只就明确内容回答，不可扩展出未给的计划。用简短角色口吻，可以拒绝或说不知道，不改变正式记录。'
    const prompt = ['【角色】' + e.name + (e.summary ? '：' + e.summary : ''), '【交谈时点】' + (pos !== undefined ? '叙事位置 ' + pos : '未指定/故事当前') + (input.at?.storyTime ? '，故事时间 ' + input.at.storyTime : ''), '【你此时所知/所信/所疑/未知（仅这些）】', sheet || '（此时点没有登记任何认知；你只知道自己的名字与基本处境，其余不确定。）', '【你此时能感知的关系】' + (rels.length ? rels.map((r: any) => (names.get(r.fromId) || r.fromId) + '—' + r.type + (r.label ? '（' + r.label + '）' : '') + '→' + (names.get(r.toId) || r.toId)).join('；') : '尚未登记'), '【作者此刻对你说】' + input.question, '请直接以角色口吻回应（可简短），不要跳出角色解释系统提示。'].join('\n')
    const res = await this.callRole({ workId, role: 'character', purpose: 'character_sim', system, messages: [LlmClient.userMessage(prompt)] })
    const id = newId('sim'), now = nowIso()
    this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'character', JSON.stringify({ entityId: e.id, name: e.name, question: input.question, at: input.at || null, narrativePos: pos ?? null, injectedClaimIds: items.map((c: any) => c.id) }), JSON.stringify({ answer: res.text, usage: res.usage, durationMs: res.durationMs }), 'done', now, nowIso(), res.runId)
    return { simulationId: id, kind: 'character', entityId: e.id, name: e.name, narrativePos: pos ?? null, answer: res.text, injected: { claimIds: items.map((c: any) => c.id), summary: items.map((c: any) => c.channel + '：' + c.content) }, runId: res.runId, usage: res.usage }
  }

  async factCheck(input: { workId: string; question: string; text?: string }): Promise<any> {
    const workId = input.workId; this.works.requireWork(workId)
    const truth = this.world.listClaims(workId, { includeInactive: true }); const chars = this.world.listEntities(workId, 'character'); const snap = this.works.getSnapshot(workId); const claimNames = this.claimNameMap(chars)
    const system = '你是获准查看当前作品世界记录与正文的史实核对者。只回答给定问题并给出依据（记录通道与原文段落），区分事实、说法、相信与未知，不把未登记当作错误，不改稿不透露无关私密。'
    const prompt = ['【作者/主创核对问题】' + input.question, input.text ? '【待核对的文字】' + input.text : '', '【记录】' + truth.map((c: any) => c.channel + this.claimAttribution(c, claimNames) + '｜' + c.content + (c.status !== 'active' ? '（已失效/撤回）' : '') + (c.evidence?.length ? '｜原文：' + c.evidence.filter((e: any) => e.active).map((e: any) => e.quote).join(' / ') : '')).join('\n'), '【人物】' + chars.map((c: any) => c.name).join('、'), '【章节】' + snap.chapters.map((c: any) => c.title).join('、'), '请用简洁中文回答，先给核对结论，再列依据或指出记录不足。'].join('\n\n')
    const res = await this.callRole({ workId, role: 'fact-check', purpose: 'fact_check', system, messages: [LlmClient.userMessage(prompt)] })
    const id = newId('sim'), now = nowIso()
    this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'fact_check', JSON.stringify({ question: input.question, text: input.text || null }), JSON.stringify({ answer: res.text, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { simulationId: id, kind: 'fact_check', answer: res.text, runId: res.runId, usage: res.usage }
  }

  // ───────────────────────── 大纲辅助与推演提案（均不入正式记录，作者选用才写入） ─────────────────────────
  async proposeOutlines(input: { workId: string; idea: string; count?: number }): Promise<any> {
    const workId = input.workId; this.works.requireWork(workId)
    const system = '你是 StoryOS 的大纲构思助手。只给出提案，不写入作品；不要把提案说成唯一正确方向。保持文学开放、可保留未知。'
    const prompt = '作者只有一行构思：「' + input.idea + '」。请独立提出 ' + Math.max(2, Math.min(3, input.count || 2)) + ' 种明显不同的展开大纲，明确各自的切入点、主要张力与可能结局走向。只返回严格 JSON：{"proposals":[{"title":"方案名","premise":"一句话方向","beats":[{"title":"节点标题","content":"这一拍要发生什么或保留什么未知","nodeType":"chapter"或"scene"}]}]}。每个方案给 3–6 个 beats。'
    const res = await this.callRole({ workId, role: 'outline', purpose: 'outline_propose', system, messages: [LlmClient.userMessage(prompt)] })
    const parsed = extractJson<any>(res.text); if (!parsed || !Array.isArray(parsed.proposals)) throw new StoryError('BAD_MODEL_OUTPUT', '模型未返回可解析的大纲提案', 502, { runId: res.runId })
    const proposals = parsed.proposals.map((p: any, i: number) => ({ index: i, title: String(p.title || '方案 ' + (i + 1)), premise: String(p.premise || ''), beats: Array.isArray(p.beats) ? p.beats.map((b: any) => ({ title: String(b.title || b.name || '未命名'), content: String(b.content || b.summary || ''), nodeType: ['volume', 'chapter', 'scene'].includes(b.nodeType) ? b.nodeType : 'chapter' })) : [] }))
    const id = newId('sim'), now = nowIso(); this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'outline_propose', JSON.stringify({ idea: input.idea }), JSON.stringify({ proposals, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { proposalId: id, proposals, runId: res.runId, usage: res.usage, applied: false, note: '提案尚未写入；请选择需要的部分后调用应用。' }
  }
  async reverseOutline(input: { workId: string; chapterId?: string }): Promise<any> {
    const workId = input.workId; this.works.requireWork(workId); const snap = this.works.getSnapshot(workId)
    const chapters = input.chapterId ? snap.chapters.filter((c: any) => c.id === input.chapterId) : snap.chapters
    if (!chapters.length) throw new StoryError('NOT_FOUND', '没有可反推的正文章节', 404)
    const maxChars = Number(this.config.maxOutlineChars) || 18000; let used = 0; const parts: string[] = []
    for (const c of chapters) { const body = c.paragraphs.map((p: any) => p.text).join('\n'); const block = '《' + c.title + '》\n' + body; parts.push(block.slice(0, Math.max(1000, maxChars - used))); used += block.length; if (used >= maxChars) break }
    const existing = this.world.listEntities(workId, 'outline').map((e: any) => e.name + (e.data?.content ? '：' + e.data.content : ''))
    const system = '你是 StoryOS 的反推大纲助手。你从作者已经写出的实际正文中归纳其已实现的结构与节拍，而不是规定正文应该怎么写。只给建议提案，不自动修改大纲或正文。'
    const prompt = ['【实际正文（节选用于反推；未提供部分不代表不存在）】', ...parts, '', '【已有计划大纲（若有）】', existing.join('\n') || '（尚无）', '', '请反推每章实际已完成的主要节拍，与已有计划的明显偏离只写成建议。返回严格 JSON：{"summary":"整体实际结构简述","nodes":[{"title":"实际结构与节拍标题","content":"依据与建议","nodeType":"chapter"或"scene","relatedChapterTitle":"对应正文章节标题","deviationSuggestion":"若与已有计划偏离给建议，否则空"}]}。只返回 4–12 个最重要节点。'].join('\n')
    const res = await this.callRole({ workId, role: 'outline', purpose: 'outline_reverse', system, messages: [LlmClient.userMessage(prompt)] })
    const parsed = extractJson<any>(res.text); if (!parsed || !Array.isArray(parsed.nodes)) throw new StoryError('BAD_MODEL_OUTPUT', '模型未返回可解析的反推大纲', 502, { runId: res.runId })
    const nodes = parsed.nodes.map((n: any) => ({ title: String(n.title || '未命名'), content: String(n.content || ''), nodeType: ['chapter', 'scene', 'volume'].includes(n.nodeType) ? n.nodeType : 'chapter', relatedChapterTitle: n.relatedChapterTitle ? String(n.relatedChapterTitle) : '', deviationSuggestion: n.deviationSuggestion ? String(n.deviationSuggestion) : '' }))
    const id = newId('sim'), now = nowIso(); this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'outline_reverse', JSON.stringify({ chapterId: input.chapterId || null, chaptersIncluded: chapters.map((c: any) => c.id), truncated: used > maxChars }), JSON.stringify({ summary: String(parsed.summary || ''), nodes, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { proposalId: id, summary: String(parsed.summary || ''), nodes, runId: res.runId, usage: res.usage, applied: false, truncated: used > maxChars, note: '反推结果只作建议，未改写计划或正文。' }
  }
  applyProposal(workId: string, proposalId: string, items?: { index: number; proposalIndex?: number; beatIndex?: number }[] | number[], opts: { opId?: string } = {}): any {
    const sim = this.store.one('SELECT * FROM simulations WHERE id=? AND work_id=?', proposalId, workId); if (!sim) throw new StoryError('PROPOSAL_NOT_FOUND', '提案不存在', 404)
    const data = safeJson(sim.result_json, {})
    const out: any[] = []; let appliedOpId: string | undefined
    if (sim.kind === 'outline_propose') {
      const picks: any[] = []
      for (const sel of items || []) {
        if (sel && typeof sel === 'object' && typeof (sel as any).proposalIndex === 'number') {
          const p = (data as any).proposals?.[(sel as any).proposalIndex]; if (!p) continue
          const b = (p.beats || [])[(sel as any).beatIndex]; if (b) picks.push({ title: b.title, content: b.content, nodeType: b.nodeType })
          continue
        }
        const idx = typeof sel === 'number' ? sel : sel.index
        const p = (data as any).proposals?.[idx]; if (!p) continue
        for (const b of p.beats || []) picks.push({ title: b.title, content: b.content, nodeType: b.nodeType })
      }
      if (!picks.length) throw new StoryError('BAD_REQUEST', '请至少选择一个提案节点', 400)
      const applied = this.world.addOutlineNodesBatch(workId, picks, { opId: opts.opId }); appliedOpId = applied.opId; for (const r of applied.nodes) out.push({ nodeId: r.entityId, title: r.node?.title || r.node?.name || r.node?.entity?.name })
    } else if (sim.kind === 'outline_reverse') {
      const chosen = items && items.length ? items.map(x => typeof x === 'number' ? x : x.index) : (data as any).nodes?.map((_: any, i: number) => i) || []
      const picks: any[] = []; for (const idx of chosen) { const n = (data as any).nodes?.[idx]; if (n) picks.push({ title: n.title, content: n.content + (n.deviationSuggestion ? '\n建议：' + n.deviationSuggestion : ''), nodeType: n.nodeType }) }
      if (!picks.length) throw new StoryError('BAD_REQUEST', '请至少选择一个建议节点', 400)
      const appliedRev = this.world.addOutlineNodesBatch(workId, picks, { opId: opts.opId }); appliedOpId = appliedRev.opId; for (const r of appliedRev.nodes) out.push({ nodeId: r.entityId, title: r.node?.title || r.node?.name || r.node?.entity?.name })
    } else throw new StoryError('BAD_REQUEST', '该提案不支持应用到大纲', 400)
    if (out.length) this.store.run("UPDATE simulations SET input_json=json_set(json_set(input_json,'$.appliedAt',?),'$.appliedNodes',json(?)) WHERE id=? AND work_id=?", nowIso(), JSON.stringify(out.map(o => o.nodeId)), proposalId, workId)
    return { proposalId, appliedNodes: out, note: '只写入作者选择的提案节点，未改动正文。', opId: appliedOpId }
  }

  /** 反事实/局部社会推演：只产出候选分析并保存于 simulations，不动正文与正式世界。 */
  async counterfactual(input: { workId: string; hypothesis: string; anchorParagraphId?: string; anchorClaimId?: string }): Promise<any> {
    const workId = input.workId; this.works.requireWork(workId); const snap = this.works.getSnapshot(workId)
    const flat: any[] = []; for (const c of snap.chapters) for (const p of c.paragraphs) if (p.text.trim()) flat.push({ paragraphId: p.id, chapterTitle: c.title, text: p.text })
    let anchorIdx = -1
    if (input.anchorParagraphId) { anchorIdx = flat.findIndex(p => p.paragraphId === input.anchorParagraphId); if (anchorIdx < 0) throw new StoryError('PARAGRAPH_NOT_FOUND', '假设起点段落不存在', 404) }
    const later = anchorIdx >= 0 ? flat.slice(anchorIdx + 1) : flat
    const claims = this.world.listClaims(workId, { includeInactive: false }); const entities = this.world.listEntities(workId)
    const maxChars = Number(this.config.maxCounterfactualChars) || 24000; let budget = maxChars
    const parasText: string[] = []
    for (const p of later) { const line = '[段落ID ' + p.paragraphId + '｜' + p.chapterTitle + '] ' + p.text; if (line.length > budget) { parasText.push(line.slice(0, Math.max(0, budget)) + '…（截断）'); break } parasText.push(line); budget -= line.length }
    const system = '你在为作者做反事实推演，只在假设沙盒里工作，不修改正式正文、设定、认知或偏好。请严格区分后文对假设起点的“依赖”“仅提及”“无关”，并给出证据原文或段落位置。不要为凑分类而虚构关联。'
    const anchor = anchorIdx >= 0 ? flat[anchorIdx] : null
    const anchorLine = anchor ? '[段落ID ' + anchor.paragraphId + '｜' + anchor.chapterTitle + '] ' + anchor.text : ''
    const laterNote = parasText.length ? parasText.join('\n') : '（没有后文候选段落；不要虚构后文，只据实说明可核对材料不足。）'
    const prompt = ['【假设】' + input.hypothesis, anchor ? '【假设改变的起点段落（提供假设事件的前提；它本身不是后文分类项）】\n' + anchorLine : '【假设起点】未指定具体段落，请基于整个作品判断', '【起点之后可分类的正文候选（不含起点本身）】\n' + laterNote, '【当前有效世界记录】\n' + claims.slice(0, 80).map((c: any) => c.channel + '｜' + c.content).join('\n'), '【已登记实体关系】\n' + this.world.listRelations(workId).slice(0, 120).map((r: any) => r.fromId + '—' + r.type + '→' + r.toId).join('；'), '', '返回严格 JSON：{"summary":"一段总体判断","dependent":[{"paragraphId":"上面出现过的候选段落ID","quote":"该段逐字原句","reason":"为何依赖假设起点"}],"mentioned":[{"paragraphId":"...","quote":"...","reason":"仅再次提到，不依赖其成立"}],"unrelated":[{"paragraphId":"...","reason":"为何不受影响"}],"risks":["需要作者决定的分歧"]}。paragraphId 只能从起点之后候选方括号中的 ID 取，不得把起点段本身列为分类项；quote 必须逐字存在于该候选段。'].join('\n')
    const res = await this.callRole({ workId, role: 'simulator', purpose: 'counterfactual', system, messages: [LlmClient.userMessage(prompt)] })
    const parsed = extractJson<any>(res.text); if (!parsed || typeof parsed !== 'object') throw new StoryError('BAD_MODEL_OUTPUT', '模型未返回可解析的推演提案', 502, { runId: res.runId })
    const valid = new Map(flat.filter(p => p.paragraphId !== input.anchorParagraphId).map(p => [p.paragraphId, p.text]))
    const clean = (arr: any, requireQuote = true) => (Array.isArray(arr) ? arr : []).map((x: any) => { const pid = String(x?.paragraphId || ''); const txt = valid.get(pid); if (!txt) return null; const q = typeof x?.quote === 'string' && txt.includes(x.quote) ? x.quote : ''; if (requireQuote && !q) return null; return { paragraphId: pid, chapterTitle: flat.find(p => p.paragraphId === pid)?.chapterTitle || '', quote: q, reason: String(x?.reason || '') } }).filter(Boolean)
    const result = { hypothesis: input.hypothesis, anchorParagraphId: input.anchorParagraphId || null, anchorClaimId: input.anchorClaimId || null, summary: String(parsed.summary || ''), dependent: clean(parsed.dependent), mentioned: clean(parsed.mentioned), unrelated: (Array.isArray(parsed.unrelated) ? parsed.unrelated : []).filter((x: any) => valid.has(String(x?.paragraphId || ''))).map((x: any) => ({ paragraphId: String(x.paragraphId), reason: String(x.reason || '') })), risks: Array.isArray(parsed.risks) ? parsed.risks.map(String) : [], candidateOnly: true }
    const id = newId('sim'), now = nowIso(); this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'counterfactual', JSON.stringify({ hypothesis: input.hypothesis, anchorParagraphId: input.anchorParagraphId || null }), JSON.stringify({ ...result, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { simulationId: id, ...result, runId: res.runId, usage: res.usage, note: '推演只在候选沙盒；正式正文与世界未改变。' }
  }
  async socialSimulation(input: { workId: string; entityId: string; question: string }): Promise<any> {
    const workId = input.workId; const e = this.world.requireEntity(workId, input.entityId); const names = new Map(this.world.listEntities(workId).map((x: any) => [x.id, x.name]))
    const rels = this.world.listRelations(workId).filter((r: any) => r.fromId === e.id || r.toId === e.id)
    const claims = this.world.listClaims(workId, { includeInactive: false })
    const system = '你是局部社会推演助手。只围绕给定组织/群体及其直接关系，依据已登记的条件、成本、未生效原因与记录，提出一种合理可能并标明依据与不确定；不要假装精确模拟每个居民，不改正式世界与正文。'
    const prompt = ['【对象】' + e.name + '（' + e.kind + '）：' + e.summary, '【对象数据】' + JSON.stringify(e.data || {}), '【直接关系】\n' + rels.map((r: any) => (names.get(r.fromId) || r.fromId) + ' —' + r.type + '→ ' + (names.get(r.toId) || r.toId) + '｜标签：' + (r.label || '') + '｜条件/成本/备注：' + JSON.stringify(r.data || {})).join('\n'), '【相关有效记录】\n' + claims.filter((c: any) => c.entityId === e.id || rels.some((r: any) => c.entityId === r.fromId || c.entityId === r.toId)).slice(0, 40).map((c: any) => c.channel + '：' + c.content).join('\n'), '【作者问题】' + input.question, '', '返回严格 JSON：{"pathways":[{"description":"一条可能被激活的作用路径","conditions":"需要满足的条件","cost":"成本","sources":["依据的已登记内容"]}],"notActivated":[{"relation":"哪条关系","why":"为何可能未激活或作用受阻"}],"uncertainties":["保留的未知"]}。没有依据就少写。'].join('\n')
    const res = await this.callRole({ workId, role: 'simulator', purpose: 'social_sim', system, messages: [LlmClient.userMessage(prompt)] })
    const parsed = extractJson<any>(res.text); if (!parsed || typeof parsed !== 'object') throw new StoryError('BAD_MODEL_OUTPUT', '模型未返回可解析的社会推演', 502, { runId: res.runId })
    const result = { entityId: e.id, entityName: e.name, question: input.question, pathways: Array.isArray(parsed.pathways) ? parsed.pathways : [], notActivated: Array.isArray(parsed.notActivated) ? parsed.notActivated : [], uncertainties: Array.isArray(parsed.uncertainties) ? parsed.uncertainties : [], candidateOnly: true }
    const id = newId('sim'), now = nowIso(); this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'social', JSON.stringify({ entityId: e.id, question: input.question }), JSON.stringify({ ...result, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { simulationId: id, ...result, runId: res.runId, usage: res.usage, note: '仅局部推演提案；正式世界与正文未改变。' }
  }

  /** T21作者选定一条推演路径后，只在沙盒试写一个候选片段；正式正文、世界、偏好均不改。 */
  async trialSimulationOnce(workId: string, simulationId: string, input: { targetParagraphId: string; pathwayIndex?: number; insertion?: 'after' | 'replace' }): Promise<any> {
    this.works.requireWork(workId)
    const sim = this.store.one('SELECT * FROM simulations WHERE id=? AND work_id=?', simulationId, workId)
    if (!sim) throw new StoryError('SIMULATION_NOT_FOUND', '推演提案不存在', 404)
    if (!['counterfactual', 'social'].includes(sim.kind) || sim.status !== 'done') throw new StoryError('BAD_SIMULATION', '只能选定已完成的反事实或社会推演来试写', 400)
    const result = safeJson<any>(sim.result_json, {})
    let selected: any
    let pathwayIndex: number | null = null
    if (sim.kind === 'social') {
      const idx = input.pathwayIndex === undefined ? 0 : Number(input.pathwayIndex)
      if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(result.pathways) || idx >= result.pathways.length) throw new StoryError('PATHWAY_NOT_FOUND', '请选择推演里实际存在的一条可能路径', 400)
      pathwayIndex = idx; selected = result.pathways[idx]
    } else selected = { summary: result.summary || '', dependent: result.dependent || [], mentioned: result.mentioned || [], unrelated: result.unrelated || [], risks: result.risks || [] }
    const snap = this.works.getSnapshot(workId); let target: any = null
    for (const c of snap.chapters) for (const p of c.paragraphs) if (p.id === input.targetParagraphId && p.text.trim()) target = { ...p, chapterTitle: c.title }
    if (!target) throw new StoryError('PARAGRAPH_NOT_FOUND', '试写落点必须是当前作品中一个有正文的段落', 404)
    const before = snap.chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version]))
    const insertion: 'after' | 'replace' = input.insertion === 'replace' ? 'replace' : 'after'
    const system = insertion === 'after'
      ? '你只在推演沙盒里为作者试写一个候选续段，不改正式正文、世界记录、大纲或偏好。只输出紧接在原段之后的新增文字，绝对不要重复、改写或引用原段开头；不要编号、标题、引号或解释，不写其他段落，不冒充作者已采用。'
      : '你只在推演沙盒里为作者试写一个替换原段的候选版本，不改正式正文、世界记录、大纲或偏好。只输出重写后完整的一段，不输出原段加续写，不写其他段落、标题、引号或解释，不冒充作者已采用。'
    const prompt = ['【作者选定的推演提案】' + JSON.stringify(selected), '【唯一试写落点】段落ID ' + target.id + '，标题《' + target.chapterTitle + '》，原段：' + target.text, '【写入形态】' + (insertion === 'after' ? 'after：仅输出新增续段，直接接在原段末尾即可读，不得重复原段。' : 'replace：输出替代原段的新版本，不是原段加续写。'), '【边界】这只是候选沙盒；只围绕这一处落点写一个片段，不扩展到别处。若提案只是可能路径，保持条件语气，不把它写成已发生事实。'].join('\n')
    const res = await this.callRole({ workId, role: 'simulator', purpose: 'simulation_trial', system, messages: [LlmClient.userMessage(prompt)] })
    let text = String(res.text || '').trim(); if (!text) throw new StoryError('EMPTY_TRIAL', '模型未返回可用试写片段', 502, { runId: res.runId })
    // 追加形态必须有可独立拼接的纯新增续段：模型若先复述原段再续写，去掉原段前缀；只有原段则不算候选，不能把它冒充续写。
    if (insertion === 'after' && text.startsWith(target.text)) text = text.slice(target.text.length).trim()
    if (!text) throw new StoryError('EMPTY_TRIAL', '模型只返回了原段，没有可独立追加的新续写；请改用替换形态或重试', 502, { runId: res.runId })
    const after = this.works.getSnapshot(workId).chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version]))
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new StoryError('FORMAL_MUTATED', '试写越界改动了正式稿，已拒绝保存该候选', 500)
    const id = newId('sim'), now = nowIso()
    this.store.run('INSERT INTO simulations(id,work_id,kind,input_json,result_json,status,created_at,finished_at,run_id) VALUES(?,?,?,?,?,?,?,?,?)', id, workId, 'trial_once', JSON.stringify({ sourceSimulationId: simulationId, sourceKind: sim.kind, pathwayIndex, targetParagraphId: target.id, insertion }), JSON.stringify({ text, targetParagraphId: target.id, sourceSimulationId: simulationId, pathwayIndex, insertion, candidateOnly: true, formalUnchanged: true, usage: res.usage }), 'done', now, nowIso(), res.runId)
    return { trialId: id, sourceSimulationId: simulationId, sourceKind: sim.kind, pathwayIndex, targetParagraphId: target.id, insertion, text, candidateOnly: true, formalUnchanged: true, runId: res.runId, usage: res.usage, note: insertion === 'after' ? '只保存一处可追加的新续段于推演沙盒；正式正文、世界、偏好未改变。' : '只保存一处替换版本于推演沙盒；正式正文、世界、偏好未改变。' }
  }

  /** 作者明确选定一条社会推演路径后，仅为所确认且有注明来源的后果新增 speculation 记录；不碰正文、既有记录或偏好。 */
  commitSimulationChoice(workId: string, simulationId: string, input: { pathwayIndex?: number; confirmed?: boolean; impacts?: { text?: string; basisIndex?: number }[]; opPrefix?: string; groupId?: string; actor?: string }): any {
    this.works.requireWork(workId)
    const sim = this.store.one('SELECT * FROM simulations WHERE id=? AND work_id=?', simulationId, workId)
    if (!sim) throw new StoryError('SIMULATION_NOT_FOUND', '推演提案不存在', 404)
    if (sim.kind !== 'social' || sim.status !== 'done') throw new StoryError('BAD_SIMULATION', '只有已完成的社会推演可按路径确认有据影响', 400)
    if (input.confirmed !== true) throw new StoryError('CONFIRMATION_REQUIRED', '需作者明确确认后才会记录选定影响', 400)
    const result = safeJson<any>(sim.result_json, {}); const pathways = Array.isArray(result.pathways) ? result.pathways : []
    const idx = input.pathwayIndex === undefined ? 0 : Number(input.pathwayIndex)
    if (!Number.isInteger(idx) || idx < 0 || idx >= pathways.length) throw new StoryError('PATHWAY_NOT_FOUND', '请选择推演里实际存在的一条可能路径', 400)
    const chosen = pathways[idx]; const sources = (Array.isArray(chosen.sources) ? chosen.sources : []).map((s: any) => String(s || '').trim()).filter(Boolean)
    const impacts = Array.isArray(input.impacts) ? input.impacts : []
    if (!impacts.length) throw new StoryError('IMPACTS_REQUIRED', '请明确列出作者确认要记录的后果；不自动采用整段推演', 400)
    const cleaned = impacts.map((it: any) => { const text = String(it?.text || '').trim(); const bi = Number(it?.basisIndex); if (!text) throw new StoryError('EMPTY_IMPACT', '登记的后果不能为空', 400); if (!Number.isInteger(bi) || bi < 0 || bi >= sources.length) throw new StoryError('BASIS_REQUIRED', '每条后果必须指明选定路径中的一条已登记依据', 400); return { text, basisIndex: bi, basisSource: sources[bi] } })
    const snap = this.works.getSnapshot(workId); const before = JSON.stringify(snap.chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version])))
    const existingClaims = this.store.all('SELECT id FROM claims WHERE work_id=?', workId).map((c: any) => c.id)
    const created: any[] = []
    try {
      for (let i = 0; i < cleaned.length; i++) { const it = cleaned[i]!; const opId = input.opPrefix ? input.opPrefix + '_impact_' + i : undefined; const r = this.world.createClaim(workId, { entityId: result.entityId || null, holderId: result.entityId || null, channel: 'speculation', content: it.text, createdBy: 'simulation_choice', actor: input.actor || 'author', ...(opId ? { opId } : {}), ...(input.groupId ? { groupId: input.groupId } : {}), meta: { simulationId, sourceKind: 'social', pathwayIndex: idx, basisIndex: it.basisIndex, basisSource: it.basisSource, confirmed: true } }); created.push({ claimId: r.claimId, opId: r.opId, ...it }) }
      const afterSnap = this.works.getSnapshot(workId); const after = JSON.stringify(afterSnap.chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version])))
      if (before !== after) throw new Error('正式正文在记录推演影响时发生变化')
      const record = { selectedPathwayIndex: idx, confirmed: true, recordedAt: nowIso(), impacts: created }
      this.store.run("UPDATE simulations SET input_json=json_set(input_json,'$.authorDecision',json(?)) WHERE id=? AND work_id=?", JSON.stringify(record), simulationId, workId)
      return { simulationId, kind: 'social_choice', selectedPathwayIndex: idx, impacts: created, recordedClaimIds: created.map(x => x.claimId), opIds: created.map(x => x.opId).filter(Boolean), opId: created[0]?.opId || null, recordOpId: created[0]?.opId || null, groupId: input.groupId || null, formalParagraphsUnchanged: true, note: '仅新增作者确认且有路径来源的 speculation 记录；不改正文、不修改既有记录、不生成计划事实或偏好。' }
    } catch (e) { const nowIds = new Set(this.store.all('SELECT id FROM claims WHERE work_id=?', workId).map((c: any) => c.id)); for (const id of nowIds) if (!existingClaims.includes(id)) { this.store.run('DELETE FROM claims WHERE id=? AND work_id=?', id, workId) }; for (const c of created) if (c.opId) this.store.run('DELETE FROM operations WHERE id=? AND work_id=?', c.opId, workId); throw e }
  }
  listSimulations(workId: string, limit = 30): any[] {
    return this.store.all('SELECT * FROM simulations WHERE work_id=? ORDER BY created_at DESC LIMIT ?', workId, limit).map((s: any) => ({ id: s.id, workId: s.work_id, kind: s.kind, status: s.status, input: safeJson(s.input_json, {}), result: safeJson(s.result_json, {}), createdAt: s.created_at, finishedAt: s.finished_at, runId: s.run_id }))
  }

  define(api: any): void {
    api.get('/works/:id/reviews', ({ params, query }: any) => ({ reviews: this.listReviews(params.id!, { targetKind: query.get('targetKind') || undefined, targetId: query.get('targetId') || undefined, candidateId: query.get('candidateId') || undefined }) }))
    api.post('/works/:id/reviews', async ({ params, body }: any) => this.runReview({ ...body, workId: params.id! }))
    api.post('/reviews/:rid/respond', ({ params, body }: any) => this.respondReview(params.rid!, body))
    api.post('/works/:id/reviews/author-note', ({ params, body }: any) => this.authorNoteReview(params.id!, body))
    api.post('/works/:id/simulate/reader', async ({ params, body }: any) => this.simulateReader({ ...body, workId: params.id! }))
    api.post('/works/:id/simulate/character', async ({ params, body }: any) => this.simulateCharacter({ ...body, workId: params.id! }))
    api.post('/works/:id/fact-check', async ({ params, body }: any) => this.factCheck({ ...body, workId: params.id! }))
    api.post('/works/:id/outline/propose', async ({ params, body }: any) => this.proposeOutlines({ ...body, workId: params.id! }))
    api.post('/works/:id/outline/reverse', async ({ params, body }: any) => this.reverseOutline({ ...body, workId: params.id! }))
    api.post('/works/:id/proposals/:pid/apply', ({ params, body }: any) => this.applyProposal(params.id!, params.pid!, body.items))
    api.post('/works/:id/simulate/counterfactual', async ({ params, body }: any) => this.counterfactual({ ...body, workId: params.id! }))
    api.post('/works/:id/simulate/social', async ({ params, body }: any) => this.socialSimulation({ ...body, workId: params.id! }))
    api.post('/works/:id/simulations/:sid/trial-once', async ({ params, body }: any) => this.trialSimulationOnce(params.id!, params.sid!, body))
    api.post('/works/:id/simulations/:sid/choose', ({ params, body }: any) => this.commitSimulationChoice(params.id!, params.sid!, body))
    api.get('/works/:id/simulations', ({ params, query }: any) => ({ simulations: this.listSimulations(params.id!, Number(query.get('limit')) || 30) }))
  }
}
