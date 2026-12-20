import { safeJson, sha256 } from '../domain/text.ts'
import { revokedSourceIndex, messageSourceRestricted, sanitizeMessageForModel, type RevokedSourceIndex } from './source-policy.ts'

/**
 * R49 统一模型可见投影：区分“作者本机能看”与“当前模型可见”。
 * 任何派生内容（候选、分析、审读、归档、试改、旧对话）在进入模型请求或工具回传前，必须按同一来源门禁判断：
 *  - 来源是受限对话附件：当前运行上下文必须仍是同一实际接收方、同一授权代次、bindingAccessState 仍 ok，
 *    且当前这次发送重新获准了同一批附件；
 *  - 来源是后来撤回/过期/暂停的跨书共享或借用：整条不可再进模型；
 *  - 没有来源限制的本书正式内容/作者显式当次提供的文字不受影响。
 */

export interface MaterialOrigin {
  restricted: true
  source: string
  /** 缺省视为对话附件（旧记录）；carried_excerpts 表示仅来自作者本轮明确带入的选段。两者可同时存在。 */
  originKind?: 'dialogue_materials' | 'carried_excerpts'
  receiverId: string | null
  receiverConfirmed: boolean
  receiverGeneration: number | null
  attachmentIds: string[]
  binding: any | null
  materialKinds?: string[]
  /** 仅当本次委托使用了作者明确带入的选段时存在。按选段内容摘要重新核对，不从正文措辞推断。 */
  carriedExcerpts?: Array<{ sha256: string; sourceMessageId?: string | null }>
}

export const MATERIAL_WITHHELD_NOTICE = '这一内容由当时获准的受限材料派生；当前消息没有重新获准同一批材料，或接收方/授权代次已变化。旧内容只保留在本机界面与作者本地记录，不把其中的材料派生文字交给当前模型。'
export const SOURCE_REVOKED_NOTICE = '这份旧内容基于后来已撤回、过期或暂停的跨书共享或借用来源；当前不再获准，整条对模型隐藏。作者仍可在本机回看原文与历史。'
export const CANDIDATE_MATERIAL_WITHHELD_MESSAGE = '这一版写稿时使用了对话附件；当前消息没有重新获准同一批材料，或接收方/授权代次已变化。旧候选只保留在本机界面，不把其中的材料派生文字交给当前模型。'
export const CARRIED_WITHHELD_NOTICE = '这一内容由当时明确带入的受限选段派生；当前消息没有在同一接收方、同一授权版本下重新带入该选段，或接收方已变化。旧内容只保留在本机界面与作者本地记录，不把其中的受限派生文字交给当前模型。'
export const CARRIED_WITHHELD_CONTENT = '〔此前的助手回复由当时明确带入的受限选段派生；当前未在同一接收方、同一授权版本下重新带入该选段，或接收方已变化，原回复只保留在本机历史，不随请求发送。〕'

export function materialOriginFromFrozen(frozen: any, source = 'dialogue_materials'): MaterialOrigin | null {
  if (!frozen || typeof frozen !== 'object') return null
  const mats: any[] = Array.isArray(frozen.materials) ? frozen.materials : []
  const binding = frozen.readback?.binding || null
  const ids = [...new Set<string>([...mats.map((m: any) => String(m?.attachmentId || '')).filter(Boolean), ...(Array.isArray(binding?.attachmentIds) ? binding.attachmentIds.map(String) : []), ...(Array.isArray(binding?.pins) ? binding.pins.map((p: any) => String(p?.attachmentId || '')).filter(Boolean) : [])])]
  if (!mats.length && !(Array.isArray(binding?.pins) && binding.pins.length) && !(Array.isArray(binding?.attachmentIds) && binding.attachmentIds.length)) return null
  const rec = frozen.receiver || {}
  return {
    restricted: true,
    source,
    originKind: 'dialogue_materials',
    receiverId: rec.confirmed && rec.id ? String(rec.id) : null,
    receiverConfirmed: rec.confirmed === true && !!rec.id,
    receiverGeneration: binding?.receiverGeneration !== undefined && binding?.receiverGeneration !== null ? Number(binding.receiverGeneration) : null,
    attachmentIds: ids,
    binding: binding || null,
    materialKinds: mats.map((m: any) => String(m?.kind || '')),
  }
}

/** 仅从作者本轮冻结的 carriedExcerpts 取来源；接收方/代次取每段冻结的 sourceReceiver（或当轮 receiver）。缺失代次一律不能重新获准。 */
export function carriedOriginFromList(raw: any, source = 'carried_excerpts'): MaterialOrigin | null {
  if (!Array.isArray(raw) || !raw.length) return null
  const entries: Array<{ sha256: string; sourceMessageId?: string | null }> = []
  let receiverId: string | null = null; let receiverConfirmed = true; let generation: number | null = null; let consistent = true
  for (const c of raw) {
    const hash = typeof c?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(c.sha256) ? c.sha256.toLowerCase() : (typeof c?.text === 'string' && c.text ? sha256(c.text) : '')
    if (!hash) { consistent = false; continue }
    entries.push({ sha256: hash, sourceMessageId: c?.sourceMessageId ? String(c.sourceMessageId) : null })
    const sr = c?.sourceReceiver && typeof c.sourceReceiver === 'object' ? c.sourceReceiver : null
    const rec = sr || (c?.receiver && typeof c.receiver === 'object' ? c.receiver : null)
    const id = rec && typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null
    const confirmed = !!(rec && rec.confirmed === true && id)
    const genRaw = sr ? sr.generation : (c?.receiverGeneration ?? c?.generation ?? null)
    const gen = genRaw !== null && genRaw !== undefined && Number.isFinite(Number(genRaw)) && Number(genRaw) >= 1 ? Math.floor(Number(genRaw)) : null
    if (!confirmed || gen === null) { receiverConfirmed = false; consistent = false }
    if (receiverId === null) receiverId = id; else if (id !== receiverId) consistent = false
    if (generation === null) generation = gen; else if (gen !== generation) consistent = false
  }
  if (!entries.length || !consistent || !receiverConfirmed || !receiverId || generation === null) {
    // 来源存在但绑定不完整/不一致：保留受限标记但绝不视为可重新获准。
    return { restricted: true, source, originKind: 'carried_excerpts', receiverId: receiverConfirmed ? receiverId : null, receiverConfirmed: receiverConfirmed && consistent && !!receiverId && generation !== null, receiverGeneration: generation, attachmentIds: [], binding: null, materialKinds: ['carried_excerpt'], carriedExcerpts: entries }
  }
  return { restricted: true, source, originKind: 'carried_excerpts', receiverId, receiverConfirmed: true, receiverGeneration: generation, attachmentIds: [], binding: null, materialKinds: ['carried_excerpt'], carriedExcerpts: entries }
}

export function carriedOriginFromReferences(refs: any): MaterialOrigin | null { return carriedOriginFromList(refs?.carriedExcerpts) }
export function carriedOriginFromContext(ctx: any): MaterialOrigin | null { return carriedOriginFromList(ctx?.carriedExcerpts) }

export function materialOriginFromContext(ctx: any): MaterialOrigin | null {
  const material = materialOriginFromFrozen(ctx?.dialogueMaterials, 'dialogue_materials')
  const carried = carriedOriginFromContext(ctx)
  if (material && carried) return { ...material, carriedExcerpts: carried.carriedExcerpts }
  return material || carried
}

/** 从候选所在批次的 authorReferences.dialogueMaterials 取来源；不依赖候选正文或短句。 */
export function candidateMaterialOrigin(store: any, candidateOrId: any): MaterialOrigin | null {
  try {
    const cand = typeof candidateOrId === 'string' ? store.one('SELECT id,batch_id,meta_json FROM candidates WHERE id=?', candidateOrId) : candidateOrId
    if (!cand) return null
    // 允许来源元数据随候选记录持久化（R49）；批次上的冻结引用是主来源。
    const cmeta: any = safeJson(cand.meta_json, {}) || {}
    const batch: any = store.one('SELECT meta_json FROM batches WHERE id=?', cand.batch_id)
    const refs: any = (safeJson(batch?.meta_json, {}) as any)?.authorReferences
    const carried = carriedOriginFromReferences(refs)
    let origin: MaterialOrigin | null = null
    if (cmeta.materialOrigin && cmeta.materialOrigin.restricted === true) origin = cmeta.materialOrigin as MaterialOrigin
    else if (refs?.materialOrigin && refs.materialOrigin.restricted === true) origin = refs.materialOrigin as MaterialOrigin
    else if (refs?.dialogueMaterials) origin = materialOriginFromFrozen(refs.dialogueMaterials)
    if (origin) return carried && !(Array.isArray(origin.carriedExcerpts) && origin.carriedExcerpts.length) ? { ...origin, carriedExcerpts: carried.carriedExcerpts } : origin
    return carried
  } catch { /* 旧库或缺少批次时按不可确认处理 */ }
  return null
}

export function candidateSourceRestricted(store: any, candidateId: string, index?: RevokedSourceIndex | null): boolean {
  if (!candidateId) return false
  try { const idx = index || revokedSourceIndex(store, null); return idx.restrictedCandidateIds.has(String(candidateId)) } catch { return false }
}

function originHasCarried(origin: MaterialOrigin): boolean { return origin.originKind === 'carried_excerpts' || Array.isArray(origin.carriedExcerpts) }
function originHasMaterial(origin: MaterialOrigin): boolean { return origin.originKind !== 'carried_excerpts' || !!origin.binding || (Array.isArray(origin.attachmentIds) && origin.attachmentIds.length > 0) }
function withheldNotice(origin: MaterialOrigin | null | undefined): string { return origin && origin.originKind === 'carried_excerpts' ? CARRIED_WITHHELD_NOTICE : MATERIAL_WITHHELD_NOTICE }

/** 本次运行上下文是否重新明确带入了这条派生内容所依据的全部选段（按来源记录的 sha256，不按措辞猜测）。 */
function currentCarriedHashes(ctx: any): Set<string> {
  const out = new Set<string>()
  for (const c of Array.isArray(ctx?.carriedExcerpts) ? ctx.carriedExcerpts : []) {
    const h = typeof c?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(c.sha256) ? c.sha256.toLowerCase() : (typeof c?.text === 'string' && c.text ? sha256(c.text) : '')
    if (h) out.add(h)
  }
  return out
}

/** 来源是否在当前这次运行上下文中重新获准。必须 fail-closed：缺少绑定/接收方/代次/附件集合或带入选段任一不满足都不可见。 */
export function materialOriginAccess(dm: any, origin: MaterialOrigin | null | undefined, ctx: any): { ok: boolean; reason: string } {
  if (!origin || origin.restricted !== true) return { ok: true, reason: 'unrestricted' }
  if (!dm) return { ok: false, reason: 'no_material_service' }
  const now = ctx?.dialogueMaterials
  const nowReceiver = now?.receiver || ctx?.deliveryReceiver
  if (origin.receiverConfirmed !== true || !origin.receiverId) return { ok: false, reason: 'origin_receiver_unconfirmed' }
  if (!(nowReceiver?.confirmed === true && nowReceiver?.id && String(nowReceiver.id) === String(origin.receiverId))) return { ok: false, reason: 'receiver_changed' }
  let liveGeneration: number | null = null
  try { if (typeof dm.receiverGeneration === 'function') liveGeneration = Number(dm.receiverGeneration()) } catch { liveGeneration = null }
  const frozenGen = origin.receiverGeneration ?? (origin.binding?.receiverGeneration !== undefined && origin.binding?.receiverGeneration !== null ? Number(origin.binding.receiverGeneration) : null)
  if (frozenGen === null || liveGeneration === null || frozenGen !== liveGeneration) return { ok: false, reason: 'generation_changed' }
  const hasMaterial = originHasMaterial(origin)
  if (hasMaterial) {
    if (!origin.binding) return { ok: false, reason: 'missing_binding' }
    try { if (typeof dm.bindingAccessState === 'function') { const st = dm.bindingAccessState(origin.binding); if (!st?.ok) return { ok: false, reason: String(st?.reason || 'access_revoked') } } else return { ok: false, reason: 'binding_check_unavailable' } } catch { return { ok: false, reason: 'binding_check_failed' } }
    const nowIds = new Set<string>((Array.isArray(now?.materials) ? now.materials : []).map((m: any) => String(m?.attachmentId || '')).filter(Boolean))
    if (!origin.attachmentIds.length) return { ok: false, reason: 'missing_material_ids' }
    if (!origin.attachmentIds.every(id => nowIds.has(String(id)))) return { ok: false, reason: 'materials_not_reauthorized' }
  }
  if (originHasCarried(origin)) {
    const required = Array.isArray(origin.carriedExcerpts) ? origin.carriedExcerpts.filter((x: any) => x && typeof x.sha256 === 'string' && x.sha256) : []
    if (!required.length) return { ok: false, reason: 'origin_carried_unrecorded' }
    const current = currentCarriedHashes(ctx)
    if (!current.size) return { ok: false, reason: 'carried_excerpts_not_reauthorized' }
    if (!required.every((x: any) => current.has(String(x.sha256).toLowerCase()))) return { ok: false, reason: 'carried_excerpts_not_reauthorized' }
  }
  return { ok: true, reason: originHasCarried(origin) ? 'reauthorized_same_receiver_with_selection' : 'reauthorized_same_receiver' }
}

/**
 * 审读等非 sendChat 运行时的统一门禁：若调用方带来本轮冻结上下文则按上述集合核对；
 * 否则只允许“仍是同一实际接收方、同一授权代次、bindingAccessState 仍 ok、且附件访问未被撤销”的当前运行；不同接收方/撤销一律拒绝。
 */
export function materialOriginAccessForRuntime(dm: any, origin: MaterialOrigin | null | undefined, runtimeContext: any, currentReceiver: any): { ok: boolean; reason: string } {
  if (!origin || origin.restricted !== true) return { ok: true, reason: 'unrestricted' }
  if (runtimeContext?.dialogueMaterials) return materialOriginAccess(dm, origin, runtimeContext)
  if (!dm) return { ok: false, reason: 'no_material_service' }
  if (origin.receiverConfirmed !== true || !origin.receiverId) return { ok: false, reason: 'origin_receiver_unconfirmed' }
  if (!(currentReceiver?.confirmed === true && currentReceiver?.id && String(currentReceiver.id) === String(origin.receiverId))) return { ok: false, reason: 'receiver_changed' }
  let liveGeneration: number | null = null
  try { if (typeof dm.receiverGeneration === 'function') liveGeneration = Number(dm.receiverGeneration()) } catch { liveGeneration = null }
  const bindingGen = origin.binding?.receiverGeneration !== undefined && origin.binding?.receiverGeneration !== null ? Number(origin.binding.receiverGeneration) : origin.receiverGeneration
  if (bindingGen === null || bindingGen === undefined || liveGeneration === null || Number(bindingGen) !== liveGeneration) return { ok: false, reason: 'generation_changed' }
  if (origin.originKind === 'carried_excerpts' && !originHasMaterial(origin)) {
    if (!Array.isArray(origin.carriedExcerpts) || !origin.carriedExcerpts.length) return { ok: false, reason: 'origin_carried_unrecorded' }
    // 作者在同一实际接收方、同一授权版本内的明确操作仍可使用它的结果；切换或无法确认后不会自动恢复。
    return { ok: true, reason: 'same_receiver_carried_origin' }
  }
  if (!origin.binding) return { ok: false, reason: 'missing_binding' }
  try { if (typeof dm.bindingAccessState === 'function') { const st = dm.bindingAccessState(origin.binding); if (!st?.ok) return { ok: false, reason: String(st?.reason || 'access_revoked') } } else return { ok: false, reason: 'binding_check_unavailable' } } catch { return { ok: false, reason: 'binding_check_failed' } }
  // 作者在同接收方仍可手动重选/继续使用；这里只核“访问未被撤销/移除/忽略，且未切换接收方或代次”。
  return { ok: true, reason: originHasCarried(origin) ? 'same_receiver_not_revoked_with_carried_origin' : 'same_receiver_not_revoked' }
}

export interface CandidateGateResult { ok: boolean; reason: string; notice?: string }
export function candidateModelGate(store: any, dm: any, candidate: any, ctx?: any, opts: { runtimeReceiver?: any; requireCurrentMaterials?: boolean } = {}): CandidateGateResult {
  if (!candidate) return { ok: false, reason: 'missing', notice: '找不到该候选。' }
  const index = revokedSourceIndex(store, candidate.work_id || null)
  if (index.restrictedCandidateIds.has(String(candidate.id))) return { ok: false, reason: 'revoked_shared_source', notice: SOURCE_REVOKED_NOTICE }
  const origin = candidateMaterialOrigin(store, candidate)
  if (!origin) return { ok: true, reason: 'unrestricted' }
  const notice = withheldNotice(origin)
  if (ctx?.dialogueMaterials && opts.requireCurrentMaterials !== false) { const acc = materialOriginAccess(dm, origin, ctx); return acc.ok ? { ok: true, reason: acc.reason } : { ok: false, reason: acc.reason, notice } }
  const acc = materialOriginAccessForRuntime(dm, origin, null, opts.runtimeReceiver)
  return acc.ok ? { ok: true, reason: acc.reason } : { ok: false, reason: acc.reason, notice }
}

/** 分析记录来源：写入时标在 base_json.materialOrigin；旧记录按 candidate_id 回溯候选/批次。 */
export function analysisMaterialOrigin(store: any, analysis: any): MaterialOrigin | null {
  if (!analysis) return null
  try {
    const base: any = analysis.base && typeof analysis.base === 'object' ? analysis.base : safeJson(analysis.base_json, {}) || {}
    if (base?.materialOrigin?.restricted === true) return base.materialOrigin as MaterialOrigin
    const result: any = analysis.result && typeof analysis.result === 'object' ? analysis.result : safeJson(analysis.result_json, null) || {}
    if (result?.materialOrigin?.restricted === true) return result.materialOrigin as MaterialOrigin
    const candidateId = analysis.candidateId || analysis.candidate_id || (analysis.targetKind === 'candidate' ? analysis.targetId : null) || (analysis.kind === 'formal_changes' ? analysis.targetId : null)
    if (candidateId) { const cand = store.one('SELECT id,batch_id,meta_json,work_id FROM candidates WHERE id=?', String(candidateId)); if (cand) { const o = candidateMaterialOrigin(store, cand); if (o) return o } }
    if (base?.candidateId) { const cand = store.one('SELECT id,batch_id,meta_json,work_id FROM candidates WHERE id=?', String(base.candidateId)); if (cand) { const o = candidateMaterialOrigin(store, cand); if (o) return o } }
  } catch { /* 旧库缺少字段时视为无来源标记 */ }
  return null
}

export function analysisModelGate(store: any, dm: any, analysis: any, ctx?: any, index?: RevokedSourceIndex | null): { ok: boolean; reason: string; origin?: MaterialOrigin | null; notice?: string } {
  if (!analysis) return { ok: false, reason: 'missing', notice: '找不到该分析记录。' }
  const workId = analysis.workId || analysis.work_id || null
  const idx = index || revokedSourceIndex(store, workId)
  const id = String(analysis.id || analysis.analysisId || '')
  if ((id && idx.restrictedAnalysisIds.has(id)) || (analysis.candidateId && idx.restrictedCandidateIds.has(String(analysis.candidateId)))) return { ok: false, reason: 'revoked_shared_source', notice: SOURCE_REVOKED_NOTICE }
  const base: any = analysis.base || safeJson(analysis.base_json, {}) || {}
  if (base?.sourceRestricted === true) return { ok: false, reason: 'revoked_shared_source', notice: SOURCE_REVOKED_NOTICE }
  const origin = analysisMaterialOrigin(store, analysis)
  if (!origin) return { ok: true, reason: 'unrestricted', origin: null }
  if (ctx?.dialogueMaterials) { const acc = materialOriginAccess(dm, origin, ctx); return acc.ok ? { ok: true, reason: acc.reason, origin } : { ok: false, reason: acc.reason, origin, notice: withheldNotice(origin) } }
  return { ok: false, reason: 'no_current_material_authorization', origin, notice: withheldNotice(origin) }
}

/** 模型可见的分析记录投影：不可读时只留中性占位，不含正文、摘要、引文、候选内容或错误详情。 */
export function projectAnalysisForModel(store: any, dm: any, analysis: any, ctx?: any, index?: RevokedSourceIndex | null): any {
  if (!analysis) return analysis
  const workId = analysis.workId || analysis.work_id || null
  const gate = analysisModelGate(store, dm, analysis, ctx, index || revokedSourceIndex(store, workId))
  if (gate.ok) return analysis
  return {
    id: analysis.id, analysisId: analysis.id || analysis.analysisId, workId, kind: analysis.kind || null, targetKind: analysis.targetKind || analysis.target_kind || null,
    status: analysis.status || null, restricted: true, withheld: true, readableByModel: false, nature: 'withheld_restricted_origin',
    createdAt: analysis.createdAt || analysis.created_at || null,
    notice: gate.reason === 'revoked_shared_source' ? SOURCE_REVOKED_NOTICE : (gate.origin?.originKind === 'carried_excerpts' ? CARRIED_WITHHELD_NOTICE : '这份旧分析由当时获准的受限材料派生；当前消息没有重新获准同一批材料或其接收方/授权代次已变化。旧分析只保留在本机界面，不向当前模型提供正文、摘要、引文或结论。'),
  }
}

/**
 * 一条助手回复若由当时明确带入的选段生成，就从服务端 meta（旧记录回退到它回复的那条用户消息冻结的 carriedExcerpts）
 * 还原受限来源。只看来源记录与内容摘要，不检测任何标记词或措辞。
 */
export function messageCarriedOrigin(store: any, row: any, metaArg?: any): MaterialOrigin | null {
  if (!row || row.role !== 'assistant') return null
  const meta: any = metaArg || (row.meta_json !== undefined ? (safeJson(row.meta_json, {}) || {}) : (row.meta || {}))
  const hasOrigins = Array.isArray(meta.carriedExcerptOrigins) && meta.carriedExcerptOrigins.length > 0
  const flagged = meta.carriedExcerptDerived === true || hasOrigins || (Array.isArray(meta.carriedExcerptSourceIds) && meta.carriedExcerptSourceIds.length > 0)
  if (!flagged) return null
  let raw: any[] | null = hasOrigins ? meta.carriedExcerptOrigins : null
  if (!raw) {
    // 旧版本只给助手 meta 写了来源消息 ID；同轮用户消息的 context/meta 已有冻结的精确选段与 sha256。
    try {
      const uid = meta.replyTo ? String(meta.replyTo) : ''
      const u = uid ? store.one('SELECT id,conversation_id,context_json,meta_json FROM messages WHERE id=?', uid) : null
      if (u && (row.conversation_id === undefined || row.conversation_id === null || u.conversation_id === row.conversation_id)) {
        const uctx: any = safeJson(u.context_json, {}) || {}; const umeta: any = safeJson(u.meta_json, {}) || {}
        const list: any[] = Array.isArray(uctx.carriedExcerpts) && uctx.carriedExcerpts.length ? uctx.carriedExcerpts : (Array.isArray(umeta.carriedExcerpts) ? umeta.carriedExcerpts : [])
        if (list.length) raw = list.map((c: any) => ({ sha256: c?.sha256, sourceMessageId: c?.sourceMessageId ? String(c.sourceMessageId) : null }))
      }
    } catch { raw = null }
  }
  const entries: Array<{ sha256: string; sourceMessageId?: string | null }> = []
  for (const c of Array.isArray(raw) ? raw : []) {
    const hash = typeof c?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(c.sha256) ? c.sha256.toLowerCase() : ''
    if (hash) entries.push({ sha256: hash, sourceMessageId: c?.sourceMessageId ? String(c.sourceMessageId) : null })
  }
  const id = typeof meta.receiverId === 'string' && meta.receiverId.trim() ? meta.receiverId.trim() : null
  const confirmed = meta.receiverConfirmed === true && !!id
  const genRaw = meta.receiverGeneration
  const gen = genRaw !== null && genRaw !== undefined && Number.isFinite(Number(genRaw)) && Number(genRaw) >= 1 ? Math.floor(Number(genRaw)) : null
  // 标记存在但缺少可靠摘要或收件绑定时仍返回受限来源（空列表/未确认），下面一律不能重新获准。
  return { restricted: true, source: 'carried_excerpts', originKind: 'carried_excerpts', receiverId: confirmed ? id : null, receiverConfirmed: confirmed, receiverGeneration: gen, attachmentIds: [], binding: null, materialKinds: ['carried_excerpt'], carriedExcerpts: entries }
}

/** 本轮是否在同一接收方、同一授权版本下再次明确带入了产出该回复所需的全部选段。 */
export function messageCarriedReauthorized(dm: any, meta: any, origin: MaterialOrigin, ctx: any): boolean {
  if (!origin || origin.originKind !== 'carried_excerpts' || origin.receiverConfirmed !== true || !origin.receiverId) return false
  const now = ctx?.dialogueMaterials; const nowReceiver = now?.receiver || ctx?.deliveryReceiver
  if (!(nowReceiver?.confirmed === true && nowReceiver?.id && String(nowReceiver.id) === String(origin.receiverId))) return false
  let liveGen: number | null = null
  try { if (dm && typeof dm.receiverGeneration === 'function') { const n = Number(dm.receiverGeneration()); if (Number.isFinite(n) && n >= 1) liveGen = n } } catch { liveGen = null }
  if (liveGen === null) {
    const raw = ctx?.deliveryReceiver?.generation ?? now?.readback?.binding?.receiverGeneration ?? null
    const n = Number(raw); if (raw !== null && raw !== undefined && Number.isFinite(n) && n >= 1) liveGen = n
  }
  if (liveGen === null || origin.receiverGeneration === null || Number(origin.receiverGeneration) !== liveGen) return false
  const required = Array.isArray(origin.carriedExcerpts) ? origin.carriedExcerpts.filter((x: any) => x && typeof x.sha256 === 'string' && x.sha256) : []
  if (!required.length) return false
  const current = currentCarriedHashes(ctx)
  if (!current.size) return false
  return required.every((x: any) => current.has(String(x.sha256).toLowerCase()))
}

/** 模型可见的消息投影：材料来源 + 撤回来源 + 带入选段来源 + 旧版未标记回复统一判断。 */
export function projectMessageForModel(store: any, dm: any, workId: string | null, row: any, ctx: any, opts: { index?: RevokedSourceIndex | null; cache?: any } = {}): { content: string; withheld: boolean; reasons: string[]; notice?: string; sanitized: any } {
  const meta: any = row.meta_json !== undefined ? (safeJson(row.meta_json, {}) || {}) : (row.meta || {})
  let index = opts.index
  if (!index) { try { index = revokedSourceIndex(store, workId) } catch { index = null } }
  const sanitized = sanitizeMessageForModel(store, workId, row, opts.cache ? { ...opts.cache, sourceIndex: opts.cache.sourceIndex || index || undefined } : undefined)
  let content = String(sanitized.content || '')
  const reasons: string[] = []
  if (row.role === 'assistant') {
    if (sanitized.redactedSourceRestriction || sanitized.redactedRevocation || messageSourceRestricted(store, row, index)) { reasons.push('revoked_source'); return { content, withheld: true, reasons, notice: SOURCE_REVOKED_NOTICE, sanitized } }
    if (meta.promotedMaterialWithheld === true) { reasons.push('promoted_material_origin'); return { content: '〔这条从旧讨论带入的助手回复由当时的受限材料派生；新会话没有在同接收方重新获准那批材料，整条只保留在本机历史，不提供给模型。〕', withheld: true, reasons, notice: MATERIAL_WITHHELD_NOTICE, sanitized } }
    if (sanitized.redactedEphemeral) { reasons.push('ephemeral_or_promoted_source'); return { content, withheld: true, reasons, notice: '这条历史助手回复涉及当时未长期保留的来源；当前不可用。', sanitized } }
    const isR48 = meta.r48Message === true
    let conversationHasAttachments = false
    if (!isR48) { try { conversationHasAttachments = !!store.one('SELECT 1 AS ok FROM dialogue_attachments WHERE conversation_id=? LIMIT 1', row.conversation_id) } catch {} }
    const ids: string[] = Array.isArray(meta.materialAttachmentIds) ? meta.materialAttachmentIds.map(String) : []
    const derived = isR48 && (meta.materialDerived === true || ids.length > 0)
    const legacyUnconfirmed = !isR48 && (conversationHasAttachments || meta.promotedLegacyWithAttachments === true)
    if (legacyUnconfirmed || (derived && !messageMaterialReauthorized(dm, row, meta, ctx, ids))) {
      reasons.push('dialogue_material_origin')
      return { content: '〔此前的助手回复涉及当时的材料；当前服务未重新获准这些材料或其接收方已变化，原回复只保留在本机历史，不随请求发送。〕', withheld: true, reasons, notice: MATERIAL_WITHHELD_NOTICE, sanitized }
    }
    const carriedOrigin = messageCarriedOrigin(store, row, meta)
    if (carriedOrigin && !messageCarriedReauthorized(dm, meta, carriedOrigin, ctx)) {
      reasons.push('carried_excerpt_origin')
      return { content: CARRIED_WITHHELD_CONTENT, withheld: true, reasons, notice: CARRIED_WITHHELD_NOTICE, sanitized }
    }
    return { content, withheld: false, reasons, sanitized }
  }
  if (row.role === 'user') {
    const auto = meta.autoGenerated === true
    if (auto) {
      const nowReceiver = ctx?.dialogueMaterials?.receiver || ctx?.deliveryReceiver
      const ids: string[] = Array.isArray(meta.materialAttachmentIds) ? meta.materialAttachmentIds.map(String) : []
      if (!messageAutoUserAuthorized(dm, row, meta, ctx, ids, nowReceiver)) { reasons.push('auto_generated_material_prompt'); return { content: '〔程序代拟的材料读取提示；当前未重新获准对应材料或接收方已变化。〕', withheld: true, reasons, sanitized } }
    }
    if (sanitized.redactedEphemeral) reasons.push('ephemeral_cross_work')
    return { content, withheld: false, reasons, sanitized }
  }
  return { content, withheld: false, reasons, sanitized }
}

function messageMaterialReauthorized(dm: any, row: any, meta: any, ctx: any, ids: string[]): boolean {
  if (!ids.length) return false
  const now = ctx?.dialogueMaterials
  const nowReceiver = now?.receiver || ctx?.deliveryReceiver
  if (!(nowReceiver?.confirmed && nowReceiver?.id && meta.receiverId && String(meta.receiverId) === String(nowReceiver.id))) return false
  const binding = now?.readback?.binding
  if (!binding) return false
  let liveGen: number | null = null
  try { liveGen = Number(dm?.receiverGeneration?.() || binding.receiverGeneration || 0) || null } catch { liveGen = binding.receiverGeneration !== undefined ? Number(binding.receiverGeneration) : null }
  const metaGen = meta.receiverGeneration !== undefined && meta.receiverGeneration !== null ? Number(meta.receiverGeneration) : null
  const bindingGen = binding.receiverGeneration !== undefined && binding.receiverGeneration !== null ? Number(binding.receiverGeneration) : liveGen
  if (metaGen !== null && bindingGen !== null && metaGen !== bindingGen) return false
  if (metaGen !== null && liveGen !== null && metaGen !== liveGen) return false
  if (dm && typeof dm.bindingAccessState === 'function') { try { if (!dm.bindingAccessState(binding)?.ok) return false } catch { return false } }
  const nowIds = new Set<string>((Array.isArray(now?.materials) ? now.materials : []).map((m: any) => String(m?.attachmentId || '')))
  return ids.every(id => nowIds.has(String(id)))
}

function messageAutoUserAuthorized(dm: any, row: any, meta: any, ctx: any, ids: string[], nowReceiver: any): boolean {
  if (!nowReceiver?.confirmed || !nowReceiver?.id || !meta.receiverId || String(meta.receiverId) !== String(nowReceiver.id)) return false
  if (!ids.length) return false
  const nowIds = new Set<string>((Array.isArray(ctx?.dialogueMaterials?.materials) ? ctx.dialogueMaterials.materials : []).map((m: any) => String(m?.attachmentId || '')))
  return ids.every(id => nowIds.has(id))
}

export { revokedSourceIndex, messageSourceRestricted }
