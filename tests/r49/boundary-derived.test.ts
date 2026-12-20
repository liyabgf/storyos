import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, waitFor, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, sleep } from './helpers.ts'
import { candidateMaterialOrigin } from '../../src/host/model-visibility.ts'

async function startCandidate(rt: any, llm: R49Llm, wid: string, conv: string, attachmentId: string | null, candidateText: string, replyText = '已启动候选。') {
  llm.candidateTexts.push(candidateText)
  if (attachmentId) llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_start_batch_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '基于作者本轮材料试写一版' }) }] })
  else llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_start_batch_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '试写一版' }) }] })
  llm.chatQueue.push({ text: replyText })
  const { run } = await sendChat(rt, { workId: wid, conversationId: conv, text: '请试写一版。', ...(attachmentId ? { attachmentIds: [attachmentId] } : {}) })
  assert.equal(run.status, 'done', run.error)
  const started = toolCalls(run, 'storyos_start_draft_batch')[0]
  assert.ok(started && !started.isError, JSON.stringify(started).slice(0, 500))
  // R49 复核整改二：作者明确委托的试写直接执行，不再弹确认卡；工具结果直接返回真实批次。
  assert.equal(run.pendingActions.length, 0)
  const batchId = started.result.batchId || started.result.batch?.id
  assert.ok(batchId, JSON.stringify(started.result).slice(0, 500))
  let cand: any = null
  await waitFor(() => { cand = rt.store.one('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx LIMIT 1', batchId); return cand && ['done', 'failed', 'incomplete'].includes(cand.status) }, 10000, 'candidate completion')
  assert.equal(cand.status, 'done', cand.error)
  return { candidate: cand, batchId, startRun: run }
}

test('R49 候选审读门禁：换乙或同接收方撤销后任何角色都零模型请求；作者本机旧审读记录仍可看', async () => {
  const dir = fresh('storyos-r49-review-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成审读边界作品')
      const att = await addText(rt, conv, wid, '审读密卷_REVIEW_FILE_49.txt', '附件独有正文_REVIEW_MAT_49 是候选取材来源。')
      const { candidate } = await startCandidate(rt, llm, wid, conv, att.attachmentId, '独有标记候选正文 MATERIAL_CANDIDATE_REVIEW_49。第二句。')
      assertPresent(String(candidate.final_text), ['MATERIAL_CANDIDATE_REVIEW_49'], '候选成稿')
      const batchMeta = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', candidate.batch_id).meta_json)
      assert.equal(batchMeta.authorReferences.dialogueMaterials.materials.length, 1, '批次持久化冻结附件来源')
      assert.equal(candidateMaterialOrigin(rt.store, candidate)?.receiverId, llm.receiver.id)
      // 同一接收方、授权尚在：允许作者明确审读一次，作为本机旧审读记录。
      llm.reviewText = JSON.stringify({ opinions: [{ stance: 'support', quotedSentence: '独有标记候选正文', reason: '合成审读意见_REVIEW_ALLOWED_49', risk: '', alternative: '', suggestion: '' }] })
      const first = await rt.extras.runReview({ workId: wid, targetKind: 'candidate', candidateId: candidate.id, role: 'editor' })
      assert.equal(first.reviewIds.length, 1)
      assert.equal(first.reviews[0].reason, '合成审读意见_REVIEW_ALLOWED_49')
      const reviewCalls = () => llm.receiverLog.filter(x => x.purpose === 'storyos_review')
      assert.equal(reviewCalls().length, 1)
      // 切乙：任何角色都不能发起含候选正文/秘密的审读请求。
      llm.setReceiver('rcpt_r49_synthetic_B')
      const logBeforeB = llm.receiverLog.length
      for (const role of ['editor', 'beta-reader', 'fact-check', 'continuity']) {
        await assert.rejects(() => rt.extras.runReview({ workId: wid, targetKind: 'candidate', candidateId: candidate.id, role }), (e: any) => ['CANDIDATE_MATERIAL_WITHHELD', 'CANDIDATE_SOURCE_REVOKED'].includes(e.code))
      }
      assert.equal(llm.receiverLog.length, logBeforeB, '切乙后零模型请求（含审读/其他角色）')
      assertAbsent(JSON.stringify(llm.receiverLog.slice(logBeforeB)), ['MATERIAL_CANDIDATE_REVIEW_49', 'CANDIDATE_MATERIAL_WITHHELD'], '切乙新增请求')
      // 作者本机仍可看旧审读记录，不是删除。
      const localAfterSwitch = rt.extras.listReviews(wid, { candidateId: candidate.id })
      assert.equal(localAfterSwitch.length, 1)
      assert.equal(localAfterSwitch[0].reason, '合成审读意见_REVIEW_ALLOWED_49')
      // 换回甲但同接收方撤销附件：仍零审读请求。
      llm.setReceiver('rcpt_r49_synthetic_A')
      rt.dialogueMaterials.revokeAttachment(att.attachmentId, 'r49_synthetic_revoke')
      const logBeforeRevoke = llm.receiverLog.length
      for (const role of ['editor', 'beta-reader', 'fact-check', 'continuity']) {
        await assert.rejects(() => rt.extras.runReview({ workId: wid, targetKind: 'candidate', candidateId: candidate.id, role }), (e: any) => ['CANDIDATE_MATERIAL_WITHHELD', 'CANDIDATE_SOURCE_REVOKED'].includes(e.code))
      }
      assert.equal(llm.receiverLog.length, logBeforeRevoke, '撤销后零审读/模型请求')
      assert.equal(llm.receiverLog.filter(x => x.purpose === 'storyos_review').length, 1, '自始只有一次已发生的审读请求')
      assert.equal(rt.extras.listReviews(wid, { candidateId: candidate.id }).length, 1, '本机旧审读记录保留')
      // 普通段落/正式内容审读不受附件门禁影响（当前正式作品可读）。
      const p0 = rt.works.getSnapshot(wid).chapters[0].paragraphs[0]
      rt.works.saveParagraph(wid, p0.id, '正式作品段落原文可审读。', { expectedVersion: p0.version })
      llm.reviewText = JSON.stringify({ opinions: [{ stance: 'support', quotedSentence: '正式作品段落原文', reason: '段落审读可用', risk: '', alternative: '', suggestion: '' }] })
      const paraReview = await rt.extras.runReview({ workId: wid, targetKind: 'paragraph', targetId: p0.id, role: 'editor' })
      assert.ok(paraReview.reviewIds.length >= 1)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 归档找回/章后分析/候选读取统一模型投影：切乙后工具回传与下一轮请求不含受限派生秘密，作者本机原文/旧分析仍完整；显式 analyzeCandidate 只生成待确认推论不写 claims，采用钩子不自动调用', async () => {
  const dir = fresh('storyos-r49-derived-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false, postReadEnabled: true })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成派生投影作品')
      const att = await addText(rt, conv, wid, '派生密卷_DERIVED_FILE_49.txt', '附件独有秘密_ATT_DERIVED_SECRET_49 候选取自此材料。')
      const candidateText = '独有标记候选正文 MATERIAL_CANDIDATE_DERIVED_49 是模型写的。第二句保留。'
      const { candidate } = await startCandidate(rt, llm, wid, conv, att.attachmentId, candidateText, '主助手回复复述 ATT_DERIVED_SECRET_49 与 MATERIAL_CANDIDATE_DERIVED_49。')
      // D：即使 config.postReadEnabled=true，候选完成也不自动发章后阅读；只有显式 analyzeCandidate 才运行。
      const autoReads = llm.receiverLog.filter(x => x.purpose.includes('candidate_changes'))
      assert.equal(autoReads.length, 0, '默认/配置不再自动章后分析')
      assert.equal(rt.r43.changes.listAnalyses(wid).length, 0)
      // 显式 analyzeCandidate：受控模型返回带逐字原句的模型解释。
      llm.changeText = JSON.stringify({ summary: 'ANALYSIS_INTERPRETATION_49 模型解释', changes: [{ kind: 'fact', summary: 'ANALYSIS_SUMMARY_INTERPRETATION_49 这只是解释', quote: '独有标记候选正文 MATERIAL_CANDIDATE_DERIVED_49', after: '角色可能已经动身' }] })
      const claimsBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM claims WHERE work_id=?', wid).n)
      const analysis = await rt.r43.changes.analyzeCandidate(candidate.id)
      assert.equal(analysis.status, 'done', analysis.error)
      assert.equal(analysis.result.changes.length, 1)
      assert.equal(analysis.result.summary, 'ANALYSIS_INTERPRETATION_49 模型解释')
      const claimsAfter = rt.store.all('SELECT * FROM claims WHERE work_id=?', wid)
      assert.equal(claimsAfter.length, claimsBefore, '模型解释不得创建 claims 正式记录')
      const insights = rt.r43.changes.listInsights(wid, {})
      assert.ok(insights.length >= 1, '解释只作为待确认推论保存')
      const ins: any = insights.find((x: any) => x.title.includes('ANALYSIS_SUMMARY_INTERPRETATION_49'))
      assert.ok(ins, '推论写入 creative_insights')
      assert.ok(['interpretation', 'possible_change'].includes(ins.kind)); assert.equal(ins.status, 'open')
      const det = ins.detail
      assert.equal(det.nature, 'interpretation'); assert.equal(det.unconfirmed, true); assert.equal(det.createdBy, 'model_change_analysis'); assert.equal(det.analysisId, analysis.id)
      assert.equal(ins.evidence[0].analysisId, analysis.id); assert.equal(ins.evidence[0].quote, '独有标记候选正文 MATERIAL_CANDIDATE_DERIVED_49'); assert.equal(ins.evidence[0].unconfirmed, true)
      assert.equal(rt.store.one('SELECT COUNT(*) AS n FROM claims WHERE work_id=?', wid).n, 0)
      const analysisRow = rt.store.one('SELECT base_json, result_json FROM analysis_records WHERE id=?', analysis.id)
      assert.equal(JSON.parse(analysisRow.base_json).materialOrigin.restricted, true, '分析记录持久化来源元数据')
      // 采用不会自动运行分析，直接验证已有分析只形成推论。
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM claims WHERE work_id=?', wid).n), 0)
      assert.ok(rt.r43.changes.listAnalyses(wid).some((a: any) => a.status === 'done'), '已有完成分析可复用')
      // 本地归档记录完整（含受限候选正文与旧助手复述）。
      const arc = rt.r43.trials.recordCandidateDecision(wid, candidate.id, { reason: 'ARCHIVE_REASON_49', title: '合成归档' })
      const localRecall = rt.r43.trials.recallDecisions(wid, '')
      assert.ok(JSON.stringify(localRecall).includes('MATERIAL_CANDIDATE_DERIVED_49'), '本机归档保留候选原文')
      assert.ok(JSON.stringify(localRecall).includes('ATT_DERIVED_SECRET_49'), '本机归档保留当时讨论原文')
      // 切乙：模型可见工具全部投影为中性，不可读受限正文/摘要/旧讨论。
      llm.setReceiver('rcpt_r49_synthetic_B')
      const forbidden = ['MATERIAL_CANDIDATE_DERIVED_49', 'ATT_DERIVED_SECRET_49', 'ANALYSIS_INTERPRETATION_49', 'ANALYSIS_SUMMARY_INTERPRETATION_49']
      // (a) storyos_recall_decisions
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_recall_49', name: 'storyos_recall_decisions', arguments: JSON.stringify({ query: '' }) }] })
      llm.chatQueue.push({ text: '归档已查，但当前不可取用旧稿。' })
      const recallRun = await sendChat(rt, { workId: wid, conversationId: conv, text: '帮我找回之前那个版本。' })
      assert.equal(recallRun.run.status, 'done', recallRun.run.error)
      const recTc = toolCalls(recallRun.run, 'storyos_recall_decisions')[0]
      assert.ok(recTc && !recTc.isError, JSON.stringify(recTc).slice(0, 400))
      assert.ok(recTc.result.decisions.length >= 1)
      assert.equal(recTc.result.decisions[0].withheld, true)
      assertAbsent(JSON.stringify(recTc.result), forbidden, 'storyos_recall_decisions 工具结果')
      const afterRecallReqs = chatRequests(llm)
      assertAbsent(blob(afterRecallReqs[afterRecallReqs.length - 1]!), forbidden, '归档工具回传后的下一轮模型请求')
      // (b) storyos_reopen_archived
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_reopen_49', name: 'storyos_reopen_archived', arguments: JSON.stringify({ decisionId: arc.id }) }] })
      llm.chatQueue.push({ text: '旧记录只在本机可看。' })
      const reopenRun = await sendChat(rt, { workId: wid, conversationId: conv, text: '重开那个旧稿。' })
      assert.equal(reopenRun.run.status, 'done', reopenRun.run.error)
      const reopenTc = toolCalls(reopenRun.run, 'storyos_reopen_archived')[0]
      assert.ok(reopenTc && !reopenTc.isError, JSON.stringify(reopenTc).slice(0, 400))
      assertAbsent(JSON.stringify(reopenTc.result), forbidden, 'storyos_reopen_archived 工具结果')
      assert.equal(reopenTc.result.withheld, true)
      // (c) storyos_read_changes
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_changes_49', name: 'storyos_read_changes', arguments: '{}' }] })
      llm.chatQueue.push({ text: '旧分析当前不可读。' })
      const changesRun = await sendChat(rt, { workId: wid, conversationId: conv, text: '看看之前的章后分析。' })
      assert.equal(changesRun.run.status, 'done', changesRun.run.error)
      const chTc = toolCalls(changesRun.run, 'storyos_read_changes')[0]
      assert.ok(chTc && !chTc.isError, JSON.stringify(chTc).slice(0, 400))
      assert.equal(chTc.result.analyses.length, 1)
      assert.equal(chTc.result.analyses[0].withheld, true)
      assertAbsent(JSON.stringify(chTc.result), forbidden, 'storyos_read_changes 工具结果')
      const afterChangesReqs = chatRequests(llm)
      assertAbsent(blob(afterChangesReqs[afterChangesReqs.length - 1]!), forbidden, '章后分析工具回传后的下一轮模型请求')
      // 作者本机 API/本地对象仍完整可看旧分析与记录。
      assertPresent(JSON.stringify(rt.r43.changes.listAnalyses(wid)), ['ANALYSIS_INTERPRETATION_49', 'MATERIAL_CANDIDATE_DERIVED_49'], '作者本机分析列表')
      assertPresent(JSON.stringify(rt.r43.changes.getAnalysis(analysis.id)), ['ANALYSIS_SUMMARY_INTERPRETATION_49'], '作者本机单条分析')
      assert.ok(JSON.stringify(rt.r43.trials.recallDecisions(wid, '')).includes('MATERIAL_CANDIDATE_DERIVED_49'))
      // (d) storyos_read_candidate under B: 错误、无正文。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_candidate_49', name: 'storyos_read_candidate', arguments: JSON.stringify({ candidateId: candidate.id, full: true }) }] })
      llm.chatQueue.push({ text: '那版旧候选当前不可读。' })
      const candRun = await sendChat(rt, { workId: wid, conversationId: conv, text: '读一下旧候选。' })
      assert.equal(candRun.run.status, 'done', candRun.run.error)
      const candTc = toolCalls(candRun.run, 'storyos_read_candidate')[0]
      assert.ok(candTc && candTc.isError, '切乙后读受限候选应被拒绝')
      assert.equal(candTc.result.error.code, 'CANDIDATE_MATERIAL_WITHHELD')
      assertAbsent(JSON.stringify(candTc.result), forbidden, 'storyos_read_candidate 错误结果')
      // 历史请求中旧的材料派生助手回复（主助手复述 ATT_DERIVED_SECRET_49）也没有随新请求送出。
      const allBRequests = llm.receiverLog.filter(x => x.receiverId === 'rcpt_r49_synthetic_B').map(blob).join('\n')
      assertAbsent(allBRequests, forbidden, '切乙后全部实际请求')
      // (e) active trials: 受限来源试改的变化与旧结论不进入模型投影。
      const trial = rt.r43.trials.create(wid, { name: '合成受限试改', hypothesis: '试改假设 TRIAL_HYP_SECRET_49' })
      rt.r43.trials.addChange(trial.id, { kind: 'hypothesis', label: '试改', description: '试改内容 TRIAL_CHANGE_SECRET_49', affects: [] })
      const origin = candidateMaterialOrigin(rt.store, candidate)
      rt.store.run('UPDATE r44_trials SET decisions_json=? WHERE id=?', JSON.stringify({ materialOrigin: origin }), trial.id)
      const projectedTrial = rt.r43.trials.activeContextForModel(wid, 8, { ctx: {}, dm: rt.dialogueMaterials })
      const pt = projectedTrial.find((x: any) => x.trialId === trial.id)
      assert.ok(pt && pt.withheld === true)
      assertAbsent(JSON.stringify(pt), ['TRIAL_CHANGE_SECRET_49', 'TRIAL_HYP_SECRET_49'], '受限试改的模型投影')
      assertPresent(JSON.stringify(rt.r43.trials.activeContext(wid, 8)), ['TRIAL_CHANGE_SECRET_49'], '作者本机试改上下文仍完整')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 撤回跨书共享来源：曾真实读取该来源的旧助手回复整条退出历史/read_discussion/压缩摘要，短摘录(7字)也不泄漏；独立副本仍可用', async () => {
  const dir = fresh('storyos-r49-revoked-share-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const src = rt.works.createWork({ title: '共享来源书_R49' })
      const target = makeWorkConv(rt, '共享目标书_R49')
      const phrase = '青灯旧码头渡口'
      assert.equal(Array.from(phrase).length, 7)
      const body = '开头铺垫合成文字，然后写下「' + phrase + '」这一短句，其余为无关合成句子。'
      const mat = rt.library.addMaterial({ workId: src.workId, title: '共享密卷_标题_SHARE_TITLE_49', kind: 'note', body }).material
      const share = rt.r43.learning.createMaterialShare({ materialId: mat.id, targetWorkId: target.wid, mode: 'revocable' })
      // 作者在撤回前做了独立副本（之后不受来源撤回影响）。
      const copyRes: any = rt.r43.learning.copySharedMaterial(share.id, target.wid)
      const copyId = copyRes.material?.id || copyRes.materialId || copyRes.id
      assert.ok(copyId, JSON.stringify(copyRes).slice(0, 300))
      assert.equal(rt.library.readMaterialForWork(target.wid, copyId).body, body)
      // 真实调用 storyos_read_material 读取共享来源，助手回复复述短摘录。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_share_49', name: 'storyos_read_material', arguments: JSON.stringify({ materialId: mat.id }) }] })
      llm.chatQueue.push({ text: '助手旧回复复述：' + phrase + ' 是材料里的话。(OLD_REPLY_MARK_SHARE_49)' })
      const first = await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '读一下这本书获准共享的资料。' })
      assert.equal(first.run.status, 'done', first.run.error)
      const readTc = toolCalls(first.run, 'storyos_read_material')[0]
      assert.ok(readTc && !readTc.isError && JSON.stringify(readTc.result).includes(phrase))
      assertPresent(String(first.run.message.content), ['OLD_REPLY_MARK_SHARE_49'], '旧回复先真实存在')
      const oldAssistantId = first.sent.assistantMessageId
      // 撤回共享。
      rt.r43.learning.revokeMaterialShare(share.id)
      // 下一条普通消息：历史不含旧回复/短摘录/文件名。
      llm.chatQueue.push({ text: '普通的新回复_NEW_REPLY_49。' })
      const second = await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '撤回之后继续聊别的。' })
      assert.equal(second.run.status, 'done', second.run.error)
      const req2 = lastChatRequest(llm)!
      assertAbsent(blob(req2), [phrase, 'OLD_REPLY_MARK_SHARE_49', '共享密卷_标题_SHARE_TITLE_49', '开头铺垫合成文字'], '撤回后下一轮模型请求')
      assertPresent(blob(req2), ['撤回之后继续聊别的。'], '新作者原话仍发送')
      // read_discussion：不返回被撤回来源的旧回复/短摘录。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_disc_49', name: 'storyos_read_discussion', arguments: JSON.stringify({ query: '' }) }] })
      llm.chatQueue.push({ text: '旧回复当前不可引用。' })
      const discRun = await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '回看旧讨论。' })
      assert.equal(discRun.run.status, 'done', discRun.run.error)
      const discTc = toolCalls(discRun.run, 'storyos_read_discussion')[0]
      assert.ok(discTc && !discTc.isError, JSON.stringify(discTc).slice(0, 400))
      assertAbsent(JSON.stringify(discTc.result), [phrase, 'OLD_REPLY_MARK_SHARE_49', '共享密卷_标题_SHARE_TITLE_49'], 'read_discussion 工具结果')
      const ranks = chatRequests(llm); assertAbsent(blob(ranks[ranks.length - 1]!), [phrase, 'OLD_REPLY_MARK_SHARE_49'], 'read_discussion 后的下一轮请求')
      // compressConversation：确定性摘要不含旧回复；excluded 记录被隐藏消息。
      const comp = rt.agent.compressConversation(target.conv, { maxMessages: 30 })
      assertAbsent(String(comp.summary), [phrase, 'OLD_REPLY_MARK_SHARE_49'], '压缩摘要')
      assert.ok(comp.excludedRedactedMessageIds.includes(oldAssistantId), '旧回复被排除出模型可见摘要')
      // 作者本机原文仍在。
      const localRows = rt.store.all("SELECT id,content FROM messages WHERE conversation_id=? ORDER BY created_at,rowid", target.conv)
      assert.ok(localRows.some((m: any) => m.id === oldAssistantId && m.content.includes(phrase)), '本机原历史未删除')
      // 独立副本仍可见、可读，不受来源撤回影响。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_copy_49', name: 'storyos_read_material', arguments: JSON.stringify({ materialId: copyId }) }] })
      llm.chatQueue.push({ text: '独立副本仍可读。' })
      const copyRun = await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '读一下我自己的独立副本。' })
      assert.equal(copyRun.run.status, 'done', copyRun.run.error)
      const copyTc = toolCalls(copyRun.run, 'storyos_read_material')[0]
      assert.ok(copyTc && !copyTc.isError, '独立副本应可读')
      assertPresent(JSON.stringify(copyTc.result), [phrase], '独立副本正文')
      // 该独立副本回复之后不被当作撤回来源隐藏。
      llm.chatQueue.push({ text: '后续普通回复。' })
      await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '继续。' })
      assertPresent(blob(lastChatRequest(llm)!), ['独立副本仍可读。'], '独立副本派生回复仍随历史')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 撤回方法借用：借用有效期内产生的旧助手回复在撤回后整条退出模型历史，当前方法提示也不再注入', async () => {
  const dir = fresh('storyos-r49-revoked-method-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const src = rt.works.createWork({ title: '方法来源书_R49' })
      const target = makeWorkConv(rt, '方法借用书_R49')
      const method = rt.r43.learning.saveMethod(src.workId, { title: '借用方法标题_METHOD_TITLE_49', purpose: '借用方法用途 METHOD_PURPOSE_SECRET_49', steps: ['步骤_METHOD_STEP_SECRET_49'] })
      const granted = rt.r43.learning.grantMethod(method.id, target.wid, 'borrow')
      llm.chatQueue.push({ text: '助手旧回复提到方法内容 METHOD_REPLY_SECRET_49。' })
      const first = await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '按借来的方法聊聊。' })
      assert.equal(first.run.status, 'done', first.run.error)
      assertPresent(blob(lastChatRequest(llm)!), ['METHOD_PURPOSE_SECRET_49', 'METHOD_STEP_SECRET_49'], '借用时的方法提示')
      rt.r43.learning.revokeMethodLicense(granted.license.id)
      assert.equal(rt.r43.learning.effectiveMethods(target.wid).length, 0)
      llm.chatQueue.push({ text: '撤回后的普通回复。' })
      await sendChat(rt, { workId: target.wid, conversationId: target.conv, text: '撤回借用后继续。' })
      const req = lastChatRequest(llm)!
      assertAbsent(blob(req), ['METHOD_PURPOSE_SECRET_49', 'METHOD_STEP_SECRET_49', 'METHOD_REPLY_SECRET_49'], '撤回方法借用后的请求')
      assert.ok(!String(req.request.system || '').includes('借用方法标题_METHOD_TITLE_49'))
      assertPresent(blob(req), ['撤回借用后继续。'], '作者新消息')
      const local = rt.store.one('SELECT content FROM messages WHERE id=?', first.sent.assistantMessageId)
      assertPresent(local.content, ['METHOD_REPLY_SECRET_49'], '本机旧回复原文保留')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
