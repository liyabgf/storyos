import { safeJson } from '../domain/text.ts'

export interface RevokedSourceIndex {
  workId: string | null
  revokedMaterialIds: Set<string>
  revokedLicenseIds: Set<string>
  revokedMethodIds: Set<string>
  licenseIntervals: { from: string; to: string; licenseId: string; methodId: string }[]
  restrictedRunIds: Set<string>
  restrictedCandidateIds: Set<string>
  restrictedAnalysisIds: Set<string>
  hasRevokedSources: boolean
}

function emptySourceIndex(workId: string | null): RevokedSourceIndex {
  return { workId, revokedMaterialIds: new Set(), revokedLicenseIds: new Set(), revokedMethodIds: new Set(), licenseIntervals: [], restrictedRunIds: new Set(), restrictedCandidateIds: new Set(), restrictedAnalysisIds: new Set(), hasRevokedSources: false }
}

/**
 * R49：撤回/过期/暂停的跨书共享与借用来源，按实际使用证据定位旧助手回复、候选、分析与试改。
 * 只依据真实工具回执（storyos_read_material 等）、候选/分析/试改的创建时段与来源标记，不靠短句黑名单推断授权。
 * 返回的集合只用于模型可见投影；作者本机的历史、归档与本地 API 不受影响。
 */
export function revokedSourceIndex(store: any, workId: string | null): RevokedSourceIndex {
  const idx = emptySourceIndex(workId)
  if (!workId) return idx
  const now = new Date().toISOString()
  try {
    const shares: any[] = store.all("SELECT material_id,status,expires_at FROM material_shares WHERE target_work_id=? AND (status IN ('revoked','expired','consumed','restore_paused') OR (status='active' AND expires_at IS NOT NULL AND expires_at<=?))", workId, now)
    for (const s of shares) if (s.material_id) idx.revokedMaterialIds.add(String(s.material_id))
  } catch { /* 旧库没有共享表时不存在该来源 */ }
  try {
    const licenses: any[] = store.all("SELECT id,method_id,status,created_at,revoked_at FROM method_licenses WHERE target_work_id=? AND status IN ('revoked','restore_paused')", workId)
    for (const l of licenses) {
      const id = String(l.id || ''); const methodId = String(l.method_id || '')
      if (id) idx.revokedLicenseIds.add(id)
      if (methodId) idx.revokedMethodIds.add(methodId)
      // 借用许可有效期间，方法文本会被自动注入该书的对话与写稿上下文；这段时间内产生的旧助手输出无法逐个证明未借用，整段保守隐藏。
      idx.licenseIntervals.push({ from: String(l.created_at || ''), to: String(l.revoked_at || now), licenseId: id, methodId })
    }
  } catch { /* 旧库没有方法许可表时不存在该来源 */ }

  const inLicenseWindow = (createdAt: any): boolean => { const t = String(createdAt || ''); if (!t) return false; return idx.licenseIntervals.some(iv => iv.from && t >= iv.from && t <= iv.to) }

  // 候选侧证据：候选运行中的只读工具真实读过已撤回/过期的共享资料，或候选产生于已被撤回的借用许可有效时段。
  try {
    const readRows: any[] = store.all("SELECT run_id,candidate_id,args_json,result_json,name FROM tool_calls WHERE work_id=? AND is_error=0 AND name IN ('storyos_read_material','storyos_materials_search')", workId)
    for (const tc of readRows) {
      const args: any = safeJson(tc.args_json, {}) || {}; const res: any = safeJson(tc.result_json, {}) || {}
      const ids: string[] = []
      if (tc.name === 'storyos_read_material') { if (args.materialId) ids.push(String(args.materialId)); if (res.materialId) ids.push(String(res.materialId)) }
      if (tc.name === 'storyos_materials_search') { for (const m of Array.isArray(res.materials) ? res.materials : []) if (m?.materialId) ids.push(String(m.materialId)) }
      if (!ids.some(id => idx.revokedMaterialIds.has(id))) continue
      if (tc.run_id) idx.restrictedRunIds.add(String(tc.run_id))
      if (tc.candidate_id) idx.restrictedCandidateIds.add(String(tc.candidate_id))
    }
    const candRows: any[] = store.all('SELECT c.id,c.created_at FROM candidates c WHERE c.work_id=?', workId)
    for (const c of candRows) if (inLicenseWindow(c.created_at)) idx.restrictedCandidateIds.add(String(c.id))
  } catch { /* 无候选/工具表时按消息证据处理 */ }

  // 对话侧证据：助手消息所在运行真实读过已撤回资料，或调用过受限候选。
  try {
    const tcs: any[] = store.all("SELECT id,run_id,name,args_json,is_error FROM tool_calls WHERE name IN ('storyos_read_material','storyos_materials_search','storyos_read_candidate')")
    for (const tc of tcs) {
      if (!tc.run_id) continue
      const args: any = safeJson(tc.args_json, {}) || {}
      if (tc.name === 'storyos_read_candidate') { if (args.candidateId && idx.restrictedCandidateIds.has(String(args.candidateId))) idx.restrictedRunIds.add(String(tc.run_id)); continue }
      if (tc.name !== 'storyos_read_material' && tc.name !== 'storyos_materials_search') continue
      const resIds: string[] = []
      if (tc.name === 'storyos_read_material') { if (args.materialId && idx.revokedMaterialIds.has(String(args.materialId))) { idx.restrictedRunIds.add(String(tc.run_id)); continue } }
      const res: any = safeJson((tc as any).result_json, {}) || {}
      if (tc.name === 'storyos_read_material') { if (res.materialId && idx.revokedMaterialIds.has(String(res.materialId))) resIds.push(String(res.materialId)) }
      if (tc.name === 'storyos_materials_search' && !tc.is_error) { for (const m of Array.isArray(res.materials) ? res.materials : []) if (m?.materialId && idx.revokedMaterialIds.has(String(m.materialId))) resIds.push(String(m.materialId)) }
      if (resIds.some(id => idx.revokedMaterialIds.has(id))) idx.restrictedRunIds.add(String(tc.run_id))
    }
  } catch { /* 旧库无工具回执表时，由消息时段与来源标记保守判断 */ }

  // 分析记录：来源候选受限、运行读过受限来源、或产生于撤回许可有效时段。
  try {
    const rows: any[] = store.all('SELECT id,candidate_id,run_id,created_at,base_json FROM analysis_records WHERE work_id=?', workId)
    for (const a of rows) {
      const base: any = safeJson(a.base_json, {}) || {}
      if ((a.candidate_id && idx.restrictedCandidateIds.has(String(a.candidate_id))) || (a.run_id && idx.restrictedRunIds.has(String(a.run_id))) || inLicenseWindow(a.created_at) || base?.sourceRestricted === true) idx.restrictedAnalysisIds.add(String(a.id))
    }
  } catch { /* 无分析表 */ }

  idx.hasRevokedSources = idx.revokedMaterialIds.size > 0 || idx.licenseIntervals.length > 0
  return idx
}

/** 一条已存助手消息是否因后来撤回/过期/暂停的共享或借用来源而必须整条退出模型可见范围。 */
export function messageSourceRestricted(_store: any, message: any, index: RevokedSourceIndex | null | undefined): boolean {
  if (!message || message.role !== 'assistant' || !index || !index.hasRevokedSources) return false
  const meta: any = message.meta_json !== undefined ? (safeJson(message.meta_json, {}) || {}) : (message.meta || {})
  if (meta.promotedSourceRestricted === true) return true
  if (message.run_id && index.restrictedRunIds.has(String(message.run_id))) return true
  const created = String(message.created_at || '')
  if (created && index.licenseIntervals.some(iv => iv.from && created >= iv.from && created <= iv.to)) return true
  // 无法可靠确定来源的旧助手回复：没有运行记录的旧助手话，保守按受限来源隐藏。
  if (!message.run_id) return true
  return false
}

function revocationFragments(text: string): string[] {
  const chars = Array.from(String(text || '')); const out = new Set<string>()
  for (const raw of String(text || '').split(/[\n\r]+|[。！？；;]+/)) { const s = raw.trim().replace(/^[「『“”"']+|[」』“”"']+$/g, ''); const len = Array.from(s).length; if (len < 5) continue; out.add(s); if (len >= 8) for (let i = 0; i <= len - 8; i++) out.add(Array.from(s).slice(i, i + 8).join('')) }
  return [...out]
}
function addLooseFragments(target: Map<string, string>, fields: any[], source: string): void {
  for (const field of fields) for (const part of Array.isArray(field) ? field : [field]) for (const f of revocationFragments(String(part || ''))) if (!target.has(f)) target.set(f, source)
}
/** 辅助：撤回或失效的跨书来源留在旧摘要/旧对话回放中的片段也从模型输入剔除；主要隔离由整条来源级投影完成。 */
function revokedDerivedSecrets(store: any, workId: string): string[] {
  const revoked = new Map<string, string>(); const activeTexts: string[] = []; const now = new Date().toISOString()
  try {
    const activeMaterials = store.all("SELECT m.title,m.body FROM materials m WHERE m.archived=0 AND (m.visibility IN ('pool','inbox') OR (m.visibility='work' AND m.work_id=?) OR m.id IN (SELECT material_id FROM material_shares WHERE target_work_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?)))", workId, workId, now)
    for (const m of activeMaterials) activeTexts.push(String(m.title || ''), String(m.body || ''))
    const revokedMaterials = store.all("SELECT DISTINCT m.id,m.title FROM material_shares s JOIN materials m ON m.id=s.material_id WHERE s.target_work_id=? AND s.status IN ('revoked','expired','consumed','restore_paused')", workId)
    for (const m of revokedMaterials) { addLooseFragments(revoked, [m.title], 'revoked_material'); const versions = store.all('SELECT title,body FROM material_versions WHERE material_id=?', m.id); for (const v of versions) addLooseFragments(revoked, [v.title, v.body], 'revoked_material') }
    const activeMethods = [...store.all("SELECT * FROM method_assets WHERE source_work_id=? AND status='active'", workId), ...store.all("SELECT m.* FROM method_licenses l JOIN method_assets m ON m.id=l.method_id WHERE l.target_work_id=? AND l.status='active'", workId)]
    for (const m of activeMethods) activeTexts.push(String(m.title || ''), String(m.purpose || ''), String(m.applicability || ''), ...safeJson<any[]>(m.materials_needed_json, []).map(String), ...safeJson<any[]>(m.steps_json, []).map(String), ...safeJson<any[]>(m.failures_json, []).map(String), ...safeJson<any[]>(m.counterexamples_json, []).map(String))
    const revokedMethods = store.all("SELECT m.* FROM method_licenses l JOIN method_assets m ON m.id=l.method_id WHERE l.target_work_id=? AND l.status IN ('revoked','restore_paused')", workId)
    for (const m of revokedMethods) addLooseFragments(revoked, [m.title, m.purpose, m.applicability, safeJson<any[]>(m.materials_needed_json, []), safeJson<any[]>(m.steps_json, []), safeJson<any[]>(m.failures_json, []), safeJson<any[]>(m.counterexamples_json, [])], 'revoked_method')
  } catch { /* 旧库缺少增量表时不影响原有来源过滤 */ }
  const active = activeTexts.join('\n')
  return [...revoked.keys()].filter(f => !active.includes(f)).sort((a, b) => b.length - a.length)
}

/** Collect all ephemeral cross-work excerpts ever granted inside this work. They never become reusable history. */
export function ephemeralCrossWorkSecrets(store: any, workId: string | null): { secrets: string[]; grantUserIds: Set<string>; revocationSecrets: string[]; sourceIndex?: RevokedSourceIndex } {
  const secrets = new Set<string>(); const grantUserIds = new Set<string>()
  if (!workId) return { secrets: [], grantUserIds, revocationSecrets: [], sourceIndex: emptySourceIndex(null) }
  const rows = store.all("SELECT id, work_id, context_json FROM messages WHERE role='user' AND context_json IS NOT NULL AND context_json LIKE '%crossWorkSelections%'")
  for (const r of rows) {
    if (r.work_id !== workId) continue
    const ctx: any = safeJson(r.context_json, {})
    const sels = Array.isArray(ctx?.crossWorkSelections) ? ctx.crossWorkSelections : []
    if (sels.length) { grantUserIds.add(r.id); for (const s of sels) if (typeof s?.text === 'string' && s.text) secrets.add(s.text) }
  }
  const revocationSecrets = revokedDerivedSecrets(store, workId); for (const f of revocationSecrets) secrets.add(f)
  return { secrets: [...secrets].sort((a, b) => b.length - a.length), grantUserIds, revocationSecrets, sourceIndex: revokedSourceIndex(store, workId) }
}

export function redactEphemeralText(text: string, secrets: string[]): { text: string; redacted: boolean } {
  const input = String(text || ''); const list = [...new Set(secrets.filter((s: any) => typeof s === 'string' && s.length > 0))].sort((a, b) => b.length - a.length)
  if (!list.length) return { text: input, redacted: false }
  // 一次按原始文本匹配所有片段（长片段优先）；重叠的失效来源分片不能因先替换了一段而漏掉余下原文。
  const re = new RegExp(list.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g'); let redacted = false
  const out = input.replace(re, () => { redacted = true; return '〔已失效的跨稿片段，不能带入后续模型请求〕' })
  return { text: out, redacted }
}

/** Model-facing copy of a stored message. Author UI may still read the original local record. */
export function sanitizeMessageForModel(store: any, workId: string | null, message: any, cache?: { secrets: string[]; grantUserIds: Set<string>; revocationSecrets?: string[]; sourceIndex?: RevokedSourceIndex }): any {
  if (!message || (message.role !== 'assistant' && message.role !== 'user')) return { ...message, content: String(message?.content || '') }
  const { secrets, grantUserIds, revocationSecrets } = cache || ephemeralCrossWorkSecrets(store, workId)
  let content = String(message.content || '')
  if (message.role === 'assistant') {
    // R49：来源级隔离优先。曾实际读取已撤回/过期/暂停的跨书共享或借用来源的旧回复整条隐藏，不依赖原文片段长度。
    const sourceIndex = cache?.sourceIndex || revokedSourceIndex(store, workId)
    if (messageSourceRestricted(store, message, sourceIndex)) return { ...message, content: '（这条旧回复基于后来已撤回、过期或暂停的跨书共享或借用来源；当前不再获准，整条已从模型上下文隐藏，原文仅保留在作者本机历史中。）', redactedEphemeral: true, redactedSourceRestriction: true }
    let grantTurn = false
    if (message.run_id) { const u = store.one('SELECT user_message_id FROM runs WHERE assistant_message_id=?', message.id); if (u?.user_message_id && grantUserIds.has(u.user_message_id)) grantTurn = true }
    if (grantTurn) return { ...message, content: '（上一轮曾按作者当次授权只读参考跨稿选段；该授权已过期，内容不继承，也不能作为后续取材依据。）', redactedEphemeral: true }
    // 当次跨稿选段整轮失效（旧策略）；撤回的借用/共享若含失效来源片段整条中性化，独立副本/本书材料不受影响。
    const revokeSet = new Set(revocationSecrets || []); const oneTurn = secrets.filter((s: string) => !revokeSet.has(s))
    const r = redactEphemeralText(content, oneTurn)
    if (r.redacted) return { ...message, content: '（这条旧回复含已过期的跨稿引用，已从模型上下文移除；原话仅在作者本地历史中保留。）', redactedEphemeral: true }
    const rr = redactEphemeralText(content, revocationSecrets || [])
    if (rr.redacted) return { ...message, content: '（这条旧回复含有已撤回、过期或暂停的跨书来源内容，已整条从模型上下文隐藏；原文仅保留在作者本机历史中。）', redactedRevocation: true, redactedEphemeral: true }
  } else if (message.role === 'user') {
    const r = redactEphemeralText(content, secrets)
    if (r.redacted) return { ...message, content: r.text, redactedEphemeral: true }
  }
  return { ...message, content }
}

/** Conversation summary is also model-facing; stale cross-work excerpts and inactive rules must be scrubbed before injection. */
export function sanitizeModelText(store: any, workId: string | null, text: string, extraReplacements: { from: string; to: string }[] = []): string {
  const { secrets } = ephemeralCrossWorkSecrets(store, workId)
  let out = redactEphemeralText(text, secrets).text
  for (const r of extraReplacements) if (r?.from && r.to !== undefined) out = out.split(r.from).join(r.to)
  return out
}
