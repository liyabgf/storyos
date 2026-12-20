import { StoryError, camelRow } from './work-service.ts'
import { buildReadTools, authorizedKnowledgeForTask } from '../host/read-tools.ts'
import { extractJson } from '../host/llm-client.ts'
import { newId, nowIso, safeJson, sha256, countCjkWords, normalizeNewlines } from './text.ts'
import { RoleCaller } from '../host/r431-model.ts'
import { resolveDeliveryReceiver, currentReceiverBinding } from '../host/receiver-identity.ts'
import { materialBindingFromReferences } from '../host/author-context.ts'
import { candidateMaterialOrigin } from '../host/model-visibility.ts'

const IGNORED_FIELDS = new Set(['version', 'updated_at', 'created_at', 'order_index', 'origin', 'renamed_from_json', 'op_id'])
const FIELD_LABEL: Record<string, string> = { text: '正文', name: '名称', summary: '简述', data_json: '属性/说明', kind: '类型', from_id: '起点', to_id: '终点', type: '关系', label: '标签', directed: '方向', semantic: '关系语义', deleted_at: '存在状态', content: '内容', channel: '通道', status: '状态', title: '标题', meaning: '含义', applies_to_json: '适用范围', valid_time: '有效时点', unknown_policy: '未知处理', value_text: '立场/取值', stance: '立场', source_refs_json: '依据来源', subject_id: '对象', holder_id: '持有者' }
const TABLES: Record<string, string> = { entities: '对象', relations: '关系', paragraphs: '段落', claims: '世界记录', chapters: '章节', works: '作品', custom_dimensions: '自定义维度', dimension_positions: '维度立场' }

function canonValue(field: string, value: any): any {
  if (value === undefined) return null
  if (field === 'deleted_at') return value === null || value === undefined || value === '' ? false : true
  if (field === 'data_json' || (typeof value === 'string' && (value.startsWith('{') || value.startsWith('[')))) { try { const parsed = typeof value === 'string' ? JSON.parse(value) : value; if (parsed && typeof parsed === 'object') return sortDeep(parsed) } catch {} }
  return value
}
function sortDeep(v: any): any { if (Array.isArray(v)) return v.map(sortDeep); if (v && typeof v === 'object') { const o: any = {}; for (const k of Object.keys(v).sort()) o[k] = sortDeep(v[k]); return o } return v }
function same(a: any, b: any) { return JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b)) }
function clip(v: any, n = 260) { const s = typeof v === 'string' ? v : JSON.stringify(v); return Array.from(String(s ?? '')).slice(0, n).join('') }
const VALID_CHANGE = ['event', 'fact', 'lie', 'said', 'image', 'speaker', 'absence', 'knowledge', 'belief', 'disclosure', 'world_rule', 'entity', 'relation', 'other']

/** 百章作品首次联合推演时，把巨大历史差异压成有界的可核对摘要；小样本保持原样，细节由模型按需用只读工具回查。 */
export function compactChangeGroupsForPrompt(groups: any[], maxChars = 20000): any {
  const list = Array.isArray(groups) ? groups : []
  if (JSON.stringify(list).length <= maxChars) return list
  const clipValue = (v: any, n: number) => v === null || v === undefined ? null : (typeof v === 'boolean' || typeof v === 'number') ? v : clip(v, n)
  const byTable = [...list.reduce((m: Map<string, { table: string; groups: number; fields: number }>, g: any) => { const k = String(g.table || '其他'); const cur = m.get(k) || { table: k, groups: 0, fields: 0 }; cur.groups++; cur.fields += Array.isArray(g.fields) ? g.fields.length : 0; m.set(k, cur); return m }, new Map()).values()]
  const envelope: any = { bounded: true, notice: '原始净变化超出单次模型输入上限，以下只含优先保留的差异代表项；完整差异仍在本地审计记录中。未被展示的内容不得声称已读，当前状态与原文请用只读工具核对，不可把省略当作没有变化。', totalGroups: list.length, includedGroups: 0, omittedGroups: list.length, byTable, groups: [] }
  // 先保留真正改过旧值的组（作者调整），再按最近操作保留其余代表；避免初始批量建立把上下文撑满。
  const ranked = list.map((g: any, i: number) => ({ g, i, adjusted: (g.fields || []).filter((f: any) => f.before !== null && f.before !== undefined && f.before !== false && f.before !== '').length, lastSeq: Number(g.lastSeq) || 0 })).sort((a: any, b: any) => b.adjusted - a.adjusted || b.lastSeq - a.lastSeq || a.i - b.i)
  let used = JSON.stringify(envelope).length
  for (const item of ranked) {
    const g = item.g
    const slim = { table: g.table, id: g.id, label: g.label, fields: (Array.isArray(g.fields) ? g.fields : []).map((f: any) => ({ field: f.field, fieldLabel: f.fieldLabel, before: clipValue(f.before, 140), after: clipValue(f.after, 180) })) }
    const cost = JSON.stringify(slim).length + 1
    if (used + cost > maxChars || envelope.groups.length >= 160) break
    envelope.groups.push(slim); used += cost
  }
  envelope.includedGroups = envelope.groups.length; envelope.omittedGroups = list.length - envelope.includedGroups
  return envelope
}

export class StoryChangeService {
  readonly store: any; readonly caller: RoleCaller
  postReadEnabled: boolean
  private candidateReadInFlight = new Map<string, Promise<any>>()
  /** R48 成本：相同实际阅读输入的跨版单飞表；后到的同文候选等前者完成并复用其结果，避免并发同时各读一次。 */
  private candidateReadByInput = new Map<string, Promise<any>>()
  constructor(readonly svc: any, readonly llm: any, readonly config: any = {}) {
    this.store = svc.works.store; this.caller = new RoleCaller(this.store, llm, config, (svc as any).dialogueMaterials)
    // R49：默认关闭自动章后分析；只有作者显式请求 analyzeCandidate 时才运行（不再用环境变量默认开启）。
    this.postReadEnabled = config.postReadEnabled === true && typeof llm?.complete === 'function'
  }

  // 本地净变化：只认已提交的语义操作
  netChanges(workId: string, opts: { sinceSeq?: number; upToSeq?: number; opIds?: string[] } = {}): any {
    this.svc.works.requireWork(workId)
    let since = opts.sinceSeq
    if (since === undefined && !opts.opIds) { const last = this.store.one("SELECT base_json FROM analysis_records WHERE work_id=? AND kind='combined_impact' AND status='done' ORDER BY created_at DESC, rowid DESC LIMIT 1", workId); since = Number(safeJson<any>(last?.base_json, {}).toSeq) || 0 }
    since = Number(since) || 0
    let ops = this.store.all('SELECT seq,id,group_id,type,actor,source,summary,created_at,changes_json FROM operations WHERE work_id=? ORDER BY seq', workId) as any[]
    if (opts.opIds && opts.opIds.length) { const set = new Set(opts.opIds); ops = ops.filter((o: any) => set.has(o.id)) } else ops = ops.filter((o: any) => o.seq > since)
    if (opts.upToSeq !== undefined) ops = ops.filter((o: any) => o.seq <= Number(opts.upToSeq))
    const tracked = new Map<string, any>(); const sourceOps = new Map<string, any>()
    const toSeq = ops.reduce((m: number, o: any) => Math.max(m, o.seq), since)
    for (const op of ops) {
      const changes: any[] = safeJson<any[]>(op.changes_json, []); if (!Array.isArray(changes) || !changes.length) continue
      let used = false
      for (const ch of changes) {
        if (!TABLES[ch.table] || !ch.id) continue
        const vals = (row: any) => { const fields: [string, any][] = []; const source = row || {}; for (const f of Object.keys(source)) { if (IGNORED_FIELDS.has(f) || f === 'id') continue; if (['_sourceEvidence', '_sourceQuote'].includes(f)) continue; fields.push([f, canonValue(f, source[f])]) } return fields }
        const entries: [string, any, any][] = []
        if (ch.kind === 'update') for (const f of new Set([...Object.keys(ch.before || {}), ...Object.keys(ch.after || {})])) { if (IGNORED_FIELDS.has(f) || f === 'id') continue; entries.push([f, canonValue(f, ch.before?.[f]), canonValue(f, ch.after?.[f])]) }
        else if (ch.kind === 'insert') for (const [f, v] of vals(ch.after)) entries.push([f, null, v])
        else if (ch.kind === 'delete') for (const [f, v] of vals(ch.before)) entries.push([f, v, null])
        for (const [f, before, after] of entries) {
          if (same(before, after) && ch.kind === 'update') continue
          const key = ch.table + '|' + ch.id + '|' + f
          let g = tracked.get(key)
          if (!g) { g = { table: ch.table, id: ch.id, field: f, before, after, firstSeq: op.seq, lastSeq: op.seq, opIds: [], firstKind: ch.kind }; tracked.set(key, g) }
          g.after = after; g.lastSeq = op.seq; if (!g.opIds.includes(op.id)) g.opIds.push(op.id)
          used = true
        }
      }
      if (used) sourceOps.set(op.id, { id: op.id, seq: op.seq, type: op.type, actor: op.actor, source: op.source, summary: op.summary, groupId: op.group_id || null, createdAt: op.created_at })
    }
    // 同一条新维度立场若在本次范围内先登记又撤回，最终仍是历史里的 withdrawn 记录，净变化为零；已存在立场的撤回仍是真实变化。
    const netGroups = [...tracked.values()].filter((g: any) => !same(g.before, g.after)).filter((g: any) => { if (g.table !== 'dimension_positions' || g.firstKind !== 'insert') return true; const row = this.store.one('SELECT status FROM dimension_positions WHERE id=?', g.id); return !!row && row.status !== 'withdrawn' })
    const changes = netGroups.map((g: any) => ({ ...g, firstKind: undefined, label: LABEL(g.table, g.id) + '.' + (FIELD_LABEL[g.field] || g.field) })).sort((a: any, b: any) => a.firstSeq - b.firstSeq || a.table.localeCompare(b.table) || a.id.localeCompare(b.id) || a.field.localeCompare(b.field))
    if (!changes.length) return { workId, fromSeq: since, toSeq, hasChanges: false, changes: [], groups: [], adjacency: [], sourceOperations: [], reason: '这些操作前后相抵或只改展示，没有形成净语义变化；不发起模型推演。' }
    const ids = new Set(changes.map((c: any) => c.table + ':' + c.id)); const entityIds = new Set(changes.filter((c: any) => c.table === 'entities').map((c: any) => c.id)); for (const c of changes) if (c.table === 'relations') { const rel = this.store.one('SELECT from_id,to_id FROM relations WHERE id=?', c.id); if (rel) { entityIds.add(rel.from_id); entityIds.add(rel.to_id) } }
    const grouped = new Map<string, any>(); for (const c of changes) { const key = c.table + ':' + c.id; if (!grouped.has(key)) grouped.set(key, { table: c.table, id: c.id, label: LABEL(c.table, c.id), fields: [], opIds: [], firstSeq: c.firstSeq, lastSeq: c.lastSeq }); const g = grouped.get(key); g.fields.push({ field: c.field, fieldLabel: FIELD_LABEL[c.field] || c.field, before: c.before, after: c.after }); g.lastSeq = Math.max(Number(g.lastSeq) || 0, Number(c.lastSeq) || 0); for (const id of c.opIds) if (!g.opIds.includes(id)) g.opIds.push(id) }
    // 删除后的旧邻接关系仍可从保留的 relations 行取得，不依赖只含活跃项的 listRelations。
    const adjacencyRows = this.store.all('SELECT * FROM relations WHERE work_id=? ORDER BY order_index, created_at', workId).filter((r: any) => entityIds.has(r.from_id) || entityIds.has(r.to_id) || ids.has('relations:' + r.id))
    const allEntities: Map<string, any> = new Map(this.store.all('SELECT id,kind,name,summary,deleted_at FROM entities WHERE work_id=?', workId).map((e: any) => [e.id, e] as [string, any]))
    const adjacency = adjacencyRows.map((r: any) => ({ relationId: r.id, fromId: r.from_id, fromName: allEntities.get(r.from_id)?.name || r.from_id, toId: r.to_id, toName: allEntities.get(r.to_id)?.name || r.to_id, type: r.type, label: r.label || '', directed: !!r.directed, semantic: r.semantic, data: safeJson<any>(r.data_json, {}), active: !r.deleted_at, deletedAt: r.deleted_at || null, sourceParagraphId: r.source_paragraph_id || null }))
    const contributing = new Set<string>(); for (const c of changes) for (const id of c.opIds) contributing.add(id)
    return { workId, fromSeq: since, toSeq, hasChanges: true, changeDigest: sha256(JSON.stringify(changes)), changes, groups: [...grouped.values()], adjacency, sourceOperations: [...sourceOps.values()].filter((o: any) => contributing.has(o.id)) }
  }

  private candidateHash(cand: any): string { const plan: any = safeJson(cand.target_json, {}); return sha256(JSON.stringify({ finalText: cand.final_text || '', targets: (plan.targets || []).map((t: any) => ({ id: t.paragraphId, version: t.version, text: t.text })), scope: plan.scope })) }
  private mapAnalysis(r: any): any { return r ? { ...camelRow(r), base: safeJson<any>(r.base_json, {}), result: safeJson<any>(r.result_json, null), usage: safeJson<any>(r.usage_json, {}) } : null }
  getAnalysis(id: string): any { const r = this.store.one('SELECT * FROM analysis_records WHERE id=?', id); if (!r) throw new StoryError('ANALYSIS_NOT_FOUND', '分析记录不存在', 404); return this.mapAnalysis(r) }
  listAnalyses(workId: string, opts: { kind?: string; limit?: number } = {}): any[] { this.svc.works.requireWork(workId); const rows = opts.kind ? this.store.all('SELECT * FROM analysis_records WHERE work_id=? AND kind=? ORDER BY created_at DESC, rowid DESC LIMIT ?', workId, opts.kind, Number(opts.limit) || 30) : this.store.all('SELECT * FROM analysis_records WHERE work_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?', workId, Number(opts.limit) || 30); return rows.map((r: any) => this.mapAnalysis(r)) }

  private parseChapterChanges(rawText: string, allowed: { paragraphId: string; text: string }[]): { changes: any[]; dropped: number } {
    const parsed = extractJson<any>(rawText); if (!parsed || typeof parsed !== 'object') return { changes: [], dropped: 0 }
    const rows = Array.isArray(parsed.changes) ? parsed.changes : Array.isArray(parsed.changes_from_text) ? parsed.changes_from_text : []
    const out: any[] = []; let dropped = 0
    for (const it of rows) {
      if (!it || typeof it !== 'object') { dropped++; continue }
      const quote = typeof it.quote === 'string' ? it.quote : typeof it.sourceQuote === 'string' ? it.sourceQuote : ''
      if (!quote || !allowed.some(a => a.text.includes(quote))) { dropped++; continue }
      const hit = allowed.find(a => a.text.includes(quote))!
      const kind = VALID_CHANGE.includes(it.kind) ? it.kind : 'other'
      const holders = Array.isArray(it.holders) ? it.holders.map(String) : Array.isArray(it.knowers) ? it.knowers.map(String) : []
      const readerVisible = typeof it.readerVisible === 'boolean' ? it.readerVisible : kind !== 'knowledge' && kind !== 'belief'
      out.push({ id: newId('chg'), kind, summary: String(it.summary || it.description || '').slice(0, 500), before: it.before !== undefined ? it.before : null, after: it.after !== undefined ? it.after : null, quote: quote.slice(0, 800), paragraphId: hit.paragraphId, speaker: it.speaker ? String(it.speaker) : (it.sayer ? String(it.sayer) : null), holders, readerVisible, evidenceStatus: 'verified', uncertainty: it.uncertainty ? String(it.uncertainty).slice(0, 300) : null })
    }
    const seen = new Set<string>(); const unique = out.filter((c: any) => { const k = c.kind + '|' + c.quote + '|' + c.summary; if (seen.has(k)) return false; seen.add(k); return true })
    return { changes: unique, dropped }
  }

  private async runChapterRead(workId: string, kind: string, source: { targetKind: string; targetId: string; candidateId?: string; chapterId?: string; sourceRevisionId?: string; hash: string; base: any }, allowed: { paragraphId: string; text: string }[], beforeContext: string, extraPrompt: string): Promise<any> {
    const id = newId('an'); const now = nowIso()
    const system = ['你是 StoryOS 的章后阅读者。只读本版新正文和允许的前态/前文，标出对后续创作有意义的实际变化；不复评文采、不引入兄弟候选、其他书或作者不可见资料。','事实与解释严格分开：原文只写了谁说或谁做什么，不扩写为客观真相；画像/意象记 image；只写在场者可感知或明确知情才记 knowledge；没有依据的动机只作 uncertainty，不写成事实。','quote 必须逐字来自本版正文；没有把握就不列。没有实质变化时 changes 可为空数组。','只输出 JSON：{"summary":"本版变化简述","changes":[{"kind":"event|fact|lie|said|image|speaker|absence|knowledge|belief|disclosure|world_rule|entity|relation|other","summary":"变化内容","before":"可选前态","after":"可选本版后态","quote":"逐字原文","speaker":"可选说话者","holders":["可选知情/认知者"],"readerVisible":true,"uncertainty":"可选"}],"noChangeReason":"可选"}'].join('\n')
    const prompt = ['【作品】' + this.svc.works.requireWork(workId).title, '【本次阅读范围】' + source.targetKind + ' ' + source.targetId + (source.chapterId ? '，章 ' + source.chapterId : ''), '【此前允许的前态】\n' + beforeContext.slice(0, 16000), '【本版最终正文（唯一 quote 来源）】\n' + allowed.map(a => '[段落 ' + a.paragraphId + '] ' + a.text).join('\n'), extraPrompt].join('\n\n')
    const knowledge = authorizedKnowledgeForTask(this.svc, workId, [allowed.map((a: any) => a.text).join('\n'), extraPrompt].join('\n'))
    let rec: any
    try {
      // 章后阅读者也可以按需查本书保留维度与借用方法；查询工具只读且由同一调用预算守卫，一次后收束。
      const knowledgeTools = buildReadTools(this.svc, workId, { role: 'reviewer' }).filter((t: any) => ['storyos_query_dimensions', 'storyos_query_methods'].includes(t.name))
      const fullPrompt = prompt + (knowledge.text ? '\n\n' + knowledge.text + '\n\n以上为作者已交付的本书规则与方法；只采用与本次原文核对相关的部分，不足时可用只读查询，不得把方法当已发生事实。' : '')
      const comp = await this.caller.withTools({ workId, role: 'change-reader', purpose: kind, system, prompt: fullPrompt, tools: knowledgeTools, maxRounds: 2, maxTokens: 12000, ...(source.base?.batchId ? { batchId: source.base.batchId } : {}), ...(source.candidateId ? { candidateId: source.candidateId } : {}) })
      const parsed = this.parseChapterChanges(comp.text, allowed); const raw = extractJson<any>(comp.text)
      if (!raw || typeof raw !== 'object') throw new Error('章后阅读没有返回可解析的 JSON，不能把空输出当成零变化')
      const result = { summary: String(raw.summary || '').slice(0, 1200), changes: parsed.changes, droppedUnverified: parsed.dropped, noChangeReason: raw.noChangeReason ? String(raw.noChangeReason).slice(0, 500) : '', verifiedAgainst: allowed.map(a => ({ paragraphId: a.paragraphId, textHash: sha256(a.text) })), model: comp.model || null, provider: comp.provider || null }
      rec = { status: 'done', result, error: null, runId: comp.runId, usage: comp.usage || {}, model: comp.model, provider: comp.provider }
    } catch (e: any) { rec = { status: 'failed', error: String(e?.message || e).slice(0, 800), result: { summary: '', changes: [], error: String(e?.message || e).slice(0, 800) }, runId: null, usage: {} } }
    let baseRecord: any = source.base || {}; try { if (source.candidateId && !baseRecord.materialOrigin) { const origin = candidateMaterialOrigin(this.store, source.candidateId); if (origin) baseRecord = { ...baseRecord, materialOrigin: origin } } } catch {}
    this.store.run('INSERT INTO analysis_records(id,work_id,kind,target_kind,target_id,candidate_id,chapter_id,source_revision_id,source_hash,base_json,status,result_json,error,run_id,provider,model,usage_json,created_at,finished_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, kind, source.targetKind, source.targetId, source.candidateId || null, source.chapterId || null, source.sourceRevisionId || null, source.hash, JSON.stringify(baseRecord), rec.status, JSON.stringify(rec.result), rec.error, rec.runId, rec.provider || null, rec.model || null, JSON.stringify(rec.usage), now, nowIso(), now)
    return this.getAnalysis(id)
  }

  /** 每个完成的正式候选在本版上独立多读一次；同版同文本复用，不读兄弟稿。 */
  /** 同一版同一时刻最多一个章后阅读；候选完成钩子与采用重绑定并发到达时共享同一个在途 Promise，不重复计费。 */
  async analyzeCandidate(candidateId: string, opts: { force?: boolean } = {}): Promise<any> {
    if (!opts.force) { const existing = this.candidateReadInFlight.get(candidateId); if (existing) return existing }
    const task = this.analyzeCandidateCore(candidateId, opts).then(async (res: any) => {
      // R49：显式章后阅读的解释只作为带真实出处的待确认推论保存，绝不写 claims 正式记录。
      try { if (res?.status === 'done' && Array.isArray(res.result?.changes) && res.result.changes.length) { const wid = res.workId || this.store.one('SELECT work_id FROM analysis_records WHERE id=?', res.id)?.work_id; const created = await this.materializeDerivedClaims(wid, res, res.result?.sourceOpId || null); return { ...res, derivedClaims: [], derivedInsights: created, wroteClaims: 0 } } } catch { /* 推论保存失败不影响已返回的模型阅读记录，但绝不写 claims */ }
      return res
    })
    if (!opts.force) { this.candidateReadInFlight.set(candidateId, task); task.finally(() => { if (this.candidateReadInFlight.get(candidateId) === task) this.candidateReadInFlight.delete(candidateId) }).catch(() => {}) }
    return task
  }
  /**
   * R48 成本：章后阅读按“实际读入内容”寻址。finalText、各段正文、前态原文/版本、范围提示全部相同才可复用另一版的阅读结果；
   * 独立核查仍逐版执行，不在这里跨版共享。复用会为当前候选生成自己的分析记录与锚点，标注来源，不冒充重新阅读。
   * config.r48ReusePostRead=false 可关闭复用，用于同任务对照；整章独立核查和写稿预算不受影响。
   */
  private async analyzeCandidateCore(candidateId: string, opts: { force?: boolean } = {}): Promise<any> {
    const cand = this.store.one('SELECT * FROM candidates WHERE id=?', candidateId); if (!cand) throw new StoryError('CANDIDATE_NOT_FOUND', '候选不存在', 404)
    const workId = cand.work_id; this.svc.works.requireWork(workId)
    if (!['done', 'adopted', 'partially_adopted'].includes(cand.status)) throw new StoryError('CANDIDATE_NOT_READY', '候选尚未完成，不能做章后阅读', 409, { status: cand.status })
    this.assertCandidateMaterialsDeliverable(cand)
    const batch = this.store.one('SELECT * FROM batches WHERE id=?', cand.batch_id); const plan: any = safeJson(cand.target_json, {})
    const allowed = this.candidateFinalAllowed(cand)
    const beforeContext = (plan.targets || []).map((t: any) => '[原段 ' + t.paragraphId + '｜版本 ' + t.version + ']\n' + String(t.text || '')).join('\n\n') || '（无既有目标段；本版为新拟文，只有本版原文可证，不默认和前版或别稿一致。）'
    const extra = (batch?.scope === 'direction') ? '这是方向探索候选，只标出本版文字中实际发生的内容；不得写成正式作品已发生。' : '只比较本版最终成稿与此前允许的目标前态；不得猜测同批其他版本。'
    const materialOrigin = candidateMaterialOrigin(this.store, cand)
    const materialOriginKey = materialOrigin ? sha256(JSON.stringify({ originKind: materialOrigin.originKind || 'dialogue_materials', receiverId: materialOrigin.receiverId, receiverGeneration: materialOrigin.receiverGeneration, attachmentIds: materialOrigin.attachmentIds || [], carriedExcerpts: (materialOrigin.carriedExcerpts || []).map((x: any) => String(x?.sha256 || '')).sort() })) : null
    const inputHash = sha256(JSON.stringify({ v: 3, workId, kind: 'candidate_changes', scope: batch?.scope || plan.scope || '', finalText: normalizeNewlines(String(cand.final_text || '')), allowedText: allowed.map(a => a.text), targetBefore: plan.targets || [], beforeContext, extra, materialOriginKey }))
    const hash = 'r48read:' + inputHash; const legacyHash = this.candidateHash(cand)
    const existing = this.store.one("SELECT * FROM analysis_records WHERE work_id=? AND kind='candidate_changes' AND target_id=? AND source_hash IN (?,?) AND status='done' ORDER BY created_at DESC LIMIT 1", workId, candidateId, hash, legacyHash)
    if (existing && !opts.force) return { ...this.getAnalysis(existing.id), reused: true, modelCalls: 0 }
    if (!opts.force && this.config.r48ReusePostRead !== false) {
      const pendingRead = this.candidateReadByInput.get(hash)
      if (pendingRead) { try { await pendingRead } catch {} ; return this.analyzeCandidateCore(candidateId, opts) }
      const prior = this.store.one("SELECT * FROM analysis_records WHERE work_id=? AND kind='candidate_changes' AND source_hash=? AND status='done' AND target_id<>? ORDER BY created_at DESC, rowid DESC LIMIT 1", workId, hash, candidateId)
      if (prior && prior.candidate_id) {
        const priorRaw: any = safeJson(prior.result_json, {}) || {}; const priorCand = this.store.one('SELECT * FROM candidates WHERE id=?', prior.candidate_id); const oldAllowed = priorCand ? this.candidateFinalAllowed(priorCand) : []
        const anchorMap = new Map<string, string>(); for (let i = 0; i < oldAllowed.length; i++) if (oldAllowed[i] && allowed[i] && oldAllowed[i]!.text === allowed[i]!.text) anchorMap.set(oldAllowed[i]!.paragraphId, allowed[i]!.paragraphId)
        const changes = (Array.isArray(priorRaw.changes) ? priorRaw.changes : []).map((ch: any) => { const mapped = anchorMap.get(String(ch.paragraphId || '')) || allowed.find(a => a.text.includes(String(ch.quote || '')))?.paragraphId || ch.paragraphId; return { ...ch, paragraphId: mapped } })
        const result = { ...priorRaw, changes, verifiedAgainst: allowed.map(a => ({ paragraphId: a.paragraphId, textHash: sha256(a.text) })), reusedFromAnalysisId: prior.id, reusedFromCandidateId: prior.candidate_id, reusedReason: '完全相同成稿、前态原文/版本、范围与提示输入的内容寻址复用；零新增模型调用' }
        const id = newId('an'), now = nowIso(); const base = { batchId: cand.batch_id, idx: cand.idx, finalTextHash: sha256(String(cand.final_text || '')), contentAddressed: true, inputHash, reusedFromAnalysisId: prior.id, reusedFromCandidateId: prior.candidate_id, originalBase: safeJson(prior.base_json, {}), ...(materialOrigin ? { materialOrigin } : {}) }
        this.store.run('INSERT INTO analysis_records(id,work_id,kind,target_kind,target_id,candidate_id,chapter_id,source_revision_id,source_hash,base_json,status,result_json,error,run_id,provider,model,usage_json,created_at,finished_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, 'candidate_changes', 'candidate', candidateId, candidateId, prior.chapter_id || null, prior.source_revision_id || null, hash, JSON.stringify(base), 'done', JSON.stringify(result), null, null, prior.provider || null, prior.model || null, '{}', now, now, now)
        return { ...this.getAnalysis(id), reused: true, modelCalls: 0, extraModelCalls: 0, reusedFromAnalysisId: prior.id, reusedFromCandidateId: prior.candidate_id }
      }
    }
    const reading = this.runChapterRead(workId, 'candidate_changes', { targetKind: 'candidate', targetId: candidateId, candidateId, hash, base: { batchId: cand.batch_id, idx: cand.idx, finalTextHash: sha256(String(cand.final_text || '')), contentAddressed: true, inputHash, ...(materialOrigin ? { materialOrigin } : {}) } }, allowed, beforeContext, extra)
    if (!opts.force && this.config.r48ReusePostRead !== false) { this.candidateReadByInput.set(hash, reading); try { return await reading } finally { if (this.candidateReadByInput.get(hash) === reading) this.candidateReadByInput.delete(hash) } }
    return reading
  }
  private candidateFinalAllowed(cand: any): { paragraphId: string; text: string }[] { const stored: any = safeJson(cand.final_json, null); const plan: any = safeJson(cand.target_json, {}); const parsed = stored && Array.isArray(stored.paragraphs) ? stored.paragraphs : [{ targetId: plan.targets?.[0]?.paragraphId || null, text: String(cand.final_text || '') }]; return parsed.filter((p: any) => p && typeof p.text === 'string' && p.text.trim()).map((p: any, i: number) => ({ paragraphId: p.targetId || ('candidate:' + cand.id + ':' + i), text: p.text })) }

  /** 供 ExploreService 完成候选后挂接；失败只记分析失败，不阻断候选阅读/保存。 */
  /** R49：候选完成钩子默认直接返回，不发模型、不自动章后阅读。只有作者显式查看变化/调用 analyzeCandidate 才运行。 */

  /**
   * R48：章后阅读/落稿重核会把成稿（可能复述旧附件事实）自动交给当前模型。
   * 带对话附件来源的候选只在原实际接收方、同一授权代次且附件仍未撤销时允许；换服务、换回或暂停后不自动带入旧材料。
   */
  private assertCandidateMaterialsDeliverable(cand: any): void {
    try {
      const row: any = this.store.one('SELECT meta_json FROM batches WHERE id=?', cand.batch_id); const bm: any = safeJson(row?.meta_json, {}) || {}
      const refs: any = bm.authorReferences; const mats: any[] = Array.isArray(refs?.dialogueMaterials?.materials) ? refs.dialogueMaterials.materials : []
      const origin = candidateMaterialOrigin(this.store, cand)
      const dm: any = this.svc.dialogueMaterials || (this.svc as any).dm
      if (origin?.originKind === 'carried_excerpts') {
        // 由当时明确带入选段写出的候选：只有原实际接收方、同一授权版本仍有效时才允许显式章后阅读/重核；切换或无法确认后旧任务停在本地。
        const now = currentReceiverBinding(this.llm, dm)
        if (bm.materialAuthorizationPaused || origin.receiverConfirmed !== true || !origin.receiverId || now.confirmed !== true || now.id !== origin.receiverId || now.generation === null || origin.receiverGeneration === null || Number(now.generation) !== Number(origin.receiverGeneration)) throw new StoryError('CARRIED_EXCERPT_RECEIVER_CHANGED', '这一版候选由当时带入的受限选段派生，原接收方或授权版本已变化或暂停；不会把其旧稿交给当前服务。旧稿与本地记录保留，可在当前服务重新选择并委托。', 409)
        if (!Array.isArray(origin.carriedExcerpts) || !origin.carriedExcerpts.length) throw new StoryError('CARRIED_EXCERPT_RECEIVER_UNRECORDED', '这一版候选的带入选段来源记录不完整，无法确认可交给当前服务；旧稿与本地记录保留。', 409)
        return
      }
      if (!mats.length) return
      const frozen = refs.dialogueMaterials.receiver
      const current = resolveDeliveryReceiver(this.llm)
      if (bm.materialAuthorizationPaused || !frozen?.confirmed || !frozen.id || !current.confirmed || !current.id || current.id !== frozen.id) throw new StoryError('MATERIAL_RECIPIENT_CHANGED', '这一版写稿时使用的材料属于另一接收方或授权已暂停；不会把其旧稿自动交给当前服务做章后阅读/重核。旧稿与本地记录保留。', 409)
      const binding = materialBindingFromReferences(refs)
      if (dm && typeof dm.bindingAccessState === 'function') { const st = dm.bindingAccessState(binding); if (!st.ok) throw new StoryError(st.reason === 'revoked' ? 'MATERIAL_ACCESS_REVOKED' : 'MATERIAL_RECIPIENT_CHANGED', '这一版写稿时使用的材料授权已变化（撤销、移除或接收方已变）；不自动把旧材料派生内容交给当前服务。', 409) }
    } catch (e) { if (e instanceof StoryError) throw e }
  }

  private matchEntity(workId: string, name: string | null): string | null { if (!name) return null; const e = this.store.one('SELECT id FROM entities WHERE work_id=? AND name=? AND deleted_at IS NULL ORDER BY created_at LIMIT 1', workId, String(name).trim()); return e?.id || null }

  async recheckAffectedParagraph(workId: string, opts: { paragraphId?: string; opId?: string } = {}): Promise<any> {
    this.svc.works.requireWork(workId)
    let paragraphId = opts.paragraphId || ''; let opId = opts.opId || ''
    if (!paragraphId || !opId) {
      const candidates = this.store.all("SELECT id,adopted_json FROM candidates WHERE work_id=? AND status='partially_adopted' ORDER BY finished_at DESC, created_at DESC", workId)
      const adoptedParagraphIds = new Set<string>()
      for (const c of candidates) for (const e of safeJson<any[]>(c.adopted_json, [])) for (const a of e.adopted || []) if (a && a.paragraphId) adoptedParagraphIds.add(String(a.paragraphId))
      const ops = this.store.all("SELECT id,changes_json FROM operations WHERE work_id=? AND type='save_paragraph' AND actor='author' ORDER BY seq DESC LIMIT 30", workId)
      for (const op of ops) {
        if (opId && op.id !== opId) continue
        for (const ch of safeJson<any[]>(op.changes_json, [])) if (ch.table === 'paragraphs' && ch.kind === 'update' && adoptedParagraphIds.has(String(ch.id)) && (!paragraphId || ch.id === paragraphId)) { paragraphId = String(ch.id); opId = String(op.id); break }
        if (opId && paragraphId) break
      }
    }
    if (!paragraphId || !opId) return { requested: true, rechecked: false, reused: false, extraModelCalls: 0, reason: '没有找到受局部采用影响且尚未复读的作者手改落点；未发起模型调用。' }
    const res = await this.recheckAfterAuthorEdit(workId, paragraphId, opId)
    if (!res) return { requested: true, rechecked: false, reused: false, extraModelCalls: 0, reason: '该保存没有落在曾局部采用的段落，旧分析未被此次改动影响；未发起模型调用。' }
    return { ...res, requested: true, rechecked: true }
  }
  async recheckAfterAuthorEdit(workId: string, paragraphId: string, opId: string): Promise<any> {
    this.svc.works.requireWork(workId); const cur = this.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', paragraphId, workId); if (!cur) return null
    const candidates = this.store.all("SELECT * FROM candidates WHERE work_id=? AND status='partially_adopted' ORDER BY finished_at DESC, created_at DESC", workId)
    let chosen: any = null; let adoptedEntry: any = null
    for (const c of candidates) { const entries: any[] = safeJson<any[]>(c.adopted_json, []); const hit = [...entries].reverse().find((e: any) => (e.adopted || []).some((a: any) => a && a.paragraphId === paragraphId && (e.mode === 'sentence' || a.merged))); if (hit) { chosen = c; adoptedEntry = hit; break } }
    if (!chosen) return null
    // R49：作者显式要求重核时仍保留来源/接收方守卫，不把受限旧材料的派生内容发给当前服务。
    this.assertCandidateMaterialsDeliverable(chosen)
    // 同一候选同一段的新一次作者实改是新的实际落稿；旧 revision 的重试只回读已有结果。
    const op = this.store.one('SELECT id,work_id FROM operations WHERE id=?', opId); if (!op || op.work_id !== workId) return null
    const ch = this.store.one('SELECT id,title FROM chapters WHERE id=?', cur.chapter_id); const siblings = this.store.all('SELECT * FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index, created_at', cur.chapter_id); const idx = siblings.findIndex((s: any) => s.id === paragraphId); const allowedRows: any[] = []
    for (const s of siblings.slice(Math.max(0, idx - 1), idx + 2)) { if (!allowedRows.some((r: any) => r.paragraphId === s.id) && String(s.text || '').trim()) allowedRows.push({ paragraphId: s.id, text: s.text, chapterId: s.chapter_id, chapterTitle: ch?.title || '', orderIndex: s.order_index }) }
    const allowed = allowedRows.map((r: any) => ({ paragraphId: r.paragraphId, text: r.text }))
    const hash = sha256(JSON.stringify({ opId, paragraphId, allowed: allowed.map((a: any) => [a.paragraphId, a.text]), candidateId: chosen.id, rejectedRevision: adoptedEntry.at || null }))
    const existing = this.store.one("SELECT * FROM analysis_records WHERE work_id=? AND kind='formal_changes' AND candidate_id=? AND source_hash=? AND status='done' ORDER BY created_at DESC LIMIT 1", workId, chosen.id, hash); if (existing) return { ...this.getAnalysis(existing.id), reused: true, extraModelCalls: 0 }
    const plan: any = safeJson(chosen.target_json, {}); const beforeRows = (plan.targets || []).filter((t: any) => t.paragraphId === paragraphId).map((t: any) => '[原段 ' + t.paragraphId + '，候选冻结底稿版本 ' + t.version + ']\n' + t.text)
    const origin = candidateMaterialOrigin(this.store, chosen); const base = { candidateId: chosen.id, batchId: chosen.batch_id, opId, adoptedParagraphIds: [paragraphId], scope: 'actual_landed_after_author_edit', recheckAfterAdoption: true, originalAdoptionOpId: adoptedEntry.opId || null, source: 'author_editor_save', ...(origin ? { materialOrigin: origin } : {}) }
    const res = await this.runChapterRead(workId, 'formal_changes', { targetKind: 'partial_author_edit', targetId: chosen.id, candidateId: chosen.id, chapterId: cur.chapter_id, hash, base }, allowed, beforeRows.join('\n\n') || '（无旧底稿；只依据当前实际正文与相邻段）', '作者只取候选局部后，又在原位置亲手改字。忽略任何未采用的整版内容与旧整版结论，只重新核对当前实际落成的正文及允许的相邻段；只用最终正文逐字支持的引文。')
    const mapped = res.status === 'done' ? await this.materializeDerivedClaims(workId, res, opId) : []
    return { ...res, reused: false, extraModelCalls: res.runId ? 1 : 0, derivedClaims: [], derivedInsights: mapped, interpretationsAreNotFacts: true, recheckedAfterAuthorEdit: true }
  }

  /**
   * R49：模型对成稿的解释永远不写成世界事实（claims）。这里只生成带真实出处的待确认推论（creative_insights，
   * status=open，kind=interpretation/possible_change，nature=interpretation/unconfirmed，createdBy=model_change_analysis），
   * 并保留在 analysis result 的 interpretations 中；只有作者明确决定或真实操作才更新正式世界记录。
   * 返回值保持历史签名（字符串 id 数组），现在返回的是推论 insight id，不是 claim id。
   */
  private async materializeDerivedClaims(workId: string, analysis: any, sourceOpId: string | null): Promise<string[]> {
    const result: any = analysis.result || safeJson(analysis.result_json, null); if (!result || !Array.isArray(result.changes)) return []
    const created: string[] = []; const interpretationErrors: any[] = []; const interpretations: any[] = []
    const row = this.store.one('SELECT result_json FROM analysis_records WHERE id=? AND work_id=?', analysis.id, workId); const current: any = row ? (safeJson(row.result_json, {}) || {}) : {}
    const annotations: any[] = Array.isArray(current.interpretations) ? [...current.interpretations] : []
    for (let i = 0; i < result.changes.length; i++) {
      const c = result.changes[i]; const p = this.store.one('SELECT id,chapter_id,version,text FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', c?.paragraphId, workId)
      const candidateAnchor = !p && !!analysis.candidateId && typeof c?.paragraphId === 'string' && c.paragraphId.startsWith('candidate:')
      if (!p && !candidateAnchor) continue
      if (typeof c.quote !== 'string' || !c.quote || (p && !String(p.text || '').includes(c.quote))) { interpretationErrors.push({ index: i, kind: c.kind, error: p ? 'QUOTE_NOT_IN_CURRENT_PARAGRAPH' : 'MISSING_QUOTE' }); continue }
      if (!p) { try { const allowed = this.candidateFinalAllowed(this.store.one('SELECT * FROM candidates WHERE id=?', analysis.candidateId) || {}); if (!allowed.some((a: any) => a.paragraphId === c.paragraphId && a.text.includes(c.quote))) { interpretationErrors.push({ index: i, kind: c.kind, error: 'QUOTE_NOT_IN_CANDIDATE_ANCHOR' }); continue } } catch { interpretationErrors.push({ index: i, kind: c.kind, error: 'ANCHOR_UNVERIFIABLE' }); continue } }
      const summary = String(c.summary || '').slice(0, 800); if (!summary) continue
      const fp = sha256([workId, analysis.id, c.kind, summary, c.quote, c.paragraphId, c.speaker || ''].join('|'))
      const insightKind = ['knowledege', 'knowledge', 'belief', 'world_rule', 'relation', 'entity'].includes(String(c.kind)) ? 'possible_change' : 'interpretation'
      const anchorId = p ? p.id : c.paragraphId; const paragraphVersion = p ? p.version : null; const anchorKind = p ? 'paragraph' : 'candidate'
      const evidence = [{ analysisId: analysis.id, candidateId: analysis.candidateId || null, paragraphId: anchorId, paragraphVersion, anchorKind, quote: c.quote, kind: c.kind, summary, nature: 'interpretation', unconfirmed: true }]
      const entry = { index: i, kind: c.kind, summary, quote: c.quote, paragraphId: anchorId, paragraphVersion, anchorKind, speaker: c.speaker || null, holders: Array.isArray(c.holders) ? c.holders : [], uncertainty: c.uncertainty || null, nature: 'interpretation', unconfirmed: true, createdBy: 'model_change_analysis', analysisId: analysis.id, sourceOpId }
      annotations.push(entry)
      const already = this.store.one('SELECT id FROM creative_insights WHERE work_id=? AND kind=? AND source_hash=? LIMIT 1', workId, insightKind, fp)
      if (already?.id) { created.push(String(already.id)); interpretations.push({ index: i, insightId: String(already.id), reused: true }); continue }
      try {
        const iid = newId('ins'), now = nowIso()
        this.store.run('INSERT INTO creative_insights(id,work_id,kind,title,claim,evidence_json,alternatives_json,counterevidence_json,status,source_hash,detail_json,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', iid, workId, insightKind, summary.slice(0, 120), summary, JSON.stringify(evidence), JSON.stringify(Array.isArray(c.alternatives) ? c.alternatives.map(String) : []), JSON.stringify(c.uncertainty ? [String(c.uncertainty)] : []), 'open', fp, JSON.stringify({ analysisId: analysis.id, candidateId: analysis.candidateId || null, sourceOpId, createdBy: 'model_change_analysis', nature: 'interpretation', unconfirmed: true, authorConfirmed: false, autoDerived: true, changeIndex: i, changeKind: c.kind, fingerprint: fp, paragraphId: anchorId, paragraphVersion, anchorKind }), now, now, analysis.runId || analysis.run_id || null)
        created.push(iid); interpretations.push({ index: i, insightId: iid, reused: false })
      } catch (e: any) { interpretationErrors.push({ index: i, kind: c.kind, error: String(e?.message || e), code: e?.code || null }) }
    }
    try { if (row) { const rr: any = { ...current, derivedClaims: [], derivedInsights: created, interpretationErrors, interpretations: annotations, sourceOpId, nature: 'interpretation', unconfirmed: true, createdBy: 'model_change_analysis' }; this.store.run('UPDATE analysis_records SET result_json=?, updated_at=? WHERE id=?', JSON.stringify(rr), nowIso(), analysis.id) } } catch {}
    return created
  }

  /** 作者一键联合推演：只给净变化及真实来源；模型可调只读工具回查后章；默认零正式写入。 */
  async inferCombinedChanges(workId: string, opts: { sinceSeq?: number; upToSeq?: number; opIds?: string[]; question?: string } = {}): Promise<any> {
    const net = this.netChanges(workId, opts)
    if (!net.hasChanges) return { hasChanges: false, status: 'no_change', summary: net.reason, analysisId: null, modelCalls: 0, impacts: [], uncertainties: [], suppressedRepeated: [] }
    const work = this.svc.works.requireWork(workId); const snap = this.svc.works.getSnapshot(workId)
    const paragraphs = snap.chapters.flatMap((ch: any) => ch.paragraphs.map((p: any) => ({ paragraphId: p.id, chapterId: ch.id, chapterTitle: ch.title, version: p.version, text: p.text })))
    const claims = this.svc.world.listClaims(workId, { includeInactive: false }).slice(0, 160).map((c: any) => ({ claimId: c.id, channel: c.channel, content: c.content, holderId: c.holderId, sourceQuote: c.sourceQuote, evidence: (c.evidence || []).filter((e: any) => e.active).map((e: any) => ({ paragraphId: e.paragraph_id, quote: e.quote })) }))
    const entities = this.svc.world.listEntities(workId).map((e: any) => ({ entityId: e.id, kind: e.kind, name: e.name, summary: e.summary }))
    const activeRelations = this.svc.world.listRelations(workId).map((r: any) => ({ relationId: r.id, fromId: r.fromId, toId: r.toId, type: r.type, semantic: r.semantic, directed: !!r.directed, data: r.data || {} }))
    const promptGroups = compactChangeGroupsForPrompt(net.groups, Number(this.config.combinedPromptMaxChars) || 20000)
    const knowledge = authorizedKnowledgeForTask(this.svc, workId, [opts.question || '', JSON.stringify(promptGroups)].join('\n'))
    const readTools = buildReadTools(this.svc, workId, { role: 'lead' }); const allowedToolNames = new Set(['storyos_find_text', 'storyos_read_chapter', 'storyos_read_paragraph', 'storyos_world_lookup', 'storyos_trace_causal_chain', ...(knowledge.methods.length || knowledge.dimensions.length ? ['storyos_query_dimensions', 'storyos_query_methods'] : [])])
    const tools: any[] = readTools.filter((t: any) => allowedToolNames.has(t.name)).map((t: any) => ({ name: t.name, description: t.description, parameters: t.parameters, readOnly: true, handler: (args: any) => t.handler(args) }))
    const system = ['你是 StoryOS 的联合推演者。作者一次调整了多处已提交设定。只根据本次净变化、当前故事原文和显式关系提问：这些调整合在一起，可能使哪些既有内容失去支持、产生冲突或出现新的可探索机会？','推理边界：单项看似无关或合理，不自动证明某人不在场、不可能或有罪；检查条件、时间、动机、可用物和替代解释。没有直接证据时只能标 possible/uncertain，不能断言事实。反证（如私人钥匙）出现时要主动收回过强结论。','允许保留原稿、补证、让角色说谎或误信、搁置争议等多种解释；默认不修改任何正文、设定或偏好。','可用只读工具回查后章和原文；实际回查的段落/章与工具结果才可写入 basis，不得把建议去查冒充已读。','调查有有限轮次：先用最少的只读工具直接核对关键原文与相关记录；已有足够依据立即输出最终 JSON，不要逐类穷举背景目录或反复查询同一事实。达到最后一轮模型调用时必须收束为最终 JSON，不能只再提工具请求。','只输出一个 JSON：{"summary":"总体判断","impacts":[{"title":"短标题","claim":"具体可能受到什么影响、矛盾或机会（只写有据结论）","kind":"conflict|opportunity|doubt|counterevidence","basis":[{"paragraphId":"真实段落ID","quote":"该段逐字原句","relationId":"可选真实关系ID","claimId":"可选真实记录ID"}],"alternatives":["保留原稿或其他解释"],"counterevidence":["可选反证或推翻条件"],"confidence":"possible|likely|uncertain","opportunity":false}],"uncertainties":["仍不知道什么"],"noMaterialImpact":false}。没有根据就给空 impacts，不说空话。'].join('\n')
    const prompt = ['【作者问题】' + (opts.question || '把刚才这些改动合在一起看：有哪些有依据的影响、矛盾或新机会？需要的话先回查后章与原文。'), '【作品】《' + work.title + '》', '【净变化（已抵消/已撤销的中间项不在此；过大时为本轮输入做有界压缩，完整记录留在本地）】\n' + JSON.stringify(promptGroups, null, 2), '【删除或修改前的直接邻接（最多预览24条）】\n' + JSON.stringify(net.adjacency.slice(0, 24), null, 2), '【当前活跃关系（最多预览32条；更多请按对象核对）】\n' + JSON.stringify(activeRelations.slice(0, 32)), '【有效世界记录（有源）】\n' + JSON.stringify(claims), '【对象目录】' + entities.map((e: any) => e.name + '(' + e.kind + ',' + e.entityId + ')').join('；'), '【正文目录（需具体原句请用只读工具查；不得声称已读未读段落）】' + paragraphs.map((p: any) => p.chapterTitle + '/' + p.paragraphId + '/v' + p.version + '/' + countCjkWords(p.text) + '字').join('；'), ...(knowledge.text ? [knowledge.text + '\n\n以上是当前书已获准的维度与借用方法；只在与本次净变化相关时采用，需要具体原文或更多依据可再调用只读查询，不得把未核实内容写成结论。'] : [])].join('\n\n')
    const comp = await this.caller.withTools({ workId, role: 'combined-inference', purpose: 'combined_impact', system, prompt, tools, maxRounds: 4, maxTokens: 8000 })
    const raw = extractJson<any>(comp.text); const now = nowIso(); const hash = sha256(JSON.stringify({ net: net.changeDigest, question: opts.question || '', tools: comp.toolTrace?.map((t: any) => t.name) }))
    if (!raw || typeof raw !== 'object') { const id = newId('an'); this.store.run('INSERT INTO analysis_records(id,work_id,kind,target_kind,target_id,source_hash,base_json,status,result_json,error,run_id,provider,model,usage_json,created_at,finished_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, 'combined_impact', 'change_set', 'net-' + net.fromSeq + '-' + net.toSeq, hash, JSON.stringify({ ...net, changeList: undefined }), 'failed', JSON.stringify({ summary: '联合推演未返回可解析结果；未得出没有影响的结论。', impacts: [] }), 'invalid_json', comp.runId || null, comp.provider || null, comp.model || null, JSON.stringify(comp.usage || {}), now, nowIso(), now); return { hasChanges: true, status: 'failed', error: '联合推演没有返回可解析 JSON；保留调整，可重试同一批变化，不视为零影响。', analysisId: id, modelCalls: comp.calls || 1, impacts: [], uncertainties: [] } }
    const verifyBasis = (arr: any[]) => { const ok: any[] = []; let rejected = 0; for (const b of Array.isArray(arr) ? arr : []) { let verified = false; const out: any = {}; if (b?.paragraphId) { const p = this.store.one('SELECT id,version,text FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', String(b.paragraphId), workId); if (p && typeof b.quote === 'string' && b.quote && String(p.text).includes(b.quote)) { verified = true; out.paragraphId = p.id; out.quote = b.quote; out.version = p.version } } if (b?.relationId) { const r = this.store.one('SELECT id FROM relations WHERE id=? AND work_id=? AND deleted_at IS NULL', String(b.relationId), workId); if (r) { verified = true; out.relationId = r.id } } if (b?.claimId) { const c = this.store.one('SELECT id FROM claims WHERE id=? AND work_id=?', String(b.claimId), workId); if (c) { verified = true; out.claimId = c.id } } if (verified) ok.push(out); else rejected++ } return { ok, rejected } }
    const verifiedImpacts: any[] = []; const unverified: any[] = []; const texts = Array.isArray(raw.impacts) ? raw.impacts : []
    for (const it of texts) { const v = verifyBasis(it.basis); if (!v.ok.length) { unverified.push({ title: String(it.title || '').slice(0, 120), claim: String(it.claim || '').slice(0, 500), reason: '没有通过原文/对象回读核验的依据，不当作结论' }); continue } verifiedImpacts.push({ id: newId('imp'), title: String(it.title || it.claim || '').slice(0, 120), claim: String(it.claim || '').slice(0, 1200), kind: ['conflict', 'opportunity', 'doubt', 'counterevidence'].includes(it.kind) ? it.kind : 'doubt', basis: v.ok, alternatives: Array.isArray(it.alternatives) ? it.alternatives.map((x: any) => String(x).slice(0, 400)).slice(0, 8) : [], counterevidence: Array.isArray(it.counterevidence) ? it.counterevidence.map((x: any) => String(x).slice(0, 400)).slice(0, 8) : [], confidence: ['possible', 'likely', 'uncertain'].includes(it.confidence) ? it.confidence : 'possible', opportunity: !!it.opportunity, rejectedBasisCount: v.rejected, verifiedBasisCount: v.ok.length }) }
    const result = { summary: String(raw.summary || '').slice(0, 1600), impacts: verifiedImpacts, unverifiedClaims: unverified, uncertainties: Array.isArray(raw.uncertainties) ? raw.uncertainties.map((x: any) => String(x).slice(0, 400)).slice(0, 12) : [], noMaterialImpact: raw.noMaterialImpact === true || verifiedImpacts.length === 0, toolsUsed: (comp.toolTrace || []).map((t: any) => t.name), readToolTrace: comp.toolTrace || [], model: comp.model || null, provider: comp.provider || null, status: comp.exhausted ? 'partial' : 'done' }
    const id = newId('an'); const base = { fromSeq: net.fromSeq, toSeq: net.toSeq, changeDigest: net.changeDigest, groups: net.groups, adjacency: net.adjacency, sourceOperations: net.sourceOperations, question: opts.question || '' }
    this.store.run('INSERT INTO analysis_records(id,work_id,kind,target_kind,target_id,source_hash,base_json,status,result_json,error,run_id,provider,model,usage_json,created_at,finished_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, 'combined_impact', 'change_set', 'net-' + net.fromSeq + '-' + net.toSeq, hash, JSON.stringify(base), comp.exhausted ? 'partial' : 'done', JSON.stringify(result), null, comp.runId || null, comp.provider || null, comp.model || null, JSON.stringify(comp.usage || {}), now, nowIso(), now)
    const insightIds: any[] = []; const suppressedRepeated: any[] = []
    if (!comp.exhausted) for (const imp of verifiedImpacts) {
      const existing = this.store.one("SELECT * FROM creative_insights WHERE work_id=? AND kind IN ('impact','opportunity') AND claim=? ORDER BY created_at DESC LIMIT 1", workId, imp.claim)
      if (existing && ['dismissed', 'shelved'].includes(existing.status)) { suppressedRepeated.push({ title: imp.title, existingId: existing.id, status: existing.status }); continue }
      if (existing) { insightIds.push(existing.id); continue }
      const iid = newId('ins'); this.store.run('INSERT INTO creative_insights(id,work_id,kind,title,claim,evidence_json,alternatives_json,counterevidence_json,status,source_hash,detail_json,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', iid, workId, imp.opportunity || imp.kind === 'opportunity' ? 'opportunity' : 'impact', imp.title, imp.claim, JSON.stringify(imp.basis), JSON.stringify(imp.alternatives), JSON.stringify(imp.counterevidence), 'open', net.changeDigest, JSON.stringify({ confidence: imp.confidence, kind: imp.kind, rejectedBasisCount: imp.rejectedBasisCount, verifiedBasisCount: imp.verifiedBasisCount }), now, now, comp.runId || null); insightIds.push(iid)
    }
    return { ...result, hasChanges: true, analysisId: id, net: { fromSeq: net.fromSeq, toSeq: net.toSeq, groups: promptGroups, adjacencyCount: net.adjacency.length }, insightIds, suppressedRepeated, modelCalls: comp.calls || 1, usage: comp.usage || {} }
  }

  /** 创作机会/歧义读法：允许没有建议；只存候选解释，不写正文/规则/事实；被拒解释不重复推送。 */
  async exploreReading(workId: string, input: { question: string; paragraphIds?: string[]; kind?: string; hypothesis?: string }): Promise<any> {
    this.svc.works.requireWork(workId); const snap = this.svc.works.getSnapshot(workId); const all = snap.chapters.flatMap((ch: any) => ch.paragraphs.map((p: any) => ({ paragraphId: p.id, chapterTitle: ch.title, version: p.version, text: p.text })))
    const chosen = input.paragraphIds?.length ? all.filter((p: any) => input.paragraphIds!.includes(p.paragraphId)) : all.slice(-40)
    if (!chosen.length) throw new StoryError('PARAGRAPH_NOT_FOUND', '没有可读的原文段落', 404)
    const system = ['你是 StoryOS 的创作机会与歧义观察者。作者的设定或问题可能带来可用读法，也可能只是疑问或没有实质矛盾。','先尊重原稿和作者已定状态；提出至少一条由原句支撑、保留原稿也成立的解释，明确它是可能而非事实；若读者或作者给出反证，要主动收回过强结论。没有机会时可说没有。','只输出 JSON：{"summary":"简短","interpretations":[{"title":"短标题","claim":"可探索读法或机会，不写成伏笔事实","kind":"ambiguity|opportunity|hypothesis","basis":[{"paragraphId":"真实ID","quote":"逐字原句"}],"counterevidence":["可选反证及是否足以推翻"],"retractInsightIds":["可选：本次应收回的旧解读ID"]}],"noSuggestion":false}。不得发明原句。'].join('\n')
    const knowledge = authorizedKnowledgeForTask(this.svc, workId, [input.question, input.hypothesis || '', chosen.map((p: any) => p.text).join('\n')].join('\n'))
    const prompt = ['【作者问题或假设】' + input.question + (input.hypothesis ? '\n【当前假设（未成立）】' + input.hypothesis : ''), '【作品】《' + snap.work.title + '》', '【获准原文（可能不完整，不存在的片段不得编造）】\n' + chosen.map((p: any) => '[' + p.paragraphId + '｜' + p.chapterTitle + '｜v' + p.version + '] ' + p.text).join('\n\n'), '【已有解释（仅用作去重或收回，不当作事实）】' + JSON.stringify(this.store.all("SELECT id,title,claim,status FROM creative_insights WHERE work_id=? AND status IN ('open','shelved','dismissed') ORDER BY created_at DESC LIMIT 12", workId).map((r: any) => ({ id: r.id, title: r.title, claim: r.claim, status: r.status }))), ...(knowledge.text ? [knowledge.text] : [])].join('\n\n')
    const comp = await this.caller.call({ workId, role: 'reading-observer', purpose: input.kind === 'opportunity' ? 'opportunity_reading' : 'reading_ambiguity', system, prompt, maxTokens: 3500 })
    const raw = extractJson<any>(comp.text); if (!raw || typeof raw !== 'object') throw new StoryError('INVALID_READING_RESULT', '机会阅读没有返回可解析结果；未保存任何建议，也未改变作品', 502)
    const now = nowIso(); const retracted: string[] = []
    for (const rid of Array.isArray(raw.retractInsightIds) ? raw.retractInsightIds : []) { const row = this.store.one('SELECT id,status FROM creative_insights WHERE id=? AND work_id=?', String(rid), workId); if (row && row.status === 'open') { this.store.run("UPDATE creative_insights SET status='retracted', updated_at=? WHERE id=?", now, row.id); retracted.push(row.id) } }
    const saved: any[] = []; const suppressed: any[] = []; let dropped = 0
    for (const it of Array.isArray(raw.interpretations) ? raw.interpretations : []) {
      const basis = (Array.isArray(it.basis) ? it.basis : []).map((b: any) => { const p = this.store.one('SELECT id,version,text FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', String(b?.paragraphId || ''), workId); return p && typeof b.quote === 'string' && b.quote && p.text.includes(b.quote) ? { paragraphId: p.id, quote: b.quote, version: p.version } : null }).filter(Boolean)
      if (!basis.length) { dropped++; continue }
      const claim = String(it.claim || '').slice(0, 1200); const existing = this.store.one('SELECT * FROM creative_insights WHERE work_id=? AND claim=? ORDER BY created_at DESC LIMIT 1', workId, claim)
      if (existing && ['dismissed', 'shelved', 'retracted'].includes(existing.status)) { suppressed.push({ existingId: existing.id, status: existing.status, title: existing.title }); continue }
      if (existing) { saved.push(this.mapInsight(existing)); continue }
      const id = newId('ins'); const title = String(it.title || claim.slice(0, 40)).slice(0, 120)
      this.store.run('INSERT INTO creative_insights(id,work_id,kind,title,claim,evidence_json,alternatives_json,counterevidence_json,status,source_hash,detail_json,created_at,updated_at,run_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, workId, ['ambiguity', 'opportunity', 'hypothesis'].includes(it.kind) ? it.kind : 'opportunity', title, claim, JSON.stringify(basis), '[]', JSON.stringify(Array.isArray(it.counterevidence) ? it.counterevidence.map((x: any) => String(x)) : []), 'open', sha256(input.question + '|' + basis.map((b: any) => b.paragraphId + ':' + b.quote).join('|')), JSON.stringify({ question: input.question, hypothesis: input.hypothesis || null, preservesDraft: true }), now, now, comp.runId || null); saved.push(this.mapInsight(this.store.one('SELECT * FROM creative_insights WHERE id=?', id)))
    }
    return { summary: String(raw.summary || ''), interpretations: saved, retractedInsightIds: retracted, suppressedRepeated: suppressed, droppedUnverified: dropped, noSuggestion: raw.noSuggestion === true || (!saved.length && !retracted.length), modelCalls: 1, usage: comp.usage || {}, runId: comp.runId, writesFormal: false }
  }

  /** 当前仍被正式原文支持的变化；被改掉的旧解释只留历史/供对照，不得重新当作当前事实。 */
  currentFormalChanges(workId: string, opts: { candidateId?: string; analysisId?: string } = {}): any {
    this.svc.works.requireWork(workId)
    let rows = this.store.all("SELECT * FROM analysis_records WHERE work_id=? AND kind='formal_changes' AND status='done' ORDER BY created_at DESC, rowid DESC", workId)
    if (opts.analysisId) rows = rows.filter((r: any) => r.id === opts.analysisId); if (opts.candidateId) rows = rows.filter((r: any) => r.candidate_id === opts.candidateId)
    return rows.map((row: any) => { const a = this.mapAnalysis(row); const current: any[] = []; const stale: any[] = []; for (const c of a.result?.changes || []) { const p = this.store.one('SELECT id,chapter_id,version,text,deleted_at FROM paragraphs WHERE id=? AND work_id=?', c.paragraphId, workId); if (p && !p.deleted_at && String(p.text).includes(c.quote)) current.push({ ...c, currentVersion: p.version, chapterId: p.chapter_id, sourceStatus: 'verified_current' }); else stale.push({ ...c, sourceStatus: 'stale_after_revision', reason: '正式原文已变化，旧依据不再支持该解释' }) } return { analysisId: a.id, candidateId: a.candidateId, chapterId: a.chapterId, createdAt: a.createdAt, currentChanges: current, staleChanges: stale, treatedAsCurrent: current.length > 0 } })
  }
  locateAnalysisChange(analysisId: string, changeId: string): any { const a = this.getAnalysis(analysisId); const c = (a.result?.changes || []).find((x: any) => x.id === changeId); if (!c) throw new StoryError('CHANGE_NOT_FOUND', '分析条目不存在', 404); const p = this.store.one('SELECT id,chapter_id,version,text,deleted_at FROM paragraphs WHERE id=? AND work_id=?', c.paragraphId, a.workId); const ch = p ? this.store.one('SELECT id,title FROM chapters WHERE id=?', p.chapter_id) : null; return { change: c, paragraph: p ? { paragraphId: p.id, chapterId: p.chapter_id, version: p.version, currentText: p.text, deleted: !!p.deleted_at, quoteStillPresent: String(p.text).includes(c.quote) } : null, chapter: ch ? { chapterId: ch.id, title: ch.title } : null, analysisId } }
  private mapInsight(r: any): any { return { ...r, evidence: safeJson<any[]>(r.evidence_json, []), alternatives: safeJson<any[]>(r.alternatives_json, []), counterevidence: safeJson<any[]>(r.counterevidence_json, []), detail: safeJson<any>(r.detail_json, {}) } }
  listInsights(workId: string, opts: { kind?: string; status?: string; includeStale?: boolean } = {}): any[] { this.svc.works.requireWork(workId); let rows = this.store.all('SELECT * FROM creative_insights WHERE work_id=? ORDER BY created_at DESC, rowid DESC', workId); if (opts.kind) rows = rows.filter((r: any) => r.kind === opts.kind); if (opts.status) rows = rows.filter((r: any) => r.status === opts.status); else if (!opts.includeStale) rows = rows.filter((r: any) => r.status !== 'stale'); return rows.map((r: any) => this.mapInsight(r)) }
  getInsight(id: string): any { const r = this.store.one('SELECT * FROM creative_insights WHERE id=?', id); if (!r) throw new StoryError('INSIGHT_NOT_FOUND', '这条解读/机会不存在', 404); return this.mapInsight(r) }
  decideInsight(id: string, status: string): any { if (!['open', 'shelved', 'dismissed', 'accepted_hypothesis'].includes(status)) throw new StoryError('BAD_STATUS', '可搁置、拒绝或仅在假设中试用；正式状态不能从此入口写入', 400); const r = this.store.one('SELECT * FROM creative_insights WHERE id=?', id); if (!r) throw new StoryError('INSIGHT_NOT_FOUND', '这条解读/机会不存在', 404); this.store.run('UPDATE creative_insights SET status=?, updated_at=?, decided_at=? WHERE id=?', status, nowIso(), nowIso(), id); return this.getInsight(id) }
}

function LABEL(table: string, id: string): string { return (TABLES[table] || table) + ':' + id }
