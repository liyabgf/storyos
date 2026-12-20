import { safeJson, sha256 } from '../domain/text.ts'

/**
 * C6 取材审计：只依据真实落库的请求、只读工具回参、原文/资料版本与最终候选文字给出可核查信号。
 * preview 是候选首轮实际发送的取材上下文（自主候选 candidate_agent 或旧记录 candidate_gather）；actual 是本次候选的只读来源调用、来源版本和后续补读。候选私有工作台不计作取材。
 * 误用/漏用仅为词面、权限或版本信号，不是语义裁判；final text 的词面命中不做文学质量结论。
 */

type AuditSource = { key: string; kind: string; id: string; version: number | string | null; title?: string; digest: string | null; text: string; full: boolean; access: string; stage?: string; note?: string; [k: string]: any }
const S = {
  publicClaims: ['fact', 'said', 'world_rule'],
}
const norm = (s: any) => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const digestText = (s: any) => sha256(String(s || ''))
function messageText(m: any): string {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  if (Array.isArray(m.content)) return m.content.map((b: any) => typeof b === 'string' ? b : String(b?.text || '')).join('')
  return ''
}
function lcsLength(a: string, b: string): number {
  if (!a || !b) return 0
  if (a.length > 30000) a = a.slice(0, 30000); if (b.length > 30000) b = b.slice(0, 30000)
  let best = 0; let prev = new Uint16Array(b.length + 1); let cur = new Uint16Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) { let rowBest = 0; for (let j = 1; j <= b.length; j++) { const v = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : 0; cur[j] = v; if (v > rowBest) rowBest = v } if (rowBest > best) { best = rowBest; if (best >= Math.min(a.length, b.length)) break } const t = prev; prev = cur; cur = t; cur.fill(0) }
  return best
}
const excerpt = (s: string, n = 180) => Array.from(String(s || '')).slice(0, n).join('')
const TERM_STOP = new Set(Array.from('的了着过吗呢吧啊在是有和与就也都还又很把被让给对向从到为以而却但且并及或于之其此这那她他我你它个不没'))
/** 仅作弱词面呼应信号：去掉虚词边界的中文双字词；转述/意象联想仍需作者判断。 */
function contentBigrams(text: string): string[] { const s = norm(text); const out: string[] = []; for (let i = 0; i + 1 < s.length; i++) { const a = s[i]!, b = s[i + 1]!; if (TERM_STOP.has(a) || TERM_STOP.has(b)) continue; out.push(a + b) } return [...new Set(out)] }
const isObservedSignal = (d: any) => Number(d.longestLexicalOverlap || 0) >= 6 || Number(d.sharedContentBigrams || 0) >= 2

export function buildMaterialAudit(store: any, workId: string, candidateId: string): any {
  const c: any = store.one('SELECT * FROM candidates WHERE id=? AND work_id=?', candidateId, workId)
  if (!c) return null
  const b: any = store.one('SELECT * FROM batches WHERE id=?', c.batch_id)
  const plan = safeJson<any>(c.target_json, {})
  const llmRows: any[] = store.all('SELECT id,purpose,seq,status,error,request_json,response_text,tool_calls_json,usage_json,latency_ms,created_at,finished_at FROM llm_calls WHERE candidate_id=? ORDER BY created_at, seq', candidateId)
  const firstGather = llmRows.find((l: any) => String(l.purpose || '').endsWith('candidate_agent') || String(l.purpose || '').endsWith('candidate_gather')) || null
  const req = firstGather ? safeJson<any>(firstGather.request_json, {}) : {}
  const rawMsgs = Array.isArray(req.messages) ? req.messages : []
  const prompt = rawMsgs.map(messageText).join('\n')
  const ctxText = firstGather ? prompt.split(/【本阶段：独立取材与构思】|【本版任务与自主工作方式】/)[0] : ''
  const allParas: any[] = store.all('SELECT id,chapter_id,order_index,version,text FROM paragraphs WHERE work_id=? AND deleted_at IS NULL ORDER BY chapter_id,order_index', workId)
  const chapters: any[] = store.all('SELECT id,title FROM chapters WHERE work_id=? AND deleted_at IS NULL', workId)
  const entities: any[] = store.all('SELECT id,name,kind,summary,data_json,updated_at FROM entities WHERE work_id=? AND deleted_at IS NULL', workId)
  const prefs: any[] = store.all('SELECT id,work_id,scope,kind,content,updated_at,active,quarantined,chapter_id,paragraph_id,reason,source FROM preferences WHERE active=1 AND quarantined=0 AND (work_id=? OR work_id IS NULL) ORDER BY priority DESC,updated_at DESC', workId)
  const claims: any[] = store.all("SELECT id,entity_id,holder_id,channel,content,updated_at,status,story_time,knowledge_time,narrative_para_id,source_quote FROM claims WHERE work_id=? AND status='active'", workId)
  // SQLite older fixture columns: tolerate absent optional columns.
  const safeAll = (sql: string, ...params: any[]) => { try { return store.all(sql, ...params) } catch { return [] as any[] } }
  const allMats = safeAll("SELECT m.id,m.title,m.kind,m.version,m.visibility,m.work_id,m.updated_at,m.body,m.archived FROM materials m WHERE m.archived=0 AND (m.work_id=? OR m.visibility='pool') ORDER BY m.updated_at DESC", workId)
  const parasForLookup = allParas
  const chapterTitle = (cid: any) => chapters.find((ch: any) => ch.id === cid)?.title || ''
  const lookupParaByText = (text: string) => { const t = String(text || ''); return parasForLookup.find(p => p.text === t) || parasForLookup.find(p => String(p.text || '').startsWith(t) && t.length >= 20) || null }

  const previewSources: AuditSource[] = []
  const addPreview = (x: AuditSource) => { if (!previewSources.some(y => y.key === x.key)) previewSources.push(x) }
  if (firstGather) {
    // 精确目标行含版本；相邻/近期块用实际发送的原文回享当前原文对象，长文本被截断时标 full=false。
    for (const m of prompt.matchAll(/^TARGET (\S+)（版本 (\d+)，([^）]*)）：([\s\S]*?)(?=\n（下一段参考|\n（上一段参考|\nTARGET |\n【|$)/gm)) {
      const id = m[1]!, text = m[4]!.trim(); const row = allParas.find(p => p.id === id)
      addPreview({ key: 'paragraph:' + id, kind: 'paragraph', id, version: Number(m[2]), title: m[3] || row?.chapterTitle || chapterTitle(row?.chapter_id), digest: digestText(row?.text ?? text), text: row?.text ?? text, full: !row || row.text === text, access: 'included:target', stage: 'gather', includedAs: '目标原文（须处理）' })
    }
    for (const m of prompt.matchAll(/^（上一段参考，勿改写）([\s\S]*?)(?=\n|$)/gm)) { const t = m[1]!.trim(); const row = lookupParaByText(t); if (row) addPreview({ key: 'paragraph:' + row.id, kind: 'paragraph', id: row.id, version: Number(row.version), title: chapterTitle(row.chapter_id), digest: digestText(row.text), text: row.text, full: row.text === t, access: 'included:adjacent_reference', stage: 'gather', includedAs: '相邻上文参考（仅参考）' }) }
    for (const m of prompt.matchAll(/^（下一段参考，勿改写）([\s\S]*?)(?=\n|$)/gm)) { const t = m[1]!.trim(); const row = lookupParaByText(t); if (row) addPreview({ key: 'paragraph:' + row.id, kind: 'paragraph', id: row.id, version: Number(row.version), title: chapterTitle(row.chapter_id), digest: digestText(row.text), text: row.text, full: row.text === t, access: 'included:adjacent_reference', stage: 'gather', includedAs: '相邻下文参考（仅参考）' }) }
    for (const [mark, label] of [['【本章近期原文（保持衔接，勿直接改写）】\n', '本章近期原文（衔接参考）'], ['【上一章《', '上一章结尾参考']] as any[]) {
      let pos = prompt.indexOf(mark); if (pos < 0) continue; if (mark === '【上一章《') { const line = prompt.slice(pos).split('\n')[0]; pos += line.length + 1 } else pos += mark.length
      const rest = prompt.slice(pos); const block = rest.split('\n【')[0]!.trim(); for (const pText of block.split(/\n\s*\n/).map((x: string) => x.trim()).filter(Boolean)) { const row = lookupParaByText(pText); if (row) addPreview({ key: 'paragraph:' + row.id, kind: 'paragraph', id: row.id, version: Number(row.version), title: chapterTitle(row.chapter_id), digest: digestText(row.text), text: row.text, full: row.text === pText, access: mark.startsWith('【本章') ? 'included:recent_chapter' : 'included:previous_chapter_ending', stage: 'gather', includedAs: label }) }
    }
    const section = (head: string) => { const i = prompt.indexOf(head); if (i < 0) return ''; const rest = prompt.slice(i + head.length); return rest.split('\n【')[0] || '' }
    for (const e of entities) { const isOutline = e.kind === 'outline'; const included = (isOutline && section('【大纲计划】').includes(e.name)) || ((e.kind === 'character') && section('【人物】').split('；').some((x: string) => x === e.name || x.startsWith(e.name + '（'))) || (!isOutline && section('【世界设定】').split('；').some((x: string) => x === e.name || x.startsWith(e.name + '：')))
      if (included) addPreview({ key: e.kind + ':' + e.id, kind: e.kind === 'outline' ? 'outline' : 'world_entity', id: e.id, version: null, title: e.name, digest: digestText(safeJson<any>(e.data_json, {})), text: e.summary || '', full: true, access: 'included:world_context', stage: 'gather', includedAs: e.kind }) }
    const allowedSec = section('【获准共享的公共事实与公开说法（不含人物私有认知）】')
    for (const cl of claims) { if (!S.publicClaims.includes(cl.channel) || !allowedSec) continue; const needle = String(cl.content || '').slice(0, 160); if (needle && allowedSec.includes(needle)) addPreview({ key: 'claim:' + cl.id, kind: 'world_claim', id: cl.id, version: null, title: cl.channel, digest: digestText(cl.content), text: cl.content, full: true, access: 'included:public_claim', stage: 'gather', includedAs: '频道 ' + cl.channel }) }
    const prefSec = section('【本轮生效的写作偏好（与对话、审稿共用同义规则；优先遵守本次作者要求与更具体范围）】') ? '【本轮生效的写作偏好（与对话、审稿共用同义规则；优先遵守本次作者要求与更具体范围）】' : ''
    for (const p of prefs) { const block = prefSec ? section(prefSec) : ''; const renderedCandidates = [p.content, p.reason].filter(Boolean).map(String); if (block && renderedCandidates.some(x => block.includes(x))) addPreview({ key: 'preference:' + p.id, kind: 'preference', id: p.id, version: p.updated_at, title: p.kind, digest: digestText(JSON.stringify({ content: p.content, scope: p.scope, updatedAt: p.updated_at })), text: p.content, full: true, access: 'included:active_preference', stage: 'gather', includedAs: '作用域 ' + (p.scope || 'work') }) }
    const matSec = section('【可按需取用的资料（标题，仅列获准范围）】')
    for (const m of allMats) { if (!matSec || !matSec.includes(m.title)) continue; const hist: any = safeAll('SELECT version,title,body FROM material_versions WHERE material_id=? AND created_at<=? ORDER BY version DESC LIMIT 1', m.id, firstGather.created_at)[0]; addPreview({ key: 'material:' + m.id, kind: 'material', id: m.id, version: hist?.version ?? null, title: hist?.title ?? m.title, digest: hist ? digestText(hist.body) : null, text: '', full: false, access: 'listed_only', stage: 'gather', includedAs: '仅标题' + (m.visibility === 'pool' ? '[共享池]' : '[本书]') + '，须 read_material' }) }
  }
  const allowedTools = Array.isArray(req.tools) ? req.tools.map((t: any) => String(t?.name || '')).filter(Boolean) : []
  const preview = { basis: firstGather ? '首轮候选请求实际 request_json（发送前已存；自主候选为 candidate_agent，旧记录为 candidate_gather）' : '尚无取材请求；仅已有计划快照', capturedAt: firstGather?.created_at || null, requestCallId: firstGather?.id || null, requestStatus: firstGather?.status || 'not_started', contextDigest: ctxText ? digestText(ctxText) : null, toolNames: allowedTools, sources: previewSources.map(s => ({ ...s, textPreview: excerpt(s.text, 140) })), counts: { directParagraphs: previewSources.filter(s => s.kind === 'paragraph').length, world: previewSources.filter(s => ['world_entity', 'world_claim', 'outline'].includes(s.kind)).length, preferences: previewSources.filter(s => s.kind === 'preference').length, listedMaterials: previewSources.filter(s => s.kind === 'material').length } }

  const allToolRows: any[] = store.all('SELECT id,run_id,llm_call_id,name,args_json,result_json,is_error,read_only,created_at,seq FROM tool_calls WHERE candidate_id=? ORDER BY created_at, seq', candidateId)
  // R49：作者工作台保存与回读本版草稿都属候选私有工作区，不算外部取材；其余只读工具仍按真实回执列入。
  const workspaceNames = new Set(['storyos_candidate_checkpoint', 'storyos_read_own_draft'])
  const workspaceRows = allToolRows.filter((tc: any) => workspaceNames.has(tc.name))
  const tcs = allToolRows.filter((tc: any) => !workspaceNames.has(tc.name))
  const actualCalls: any[] = []
  const deliveries = new Map<string, { source: AuditSource; providedByPrompt: boolean; reads: any[]; versions: (number | string | null)[] }>()
  for (const p of previewSources) deliveries.set(p.key, { source: { ...p }, providedByPrompt: true, reads: [], versions: [p.version] })
  const observedSources: AuditSource[] = []
  const toolResults = (name: string, args: any, result: any, meta: any): AuditSource[] => {
    const out: AuditSource[] = []; if (!result || typeof result !== 'object') return out
    const add = (s: AuditSource) => { out.push(s) }
    if (name === 'storyos_read_paragraph' && result.paragraphId) add({ key: 'paragraph:' + result.paragraphId, kind: 'paragraph', id: result.paragraphId, version: Number(result.version), title: result.chapterTitle, digest: digestText(result.text), text: String(result.text || ''), full: true, access: 'tool:read_paragraph' })
    else if (name === 'storyos_read_chapter' && Array.isArray(result.paragraphs)) for (const p of result.paragraphs) add({ key: 'paragraph:' + p.paragraphId, kind: 'paragraph', id: p.paragraphId, version: Number(p.version), title: result.title, digest: digestText(p.text), text: String(p.text || ''), full: true, access: 'tool:read_chapter' })
    else if (name === 'storyos_find_text' && Array.isArray(result.results)) for (const h of result.results) add({ key: 'paragraph:' + h.paragraphId, kind: 'paragraph_snippet', id: h.paragraphId, version: Number(h.version), title: h.chapterTitle, digest: digestText(h.match), text: [h.before, h.match, h.after].filter(Boolean).join(''), full: false, access: 'tool:find_text_snippet' })
    else if (name === 'storyos_read_material' && result.materialId) add({ key: 'material:' + result.materialId, kind: 'material', id: result.materialId, version: result.readVersion ?? result.version, title: result.title, digest: digestText(result.body), text: String(result.body || ''), full: true, access: 'tool:read_material', visibility: result.visibility, missingAttachment: !!result.missingAttachment })
    else if (name === 'storyos_materials_search' && Array.isArray(result.materials)) for (const m of result.materials) add({ key: 'material:' + m.materialId, kind: 'material_listing', id: m.materialId, version: m.version, title: m.title, digest: null, text: '', full: false, access: 'tool:materials_search_metadata', visibility: m.visibility, excerptText: m.excerpt || '' })
    else if (name === 'storyos_world_lookup') {
      for (const e of result.entities || []) add({ key: 'world_lookup_entity:' + e.entityId, kind: 'world_entity', id: e.entityId, version: null, title: e.name, digest: digestText(JSON.stringify(e)), text: [e.name, e.summary].filter(Boolean).join('：'), full: true, access: 'tool:world_lookup_entity', entityKind: e.kind })
      for (const cl of result.claims || []) add({ key: 'claim:' + cl.claimId, kind: 'world_claim', id: cl.claimId, version: null, title: cl.channel, digest: digestText(cl.content), text: cl.content, full: true, access: 'tool:world_lookup_claim', channel: cl.channel })
      for (const r of result.relations || []) add({ key: 'relation:' + r.relationId, kind: 'relation', id: r.relationId, version: null, title: r.type, digest: digestText(JSON.stringify(r)), text: [r.type, r.label, r.data?.conditions].filter(Boolean).join('；'), full: true, access: 'tool:world_lookup_relation', semantic: r.data?.semantic || null, data: r.data || {} })
    } else if (name === 'storyos_get_work_overview' && Array.isArray(result.chapters)) { /* 目录/统计不是正文取材；只记录调用，不计为原文来源 */ }
    return out
  }
  for (let idx = 0; idx < tcs.length; idx++) {
    const tc = tcs[idx], result = safeJson<any>(tc.result_json, null), isError = !!tc.is_error
    const linkedCall = tc.llm_call_id ? llmRows.find((l: any) => l.id === tc.llm_call_id) : null
    const stage = linkedCall?.purpose || llmRows.filter((l: any) => l.created_at <= tc.created_at).slice(-1)[0]?.purpose || 'unknown'
    const sources = isError ? [] : toolResults(tc.name, safeJson(tc.args_json, {}), result, null)
    for (const s of sources) { s.stage = stage; observedSources.push(s); const had = deliveries.get(s.key); if (had) { if (s.access !== 'tool:materials_search_metadata') had.reads.push({ callSeq: idx + 1, toolCallId: tc.id, name: tc.name, stage, version: s.version, at: tc.created_at, access: s.access }); if (!had.versions.includes(s.version)) had.versions.push(s.version); if (!had.source.text && s.text) had.source = { ...had.source, ...s, providedByPrompt: false }; if (s.text) had.source.full = !!s.full || (had.source.access || '').toString().startsWith('included:') } else deliveries.set(s.key, { source: { ...s }, providedByPrompt: false, reads: s.access === 'tool:materials_search_metadata' ? [] : [{ callSeq: idx + 1, toolCallId: tc.id, name: tc.name, stage, version: s.version, at: tc.created_at, access: s.access }], versions: [s.version] }) }
    const args = safeJson<any>(tc.args_json, {}); const callToolName = String(tc.name)
    actualCalls.push({ seq: idx + 1, id: tc.id, llmCallId: tc.llm_call_id || null, name: tc.name, stage, readOnly: !!tc.read_only, isError, ok: !isError, args, at: tc.created_at, sourceKeys: sources.map(s => s.key), resultSummary: isError || !result ? result : callToolName === 'storyos_read_material' ? { materialId: result.materialId, title: result.title, version: result.version, readVersion: result.readVersion, visibility: result.visibility, missingAttachment: result.missingAttachment, bodyDigest: digestText(result.body), bodyPreview: excerpt(result.body, 160) } : callToolName === 'storyos_read_paragraph' ? { paragraphId: result.paragraphId, version: result.version, chapterTitle: result.chapterTitle, digest: digestText(result.text) } : callToolName === 'storyos_read_chapter' ? { chapterId: result.chapterId, title: result.title, paragraphs: (result.paragraphs || []).map((p: any) => ({ paragraphId: p.paragraphId, version: p.version, digest: digestText(p.text) })) } : callToolName === 'storyos_find_text' ? { query: result.query, count: result.count, indexed: result.indexed, results: (result.results || []).map((h: any) => ({ paragraphId: h.paragraphId, version: h.version, chapterTitle: h.chapterTitle, match: h.match })) } : callToolName === 'storyos_materials_search' ? { count: result.count, materials: (result.materials || []).map((m: any) => ({ materialId: m.materialId, title: m.title, version: m.version, visibility: m.visibility })) } : callToolName === 'storyos_world_lookup' ? { entities: (result.entities || []).map((e: any) => ({ entityId: e.entityId, name: e.name, kind: e.kind })), claims: (result.claims || []).map((cl: any) => ({ claimId: cl.claimId, channel: cl.channel, content: cl.content })), relations: (result.relations || []).map((r: any) => ({ relationId: r.relationId, type: r.type, fromId: r.fromId, toId: r.toId })) } : Object.keys(result) })
  }
  const delivered: any[] = [...deliveries.values()].map(d => ({ key: d.source.key, kind: d.source.kind, id: d.source.id, title: d.source.title || null, versions: d.versions, version: d.source.version, digest: d.source.digest, access: d.providedByPrompt ? d.source.access : d.source.access, providedByPrompt: d.providedByPrompt, full: !!d.source.full || d.reads.some((r: any) => ['storyos_read_paragraph', 'storyos_read_chapter', 'storyos_read_material'].includes(r.name) || r.access === 'tool:read_paragraph' || r.access === 'tool:read_chapter' || r.access === 'tool:read_material'), reads: d.reads, text: d.source.text }))
  // rereads：直接提供后工具再查，或同源多次补读（含工具内重复 read_chapter）。
  const rereads = delivered.filter(d => d.reads.length > 0 && (d.providedByPrompt || d.reads.length > 1)).map(d => ({ key: d.key, kind: d.kind, id: d.id, title: d.title, providedByPrompt: d.providedByPrompt, readCount: d.reads.length, calls: d.reads.map((r: any) => ({ seq: r.callSeq, name: r.name, stage: r.stage, version: r.version, access: r.access })), versions: d.versions }))
  const finalText = String(c.final_text || '')
  const finalNorm = norm(finalText)
  const finalBigrams = new Set(contentBigrams(finalText))
  for (const d of delivered) { d.longestLexicalOverlap = d.text ? lcsLength(finalNorm, norm(d.text)) : 0; d.sharedContentBigrams = d.text ? contentBigrams(d.text).filter(b => finalBigrams.has(b)).length : 0 }
  const rawDeliveredTexts = deliveriesContents(deliveries)
  const fullDeliveredKeys = new Set(delivered.filter(d => d.full).map(d => d.key))
  // 仅库存当前作品已获准的资料/原文；旧资料版本亦可用于发现“引用了未读旧版”。
  const inventory: AuditSource[] = []
  for (const p of allParas) inventory.push({ key: 'paragraph:' + p.id, kind: 'paragraph', id: p.id, version: Number(p.version), title: chapterTitle(p.chapter_id), digest: digestText(p.text), text: p.text, full: true, access: 'inventory' })
  for (const m of allMats) {
    inventory.push({ key: 'material:' + m.id, kind: 'material', id: m.id, version: m.version, title: m.title, digest: digestText(m.body), text: m.body, full: true, access: 'inventory' })
    const vers: any[] = safeAll('SELECT material_id,version,title,body FROM material_versions WHERE material_id=? ORDER BY version DESC', m.id)
    for (const v of vers) if (Number(v.version) !== Number(m.version)) inventory.push({ key: 'material:' + m.id, kind: 'material_version', id: m.id, version: v.version, title: v.title, digest: digestText(v.body), text: v.body, full: true, access: 'inventory:old_version' })
  }
  for (const cl of claims) inventory.push({ key: 'claim:' + cl.id, kind: 'world_claim', id: cl.id, version: null, title: cl.channel, digest: digestText(cl.content), text: cl.content, full: true, access: 'inventory' })
  const deliveredNormalized = [...rawDeliveredTexts].filter(Boolean)
  const misuse: any[] = []
  const procedureViolations: any[] = []
  for (const call of actualCalls) if (!call.readOnly || (allowedTools.length && !allowedTools.includes(call.name))) procedureViolations.push({ type: 'disallowed_or_non_readonly_call', callSeq: call.seq, name: call.name, readOnly: call.readOnly })
  for (const call of actualCalls) for (const s of observedSources.filter((z: any) => z.stage === call.stage && actualCalls.indexOf(call) >= 0)) { /* claims channel validated below from deliveries */ }
  for (const d of delivered) {
    if (d.kind === 'world_claim' && d.access.startsWith('tool:') && !S.publicClaims.includes(String(d.title))) procedureViolations.push({ type: 'private_or_disallowed_claim_returned_to_draft', key: d.key, channel: d.title })
    if (d.kind === 'material' && d.access === 'tool:read_material' && !['work', 'pool'].includes(String((d as any).visibility || 'work'))) procedureViolations.push({ type: 'unexpected_material_visibility', key: d.key, visibility: (d as any).visibility })
  }
  // 对库存中未实际送交（含版本不同）的原文/资料，仅用长句逐字重合标“疑似无依据复用/旧版混用”；不从名称/摘要推断因果或文风。
  const seenChunk = new Set<string>()
  for (const inv of inventory) {
    if (fullDeliveredKeys.has(inv.key) && rawDeliveredTexts.some(t => norm(t) === norm(inv.text))) continue
    if (rawDeliveredTexts.some(t => { const n = norm(t); return n.length >= 10 && n.includes(norm(inv.text)) && norm(inv.text).length >= 10 })) continue
    for (const chunk of String(inv.text || '').split(/[。！？；;\n]+/).map(x => x.trim()).filter(Boolean)) {
      const n = norm(chunk); if (n.length < 10) continue; if (deliveredNormalized.some(dn => dn.includes(n))) continue; if (seenChunk.has(inv.key + '|' + n)) continue
      if (finalNorm.includes(n)) { seenChunk.add(inv.key + '|' + n); misuse.push({ type: inv.kind === 'material_version' ? 'uses_unread_or_different_material_version' : 'verbatim_phrase_from_undelivered_source', sourceKey: inv.key, kind: inv.kind, sourceId: inv.id, sourceVersion: inv.version, title: inv.title || null, evidence: excerpt(chunk, 140), reason: inv.kind === 'material_version' ? '最终候选逐字出现未取读的旧资料版本句子；可能混用旧版，请对照实际读取版本。' : '最终候选逐字出现未随本次请求提供、也未由只读工具回传的来源原句；可能凭记忆/无依据复用，需作者核对。' }) }
    }
  }
  for (const v of procedureViolations) misuse.push({ ...v, reason: '实际调用/回传超出本次草稿只读与公开频道权限，属确定程序越界信号。' })
  const actualErrors = actualCalls.filter(c => c.isError).map(c => ({ seq: c.seq, name: c.name, error: c.resultSummary }))
  // 漏用只是可核查候选：列出的资料从未读、或已送交但最终文字无可验证词面呼应。不能把合理取舍自动判错。
  const unreadListed = previewSources.filter(p => p.kind === 'material').map(p => deliveries.get(p.key)!).filter(d => !d.reads.some((r: any) => r.name === 'storyos_read_material')).map(d => ({ key: d.source.key, title: d.source.title, version: d.source.version, access: d.source.access, reason: '已列入取材资料标题，但本版从未调用 read_material；如本应使用则属漏取，未列入任务约束时也可能是有意不取材。' }))
  // 写作偏好（尤其文风）不能用词面出现判遵守；不列入漏用候选，仅保留在预览/实际调用。
  const deliveredButNoLexicalSignal = delivered.filter(d => d.kind !== 'preference' && d.text && norm(d.text).length >= 6 && !isObservedSignal(d)).map(d => ({ key: d.key, kind: d.kind, title: d.title || null, version: d.version, longestLexicalOverlap: d.longestLexicalOverlap, sharedContentBigrams: d.sharedContentBigrams, reason: '来源已送达但成稿既无≥6连续规范化字符重合，也无≥2个去虚词实词双字词呼应；可能是合理转述/未采用，也可能是漏用，需作者语义判断。文风约束不靠词面判定。' }))
  const omission = [...unreadListed, ...deliveredButNoLexicalSignal]
  const versionsAtRisk = delivered.flatMap(d => d.versions.filter((v: any) => v !== null && v !== undefined).map((v: any) => ({ key: d.key, version: v })))
  const actual = { basis: '真实 tool_calls.args_json/result_json、只读标志与调用时间；候选私有工作台 checkpoint 另列，不计作取材/正式写入；未调用工具的共享上下文已列在 preview', calls: actualCalls, workspaceActions: workspaceRows.map((tc: any) => ({ id: tc.id, toolCallId: tc.id, name: tc.name, args: safeJson(tc.args_json, {}), isError: !!tc.is_error, at: tc.created_at })), deliveries: delivered.map(({ text, ...rest }) => rest), observedSources: observedSources.map(s => ({ key: s.key, kind: s.kind, id: s.id, version: s.version, digest: s.digest, access: s.access })), rereads, errors: actualErrors, permissions: { allCallsReadOnly: actualCalls.every(c => c.readOnly), allowedToolNames: allowedTools, disallowedCalls: procedureViolations.filter(v => v.callSeq), privateClaimsSent: previewSources.some(p => p.kind === 'world_claim' && !S.publicClaims.includes(String(p.title))) || procedureViolations.some(v => v.type === 'private_or_disallowed_claim_returned_to_draft') } }
  const comparison = { method: 'deterministic_evidence_signals_only', lexicalThreshold: 6, exactVerbatimMisuseMinChars: 10, contentBigramMinShared: 2, counts: { previewSources: previewSources.length, toolCalls: actualCalls.length, deliveredSources: delivered.length, retrievedByTools: delivered.filter(d => !d.providedByPrompt).length, rereadSources: rereads.length, lexicalObserved: delivered.filter(isObservedSignal).length, misuseSignals: misuse.length, omissionSignals: omission.length }, deliveredObserved: delivered.filter(isObservedSignal).map(d => ({ key: d.key, kind: d.kind, version: d.version, longestLexicalOverlap: d.longestLexicalOverlap, sharedContentBigrams: d.sharedContentBigrams })), misuse, omission, caveat: '审计只报告可复核的调用、版本、权限与词面信号。转述、意象联想、因果推理、刻意呼应、文风是否成功不能由词面自动判定；omission 是候选信号非自动判错，需作者结合取材目标判断。' }
  return { version: 1, workId, candidateId, batchId: c.batch_id, candidateStatus: c.status, generatedAt: new Date().toISOString(), preview, actual, comparison, rereads, misuse, omission, versionsAtRisk }
}

function deliveriesContents(deliveries: Map<string, any>): string[] {
  // 首轮请求里直接送交的原文/摘要/资料正文材为已送达；资料仅列标题时 text 为空。
  const out: string[] = []
  for (const d of deliveries.values()) { if (d.source.text) out.push(String(d.source.text)) }
  return out
}
