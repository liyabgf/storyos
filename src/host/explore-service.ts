import { WorkService, StoryError, OpRecorder, receiptOf, type OpInput } from '../domain/work-service.ts'
import type { WorldService } from '../domain/world-service.ts'
import { renderPreferencesPrompt, type LibraryService } from '../domain/library-service.ts'
import { newId, nowIso, sha256, shortHash, safeJson, splitSentences, validateSpan, normalizeNewlines } from '../domain/text.ts'
import { LlmClient, ConcurrencyGate, extractJson, LlmCallError, type ModelRoute, type LlmCompletion, type LlmToolCall } from './llm-client.ts'
import { buildReadTools, asToolSchema, contextEntities, authorizedKnowledgeForTask, type HostServices, type ToolSpec } from './read-tools.ts'
import { buildMaterialAudit } from './material-audit.ts'
import { sanitizeModelText } from './source-policy.ts'
import { renderAuthorReferencesForWriter, materialBindingFromReferences, readableTextMaterialIds, type AuthorReferences } from './author-context.ts'
import { resolveDeliveryReceiver, currentReceiverBinding, sameReceiverBinding, DELEGATION_RECEIVER_CHANGED_MESSAGE, type DeliveryBinding } from './receiver-identity.ts'

interface CandidateTarget { paragraphId: string; chapterId: string; version: number; text: string; orderIndex: number; chapterTitle?: string }
interface CandidatePlan { targets: CandidateTarget[]; anchorChapterId: string | null; anchorAfterParagraphId: string | null; rewrite: boolean; chapterTitle?: string; scope: string }

export interface ParsedCandidateOutput { paragraphs: { targetId: string | null; text: string }[]; note: string; keepReason: string; structured: boolean; raw: string; text: string }

export function normalizeCandidateOutput(raw: string, plan: CandidatePlan): ParsedCandidateOutput {
  const allowed = new Set(plan.targets.map(t => t.paragraphId))
  const parsed = extractJson<any>(raw)
  // R49：结构化交付必须是可解析且含 paragraphs 数组的 JSON 对象；格式损坏走机械修复，不能把 JSON 残片当作正文。
  const rawTrim = String(raw ?? '').trim()
  const fencedJson = /^\x60{3}(?:json|JSON)?\s*\n?\s*\{/.test(rawTrim) || /^\x60{3}(?:json|JSON)?\s*\n?\s*\[\s*\{/.test(rawTrim)
  const structuredRaw = rawTrim.startsWith('{') || rawTrim.startsWith('[') || fencedJson
  if (parsed === null && rawTrim && structuredRaw) throw new StoryError('CANDIDATE_INVALID_JSON', '模型返回了不完整或不是合法 JSON 的结构化交付；未把格式残片当作正文', 502)
  if (parsed !== null && Array.isArray(parsed) && structuredRaw) throw new StoryError('CANDIDATE_INVALID_FORMAT', '结构化交付必须是一个含 paragraphs 数组的 JSON 对象，不能只交顶层数组或多份备选；未把格式残片当作正文', 502)
  if (parsed !== null && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !Array.isArray(parsed.paragraphs) && structuredRaw) throw new StoryError('CANDIDATE_INVALID_FORMAT', '结构化交付缺少 paragraphs 数组；请返回约定 JSON 对象，而不是其他字段或说明', 502)
  let paragraphs: { targetId: string | null; text: string }[] = []
  let note = '', keepReason = '', structured = false
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.paragraphs)) {
    structured = true
    const seenTargets = new Set<string>()
    for (const p of parsed.paragraphs) {
      if (typeof p === 'string') { paragraphs.push({ targetId: null, text: p }); continue }
      if (!p || typeof p !== 'object') continue
      let targetId = p.targetId ?? p.targetParagraphId ?? p.paragraphId ?? null
      if (targetId === 'null' || targetId === '') targetId = null
      // 单目标改写时模型偶发把唯一目标 ID 抄错一个字符（八/四、0/O 等）。
      // 只在仅有一个冻结目标且 ID 等长、恰好一位不同且为字母数字时归一；
      // 不模糊匹配多目标、不补全/截断 ID，也绝不把正文写向目标之外。
      if (typeof targetId === 'string' && targetId !== null && !allowed.has(targetId) && plan.targets.length === 1) {
        const only = plan.targets[0]!.paragraphId
        if (targetId.length === only.length) {
          let diffs = 0
          for (let i = 0; i < only.length; i++) if (targetId[i] !== only[i]) diffs++
          if (diffs === 1 && /^[A-Za-z0-9_-]+$/.test(targetId)) targetId = only
        }
      }
      if (targetId !== null) {
        if (typeof targetId !== 'string' || !allowed.has(targetId)) throw new StoryError('CANDIDATE_OUT_OF_SCOPE', '候选稿试图写入不在本任务范围内的段落，已拒绝', 409, { targetId })
        if (plan.targets.filter(t => t.paragraphId === targetId).length !== 1 || seenTargets.has(targetId)) throw new StoryError('CANDIDATE_DUPLICATE_TARGET', '候选稿重复写入同一目标段', 409)
        seenTargets.add(targetId)
      }
      const text = typeof (p.text ?? p.content) === 'string' ? (p.text ?? p.content) : ''
      if (targetId === null && !text.trim()) continue
      paragraphs.push({ targetId, text: normalizeNewlines(text) })
    }
    if (typeof parsed.note === 'string') note = parsed.note
    if (typeof parsed.keepReason === 'string') keepReason = parsed.keepReason
  }
  if (!structured || paragraphs.filter(p => p.targetId).length === 0 && plan.targets.length === 1 && !structured) {
    // 纯文本兜底：单目标改写只能整段采用；其他范围按空行拆自然段作为新稿。优先保留结构化约束。
    if (!structured) {
      const text = normalizeNewlines(String(raw || '').trim()).replace(/^\x60{3}[a-zA-Z]*\n?/, '').replace(/\n?\x60{3}$/, '').trim()
      if (!text) throw new StoryError('EMPTY_CANDIDATE', '模型没有返回可读候选稿', 502)
      if (plan.targets.length === 1) paragraphs = [{ targetId: plan.targets[0]!.paragraphId, text }]
      else paragraphs = text.split(/\n\s*\n/).map(t => ({ targetId: null, text: t.trim() })).filter(p => p.text)
      note = '模型以纯文本返回，已按范围规则规范化'
    }
  }
  if (!paragraphs.length) throw new StoryError('EMPTY_CANDIDATE', '候选稿没有段落内容', 502)
  if (plan.targets.length > 0) {
    if (plan.scope === 'mixed' && !paragraphs.some(p => p.targetId === null && p.text.trim())) throw new StoryError('CANDIDATE_INCOMPLETE', '混合委托必须同时交付目标段改写和新增自然段；本版只有改写，不能冒充已完成整体委托', 502)
    const targeted = new Set(paragraphs.filter(p => p.targetId).map(p => p.targetId))
    // 改写范围必须覆盖全部指定目标，否则会产生“半改”歧义，整版标为不合格而不是悄悄写入
    for (const t of plan.targets) if (!targeted.has(t.paragraphId)) throw new StoryError('CANDIDATE_INCOMPLETE', '候选稿遗漏了指定改写范围中的段落：' + t.paragraphId, 502)
    for (const p of paragraphs) if (p.targetId && !p.text.trim()) throw new StoryError('EMPTY_CANDIDATE', '候选稿把目标段写为空；首版请显式删除而非空改写', 502)
  }
  const text = paragraphs.map(p => p.text).join('\n\n')
  return { paragraphs, note, keepReason, structured, raw, text }
}

/** Only reject multiple structured deliveries. Fiction can contain numbered alternatives. */
export function assertSingleCandidateDelivery(parsed: ParsedCandidateOutput, raw: string): void {
  // 模型若用顶层数组交付多份备选，同样不是本版一份成稿。
  let top: any = null; try { top = JSON.parse(String(raw || '').trim()) } catch {}
  if (top && typeof top === 'object') {
    for (const k of ['versions', 'alternatives', 'drafts', 'candidates']) if (Array.isArray(top[k]) && top[k].length > 1) throw new StoryError('CANDIDATE_MULTIPLE_DELIVERIES', '一次候选只能交付本版一份成稿，不能在 ' + k + ' 中附带多份备选', 502, { field: k, count: top[k].length })
  }

}

/** 解码一段可能被输出上限截断的 JSON 字符串字面量（不要求结尾引号存在）；只做机械转义还原。 */
function decodePartialJsonString(src: string, start: number): { text: string; end: number; closed: boolean } {
  let out = ''; let i = start
  while (i < src.length) {
    const ch = src[i]!
    if (ch === '"') return { text: out, end: i + 1, closed: true }
    if (ch === '\\') {
      const next = src[i + 1]
      if (next === undefined) break
      if (next === 'n') { out += '\n'; i += 2; continue }
      if (next === 'r') { out += '\r'; i += 2; continue }
      if (next === 't') { out += '\t'; i += 2; continue }
      if (next === 'b') { out += '\b'; i += 2; continue }
      if (next === 'f') { out += '\f'; i += 2; continue }
      if (next === 'u') {
        const hex = src.slice(i + 2, i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue }
        break
      }
      out += next; i += 2; continue
    }
    out += ch; i++
  }
  return { text: out, end: i, closed: false }
}

/**
 * R49：从已收到的残稿/草稿中机械提取可读正文，用于作者自主取用未完成稿。
 * 不补写、不推断语义：只还原已出现的 text/content 字符串，按已出现的 targetId 归属；无法安全映射时返回 null。
 */
export function salvageCandidateDraft(raw: string, plan: CandidatePlan): ParsedCandidateOutput | null {
  const original = String(raw ?? '')
  const trimmed = normalizeNewlines(original).trim()
  if (!trimmed) return null
  const allowed = new Set(plan.targets.map(t => t.paragraphId))
  const clean = trimmed.replace(/^\x60{3}[a-zA-Z]*\n?/, '').replace(/\n?\x60{3}$/, '').trim()
  const parsed = extractJson<any>(clean)
  const paragraphs: { targetId: string | null; text: string }[] = []
  const push = (targetId: any, text: any) => {
    if (typeof text !== 'string') return
    const t = normalizeNewlines(text).trim(); if (!t) return
    let tid: string | null = typeof targetId === 'string' && targetId !== 'null' && targetId !== '' ? targetId : null
    if (tid !== null && !allowed.has(tid)) return
    if (tid !== null && paragraphs.some(p => p.targetId === tid)) return
    paragraphs.push({ targetId: tid, text: t })
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.paragraphs)) {
    for (const p of parsed.paragraphs) {
      if (typeof p === 'string') push(null, p)
      else if (p && typeof p === 'object') push(p.targetId ?? p.targetParagraphId ?? p.paragraphId ?? null, p.text ?? p.content)
    }
  }
  if (!paragraphs.length && (clean.startsWith('{') || clean.startsWith('[') || /"(?:text|content)"\s*:/.test(clean))) {
    // 部分 JSON：按出现顺序还原已经到达的 text/content；targetId 只取同一段之前、上一个 text 之后真正出现过的值。
    const re = /"(?:text|content)"\s*:\s*"/g; let m: RegExpExecArray | null; let prevEnd = 0
    while ((m = re.exec(clean))) {
      const dec = decodePartialJsonString(clean, re.lastIndex)
      const between = clean.slice(prevEnd, m.index)
      let found: RegExpExecArray | null = null
      const tm = /"(?:targetId|targetParagraphId|paragraphId)"\s*:\s*(?:"([^"]*)"|null)/g; let last: RegExpExecArray | null
      while ((last = tm.exec(between))) found = last
      push(found && found[1] ? found[1] : null, dec.text)
      prevEnd = dec.end
      re.lastIndex = Math.max(re.lastIndex, dec.end)
    }
  }
  if (!paragraphs.length) {
    // 非 JSON 的纯文本残稿才按自然段拆；以 JSON 脚手架开头却没有任何可还原文字时，不把标记当正文。
    if (/^[\{\[]/.test(clean)) return null
    const text = clean.trim(); if (!text) return null
    if (plan.targets.length === 1) paragraphs.push({ targetId: plan.targets[0]!.paragraphId, text })
    else for (const part of text.split(/\n\s*\n/)) { const t = normalizeNewlines(part).trim(); if (t) paragraphs.push({ targetId: null, text: t }) }
  }
  if (!paragraphs.length) return null
  // 单目标改写时，已到达正文但 targetId 尚未写出/被截断：唯一目标可安全归属。
  if (plan.targets.length === 1 && paragraphs.length === 1 && paragraphs[0]!.targetId === null) paragraphs[0] = { targetId: plan.targets[0]!.paragraphId, text: paragraphs[0]!.text }
  // 多目标改写只有无归属新增段时不能安全写回目标，交还作者复制或另选。
  if (plan.targets.length > 0 && paragraphs.every(p => p.targetId === null)) return null
  return { paragraphs, note: '草稿尚未完成结构化交付，以下为已收到文字的机械提取', keepReason: '', structured: true, raw: original, text: paragraphs.map(p => p.text).join('\n\n') }
}

export class ExploreService {
  /** 由同一业务组合注入：在每条模型请求发出前检查所属作者托付的硬额度。 */
  beforeModelCall?: (input: { batchId?: string | null; candidateId?: string | null; purpose?: string }) => void
  readonly store: any
  readonly works: WorkService
  readonly world: WorldService
  readonly library: LibraryService
  readonly svc: HostServices
  readonly llm: LlmClient
  readonly config: any
  readonly gate: ConcurrencyGate
  private controllers = new Map<string, AbortController>()
  private waiters = new Map<string, Promise<void>>()
  private clientSeq = 0
  private draftTableReady = false
  /** R44：由同一业务组合启用后，候选可按需查询本书保留维度与有效借用方法；裸 ExploreService 保持旧工具集。 */
  knowledgeToolsEnabled = false
  /** R44：仅在作者/对话明确指定某临时版本作为本批创作条件时，取该版本已选净变化的冻结快照。 */
  private trialContextProvider?: (workId: string, trialId: string) => any
  setTrialContextProvider(provider: (workId: string, trialId: string) => any): void { this.trialContextProvider = provider }

  constructor(svc: HostServices, llm: LlmClient, config: any = {}) {
    this.svc = svc; this.works = svc.works; this.world = svc.world; this.library = svc.library; this.store = svc.works.store; this.llm = llm; this.config = config
    this.gate = new ConcurrencyGate(Number(config.maxConcurrentCandidates) || 2)
  }

  // ───────────────────────── 批次创建与任务调度 ─────────────────────────
  resolvePlan(workId: string, input: { scope?: string; instruction?: string; targetChapterId?: string; targetParagraphId?: string; targetParagraphIds?: string[]; mode?: string; selectionParagraphId?: string }): CandidatePlan {
    this.works.requireWork(workId)
    const scope = input.scope || 'direction'
    if (!['direction', 'paragraph', 'scene', 'chapter', 'mixed'].includes(scope)) throw new StoryError('BAD_SCOPE', '试写范围只能是 direction、paragraph、scene、chapter 或 mixed', 400)
    const snap = this.works.getSnapshot(workId)
    const allParas = snap.chapters.flatMap((c: any) => c.paragraphs.map((p: any) => ({ ...p, chapterTitle: c.title })))
    if (scope === 'direction') return { targets: [], anchorChapterId: snap.work.lastChapterId || snap.chapters[0]?.id || null, anchorAfterParagraphId: snap.work.lastParagraphId || null, rewrite: false, scope }
    if (scope === 'paragraph' || scope === 'scene' || scope === 'mixed') {
      const wanted = (Array.isArray(input.targetParagraphIds) && input.targetParagraphIds.length ? input.targetParagraphIds : [input.targetParagraphId || input.selectionParagraphId]).map((x: any) => String(x || '')).filter(Boolean)
      const ids = [...new Set(wanted)]
      if (!ids.length) { if (scope === 'mixed') throw new StoryError('BAD_REQUEST', '混合委托需要明确的既有改写段落；请指出要改写的段落，不能用续写代替', 400); return { targets: [], anchorChapterId: snap.work.lastChapterId || snap.chapters[0]?.id || null, anchorAfterParagraphId: snap.work.lastParagraphId || null, rewrite: false, scope } }
      if (ids.length > 8) throw new StoryError('BAD_REQUEST', '单次试写最多指定 8 个目标段落', 400)
      const targets = ids.map((pid: string) => { const p = allParas.find((x: any) => x.id === pid); if (!p) throw new StoryError('PARAGRAPH_NOT_FOUND', '试写目标段落不存在：' + pid, 404); return { paragraphId: p.id, chapterId: p.chapterId, version: p.version, text: p.text, orderIndex: p.orderIndex, chapterTitle: p.chapterTitle } })
      const last = targets[targets.length - 1]
      return { targets, anchorChapterId: last.chapterId, anchorAfterParagraphId: last.paragraphId, rewrite: true, scope, chapterTitle: targets[0].chapterTitle }
    }
    // chapter
    let cid = input.targetChapterId || (input.selectionParagraphId ? snap.chapters.find((c: any) => c.paragraphs.some((p: any) => p.id === input.selectionParagraphId))?.id : null) || snap.work.lastChapterId || snap.chapters[snap.chapters.length - 1]?.id
    const ch = snap.chapters.find((c: any) => c.id === cid); if (!ch) throw new StoryError('CHAPTER_NOT_FOUND', '试写目标章节不存在', 404)
    const paras = ch.paragraphs.filter((p: any) => p.text && p.text.trim())
    const rewrite = (input.mode === 'rewrite') || (input.mode !== 'continue' && /重写|改写|改这章|改一下这章/.test(input.instruction || ''))
    if (rewrite) {
      if (!paras.length) return { targets: [], anchorChapterId: ch.id, anchorAfterParagraphId: null, rewrite: false, scope, chapterTitle: ch.title }
      return { targets: paras.map((p: any) => ({ paragraphId: p.id, chapterId: ch.id, version: p.version, text: p.text, orderIndex: p.orderIndex, chapterTitle: ch.title })), anchorChapterId: ch.id, anchorAfterParagraphId: paras[paras.length - 1].id, rewrite: true, scope, chapterTitle: ch.title }
    }
    return { targets: [], anchorChapterId: ch.id, anchorAfterParagraphId: paras.length ? paras[paras.length - 1].id : null, rewrite: false, scope, chapterTitle: ch.title }
  }

  createBatch(input: { workId: string; conversationId?: string | null; userMessageId?: string | null; runId?: string | null; scope?: string; instruction?: string; versions?: number; directions?: string[]; targetChapterId?: string; targetParagraphId?: string; targetParagraphIds?: string[]; mode?: string; selectionParagraphId?: string; opId?: string; trialId?: string; extraMeta?: Record<string, any> }): any {
    const workId = input.workId; this.works.requireWork(workId)
    const versions = Number(input.versions ?? 1)
    if (!Number.isInteger(versions) || versions < 1 || versions > 3) throw new StoryError('BAD_VERSIONS', '一次试写只支持 1–3 版', 400)
    const instruction = String(input.instruction || '').trim(); if (!instruction) throw new StoryError('EMPTY_INSTRUCTION', '试写需要有具体要求或方向', 400)
    const directions = Array.isArray(input.directions) ? input.directions.map((x: any) => String(x || '').trim()) : []
    if (directions.length && directions.length !== versions) throw new StoryError('BAD_DIRECTIONS', '每版独立方向的数量必须与版本数一致', 400)
    if (directions.some(d => !d)) throw new StoryError('EMPTY_DIRECTION', '每版独立方向不能为空；共同边界请写进委托要求', 400)
    if (directions.some(d => d.length > 1200)) throw new StoryError('DIRECTION_TOO_LONG', '单版方向过长，请收敛为一版可执行的明确方向', 400)
    if (input.opId) { const ex = this.store.one('SELECT * FROM batches WHERE id=?', input.opId); if (ex) return { batch: this.batchView(ex.id), deduped: true } }
    const plan = this.resolvePlan(workId, input)
    let trialSnapshot: any = null
    if (input.trialId) {
      if (!this.trialContextProvider) throw new StoryError('TRIAL_CONTEXT_UNAVAILABLE', '当前服务未接通临时版本取材，未发起试写', 409)
      trialSnapshot = this.trialContextProvider(workId, String(input.trialId)); if (!trialSnapshot) throw new StoryError('TRIAL_NOT_FOUND', '当前作品找不到本次指定的临时版本', 404)
    }
    const w = this.works.requireWork(workId)
    const baseRevisionId = w.head_revision_id ?? null
    const batchId = input.opId ? (input.opId.startsWith('batch_') ? input.opId : 'batch_' + input.opId) : newId('batch')
    const now = nowIso()
    // R49 本轮：每次实际试写委托都冻结发起时的实际接收方与授权代次；普通候选（无附件）也不把旧任务转投新服务。
    const dmForBinding: any = (this as any).dialogueMaterials || (this.svc as any).dialogueMaterials
    const delegationBinding: DeliveryBinding = currentReceiverBinding(this.llm, dmForBinding)
    this.store.transaction(() => {
      this.store.run('INSERT INTO batches(id,work_id,conversation_id,user_message_id,run_id,kind,scope,instruction,versions,status,base_revision_id,target_json,meta_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', batchId, workId, input.conversationId ?? null, input.userMessageId ?? null, input.runId ?? null, 'draft', plan.scope, instruction, versions, 'queued', baseRevisionId, JSON.stringify(plan), JSON.stringify({ ...(directions.length ? { versionDirections: directions } : {}), ...(input.extraMeta || {}), ...(trialSnapshot ? { trialId: trialSnapshot.trialId, trialSnapshot } : {}), delegationBinding }), now)
      for (let i = 0; i < versions; i++) {
        const cid = newId('cand')
        this.store.run('INSERT INTO candidates(id,batch_id,work_id,idx,status,phase,attempt,created_at,base_json,target_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)', cid, batchId, workId, i + 1, 'queued', 'queued', 1, now, JSON.stringify({ baseRevisionId, targets: plan.targets }), JSON.stringify(plan), JSON.stringify({ candidateIdx: i, versions, direction: directions[i] || null }))
      }
    })
    const done = this.runBatch(batchId).catch((e) => { try { this.store.run("UPDATE batches SET status='failed', error=?, finished_at=? WHERE id=?", String(e?.message || e), nowIso(), batchId) } catch {} })
    this.waiters.set(batchId, done)
    return { batch: this.batchView(batchId), deduped: false }
  }

  async waitForBatch(batchId: string, timeoutMs = 300000): Promise<any> {
    const p = this.waiters.get(batchId)
    if (p) await Promise.race([p, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('WAIT_TIMEOUT')), timeoutMs))])
    return this.batchView(batchId)
  }
  private async runBatch(batchId: string): Promise<void> {
    const b = this.store.one('SELECT * FROM batches WHERE id=?', batchId); if (!b) return
    if (b.status === 'cancelled') return
    this.store.run("UPDATE batches SET status='running', started_at=COALESCE(started_at,?) WHERE id=?", nowIso(), batchId)
    const cands = this.store.all('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx', batchId)
    await Promise.allSettled(cands.map((c: any) => this.gate.run(() => this.runCandidate(c.id))))
    this.updateBatchStatus(batchId)
  }
  /** 以候选当前状态为准派生批次状态；撤销“弃用”等通用操作只改候选，回读时也不会留下过期批次徽标。 */
  private derivedBatchStatus(b: any, s: string[]): string {
    if (!b) return 'missing'
    if (['cancelled'].includes(b.status) && s.every((x: string) => ['cancelled', 'unknown', 'failed'].includes(x))) return 'cancelled'
    const doneLike = s.filter((x: string) => ['done', 'adopted', 'partially_adopted'].includes(x)).length
    const settledLike = s.filter((x: string) => ['done', 'adopted', 'partially_adopted', 'discarded'].includes(x)).length
    if (s.some((x: string) => ['queued', 'running'].includes(x))) return 'running'
    if (settledLike === s.length && s.length > 0) return doneLike === 0 && s.every((x: string) => x === 'discarded') ? 'discarded' : 'done'
    if (doneLike > 0) return 'partial'
    if (s.length > 0 && s.every((x: string) => x === 'cancelled')) return 'cancelled'
    if (s.some((x: string) => x === 'incomplete')) return 'incomplete'
    if (s.some((x: string) => x === 'truncated')) return 'truncated'
    if (s.some((x: string) => x === 'unknown')) return 'unknown'
    return 'failed'
  }
  private updateBatchStatus(batchId: string): string {
    const b = this.store.one('SELECT * FROM batches WHERE id=?', batchId); if (!b) return 'missing'
    const s = this.store.all('SELECT status FROM candidates WHERE batch_id=?', batchId).map((r: any) => r.status)
    if (['cancelled'].includes(b.status) && s.every((x: string) => ['cancelled', 'unknown', 'failed'].includes(x))) { this.store.run('UPDATE batches SET finished_at=COALESCE(finished_at,?) WHERE id=?', nowIso(), batchId); return b.status }
    const status = this.derivedBatchStatus(b, s)
    this.store.run('UPDATE batches SET status=?, finished_at=? WHERE id=?', status, ['running', 'queued'].includes(status) ? null : nowIso(), batchId)
    return status
  }

  // ───────────────────────── 单版隔离生成 ─────────────────────────
  private systemBase(): string {
    return ['你是 StoryOS 的候选主创，正在为作者独立完成一版试写。', '规则：只依据本次提供的共享事实、作者委托、你自己的提纲与草稿工作；不读取、猜测或提及同批其他候选、父对话、其他作品或作者私密记录。', '你只能使用提供的只读工具查阅当前作品的原文、世界资料与获准资料；不得尝试任何直接写入、修改原稿、改变偏好或创建任务的调用。', '返回给调用方的提纲、草稿、复读与修订结果都应是可以留档的工作产物，不要输出隐藏推理过程。'].join('\n')
  }
  /** 每次真正发起/续跑候选前重新核对冻结的临时版本：净变化、排除项或状态改变后，旧快照和旧摘要都不得再次进入模型。 */
  private validatedTrialSnapshot(workId: string, bm: any): any { const snapshot = bm?.trialSnapshot || null; if (!snapshot) return null; if (!this.trialContextProvider) throw new LlmCallError('TRIAL_CONTEXT_UNAVAILABLE', '当前服务未接通临时版本取材，未发起试写'); const live = this.trialContextProvider(workId, String(bm.trialId || snapshot.trialId)); if (!live || live.status !== 'active' || live.digest !== snapshot.digest || live.hasChanges !== true) throw new LlmCallError('TRIAL_INPUT_CHANGED', '本次创作依据的临时版本已被修改、排除、改回或搁置；旧稿保留为历史，不用失效材料继续请求，请重新确认当前条件后再派发'); return live }
  private buildCandidateSharedContext(workId: string, plan: CandidatePlan, meta: { candidateIdx: number; versions: number; instruction: string; mandateId?: string | null; directions?: string[]; trialSnapshot?: any; authorOriginal?: string; authorReferences?: any }): { system: string; text: string } {
    const snap = this.works.getSnapshot(workId)
    const { chars, worldKinds, claims } = contextEntities(this.svc, workId)
        const prefs = this.library.effectivePreferences(workId, { chapterId: plan.targets[0]?.chapterId || plan.anchorChapterId || undefined, paragraphId: plan.targets[0]?.paragraphId || plan.anchorAfterParagraphId || undefined })
    const lines: string[] = []
    lines.push('【候选席位】候选席位 ' + (meta.candidateIdx + 1) + '/' + meta.versions + '。只写这一版，独立取材、独立构思。')
    lines.push('【作品】《' + snap.work.title + '》修订 #' + (snap.headRevision?.number ?? 1) + '，共 ' + snap.stats.chapters + ' 章 ' + snap.stats.words + ' 字。')
    if (snap.work.description) lines.push('作品说明：' + snap.work.description)
    lines.push('【作者本次委托｜助手转述与整理（可能与作者原话有出入，不得缩减作者边界）】' + meta.instruction)
    // R46：助手可以整理委托，但作者原话是不可被转述覆盖的共同边界（如“别揭开是谁”）。
    if (typeof meta.authorOriginal === 'string' && meta.authorOriginal.trim()) lines.push('【作者原话｜逐字保留，优先于以上助手转述】\n「' + meta.authorOriginal.trim().slice(0, 20000) + '」')
    if (meta.authorReferences && typeof meta.authorReferences === 'object') { const rendered = renderAuthorReferencesForWriter(meta.authorReferences); if (rendered) lines.push('【作者发送时明确引用的当前对象｜只读本次创作依据】\n（逐字保留以下授权范围与版本线索）\n' + rendered) }
    const ownDirection = Array.isArray(meta.directions) ? meta.directions[meta.candidateIdx] : ''
    if (ownDirection) lines.push('【本版独立方向（只属于这一版；不要读取或猜测同批其他版本的方向或稿件）】' + ownDirection)
    lines.push('【本次范围】' + ({ direction: '方向探索（只产出候选片段，不入正文）', paragraph: '段落改写候选', scene: '局部场景候选', chapter: plan.rewrite ? '整章改写候选' : '整章续写候选', mixed: '混合委托候选（改写指定既有段 + 追加新段，整体预览后由作者决定）' } as any)[plan.scope] || plan.scope)
    if (meta.mandateId) {
      const mandate = this.store.one('SELECT * FROM mandates WHERE id=?', meta.mandateId)
      if (mandate) {
        const reserved: string[] = safeJson(mandate.reserved_json, [])
        if (reserved.length) lines.push('【作者保留、不得擅自决定的边界】' + reserved.join('；'))
        lines.push('【持续托付的约定交付】' + mandate.deliverable + '。只在此范围交可编辑候选，不扩大为整书写作，不改变保留项。')
      }
    }
    if (meta.trialSnapshot) {
      const tv = meta.trialSnapshot
      lines.push('【作者明确带入本次创作的临时版本可能性｜只作本次创作条件，不是已发生事实或正式正文，不赋新授权】')
      lines.push('临时版本「' + tv.name + '」' + (tv.hypothesis?.text ? '；当时假设：' + tv.hypothesis.text : '') + '。')
      lines.push('仅这些选中的净变化进入本次写作（已排除、改回、失效项不提供，也不代表已经发生）：\n' + JSON.stringify({ groups: tv.groups || [], unchanged: tv.unchanged || [], stale: tv.stale || [] }, null, 1))
      if (Array.isArray(tv.directAdjacency) && tv.directAdjacency.length) lines.push('与本次试改直接相邻的本地索引（仅定位，需要原文时自行调用只读工具）：' + JSON.stringify(tv.directAdjacency.slice(0, 12)).slice(0, 3500))
      if (tv.latestAnalysis?.summary || tv.latestAnalysis?.impacts?.length) lines.push('最近一次对同组净变化的核验仅作参考，不是定论：' + JSON.stringify({ summary: tv.latestAnalysis.summary, impacts: tv.latestAnalysis.impacts || [], uncertainties: tv.latestAnalysis.uncertainties || [] }).slice(0, 4500))
      lines.push('若作者要求“就按这种可能/这几处试改写”，请把它作为本版的创作假设或方向条件，最终写完整成稿而不是复制试改表；不把假设写成既定事实，不改变其他版本或正式正文。与作者本次明确要求、保留边界或当前正式依据冲突时，以本次要求和共同边界为准并诚实处理不确定性。')
    }
    const outline = this.world.listEntities(workId, 'outline')
    if (outline.length) lines.push('【大纲计划】' + outline.slice(0, 30).map((o: any) => o.name + (o.data?.content ? '：' + String(o.data.content).slice(0, 80) : '')).join('；'))
    if (chars.length) lines.push('【人物】' + chars.slice(0, 30).map((c: any) => c.name + '（' + String(c.summary || '').slice(0, 140) + '）').join('；'))
    if (worldKinds.length) lines.push('【世界设定】' + worldKinds.slice(0, 30).map((e: any) => e.name + '：' + String(e.summary || '').slice(0, 100)).join('；'))
    const activeClaims = claims.filter((c: any) => ['fact', 'said', 'world_rule'].includes(c.channel)).slice(0, 40)
    if (activeClaims.length) lines.push('【获准共享的公共事实与公开说法（不含人物私有认知）】' + activeClaims.map((c: any) => ({ fact: '事实', said: '说法', believes: '相信', misbelieves: '误信', knows: '知道', unknown: '未知', world_rule: '规则' } as any)[c.channel] + '：' + String(c.content).slice(0, 160)).join('；'))
        if (prefs.length) lines.push('【本轮生效的写作偏好（与对话、审稿共用同义规则；优先遵守本次作者要求与更具体范围）】\n' + renderPreferencesPrompt(prefs))
    const knowledge = authorizedKnowledgeForTask(this.svc, workId, [meta.instruction, plan.scope, ...plan.targets.map((t: any) => t.text || ''), ...(meta.trialSnapshot ? [meta.trialSnapshot.name || '', meta.trialSnapshot.hypothesis?.text || '', JSON.stringify(meta.trialSnapshot.groups || [])] : [])].join('\n'))
    if (knowledge.text) lines.push(knowledge.text)
    const mats = this.library.listMaterials({ workId, limit: 15 })
    if (mats.length) lines.push('【可按需取用的资料（标题，仅列获准范围）】' + mats.map((m: any) => m.title + (m.visibility === 'pool' ? '[共享]' : '')).join('；') + '。需要原文时用 storyos_read_material，不要凭空引用。')
    const chs = snap.chapters
    if (plan.targets.length) {
      lines.push('【必须改写的目标原文（targetId 唯一，不得改写到其他段落）】')
      for (const t of plan.targets) {
        const ch = chs.find((c: any) => c.id === t.chapterId)
        const idx = ch?.paragraphs.findIndex((p: any) => p.id === t.paragraphId) ?? -1
        if (idx > 0) lines.push('（上一段参考，勿改写）' + String(ch.paragraphs[idx - 1].text).slice(0, 500))
        lines.push('TARGET ' + t.paragraphId + '（版本 ' + t.version + '，' + (t.chapterTitle || '') + '）：' + t.text)
        if (ch && idx >= 0 && idx < ch.paragraphs.length - 1) lines.push('（下一段参考，勿改写）' + String(ch.paragraphs[idx + 1].text).slice(0, 500))
      }
      if (plan.scope === 'mixed') lines.push('【混合委托：改写既有目标 + 追加新段，一次形成整体候选】本版必须同时完成两部分：①用各自 targetId 交付上述每个目标段的改写整段；②在这些目标之后续写至少一个新增自然段，targetId 必须为 null，并与改写后的段落按最终阅读顺序放在同一个 paragraphs 数组。不得只改写而漏掉续写，不得只追加而漏掉改写，也不得把新增段写成替换既有段落。只形成候选，不改正式正文。')
    } else {
      const ch = chs.find((c: any) => c.id === plan.anchorChapterId) || chs[0]
      if (ch) {
        lines.push('【落点章节】《' + ch.title + '》，现有 ' + ch.paragraphs.length + ' 段。')
        const recent = ch.paragraphs.slice(-(plan.scope === 'direction' ? 4 : 8)).filter((p: any) => p.text.trim())
        if (recent.length) lines.push('【本章近期原文（保持衔接，勿直接改写）】\n' + recent.map((p: any) => p.text).join('\n\n'))
        const ci = chs.findIndex((c: any) => c.id === ch.id)
        if (ci > 0 && recent.length < 2) { const prev = chs[ci - 1]; const prevParas = prev.paragraphs.filter((p: any) => p.text.trim()).slice(-3); if (prevParas.length) lines.push('【上一章《' + prev.title + '》结尾参考】\n' + prevParas.map((p: any) => p.text).join('\n\n')) }
      }
    }
    return { system: this.systemBase(), text: lines.join('\n') }
  }
  private async activeCheck(candidateId: string, runId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new LlmCallError('CANCELLED', '候选任务已取消')
    const c = this.store.one('SELECT status FROM candidates WHERE id=?', candidateId)
    const r = this.store.one('SELECT status FROM runs WHERE id=?', runId)
    if (!c || c.status === 'cancelled' || (r && r.status === 'cancelled')) throw new LlmCallError('CANCELLED', '候选任务已取消')
    if (!c || ['failed', 'done', 'adopted', 'partially_adopted', 'unknown', 'truncated', 'unsupported'].includes(c.status)) throw new LlmCallError('STALE_TASK', '候选任务已不在运行状态')
  }
  private candidateOutputLimit(): number | undefined { try { const n = Number((this.llm as any).status?.()?.maxOutputTokens); return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined } catch { return undefined } }
  private async loggedCall(runId: string, candidateId: string, batchId: string, workId: string, purpose: string, system: string, messages: any[], tools: any[] | undefined, signal: AbortSignal | undefined): Promise<LlmCompletion> {
    const route = this.llm.resolveRoute()
    this.beforeModelCall?.({ batchId, candidateId, purpose })
    const callId = newId('call'), seq = ++this.clientSeq, started = Date.now(), now = nowIso()
    const outputLimit = this.candidateOutputLimit()
    const requestRecord = { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort ?? null, ...(outputLimit ? { maxTokens: outputLimit } : {}), system, messages, tools: tools ?? [] }
    this.store.run('INSERT INTO llm_calls(id,run_id,conversation_id,work_id,batch_id,candidate_id,role,purpose,seq,provider,model,request_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', callId, runId, this.store.one('SELECT conversation_id FROM batches WHERE id=?', batchId)?.conversation_id ?? null, workId, batchId, candidateId, 'lead', purpose, seq, route.provider, route.model, JSON.stringify(requestRecord), 'running', now)
    try {
      const comp = await this.llm.complete({ route, system, messages, tools, signal, purpose: 'storyos_' + purpose, sessionId: runId, ...(outputLimit ? { maxTokens: outputLimit } : {}) })
      this.store.run('UPDATE llm_calls SET response_text=?, tool_calls_json=?, usage_json=?, status=?, latency_ms=?, finished_at=? WHERE id=?', comp.text, JSON.stringify(comp.toolCalls), JSON.stringify(comp.usage || {}), 'done', Date.now() - started, nowIso(), callId)
      if (comp.finishKind === 'length' || comp.finishKind === 'max_tokens') {
        const partial = String(comp.text || '')
        throw new LlmCallError('MODEL_OUTPUT_TRUNCATED', '模型达到本次输出上限，只返回了未完成内容；已保留残稿，不标为成稿、不触发章后阅读，也不自动重发', { partialText: partial, finishKind: comp.finishKind, purpose, usage: comp.usage || {} })
      }
      return { ...comp, callRecordId: callId } as any
    } catch (e: any) {
      if (e?.code === 'MODEL_OUTPUT_TRUNCATED') throw e
      this.store.run('UPDATE llm_calls SET status=?, error=?, latency_ms=?, finished_at=? WHERE id=?', e?.code === 'CANCELLED' || e?.code === 'ABORTED' ? 'cancelled' : 'error', String(e?.message || e).slice(0, 800), Date.now() - started, nowIso(), callId)
      throw e
    }
  }
  private addUsage(total: any, usage: any): any {
    for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) if (typeof usage?.[k] === 'number') total[k] = (total[k] || 0) + usage[k]
    return total
  }
  /** 以逐次落库的模型回执为唯一费用账本；候选显示汇总不再信任内存累计或旧版本低估的usage_json。 */
  private settledCandidateUsage(candidateId: string): any {
    const out: any = {}
    for (const row of this.store.all("SELECT usage_json FROM llm_calls WHERE candidate_id=? AND status='done' AND usage_json IS NOT NULL", candidateId) as any[]) this.addUsage(out, safeJson(row.usage_json, {}))
    return out
  }
  /** R47：作者发送时选中的对话材料随本版冻结；写稿端自己的运行可检索并按冻结版本回读，不能读兄弟版/其他会话。 */
  private candidateMaterialTools(refs: AuthorReferences | null | undefined): ToolSpec[] {
    if (!refs) return []
    const dm: any = (this as any).dialogueMaterials || (this.svc as any).dialogueMaterials
    const binding = materialBindingFromReferences(refs)
    if (!dm || !binding || !readableTextMaterialIds(refs).length) return []
    return dm.createReadbackTools(binding) as ToolSpec[]
  }
  /** R48：记录旧任务因接收方改变/无法确认而暂停；恢复原服务也不会自动解除，作者须重新选材并发起新委托。 */
  private pauseTaskMaterials(batchId: string, reason: string, detail = ''): void {
    try {
      const row = this.store.one('SELECT meta_json FROM batches WHERE id=?', batchId); if (!row) return
      const meta: any = safeJson(row.meta_json, {}) || {}
      if (!meta.materialAuthorizationPaused) { meta.materialAuthorizationPaused = { at: nowIso(), reason, detail: detail.slice(0, 400) }; this.store.run('UPDATE batches SET meta_json=? WHERE id=?', JSON.stringify(meta), batchId) }
    } catch {}
  }
  /**
   * R48/R49：带对话附件的候选在首次调用、每次工具往返、重试与续写前都要过同一守卫。
   * 原冻结接收方/代次不符、凭据无法确认、附件被撤销/移除，或任务已被暂停时，返回明确原因；调用方不得向当前服务发送旧材料。
   */
  private materialTaskIssue(batchId: string, refs: any): { code: string; message: string } | null {
    const dm: any = (this as any).dialogueMaterials || (this.svc as any).dialogueMaterials
    const dialogue = refs?.dialogueMaterials
    const mats: any[] = Array.isArray(dialogue?.materials) ? dialogue.materials : []
    const binding = materialBindingFromReferences(refs)
    const carried: any[] = Array.isArray(refs?.carriedExcerpts) ? refs.carriedExcerpts : []
    const hasMaterials = !!(mats.length || binding?.pins?.length)
    const row: any = this.store.one('SELECT meta_json FROM batches WHERE id=?', batchId)
    const bm: any = safeJson(row?.meta_json, {}) || {}
    if (bm.materialAuthorizationPaused) return { code: 'MATERIAL_AUTHORIZATION_PAUSED', message: '这次试写原先获准的材料授权已暂停（' + String(bm.materialAuthorizationPaused.reason || '接收方改变') + '）；旧稿与本机记录保留，旧任务不会转投或自动恢复。如需继续，请在当前服务重新选择材料并发起新的试写。' }
    // R49 本轮：所有试写任务在首轮、每次工具往返、重试/续写前都核对发起时的实际接收方与授权代次（含只有普通作者委托/无附件的任务）。
    const delegationIssue = (): { code: string; message: string } | null => {
      if (!bm.delegationBinding) return null
      const nowBinding: DeliveryBinding = currentReceiverBinding(this.llm, dm)
      if (!sameReceiverBinding(bm.delegationBinding, nowBinding)) return { code: 'DELEGATION_RECEIVER_CHANGED', message: DELEGATION_RECEIVER_CHANGED_MESSAGE }
      return null
    }
    if (!hasMaterials && !carried.length) return delegationIssue()
    // R49 复核整改：只有作者明确带入的旧助手选段（没有附件/pins）也必须核对创建时的接收方+授权代次；
    // 首轮、每次工具往返、重试/续写都会走本函数。先 reconcile 当前路由，确保切回原服务也因代次递增失效。
    const current = resolveDeliveryReceiver(this.llm)
    if (dm && typeof dm.reconcileRecipient === 'function') dm.reconcileRecipient(current)
    const liveGen = dm && typeof dm.receiverGeneration === 'function' ? Math.max(1, Number(dm.receiverGeneration()) || 1) : null
    if (carried.length) {
      let problem: { code: string; reason: string; message: string } | null = null
      for (const c of carried) {
        const sr: any = c?.sourceReceiver
        if (!sr || typeof sr !== 'object' || sr.confirmed !== true || typeof sr.id !== 'string' || !sr.id || typeof sr.generation !== 'number' || !Number.isFinite(sr.generation)) {
          problem = { code: 'CARRIED_EXCERPT_RECEIVER_UNRECORDED', reason: 'carried_excerpt_unrecorded', message: '这次试写带入的旧助手选段缺少当初的接收方/授权版本记录，无法确认可安全发送给当前服务；旧任务已暂停，不会调用模型或把选段交给当前服务。旧稿与本机记录保留，请重新选择或在当前回复中重新带入。' }
          break
        }
        if (!(current.confirmed === true && current.id) || String(sr.id) !== String(current.id) || liveGen === null || Number(sr.generation) !== Number(liveGen)) {
          problem = { code: 'CARRIED_EXCERPT_RECEIVER_CHANGED', reason: 'carried_excerpt_receiver_changed', message: '当前接收方或授权版本已变化，这次试写带入的旧助手选段不会发送给当前服务；旧任务已暂停，不会发起模型请求。旧稿与本机记录保留，请用当前服务重新选择或在当前回复中重新带入后再继续。' }
          break
        }
      }
      if (problem) { this.pauseTaskMaterials(batchId, problem.reason, problem.message); return { code: problem.code, message: problem.message } }
      if (!hasMaterials) return delegationIssue()
    }
    const frozen = dialogue?.receiver
    // 仅直接在裸服务上新挂 DialogueMaterialsService 的旧宿主回归没有接收方管线；真正独立应用运行时始终注入 receiverResolver，绝不走此兼容分支。
    if (dm && typeof dm.receiverResolver !== 'function' && (!frozen || frozen.basis === 'not-supplied')) { const state = typeof dm.bindingAccessState === 'function' ? dm.bindingAccessState(binding) : { ok: true, reason: 'missing_pins' }; if (!state.ok && state.reason === 'revoked') return { code: 'MATERIAL_ACCESS_REVOKED', message: '这次试写所依据的材料访问授权已撤销或移除，不能继续把它交给模型；旧稿与已发生回执保留。' }; return null }
    if (!frozen || frozen.confirmed !== true || !frozen.id) return { code: 'MATERIAL_RECIPIENT_UNCONFIRMED', message: '这次试写没有可确认的原始接收方记录，不能把其中的材料交给当前服务；旧稿保留，请重新选择材料并发起新的试写。' }
    if (!current.confirmed || !current.id || current.id !== frozen.id) {
      this.pauseTaskMaterials(batchId, 'receiver_changed', '当前接收方与原冻结接收方不同或无法确认')
      return { code: 'MATERIAL_RECIPIENT_CHANGED', message: '实际接收方已改变或无法确认仍是原接收方；这次带旧材料的试写已暂停，不会把旧材料或旧稿转给当前服务。旧稿保留，如需继续请重新选择材料并发起新的试写。' }
    }
    if (!dm || !binding) return { code: 'MATERIAL_AUTHORIZATION_PAUSED', message: '找不到这次试写的材料冻结记录，不能继续把材料交给服务；旧稿保留，请重新选择材料。' }
    const state = typeof dm.bindingAccessState === 'function' ? dm.bindingAccessState(binding) : { ok: true, reason: null }
    if (!state.ok) {
      if (state.reason === 'receiver') { this.pauseTaskMaterials(batchId, 'receiver_changed', '接收方代次与原授权不符'); return { code: 'MATERIAL_RECIPIENT_CHANGED', message: '实际接收方已变化；这次带材料的旧任务不能继续，也不会在换回原服务后自动恢复。旧稿保留，请重新选择材料并发起新的试写。' } }
      return { code: 'MATERIAL_ACCESS_REVOKED', message: '这次试写所依据的材料访问授权已撤销或移除，不能继续把它交给模型；旧稿与已发生回执保留，如需继续请重新选择仍可用的材料。' }
    }
    return delegationIssue()
  }
  private candidateMessage(prompt: string, refs: AuthorReferences | null | undefined): any {
    const message: any = LlmClient.userMessage(prompt)
    // 与主对话共用冻结上下文：仅当模型/路由明确支持图像且冻结上下文实际包含 data URL 时，将图像附在给写稿端的第一条消息。
    for (const m of refs?.dialogueMaterials?.materials || []) if (m.kind === 'image' && m.image?.status === 'included' && typeof m.image.dataUrl === 'string') message.content.push({ type: 'image', mimeType: m.image.mime || 'image/png', dataUrl: m.image.dataUrl, attachmentId: m.attachmentId })
    return message
  }

  private autonomousTools(candidateId: string, workId: string, refs: AuthorReferences | null | undefined, draftTrace: { last?: any } = {}, engine: string | null = null, offerOwnDraftRead = false): ToolSpec[] {
    const tools: ToolSpec[] = [...buildReadTools(this.svc, workId, { role: 'draft', knowledgeTools: this.knowledgeToolsEnabled }), ...this.candidateMaterialTools(refs)]
    // R49：续写时可回读本版当前草稿的较早部分；只读当前运行候选自己的 draft，不接触其他版本、候选、书或材料。
    const ownDraft: ToolSpec = {
      name: 'storyos_read_own_draft', readOnly: true, scope: 'candidate',
      description: '只读回看本版当前草稿（仅你这一版正在运行的 draft，不含其他版本/候选/作品或材料）。续写时若只收到较长草稿的最新末段，可用它按 UTF-16 偏移 [start,end) 回读较早部分；每次最多返回一个分块（默认且最多 16000 字符）。不是必需步骤。',
      parameters: { type: 'object', properties: { start: { type: 'integer', minimum: 0, description: '起始 UTF-16 偏移（含），默认 0' }, end: { type: 'integer', minimum: 0, description: '结束 UTF-16 偏移（不含），可省略；超过分块上限时按实际返回偏移截断' } }, additionalProperties: false },
      handler: async (args: any) => {
        const cur = this.store.one('SELECT status,draft FROM candidates WHERE id=?', candidateId)
        if (!cur || cur.status !== 'running') throw new LlmCallError('STALE_TASK', '本版已不在运行，不能回读草稿')
        const draft = sanitizeModelText(this.store, workId, String(cur.draft || ''))
        const total = draft.length
        const maxChunk = Math.max(1, Math.min(16000, Math.floor(Number(this.config?.candidateOwnDraftReadChunkChars) || 16000)))
        let start = args?.start === undefined || args?.start === null ? 0 : Number(args.start)
        if (!Number.isInteger(start) || start < 0) throw new Error('start 必须是非负整数（UTF-16 偏移）')
        if (start > total) start = total
        let end = args?.end === undefined || args?.end === null ? Math.min(total, start + maxChunk) : Number(args.end)
        if (!Number.isInteger(end) || end < 0) throw new Error('end 必须是非负整数（UTF-16 偏移）')
        if (end < start) throw new Error('end 不能小于 start')
        end = Math.min(end, total, start + maxChunk)
        return { start, end, totalChars: total, charCount: end - start, text: draft.slice(start, end), eof: end >= total, maxChunk, source: '本版当前草稿（仅本候选自己的运行草稿）', note: '偏移为 UTF-16 码元（与 JavaScript 字符串一致）；原文字取自本版当前草稿。' }
      },
    }
    const checkpoint: ToolSpec = {
      name: 'storyos_candidate_checkpoint', readOnly: false, scope: 'candidate',
      description: '可选的自管工作台：把你自己此刻的 plan（计划）、draft（试写草稿）或 review（回头核对/纠错记录）保存到本版记录，稍后仍可修改或继续取材。不改作品原文、世界、偏好或其他版本，不调用模型，也不是最终交付；只在对你完成这一版有帮助时使用，不是必需步骤。',
      parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['plan', 'draft', 'review'], description: 'plan=计划；draft=自己的试写草稿；review=自己的核对与纠错记录' }, content: { type: 'string', description: '要暂存的工作内容；可稍后重写' } }, required: ['kind', 'content'], additionalProperties: false },
      handler: async (args: any) => {
        const c = this.store.one('SELECT status,attempt FROM candidates WHERE id=?', candidateId); if (!c || c.status !== 'running') throw new LlmCallError('STALE_TASK', '本版已不在运行，工作台不写入')
        const col = args?.kind === 'plan' ? 'plan' : args?.kind === 'draft' ? 'draft' : args?.kind === 'review' ? 'critique' : ''
        const content = typeof args?.content === 'string' ? args.content : ''
        if (!col) throw new Error('kind 只能是 plan、draft 或 review')
        if (!content.trim()) throw new Error('content 不能为空')
        // R49：完整保存实际收到的全部文字，不再截成 12000 字符前缀；每次保存另留一个不可覆盖的版本。
        this.store.run('UPDATE candidates SET ' + col + '=? WHERE id=?', content, candidateId)
        const version = this.saveDraftVersion(candidateId, Number(c.attempt) || 1, 'checkpoint_' + String(args.kind), 'workbench', content, engine)
        if (args.kind === 'draft' && version) draftTrace.last = version
        return { saved: true, kind: args.kind, fullContentSaved: true, charCount: content.length, sha256: version?.sha256 || sha256(content), ...(version ? { draftVersionId: version.id } : {}), belongsTo: '本版私有工作台', note: '这是你的工作记录，已完整保存（不截断）；尚未交付成稿；继续按你的判断工作，准备好后只返回本版最终 JSON。' }
      },
    }
    return [...tools, ...(offerOwnDraftRead ? [ownDraft] : []), checkpoint]
  }

  private agentPrompt(shared: { system: string; text: string }, plan: CandidatePlan, meta: { idx: number; versions: number }): string {
    const format = plan.targets.length
      ? '{"paragraphs":[{"targetId":"目标段落ID","text":"这版最终整段正文"}],"note":"可选：本版取舍简述","keepReason":"可选：有依据的保留/修改简述"}。必须且只能覆盖以下目标 ID，每个恰好一次：' + plan.targets.map(t => t.paragraphId).join('、') + '。若确有新增段落，可另加 targetId 为 null 的段落。'
      : '{"paragraphs":[{"targetId":null,"text":"这版最终第一段正文"},{"targetId":null,"text":"这版最终第二段正文"}],"note":"可选：本版取舍简述","keepReason":"可选：有依据的保留/修改简述"}。所有段落 targetId 必须为 null。'
    return [shared.text, '', '【本版任务与自主工作方式】', '你是独立完成这一版的智能体；第 ' + meta.idx + '/' + meta.versions + ' 版只属于你。作者只给了结果目标，过程由你决定。', '你可以按任务自行决定是否以及何时：查阅原文/资料/获准维度与方法、规划、写提纲、试写、回头复读、查找反证、改写纠错、保留，或凭已有依据直接收束。是否需要查资料、查正文或核对作者提到的依据，由你按作者要求和任务自行判断；应用不要求固定查证步骤，也不会在成稿后另调模型裁定。没有固定阶段顺序、轮次配比、必填提纲或必须调用的步骤；不要为了“走流程”而无谓取材或复读。工具若有用就自行调用，也可以完全不用。可选 storyos_candidate_checkpoint 只是你的私有草稿纸，不会入正文或给其他版本看；应用只如实记录实际发生的工具回执，不把自述当成事实已核实。', '无论花多少步，最终只交付这一版的一份完整成稿，不交付提纲替代正文，不给两个备选/两份编号版本，不提及其他候选。若收到程序的结构/格式校验反馈，只修正本次交付的格式或范围问题，保留你已写好的这一版方向与有效表达，不另起多版。', '准备好最终交付时不再调用工具，只返回一个合法 JSON 对象，形如：', format, '正文必须是你真正交付的内容，不要附加 Markdown 说明；若该版独立方向或共同保留边界不适用/有冲突，按作者要求取舍并在 note 如实简述。'].join('\n')
  }

  private repairFeedback(code: string, message: string): string {
    return '【程序结构校验未通过，仅修正本次交付格式】' + message + '（代码 ' + code + '）。此前输出和已发生用量已留档，不会作为成稿；成功版本与其他版本不受影响。这是机械格式修复，不改变你的创作方向。请针对上述结构/格式问题实际整理成一份完整、单一的本版成稿，再只返回合法 JSON；保留你已经写好的方向与有效表达，不要重新生成多份备选，也不要代写其他版本。'
  }

  /** R47：独立产品只剩一条候选执行路径；旧四阶段实现、配置开关与提示词均已退出。 */
  private runCandidate(candidateId: string): Promise<void> { return this.runAgentCandidate(candidateId) }

  private setCandidateDelivery(candidateId: string, delivery: any): void {
    const row = this.store.one('SELECT meta_json FROM candidates WHERE id=?', candidateId); const meta: any = safeJson(row?.meta_json, {})
    meta.delivery = delivery
    this.store.run('UPDATE candidates SET meta_json=? WHERE id=?', JSON.stringify(meta), candidateId)
  }

  // ───────────────────────── R49：草稿版本、真实回执索引、未完成稿读取与续写输入 ─────────────────────────
  /** 旧库可能没有本表：按需创建，不迁移/删除旧行，也不提升 schema 版本。 */
  private ensureDraftTable(): void {
    if (this.draftTableReady) return
    this.store.exec('CREATE TABLE IF NOT EXISTS r49_candidate_drafts (id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, attempt INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, engine TEXT, content TEXT NOT NULL, sha256 TEXT NOT NULL, char_count INTEGER NOT NULL DEFAULT 0, meta_json TEXT, created_at TEXT NOT NULL)')
    this.store.exec('CREATE INDEX IF NOT EXISTS idx_r49_candidate_drafts_candidate ON r49_candidate_drafts(candidate_id, created_at)')
    try {
      const cols = new Set(this.store.all('PRAGMA table_info(r49_candidate_drafts)').map((r: any) => r.name))
      if (!cols.has('meta_json')) this.store.exec('ALTER TABLE r49_candidate_drafts ADD COLUMN meta_json TEXT')
      if (!cols.has('char_count')) this.store.exec('ALTER TABLE r49_candidate_drafts ADD COLUMN char_count INTEGER NOT NULL DEFAULT 0')
    } catch { /* 旧库只按可用列读写 */ }
    this.draftTableReady = true
  }

  /** 追加保存一份完整草稿/工作台内容；绝不截断 content，也不覆盖旧版本。 */
  private saveDraftVersion(candidateId: string, attempt: number, kind: string, source: string, content: string, engine: string | null = null, meta: any = null): { id: string; attempt: number; kind: string; source: string; engine: string | null; charCount: number; sha256: string; createdAt: string } | null {
    try {
      this.ensureDraftTable()
      const text = String(content ?? '')
      const id = newId('drft'), createdAt = nowIso(), digest = sha256(text)
      const entry = { id, attempt: Number(attempt) || 1, kind: String(kind), source: String(source), engine: engine ?? null, charCount: text.length, sha256: digest, createdAt }
      this.store.run('INSERT INTO r49_candidate_drafts(id,candidate_id,attempt,kind,source,engine,content,sha256,char_count,meta_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, candidateId, entry.attempt, entry.kind, entry.source, entry.engine, text, digest, entry.charCount, meta ? JSON.stringify(meta) : null, createdAt)
      return entry
    } catch { return null }
  }

  private draftVersionRows(candidateId: string, withContent = false): any[] {
    try {
      this.ensureDraftTable()
      const cols = 'id,attempt,kind,source,engine,sha256,char_count,created_at' + (withContent ? ',content' : '')
      return this.store.all('SELECT ' + cols + ' FROM r49_candidate_drafts WHERE candidate_id=? ORDER BY rowid', candidateId)
    } catch { return [] }
  }

  /** 轻量元数据列表；旧库/旧行无版本行时，用候选当前 draft 合成一条只读 legacy 索引（不写库）。 */
  private listDraftVersions(candidateId: string, c: any, includeContent = false): any[] {
    const rows = this.draftVersionRows(candidateId, includeContent)
    const out: any[] = rows.map((r: any) => ({ id: r.id, attempt: r.attempt, kind: r.kind, source: r.source, engine: r.engine ?? null, charCount: Number(r.char_count ?? 0), sha256: r.sha256, createdAt: r.created_at, ...(includeContent ? { content: String(r.content ?? '') } : {}) }))
    if (!out.length && c && c.status !== 'discarded' && String(c.draft || '')) {
      const text = String(c.draft)
      out.push({ id: 'legacy_' + c.id, attempt: Number(c.attempt) || 1, kind: 'legacy_draft', source: 'legacy_row', engine: null, charCount: text.length, sha256: sha256(text), createdAt: c.updated_at || c.created_at || null, legacy: true, ...(includeContent ? { content: text } : {}) })
    }
    return out
  }

  /** 按需读取某一草稿版本的完整原文（GET 路由可由 API 层接入；candidateView 也支持带内容返回）。 */
  candidateDraftVersion(candidateId: string, versionId?: string | null): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (c.status === 'discarded') throw new StoryError('CANDIDATE_DISCARDED', '该版本已弃用；草稿内容不默认提供，撤销弃用后可查看', 409)
    let row: any = null
    try {
      this.ensureDraftTable()
      row = versionId ? this.store.one('SELECT * FROM r49_candidate_drafts WHERE id=? AND candidate_id=?', versionId, candidateId) : this.store.one('SELECT * FROM r49_candidate_drafts WHERE candidate_id=? ORDER BY rowid DESC LIMIT 1', candidateId)
    } catch { row = null }
    if (!row && (!versionId || versionId === 'legacy_' + c.id) && String(c.draft || '')) {
      const text = String(c.draft)
      return { id: 'legacy_' + c.id, candidateId, attempt: Number(c.attempt) || 1, kind: 'legacy_draft', source: 'legacy_row', engine: null, charCount: text.length, sha256: sha256(text), createdAt: c.updated_at || c.created_at || null, legacy: true, content: text }
    }
    if (!row) throw new StoryError('DRAFT_VERSION_NOT_FOUND', '找不到这一版的草稿版本', 404)
    return { id: row.id, candidateId, attempt: row.attempt, kind: row.kind, source: row.source, engine: row.engine ?? null, charCount: Number(row.char_count ?? String(row.content || '').length), sha256: row.sha256, createdAt: row.created_at, content: String(row.content ?? '') }
  }

  private latestDraftContent(candidateId: string): string | null {
    try {
      this.ensureDraftTable()
      const row = this.store.one("SELECT content FROM r49_candidate_drafts WHERE candidate_id=? AND kind IN ('final','partial','invalid_delivery','checkpoint_draft','sanitized_draft','author_draft') ORDER BY rowid DESC LIMIT 1", candidateId)
      return row && typeof row.content === 'string' && row.content ? row.content : null
    } catch { return null }
  }

  /** 作者亲手保存且仍是当前草稿的那一版（含作者改动范围，供重试时只清洗旧模型派生部分）。 */
  private latestAuthorDraftVersion(candidateId: string): { sha256: string; authorRanges: [number, number][]; authorNote: string | null; versionId: string } | null {
    try {
      this.ensureDraftTable()
      const row = this.store.one("SELECT id,sha256,meta_json FROM r49_candidate_drafts WHERE candidate_id=? AND source='author_edit' ORDER BY rowid DESC LIMIT 1", candidateId)
      if (!row) return null
      const meta: any = safeJson(row.meta_json, {}) || {}
      const ranges: [number, number][] = Array.isArray(meta.authorRanges) ? meta.authorRanges.filter((r: any) => Array.isArray(r) && r.length === 2 && r.every((n: any) => Number.isInteger(n) && n >= 0)).map((r: any) => [Number(r[0]), Number(r[1])] as [number, number]) : []
      return { sha256: String(row.sha256 || ''), authorRanges: ranges, authorNote: typeof meta.authorNote === 'string' ? meta.authorNote : null, versionId: row.id }
    } catch { return null }
  }

  /** 以旧草稿为底，机械标出作者新稿中改动/新增的文字范围（最长公共前缀/后缀之外的新稿区间）。 */
  private authorEditedRanges(base: string, next: string): [number, number][] {
    if (!next) return []
    if (!base) return [[0, next.length]]
    if (base === next) return []
    const maxP = Math.min(base.length, next.length); let p = 0
    while (p < maxP && base[p] === next[p]) p++
    const maxS = Math.min(base.length, next.length) - p; let s = 0
    while (s < maxS && base[base.length - 1 - s] === next[next.length - 1 - s]) s++
    const start = p, end = next.length - s
    return end > start ? [[start, end]] : []
  }

  /** 作者亲手写下的改动范围原样保留；其余从旧模型草稿沿用的区间继续按当前来源权限清洗。 */
  private sanitizePreservingAuthorRanges(workId: string, text: string, ranges: [number, number][]): string {
    const merged: [number, number][] = []
    for (const [a0, b0] of [...ranges].map(r => [Math.max(0, Math.min(text.length, r[0])), Math.max(0, Math.min(text.length, r[1]))] as [number, number]).sort((x, y) => x[0] - y[0])) {
      if (b0 <= a0) continue
      const last = merged[merged.length - 1]
      if (last && a0 <= last[1]) last[1] = Math.max(last[1], b0); else merged.push([a0, b0])
    }
    if (!merged.length) return sanitizeModelText(this.store, workId, text)
    let out = '', pos = 0
    for (const [a, b] of merged) {
      if (a > pos) out += sanitizeModelText(this.store, workId, text.slice(pos, a))
      out += text.slice(a, b); pos = b
    }
    if (pos < text.length) out += sanitizeModelText(this.store, workId, text.slice(pos))
    return out
  }

  /** 本版成功工具回执的轻量索引：只取真实 tool_calls 结果里已有的标识，不做逐字证书/语义裁定，不截断为最后 12 条。 */
  private sourceReceiptIndex(candidateId: string): any[] {
    const rows = this.store.all('SELECT id,name,result_json,is_error,created_at FROM tool_calls WHERE candidate_id=? ORDER BY created_at, seq', candidateId)
    const out: any[] = []
    for (const tc of rows) {
      if (Number(tc.is_error) !== 0) continue
      const name = String(tc.name || '')
      if (name === 'storyos_candidate_checkpoint' || name === 'storyos_read_own_draft') continue
      const r: any = safeJson(tc.result_json, null)
      if (!r || typeof r !== 'object' || r.ok === false || r.error) continue
      out.push({ ref: 'R' + (out.length + 1), tool: name, receiptId: tc.id, ...this.receiptIndexEntry(name, r), createdAt: tc.created_at || null })
    }
    return out
  }

  private receiptIndexEntry(name: string, r: any): { kind: string; source: string; targetIds: string[]; version: number | null } {
    const ids = (values: any[]) => [...new Set(values.map((v: any) => typeof v === 'string' ? v : v == null ? '' : String(v)).filter(Boolean))]
    const num = (v: any): number | null => { const n = Number(v); return v !== null && v !== undefined && v !== '' && Number.isFinite(n) ? n : null }
    if (name === 'storyos_read_paragraph') {
      const pid = typeof r.paragraphId === 'string' ? r.paragraphId : ''
      const version = num(r.version)
      return { kind: 'paragraph', targetIds: ids([pid]), source: 'paragraph:' + pid + (version !== null ? '@v' + version : ''), version }
    }
    if (name === 'storyos_read_chapter') {
      const list = Array.isArray(r.paragraphs) ? r.paragraphs : []
      const cid = typeof r.chapterId === 'string' ? r.chapterId : ''
      return { kind: 'chapter', targetIds: ids([cid, ...list.map((x: any) => x?.paragraphId)]), source: 'chapter:' + (cid || String(r.title || '')), version: null }
    }
    if (name === 'storyos_find_text') {
      const hits = Array.isArray(r.results) ? r.results : []
      return { kind: 'search', targetIds: ids(hits.map((h: any) => h?.paragraphId)), source: 'search:' + hits.length + ' 条命中', version: null }
    }
    if (name === 'storyos_read_material') {
      const mid = typeof r.materialId === 'string' ? r.materialId : ''
      const version = num(r.readVersion ?? r.version)
      return { kind: 'material', targetIds: ids([mid]), source: 'material:' + mid + (version !== null ? '@v' + version : ''), version }
    }
    if (name === 'storyos_materials_search') {
      const list = Array.isArray(r.materials) ? r.materials : []
      return { kind: 'material_search', targetIds: ids(list.map((m: any) => m?.materialId)), source: 'materials_search:' + list.length + ' 条', version: null }
    }
    if (name === 'storyos_world_lookup') {
      const claims = Array.isArray(r.claims) ? r.claims : [], ents = Array.isArray(r.entities) ? r.entities : [], rels = Array.isArray(r.relations) ? r.relations : []
      return { kind: 'world', targetIds: ids([...claims.map((c: any) => c?.claimId), ...ents.map((e: any) => e?.entityId), ...rels.map((x: any) => x?.relationId)]), source: 'world_lookup', version: null }
    }
    if (name === 'storyos_trace_causal_chain') {
      const chain = r.trace || r.chain || (Array.isArray(r.upstreamChains) ? r.upstreamChains : [])
      const arr = Array.isArray(chain) ? chain : [chain]
      return { kind: 'causal', targetIds: ids(arr.flatMap((x: any) => x && typeof x === 'object' ? [x.id, x.paragraphId, x.entityId, x.claimId, x.fromId, x.toId] : [])), source: 'causal_chain', version: null }
    }
    if (name === 'storyos_dialogue_materials_search') {
      const hits = Array.isArray(r.hits) ? r.hits : []
      return { kind: 'attachment', targetIds: ids(hits.map((h: any) => h?.attachmentId)), source: 'attachment_search:' + hits.length + ' 条命中', version: null }
    }
    if (name === 'storyos_dialogue_materials_read') {
      const aid = typeof r.attachmentId === 'string' ? r.attachmentId : ''
      const version = num(r.materialVersion ?? r.version)
      return { kind: 'attachment', targetIds: ids([aid]), source: 'attachment:' + aid + (version !== null ? '@v' + version : ''), version }
    }
    if (name === 'storyos_get_work_overview') return { kind: 'overview', targetIds: [], source: 'work_overview', version: null }
    if (name === 'storyos_query_dimensions') { const list = Array.isArray(r.dimensions) ? r.dimensions : []; return { kind: 'dimensions', targetIds: ids(list.map((d: any) => d?.id)), source: 'query_dimensions', version: null } }
    if (name === 'storyos_query_methods') { const list = Array.isArray(r.methods) ? r.methods : []; return { kind: 'methods', targetIds: ids(list.map((m: any) => m?.id)), source: 'query_methods', version: null } }
    return { kind: 'tool', targetIds: [], source: name || 'tool_result', version: null }
  }

  /** 作者可取用的可读文字：优先已成稿/旧未完成行的 final_json，其次 final_text，最后从完整 draft 机械提取。 */
  private readableCandidateContent(c: any, plan: CandidatePlan): { parsed: ParsedCandidateOutput; draftOnly: boolean; sourceStatus: string; sourceField: 'final' | 'draft' } {
    const status = String(c.status || '')
    const allowed = ['done', 'adopted', 'partially_adopted', 'incomplete', 'truncated', 'unknown', 'failed', 'cancelled', 'unsupported']
    if (!allowed.includes(status)) {
      const message = status === 'discarded' ? '该版本已由作者弃用，不提供可采用文字；撤销弃用后可查看' : ['queued', 'running'].includes(status) ? '该版本仍在生成，尚未形成可读成稿或草稿' : '该版本当前没有可采用的可读文字（状态：' + status + '）'
      throw new StoryError('CANDIDATE_NOT_READY', message, 409, { status })
    }
    const finished = ['done', 'adopted', 'partially_adopted'].includes(status)
    const stored = safeJson<any>(c.final_json, null)
    const fromStored = this.parsedFromStoredParagraphs(stored, plan)
    if (fromStored) return { parsed: fromStored, draftOnly: !finished, sourceStatus: status, sourceField: 'final' }
    const finalText = String(c.final_text || '')
    if (finalText.trim()) {
      const sal = salvageCandidateDraft(finalText, plan)
      if (sal) return { parsed: sal, draftOnly: !finished, sourceStatus: status, sourceField: 'final' }
    }
    const draft = String(c.draft || '')
    if (draft.trim()) {
      const sal = salvageCandidateDraft(draft, plan)
      if (sal) return { parsed: sal, draftOnly: true, sourceStatus: status, sourceField: 'draft' }
    }
    throw new StoryError('CANDIDATE_NO_USABLE_TEXT', '这一版没有可采用的可读文字', 409, { status })
  }

  private parsedFromStoredParagraphs(stored: any, plan: CandidatePlan): ParsedCandidateOutput | null {
    if (!stored || typeof stored !== 'object' || !Array.isArray(stored.paragraphs)) return null
    const allowed = new Set(plan.targets.map(t => t.paragraphId)); const seen = new Set<string>(); const paragraphs: { targetId: string | null; text: string }[] = []
    for (const p of stored.paragraphs) {
      const text = p && typeof p === 'object' && typeof (p.text ?? p.content) === 'string' ? normalizeNewlines(p.text ?? p.content) : ''
      if (!text.trim()) continue
      let tid: any = p.targetId ?? p.targetParagraphId ?? p.paragraphId ?? null
      if (tid === 'null' || tid === '') tid = null
      if (tid !== null) {
        if (typeof tid !== 'string' || !allowed.has(tid) || seen.has(tid)) return null
        seen.add(tid)
      }
      paragraphs.push({ targetId: tid, text })
    }
    if (!paragraphs.length) return null
    if (plan.targets.length > 0 && paragraphs.every(p => p.targetId === null)) return null
    return { paragraphs, note: typeof stored.note === 'string' ? stored.note : '', keepReason: typeof stored.keepReason === 'string' ? stored.keepReason : '', structured: true, raw: typeof stored.raw === 'string' ? stored.raw : '', text: paragraphs.map(p => p.text).join('\n\n') }
  }

  private adoptionSourceFacts(info: { draftOnly: boolean; sourceStatus: string; sourceField?: string }): any {
    return {
      verified: false,
      unverified: true,
      draftOnly: !!info.draftOnly,
      sourceStatus: info.sourceStatus,
      sourceField: info.sourceField || null,
      note: info.draftOnly
        ? '作者自主采用这一版未完成/未核实的草稿文字；应用只如实记录来源状态，未附加独立事实核查。'
        : '作者自主采用这一版候选成稿；未附加独立事实核查，不代表其中事实已被核实。',
    }
  }

  private continuationLimits(): { budget: number; tail: number } {
    const budgetRaw = Number(this.config?.candidateContinuationBudgetChars ?? this.config?.candidateContinuationContextChars ?? this.config?.candidateContextBudgetChars)
    const budget = Math.max(12000, Number.isFinite(budgetRaw) && budgetRaw > 0 ? Math.floor(budgetRaw) : 24000)
    const tailRaw = Number(this.config?.candidateContinuationTailChars)
    const tail = Math.min(budget, Math.max(12000, Number.isFinite(tailRaw) && tailRaw > 0 ? Math.floor(tailRaw) : 16000))
    return { budget, tail }
  }

  /** 续写输入：短稿全文送入；超过上下文预算时优先最新末段，并注明较早部分已完整留在本版草稿/版本中。 */
  private buildContinuationPrompt(priorDraftText: string, cand: any): string {
    if (!priorDraftText) return ''
    const total = priorDraftText.length
    const { budget, tail } = this.continuationLimits()
    const tailOnly = total > budget
    const start = tailOnly ? Math.max(0, total - tail) : 0
    const shown = tailOnly ? priorDraftText.slice(start) : priorDraftText
    const reason = String(cand.error || cand.error_code || '尚未完成全部要求')
    let out = ['', '', '【继续未完成部分｜作者可读的已有草稿】', '上一次本版尚未完成；下面只是已有草稿或残稿，不是已成稿，也不要另写第二份备选：', '<<<PRIOR_DRAFT', shown, 'PRIOR_DRAFT>>>'].join('\n') + '\n'
    if (tailOnly) out += '说明：上面只展示了上一稿的最新末段（全文共 ' + total + ' 字符，本次送出原文 UTF-16 偏移 [' + start + ', ' + total + ')）。较早的 ' + start + ' 字符已完整保存在本版草稿与版本记录中，不得重写、覆盖或丢失；需要回看时请调用只读工具 storyos_read_own_draft({start, end})，它只读取本版当前草稿。\n'
    else out += '说明：上面是上一次本版草稿的完整内容（共 ' + total + ' 字符），已完整保存在本版草稿与版本记录中。\n'
    out += '上次未完成原因：' + reason + '\n请保留已有草稿中有效的表达、已写好的段落与仍适用的判断，从断点接着完成；不要重写已写好的整篇，也不要丢失已有末段。作者本次委托、原话与边界仍然全部有效。最终仍只交付这一版的一份完整成稿：返回约定 JSON，其中包含已有内容与续写/修订后的完整正文。'
    return out
  }

  private async runAgentCandidate(candidateId: string): Promise<void> {
    const cand = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!cand) return
    if (cand.status !== 'queued') return
    const batch = this.store.one('SELECT * FROM batches WHERE id=?', cand.batch_id); if (!batch) return
    if (batch.status === 'cancelled') return
    const workId = cand.work_id, plan: CandidatePlan = safeJson(cand.target_json, { targets: [], anchorChapterId: null, anchorAfterParagraphId: null, rewrite: false, scope: batch.scope })
    const ac = new AbortController(); this.controllers.set(candidateId, ac)
    const runId = newId('run'), started = nowIso(), attemptRowId = newId('att'), route = this.safeRoute()
    const engine = route ? route.provider + ':' + route.model : null
    this.store.run('INSERT INTO runs(id,conversation_id,work_id,purpose,status,phase,provider,model,role,parent_run_id,batch_id,candidate_id,created_at,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', runId, batch.conversation_id, workId, 'draft_candidate', 'running', 'working', route?.provider ?? null, route?.model ?? null, 'lead', batch.run_id ?? null, batch.id, candidateId, started, started)
    this.store.run('INSERT INTO candidate_attempts(id,candidate_id,attempt,status,started_at) VALUES(?,?,?,?,?)', attemptRowId, candidateId, cand.attempt, 'running', started)
    this.store.run("UPDATE candidates SET status='running', phase='working', started_at=?, finished_at=NULL, error=NULL, error_code=NULL WHERE id=?", started, candidateId)
    const timeoutMs = Math.max(50, Number(this.config.candidateCallTimeoutMs) || 180000)
    const draftTrace: { last?: any } = {}
    try {
      const bm: any = safeJson(batch.meta_json, {})
      const meta = { idx: cand.idx, versions: batch.versions, instruction: batch.instruction, mandateId: bm.mandateId || null, directions: Array.isArray(bm.versionDirections) ? bm.versionDirections : [], trialSnapshot: this.validatedTrialSnapshot(workId, bm), authorOriginal: typeof bm.authorOriginal === 'string' ? bm.authorOriginal : undefined, authorReferences: bm.authorReferences || undefined }
      // R48/R49：先过接收方/撤销/暂停守卫，再构建含材料的提示或提供回读工具；任何失败都不发模型请求。
      { const issue = this.materialTaskIssue(batch.id, meta.authorReferences); if (issue) throw new LlmCallError(issue.code, issue.message) }
      const shared = this.buildCandidateSharedContext(workId, plan, { candidateIdx: cand.idx - 1, versions: batch.versions, instruction: batch.instruction, mandateId: meta.mandateId, directions: meta.directions, trialSnapshot: meta.trialSnapshot, authorOriginal: meta.authorOriginal, authorReferences: meta.authorReferences })
      // R49：重试沿用上一次完整草稿（不再截固定前缀）；旧模型派生草稿仍按当前来源权限清洗失效来源，作者亲手改动保留，清洗后的版本另行留档。
      const originalDraft = String(cand.draft || '')
      let priorRaw = originalDraft
      if (!priorRaw.trim()) { const latest = this.latestDraftContent(candidateId); if (latest) priorRaw = latest }
      const authorVersion = priorRaw ? this.latestAuthorDraftVersion(candidateId) : null
      const sanitizedRaw = !priorRaw ? '' : (authorVersion && authorVersion.sha256 === sha256(priorRaw))
        ? this.sanitizePreservingAuthorRanges(workId, priorRaw, authorVersion.authorRanges)
        : sanitizeModelText(this.store, workId, priorRaw)
      const priorDraftText = sanitizedRaw.trim()
      if (priorRaw && sanitizedRaw !== originalDraft) this.store.run('UPDATE candidates SET draft=? WHERE id=?', sanitizedRaw, candidateId)
      if (priorRaw && sanitizedRaw !== priorRaw) this.saveDraftVersion(candidateId, cand.attempt, 'sanitized_draft', 'source_policy', sanitizedRaw, engine)
      const continuation = priorDraftText ? this.buildContinuationPrompt(priorDraftText, cand) : ''
      const tools = this.autonomousTools(candidateId, workId, meta.authorReferences, draftTrace, engine, !!priorDraftText)
      const maxCalls = Math.max(1, Number(this.config.maxModelCallsPerCandidate) || 10)
      const maxTools = Math.max(1, Number(this.config.maxToolCallsPerCandidate) || 24)
      const maxRepairs = Math.max(0, Number(this.config.maxDeliveryRepairs ?? 1))
      // R49：每版只由写稿端自主完成；预算全部属于写稿端，不再预留给固定独立核查。
      const writerBudget = maxCalls
      const messages: any[] = [this.candidateMessage(this.agentPrompt(shared, plan, meta) + continuation, meta.authorReferences)]
      let usedTools = 0, repairs = 0, closeTools = false, finalParsed: ParsedCandidateOutput | null = null
      while (!finalParsed) {
        await this.activeCheck(candidateId, runId, ac.signal)
        // 发送中切换/撤销：每一轮（不只首轮）重新核对；旧 system/messages 中的材料不会发给新接收方。
        { const issue = this.materialTaskIssue(batch.id, meta.authorReferences); if (issue) throw new LlmCallError(issue.code, issue.message) }
        const used = Number((this.store.one('SELECT COUNT(*) AS n FROM llm_calls WHERE run_id=?', runId) as any).n)
        if (used >= writerBudget) { this.beforeModelCall?.({ batchId: batch.id, candidateId, purpose: 'candidate_agent' }); throw new LlmCallError('BUDGET', '本版模型调用次数达到上限（' + maxCalls + '），保留已有工作并停止') }
        const lastCall = used + 1 >= writerBudget || closeTools
        const notice = '【本阶段技术保护：最后一次模型调用】不再提供工具，也不要输出任何工具调用。请基于你已获得的材料与自己的草稿，直接交付这一版的一份完整成稿，只返回约定 JSON。'
        const system = lastCall ? shared.system + '\n\n' + notice : shared.system
        const requestMessages = lastCall ? [...messages, LlmClient.userMessage(notice)] : messages
        const offered = lastCall ? [] : tools
        const schemas = offered.map(asToolSchema)
        const timer = setTimeout(() => { try { ac.abort(new Error('TIMEOUT')) } catch {} }, timeoutMs)
        const comp = await this.loggedCall(runId, candidateId, batch.id, workId, 'candidate_agent', system, requestMessages, schemas, ac.signal).finally(() => clearTimeout(timer))
        await this.activeCheck(candidateId, runId, ac.signal)
        const seenUsage = this.settledCandidateUsage(candidateId); this.store.run('UPDATE candidates SET usage_json=? WHERE id=?', JSON.stringify(seenUsage), candidateId)
        if (comp.toolCalls.length) {
          if (lastCall) throw new LlmCallError('TOOL_CLOSED', '最后一次调用仍只请求工具，未返回成稿')
          messages.push(LlmClient.assistantMessage(this.llm.resolveRoute(), comp.text, comp.toolCalls))
          for (const tc of comp.toolCalls) {
            if (usedTools >= maxTools) {
              messages.push(LlmClient.toolResultMessage(tc.id, JSON.stringify({ error: '本版工具调用总保护已达到上限（' + maxTools + '）；请不要再请求工具，直接基于已有材料交付这一版的一份成稿。' }), true));
              closeTools = true; continue
            }
            usedTools++
            const tool = offered.find(t => t.name === tc.name), tcStarted = nowIso(), toolCallId = newId('tc')
            let result: any, isError = false
            const seq = (this.store.one('SELECT COALESCE(MAX(seq),0) AS n FROM tool_calls WHERE run_id=?', runId) as any).n + 1
            try {
              if (!tool) throw new Error('本版未提供该工具：' + tc.name)
              let args: any = {}; try { args = tc.arguments ? JSON.parse(tc.arguments) : {} } catch { throw new Error('工具参数不是合法 JSON') }
              result = await tool.handler(args)
            } catch (e: any) { isError = true; result = { error: String(e?.message || e) } }
            // 真实回读工具标记为只读；工作台写入（checkpoint）不是只读，但同属候选私有范围。
            const readOnlyFlag = tool?.readOnly === true ? 1 : 0
            this.store.run('INSERT INTO tool_calls(id,run_id,llm_call_id,candidate_id,work_id,batch_id,seq,name,args_json,result_json,is_error,read_only,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', toolCallId, runId, (comp as any).callRecordId ?? null, candidateId, workId, batch.id, seq, tc.name, tc.arguments, JSON.stringify(result).slice(0, 200000), isError ? 1 : 0, readOnlyFlag, tcStarted, nowIso())
            messages.push(LlmClient.toolResultMessage(tc.id, JSON.stringify(result).slice(0, 30000), isError))
          }
          if (usedTools >= maxTools) closeTools = true
          continue
        }
        const rawReceived = String(comp.text ?? '')
        const raw = rawReceived.trim(); let validation: any = null, parsed: ParsedCandidateOutput | null = null
        if (!raw) validation = new LlmCallError('EMPTY_CANDIDATE', '模型没有返回可交付候选稿')
        else try { parsed = normalizeCandidateOutput(raw, plan); assertSingleCandidateDelivery(parsed, raw) } catch (e: any) { validation = e }
        if (validation) {
          const code = String(validation.code || 'BAD_DELIVERY')
          this.store.run("UPDATE candidates SET draft=?, critique=?, phase='correcting', usage_json=? WHERE id=?", rawReceived, ('程序结构校验未通过（' + code + '）：' + String(validation.message || validation)).slice(0, 4000), JSON.stringify(this.settledCandidateUsage(candidateId)), candidateId)
          if (rawReceived.trim()) draftTrace.last = this.saveDraftVersion(candidateId, cand.attempt, 'invalid_delivery', 'model_output', rawReceived, engine) || { kind: 'invalid_delivery', source: 'model_output', charCount: rawReceived.length, sha256: sha256(rawReceived) }
          const left = writerBudget - Number((this.store.one('SELECT COUNT(*) AS n FROM llm_calls WHERE run_id=?', runId) as any).n)
          const repairable = ['EMPTY_CANDIDATE', 'CANDIDATE_INVALID_JSON', 'CANDIDATE_INVALID_FORMAT', 'CANDIDATE_INCOMPLETE', 'CANDIDATE_OUT_OF_SCOPE', 'CANDIDATE_DUPLICATE_TARGET', 'CANDIDATE_MULTIPLE_DELIVERIES'].includes(code)
          if (repairable && repairs < maxRepairs && left > 0) {
            repairs++; messages.push(LlmClient.assistantMessage(this.llm.resolveRoute(), rawReceived || raw)); messages.push(LlmClient.userMessage(this.repairFeedback(code, String(validation.message || validation)))); continue
          }
          throw validation
        }
        finalParsed = parsed!
      }
      const previousDraftRaw = String(this.store.one('SELECT draft FROM candidates WHERE id=?', candidateId)?.draft || cand.draft || '')
      const previousDraft = previousDraftRaw.trim()
      const revised = previousDraft && previousDraft !== finalParsed.text ? 1 : 0
      const keepReason = finalParsed.keepReason || ''
      this.saveDraftVersion(candidateId, cand.attempt, 'final', 'model_output', finalParsed.text, engine)
      const sourceReceipts = this.sourceReceiptIndex(candidateId)
      // R49：成稿由模型自主交付，应用只记录真实事实（本版成功工具回执索引）；不附独立事实核查、证书或肯定性核验结论。
      const delivery: any = {
        state: 'delivered',
        checkedAt: nowIso(),
        sourceReceipts,
        evidenceReceipts: sourceReceipts,
        note: '本版由模型自主完成；未附加独立事实核查，不代表作者指定事实已核实。',
        verified: false,
      }
      const settledUsage = this.settledCandidateUsage(candidateId)
      this.store.run("UPDATE candidates SET status='done', phase='done', draft=?, final_text=?, final_json=?, keep_reason=?, revised=?, finished_at=?, error=NULL, error_code=NULL, usage_json=? WHERE id=?", previousDraftRaw || finalParsed.text, finalParsed.text, JSON.stringify({ ...finalParsed, draftText: previousDraftRaw || finalParsed.text }), keepReason, revised, nowIso(), JSON.stringify(settledUsage), candidateId)
      this.setCandidateDelivery(candidateId, delivery)
      this.resolveAuthorDraft(candidateId, 'continued')
      this.store.run("UPDATE candidate_attempts SET status='done', finished_at=?, usage_json=? WHERE id=?", nowIso(), JSON.stringify(settledUsage), attemptRowId)
      this.store.run("UPDATE runs SET status='done', phase='done', finished_at=?, tokens_json=? WHERE id=?", nowIso(), JSON.stringify(settledUsage), runId)
    } catch (e: any) {
      const settled = this.settledCandidateUsage(candidateId); const cur = this.store.one('SELECT status FROM candidates WHERE id=?', candidateId)
      let status = 'failed', code = e?.code || 'FAILED'; let msg = String(e?.message || e).slice(0, 1000)
      const partial = typeof e?.details?.partialText === 'string' ? e.details.partialText : ''
      if (cur?.status === 'unknown') { status = 'unknown'; code = 'INTERRUPTED'; msg = '上次执行在完成前中断；为避免重复计费未自动重发，请查看后仅重试需要的版本' }
      else if (code === 'MODEL_STREAM_UNKNOWN' || code === 'LLM_STREAM_UNKNOWN') { status = 'unknown'; msg = '模型流已派发但中途断开，结果与用量未知；已保留已收到的部分，不自动重试' }
      else if (code === 'MODEL_OUTPUT_TRUNCATED') { status = 'truncated'; msg = '模型达到本次输出上限，只返回了未完成的残稿；已保留，不标为成稿、不触发章后阅读，不自动重发。可只重试这一版，或提高单次输出上限后由你决定重试。' }
      else if (code === 'MODEL_TOOL_UNSUPPORTED') { status = 'unsupported'; msg = '当前模型或服务不支持所需工具调用；未完成的候选未标成稿，未自动重发。可调整模型设置后由你决定是否重试。' }
      else if (cur?.status === 'cancelled' || ac.signal.aborted && String(ac.signal.reason?.message || '') !== 'TIMEOUT') { status = 'cancelled'; code = 'CANCELLED'; msg = '已取消' }
      else if (ac.signal.aborted || code === 'TIMEOUT' || code === 'ABORTED') { status = 'failed'; code = 'TIMEOUT'; msg = '单版执行超时，已完成的工作与调用已保留；可只重试本版' }
      if (code === 'LLM_ERROR' || code === 'LLM_STREAM_ERROR') { status = 'failed'; msg = '模型调用失败：' + msg }
      this.store.run("UPDATE candidates SET status=?, error=?, error_code=?, finished_at=?, usage_json=? WHERE id=?", status, msg, code, nowIso(), JSON.stringify(settled), candidateId)
      // R49：截断、断流、取消、超时、结构校验失败等所有退出路径都保存本次实际收到的完整文字（不截前缀），并追加一个不可覆盖的版本。
      if (partial) {
        this.store.run('UPDATE candidates SET draft=? WHERE id=?', partial, candidateId)
        draftTrace.last = this.saveDraftVersion(candidateId, cand.attempt, 'partial', status, partial, engine) || { kind: 'partial', source: status, charCount: partial.length, sha256: sha256(partial) }
      }
      const saved = draftTrace.last
      const savedThisAttempt = !!(saved && ['partial', 'invalid_delivery', 'checkpoint_draft'].includes(saved.kind))
      const currentDraft = String(this.store.one('SELECT draft FROM candidates WHERE id=?', candidateId)?.draft || '')
      const delivery: any = { state: status === 'unknown' ? 'unknown' : 'draft', code, message: msg, partialDraftSaved: savedThisAttempt || !!partial, checkedAt: nowIso(), verified: false }
      if (saved && (savedThisAttempt || partial)) {
        delivery.draftChars = saved.charCount; delivery.draftSha256 = saved.sha256
        if (saved.id) delivery.draftVersionId = saved.id
        delivery.draftKind = saved.kind; delivery.draftSource = saved.source
      } else if (currentDraft) { delivery.draftChars = currentDraft.length; delivery.draftSha256 = sha256(currentDraft) }
      if (status === 'unknown') delivery.note = '模型流结果未知；只保留实际已收到的内容，不自动重发。'
      this.setCandidateDelivery(candidateId, delivery)
      this.store.run("UPDATE candidate_attempts SET status=?, error=?, error_code=?, finished_at=?, usage_json=? WHERE id=?", status, msg, code, nowIso(), JSON.stringify(settled), attemptRowId)
      this.store.run("UPDATE runs SET status=?, error=?, finished_at=?, tokens_json=? WHERE id=?", status === 'unknown' ? 'unknown' : status === 'cancelled' ? 'cancelled' : 'failed', msg, nowIso(), JSON.stringify(settled), runId)
    } finally {
      this.controllers.delete(candidateId)
      await Promise.resolve()
      this.updateBatchStatus(batch.id)
    }
  }

  private safeRoute(): ModelRoute | null { try { return this.llm.resolveRoute() } catch { return null } }
  cancelAll(): string[] { const ids = [...this.controllers.keys()]; for (const id of ids) { try { this.cancelCandidate(id, '插件卸载') } catch {} } return ids }

  cancelCandidate(candidateId: string, reason = '作者取消该版'): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (['queued', 'running'].includes(c.status)) {
      const now = nowIso()
      this.store.run("UPDATE candidates SET status='cancelled', error=?, error_code='CANCELLED', finished_at=? WHERE id=?", reason, now, candidateId)
      this.store.run("UPDATE candidate_attempts SET status='cancelled', error=?, error_code='CANCELLED', finished_at=? WHERE candidate_id=? AND status='running'", reason, now, candidateId)
      this.store.run("UPDATE runs SET status='cancelled', error=?, finished_at=? WHERE candidate_id=? AND status='running'", reason, now, candidateId)
      const ac = this.controllers.get(candidateId); if (ac) { try { ac.abort(reason) } catch {} }
    } else if (!['cancelled'].includes(c.status)) throw new StoryError('NOT_CANCELLABLE', '该版本当前状态不能取消：' + c.status, 409, { status: c.status })
    this.updateBatchStatus(c.batch_id)
    return { candidate: this.candidateView(candidateId) }
  }
  cancelBatch(batchId: string, reason = '作者取消本批试写'): any {
    const b = this.store.one('SELECT * FROM batches WHERE id=?', batchId); if (!b) throw new StoryError('BATCH_NOT_FOUND', '试写批次不存在', 404)
    const active = this.store.all("SELECT id FROM candidates WHERE batch_id=? AND status IN ('queued','running')", batchId)
    for (const c of active) this.cancelCandidate(c.id, reason)
    if (b.status === 'queued') this.store.run("UPDATE batches SET status='cancelled', error=?, finished_at=? WHERE id=?", reason, nowIso(), batchId)
    else this.updateBatchStatus(batchId)
    return { batch: this.batchView(batchId) }
  }
  discardCandidate(candidateId: string, opts: { opId?: string; workId?: string } = {}): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (opts.workId !== undefined && c.work_id !== opts.workId) throw new StoryError('CANDIDATE_WORK_MISMATCH', '该候选属于另一部作品，不能从当前作品弃用', 409)
    if (['queued', 'running'].includes(c.status)) throw new StoryError('ALREADY_RUNNING', '该版本正在执行，不能弃用；请先取消', 409)
    if (c.status === 'discarded') return { candidate: this.candidateView(candidateId), alreadyDiscarded: true }
    const op: OpInput = { id: opts.opId, workId: c.work_id, type: 'discard_candidate', actor: 'assistant', source: 'author_ui', summary: '弃用候选稿第 ' + c.idx + ' 版（不采用、不进入默认取材）', makeRevision: false, request: { workId: c.work_id, candidateId, mode: 'discard' } }
    const res = this.works.execute(op, rec => { rec.update('candidates', candidateId, { status: 'discarded' }, { touch: true }); return { candidateId, discarded: true, workId: c.work_id, batchId: c.batch_id, idx: c.idx } })
    this.updateBatchStatus(c.batch_id)
    return { ...receiptOf(res), candidate: this.candidateView(candidateId) }
  }
  /**
   * R49：作者亲手续写/修改某一版的工作草稿（含中断残稿或已完成稿）。不调用模型、不采用、不改 final_text/正式正文。
   * 仅把作者完整文字写入 candidates.draft 并追加 author_edit 版本；旧模型草稿版本保持可查。
   * 若提供 expectedDraftHash / expectedDraft，必须与当前草稿完全一致，否则拒绝覆盖新进度（409 DRAFT_STALE）。
   */
  saveAuthorDraft(candidateId: string, input: { text: string; expectedDraftHash?: string; expectedDraft?: string; authorNote?: string }): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    const editable = ['done', 'adopted', 'partially_adopted', 'incomplete', 'failed', 'cancelled', 'unknown', 'truncated', 'unsupported']
    if (!editable.includes(c.status)) {
      const why = ['queued', 'running'].includes(c.status) ? '该版本正在生成，不能同时手改草稿' : c.status === 'discarded' ? '该版本已弃用；请先撤销弃用再编辑草稿' : '该版本当前不能手改草稿（状态：' + c.status + '）'
      throw new StoryError('CANDIDATE_NOT_EDITABLE', why, 409, { status: c.status })
    }
    const text = typeof input?.text === 'string' ? input.text : ''
    if (!text.trim()) throw new StoryError('EMPTY_DRAFT', '作者草稿文字不能为空；未改动原草稿', 400)
    const currentDraft = String(c.draft || '')
    const currentHash = sha256(currentDraft)
    if (input?.expectedDraftHash !== undefined && input?.expectedDraftHash !== null && String(input.expectedDraftHash) !== '') {
      if (String(input.expectedDraftHash) !== currentHash) throw new StoryError('DRAFT_STALE', '草稿已被更新（可能来自新的模型进度）；未覆盖新草稿，请先查看最新草稿再保存', 409, { currentDraftHash: currentHash, expectedDraftHash: String(input.expectedDraftHash) })
    }
    if (typeof input?.expectedDraft === 'string' && input.expectedDraft !== currentDraft) throw new StoryError('DRAFT_STALE', '草稿已被更新（可能来自新的模型进度）；未覆盖新草稿，请先查看最新草稿再保存', 409, { currentDraftHash: currentHash })
    const now = nowIso(); const attempt = Number(c.attempt) || 1
    const authorRanges = this.authorEditedRanges(currentDraft, text)
    const authorNote = typeof input?.authorNote === 'string' ? input.authorNote.slice(0, 2000) : null
    const version = this.saveDraftVersion(candidateId, attempt, 'author_draft', 'author_edit', text, 'author', { authorRanges, authorNote, baseDraftSha256: currentHash, baseStatus: c.status })
    if (!version) throw new StoryError('DRAFT_VERSION_SAVE_FAILED', '无法保存作者草稿版本；草稿未改动', 500)
    const meta: any = safeJson(c.meta_json, {}) || {}
    meta.authorDraft = { at: now, authorNote, workingDraft: true, baseStatus: c.status, previousDraftSha256: currentHash, authorDraftSha256: version.sha256, versionId: version.id, charCount: text.length, authorRanges }
    this.store.run('UPDATE candidates SET draft=?, meta_json=? WHERE id=?', text, JSON.stringify(meta), candidateId)
    return this.candidateView(candidateId)
  }

  /** 续稿真正交付后，把作者工作草稿标记为已承接（作者编辑历史仍保留）；失败/中断时仍保持待续。 */
  private resolveAuthorDraft(candidateId: string, resolution: string): void {
    try {
      const row: any = this.store.one('SELECT meta_json FROM candidates WHERE id=?', candidateId); if (!row) return
      const meta: any = safeJson(row.meta_json, {}) || {}
      if (!meta.authorDraft) return
      meta.authorDraft = { ...meta.authorDraft, workingDraft: false, resolvedAt: nowIso(), resolution }
      this.store.run('UPDATE candidates SET meta_json=? WHERE id=?', JSON.stringify(meta), candidateId)
    } catch {}
  }

  retryCandidate(candidateId: string, opts: { opId?: string } = {}): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (['queued', 'running'].includes(c.status)) { if (opts.opId) { const run = this.store.one('SELECT id FROM runs WHERE candidate_id=? AND batch_id=? ORDER BY created_at DESC LIMIT 1', candidateId, c.batch_id); return { candidate: this.candidateView(candidateId), alreadyRunning: true, runId: run?.id } } throw new StoryError('ALREADY_RUNNING', '该版本正在执行，未重复发起', 409) }
    const cMetaForRetry: any = safeJson(c.meta_json, {}) || {}
    const authorWorkingDraft = !!cMetaForRetry.authorDraft?.workingDraft
    const retryableNow = ['failed', 'cancelled', 'unknown', 'truncated', 'unsupported', 'incomplete'].includes(c.status) || (authorWorkingDraft && ['done', 'adopted', 'partially_adopted'].includes(c.status))
    if (!retryableNow) throw new StoryError('NOT_RETRYABLE', '只有未完成、失败、已取消、已截断、模型不支持或状态未知的版本，或作者亲手改过工作草稿并标为待续的已完成版本可以重试；其他已完成或已采用的版本不会重发', 409, { status: c.status })
    // R48：旧的带材料任务不能在新服务、换回后的旧服务或已暂停状态下直接重试；必须在当前服务重新选材并发起新试写。
    { const row: any = this.store.one('SELECT meta_json FROM batches WHERE id=?', c.batch_id); const bm: any = safeJson(row?.meta_json, {}) || {}; const issue = this.materialTaskIssue(c.batch_id, bm.authorReferences); if (issue) throw new StoryError(issue.code, issue.message, 409) }
    // 仅重置这一版，保留历史 attempts 与其他候选
    const nextAttempt = c.attempt + 1
    this.store.transaction(() => {
      const fresh = this.store.one('SELECT status,meta_json FROM candidates WHERE id=?', candidateId)
      const freshMeta: any = safeJson(fresh?.meta_json, {}) || {}
      const freshRetryable = ['failed', 'cancelled', 'unknown', 'truncated', 'unsupported', 'incomplete'].includes(fresh?.status) || (!!freshMeta.authorDraft?.workingDraft && ['done', 'adopted', 'partially_adopted'].includes(fresh?.status))
      if (!freshRetryable) throw new StoryError('NOT_RETRYABLE', '该版本状态已改变，未重复发起', 409)
      const retryMeta: any = safeJson(fresh.meta_json, {}); delete retryMeta.delivery; this.store.run('UPDATE candidates SET meta_json=? WHERE id=?', JSON.stringify(retryMeta), candidateId)
      // R47：保留失败/截断/取消时可读的草稿、核对记录、历史尝试与已发生成本；重试只清未成功的最终标记，
      // 新运行开始时会对旧草稿按当前来源权限清洗，只沿它补未完成部分，不复活撤回材料，也不另起第二份候选。
      this.store.run("UPDATE candidates SET status='queued', phase='queued', attempt=?, started_at=NULL, finished_at=NULL, error=NULL, error_code=NULL, final_text=NULL, final_json=NULL, keep_reason=NULL, revised=0 WHERE id=?", nextAttempt, candidateId)
      const b = this.store.one('SELECT * FROM batches WHERE id=?', c.batch_id)
      if (b && ['done', 'partial', 'failed', 'cancelled', 'unknown', 'truncated', 'incomplete'].includes(b.status)) this.store.run("UPDATE batches SET status='running', finished_at=NULL, error=NULL WHERE id=?", c.batch_id)
    })
    const p = this.runCandidate(candidateId).catch(() => {}).finally(() => { const b = this.store.one('SELECT batch_id FROM candidates WHERE id=?', candidateId); if (b) this.updateBatchStatus(b.batch_id) })
    const batchId = c.batch_id
    const bForRetry = this.store.one('SELECT status FROM batches WHERE id=?', batchId); if (bForRetry && ['partial', 'failed', 'incomplete', 'truncated', 'unknown'].includes(bForRetry.status)) this.store.run("UPDATE batches SET status='running', finished_at=NULL, error=NULL WHERE id=?", batchId)
    const prev = this.waiters.get(batchId) || Promise.resolve()
    this.waiters.set(batchId, Promise.all([prev.catch(() => {}), p]).then(() => undefined))
    return { candidate: this.candidateView(candidateId), attempt: nextAttempt }
  }
  /** 进程重启/崩溃后的对账：不自动重发可能已计费的调用，状态置 unknown 由作者明确重试。 */
  reconcileInterrupted(): { candidates: number; runs: number; batches: number } {
    const now = nowIso()
    const cands = this.store.all("SELECT id,batch_id FROM candidates WHERE status IN ('queued','running')")
    for (const c of cands) {
      this.store.run("UPDATE candidates SET status='unknown', error='上次执行在完成前中断；为避免重复计费未自动重发，请查看后仅重试需要的版本', error_code='INTERRUPTED', finished_at=? WHERE id=?", now, c.id)
      this.store.run("UPDATE candidate_attempts SET status='unknown', error='进程中断', error_code='INTERRUPTED', finished_at=? WHERE candidate_id=? AND status='running'", now, c.id)
    }
    this.store.run("UPDATE runs SET status='unknown', error=COALESCE(error,'进程中断，结果未知'), finished_at=? WHERE status IN ('queued','running')", now)
    const batchIds: string[] = [...new Set<string>(cands.map((c: any) => c.batch_id as string))]
    for (const bid of batchIds) this.updateBatchStatus(bid)
    this.store.run("UPDATE batches SET status='unknown' WHERE status IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.batch_id=batches.id AND c.status IN ('running','queued'))")
    for (const [id, ac] of this.controllers) { try { ac.abort('中断') } catch {} this.controllers.delete(id) }
    return { candidates: cands.length, runs: cands.length, batches: batchIds.length }
  }

  // ───────────────────────── 读取与比较 ─────────────────────────
  /** C6：按真实请求/工具回传/版本/权限给作者可查的取材预览与使用对照；自己就是独立只读查询，不改作品。 */
  materialAudit(candidateId: string): any { const c = this.store.one('SELECT id,work_id FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404); return buildMaterialAudit(this.store, c.work_id, candidateId) }
  /** 作者可读的工作草稿：对截断/中断的部分 JSON 只做机械提取，让可读正文先到作者面前；原始 draft 与版本仍完整保留供审计。 */
  private readableDraftText(c: any): string {
    const raw = String(c?.draft || ''); if (!raw) return ''
    const plan: any = safeJson(c.target_json, { targets: [], anchorChapterId: null, anchorAfterParagraphId: null, rewrite: false, scope: 'direction' })
    if (!Array.isArray(plan.targets)) plan.targets = []
    try { const sal = salvageCandidateDraft(raw, plan); if (sal && typeof sal.text === 'string' && sal.text.trim()) return sal.text } catch {}
    return raw
  }
  candidateView(candidateId: string, opts: { includeTrace?: boolean; includeDraftVersionContent?: boolean } = {}): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    const cMeta: any = safeJson(c.meta_json, {}); const cImpacts: any[] = Array.isArray(cMeta.authorImpacts) ? cMeta.authorImpacts : []
    const authorDraft = cMeta.authorDraft || null
    // draftVersions 只列轻量元数据（默认不含 content）；需要每个版本的完整原文时用 includeDraftVersionContent 或 candidateDraftVersion(id)。
    const draftVersions = this.listDraftVersions(candidateId, c, c.status !== 'discarded' && opts.includeDraftVersionContent === true)
    const out = { ...(requireCamel(c)), finalJson: safeJson(c.final_json, null), adopted: safeJson(c.adopted_json, []), usage: safeJson(c.usage_json, null), base: safeJson(c.base_json, {}), target: safeJson(c.target_json, {}), direction: cMeta.direction || null, delivery: cMeta.delivery || null, authorImpacts: cImpacts, staleAgainstAuthorEdit: cImpacts.some((x: any) => x.stale || x.evidenceMayBeStale), readableDraft: this.readableDraftText(c), draftVersions, draftHash: c.draft ? sha256(String(c.draft)) : null, authorEdited: !!authorDraft, authorDraft, workingDraft: !!authorDraft?.workingDraft }
    if (c.status === 'discarded') { Object.assign(out, { finalText: '', finalJson: null, plan: '', draft: '', critique: '', keepReason: '', readableDraft: '' }) } // 弃稿仍留审计/可撤销记录，但正常读取不再提供可取材/可采用文本。
    if (opts.includeTrace) {
      const runs = this.store.all('SELECT id,status,error,created_at,finished_at,tokens_json,attempt FROM (SELECT r.*, (SELECT attempt FROM candidate_attempts a WHERE a.candidate_id=r.candidate_id ORDER BY started_at DESC LIMIT 1) AS attempt FROM runs r WHERE r.candidate_id=?) ORDER BY created_at', candidateId)
      out.attempts = this.store.all('SELECT * FROM candidate_attempts WHERE candidate_id=? ORDER BY attempt', candidateId).map((a: any) => ({ ...a, usage: safeJson(a.usage_json, null) }))
      out.runs = runs.map((r: any) => ({ ...r, tokens: safeJson(r.tokens_json, null) }))
      out.toolCalls = this.store.all('SELECT * FROM tool_calls WHERE candidate_id=? ORDER BY created_at, seq', candidateId).map((tc: any) => ({ id: tc.id, runId: tc.run_id, name: tc.name, args: safeJson(tc.args_json, {}), result: safeJson(tc.result_json, null), isError: !!tc.is_error, readOnly: !!tc.read_only, createdAt: tc.created_at }))
      out.llmCalls = this.store.all('SELECT id,run_id,purpose,provider,model,seq,request_json,response_text,tool_calls_json,usage_json,status,error,latency_ms,created_at,finished_at FROM llm_calls WHERE candidate_id=? ORDER BY created_at, seq', candidateId).map((l: any) => ({ id: l.id, runId: l.run_id, purpose: l.purpose, provider: l.provider, model: l.model, request: safeJson(l.request_json, null), responseText: l.response_text, toolCalls: safeJson(l.tool_calls_json, []), usage: safeJson(l.usage_json, {}), status: l.status, error: l.error, latencyMs: l.latency_ms, createdAt: l.created_at, finishedAt: l.finished_at }))
      out.materialAudit = buildMaterialAudit(this.store, c.work_id, candidateId)
    }
    return out
  }
  batchView(batchId: string): any {
    const b = this.store.one('SELECT * FROM batches WHERE id=?', batchId); if (!b) throw new StoryError('BATCH_NOT_FOUND', '试写批次不存在', 404)
    const meta = safeJson(b.meta_json, {})
    const candRows = this.store.all('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx', batchId); const liveStatus = this.derivedBatchStatus(b, candRows.map((c: any) => c.status))
    return { ...camelBasic(b), status: liveStatus, target: safeJson(b.target_json, {}), meta, candidates: candRows.map((c: any) => { const cMeta: any = safeJson(c.meta_json, {}); const cImpacts: any[] = Array.isArray(cMeta.authorImpacts) ? cMeta.authorImpacts : []; const authorDraft = cMeta.authorDraft || null; const v: any = { ...camelBasic(c), finalJson: safeJson(c.final_json, null), adopted: safeJson(c.adopted_json, []), usage: safeJson(c.usage_json, null), target: safeJson(c.target_json, {}), base: safeJson(c.base_json, {}), direction: cMeta.direction || null, delivery: cMeta.delivery || null, authorImpacts: cImpacts, staleAgainstAuthorEdit: cImpacts.some((x: any) => x.stale || x.evidenceMayBeStale), outputHash: c.final_text != null ? sha256(c.final_text) : null, readableDraft: this.readableDraftText(c), draftHash: c.draft ? sha256(String(c.draft)) : null, authorEdited: !!authorDraft, workingDraft: !!authorDraft?.workingDraft }; if (c.status === 'discarded') Object.assign(v, { finalText: '', finalJson: null, plan: '', draft: '', critique: '', keepReason: '', outputHash: null, draftHash: null, readableDraft: '' }); return v }) }
  }
  listBatches(workId: string, limit = 12): any[] {
    return this.store.all('SELECT * FROM batches WHERE work_id=? ORDER BY created_at DESC LIMIT ?', workId, Math.max(1, Math.min(50, limit))).map((b: any) => this.batchView(b.id))
  }

  // ───────────────────────── 采用候选：整段/小范围/新增段，统一写入服务 ─────────────────────────
  /** R46：只读预览“只取这句”会落在哪里、替换哪段原文。不写操作、不触发阅读；歧义时列出可指定落点，默认零写入。 */
  /**
   * R47：预览与采用共用的唯一落点判断。只读取候选与当前正式段，不写入；调用方各自在预览时展示、在提交事务内重新核对并使用同一个结果。
   * 返回 status=unique 时 placement 是最终正式文本中的半开范围 [start,end)；其余状态绝不落笔。
   */
  private resolveSentencePlacement(c: any, plan: CandidatePlan, parsed: ParsedCandidateOutput, opts: { candidateSpan?: { start: number; end: number }; candidateText?: string; targetSpan?: { start: number; end: number }; targetSentenceIndex?: number }): any {
    const workId = c.work_id
    const targeted = parsed.paragraphs.filter(p => p.targetId)
    // R49：方向探索/续写产生的新段落没有既有目标段；作者挑一句时落到本批登记的锚点段（默认追加在原段末句之后），
    // 仍与改写候选共用同一套预览/落点/锁定/撤销判定。只支持单一段落的新句，其他情况交回作者明确指定或整版采用。
    let outText = '', target: any = null, cur: any = null, newContent = false
    if (targeted.length === 1) {
      outText = targeted[0]!.text
      target = plan.targets.find(t => t.paragraphId === targeted[0]!.targetId)
      if (!target) throw new StoryError('SENTENCE_SCOPE', '候选目标不在本次登记的冻结范围内', 409)
      cur = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', target.paragraphId, workId)
    } else if (targeted.length === 0) {
      const fresh = parsed.paragraphs.filter((p: any) => p && typeof p.text === 'string' && p.text.trim())
      if (fresh.length !== 1) throw new StoryError('SENTENCE_SCOPE', '这一版包含多个新增段落：逐句采用只支持单段候选的一句；请改用整版采用，或只保留想追加的那一段', 400)
      outText = fresh[0]!.text
      if (plan.anchorAfterParagraphId) cur = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', plan.anchorAfterParagraphId, workId)
      if (!cur && plan.anchorChapterId) cur = this.store.one('SELECT * FROM paragraphs WHERE chapter_id=? AND work_id=? AND deleted_at IS NULL ORDER BY order_index DESC LIMIT 1', plan.anchorChapterId, workId)
      if (!cur) throw new StoryError('NO_TARGET', '本次委托没有可追加新句的锚点段落；请先新建正文段落，或采用整版草稿', 409)
      target = { paragraphId: cur.id, chapterId: cur.chapter_id, version: cur.version, text: cur.text, orderIndex: cur.order_index, chapterTitle: '', anchorForNewContent: true }
      newContent = true
    } else throw new StoryError('SENTENCE_SCOPE', '逐句采用只支持单一目标段落的候选；请改用整段采用或 UI 选句', 400)
    const candSentences = splitSentences(outText)
    let candIdx: number
    if (opts.candidateSpan) {
      validateSpan(outText, opts.candidateSpan.start, opts.candidateSpan.end)
      const hits = candSentences.map((s: any, i: number) => s.start <= opts.candidateSpan!.start && s.end >= opts.candidateSpan!.end ? i : -1).filter((i: number) => i >= 0)
      if (hits.length !== 1) throw new StoryError('SENTENCE_SELECTION_AMBIGUOUS', '所选候选文字跨越多句或无法唯一指向一句；未落笔，请只选一句或复制', 409)
      candIdx = hits[0]!
    } else if (opts.candidateText) {
      const wanted = String(opts.candidateText); const exact = candSentences.map((s: any, i: number) => s.text === wanted ? i : -1).filter((i: number) => i >= 0)
      if (exact.length > 1) throw new StoryError('SENTENCE_AMBIGUOUS', '候选中有多句相同文字，不能只凭文字猜是哪一句；请用候选位置选择或复制', 409)
      if (exact.length === 1) candIdx = exact[0]!
      else { const partial = candSentences.map((s: any, i: number) => s.text.includes(wanted) ? i : -1).filter((i: number) => i >= 0); if (!wanted || partial.length !== 1) { if (partial.length > 1) throw new StoryError('SENTENCE_AMBIGUOUS', '所选候选文字出现在多句中，无法唯一确定句子；请完整选择一句或复制', 409); throw new StoryError('SENTENCE_NOT_FOUND', '该句在候选稿中找不到；未落笔', 409) } candIdx = partial[0]! }
    } else throw new StoryError('BAD_REQUEST', '逐句采用需要指定候选中的句子或位置', 400)
    const candSentence = candSentences[candIdx]!
    const baseSentences = splitSentences(target.text)
    const base = { ok: true, candidateId: c.id, batchId: c.batch_id, idx: c.idx, candidateText: candSentence.text, candidateSpan: { start: candSentence.start, end: candSentence.end }, targetParagraphId: target.paragraphId, frozenText: target.text, frozenVersion: target.version, currentText: cur ? cur.text : null, currentVersion: cur ? cur.version : null, currentDeleted: !cur, targetEdited: !!cur && (cur.version !== target.version || cur.text !== target.text) }
    const options: any[] = []
    for (let i = 0; i < baseSentences.length; i++) options.push({ id: 'replace:' + i, kind: 'replace', label: '替换原句「' + baseSentences[i]!.text + '」', targetSentenceIndex: i, targetSpan: { start: baseSentences[i]!.start, end: baseSentences[i]!.end }, replacedText: baseSentences[i]!.text })
    const insertOffsets = [...new Set([0, ...baseSentences.map((s: any) => s.end), target.text.length].filter((n: number) => Number.isInteger(n) && n >= 0 && n <= target.text.length))].sort((a: number, b: number) => a - b)
    for (const at of insertOffsets) { const prev = baseSentences.filter((s: any) => s.end <= at).at(-1); options.push({ id: 'insert:' + at, kind: 'insert', label: at === target.text.length ? '在原段末尾插入' : at === 0 ? '在原段开头插入' : '在「' + String(prev?.text || '').slice(0, 24) + '」后插入', targetSpan: { start: at, end: at }, offset: at }) }
    const baseReturn = { base, candSentence, target, cur, options }
    if (!cur) return { ...baseReturn, status: 'stale', reason: '目标段落已不存在或已删除；未落笔' }
    if (cur.locked) return { ...baseReturn, status: 'locked', reason: '目标段落已锁定；预览不会写入，采用也会被同一检查阻断。解锁后才能落稿。' }
    let placement: any = null, ambiguousReason = '', staleReason = ''
    if (opts.targetSpan) {
      const raw = validateSpan(target.text, opts.targetSpan.start, opts.targetSpan.end, opts.targetSpan.start === opts.targetSpan.end)
      let start: number, end: number
      if (cur.text === target.text) { start = raw.start; end = raw.end }
      else if (raw.start === raw.end) {
        if (raw.start === 0) return { ...baseReturn, status: 'stale', reason: '作者已并发手改此段，段首原光标无法确认仍是作者要的落点；请重新选择落点' }
        else if (raw.start === target.text.length) start = end = cur.text.length
        else {
          const before = baseSentences.filter((s: any) => s.end <= raw.start).at(-1), after = baseSentences.find((s: any) => s.start >= raw.start)
          let pos = -1
          if (before) { const at = cur.text.indexOf(before.text); if (at >= 0 && cur.text.indexOf(before.text, at + 1) < 0) pos = at + before.text.length }
          if (pos < 0 && after) { const at = cur.text.indexOf(after.text); if (at >= 0 && cur.text.indexOf(after.text, at + 1) < 0) pos = at }
          if (pos < 0) return { ...baseReturn, status: 'stale', reason: '原插入点周围的原句已被手改或出现重复，无法可靠重定位并保留无关改动；请重新选择落点' }
          start = end = pos
        }
      } else {
        const selected = target.text.slice(raw.start, raw.end); const at = cur.text.indexOf(selected)
        if (!selected || at < 0 || cur.text.indexOf(selected, at + 1) >= 0) return { ...baseReturn, status: 'stale', reason: '所选原文范围已被手改或不再唯一，未覆盖当前稿；请重新选择落点' }
        start = at; end = at + selected.length
      }
      placement = { inserted: start === end, start, end, originalText: cur.text.slice(start, end) }
    } else if (opts.targetSentenceIndex !== undefined) {
      if (!Number.isInteger(Number(opts.targetSentenceIndex)) || !baseSentences[Number(opts.targetSentenceIndex)]) return { ...baseReturn, status: 'stale', reason: '原文目标句序号无效；未落笔' }
      const bs = baseSentences[Number(opts.targetSentenceIndex)]!; let start: number, end: number
      if (cur.text === target.text) { start = bs.start; end = bs.end }
      else { const at = cur.text.indexOf(bs.text); if (at < 0 || cur.text.indexOf(bs.text, at + 1) >= 0) return { ...baseReturn, status: 'stale', reason: '原目标句已被手改或出现重复，不能按旧句覆盖；请重新选择落点' }; start = at; end = at + bs.text.length }
      placement = { inserted: false, start, end, originalText: cur.text.slice(start, end) }
    } else if (newContent) {
      // 新段落没有底稿可对应：默认把选中的这句追加到锚点段末尾；作者可在预览里改选别的原句/插入点（由 targetSpan 明确指定）。
      placement = { inserted: true, start: cur.text.length, end: cur.text.length, afterSentenceIndex: baseSentences.length - 1 }
    } else {
      const map = this.locateCandidateSentence(baseSentences, candSentences, candIdx)
      if (!map) ambiguousReason = '候选句与底稿没有可核对的对应锚点，也没有唯一可信的对应位置：它可能是新增句，也可能是改写；不能按候选序号覆盖原句。请明确要替换的原句或插入位置。'
      else if (map.insertAfterBaseIdx !== undefined) {
        const idx = map.insertAfterBaseIdx; let pos = 0
        if (idx >= 0) { const anchor = baseSentences[idx]!; if (cur.text === target.text) pos = anchor.end; else { const at = cur.text.indexOf(anchor.text); if (at < 0 || cur.text.indexOf(anchor.text, at + 1) >= 0) { staleReason = '用于定位新句的原句锚点已被手改或重复，无法猜位置插入；请明确落点。' } else pos = at + anchor.text.length } }
        if (!staleReason) placement = { inserted: true, start: pos, end: pos, originalText: '', afterSentenceIndex: idx }
      } else {
        const bs = baseSentences[map.baseIdx!]!; let start: number, end: number
        if (cur.text === target.text) { start = bs.start; end = bs.end }
        else { const at = cur.text.indexOf(bs.text); if (at < 0 || cur.text.indexOf(bs.text, at + 1) >= 0) staleReason = '与候选句对应的原句已被手改或不再唯一，不能按旧位置覆盖；请明确落点。'; else { start = at; end = at + bs.text.length } }
        if (!staleReason) placement = { inserted: false, start: start!, end: end!, originalText: cur.text.slice(start!, end!) }
      }
    }
    if (!placement) return staleReason ? { ...baseReturn, status: 'stale', reason: staleReason } : { ...baseReturn, status: 'ambiguous', reason: ambiguousReason }
    const resultText = cur.text.slice(0, placement.start) + candSentence.text + cur.text.slice(placement.end)
    return { ...baseReturn, status: 'unique', placement: { ...placement, targetSpan: { start: placement.start, end: placement.end } }, resultText, changed: resultText !== cur.text }
  }

  /** R47：只读预览“只取这句”会落在哪里、替换哪段原文。与采用调用同一判定函数，歧义/过期/锁定时绝不显示可写入。 */
  previewCandidateSentence(candidateId: string, opts: { workId?: string; candidateSpan?: { start: number; end: number }; candidateText?: string; targetSpan?: { start: number; end: number }; targetSentenceIndex?: number } = {}): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (opts.workId !== undefined && opts.workId !== c.work_id) throw new StoryError('CANDIDATE_WORK_MISMATCH', '该候选属于另一部作品，不能用当前作品预览；请先切回所属作品', 409)
    const batch = this.store.one('SELECT * FROM batches WHERE id=?', c.batch_id)
    const plan: CandidatePlan = safeJson(c.target_json, { targets: [], anchorChapterId: null, anchorAfterParagraphId: null, rewrite: false, scope: batch.scope })
    // R49：历史未完成稿、截断/中断等只要已有可读文字即可预览取句；不再由旧证书或审核意见决定作者能否取用。
    const info = this.readableCandidateContent(c, plan)
    const resolved = this.resolveSentencePlacement(c, plan, info.parsed, opts)
    const { base, candSentence, target, cur, options, ...rest } = resolved
    return { ...base, ...rest, options, sourceStatus: info.sourceStatus, draftOnly: info.draftOnly, sourceField: info.sourceField, verified: false, unverified: true }
  }

  adoptCandidate(candidateId: string, opts: { workId?: string; mode?: 'full' | 'sentence'; targetParagraphId?: string; candidateText?: string; candidateSpan?: { start: number; end: number }; targetSpan?: { start: number; end: number }; targetSentenceIndex?: number; mergeMode?: 'strict' | 'merge' | 'force'; chapterId?: string; afterParagraphId?: string; opId?: string; actor?: string; source?: string; targetMessageId?: string; selection?: { candidateStart: number; candidateEnd: number }; groupId?: string } = {}): any {
    const c = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!c) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    if (opts.workId !== undefined && opts.workId !== c.work_id) throw new StoryError('CANDIDATE_WORK_MISMATCH', '该候选属于另一部作品，不能用当前作品写入；请先切回所属作品', 409)
    const batch = this.store.one('SELECT * FROM batches WHERE id=?', c.batch_id); const workId = c.work_id
    const plan: CandidatePlan = safeJson(c.target_json, { targets: [], anchorChapterId: null, anchorAfterParagraphId: null, rewrite: false, scope: batch.scope })
    // R49：作者可自主取用任何已有可读成稿/草稿（含旧 incomplete 与截断/中断残稿）；回执如实标记未核实与是否未完成草稿。
    const info = this.readableCandidateContent(c, plan)
    const parsed: ParsedCandidateOutput = info.parsed
    const mode = opts.mode || 'full'
    let result: any
    if (mode === 'sentence') result = this.adoptSentence(c, batch, plan, parsed, opts, info)
    else result = this.adoptFull(c, batch, plan, parsed, opts, info)
    // 作者中途改过稿后，旧候选仍可回看或明确局部采用；把采用前核对过的真实版本与影响附在回执，界面不冒充旧结论仍有效。
    const touchedImpacts: any[] = (Array.isArray(safeJson<any>(c.meta_json, {}).authorImpacts) ? safeJson<any>(c.meta_json, {}).authorImpacts : []).filter((x: any) => x.stale || x.evidenceMayBeStale)
    if (touchedImpacts.length) {
      const targetChecks = (Array.isArray(plan.targets) ? plan.targets : []).map((t: any) => { const cur = this.store.one('SELECT id,version,text,deleted_at FROM paragraphs WHERE id=? AND work_id=?', t.paragraphId, workId); return { paragraphId: t.paragraphId, baseVersion: t.version, baseText: t.text, currentVersion: cur?.version ?? null, currentText: cur?.text ?? null, currentDeleted: !cur || !!cur.deleted_at, unchangedSinceCandidate: !!cur && !cur.deleted_at && Number(cur.version) === Number(t.version) && cur.text === t.text } })
      result = { ...result, authorEditCheck: { required: true, candidateId, impacts: touchedImpacts, targetChecks, note: '采用回执基于当前正式原文重新读取；旧候选的写作目标或已读依据在它生成后发生过作者实改。' } }
    }
    return result
  }
  /** 等待章后阅读/落笔重绑定等非阻断后台任务；仅用于接口/测试观察，不参与采用成功率。 */

  private adoptFull(c: any, batch: any, plan: CandidatePlan, parsed: ParsedCandidateOutput, opts: any, info: { draftOnly: boolean; sourceStatus: string; sourceField?: string } = { draftOnly: false, sourceStatus: String(c.status || '') }): any {
    const workId = c.work_id, mode = opts.mergeMode || 'strict'
    if (parsed.paragraphs.some(p => p.targetId && !plan.targets.find(t => t.paragraphId === p.targetId))) throw new StoryError('CANDIDATE_OUT_OF_SCOPE', '候选输出超出登记的冻结范围，拒绝采用', 409)
    const actor = opts.actor || 'author', source = opts.source || 'candidate'
    const op: OpInput = { id: opts.opId, workId, type: 'adopt_candidate', actor, source, groupId: opts.groupId, summary: '采用候选稿第 ' + c.idx + ' 版' + (mode !== 'strict' ? '（' + (mode === 'force' ? '明确覆盖' : '非重叠合并') + '）' : ''), targetMessageId: opts.targetMessageId, request: { workId, candidateId: c.id, batchId: c.batch_id, mode: 'full', mergeMode: mode, actor, source, targetMessageId: opts.targetMessageId ?? null, chapterId: opts.chapterId ?? null, afterParagraphId: opts.afterParagraphId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return { ...receiptOf(replay), idempotent: true }
    const adopted: any[] = [], conflicts: any[] = []
    const inner = this.works.execute(op, (rec, opId) => {
      let currentWork = this.works.requireWork(workId)
      const needSync: { pid: string }[] = []
      // 1 现有目标段落
      for (const out of parsed.paragraphs.filter(p => p.targetId)) {
        const target = plan.targets.find(t => t.paragraphId === out.targetId)!
        const cur = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=?', target.paragraphId, workId)
        if (!cur || cur.deleted_at) { conflicts.push({ paragraphId: target.paragraphId, code: 'MISSING', reason: '目标段落已不存在或已删除' }); continue }
        if (cur.locked) { conflicts.push({ paragraphId: target.paragraphId, code: 'LOCKED', reason: '目标段落已锁定，仅阻断该处', baseText: target.text, currentText: cur.text, candidateText: out.text }); continue }
        if (cur.text === out.text) { adopted.push({ targetId: target.paragraphId, paragraphId: target.paragraphId, text: out.text, unchanged: true }); continue }
        let newText = out.text
        const stale = cur.version !== target.version || cur.text !== target.text
        if (stale && mode === 'strict') { conflicts.push({ paragraphId: target.paragraphId, code: 'STALE', reason: '底稿在手改后已变化，未静默覆盖；可查看差异后选择合并非重叠部分或明确覆盖', baseText: target.text, currentText: cur.text, candidateText: out.text, baseVersion: target.version, currentVersion: cur.version, mergePreview: this.works.threeWay(target.text, cur.text, out.text) }); continue }
        if (stale && mode === 'merge') {
          const m = this.works.threeWay(target.text, cur.text, out.text)
          if (!m.ok) { conflicts.push({ paragraphId: target.paragraphId, code: 'CONFLICT', reason: '候选与手改在重叠位置发生冲突，只列冲突', baseText: target.text, currentText: cur.text, candidateText: out.text, conflicts: m.conflicts }); continue }
          newText = m.merged
        }
        if (stale && mode === 'force') { /* 作者明确选择覆盖手改 */ }
        const updated = rec.update('paragraphs', target.paragraphId, { text: newText, origin: 'model_adopted' }, { touch: true })
        this.works.enqueueSync(rec, workId, 'index_paragraph', target.paragraphId, updated.version, opId)
        if (this.works.evidenceReconciler) this.works.evidenceReconciler(rec, target.paragraphId, newText, opId, workId)
        adopted.push({ targetId: target.paragraphId, paragraphId: target.paragraphId, text: newText, version: updated.version, merged: stale && mode === 'merge' })
      }
      // 2 新增段落
      for (const out of parsed.paragraphs.filter(p => !p.targetId)) {
        if (!out.text.trim()) continue
        let chapterId = opts.chapterId || plan.anchorChapterId || plan.targets[0]?.chapterId
        if (!chapterId) { const w = this.works.requireWork(workId); chapterId = w.last_chapter_id || this.store.one('SELECT id FROM chapters WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index LIMIT 1', workId)?.id }
        const ch = this.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', chapterId, workId)
        if (!ch) { conflicts.push({ code: 'NO_CHAPTER', reason: '没有可插入新段落的章节', text: out.text }); continue }
        const list = this.store.all('SELECT id FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index', chapterId).map((p: any) => p.id)
        const afterId = opts.afterParagraphId ?? plan.anchorAfterParagraphId
        let pos = list.length
        if (afterId && chapterId === plan.anchorChapterId) { const i = list.indexOf(afterId); pos = i >= 0 ? i + 1 : list.length }
        else if (afterId) { const i = list.indexOf(afterId); if (i >= 0) pos = i + 1 }
        const pid = newId('p'), now = nowIso()
        rec.insert('paragraphs', { id: pid, work_id: workId, chapter_id: chapterId, order_index: pos + 1, text: out.text, locked: 0, version: 1, origin: 'model_adopted', source_anchor: c.id, created_at: now, updated_at: now, deleted_at: null })
        list.splice(pos, 0, pid)
        list.forEach((id: string, i: number) => { const p = this.store.one('SELECT * FROM paragraphs WHERE id=?', id); if (p && p.order_index !== i + 1) rec.update('paragraphs', id, { order_index: i + 1 }, { bumpVersion: false, touch: false }) })
        this.works.enqueueSync(rec, workId, 'index_paragraph', pid, 1, opId)
        if (this.works.evidenceReconciler) this.works.evidenceReconciler(rec, pid, out.text, opId, workId)
        adopted.push({ targetId: null, paragraphId: pid, chapterId, text: out.text, version: 1, inserted: true })
        opts = { ...opts, afterParagraphId: pid }
        plan.anchorAfterParagraphId = pid
      }
      const settings: any = safeJson(currentWork.settings_json, {})
      if (settings.importPristine) { settings.importPristine = false; rec.update('works', workId, { settings_json: JSON.stringify(settings) }, { bumpVersion: false, touch: false }) }
      if (adopted.length > 0) {
        const prevAdopted: any[] = safeJson(c.adopted_json, [])
        prevAdopted.push({ at: nowIso(), opId, mode: 'full', mergeMode: mode, adopted, conflicts })
        const changed = adopted.some((a: any) => !a.unchanged)
        rec.update('candidates', c.id, { adopted_json: JSON.stringify(prevAdopted), status: changed ? (conflicts.length ? 'partially_adopted' : 'adopted') : c.status }, { touch: true })
      }
      if (!adopted.length && conflicts.length) {
        // 整次采用均被阻断：抛出错误让统一写入事务回滚，不留下空修订或空操作。
        const code = conflicts.every((k: any) => k.code === 'LOCKED') ? 'LOCKED' : 'ADOPT_CONFLICT'
        const err: any = new StoryError(code, conflicts[0].reason || '无法采用', 409, { adopted, conflicts, candidateId: c.id, batchId: c.batch_id, idx: c.idx })
        throw err
      }
      return { adopted, conflicts, candidateId: c.id, batchId: c.batch_id, idx: c.idx, ...this.adoptionSourceFacts(info) }
    })
    const result = { ...receiptOf(inner), idempotent: inner.deduped === true }
    if (!result.adopted?.length && result.conflicts?.length) {
      const err: any = new StoryError(result.conflicts[0].code === 'LOCKED' ? 'LOCKED' : 'ADOPT_CONFLICT', result.conflicts[0].reason || '无法采用', 409, result)
      err.result = result; throw err
    }
    return result
  }

  /**
   * 定位候选中的一句相对冻结底稿的唯一位置：内容映射命中的句子替换其原句；没有命中的才算新增，
   * 且必须有前后可信锚点落在稳定、顺序一致的原文位置。末尾新增要求左侧锚点就是原文最后一句；
   * 开头新增要求右侧锚点就是原文首句；无可信锚点或候选调序导致映射交叉时拒绝，绝不把新末句猜成原末句。
   */
  private locateCandidateSentence(baseSentences: any[], candSentences: any[], candIdx: number): { baseIdx?: number; insertAfterBaseIdx?: number } | null {
    const norm = (s: any) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
    const lcs = (a: string, b: string): number => { if (!a || !b) return 0; let prev = new Uint16Array(b.length + 1), cur = new Uint16Array(b.length + 1); for (let i = 1; i <= a.length; i++) { for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]); const t = prev; prev = cur; cur = t; cur.fill(0) } return prev[b.length] }
    const bn = baseSentences.map((s: any) => norm(s.text)), cn = candSentences.map((s: any) => norm(s.text))
    const mapped = new Map<number, number>(), claimed = new Set<number>()
    for (let i = 0; i < cn.length; i++) { const exact = bn.map((n: string, j: number) => n && n === cn[i] ? j : -1).filter((j: number) => j >= 0); if (exact.length === 1 && !claimed.has(exact[0]!)) { mapped.set(i, exact[0]!); claimed.add(exact[0]!) } }
    for (let i = 0; i < cn.length; i++) {
      if (mapped.has(i) || !cn[i]) continue
      const scored = bn.map((b: string, j: number) => ({ j, score: b && !claimed.has(j) ? lcs(cn[i]!, b) / Math.max(cn[i]!.length, b.length) : 0 })).sort((a, b) => b.score - a.score)
      const best = scored[0], second = scored[1] || { score: 0 }
      if (best && best.score >= 0.58 && best.score - second.score >= 0.12) { mapped.set(i, best.j); claimed.add(best.j) }
    }
    const direct = mapped.get(candIdx)
    if (direct !== undefined) return { baseIdx: direct }
    // R46：绝不再仅以“句数相同”按序号回退。等长逐位改写只在同位置原句没有被别的候选句占用时成立；
    // 一旦原句被搬到别的位置（例如底稿 A、B → 候选 B、新句，选新句），目标不再唯一，交给作者就地指定并零写入。
    if (candSentences.length === baseSentences.length && !claimed.has(candIdx)) return { baseIdx: candIdx }
    // 插入只能在底稿原有顺序上定位；候选若重排，后方没有唯一“相邻原文”可猜。
    const ordered = [...mapped.entries()].sort((a, b) => a[0] - b[0])
    for (let k = 1; k < ordered.length; k++) if (ordered[k]![1] <= ordered[k - 1]![1]) return null
    const left = ordered.filter(([i]) => i < candIdx).at(-1), right = ordered.find(([i]) => i > candIdx)
    const mappedBase = new Set(mapped.values())
    // 末尾新增：要么所有原句都仍有对应（可插入到原末句之后），要么候选的前缀逐句就是原稿（含重复句的等价序列）。
    // 像“底稿 A、B → 候选 B、C”这种情况，B 被搬到前面且 A 消失，C 既可能是末尾新增也可能是改写，不能靠“最后一个映射在句尾”猜。
    const exactPrefix = candSentences.length > baseSentences.length && baseSentences.every((b: any, j: number) => j < cn.length && cn[j] === bn[j])
    const exactSuffix = candSentences.length > baseSentences.length && baseSentences.every((b: any, j: number) => { const k = cn.length - baseSentences.length + j; return k >= 0 && cn[k] === bn[j] })
    if (left && right) return right[1] === left[1] + 1 ? { insertAfterBaseIdx: left[1] } : null
    if (left) return left[1] === baseSentences.length - 1 && (mappedBase.size === baseSentences.length || exactPrefix) ? { insertAfterBaseIdx: left[1] } : null
    if (right) return right[1] === 0 && (mappedBase.size === baseSentences.length || exactSuffix) ? { insertAfterBaseIdx: -1 } : null
    // 没有任何原句锚点（整段另写）：不默认当末尾新增，交给作者指定。
    return null
  }

  private adoptSentence(c: any, batch: any, plan: CandidatePlan, parsed: ParsedCandidateOutput, opts: any, info: { draftOnly: boolean; sourceStatus: string; sourceField?: string } = { draftOnly: false, sourceStatus: String(c.status || '') }): any {
    const workId = c.work_id
    const actor = opts.actor || 'author', source = opts.source || 'candidate'
    // 先只读解析确定契约字段（用于操作幂等请求记录）；真正的事务内会再次调用同一函数，防止预览后到提交前被改动。
    const initial = this.resolveSentencePlacement(c, plan, parsed, opts)
    const target = initial.target
    const op: OpInput = { id: opts.opId, workId, type: 'adopt_sentence', actor, source, groupId: opts.groupId, summary: '只采用候选稿第 ' + c.idx + ' 版的一句', targetMessageId: opts.targetMessageId, request: { workId, candidateId: c.id, batchId: c.batch_id, mode: 'sentence', targetParagraphId: target.paragraphId, candidateSpan: opts.candidateSpan ?? null, candidateText: opts.candidateText ?? null, targetSpan: opts.targetSpan ?? null, targetSentenceIndex: opts.targetSentenceIndex ?? null, actor, source, targetMessageId: opts.targetMessageId ?? null } }
    const replay = this.works.replayExisting(op); if (replay) return { ...receiptOf(replay), idempotent: true }
    const reject = (r: any): never => {
      if (r.status === 'locked') throw new StoryError('LOCKED', r.reason || '目标段落已锁定，仅阻断该处', 423, { paragraphId: target.paragraphId })
      if (r.status === 'ambiguous') throw new StoryError('TARGET_AMBIGUOUS', r.reason || '没有唯一可信的落点；请明确要替换或插入的位置', 409, { targetText: target.text, candidateSentence: r.candSentence.text })
      throw new StoryError('STALE', r.reason || '目标已变化，不能按旧落点写入；未落笔', 409, { paragraphId: target.paragraphId, currentText: r.base?.currentText })
    }
    if (initial.status !== 'unique') return reject(initial)
    const result = this.works.execute(op, (rec, opId) => {
      // 提交前在同一写入事务内重新核对当前段落、版本、锁定与重复句：与预览共享同一函数，不保留第二份定位规则。
      const r = this.resolveSentencePlacement(c, plan, parsed, opts)
      if (r.status !== 'unique') return reject(r)
      const cur = r.cur; const candSentence = r.candSentence; const placement = r.placement; const start = placement.start, end = placement.end
      if (cur.text.slice(start, end) === candSentence.text) return { adopted: [{ paragraphId: cur.id, targetSpan: { start, end }, replacedText: cur.text.slice(start, end), candidateText: candSentence.text, unchanged: true }], conflicts: [], candidateId: c.id, batchId: c.batch_id, idx: c.idx, ...this.adoptionSourceFacts(info) }
      const newText = r.resultText
      const updated = rec.update('paragraphs', cur.id, { text: newText, origin: 'model_adopted' }, { touch: true })
      this.works.enqueueSync(rec, workId, 'index_paragraph', cur.id, updated.version, opId)
      if (this.works.evidenceReconciler) this.works.evidenceReconciler(rec, cur.id, newText, opId, workId)
      const prev: any[] = safeJson(c.adopted_json, [])
      prev.push({ at: nowIso(), opId, mode: 'sentence', adopted: [{ paragraphId: cur.id, targetSpan: { start, end }, replacedText: cur.text.slice(start, end), candidateText: candSentence.text, version: updated.version, inserted: !!placement.inserted }] })
      rec.update('candidates', c.id, { adopted_json: JSON.stringify(prev), status: 'partially_adopted' }, { touch: true })
      return { adopted: [{ paragraphId: cur.id, targetSpan: { start, end }, replacedText: cur.text.slice(start, end), candidateText: candSentence.text, version: updated.version, inserted: !!placement.inserted }], conflicts: [], candidateId: c.id, batchId: c.batch_id, idx: c.idx, ...this.adoptionSourceFacts(info) }
    })
    return { ...receiptOf(result), idempotent: result.deduped === true }
  }
}
function camelBasic(row: any): any {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) out[k.replace(/_([a-zA-Z0-9])/g, (_: string, c: string) => c.toUpperCase())] = k.endsWith('_json') ? safeJson(v as string, {}) : v
  return out
}
function requireCamel(row: any): any {
  const out: any = {}
  for (const [k, v] of Object.entries(row)) out[k.replace(/_([a-zA-Z0-9])/g, (_: string, c: string) => c.toUpperCase())] = k === 'adopted_json' ? safeJson(v as string, {}) : v
  return out
}
