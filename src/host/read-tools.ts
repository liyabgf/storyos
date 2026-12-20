import type { WorkService } from '../domain/work-service.ts'
import type { WorldService } from '../domain/world-service.ts'
import type { LibraryService } from '../domain/library-service.ts'
import { safeJson } from '../domain/text.ts'

export interface HostServices { works: WorkService; world: WorldService; library: LibraryService }
export interface ToolSpec { name: string; description: string; parameters: Record<string, any>; readOnly: boolean; scope: 'read' | 'candidate' | 'write'; handler: (args: any, exec?: any) => Promise<any> | any }

function schema(properties: Record<string, any>, required: string[] = []): Record<string, any> { return { type: 'object', properties, required, additionalProperties: false } }
function asToolSchema(t: ToolSpec): any { return { name: t.name, description: t.description, parameters: t.parameters } }

const KNOWLEDGE_STOP = new Set(['这一','一个','我们','你们','他们','作者','原文','候选','可以','不要','保留','需要','这里','这个','那个','没有','已经','自己','什么','怎么','只写','一版','两版','一段','一处','然后','以及','还是','是否','如果','就是','不是','不能','继续','现在','刚才','关于','进行','内容','文字','问题','方法','规则','设定','知道','记得','the','and','for','with','this','that','from','into','are','was','were','have','has','not','but','you','your','will','can','should'])
function knowledgeTokens(text: string): string[] {
  const s = String(text || '').toLowerCase(); const out = new Set<string>()
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) if (!KNOWLEDGE_STOP.has(m[0])) out.add(m[0])
  for (const m of s.matchAll(/[\u3400-\u9fff]+/g)) { const run = m[0]; if (run.length >= 2) for (let i = 0; i < run.length - 1; i++) { const t = run.slice(i, i + 2); if (!KNOWLEDGE_STOP.has(t)) out.add(t) } }
  return [...out]
}
function knowledgeScore(query: string, fields: any[]): number { const tokens = knowledgeTokens(query); if (!tokens.length) return 0; const doc = fields.map(v => Array.isArray(v) ? v.join(' ') : String(v ?? '')).join('\n').toLowerCase(); let score = 0; for (const t of tokens) if (doc.includes(t)) score++; const q = String(query || '').trim().toLowerCase(); for (const f of fields) { const v = String(f ?? '').trim().toLowerCase(); if (v.length >= 3 && q.includes(v)) score += Math.min(6, Math.ceil(v.length / 2)) } return score }

/** 当前作品真正获准的维度与抽象方法：与作者面板、候选、推演、章后阅读共用同一权限和实时状态，不读其他书私稿。 */
export function authorizedDimensions(svc: HostServices, workId: string, query?: string): any[] {
  const store: any = svc.works.store; const work = svc.works.requireWork(workId)
  let dims = store.all("SELECT * FROM custom_dimensions WHERE work_id=? AND status='active' ORDER BY created_at, rowid", workId).map((d: any) => ({ id: d.id, workId: d.work_id, name: d.name, meaning: d.meaning || '', appliesTo: safeJson<any[]>(d.applies_to_json, []), validTime: d.valid_time || '', unknownPolicy: d.unknown_policy || '', version: d.version, status: d.status, source: d.source, retainedByAuthor: true, sourceRefs: safeJson<any[]>(d.source_refs_json, []), positions: store.all("SELECT * FROM dimension_positions WHERE dimension_id=? AND status='active' ORDER BY created_at, rowid", d.id).map((p: any) => ({ positionId: p.id, subjectId: p.subject_id, holderId: p.holder_id, stance: p.stance, value: p.value_text, sourceRefs: safeJson<any[]>(p.source_refs_json, []), version: p.version })) }))
  if (query && String(query).trim()) { const q = String(query); dims = dims.map((d: any) => ({ ...d, relevance: knowledgeScore(q, [d.name, d.meaning, d.appliesTo, d.validTime, d.unknownPolicy, d.positions.map((p: any) => p.value)]) })).filter((d: any) => d.relevance >= 2).sort((a: any, b: any) => b.relevance - a.relevance) }
  return dims.slice(0, 24).map((d: any) => ({ ...d, workTitle: work.title }))
}

/** 只返回当前书自己的有效方法和仍 active 的借用许可；撤回后立即消失，独立副本按自己的记录继续有效。 */
export function authorizedMethods(svc: HostServices, workId: string, query?: string): any[] {
  const store: any = svc.works.store; svc.works.requireWork(workId)
  const map = (r: any, borrowed: boolean) => ({ id: r.id, title: r.title, purpose: r.purpose || '', applicability: r.applicability || '', materialsNeeded: safeJson<any[]>(r.materials_needed_json, []), steps: safeJson<any[]>(r.steps_json, []), failures: safeJson<any[]>(r.failures_json, []), counterexamples: safeJson<any[]>(r.counterexamples_json, []), version: r.version, status: r.status, borrowed, licenseId: borrowed ? r.license_id : undefined, scope: borrowed ? '可撤回借用' : '本书保存或独立副本' })
  const own = store.all("SELECT * FROM method_assets WHERE source_work_id=? AND status='active' ORDER BY created_at, rowid", workId).map((r: any) => map(r, false))
  const borrowed = store.all("SELECT l.id AS license_id, m.* FROM method_licenses l JOIN method_assets m ON m.id=l.method_id WHERE l.target_work_id=? AND l.status='active' ORDER BY l.created_at, l.rowid", workId).map((r: any) => map(r, true))
  let all = [...own, ...borrowed]
  if (query && String(query).trim()) { const q = String(query); all = all.filter((m: any) => m.borrowed || knowledgeScore(q, [m.title, m.purpose, m.applicability, m.materialsNeeded, m.steps, m.failures, m.counterexamples]) >= 2) }
  return all.slice(0, 24)
}

export function renderDimensionKnowledge(dims: any[]): string {
  if (!dims.length) return ''
  return ['【作者已保留的本书维度（只读；相反立场与未知并列，不是新授权，也不是新正文授权）】', ...dims.map((d: any) => '- 「' + d.name + '」：' + d.meaning + (d.appliesTo?.length ? '；适用对象/范围：' + d.appliesTo.join('、') : '') + (d.validTime ? '；有效时点：' + d.validTime : '') + (d.unknownPolicy ? '；未知处理：' + d.unknownPolicy : '') + (d.positions?.length ? '\n  已知立场（可并存，不压成唯一事实）：' + d.positions.map((p: any) => '[' + p.stance + (p.holderId ? '｜持有者 ' + p.holderId : '') + '｜对象 ' + p.subjectId + '] ' + p.value + (p.sourceRefs?.length ? '（来源：' + p.sourceRefs.map((s: any) => s.paragraphId + ' v' + s.version + '「' + String(s.quote || '').slice(0, 80) + '」').join('；') + '）' : '')).join('；') : '\n  尚无登记立场：未知，不默认补全。'))].join('\n')
}
export function renderMethodKnowledge(methods: any[]): string {
  if (!methods.length) return ''
  return ['【作者已获准用于本书的抽象方法（只带查证/组织做法，不是人物设定或新的写入授权）】', ...methods.map((m: any) => '- [' + (m.borrowed ? '可撤回借用' : '本书方法') + '] 「' + m.title + '」：用途 ' + m.purpose + (m.applicability ? '；适用 ' + m.applicability : '') + '；需要材料 ' + (m.materialsNeeded || []).join('、') + '；步骤 ' + (m.steps || []).join(' → ') + ((m.failures || []).length ? '；已知失败 ' + m.failures.join('；') : '') + ((m.counterexamples || []).length ? '；反例 ' + m.counterexamples.join('；') : ''))].join('\n')
}
export function authorizedKnowledgeForTask(svc: HostServices, workId: string, query: string): { methods: any[]; dimensions: any[]; text: string } {
  // 借用方法是作者明确跨书授权的一小组抽象做法，始终可用；本书许多方法/维度按任务词语相关性筛选，避免把整库塞入每个请求。
  const methods = authorizedMethods(svc, workId, query); const dimensions = authorizedDimensions(svc, workId, query)
  const text = [renderDimensionKnowledge(dimensions), renderMethodKnowledge(methods)].filter(Boolean).join('\n')
  return { methods, dimensions, text }
}

/** 主创/候选只读工具：永远绑定冻结的作品 ID，不接收任意 workId/path/shell 参数。 */
export function buildReadTools(svc: HostServices, workId: string, opts: { role?: string; knowledgeTools?: boolean } = {}): ToolSpec[] {
  const { works, world, library } = svc
  const requireWork = () => works.requireWork(workId)
  const tools: ToolSpec[] = []
  tools.push({
    name: 'storyos_find_text', readOnly: true, scope: 'read',
    description: '在当前作品中检索原文词语或句子，返回所在章节、段落 ID、版本与上下文片段。只读当前这部作品。',
    parameters: schema({ query: { type: 'string', description: '要查找的原文词句，尽量使用原文中的连续文字' }, limit: { type: 'integer', minimum: 1, maximum: 30, description: '最多返回几条' } }, ['query']),
    handler: async (args) => { requireWork(); if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query 不能为空'); const r = works.search(workId, args.query, { limit: Math.min(30, Math.max(1, Number(args.limit) || 12)) }); return { query: r.query, indexed: r.indexed, count: r.results.length, results: r.results.map((x: any) => ({ paragraphId: x.paragraphId, chapterId: x.chapterId, chapterTitle: x.chapterTitle, paragraphOrder: x.paragraphOrder, version: x.version, matchOffset: x.matchOffset, before: x.snippet.before, match: x.snippet.match || args.query, after: x.snippet.after })) } },
  })
  tools.push({
    name: 'storyos_read_paragraph', readOnly: true, scope: 'read',
    description: '读取当前作品指定段落的完整原文与版本。段落 ID 必须来自检索、选区或上下文。',
    parameters: schema({ paragraphId: { type: 'string', description: '段落 ID' } }, ['paragraphId']),
    handler: async (args) => { requireWork(); const p = works.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', args.paragraphId, workId); if (!p) throw new Error('当前作品中找不到该段落'); const c = works.store.one('SELECT * FROM chapters WHERE id=?', p.chapter_id); const lis = works.store.all('SELECT id,order_index FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index', p.chapter_id); const i = lis.findIndex((x: any) => x.id === p.id); return { paragraphId: p.id, chapterId: p.chapter_id, chapterTitle: c?.title, version: p.version, orderIndex: p.order_index, previousParagraphId: i > 0 ? lis[i-1].id : null, nextParagraphId: i >= 0 && i < lis.length - 1 ? lis[i+1].id : null, text: p.text } },
  })
  tools.push({
    name: 'storyos_read_chapter', readOnly: true, scope: 'read',
    description: '读取当前作品某一章的标题、段落清单与全文。整章可能较长，仅在确实需要时调用。',
    parameters: schema({ chapterId: { type: 'string', description: '章节 ID；不填则读当前打开章节' } }, []),
    handler: async (args) => { const w = requireWork(); let cid = args.chapterId; if (!cid) { cid = w.last_chapter_id || works.store.one('SELECT id FROM chapters WHERE work_id=? AND deleted_at IS NULL ORDER BY order_index LIMIT 1', workId)?.id }; if (!cid) throw new Error('当前作品没有章节'); const c = works.store.one('SELECT * FROM chapters WHERE id=? AND work_id=? AND deleted_at IS NULL', cid, workId); if (!c) throw new Error('当前作品中找不到该章节'); const paras = works.store.all('SELECT id,order_index,version,text,locked FROM paragraphs WHERE chapter_id=? AND deleted_at IS NULL ORDER BY order_index', cid); return { chapterId: c.id, title: c.title, volume: c.volume, orderIndex: c.order_index, paragraphs: paras.map((p: any) => ({ paragraphId: p.id, orderIndex: p.order_index, version: p.version, locked: !!p.locked, text: p.text })) } },
  })
  tools.push({
    name: 'storyos_world_lookup', readOnly: true, scope: 'read',
    description: '查看当前作品的世界资料：人物/地点/组织/事件/线索/大纲等对象，以及不限于正文的设定、说法与认知记录。可按名称、类型或通道筛选。',
    parameters: schema({ name: { type: 'string', description: '对象名称或名称片段' }, kind: { type: 'string', description: '对象类型，如 character,event,outline,world_rule' }, channel: { type: 'string', description: '记录通道，如 fact,said,believes,heard,knows' }, holderId: { type: 'string', description: '按认知持有者对象 ID 筛选' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, []),
    handler: async (args) => { requireWork(); const all = world.listEntities(workId); let ents = all; if (args.kind) ents = ents.filter((e: any) => e.kind === args.kind); if (args.name) { const n = String(args.name).trim(); ents = ents.filter((e: any) => e.name === n || e.name.includes(n)); if (!ents.length) { const claims = world.listClaims(workId, { includeInactive: false }).filter((c: any) => c.content.includes(n)); ents = all.filter((e: any) => claims.some((c: any) => c.entityId === e.id || c.holderId === e.id)) } } ents = ents.slice(0, 40); const ids = new Set(ents.map((e: any) => e.id)); const DRAFT_PUBLIC_CHANNELS = new Set(['fact', 'world_rule', 'said']); const claims = world.listClaims(workId, { channels: args.channel ? [args.channel] : undefined, holderId: args.holderId || undefined, includeInactive: false }).filter((c: any) => opts.role !== 'draft' || DRAFT_PUBLIC_CHANNELS.has(c.channel)).filter((c: any) => (c.entityId && ids.has(c.entityId)) || (c.holderId && ids.has(c.holderId)) || args.channel || args.holderId || args.name).slice(0, Number(args.limit) || 80); return { entities: ents.map((e: any) => ({ entityId: e.id, kind: e.kind, name: e.name, summary: e.summary, data: e.data, sourceParagraphId: e.sourceParagraphId })), claims: claims.map((c: any) => { const auto = c.meta?.autoDerived === true || c.createdBy === 'model_change_analysis'; return { claimId: c.id, channel: c.channel, entityId: c.entityId, holderId: c.holderId, content: c.content, storyTime: c.storyTime, knowledgeTime: c.knowledgeTime, narrativeParagraphId: c.narrativeParaId, sourceQuote: c.sourceQuote, status: c.status, evidence: c.evidence.filter((e: any) => e.active).map((e: any) => ({ evidenceId: e.id, paragraphId: e.paragraph_id, quote: e.quote })), nature: auto ? 'historical_model_interpretation' : 'registered_record', ...(auto ? { unconfirmed: true, authorConfirmed: false, note: '历史模型推论（autoDerived），不是作者确认的事实；引用时必须标明为待确认推论，不能直接写成世界事实。' } : {}) } }), relations: world.listRelations(workId).filter((r: any) => ids.has(r.fromId) && ids.has(r.toId)).slice(0, 80).map((r: any) => ({ relationId: r.id, fromId: r.fromId, toId: r.toId, type: r.type, label: r.label, data: r.data })) } },
  })
  tools.push({
    name: 'storyos_materials_search', readOnly: true, scope: 'read',
    description: '在当前作品中查找可用的资料室素材（本书资料、明确共享的素材和无归属灵感）。不会返回其他作品的私有资料。',
    parameters: schema({ query: { type: 'string', description: '标题/正文关键词' }, kind: { type: 'string', description: 'note,text,md,link,file,image,audio' } }, []),
    handler: async (args) => { requireWork(); const list = library.listMaterials({ workId, query: args.query ? String(args.query) : undefined, kind: args.kind ? String(args.kind) : undefined, limit: 20 }); return { count: list.length, materials: list.map((m: any) => ({ materialId: m.id, title: m.title, kind: m.kind, version: m.version, visibility: m.visibility, missingAttachment: m.missingAttachment, excerpt: String(m.body || '').slice(0, 120), sourceUrl: m.sourceUrl, filePath: m.filePath })) } },
  })
  tools.push({
    name: 'storyos_read_material', readOnly: true, scope: 'read',
    description: '读取一份已获准在当前作品使用的资料原文（可指定历史版本）。调用会被记录为本次真实取材。',
    parameters: schema({ materialId: { type: 'string' }, version: { type: 'integer', minimum: 1 } }, ['materialId']),
    handler: async (args) => { requireWork(); const m = library.readMaterialForWork(workId, args.materialId, args.version); return { materialId: m.id, title: m.title, kind: m.kind, version: m.version, readVersion: m.readVersion, visibility: m.visibility, body: m.body, sourceUrl: m.sourceUrl, filePath: m.filePath, missingAttachment: m.missingAttachment, origin: m.origin } },
  })
  tools.push({
    name: 'storyos_get_work_overview', readOnly: true, scope: 'read',
    description: '查看当前作品的章节结构、统计与大纲节点名称；不返回其他作品。',
    parameters: schema({}, []),
    handler: async () => { const snap = works.getSnapshot(workId); return { workId, title: snap.work.title, description: snap.work.description, headRevision: snap.headRevision?.number ?? null, stats: snap.stats, chapters: snap.chapters.map((c: any) => ({ chapterId: c.id, title: c.title, volume: c.volume, orderIndex: c.orderIndex, paragraphCount: c.paragraphs.length })), outline: world.listEntities(workId, 'outline').map((e: any) => ({ nodeId: e.id, title: e.name, ...e.data })) } },
  })
  if (opts.role === 'lead' || opts.role === 'reviewer' || opts.role === 'factcheck' || (opts.role === 'draft' && opts.knowledgeTools === true)) {
    tools.push({
      name: 'storyos_query_dimensions', readOnly: true, scope: 'read',
      description: '按任务词语查询当前作品作者已保留的维度、适用对象、有效时点、未知政策、相反立场及原句来源。只读当前书的 active 定义；提议/撤回的不算。不确定适用哪些维度时先调用它，不要把未查到的当事实。',
      parameters: schema({ query: { type: 'string', description: '要写的场景、人物、冲突或作者自然语言要求；留空可查看本书全部有效维度摘要' }, limit: { type: 'integer', minimum: 1, maximum: 12 } }, []),
      handler: async (args) => { requireWork(); const all = authorizedDimensions(svc, workId, args.query ? String(args.query) : undefined); const list = all.slice(0, Math.max(1, Math.min(12, Number(args.limit) || 8))); return { scope: '仅当前作品的作者保留维度', count: list.length, totalActive: authorizedDimensions(svc, workId).length, dimensions: list, note: '相反立场与未知并列；不含模型提议、已撤回定义或其他作品内容。' } },
    })
    tools.push({
      name: 'storyos_query_methods', readOnly: true, scope: 'read',
      description: '查询当前作品有效的抽象查证/写作/组织方法，包括作者借给本书且未撤回的方法，返回用途、适用条件、步骤、失败与反例。只带做法，不携带来源书人物、私稿、偏好、授权或任务；没有适用方法可返回空，不要硬套。',
      parameters: schema({ query: { type: 'string', description: '当前任务或困难；例如要核对时间线、矛盾或人物证言' }, limit: { type: 'integer', minimum: 1, maximum: 12 } }, []),
      handler: async (args) => { requireWork(); const list = authorizedMethods(svc, workId, args.query ? String(args.query) : undefined).slice(0, Math.max(1, Math.min(12, Number(args.limit) || 8))); return { scope: '仅当前作品有效方法；借用可撤回', count: list.length, methods: list, note: '作者明确借用给本书的方法始终列出；本书方法按相关性筛选。撤回的许可不再返回，独立副本仍算本书方法。' } },
    })
  }
  if (opts.role === 'lead' || opts.role === 'draft') tools.push({
    name: 'storyos_trace_causal_chain', readOnly: true, scope: 'read',
    description: '核对远期因果或续写连续性时自主调用：按当前作品已登记的有向关系，查询某对象/事件的上游因果链及每步来源原文。返回实际跳数、条件/成本/未激活原因和段落证据；只读、不推断未登记关联，不把偶然意象当因果。',
    parameters: schema({ effectName: { type: 'string', description: '要往上游追溯的结果对象或事件名称' }, maxHops: { type: 'integer', minimum: 1, maximum: 6, description: '最多向上追溯几跳，默认4；超过两跳的远因也会保留在链中' }, asOfPos: { type: 'number', description: '可选的叙事时点（章节/段落位置）；只把当时已生效且未过期的明确因果计为上游' } }, ['effectName']),
    handler: async (args) => {
      requireWork(); const name = String(args?.effectName || '').trim(); if (!name) throw new Error('effectName 不能为空')
      const maxHops = Math.min(6, Math.max(1, Number(args?.maxHops) || 4)); const entities = world.listEntities(workId)
      let effect = entities.find((e: any) => e.name === name); if (!effect) { const matches = entities.filter((e: any) => e.name.includes(name) || name.includes(e.name) || (e.summary || '').includes(name)); const unique = [...new Map(matches.map((e: any) => [e.id, e])).values()].sort((a: any, b: any) => b.name.length - a.name.length); if (unique.length === 1) effect = unique[0]; else if (unique.length > 1 && unique[0].name.length > unique[1].name.length) effect = unique[0]; else if (unique.length > 1) return { found: false, ambiguous: true, candidates: unique.map((e: any) => ({ id: e.id, name: e.name, kind: e.kind })), message: '名称对应多个对象，请用更精确结果名称再查，不猜测。' } }
      if (!effect) return { found: false, ambiguous: false, message: '当前作品没有登记该对象或事件，不能从正文意象凭空推断有向因果。' }
      const rels = world.listRelations(workId); const nodes = new Map<string, any>(entities.map((e: any) => [e.id, e])); const incoming = new Map<string, any[]>()
      const asOfPos = args?.asOfPos !== undefined && args?.asOfPos !== null && Number.isFinite(Number(args.asOfPos)) ? Number(args.asOfPos) : null
      const describeEdge = (rel: any) => {
        const d = rel.data || {}; const conditions = d.conditions ?? d.condition ?? null; const cost = d.cost ?? null; const inactiveReason = d.inactiveReason ?? d.inactive_reason ?? null; const consequences = d.consequences ?? null
        const stored = d._sourceEvidence || null; let evidenceStatus = stored ? 'verified' : (rel.sourceParagraphId ? 'legacy_version_unknown' : 'missing'); let currentVersion: number | null = null
        if (stored?.paragraphId) { const para: any = works.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', stored.paragraphId, workId); currentVersion = para ? para.version : null; if (!para) evidenceStatus = 'source_missing'; else if (Number(stored.revisionVersion) !== Number(para.version) || (stored.quote && !String(para.text || '').includes(String(stored.quote)))) evidenceStatus = 'stale' }
        let status = 'active', reason = ''
        if (Number(rel.directed) !== 1) { status = 'noncausal'; reason = '无向关系只作一般联系，不能作为因果上游' }
        else if (rel.semantic !== 'causal') { status = 'association'; reason = '没有明确登记为因果的普通关系，不凭关系名称推断因果' }
        if (status === 'active') {
          const vfRaw = d.validFromPos ?? d.validFrom ?? d.effectiveFrom, vtRaw = d.validToPos ?? d.validTo ?? d.effectiveTo; const vf = vfRaw !== undefined ? Number(vfRaw) : null, vt = vtRaw !== undefined ? Number(vtRaw) : null
          if (vf !== null && Number.isFinite(vf) && asOfPos !== null && asOfPos < vf) { status = 'not_yet'; reason = '尚未到生效时点' }
          else if (vt !== null && Number.isFinite(vt) && asOfPos !== null && asOfPos > vt) { status = 'expired'; reason = '已过有效时点' }
          else if (d.blocked === true || d.active === false || inactiveReason) { status = 'blocked'; reason = inactiveReason || '该因果路径当前被阻断' }
          else if (conditions && !(d.activated === true || d.conditionSatisfied === true)) { status = 'conditional'; reason = '触发条件尚未确认满足，不能当成已生效因果' }
          else if (evidenceStatus === 'stale' || evidenceStatus === 'source_missing') { status = 'evidence_invalid'; reason = '来源段落版本已变化、引文不在了或来源被删除，需重新核对证据' }
        }
        return { ...rel, _eval: { status, reason, conditions, cost, inactiveReason, consequences, evidence: stored ? { paragraphId: stored.paragraphId, revisionVersion: stored.revisionVersion, currentVersion, quote: stored.quote || '', status: evidenceStatus } : { status: evidenceStatus, paragraphId: rel.sourceParagraphId || null }, asOfPos } }
      }
      const evaluated = rels.map(describeEdge)
      for (const rel of evaluated) { if (rel._eval.status !== 'active') continue; if (!incoming.has(rel.toId)) incoming.set(rel.toId, []); incoming.get(rel.toId)!.push(rel) }
      const chains: any[] = []
      const walk = (currentId: string, collected: any[], visited: Set<string>) => {
        if (chains.length >= 60) return
        for (const rel of (incoming.get(currentId) || [])) { if (visited.has(rel.fromId)) continue; const rev = [...collected, rel]; const ordered = [...rev].reverse(); const fromNode = nodes.get(rel.fromId); const toNode = nodes.get(rel.toId)
          chains.push({ hops: ordered.length, root: { id: rel.fromId, name: fromNode?.name || rel.fromId, kind: fromNode?.kind || null }, effect: { id: effect!.id, name: effect!.name, kind: effect!.kind }, steps: ordered.map((r: any) => ({ relationId: r.id, fromId: r.fromId, fromName: nodes.get(r.fromId)?.name || r.fromId, toId: r.toId, toName: nodes.get(r.toId)?.name || r.toId, type: r.type, label: r.label || '', semantic: r.semantic, directed: Number(r.directed) === 1, condition: r._eval.conditions, conditions: r._eval.conditions, cost: r._eval.cost, inactiveReason: r._eval.inactiveReason, consequences: r._eval.consequences, evidence: r._eval.evidence, sourceParagraphId: r.sourceParagraphId || null, timeStatus: r._eval.status })) })
          if (ordered.length < maxHops && !visited.has(rel.fromId)) { const next = new Set(visited); next.add(rel.fromId); walk(rel.fromId, rev, next) }
        }
      }
      walk(effect.id, [], new Set([effect.id])); chains.sort((a, b) => b.hops - a.hops)
      for (const chain of chains) { const seen = new Set<string>(); const sources: any[] = []; for (const step of chain.steps) { const pid = step.sourceParagraphId; if (!pid || seen.has(pid)) continue; seen.add(pid); const p = works.store.one('SELECT * FROM paragraphs WHERE id=? AND work_id=? AND deleted_at IS NULL', pid, workId); if (!p) { sources.push({ relationId: step.relationId, paragraphId: pid, missing: true }); continue }; const c = works.store.one('SELECT * FROM chapters WHERE id=?', p.chapter_id); sources.push({ relationId: step.relationId, paragraphId: p.id, chapterId: p.chapter_id, chapterTitle: c?.title || '', paragraphVersion: p.version, versionAtEdgeCreation: step.evidence?.revisionVersion ?? null, evidenceStatus: step.evidence?.status || 'missing', text: p.text }) } chain.sources = sources }
      const excluded = evaluated.filter((r: any) => r._eval.status !== 'active').map((r: any) => ({ relationId: r.id, fromId: r.fromId, toId: r.toId, type: r.type, directed: Number(r.directed) === 1, semantic: r.semantic, status: r._eval.status, reason: r._eval.reason, conditions: r._eval.conditions, cost: r._eval.cost, inactiveReason: r._eval.inactiveReason, evidence: r._eval.evidence }))
      const activeAssociations = evaluated.filter((r: any) => r._eval.status === 'association' || r._eval.status === 'noncausal').map((r: any) => ({ relationId: r.id, fromId: r.fromId, toName: nodes.get(r.toId)?.name || r.toId, type: r.type, directed: Number(r.directed) === 1, semantic: r.semantic, ordinaryAssociation: true }))
      // 密集关系图里单个对象可能有数百条非因果关联；带总额的结构化预览，避免把上下文耗尽在无关边的穷举上。
      const denseLimit = 32; const denseTruncated = activeAssociations.length > denseLimit || excluded.length > denseLimit
      return { found: true, trace: { query: name, effect: { id: effect.id, name: effect.name, kind: effect.kind, summary: effect.summary || '' }, maxHops, asOfPos, upstreamChains: chains, activeAssociations: activeAssociations.slice(0, denseLimit), activeAssociationsTotal: activeAssociations.length, excludedEdges: excluded.slice(0, denseLimit), excludedEdgesTotal: excluded.length, ...(denseTruncated ? { truncated: true, omittedAssociations: Math.max(0, activeAssociations.length - denseLimit), omittedExcludedEdges: Math.max(0, excluded.length - denseLimit), truncationNote: '该对象关系过密：列表仅预览前 ' + denseLimit + ' 条并保留总数；省略不表示无关系，请用 world_lookup 按具体对象名称核对所需边。' } : {}), deeperThanTwoHops: chains.some((c: any) => c.hops > 2), note: '只列明确登记为 causal 且有向、当时生效、未阻断且证据仍有效的上游链；普通关联、无向关系、未确认条件、过期/未到时点、被阻断或证据失效的边单列在 excludedEdges，不充当因果。代价、未生效原因、证据版本与来源原文均随步返回。' } }
    },
  })
  if (opts.role === 'lead' || opts.role === 'draft' || opts.role === 'reviewer' || opts.role === 'factcheck') return tools
  const allowed = opts.role === 'reader' ? ['storyos_get_work_overview'] : ['storyos_find_text', 'storyos_read_paragraph', 'storyos_read_chapter', 'storyos_world_lookup', 'storyos_get_work_overview']
  return tools.filter(t => allowed.includes(t.name))
}
export { asToolSchema, schema }
export function contextEntities(svc: HostServices, workId: string): any {
  const chars = svc.world.listEntities(workId, 'character')
  const worldKinds = svc.world.listEntities(workId).filter((e: any) => ['world_rule', 'concept', 'location', 'faction', 'organization', 'item', 'event', 'clue'].includes(e.kind))
  const claims = svc.world.listClaims(workId, { includeInactive: false })
  return { chars, worldKinds, claims }
}
