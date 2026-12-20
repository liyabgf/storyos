import { StoryError } from '../domain/work-service.ts'
import { newId, nowIso, safeJson, sha256 } from '../domain/text.ts'
import { resolveDeliveryReceiver } from './receiver-identity.ts'

/**
 * R49 复核整改：作者确认的可执行建议（author-confirmed proposals）只保护明确的需要作者决定的后果类别：
 * 正式正文/结构/大纲写入、正式世界记录直接改、长期偏好/方法/维度规则、以及授权范围扩张/持续托付设立。
 * 其余工具（只读检索、草案/预览、辅助审读/推演/试写、作者已明确委托的候选批次、已有托付内控制、
 * 普通资料保存/取材登记等）直接执行，由既有对象/版本/锁定/范围/预算校验、可取消与可撤销保护。
 * 不做关键词/语义意图审批，也不新增第二模型审批；执行仍由各 handler 校验真实对象/版本/锁/预算。
 */
export const AUTHOR_CONFIRMATION_TOOLS: ReadonlySet<string> = new Set([
  // 正式正文/正式创作状态
  'storyos_undo_operation',
  'storyos_replace_selection',
  'storyos_adopt_candidate',
  'storyos_apply_outline_proposal',
  'storyos_build_structure',
  'storyos_apply_structure',
  'storyos_cite_material_into_draft',
  // 正式世界记录直接改
  'storyos_retract_claim',
  'storyos_remove_evidence',
  'storyos_record_utterance',
  'storyos_confirm_social_impact',
  // 长期规则/价值
  'storyos_remember_preference',
  'storyos_modify_preference',
  'storyos_forget_preference',
  'storyos_restore_preference',
  'storyos_save_method',
  'storyos_control_dimension',
  // 授权范围/持续授权
  'storyos_share_material',
  'storyos_revoke_material_share',
  'storyos_grant_method',
  'storyos_revoke_method',
  'storyos_create_mandate',
])

export function toolRequiresAuthorConfirmation(spec: any): boolean {
  if (!spec) return false
  if (spec.readOnly === true) return false
  return AUTHOR_CONFIRMATION_TOOLS.has(String(spec.name || ''))
}

function canonical(v: any): any {
  if (v === undefined) return null
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(canonical)
  const out: Record<string, any> = {}
  for (const k of Object.keys(v).sort()) out[k] = canonical(v[k])
  return out
}
function argsHash(args: any): string { return sha256(JSON.stringify(canonical(args ?? {}))) }
function clip(v: any, n = 100): string { const s = typeof v === 'string' ? v : JSON.stringify(v ?? ''); return Array.from(String(s || '').replace(/\s+/g, ' ').trim()).slice(0, n).join('') + (Array.from(String(s || '')).length > n ? '…' : '') }

const SCOPE_LABEL: Record<string, string> = { work: '仅当前作品', global: '所有作品', chapter: '仅指定章节', scene: '仅指定段落/场' }
const KIND_LABEL: Record<string, string> = { ban_expression: '禁用表达', prefer_expression: '偏爱表达', example: '范例', counterexample: '反例', word_choice: '用词选择', before_after: '改前改后', style_note: '风格说明' }
const ROLE_LABEL: Record<string, string> = { editor: '专业审读', 'beta-reader': '独立试读读者', 'fact-check': '史实与设定核对', continuity: '连贯性审读' }
const OP_TYPE_LABEL: Record<string, string> = { save_paragraph: '正文段落修改', create_paragraph: '新增正文段落', add_paragraph: '新增正文段落', delete_paragraph: '删除正文段落', create_chapter: '新增章节', update_chapter: '修改章节', delete_chapter: '删除章节', rename_chapter: '重命名章节', create_entity: '新增世界对象', update_entity: '修改世界对象', delete_entity: '删除世界对象', create_relation: '新增关系', update_relation: '修改关系', delete_relation: '删除关系', create_claim: '新增世界记录', update_claim: '修改世界记录', retract_claim: '撤回世界记录', remove_evidence: '移除来源', record_utterance: '登记说过', remember_preference: '记住写作偏好', forget_preference: '停用写作偏好', restore_preference: '恢复写作偏好', update_preference: '修改写作偏好', add_favorite: '收藏', cite_material: '资料入稿', material_use: '登记取材出处', save_material: '保存资料', update_material: '修改资料', create_share: '共享资料', copy_shared_material: '复制共享资料', create_method: '保存方法', grant_method: '借出方法', revoke_method: '撤回方法借用', create_trial: '新建试改', edit_trial: '调整试改', shelve_trial: '搁置试改', adopt_candidate: '采用候选', discard_candidate: '弃用候选', create_mandate: '建立托付', create_batch: '启动试写批次', group_undo: '整组撤销' }
function opLabel(op: any): string { const raw = String(op?.summary || '').trim(); const cleaned = raw.replace(/\b(?:op|grp|gv|gvw|ent|cand|batch|prop|dim|trial|arc|pref|mat|work|conv|msg|rev)_[A-Za-z0-9]{4,}\b/g, '').replace(/\s+/g, ' ').trim(); if (cleaned) return clip(cleaned, 80); const t = String(op?.type || ''); return OP_TYPE_LABEL[t] || '一项修改' }

function safeDetails(v: any): any { try { return JSON.parse(JSON.stringify(v ?? {})) } catch { return {} } }

export interface ActionPresentation { title: string; summary: string; confirmLabel: string; details: any }

export function presentAuthorAction(agent: any, tool: string, args: any, context: any = {}): ActionPresentation {
  const a = args && typeof args === 'object' ? args : {}
  const store = agent.store
  const workId = context?.workId || null
  const fallback = (title: string, label = '确认执行'): ActionPresentation => ({ title, summary: '这一步会改变正式作品、持久记录、偏好或授权，或新增独立模型调用；尚未执行，确认后才会进行。', confirmLabel: label, details: {} })
  switch (tool) {
    case 'storyos_undo_operation': {
      let ops: any[] = []
      try {
        if (a.groupId) ops = store.all("SELECT id,type,summary FROM operations WHERE group_id=? AND type<>'undo' ORDER BY seq", String(a.groupId))
        else if (a.opId) { const op = store.one('SELECT id,type,summary FROM operations WHERE id=?', String(a.opId)); if (op) ops = [op] }
      } catch {}
      const labels = ops.map(opLabel)
      return { title: '撤销刚才的修改？', summary: labels.length ? '将撤销：' + labels.join('；') + '。确认后相应正文或记录恢复到修改前，仍可在修改记录中查看。' : '将撤销上一步修改；确认后相应正文或记录恢复到修改前，仍可在修改记录中查看。', confirmLabel: '确认撤销', details: { actions: ops.map((o: any) => ({ summary: opLabel(o) })) } }
    }
    case 'storyos_create_mandate': {
      const deliverable = clip(a.deliverable || '约定的创作交付物', 100)
      return { title: '建立一份持续托付？', summary: '将记录一项持续托付：' + deliverable + '。确认后在约定范围和预算内允许后台继续派发候选，仍可随时暂停或取消。', confirmLabel: '建立托付', details: { deliverable, reserved: Array.isArray(a.reserved) ? a.reserved.map(String) : [], allowedScopes: Array.isArray(a.allowedScopes) ? a.allowedScopes.map(String) : [], budget: { versions: a.maxVersions ?? null, batches: a.maxBatches ?? null, modelCalls: a.maxModelCalls ?? null } } }
    }
    case 'storyos_apply_outline_proposal':
      return { title: '把选中的大纲提案写入正式大纲？', summary: '将把所选提案节点写入正式大纲，可在修改记录撤销；不改正文或世界事实。', confirmLabel: '写入大纲', details: { selectedCount: Array.isArray(a.items) ? a.items.length : 0 } }
    case 'storyos_confirm_social_impact': {
      const impacts = Array.isArray(a.impacts) ? a.impacts : []
      return { title: '登记这些已确认的推演影响？', summary: '将把作者确认的有据影响记为待查推测，不改正文或既有事实；可在修改记录撤销。', confirmLabel: '登记影响', details: { impacts: impacts.map((x: any) => ({ text: clip(x?.text || '', 120) })) } }
    }
    case 'storyos_replace_selection': {
      const sel = context?.selection
      const original = sel && typeof sel.text === 'string' ? sel.text : ''
      const replacement = String(a.replacement ?? '')
      return { title: '替换选中的这句？', summary: original ? '将把选中的「' + clip(original, 60) + '」替换为「' + clip(replacement, 80) + '」。确认后只改这一处，可在书稿顶部撤销。' : '将把当前选中的一句替换为「' + clip(replacement, 80) + '」。确认后只改这一处，可在书稿顶部撤销。', confirmLabel: '确认替换', details: { original, originalPreview: clip(original, 120), replacement, replacementPreview: clip(replacement, 160) } }
    }
    case 'storyos_adopt_candidate': {
      let preview = ''
      try { let cid = a.candidateId ? String(a.candidateId) : ''; if (!cid) { const b = a.batchId ? store.one('SELECT * FROM batches WHERE id=?', String(a.batchId)) : store.one("SELECT * FROM batches WHERE work_id=? AND kind='draft' ORDER BY created_at DESC LIMIT 1", workId); if (b) { const c = store.one('SELECT * FROM candidates WHERE batch_id=? AND idx=?', b.id, Number(a.idx) || 1); cid = c?.id || '' } } if (cid) { const c = store.one('SELECT final_text FROM candidates WHERE id=?', cid); preview = clip(c?.final_text || a.candidateText || '', 100) } } catch {}
      const sentence = a.mode === 'sentence'
      return { title: sentence ? '采用候选中的这一句？' : '采用这版候选？', summary: (sentence ? '将只把候选中的一句写入正式正文' : '将把这版候选文字写入正式正文') + (preview ? '（' + preview + '）' : '') + '，可在书稿顶部撤销。', confirmLabel: '采用', details: { mode: a.mode === 'sentence' ? 'sentence' : 'full', preview } }
    }
    case 'storyos_build_structure': {
      const count = Array.isArray(a.items) ? a.items.length : 0
      return { title: '建立并写入作品结构？', summary: '将在一次事务中把 ' + (count || '这些') + ' 项人物、地点、关系或大纲正式写入作品，可在修改记录撤销；不改正文。', confirmLabel: '写入结构', details: { itemCount: count } }
    }
    case 'storyos_apply_structure': {
      const count = Array.isArray(a.itemIds) ? a.itemIds.length : 0
      return { title: '按这个方案落地到作品？', summary: '将把' + (count ? '选中的 ' + count + ' 项' : '尚未落地的方案项') + '写入正式世界或大纲，可在修改记录撤销；不改正文。', confirmLabel: '落地结构', details: { itemCount: count } }
    }
    case 'storyos_forget_preference': {
      let content = String(a.content || '')
      try { if (a.preferenceId) { const p = store.one('SELECT content FROM preferences WHERE id=?', String(a.preferenceId)); if (p?.content) content = p.content } } catch {}
      return { title: '停用这条写作偏好？', summary: content ? '将不再按这条要求写作：「' + clip(content, 100) + '」。只停止生效，之后仍可恢复。' : '将停用指定的写作偏好；只停止生效，之后仍可恢复。', confirmLabel: '停用偏好', details: { content: clip(content, 200) } }
    }
    case 'storyos_restore_preference': {
      let content = String(a.content || '')
      try { if (a.preferenceId) { const p = store.one('SELECT content FROM preferences WHERE id=?', String(a.preferenceId)); if (p?.content) content = p.content } } catch {}
      return { title: '恢复这条写作偏好？', summary: content ? '将重新启用这条要求：「' + clip(content, 100) + '」。' : '将重新启用指定的写作偏好；之后写作会再次按它生效。', confirmLabel: '恢复偏好', details: { content: clip(content, 200) } }
    }
    case 'storyos_remember_preference': {
      const content = String(a.content || '')
      const scope = String(a.scope || 'work'); const scopeLabel = SCOPE_LABEL[scope] || '仅当前作品'
      return { title: '记住这条写作偏好？', summary: '将记住：「' + clip(content, 120) + '」（适用范围：' + scopeLabel + '）。确认后才会在后续写作中生效，可随时停用或恢复。', confirmLabel: '记住这条', details: { kind: a.kind || null, kindLabel: KIND_LABEL[String(a.kind || '')] || '写作偏好', content, scope, scopeLabel, ...(a.expiresAt ? { expiresAt: String(a.expiresAt) } : {}) } }
    }
    case 'storyos_modify_preference': {
      let old = ''; try { if (a.preferenceId) old = String(store.one('SELECT content FROM preferences WHERE id=?', String(a.preferenceId))?.content || '') } catch {}
      return { title: '更正这条写作偏好？', summary: '将把这条偏好' + (old ? '「' + clip(old, 60) + '」' : '') + '改为：「' + clip(a.content || '', 120) + '」。', confirmLabel: '确认更正', details: { previous: clip(old, 160), content: clip(a.content || '', 240) } }
    }
    case 'storyos_record_utterance':
      return { title: '把这句话登记为角色说过？', summary: '将在世界记录中登记「' + clip(a.speaker || '某角色', 40) + '」说过这句话；不会登记为客观事实或相信。可在修改记录撤销。', confirmLabel: '登记说过', details: { speaker: a.speaker ? String(a.speaker) : null, content: clip(a.content || '', 140) } }
    case 'storyos_retract_claim':
      return { title: '撤回这条世界记录？', summary: '将撤回指定的世界记录，并按依赖传播处理相关派生认知；独立设定保留。可在修改记录撤销。', confirmLabel: '撤回记录', details: { reason: a.reason ? clip(a.reason, 100) : undefined } }
    case 'storyos_remove_evidence':
      return { title: '移除这条来源？', summary: '将移除指定证据；若仍有其他有效来源则保留记录，否则只影响依赖它的派生记录。可在修改记录撤销。', confirmLabel: '移除来源', details: { reason: a.reason ? clip(a.reason, 100) : undefined } }
    case 'storyos_cite_material_into_draft':
      return { title: '把资料原文引用进正文？', summary: '将把一段资料原文作为新段落写入正文并登记版本出处，可在书稿顶部撤销。', confirmLabel: '写入正文', details: { mode: a.mode || 'quote' } }
    case 'storyos_share_material': {
      let mTitle = '', target = ''
      try { if (a.materialId) mTitle = String(store.one('SELECT title FROM materials WHERE id=?', String(a.materialId))?.title || ''); if (a.targetWorkId) target = String(store.one('SELECT title FROM works WHERE id=?', String(a.targetWorkId))?.title || '') } catch {}
      return { title: '把这条资料共享给另一本书？', summary: '将允许' + (target ? '《' + clip(target, 40) + '》' : '另一本书') + '在' + (a.mode === 'temporary' ? '临时' : '可撤回') + '范围内读取资料' + (mTitle ? '「' + clip(mTitle, 50) + '」' : '') + '；不改原资料可见性，可随时撤回。', confirmLabel: '确认共享', details: { materialTitle: clip(mTitle, 100), targetWorkTitle: clip(target, 80), mode: a.mode === 'temporary' ? 'temporary' : 'revocable' } }
    }
    case 'storyos_revoke_material_share':
      return { title: '撤回这条资料共享？', summary: '将撤回指定的跨书资料共享，之后目标书不能再读取；原资料、独立副本和正文不受影响。', confirmLabel: '撤回共享', details: {} }
    case 'storyos_grant_method': {
      let mTitle = '', target = ''
      try { if (a.methodId) mTitle = String(store.one('SELECT title FROM method_assets WHERE id=?', String(a.methodId))?.title || ''); if (a.targetWorkId) target = String(store.one('SELECT title FROM works WHERE id=?', String(a.targetWorkId))?.title || '') } catch {}
      return { title: a.mode === 'copy' ? '把方法复制到另一本书？' : '把方法借给另一本书？', summary: '将把方法' + (mTitle ? '「' + clip(mTitle, 50) + '」' : '') + '以' + (a.mode === 'copy' ? '独立副本' : '可撤回借用') + '方式交给' + (target ? '《' + clip(target, 40) + '》' : '另一本书') + '；只带抽象方法，不带人物、偏好、材料或自动任务。', confirmLabel: a.mode === 'copy' ? '复制方法' : '借出方法', details: { methodTitle: clip(mTitle, 100), targetWorkTitle: clip(target, 80), mode: a.mode === 'copy' ? 'copy' : 'borrow' } }
    }
    case 'storyos_revoke_method':
      return { title: '撤回这条方法借用？', summary: '将撤回指定的方法借用许可，后续不能继续据此取材；原件与独立副本不变。', confirmLabel: '撤回借用', details: {} }
    case 'storyos_save_method':
      return { title: '保存一种可复用方法？', summary: '将保存抽象方法「' + clip(a.title || '', 60) + '」，默认只属本书，不复制原私稿、人物画像或凭据。', confirmLabel: '保存方法', details: { title: clip(a.title || '', 120), purpose: clip(a.purpose || '', 160) } }
    case 'storyos_control_dimension': {
      const action = String(a.action || '')
      const map: Record<string, [string, string, string]> = {
        confirm: ['保留这个自定义维度？', '将把该维度草案保留为本书有效定义。', '保留维度'],
        rename: ['给这个自定义维度改名？', '将更新该自定义维度的名称，不改正文。', '确认改名'],
        add_position: ['登记这条维度立场？', '将登记一个相反或不同立场，不改正文或既有事实。', '登记立场'],
        withdraw: ['撤回这个自定义维度？', '将撤回该维度，不再作为有效设定使用；已落地的正文不受影响。', '撤回维度'],
        recheck: ['按来源重新核对这个维度？', '将按来源重新读取并核对维度内容，不改正文。', '重新核对'],
      }
      const m = map[action] || ['操作自定义维度？', '将改变本书自定义维度的保留或立场。', '确认操作']
      return { title: m[0], summary: m[1], confirmLabel: m[2], details: { action } }
    }
    default: return fallback((OP_TYPE_LABEL[tool] || '这项操作') + '？', '确认执行')
  }
}

/** 作者可见的真实执行结果说明（不含内部 opId/groupId/batchId/proposalId/工具名）。 */
export function describeToolResultHuman(tool: string, result: any = {}): string {
  const r = result && typeof result === 'object' ? result : {}
  switch (tool) {
    case 'storyos_undo_operation': return '已撤销刚才的修改，正文或记录已回读恢复，可在修改记录中查看。'
    case 'storyos_replace_selection': return '已替换选中的一句，可在书稿顶部撤销。'
    case 'storyos_adopt_candidate': return '已采用这版候选文字，可在书稿顶部撤销。'
    case 'storyos_start_draft_batch': { const v = r.versions ?? (Array.isArray(r.candidates) ? r.candidates.length : null); return '已启动' + (v ? ' ' + v + ' 版' : '') + '后台独立试写，正在生成候选，不会改正文；可在书稿上方查看进度或停止。' }
    case 'storyos_create_delegated_batch': return '已派发后台候选试写，正在生成候选，不会改正文；可在托付中查看进度或暂停。'
    case 'storyos_create_mandate': return '已建立持续托付，可在约定范围和预算内后台继续派发候选；可随时暂停或取消。'
    case 'storyos_control_mandate': return '已更新这份托付的状态。'
    case 'storyos_remember_preference': return '已记住这条写作偏好，可在资料或偏好中查看、停用或恢复。'
    case 'storyos_forget_preference': return '已停用这条写作偏好；它不再影响后续写作，仍可在偏好中恢复。'
    case 'storyos_restore_preference': return '已恢复这条写作偏好，后续写作会重新按它生效。'
    case 'storyos_modify_preference': return '已更正这条写作偏好。'
    case 'storyos_run_review': return '审读意见已返回，只供参考，不改正文、偏好，也不会自动采用。'
    case 'storyos_infer_changes': return '联合推演已返回，只作参考，不改正文或世界记录。'
    case 'storyos_infer_current_trial': return '试改推演已返回，只作参考，不改正文，也不会采用试改。'
    case 'storyos_reread_character': return '已基于出场原文形成一份独立的新判断，不改既有设定。'
    case 'storyos_discover_observations': return '已查看近期改稿并返回待确认观察，不会自动变成偏好。'
    case 'storyos_simulate_reader': return '已生成模拟读者反应；这是模拟，不是真人试读，也不改正文。'
    case 'storyos_simulate_character': return '已生成角色试演回应；只是模拟，不改设定或正文。'
    case 'storyos_fact_check': return '核对意见已返回，只供参考，不改正文或记录。'
    case 'storyos_explore_counterfactual': return '反事实推演已返回，只在候选沙盒参考，不改正文或世界记录。'
    case 'storyos_simulate_social': return '局部社会推演已返回，只作参考，不改世界或正文。'
    case 'storyos_propose_outline': return '已准备几套大纲提案（尚未写入正式大纲）；可在方案中选用或忽略。'
    case 'storyos_reverse_outline': return '已从正文反推出大纲建议提案（尚未写入正式大纲）；可在方案中选用。'
    case 'storyos_apply_outline_proposal': return '已把选中的大纲提案写入正式大纲，可在修改记录撤销；正文未改。'
    case 'storyos_trial_simulation': return '已在沙盒试写一段候选片段，不改正文、世界或偏好。'
    case 'storyos_confirm_social_impact': return '已把确认的有据影响登记为待查推测，可在修改记录撤销。'
    case 'storyos_build_structure': return r.applied === false || !r.opId ? '已保存为世界草图，尚未写入正式设定。' : '已把作品结构写入正式作品，可在修改记录撤销。'
    case 'storyos_apply_structure': return '已把选中的结构方案写入正式作品，可在修改记录撤销。'
    case 'storyos_propose_structure': return '已准备一份结构方案草案（尚未写入正式作品），可逐项核对后再落地。'
    case 'storyos_amend_structure': return '已调整暂存结构方案，尚未写入正式作品。'
    case 'storyos_withdraw_structure': return '已撤回暂存方案中的指定项；已落地的正式内容不变。'
    case 'storyos_propose_dimension': return '已提出一个自定义维度草案（尚未生效）；只有作者保留后才成为本书定义。'
    case 'storyos_control_dimension': return '已按作者决定更新自定义维度，正文未改。'
    case 'storyos_propose_graph_view': return '已准备一份画布布局预览（只影响显示，尚未应用）；可在世界画布上方微调、保留或取消。'
    case 'storyos_reopen_archived': return '已按今天的前提重开或另开临时试改，只在试改沙盒，不改正文。'
    case 'storyos_record_utterance': return '已登记这句说过的话，可在修改记录撤销。'
    case 'storyos_retract_claim': return '已撤回这条世界记录，可在修改记录撤销。'
    case 'storyos_remove_evidence': return '已移除这条来源，可在修改记录撤销。'
    case 'storyos_add_favorite': return '已把这句话加入本书好句夹；收藏不等于写作偏好。'
    case 'storyos_cite_material_into_draft': return '已把资料原文作为新段落写入正文并登记版本出处，可在书稿顶部撤销。'
    case 'storyos_save_material': return '已把资料保存到本书资料室。'
    case 'storyos_update_material': return '已更新这份资料并保留旧版本。'
    case 'storyos_record_material_use': return '已登记这次取材的出处与版本。'
    case 'storyos_share_material': return '已建立可撤回的跨书资料共享，可随时撤回。'
    case 'storyos_revoke_material_share': return '已撤回这条资料共享，原资料与独立副本不变。'
    case 'storyos_copy_shared_material': return '已保存一份独立资料副本，之后来源撤回也不影响它。'
    case 'storyos_grant_method': return '已按作者选择授予方法许可（借用或独立副本）。'
    case 'storyos_revoke_method': return '已撤回这条方法借用许可，原件与独立副本不变。'
    case 'storyos_save_method': return '已保存这份抽象方法，默认只属本书。'
    default: return '操作已实际完成并留下回执，可在修改记录或对应面板查看。'
  }
}

export function actionEffects(result: any, tool = ''): any {
  const r = result && typeof result === 'object' ? result : {}
  const out: any = {}
  if (tool === 'storyos_create_mandate' && r.id) out.mandateId = r.id
  if (tool === 'storyos_reopen_archived' && r.resumedTrial?.id) out.trialId = r.resumedTrial.id
  for (const k of ['opId', 'groupId', 'revisionId', 'batchId', 'proposalId', 'simulationId', 'preferenceId', 'materialId', 'claimId', 'methodId', 'licenseId', 'shareId', 'trialId', 'decisionId', 'dimensionId', 'mandateId', 'revisionNumber']) if (r[k] !== undefined && r[k] !== null) out[k] = r[k]
  if (Array.isArray(r.opIds) && r.opIds.length) out.opIds = r.opIds.slice(0, 40)
  if (Array.isArray(r.candidates) && r.candidates.length) out.candidateIds = r.candidates.map((c: any) => c?.candidateId || c?.id).filter(Boolean)
  if (Array.isArray(r.reviewIds)) out.reviewIds = r.reviewIds
  return out
}

export class AuthorActionService {
  readonly store: any
  private inflight = new Map<string, Promise<any>>()
  constructor(private readonly agent: any) { this.store = agent.store; this.ensureSchema() }

  ensureSchema(): void {
    this.store.run("CREATE TABLE IF NOT EXISTS r49_author_actions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT, work_id TEXT, user_message_id TEXT, tool TEXT NOT NULL, tool_call_id TEXT, action_key TEXT, args_json TEXT NOT NULL DEFAULT '{}', args_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', confirm_label TEXT NOT NULL DEFAULT '', details_json TEXT NOT NULL DEFAULT '{}', result_json TEXT, result_summary TEXT, effects_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, decided_at TEXT, executed_at TEXT, error_code TEXT, error TEXT, receiver_id TEXT, receiver_confirmed INTEGER, receiver_generation INTEGER, receiver_basis TEXT, UNIQUE(run_id, tool, args_hash))")
    // 兼容旧库：旧 r49_author_actions 没有创建建议当时的接收方/授权代次快照列；补齐后旧行快照为空，一律按 unrecorded fail-closed。
    try {
      const cols = new Set<string>(this.store.all('PRAGMA table_info(r49_author_actions)').map((c: any) => String(c.name)))
      for (const [name, type] of [['receiver_id', 'TEXT'], ['receiver_confirmed', 'INTEGER'], ['receiver_generation', 'INTEGER'], ['receiver_basis', 'TEXT']] as [string, string][]) {
        if (cols.has(name)) continue
        try { this.store.run('ALTER TABLE r49_author_actions ADD COLUMN ' + name + ' ' + type) } catch (e: any) { const again = new Set<string>(this.store.all('PRAGMA table_info(r49_author_actions)').map((c: any) => String(c.name))); if (!again.has(name)) throw e }
      }
    } catch (e: any) { if (!/no such table/i.test(String(e?.message || e))) throw e }
    this.store.run('CREATE INDEX IF NOT EXISTS idx_r49_actions_work ON r49_author_actions(work_id, status, created_at)')
    this.store.run('CREATE INDEX IF NOT EXISTS idx_r49_actions_run ON r49_author_actions(run_id, created_at)')
  }
  private getRow(actionId: string): any { return this.store.one('SELECT * FROM r49_author_actions WHERE id=?', String(actionId || '')) }
  private contextForRun(run: any): any { try { return run?.user_message_id ? (safeJson(this.store.one('SELECT context_json FROM messages WHERE id=?', run.user_message_id)?.context_json, {}) || {}) : {} } catch { return {} } }
  /** 当前实际接收方 + 授权代次（服务端权威，从不信任客户端自报）。 */
  private currentBinding(): { id: string | null; confirmed: boolean; generation: number | null } {
    let rec: any = { id: null, confirmed: false, basis: 'receiver-unavailable' }
    try { rec = resolveDeliveryReceiver(this.agent?.llm) } catch { rec = { id: null, confirmed: false, basis: 'receiver-resolution-failed' } }
    const dm: any = this.agent?.dialogueMaterials
    try { if (dm && typeof dm.reconcileRecipient === 'function') dm.reconcileRecipient(rec) } catch {}
    let generation: number | null = 1
    try { if (dm && typeof dm.receiverGeneration === 'function') generation = Math.max(1, Number(dm.receiverGeneration()) || 1) } catch { generation = null }
    return { id: rec?.confirmed === true && rec?.id ? String(rec.id) : null, confirmed: rec?.confirmed === true, generation }
  }
  /** 待确认建议是否仍绑定到创建时的同一实际接收方与授权代次；旧行缺快照也 fail-closed。 */
  private bindingStaleness(row: any): { stale: boolean; staleReason: null | 'receiver_changed' | 'unrecorded'; staleMessage?: string } {
    const recordedId = row?.receiver_id ? String(row.receiver_id) : null
    const recordedConfirmed = Number(row?.receiver_confirmed) === 1
    const genRaw = row?.receiver_generation
    const recordedGen = genRaw === null || genRaw === undefined || genRaw === '' || !Number.isFinite(Number(genRaw)) ? null : Number(genRaw)
    if (!recordedId || !recordedConfirmed || recordedGen === null) return { stale: true, staleReason: 'unrecorded', staleMessage: '这条旧建议没有记录当初的接收方或授权版本，无法确认可安全发送给当前服务；它不会执行，本地草稿、旧稿与已有成果都保留，请重新选择/委托。' }
    const cur = this.currentBinding()
    if (!cur.confirmed || !cur.id || cur.generation === null || String(recordedId) !== cur.id || Number(recordedGen) !== Number(cur.generation)) return { stale: true, staleReason: 'receiver_changed', staleMessage: '接收方或授权版本已变化，这条旧建议已失效，不会发送给当前服务；本地草稿、旧稿与已有成果都保留，请用当前服务重新选择/委托。' }
    return { stale: false, staleReason: null }
  }
  view(row: any): any {
    if (!row) return null
    const out: any = { actionId: row.id, runId: row.run_id, conversationId: row.conversation_id, workId: row.work_id, tool: row.tool, title: row.title, summary: row.summary, confirmLabel: row.confirm_label, details: safeJson(row.details_json, {}) || {}, status: row.status, createdAt: row.created_at }
    const st = this.bindingStaleness(row)
    out.stale = st.stale; out.staleReason = st.staleReason; if (st.stale) out.staleMessage = st.staleMessage
    if (row.decided_at) out.decidedAt = row.decided_at
    if (row.executed_at) out.executedAt = row.executed_at
    if (row.result_summary) out.resultSummary = row.result_summary
    const effects = safeJson<any>(row.effects_json, {})
    out.written = !!effects.opId
    if (row.tool === 'storyos_build_structure' && row.status === 'executed' && !effects.opId) {
      out.title = '世界草图'
      out.summary = '草图保存在世界中，可以继续讨论。'
      out.resultSummary = '只保存了草图。'
    }
    if (effects.opId && this.store.one('SELECT status FROM operations WHERE id=?', effects.opId)?.status === 'undone') {
      out.undone = true
      out.resultSummary = '这次写入已经撤销，冲突保留项以当前作品为准。'
    }
    if (row.error) { out.error = row.error; if (row.error_code) out.errorCode = row.error_code }
    return out
  }
  private awaitingResult(row: any): any {
    if (row.status === 'pending') { const st = this.bindingStaleness(row); if (st.stale) return { ok: false, status: 'stale', code: 'ACTION_RECEIVER_CHANGED', actionId: row.id, title: row.title, summary: row.summary, stale: true, staleReason: st.staleReason, message: st.staleMessage } }
    if (row.status === 'executed') return { ok: true, status: 'executed', code: 'AUTHOR_ACTION_ALREADY_EXECUTED', actionId: row.id, title: row.title, summary: row.summary, resultSummary: row.result_summary || '', message: '这条操作已由作者明确确认并实际执行，真实回执已记录；不要再次声称执行或重复调用。' }
    if (row.status === 'rejected') return { ok: false, status: 'rejected', code: 'AUTHOR_ACTION_REJECTED', actionId: row.id, title: row.title, summary: row.summary, message: '作者已经拒绝这条建议，它不会执行；不要再次调用或声称已完成。' }
    if (row.status === 'failed') return { ok: false, status: 'failed', code: 'AUTHOR_ACTION_FAILED', actionId: row.id, title: row.title, summary: row.summary, error: row.error || '执行失败', message: '这条操作之前执行失败，并未生效；请如实说明，不要声称已完成。' }
    return { ok: false, status: 'awaiting_author', code: 'AUTHOR_ACTION_REQUIRES_CONFIRMATION', actionId: row.id, title: row.title, summary: row.summary, confirmLabel: row.confirm_label, message: '该动作属于需要作者明确决定的事项（直接改正式正文/大纲/世界记录、长期写作规则或授权范围，或设立持续托付）；尚未执行，已作为可执行建议等待作者在界面确认。请如实告知作者等待确认，不要声称已经完成，也不要反复重试。' }
  }
  /** 为模型本次工具调用创建（或复用同 run+tool+args 的）待作者确认动作；零副作用。 */
  createPending(run: any, spec: any, args: any, toolCallId: string, actionKey: string): { action: any; result: any; reused: boolean } {
    const argsObj = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {}
    // Resolve relative targets now. Confirmation must never switch to a newer plan.
    if (spec.name === 'storyos_apply_structure') {
      const proposals = this.agent.proposals
      const selected = this.contextForRun(run)?.sketch
      if (!argsObj.proposalId && selected) {
        argsObj.proposalId=selected.id
        argsObj.expectedVersion ??= selected.version
      }
      const p = argsObj.proposalId ? proposals.get(argsObj.proposalId)
        : proposals.list(run.work_id, {conversationId:run.conversation_id}).find((v:any)=>v.items.some((i:any)=>i.status==='proposed'))
      if (p && p.workId !== run.work_id) throw new StoryError('PROPOSAL_WORK_MISMATCH','该结构方案属于另一部作品',409)
      if (!p) throw new StoryError('PROPOSAL_NOT_FOUND','找不到这份草图',409)
      argsObj.proposalId = p.proposalId
      argsObj.expectedVersion ??= p.version
      if (!argsObj.itemIds?.length) argsObj.itemIds = p.items.filter((i:any)=>i.status==='proposed').map((i:any)=>i.itemId)
      if (!argsObj.itemIds.length) throw new StoryError('PLAN_EMPTY','没有可采用的项目',409)
    }
    if (spec.name === 'storyos_adopt_candidate') {
      const bid = argsObj.batchId || this.store.one('SELECT id FROM batches WHERE work_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',run.work_id)?.id
      argsObj.candidateId ||= this.store.one('SELECT id FROM candidates WHERE work_id=? AND batch_id=? AND idx=?',run.work_id,bid || '',Number(argsObj.idx)||0)?.id
      const c = this.store.one('SELECT * FROM candidates WHERE work_id=? AND id=?',run.work_id,argsObj.candidateId || '')
      if (!c) throw new StoryError('NO_CANDIDATE','找不到要采用的版本',409)
      argsObj.frozenText = sha256(JSON.stringify([c.final_text,c.final_json,c.draft,c.attempt]))
    }
    const hash = argsHash(argsObj); const tool = String(spec.name)
    const existing = this.store.one('SELECT * FROM r49_author_actions WHERE run_id=? AND tool=? AND args_hash=?', run.id, tool, hash)
    if (existing) return { action: existing, result: this.awaitingResult(existing), reused: true }
    const context = { ...this.contextForRun(run), workId: run.work_id || null }
    const p = presentAuthorAction(this.agent, tool, argsObj, context)
    if (tool === 'storyos_apply_structure' || tool === 'storyos_build_structure') {
      const plan = tool === 'storyos_apply_structure' ? this.agent.proposals.get(argsObj.proposalId) : argsObj
      const list = (plan.items || []).filter((i:any)=>!argsObj.itemIds || argsObj.itemIds.includes(i.itemId))
      const names = new Map((plan.items || []).map((i:any)=>[i.ref,i.name || i.title]))
      p.title = '采用「' + (plan.title || '世界草图') + '」？'
      p.summary = '将 ' + list.length + ' 项写入正式设定，可撤销。'
      p.details = { itemCount: list.length, text: list.map((i:any)=>i.kind==='relation'
        ? [names.get(i.fromRef)||i.fromRef, i.directed===false?'—':'→', names.get(i.toRef)||i.toRef,i.type,i.label].filter(Boolean).join(' ')
        : [i.name||i.title,i.summary||i.content].filter(Boolean).join(' · ')).join('\n') }
    }
    const id = newId('act'), now = nowIso()
    // 创建建议当时的接收方/授权代次快照取自 run 用户消息的权威发送 meta（sendChat 写入），不取可能已变化的当前状态或客户端自报。
    const srcRow: any = run.user_message_id ? this.store.one('SELECT meta_json FROM messages WHERE id=?', run.user_message_id) : null
    const srcMeta: any = safeJson(srcRow?.meta_json, {}) || {}
    const snapId: string | null = typeof srcMeta.receiverId === 'string' && srcMeta.receiverId ? srcMeta.receiverId : null
    const snapConfirmed: number = srcMeta.receiverConfirmed === true ? 1 : 0
    const snapGen: number | null = srcMeta.receiverGeneration !== undefined && srcMeta.receiverGeneration !== null && Number.isFinite(Number(srcMeta.receiverGeneration)) ? Number(srcMeta.receiverGeneration) : null
    const snapBasis: string | null = typeof srcMeta.receiverBasis === 'string' ? srcMeta.receiverBasis : null
    try {
      this.store.run('INSERT INTO r49_author_actions(id,run_id,conversation_id,work_id,user_message_id,tool,tool_call_id,action_key,args_json,args_hash,status,title,summary,confirm_label,details_json,created_at,receiver_id,receiver_confirmed,receiver_generation,receiver_basis) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', id, run.id, run.conversation_id || null, run.work_id || null, run.user_message_id || null, tool, toolCallId, actionKey, JSON.stringify(argsObj), hash, 'pending', p.title, p.summary, p.confirmLabel, JSON.stringify(safeDetails(p.details)), now, snapId, snapConfirmed, snapGen, snapBasis)
    } catch (e: any) {
      const again = this.store.one('SELECT * FROM r49_author_actions WHERE run_id=? AND tool=? AND args_hash=?', run.id, tool, hash)
      if (again) return { action: again, result: this.awaitingResult(again), reused: true }
      throw e
    }
    const row = this.getRow(id)
    return { action: row, result: this.awaitingResult(row), reused: false }
  }
  listForWork(workId: string, status = 'pending'): any[] {
    try { this.agent.works?.requireWork?.(workId) } catch (e) { throw e }
    const st = String(status || 'pending')
    const rows = st === 'all' ? this.store.all('SELECT * FROM r49_author_actions WHERE work_id=? ORDER BY created_at DESC, rowid DESC', workId) : this.store.all('SELECT * FROM r49_author_actions WHERE work_id=? AND status=? ORDER BY created_at DESC, rowid DESC', workId, st)
    return rows.map((r: any) => this.view(r))
  }
  actionsForRun(runId: string): any[] { return this.store.all('SELECT * FROM r49_author_actions WHERE run_id=? ORDER BY created_at ASC, rowid ASC', runId).map((r: any) => this.view(r)) }
  get(actionId: string): any { const row = this.getRow(actionId); if (!row) throw new StoryError('AUTHOR_ACTION_NOT_FOUND', '待确认操作不存在', 404); return this.view(row) }
  private executedResult(row: any): any { return { action: this.view(row), resultSummary: row.result_summary || '', effects: safeJson(row.effects_json, {}) || {} } }
  async confirm(actionId: string): Promise<any> {
    const row = this.getRow(actionId); if (!row) throw new StoryError('AUTHOR_ACTION_NOT_FOUND', '待确认操作不存在', 404)
    if (row.status === 'executed') return this.executedResult(row)
    if (row.status === 'rejected') throw new StoryError('ACTION_ALREADY_REJECTED', '这条建议已被作者拒绝，不能执行', 409, { action: this.view(row) })
    if (row.status === 'failed') throw new StoryError('ACTION_ALREADY_FAILED', '这条建议上次执行失败，不能重复执行；请重新发起', 409, { action: this.view(row) })
    if (row.status === 'pending') { const st = this.bindingStaleness(row); if (st.stale) throw new StoryError('ACTION_RECEIVER_CHANGED', st.staleMessage || '接收方或授权版本已变化，这条旧建议已失效，不会发送给当前服务。', 409, { action: this.view(row), stale: true, staleReason: st.staleReason }) }
    const running = this.inflight.get(row.id); if (running) return running
    const task = this.runConfirm(row).finally(() => { if (this.inflight.get(row.id) === task) this.inflight.delete(row.id) })
    this.inflight.set(row.id, task)
    return task
  }
  private async runConfirm(row: any): Promise<any> {
    const fresh = this.getRow(row.id); if (!fresh || fresh.status !== 'pending') return fresh?.status === 'executed' ? this.executedResult(fresh) : this.confirm(row.id)
    // 在任何 handler/批次/模型请求前再次核对作者创建建议时的接收方与授权代次；失效时保留 pending+computed stale，不改状态、不产生任何副作用。
    { const st = this.bindingStaleness(fresh); if (st.stale) throw new StoryError('ACTION_RECEIVER_CHANGED', st.staleMessage || '接收方或授权版本已变化，这条旧建议已失效，不会发送给当前服务。', 409, { action: this.view(fresh), stale: true, staleReason: st.staleReason }) }
    const run = this.store.one('SELECT * FROM runs WHERE id=?', fresh.run_id)
    const fail = (code: string, message: string, details: any = {}) => {
      const now = nowIso(); this.store.run('UPDATE r49_author_actions SET status=?, error_code=?, error=?, decided_at=? WHERE id=?', 'failed', String(code || 'ACTION_FAILED').slice(0, 120), String(message || '执行失败').slice(0, 1000), now, fresh.id)
      const updated = this.getRow(fresh.id); throw new StoryError(code || 'ACTION_FAILED', message || '执行失败', 409, { ...details, action: this.view(updated) })
    }
    if (!run) return fail('RUN_NOT_FOUND', '发起这项建议的对话运行已不存在，不能执行', {})
    let tools: any[] = []; try { tools = this.agent.authorActionToolsFor(run) } catch (e: any) { return fail(e?.code || 'ACTION_TOOLS_UNAVAILABLE', String(e?.message || e), {}) }
    const spec = tools.find((t: any) => t.name === fresh.tool)
    if (!spec) return fail('ACTION_TOOL_UNAVAILABLE', '当前运行环境已不能执行这项操作（工具不可用）', {})
    const args: any = safeJson(fresh.args_json, {}) || {}
    if (fresh.tool==='storyos_apply_structure' && (!args.proposalId || args.expectedVersion==null || !args.itemIds?.length)) {
      return fail('STALE_PROPOSAL_VERSION','旧建议没有绑定确切的草图版本，请从世界页重新选择。')
    }
    if (fresh.tool==='storyos_adopt_candidate') {
      const c=this.store.one('SELECT * FROM candidates WHERE work_id=? AND id=?',fresh.work_id,args.candidateId || '')
      if (!c || args.frozenText!==sha256(JSON.stringify([c.final_text,c.final_json,c.draft,c.attempt]))) return fail('STALE','稿件已变或旧建议缺少版本，请重新选择。')
    }
    const context = this.contextForRun(run)
    const toolCallId = fresh.tool_call_id || fresh.action_key || newId('tc'); const actionKey = fresh.action_key || toolCallId
    const now = nowIso(); const authorGrant = { actionId: fresh.id, confirmedAt: now, source: 'author_ui' }
    const authorization = { allowed: true, scope: spec.scope || 'write', action: spec.name, basis: 'author_confirmed_pending_action', actionId: fresh.id }
    let result: any
    try {
      result = await spec.handler(args, { run, context, toolCallId, actionKey, authorGrant, authorization, confirmedByAuthor: true } as any)
    } catch (e: any) {
      const code = String(e?.code || 'ACTION_EXECUTION_FAILED'); const message = String(e?.message || e || '执行失败')
      const failNow = nowIso(); this.store.run('UPDATE r49_author_actions SET status=?, error_code=?, error=?, decided_at=? WHERE id=?', 'failed', code.slice(0, 120), message.slice(0, 1000), failNow, fresh.id)
      try { this.store.run('UPDATE tool_calls SET is_error=1, result_json=? WHERE id=?', JSON.stringify({ ok: false, error: { code, message: message.slice(0, 800) }, confirmedActionId: fresh.id, failedAt: failNow }).slice(0, 200000), toolCallId) } catch {}
      const updated = this.getRow(fresh.id); const status = [400, 403, 404, 409, 423].includes(Number(e?.status)) ? Number(e.status) : 409
      throw new StoryError(code, message, status, { ...(e?.details && typeof e.details === 'object' ? e.details : {}), action: this.view(updated), confirmedActionId: fresh.id })
    }
    const resultSummary = describeToolResultHuman(spec.name, result)
    const effects = actionEffects(result, spec.name)
    const doneAt = nowIso()
    const auditResult = result && typeof result === 'object' && !Array.isArray(result) ? { ...result, confirmedAuthorAction: { actionId: fresh.id, confirmedAt: now, executedAt: doneAt, source: 'author_ui', basis: 'author_confirmed_pending_action' } } : { value: result, confirmedAuthorAction: { actionId: fresh.id, confirmedAt: now, executedAt: doneAt, source: 'author_ui', basis: 'author_confirmed_pending_action' } }
    this.store.transaction(() => {
      this.store.run('UPDATE r49_author_actions SET status=?, result_json=?, result_summary=?, effects_json=?, decided_at=?, executed_at=?, error_code=NULL, error=NULL WHERE id=? AND status=?', 'executed', JSON.stringify(result).slice(0, 200000), resultSummary, JSON.stringify(effects), doneAt, doneAt, fresh.id, 'pending')
      try { this.store.run('UPDATE tool_calls SET is_error=0, result_json=? WHERE id=?', JSON.stringify(auditResult).slice(0, 200000), toolCallId) } catch {}
    })
    const updated = this.getRow(fresh.id)
    return { action: this.view(updated), resultSummary, effects }
  }
  reject(actionId: string): any {
    const row = this.getRow(actionId); if (!row) throw new StoryError('AUTHOR_ACTION_NOT_FOUND', '待确认操作不存在', 404)
    if (row.status === 'rejected') return { action: this.view(row) }
    if (row.status === 'executed') throw new StoryError('ACTION_ALREADY_EXECUTED', '这条建议已经执行，不能再拒绝', 409, { action: this.view(row) })
    // 执行失败的待确认建议允许作者忽略（failed -> rejected，不执行任何东西）；confirm 仍不会重跑 failed。
    if (row.status === 'failed') { this.store.run("UPDATE r49_author_actions SET status='rejected', decided_at=? WHERE id=? AND status='failed'", nowIso(), row.id); return { action: this.view(this.getRow(row.id)) } }
    this.store.run('UPDATE r49_author_actions SET status=?, decided_at=? WHERE id=? AND status=?', 'rejected', nowIso(), row.id, 'pending')
    return { action: this.view(this.getRow(row.id)) }
  }
}
