import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, waitFor, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B } from './helpers.ts'
import { startApi } from './review-fix-helpers.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

test('R49 三回合任务一：待确认建议记录创建时接收方/代次快照；切乙、切回甲(代次增)、重启、旧行缺快照 confirm 均 409 ACTION_RECEIVER_CHANGED 零副作用零模型请求；reject 可清理', async () => {
  const dir = fresh('storyos-r49-action-stale-')
  try {
    const llm = new R49Llm(); let rt = makeRuntime(dir, llm, { r45Standalone: false }); let srv = await startApi(rt)
    try {
      const { wid, conv } = makeWorkConv(rt, '合成旧卡跨服务失效作品')
      const countMandates = () => Number(rt.store.one('SELECT COUNT(*) AS n FROM mandates WHERE work_id=?', wid).n)
      const countPrefs = () => Number(rt.store.one('SELECT COUNT(*) AS n FROM preferences WHERE work_id=? OR scope=\'global\'', wid).n)
      // 甲首答 → 作者选中其中一段带入下一条消息（无附件，只有 carriedExcerpts）。
      llm.chatQueue.push({ text: '甲的旧回复 MARK_CARRY_ACTION_A_49 只取这一段。' })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '先给我一句开头。' })
      assert.equal(first.run.status, 'done', first.run.error)
      const aMsg = first.sent.assistantMessageId; const excerpt = 'MARK_CARRY_ACTION_A_49 只取这一段。'
      const prefsBefore = countPrefs()
      // 受保护类别工具（长期偏好）生成待确认建议；来源快照取该用户消息 meta。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_action_pending_carry_49', name: 'storyos_remember_preference', arguments: JSON.stringify({ kind: 'ban_expression', content: '待确认偏好_CARRY_ACTION_49', scope: 'work' }) }] })
      llm.chatQueue.push({ text: '这条偏好建议等你确认。' })
      const pend = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: aMsg, text: excerpt }], text: '按这个选段，并记住一个偏好。' })
      assert.equal(pend.run.status, 'done', pend.run.error)
      assert.equal(pend.run.pendingActions.length, 1); assert.equal(countPrefs(), prefsBefore)
      const pa = pend.run.pendingActions[0]; assert.equal(pa.status, 'pending'); assert.equal(pa.stale, false); assert.equal(pa.staleReason, null)
      const ctx1 = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', pend.sent.userMessageId).context_json)
      assert.equal(ctx1.carriedExcerpts.length, 1); assert.equal(ctx1.dialogueMaterials.materials.length, 0, '本条消息没有附件，只有带入的旧助手选段'); assert.equal(ctx1.dialogueMaterials.readback.binding.pins.length, 0)
      const row1 = rt.store.one('SELECT * FROM r49_author_actions WHERE id=?', pa.actionId)
      assert.equal(row1.receiver_id, RECEIVER_A); assert.equal(Number(row1.receiver_confirmed), 1); assert.equal(Number(row1.receiver_generation), 1); assert.ok(row1.receiver_basis)
      // 切乙：动作视图 stale=receiver_changed；confirm 在 handler/模型前被权威拒绝且不改状态、不产生副作用。
      llm.setReceiver(RECEIVER_B); const callsBeforeB = llm.receiverLog.length
      const listB = await srv.api('GET', '/works/' + wid + '/author-actions?status=pending')
      assert.equal(listB.status, 200); const listed = listB.json.data.actions.find((x: any) => x.actionId === pa.actionId)
      assert.ok(listed); assert.equal(listed.stale, true); assert.equal(listed.staleReason, 'receiver_changed'); assert.match(listed.staleMessage, /接收方或授权版本已变化|已失效/); assert.equal(listed.status, 'pending')
      assert.equal(llm.receiverLog.length, callsBeforeB)
      const confB = await srv.api('POST', '/author-actions/' + pa.actionId + '/confirm')
      assert.equal(confB.status, 409, JSON.stringify(confB.json).slice(0, 500)); assert.equal(confB.json.error.code, 'ACTION_RECEIVER_CHANGED'); assert.match(confB.json.error.message, /接收方或授权版本已变化/); assert.equal(confB.json.error.details.stale, true); assert.equal(confB.json.error.details.staleReason, 'receiver_changed')
      assert.equal(llm.receiverLog.length, callsBeforeB, 'stale confirm 不调用任何模型')
      assert.equal(countPrefs(), prefsBefore, 'stale confirm 不写偏好'); assert.equal(countMandates(), 0)
      assert.equal(rt.store.one('SELECT status FROM r49_author_actions WHERE id=?', pa.actionId).status, 'pending', 'stale 保留 pending+computed stale，不标 failed')
      const runAfterB = rt.agent.getRun(pend.sent.runId); assert.equal(runAfterB.pendingActions[0].stale, true); assert.equal(runAfterB.pendingActions[0].staleReason, 'receiver_changed')
      // 切回甲：先得到当前新代次 3 的甲新回复，用新选段+新委托生成第二条有效建议（同接收方同代次不 stale）。
      llm.setReceiver(RECEIVER_A)
      llm.chatQueue.push({ text: '甲回到原服务后的新回复 MARK_CARRY_ACTION_A2_49 新段。' })
      const back = await sendChat(rt, { workId: wid, conversationId: conv, text: '换回甲后新聊一句。' })
      assert.equal(back.run.status, 'done', back.run.error)
      const metaA2 = JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', back.sent.assistantMessageId).meta_json)
      assert.equal(metaA2.receiverId, RECEIVER_A); assert.equal(metaA2.receiverGeneration, 3, 'A→B→A 后代次递增')
      const a2Msg = back.sent.assistantMessageId; const excerptA2 = 'MARK_CARRY_ACTION_A2_49 新段。'
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_action_pending2_49', name: 'storyos_create_mandate', arguments: JSON.stringify({ deliverable: '换回后新委托_CARRY_ACTION2_49' }) }] })
      llm.chatQueue.push({ text: '新的持续托付等你确认。' })
      const pend2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: a2Msg, text: excerptA2 }], text: '用这个新选段发起一份托付。' })
      assert.equal(pend2.run.status, 'done', pend2.run.error)
      const pa2 = pend2.run.pendingActions[0]; assert.equal(pa2.status, 'pending'); assert.equal(pa2.stale, false); assert.equal(pa2.staleReason, null)
      const row2 = rt.store.one('SELECT * FROM r49_author_actions WHERE id=?', pa2.actionId)
      assert.equal(row2.receiver_id, RECEIVER_A); assert.equal(Number(row2.receiver_generation), 3)
      // 切乙：旧卡1仍 stale；新卡2也因接收方改变 stale，confirm 409 零 mandate/零请求。
      llm.setReceiver(RECEIVER_B)
      const hB = await srv.api('GET', '/health'); assert.equal(hB.json.data.deliveryReceiver.id, RECEIVER_B); assert.equal(hB.json.data.receiverGeneration, 4)
      const callsBefore2 = llm.receiverLog.length
      const conf2B = await srv.api('POST', '/author-actions/' + pa2.actionId + '/confirm')
      assert.equal(conf2B.status, 409); assert.equal(conf2B.json.error.code, 'ACTION_RECEIVER_CHANGED'); assert.equal(conf2B.json.error.details.staleReason, 'receiver_changed')
      assert.equal(countMandates(), 0); assert.equal(llm.receiverLog.length, callsBefore2)
      assert.equal(rt.store.one('SELECT status FROM r49_author_actions WHERE id=?', pa2.actionId).status, 'pending')
      // 切回甲（代次 5）：即使接收方 id 与卡2快照相同，代次已变，旧卡仍不可确认。
      llm.setReceiver(RECEIVER_A); const hA = await srv.api('GET', '/health'); assert.equal(hA.json.data.receiverGeneration, 5)
      const conf2A = await srv.api('POST', '/author-actions/' + pa2.actionId + '/confirm')
      assert.equal(conf2A.status, 409); assert.equal(conf2A.json.error.code, 'ACTION_RECEIVER_CHANGED')
      assert.equal(countMandates(), 0); assert.equal(llm.receiverLog.length, callsBefore2)
      const listA = await srv.api('GET', '/works/' + wid + '/author-actions?status=pending')
      assert.equal(listA.json.data.actions.find((x: any) => x.actionId === pa2.actionId).stale, true)
      // 失效旧卡可由作者 reject 清理（不执行）。
      const rej1 = await srv.api('POST', '/author-actions/' + pa.actionId + '/reject'); assert.equal(rej1.status, 200); assert.equal(rej1.json.data.action.status, 'rejected')
      const confRej = await srv.api('POST', '/author-actions/' + pa.actionId + '/confirm'); assert.equal(confRej.status, 409); assert.equal(confRej.json.error.code, 'ACTION_ALREADY_REJECTED')
    } finally { await srv.close(); rt.cleanup() }
    // 重启同库同配置甲（代次保持 5）：卡2快照 3，仍 stale；零请求、零 mandate。
    const llm2 = new R49Llm(); llm2.setReceiver(RECEIVER_A)
    rt = makeRuntime(dir, llm2, { r45Standalone: false }); srv = await startApi(rt)
    try {
      const { wid, conv } = { wid: rt.works.listWorks()[0].id, conv: rt.works.listWorks()[0] ? null : null } as any
      const allActions = rt.store.all('SELECT * FROM r49_author_actions ORDER BY created_at')
      const pa2Row = allActions.find((r: any) => r.status === 'pending' && r.tool === 'storyos_create_mandate')
      assert.ok(pa2Row, '重新打开后旧 pending 卡仍在库')
      const v = rt.agent.getAuthorAction(pa2Row.id); assert.equal(v.stale, true); assert.equal(v.staleReason, 'receiver_changed')
      const confRestart = await srv.api('POST', '/author-actions/' + pa2Row.id + '/confirm')
      assert.equal(confRestart.status, 409); assert.equal(confRestart.json.error.code, 'ACTION_RECEIVER_CHANGED')
      assert.equal(llm2.receiverLog.length, 0, '重启后 stale 确认零模型请求')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM mandates').n), 0, '重启后 stale 确认零托付写入')
      // 旧行无接收方/代次快照（旧库迁移或旧记录）：fail-closed unrecorded。
      const now = new Date().toISOString()
      rt.store.run("INSERT INTO r49_author_actions(id,run_id,conversation_id,work_id,user_message_id,tool,args_json,args_hash,status,title,summary,confirm_label,details_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", 'act_legacy_unrecorded_49', 'run_legacy_49', pa2Row.conversation_id, pa2Row.work_id, null, 'storyos_create_mandate', JSON.stringify({ deliverable: '旧卡无快照' }), 'legacy_hash_49', 'pending', '建立旧托付？', '旧记录无接收方快照。', '建立托付', '{}', now)
      const legacyView = rt.agent.getAuthorAction('act_legacy_unrecorded_49')
      assert.equal(legacyView.status, 'pending'); assert.equal(legacyView.stale, true); assert.equal(legacyView.staleReason, 'unrecorded'); assert.match(legacyView.staleMessage, /没有记录当初的接收方|授权版本/)
      const legacyList = await srv.api('GET', '/works/' + pa2Row.work_id + '/author-actions?status=pending')
      assert.ok(legacyList.json.data.actions.some((x: any) => x.actionId === 'act_legacy_unrecorded_49' && x.stale === true && x.staleReason === 'unrecorded'))
      const legacyConf = await srv.api('POST', '/author-actions/act_legacy_unrecorded_49/confirm')
      assert.equal(legacyConf.status, 409); assert.equal(legacyConf.json.error.code, 'ACTION_RECEIVER_CHANGED'); assert.equal(legacyConf.json.error.details.staleReason, 'unrecorded')
      assert.equal(llm2.receiverLog.length, 0); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM mandates').n), 0)
      assert.equal(rt.store.one('SELECT status FROM r49_author_actions WHERE id=?', 'act_legacy_unrecorded_49').status, 'pending')
      const legRej = await srv.api('POST', '/author-actions/act_legacy_unrecorded_49/reject'); assert.equal(legRej.status, 200); assert.equal(legRej.json.data.action.status, 'rejected')
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 三回合任务一：直接候选仅带旧助手选段（无附件/pins）真正发送门禁——切乙重试暂停零请求，切回甲/重启不复活；旧稿/作者续写可读保留导出；切乙后新选段新委托新代次正常直接执行', async () => {
  const dir = fresh('storyos-r49-carried-batch-gate-'); const exportParent = fresh('storyos-r49-export-')
  try {
    const llm = new R49Llm(); let rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成携带选段候选门禁作品')
      const countCandCalls = (l: any = llm) => l.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length
      // 甲给出源回复，作者明确选段；下一条消息只带选段（无附件）。
      llm.chatQueue.push({ text: '甲的首答 MARK_CARRY_BATCH_A_49 选段原文。' })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '先给一句开头。' })
      assert.equal(first.run.status, 'done', first.run.error)
      const aMsg = first.sent.assistantMessageId; const excerpt = 'MARK_CARRY_BATCH_A_49 选段原文。'
      // 作者明确委托一版：start_draft_batch 直接执行（新策略不弹确认卡），内部写稿自主完成。
      llm.candidateTexts.push('甲初稿_CARRY_BATCH_DONE_49。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_batch_carry_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '只按作者带入的选段写一版。' }) }] })
      llm.chatQueue.push({ text: '已按你带入的选段开始写一版。' })
      const start = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: aMsg, text: excerpt }], text: '按这个选段直接写一版。' })
      assert.equal(start.run.status, 'done', start.run.error); assert.equal(start.run.pendingActions.length, 0)
      const tc = toolCalls(start.run, 'storyos_start_draft_batch')[0]; assert.ok(tc && !tc.isError, JSON.stringify(tc).slice(0, 600))
      const batchId = tc.result.batchId; assert.ok(batchId)
      await waitFor(() => { const cs = rt.store.all('SELECT status FROM candidates WHERE batch_id=?', batchId); return cs.length === 1 && cs[0].status === 'done' }, 12000, 'carried direct candidate done')
      assert.equal(countCandCalls(), 1, '一版一次独立写稿，无确认卡')
      const cand = rt.store.one('SELECT * FROM candidates WHERE batch_id=?', batchId); const candId = cand.id
      assertPresent(String(cand.final_text), ['CARRY_BATCH_DONE_49'], '首版候选成稿')
      const batchMeta: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json)
      assert.ok(Array.isArray(batchMeta.authorReferences?.carriedExcerpts) && batchMeta.authorReferences.carriedExcerpts.length === 1, '冻结作者引用含 carriedExcerpts')
      assert.equal(batchMeta.authorReferences.dialogueMaterials.materials.length, 0, '本条没有附件'); assert.equal(batchMeta.authorReferences.dialogueMaterials.readback.binding.pins.length, 0)
      const sr = batchMeta.authorReferences.carriedExcerpts[0].sourceReceiver
      assert.deepEqual({ id: sr.id, confirmed: sr.confirmed, generation: sr.generation }, { id: RECEIVER_A, confirmed: true, generation: 1 })
      const candReq = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').at(-1)!
      const candReqText = JSON.stringify(candReq.request)
      assertPresent(candReqText, [excerpt], '写稿端真实收到作者带入的选段')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0)
      // 同接收方正常多步/接着写：作者手改工作草稿后 retry 直接续写，不弹卡、保留旧草稿版本。
      rt.explore.saveAuthorDraft(candId, { text: '作者同接收方手改续写_LOCAL_CONT_49。' })
      assert.equal(rt.explore.candidateView(candId).workingDraft, true)
      llm.candidateTexts.push('同接收方续写完成_CARRY_CONTINUED_49。')
      assert.equal(rt.explore.retryCandidate(candId).attempt, 2)
      await waitFor(() => rt.store.one('SELECT status FROM candidates WHERE id=?', candId).status === 'done', 12000, 'same-receiver continuation done')
      assertPresent(String(rt.store.one('SELECT final_text FROM candidates WHERE id=?', candId).final_text), ['CARRY_CONTINUED_49'], '同接收方续写结果')
      assert.equal(countCandCalls(), 2)
      const contView: any = rt.explore.candidateView(candId, { includeDraftVersionContent: true } as any)
      assert.ok(contView.draftVersions.some((v: any) => v.source === 'author_edit' && v.content === '作者同接收方手改续写_LOCAL_CONT_49。'), '作者工作草稿版本保留')
      // 再留下作者亲手续写工作草稿（模拟旧稿成果），随后切乙。
      rt.explore.saveAuthorDraft(candId, { text: '作者旧稿保留_LOCAL_KEEP_49 不删除。' })
      const keptView: any = rt.explore.candidateView(candId, { includeDraftVersionContent: true } as any)
      assert.equal(keptView.workingDraft, true); assert.match(String(keptView.readableDraft), /LOCAL_KEEP_49/)
      const beforeSwitchCalls = llm.receiverLog.length
      llm.setReceiver(RECEIVER_B)
      // 切乙后重试旧批次：真正发送前门禁暂停，返回 CARRIED_EXCERPT_RECEIVER_CHANGED，乙零请求、旧稿仍在。
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'CARRIED_EXCERPT_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, beforeSwitchCalls, '切乙重试零模型请求')
      const pausedMeta: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json)
      assert.equal(pausedMeta.materialAuthorizationPaused?.reason, 'carried_excerpt_receiver_changed')
      assert.equal(rt.store.one('SELECT status FROM candidates WHERE id=?', candId).status, 'done', '被拒重试不改旧版状态')
      const afterBlockView: any = rt.explore.candidateView(candId, { includeDraftVersionContent: true } as any)
      assert.equal(afterBlockView.workingDraft, true); assert.match(String(afterBlockView.readableDraft), /LOCAL_KEEP_49/); assert.ok(afterBlockView.draftVersions.some((v: any) => v.source === 'author_edit' && v.content === '作者旧稿保留_LOCAL_KEEP_49 不删除。'))
      // 同乙后续重试：持久暂停仍拒绝，零请求。
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      assert.equal(llm.receiverLog.length, beforeSwitchCalls)
      // 切回甲（代次增）：不复活；仍零请求。
      llm.setReceiver(RECEIVER_A)
      llm.chatQueue.push({ text: '换回甲后普通回复。' })
      const backA = await sendChat(rt, { workId: wid, conversationId: conv, text: '换回甲了。' })
      assert.equal(backA.run.status, 'done', backA.run.error)
      const callsBeforeBackRetry = llm.receiverLog.length
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      assert.equal(llm.receiverLog.length, callsBeforeBackRetry, '换回甲后仍不复活、零请求')
      // 切乙后新选择/新的委托在新代次直接执行：新会话乙回复→带入其选段→一版候选正常完成且不夹带旧甲选段。
      llm.setReceiver(RECEIVER_B)
      const convB = rt.agent.createConversation({ workId: wid, title: '乙的新代次会话' }).id
      llm.chatQueue.push({ text: '乙的新回复 MARK_CARRY_BATCH_B_49 新的选段。' })
      const bFirst = await sendChat(rt, { workId: wid, conversationId: convB, text: '乙这边新聊一句。' })
      assert.equal(bFirst.run.status, 'done', bFirst.run.error)
      const bMsg = bFirst.sent.assistantMessageId; const bExcerpt = 'MARK_CARRY_BATCH_B_49 新的选段。'
      const metaB = JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', bMsg).meta_json)
      assert.equal(metaB.receiverId, RECEIVER_B); assert.equal(metaB.receiverGeneration, 4)
      llm.candidateTexts.push('乙新委托候选_CARRY_BATCH_B_DONE_49。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_batch_b_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '只按乙的新选段写一版。' }) }] })
      llm.chatQueue.push({ text: '乙的新一版已开始写。' })
      const bStart = await sendChat(rt, { workId: wid, conversationId: convB, carriedExcerpts: [{ messageId: bMsg, text: bExcerpt }], text: '按乙这个新选段直接写一版。' })
      assert.equal(bStart.run.status, 'done', bStart.run.error); assert.equal(bStart.run.pendingActions.length, 0)
      const bTc = toolCalls(bStart.run, 'storyos_start_draft_batch')[0]; assert.ok(bTc && !bTc.isError, JSON.stringify(bTc).slice(0, 600))
      const batchB = bTc.result.batchId; await waitFor(() => { const cs = rt.store.all('SELECT status FROM candidates WHERE batch_id=?', batchB); return cs.length === 1 && cs[0].status === 'done' }, 12000, 'B new delegated candidate done')
      assert.equal(countCandCalls(), 3, '乙新委托按新代次正常直接写稿（累计第三次候选调用）')
      const metaBBatch: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchB).meta_json)
      assert.equal(metaBBatch.materialAuthorizationPaused, undefined, '新委托不受旧暂停影响')
      const srB = metaBBatch.authorReferences.carriedExcerpts[0].sourceReceiver; assert.deepEqual({ id: srB.id, confirmed: srB.confirmed, generation: srB.generation }, { id: RECEIVER_B, confirmed: true, generation: 4 })
      const newCandReq = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').at(-1)!
      const newCandText = JSON.stringify(newCandReq.request)
      assertPresent(newCandText, [bExcerpt], '乙新写稿端收到新选段')
      assertAbsent(newCandText, ['MARK_CARRY_BATCH_A_49 选段原文。', 'LOCAL_KEEP_49'], '乙新委托不夹带旧甲选段/旧工作草稿')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0)
    } finally { rt.cleanup() }
    // 重启同库（同乙配置）：旧暂停批次仍不可重试，零候选请求；旧稿/版本/导出保留。
    const llm2 = new R49Llm(); llm2.setReceiver(RECEIVER_B); rt = makeRuntime(dir, llm2, { r45Standalone: false })
    try {
      const oldBatch = rt.store.one("SELECT id FROM batches WHERE work_id=(SELECT work_id FROM batches ORDER BY created_at LIMIT 1) AND meta_json LIKE '%carried_excerpt_receiver_changed%' ORDER BY created_at LIMIT 1")
      assert.ok(oldBatch, '暂停批次元数据重启后仍在')
      const oldCand = rt.store.one('SELECT id FROM candidates WHERE batch_id=? ORDER BY idx LIMIT 1', oldBatch.id)
      assert.throws(() => rt.explore.retryCandidate(oldCand.id), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      assert.equal(llm2.receiverLog.length, 0, '重启后旧批次重试零模型请求')
      const metaAfterRestart: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', oldBatch.id).meta_json)
      assert.equal(metaAfterRestart.materialAuthorizationPaused?.reason, 'carried_excerpt_receiver_changed')
      assert.ok(Array.isArray(metaAfterRestart.authorReferences?.carriedExcerpts) && metaAfterRestart.authorReferences.carriedExcerpts[0].sourceReceiver.id === RECEIVER_A, '旧批次来源元数据保留')
      const viewAfterRestart: any = rt.explore.candidateView(oldCand.id, { includeDraftVersionContent: true } as any)
      assert.equal(viewAfterRestart.workingDraft, true); assert.match(String(viewAfterRestart.readableDraft), /LOCAL_KEEP_49/)
      assert.ok(viewAfterRestart.draftVersions.some((v: any) => v.source === 'author_edit' && v.content === '作者旧稿保留_LOCAL_KEEP_49 不删除。'), '重启后作者手改稿版本完整可读')
      assert.match(String(viewAfterRestart.final_text || rt.store.one('SELECT final_text FROM candidates WHERE id=?', oldCand.id).final_text), /CARRY_CONTINUED_49/, '旧成稿仍保留')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions').n), 0)
      // 导出/备份保留旧稿（备份数据库文件落盘）。
      const backupDir = join(exportParent, 'backup')
      const bk = rt.works.backupTo(backupDir); assert.ok(bk.files.includes('storyos.sqlite3')); assert.ok(existsSync(join(backupDir, 'storyos.sqlite3')))
    } finally { rt.cleanup() }
  } finally { scrub(dir); scrub(exportParent) }
})

test('R49 三回合任务一：缺少 sourceReceiver/代次的旧选段批次与旧版 r49_author_actions 无快照行 fail-closed；表自动 ALTER 补列', async () => {
  // (a) 旧批次引用只有 receiver 没有 sourceReceiver：首轮写稿前即暂停/失败，零模型请求。
  const dir = fresh('storyos-r49-unrecorded-batch-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成缺来源选段批次')
      llm.candidateTexts.push('不应被调用_UNRECORDED_49。')
      const created = rt.explore.createBatch({ workId: wid, conversationId: conv, scope: 'direction', versions: 1, instruction: '旧资料携带', extraMeta: { authorReferences: { carriedExcerpts: [{ sourceMessageId: 'msg_legacy_unrecorded_49', text: '旧选段无来源元数据_UNRECORDED_TEXT_49', receiver: { id: RECEIVER_A, confirmed: true, basis: 'legacy-old' } }] } } })
      const b = await rt.explore.waitForBatch(created.batch.id, 8000)
      const c = b.candidates[0]
      assert.equal(c.status, 'failed', JSON.stringify(c).slice(0, 500)); const rawC = rt.store.one('SELECT error_code, error FROM candidates WHERE id=?', c.id); assert.equal(rawC.error_code, 'CARRIED_EXCERPT_RECEIVER_UNRECORDED', JSON.stringify(rawC))
      assert.match(String(c.error), /缺少.*接收方|授权版本|选段/)
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, 0, '缺来源选段不得调用写稿模型')
      const meta: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', created.batch.id).meta_json)
      assert.equal(meta.materialAuthorizationPaused?.reason, 'carried_excerpt_unrecorded')
      const retry = assert.throws(() => rt.explore.retryCandidate(c.id), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, 0)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
  // (b) 旧库 r49_author_actions 表（无新列）自动 ALTER，旧行缺快照 stale unrecorded、confirm 409 零写入。
  const dir2 = fresh('storyos-r49-action-migrate-')
  try {
    const store = new StoryStore({ dataDir: dir2 })
    try {
      store.run("CREATE TABLE r49_author_actions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT, work_id TEXT, user_message_id TEXT, tool TEXT NOT NULL, tool_call_id TEXT, action_key TEXT, args_json TEXT NOT NULL DEFAULT '{}', args_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', confirm_label TEXT NOT NULL DEFAULT '', details_json TEXT NOT NULL DEFAULT '{}', result_json TEXT, result_summary TEXT, effects_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, decided_at TEXT, executed_at TEXT, error_code TEXT, error TEXT, UNIQUE(run_id, tool, args_hash))")
      store.run("INSERT INTO r49_author_actions(id,run_id,work_id,tool,args_json,args_hash,status,title,summary,confirm_label,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'act_old_schema_49', 'run_old_49', 'work_old_49', 'storyos_create_mandate', '{"deliverable":"旧表行"}', 'hash_old_schema_49', 'pending', '建立旧托付？', '旧表没有接收方快照。', '建立托付', new Date().toISOString())
    } finally { store.close() }
    const llm = new R49Llm(); const rt = makeRuntime(dir2, llm, { r45Standalone: false })
    try {
      const cols = new Set(rt.store.all('PRAGMA table_info(r49_author_actions)').map((c: any) => String(c.name)))
      for (const n of ['receiver_id', 'receiver_confirmed', 'receiver_generation', 'receiver_basis']) assert.ok(cols.has(n), 'ALTER 补列 ' + n)
      const v = rt.agent.getAuthorAction('act_old_schema_49')
      assert.equal(v.stale, true); assert.equal(v.staleReason, 'unrecorded'); assert.equal(v.status, 'pending')
      await assert.rejects(() => rt.agent.confirmAuthorAction('act_old_schema_49'), (e: any) => e.code === 'ACTION_RECEIVER_CHANGED' && e.status === 409)
      assert.equal(llm.receiverLog.length, 0); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM mandates').n), 0)
      assert.equal(rt.store.one('SELECT status FROM r49_author_actions WHERE id=?', 'act_old_schema_49').status, 'pending')
      const rej = rt.agent.rejectAuthorAction('act_old_schema_49'); assert.equal(rej.action.status, 'rejected')
    } finally { rt.cleanup() }
  } finally { scrub(dir2) }
})
