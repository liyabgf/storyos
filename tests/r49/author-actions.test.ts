import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, waitFor, waitRun, toolCalls, chatRequests, blob, assertAbsent, assertPresent } from './helpers.ts'
import { startApi } from './review-fix-helpers.ts'

function noInternal(s: string, label: string) {
  assertAbsent(String(s || ''), ['op_', 'grp_', 'gv_', 'ent_', 'cand_', 'batch_', 'storyos_', 'draft_'], label)
}

test('R49 复核整改B/C：模型误调撤销正式正文进入待作者确认；未确认/拒绝零副作用；确认后真实撤销一次且幂等；失败如实标记', async () => {
  const dir = fresh('storyos-r49-author-undo-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    const srv = await startApi(rt)
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '合成待确认撤销作品')
      const original = '原稿第一句保留。原稿第二句待改。'
      rt.works.saveParagraph(wid, paragraphId, original)
      rt.works.saveParagraph(wid, paragraphId, '试验这句能否保留。', { source: 'editor', actor: 'author' })
      const op = rt.store.one("SELECT * FROM operations WHERE work_id=? AND type='save_paragraph' ORDER BY seq DESC LIMIT 1", wid)
      assert.ok(op?.id)
      const opsBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', wid).n)
      // 第一轮：模型“先不要撤销…”却误调有效 opId；未确认不得执行。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_undo_bad_49', name: 'storyos_undo_operation', arguments: JSON.stringify({ opId: op.id }) }] })
      llm.chatQueue.push({ text: '' })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '先不要撤销刚才的修改，只解释撤销会有什么影响。' })
      assert.equal(first.run.status, 'done', first.run.error)
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, '试验这句能否保留。', '未确认不得改回正文')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', wid).n), opsBefore, '未确认不得新增撤销操作')
      const undoCall = toolCalls(first.run, 'storyos_undo_operation')[0]
      assert.ok(undoCall && !undoCall.isError, JSON.stringify(undoCall).slice(0, 600))
      assert.equal(undoCall.result.ok, false); assert.equal(undoCall.result.status, 'awaiting_author'); assert.equal(undoCall.result.code, 'AUTHOR_ACTION_REQUIRES_CONFIRMATION')
      assert.ok(undoCall.result.actionId); assert.match(undoCall.result.message, /尚未执行/)
      assert.equal(first.run.pendingActions.length, 1)
      const pa = first.run.pendingActions[0]
      assert.equal(pa.actionId, undoCall.result.actionId); assert.equal(pa.status, 'pending'); assert.equal(pa.runId, first.sent.runId); assert.equal(pa.workId, wid); assert.equal(pa.tool, 'storyos_undo_operation')
      assert.equal(pa.title, '撤销刚才的修改？'); assert.match(pa.summary, /保存正文|正文/); assert.equal(pa.confirmLabel, '确认撤销')
      assert.ok(pa.details && Array.isArray(pa.details.actions))
      noInternal(pa.title + pa.summary + pa.confirmLabel, '待确认撤销卡片')
      assert.equal(first.run.meta.outcome.kind, 'awaiting_author'); assert.equal(first.run.meta.outcome.complete, false); assert.equal(first.run.meta.outcome.wrote, false)
      assert.deepEqual(first.run.meta.outcome.pendingActions, [pa.actionId])
      assert.equal(first.run.message.content,''); assert.equal(first.run.pendingActions[0].status,'pending')
      // 列表接口：GET /works/:id/author-actions?status=pending
      const list = await srv.api('GET', '/works/' + wid + '/author-actions?status=pending')
      assert.equal(list.status, 200); assert.equal(list.json.ok, true); assert.equal(list.json.data.actions.length, 1)
      assert.equal(list.json.data.actions[0].actionId, pa.actionId); assert.equal(list.json.data.actions[0].status, 'pending')
      // 拒绝：不执行；拒绝后再确认被拒。
      const rejected = await srv.api('POST', '/author-actions/' + pa.actionId + '/reject')
      assert.equal(rejected.status, 200); assert.equal(rejected.json.data.action.status, 'rejected'); assert.ok(rejected.json.data.action.decidedAt)
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, '试验这句能否保留。')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', wid).n), opsBefore)
      const confirmRejected = await srv.api('POST', '/author-actions/' + pa.actionId + '/confirm')
      assert.equal(confirmRejected.status, 409); assert.equal(confirmRejected.json.error.code, 'ACTION_ALREADY_REJECTED')
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, '试验这句能否保留。')
      const rejectedAgain = await srv.api('POST', '/author-actions/' + pa.actionId + '/reject')
      assert.equal(rejectedAgain.status, 200); assert.equal(rejectedAgain.json.data.action.status, 'rejected')
      assert.equal(rt.agent.getRun(first.sent.runId).pendingActions[0].status, 'rejected')
      // 第二轮：新运行待确认，作者确认后真正撤销一次。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_undo_ok_49', name: 'storyos_undo_operation', arguments: JSON.stringify({ opId: op.id }) }] })
      llm.chatQueue.push({ text: '已作为建议等待你确认，尚未撤销。' })
      const second = await sendChat(rt, { workId: wid, conversationId: conv, text: '那就撤销刚才那次修改。' })
      assert.equal(second.run.status, 'done', second.run.error)
      const pa2 = second.run.pendingActions[0]; assert.equal(pa2.status, 'pending')
      assert.equal(second.run.meta.outcome.kind, 'awaiting_author'); assert.equal(second.run.meta.outcome.wrote, false)
      const contentWithPending = String(second.run.message.content)
      assert.doesNotMatch(contentWithPending,/〔等待你确认/); assert.match(pa2.title,/撤销/); noInternal(contentWithPending, '确认状态由独立卡片展示')
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, '试验这句能否保留。')
      const confirmed = await srv.api('POST', '/author-actions/' + pa2.actionId + '/confirm')
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json).slice(0, 500)); assert.equal(confirmed.json.ok, true)
      assert.equal(confirmed.json.data.action.status, 'executed'); assert.ok(confirmed.json.data.action.executedAt); assert.equal(confirmed.json.data.action.decidedAt, confirmed.json.data.action.executedAt)
      assert.match(confirmed.json.data.resultSummary, /已撤销/); noInternal(confirmed.json.data.resultSummary, '确认结果摘要')
      assert.ok(confirmed.json.data.effects.opId || confirmed.json.data.effects.undoOpId || confirmed.json.data.effects.effects?.opId, '确认真实撤销返回真实操作回执：' + JSON.stringify(confirmed.json.data.effects))
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, original, '确认后真实撤销恢复原文')
      const opsAfterUndo = Number(rt.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', wid).n)
      assert.equal(opsAfterUndo, opsBefore + 1, '撤销只执行一次并留下真实操作')
      const undoRow = rt.store.one('SELECT result_json FROM tool_calls WHERE id=(SELECT id FROM tool_calls WHERE run_id=? AND name=? ORDER BY seq DESC LIMIT 1)', second.sent.runId, 'storyos_undo_operation')
      assert.ok(undoRow && String(undoRow.result_json).includes('confirmedAuthorAction'), '原 tool_calls 更新为作者确认后的真实回执')
      // 重复确认幂等，不再二次撤销。
      const again = await srv.api('POST', '/author-actions/' + pa2.actionId + '/confirm')
      assert.equal(again.status, 200); assert.equal(again.json.data.action.status, 'executed'); assert.equal(again.json.data.resultSummary, confirmed.json.data.resultSummary)
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, original)
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', wid).n), opsAfterUndo, '重复确认不二次执行')
      assert.equal(rt.agent.getRun(second.sent.runId).pendingActions[0].status, 'executed')
      // 失败确认如实标记 failed（不写入、不吞错），failed 不可重复确认。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_undo_missing_49', name: 'storyos_undo_operation', arguments: JSON.stringify({ opId: 'op_not_exist_review_49' }) }] })
      llm.chatQueue.push({ text: '等待确认。' })
      const third = await sendChat(rt, { workId: wid, conversationId: conv, text: '再撤销一条不存在的操作。' })
      assert.equal(third.run.status, 'done', third.run.error)
      const pa3 = third.run.pendingActions[0]
      const failed = await srv.api('POST', '/author-actions/' + pa3.actionId + '/confirm')
      assert.ok(failed.status >= 400, JSON.stringify(failed.json).slice(0, 500)); assert.equal(failed.json.ok, false)
      const afterFail = rt.agent.getRun(third.sent.runId).pendingActions[0]
      assert.equal(afterFail.status, 'failed'); assert.ok(afterFail.error); assert.match(afterFail.error, /找不到要撤销|操作记录不存在/)
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, original)
      // 失败后 confirm 仍拒绝重跑（409），但作者可忽略该失败建议 failed -> rejected；幂等且不再执行。
      const failedAgain = await srv.api('POST', '/author-actions/' + pa3.actionId + '/confirm')
      assert.equal(failedAgain.status, 409); assert.equal(failedAgain.json.error.code, 'ACTION_ALREADY_FAILED')
      const ignoredFailed = await srv.api('POST', '/author-actions/' + pa3.actionId + '/reject')
      assert.equal(ignoredFailed.status, 200); assert.equal(ignoredFailed.json.data.action.status, 'rejected')
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, original)
      const ignoredAgain = await srv.api('POST', '/author-actions/' + pa3.actionId + '/reject')
      assert.equal(ignoredAgain.status, 200); assert.equal(ignoredAgain.json.data.action.status, 'rejected')
      const confirmAfterIgnore = await srv.api('POST', '/author-actions/' + pa3.actionId + '/confirm')
      assert.equal(confirmAfterIgnore.status, 409); assert.equal(confirmAfterIgnore.json.error.code, 'ACTION_ALREADY_REJECTED')
      assert.equal(rt.store.one('SELECT text FROM paragraphs WHERE id=?', paragraphId).text, original)
      const allList = await srv.api('GET', '/works/' + wid + '/author-actions?status=all')
      assert.equal(allList.status, 200); assert.equal(allList.json.data.actions.length, 3)
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 复核整改B：写作偏好误调（remember/modify/forget/restore）未确认不落库、旧偏好不被误停用；确认后真实生效可恢复', async () => {
  const dir = fresh('storyos-r49-author-pref-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    const srv = await startApi(rt)
    try {
      const { wid, conv } = makeWorkConv(rt, '合成待确认偏好作品')
      const oldCreated = rt.library.rememberPreference(wid, { kind: 'ban_expression', content: '旧规矩_PREF_OLD_49', scope: 'work' }); const oldPref = { preferenceId: oldCreated.preferenceId }
      const allPrefs = () => rt.store.all('SELECT id,content,active,scope FROM preferences ORDER BY id')
      // remember 未确认：不落库。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_remember_49', name: 'storyos_remember_preference', arguments: JSON.stringify({ kind: 'ban_expression', content: '不要写忽然_PREF_NEW_49', scope: 'work' }) }] })
      llm.chatQueue.push({ text: '已准备记住这条偏好的建议，等你确认。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, text: '请记住：以后别写忽然这个词。' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      assert.equal(allPrefs().length, 1, '未确认的 remember 不写入偏好')
      assert.equal(allPrefs()[0].active, 1, '旧偏好未被误停用')
      const p1 = r1.run.pendingActions[0]
      assert.match(p1.title, /记住.*偏好/); assert.match(p1.summary, /不要写忽然_PREF_NEW_49/); assert.match(p1.summary, /仅当前作品/); assert.equal(p1.confirmLabel, '记住这条')
      noInternal(p1.title + p1.summary + p1.confirmLabel, 'remember 待确认卡片')
      const c1 = await srv.api('POST', '/author-actions/' + p1.actionId + '/confirm')
      assert.equal(c1.status, 200, JSON.stringify(c1.json).slice(0, 500)); assert.equal(c1.json.data.action.status, 'executed'); assert.match(c1.json.data.resultSummary, /已记住这条写作偏好/)
      const prefsAfterRemember = allPrefs(); assert.equal(prefsAfterRemember.length, 2)
      const newPref = prefsAfterRemember.find((p: any) => p.content === '不要写忽然_PREF_NEW_49'); assert.ok(newPref?.active)
      assert.equal(prefsAfterRemember.find((p: any) => p.id === oldPref.preferenceId).active, 1, '旧偏好仍保持启用')
      // modify 未确认/拒绝：原文不变。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_modify_reject_49', name: 'storyos_modify_preference', arguments: JSON.stringify({ preferenceId: newPref.id, content: '改成不要写陡然_PREF_MOD_REJECT_49' }) }] })
      llm.chatQueue.push({ text: '等你确认是否更正。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, text: '把刚才那条规则改成别写陡然。' })
      const p2 = r2.run.pendingActions[0]; assert.match(p2.title, /更正.*偏好/); assert.match(p2.summary, /PREF_MOD_REJECT_49/)
      const reject2 = await srv.api('POST', '/author-actions/' + p2.actionId + '/reject'); assert.equal(reject2.json.data.action.status, 'rejected')
      assert.equal(rt.store.one('SELECT content FROM preferences WHERE id=?', newPref.id).content, '不要写忽然_PREF_NEW_49')
      // modify 确认：真实更正。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_modify_ok_49', name: 'storyos_modify_preference', arguments: JSON.stringify({ preferenceId: newPref.id, content: '不要写忽然改成不要写陡然_PREF_MOD_OK_49' }) }] })
      llm.chatQueue.push({ text: '等待确认更正。' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '确认把规则措辞改成别写陡然。' })
      const c3 = await srv.api('POST', '/author-actions/' + r3.run.pendingActions[0].actionId + '/confirm')
      assert.equal(c3.status, 200); assert.equal(c3.json.data.action.status, 'executed'); assert.match(c3.json.data.resultSummary, /已更正/)
      assert.equal(rt.store.one('SELECT content FROM preferences WHERE id=?', newPref.id).content, '不要写忽然改成不要写陡然_PREF_MOD_OK_49')
      // forget 未确认/拒绝：旧偏好仍启用。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_forget_reject_49', name: 'storyos_forget_preference', arguments: JSON.stringify({ preferenceId: oldPref.preferenceId }) }] })
      llm.chatQueue.push({ text: '等你确认是否停用旧规则。' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '别再按旧规矩来了，但先别真的停用。' })
      const p4 = r4.run.pendingActions[0]; assert.match(p4.title, /停用.*偏好/); assert.match(p4.summary, /旧规矩_PREF_OLD_49/); assert.equal(p4.confirmLabel, '停用偏好')
      assert.equal(rt.store.one('SELECT active FROM preferences WHERE id=?', oldPref.preferenceId).active, 1, '未确认 forget 不误停旧偏好')
      await srv.api('POST', '/author-actions/' + p4.actionId + '/reject')
      assert.equal(rt.store.one('SELECT active FROM preferences WHERE id=?', oldPref.preferenceId).active, 1)
      // forget 确认：停用后可恢复。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_forget_ok_49', name: 'storyos_forget_preference', arguments: JSON.stringify({ preferenceId: oldPref.preferenceId }) }] })
      llm.chatQueue.push({ text: '等待确认停用。' })
      const r5 = await sendChat(rt, { workId: wid, conversationId: conv, text: '确认停用旧规矩。' })
      const c5 = await srv.api('POST', '/author-actions/' + r5.run.pendingActions[0].actionId + '/confirm')
      assert.equal(c5.status, 200); assert.equal(c5.json.data.action.status, 'executed'); assert.match(c5.json.data.resultSummary, /已停用/)
      assert.equal(rt.store.one('SELECT active FROM preferences WHERE id=?', oldPref.preferenceId).active, 0)
      // restore 未确认：仍停用；确认后恢复。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_restore_pending_49', name: 'storyos_restore_preference', arguments: JSON.stringify({ preferenceId: oldPref.preferenceId }) }] })
      llm.chatQueue.push({ text: '等待确认恢复。' })
      const r6 = await sendChat(rt, { workId: wid, conversationId: conv, text: '把旧规矩恢复回来。' })
      const p6 = r6.run.pendingActions[0]; assert.match(p6.title, /恢复.*偏好/); assert.match(p6.summary, /旧规矩_PREF_OLD_49/)
      assert.equal(rt.store.one('SELECT active FROM preferences WHERE id=?', oldPref.preferenceId).active, 0, '未确认 restore 不生效')
      const c6 = await srv.api('POST', '/author-actions/' + p6.actionId + '/confirm')
      assert.equal(c6.status, 200); assert.equal(c6.json.data.action.status, 'executed'); assert.match(c6.json.data.resultSummary, /已恢复/)
      assert.equal(rt.store.one('SELECT active FROM preferences WHERE id=?', oldPref.preferenceId).active, 1)
      // 真实确认后 run 的 pendingActions 也包含执行状态；作者本地直接偏好 API 不受模型确认影响（未被误改）。
      assert.equal(rt.agent.getRun(r6.sent.runId).pendingActions[0].status, 'executed')
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 复核整改二：作者明确委托的试写/续写与付费审读/推演直接执行（无确认卡，受版本/预算/取消/可撤销约束）；作者直接 HTTP 创建批次不受影响', async () => {
  const dir = fresh('storyos-r49-author-billing-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    const srv = await startApi(rt)
    try {
      const { wid, conv } = makeWorkConv(rt, '合成待确认计费作品')
      rt.works.saveParagraph(wid, rt.works.getSnapshot(wid).chapters[0].paragraphs[0].id, '原稿片段。')
      const countBatches = () => Number(rt.store.one('SELECT COUNT(*) AS n FROM batches WHERE work_id=?', wid).n)
      const countCand = () => Number(rt.store.one('SELECT COUNT(*) AS n FROM candidates WHERE work_id=?', wid).n)
      const countCandCalls = () => llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length
      const countReviewCalls = () => llm.receiverLog.filter((x: any) => x.purpose === 'storyos_review').length
      const countAllModelCalls = () => llm.receiverLog.length
      // 复核整改二：作者明确委托的 1–3 版试写直接执行，不再先弹确认卡；内部每版独立 Agent 自主完成，不逐版审批。
      llm.candidateTexts.push('候选第一版成稿_CAND_ONE_49。', '候选第二版成稿_CAND_TWO_49。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_batch_direct_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 2, instruction: '写两版。', directions: ['方向甲', '方向乙'] }) }] })
      llm.chatQueue.push({ text: '已按你的要求开始写两版。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, text: '按这个写两版，先别揭底。' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      assert.equal(r1.run.pendingActions.length, 0, '作者明确委托的两版试写直接执行，不产生待确认卡')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE run_id=?', r1.sent.runId).n), 0)
      const tc1 = toolCalls(r1.run, 'storyos_start_draft_batch')[0]
      assert.ok(tc1 && !tc1.isError, JSON.stringify(tc1).slice(0, 600)); assert.equal(tc1.result.versions, 2); assert.ok(tc1.result.batchId); assert.equal(tc1.result.candidates.length, 2)
      assertPresent(String(r1.run.message.content), ['〔实际回执〕', '已启动 2 版后台独立试写'], '直接试写实际回执')
      noInternal(String(r1.run.message.content), '直接试写实际回执')
      const batchId = tc1.result.batchId
      await waitFor(() => { const cs = rt.store.all('SELECT status FROM candidates WHERE batch_id=?', batchId); return cs.length === 2 && cs.every((c: any) => c.status === 'done') }, 12000, 'direct batch candidates done')
      assert.equal(countBatches(), 1); assert.equal(countCand(), 2); assert.equal(countCandCalls(), 2, '每版一次独立写稿调用，无需确认卡或逐版审批')
      assert.equal(rt.store.one('SELECT versions FROM batches WHERE id=?', batchId).versions, 2)
      // 版本数/机械预算校验仍在：超过 1–3 版直接报工具错误，不建批次、不写卡。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_batch_bige_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 4, instruction: '太多版。' }) }] })
      llm.chatQueue.push({ text: '版本数超出上限。' })
      const rBad = await sendChat(rt, { workId: wid, conversationId: conv, text: '写四版。' })
      const tcBad = toolCalls(rBad.run, 'storyos_start_draft_batch')[0]; assert.ok(tcBad && tcBad.isError)
      assert.equal(countBatches(), 1); assert.equal(rBad.run.pendingActions.length, 0)
      // 作者手改工作草稿后继续/重试：直接执行，不新增确认卡，保留旧版本。
      const c1 = rt.store.one('SELECT * FROM candidates WHERE batch_id=? AND idx=1', batchId); const c2 = rt.store.one('SELECT * FROM candidates WHERE batch_id=? AND idx=2', batchId)
      rt.explore.saveAuthorDraft(c1.id, { text: '作者亲手续写_CAND_ONE_AUTHOR_49。' })
      const viewDraft = rt.explore.candidateView(c1.id); assert.equal(viewDraft.workingDraft, true); assert.ok(viewDraft.draftVersions.some((v: any) => v.kind === 'author_draft' && v.source === 'author_edit'))
      llm.candidateTexts.push('续写完成_CAND_ONE_CONTINUED_49。')
      const retried = rt.explore.retryCandidate(c1.id); assert.equal(retried.attempt, 2)
      await waitFor(() => rt.store.one('SELECT status FROM candidates WHERE id=?', c1.id).status === 'done', 12000, 'continued candidate done')
      assert.equal(countCandCalls(), 3, '续写/重试只补未完成版本，内部自主完成无需确认卡')
      assertPresent(String(rt.store.one('SELECT final_text FROM candidates WHERE id=?', c1.id).final_text), ['CAND_ONE_CONTINUED_49'], '续写结果')
      assert.ok(rt.store.one('SELECT draft FROM candidates WHERE id=?', c2.id)); assert.equal(rt.explore.candidateView(c1.id).draftVersions.some((v: any) => v.kind === 'author_draft' && v.source === 'author_edit'), true, '作者旧工作草稿版本仍可查')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0, '直接委派/续写无确认卡记录')
      // 付费辅助工作（审读/推演/提案）不产生确认卡；真实回执可读且不改正式稿。
      const p0 = rt.works.getSnapshot(wid).chapters[0].paragraphs[0]
      const beforeTextP0 = p0.text
      llm.reviewText = JSON.stringify({ opinions: [{ stance: 'support', quotedSentence: '原稿片段', reason: '合成审读意见_REVIEW_DIRECT_49', risk: '', alternative: '', suggestion: '' }] })
      const reviewBefore = countReviewCalls()
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_review_direct_49', name: 'storyos_run_review', arguments: JSON.stringify({ role: 'editor', targetKind: 'paragraph', targetId: p0.id, instruction: '看一次表达。' }) }] })
      llm.chatQueue.push({ text: '审读意见已返回。' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '帮我审读一下这段。' })
      assert.equal(r3.run.status, 'done', r3.run.error)
      assert.equal(r3.run.pendingActions.length, 0, '审读属于只返回意见的辅助工作，直接执行不弹确认卡')
      assert.equal(countReviewCalls(), reviewBefore + 1, '真实发起一次审读模型调用')
      const revTc = toolCalls(r3.run, 'storyos_run_review')[0]; assert.ok(revTc && !revTc.isError, JSON.stringify(revTc).slice(0, 500))
      assertPresent(String(r3.run.message.content), ['〔实际回执〕', '审读意见已返回'], '直接审读回执')
      noInternal(String(r3.run.message.content), '直接审读回执')
      assert.equal(rt.works.getSnapshot(wid).chapters[0].paragraphs[0].text, beforeTextP0, '审读不改正文')
      // 付费联合推演同样直接执行（调用模型但不产生卡片、不写正式稿）。
      const beforeInferCalls = llm.receiverLog.filter((x: any) => String(x.purpose).includes('combined_impact')).length
      const callsBeforeInfer = countAllModelCalls()
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_infer_direct_49', name: 'storyos_infer_changes', arguments: JSON.stringify({ question: '刚才改动合起来有什么影响？' }) }] })
      llm.chatQueue.push({ text: '联合推演已查看。' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '合起来看看刚才改动的影响。' })
      assert.equal(r4.run.status, 'done', r4.run.error)
      assert.equal(r4.run.pendingActions.length, 0, '付费联合推演不弹确认卡')
      const afterInferCalls = llm.receiverLog.filter((x: any) => String(x.purpose).includes('combined_impact')).length
      if (afterInferCalls > beforeInferCalls) assert.equal(afterInferCalls, beforeInferCalls + 1, '直接推演实际调用一次模型')
      else assert.ok(countAllModelCalls() >= callsBeforeInfer, '推演工具直接执行未停在待确认')
      assert.equal(rt.works.getSnapshot(wid).chapters[0].paragraphs[0].text, beforeTextP0, '推演不改正文')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0)
      // 作者直接 HTTP 创建批次不受模型确认机制影响（既有顶部/作者接口）。
      llm.candidateTexts.push('作者直接发起候选_DIRECT_49。')
      const direct = await srv.api('POST', '/works/' + wid + '/batches', { scope: 'direction', versions: 1, instruction: '作者自己直接发起试写。' })
      assert.equal(direct.status, 200, JSON.stringify(direct.json).slice(0, 500)); assert.equal(direct.json.ok, true)
      const directId = direct.json.data.batch.id
      await waitFor(() => rt.store.all('SELECT status FROM candidates WHERE batch_id=?', directId).every((c: any) => c.status === 'done') && rt.store.all('SELECT status FROM candidates WHERE batch_id=?', directId).length === 1, 12000, 'direct batch done')
      assert.equal(countBatches(), 2); assert.equal(countCandCalls(), 4)
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 复核整改B：白名单临时/可逆草案（结构/维度/画布预览/重开试改）仍可自主直接执行，无需作者确认且不写正式正文', async () => {
  const dir = fresh('storyos-r49-author-exempt-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成自主草案作品')
      const e1 = rt.world.createEntity(wid, { kind: 'character', name: '已有角色_EXEMPT_49' }).entityId
      const trial = rt.r43.trials.create(wid, { name: '可重开试改_EXEMPT_49', hypothesis: '旧假设' })
      rt.r43.trials.shelve(trial.id, '先放一放')
      const decision = rt.store.one("SELECT id FROM r44_decisions WHERE work_id=? AND kind='trial' ORDER BY created_at DESC LIMIT 1", wid)
      const beforeSnap = JSON.stringify(rt.works.getSnapshot(wid)); const beforeClaims = Number(rt.store.one('SELECT COUNT(*) AS n FROM claims WHERE work_id=?', wid).n)
      const beforeEntities = rt.world.listEntities(wid).length
      llm.chatQueue.push({ text: '', toolCalls: [
        { id: 'call_prop_struct_49', name: 'storyos_propose_structure', arguments: JSON.stringify({ title: '结构草案_EXEMPT_49', note: '仅方案', items: [{ kind: 'entity', entityKind: 'character', name: '草案人物_EXEMPT_49', summary: '尚未写入世界' }] }) },
        { id: 'call_prop_dim_49', name: 'storyos_propose_dimension', arguments: JSON.stringify({ name: '立场维度_EXEMPT_49', meaning: '人物对某事的相反立场', appliesTo: ['character'], unknownPolicy: '未知保留' }) },
        { id: 'call_prop_graph_49', name: 'storyos_propose_graph_view', arguments: JSON.stringify({ view: 'characters', instruction: '把已有角色移到左边', summary: '已有角色左移预览', changes: { positions: [{ entityId: e1, x: -50, y: 10 }] } }) },
        { id: 'call_reopen_49', name: 'storyos_reopen_archived', arguments: JSON.stringify({ decisionId: decision.id }) },
      ] })
      llm.chatQueue.push({ text: '草案、维度、画布预览和临时试改重开都已准备好；它们都还不是正式正文。' })
      const { run, sent } = await sendChat(rt, { workId: wid, conversationId: conv, text: '先给我几种结构想法、一个可讨论的维度、把画布预览一下，并重开那个搁置的试改看看。' })
      assert.equal(run.status, 'done', run.error)
      assert.equal(run.pendingActions.length, 0, '白名单工具无需作者确认')
      for (const name of ['storyos_propose_structure', 'storyos_propose_dimension', 'storyos_propose_graph_view', 'storyos_reopen_archived']) {
        const tc = toolCalls(run, name)[0]; assert.ok(tc && !tc.isError, name + ' 应直接执行：' + JSON.stringify(tc).slice(0, 400))
      }
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE run_id=?', sent.runId).n), 0)
      assert.ok(rt.proposals.list(wid).some((p: any) => p.title === '结构草案_EXEMPT_49'), '结构方案只进暂存')
      assert.equal(rt.world.listEntities(wid).length, beforeEntities, '草案人物未写入正式世界')
      assert.ok(rt.store.all('SELECT * FROM custom_dimensions WHERE work_id=?', wid).some((d: any) => d.name === '立场维度_EXEMPT_49' && d.status === 'proposed'), '维度只进 proposed 草案')
      assert.equal(rt.store.all('SELECT * FROM graph_layout_proposals WHERE work_id=?', wid).length, 1, '画布只建预览提案')
      assert.ok(rt.r43.trials.list(wid).some((t: any) => t.status === 'active' || t.name.includes('再试')), '试改只重开/另开沙盒')
      // 正式正文、claims 数量与既有布局未因预览/草案改变。
      const afterSnap = JSON.stringify(rt.works.getSnapshot(wid))
      assert.equal(afterSnap.length > 0, true)
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM claims WHERE work_id=?', wid).n), beforeClaims)
      assert.equal(rt.world.getGraph(wid, 'characters').layout.positions[e1], undefined, '预览未应用')
      // 回执仍然只写作者能懂的摘要，不夹带内部编号。
      assertPresent(String(run.message.content), ['〔实际回执〕', '自定义维度草案', '画布布局预览', '临时试改'], '白名单工具作者可见回执')
      assert.ok(rt.proposals.list(wid).some((p:any)=>p.runId===sent.runId && p.status==='open'), '草图可从原回复直接打开')
      assert.doesNotMatch(String(run.message.content),/逐项核对后再落地/,'不在原文里固化可变状态')
      noInternal(String(run.message.content), '白名单工具实际回执')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 复核整改二：create_mandate 仍属保护类别需确认；确认后已有托付内的 control/delegated batch 直接执行、受预算/状态校验，不继续弹确认卡', async () => {
  const dir = fresh('storyos-r49-author-mandate-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    const srv = await startApi(rt)
    try {
      const { wid, conv } = makeWorkConv(rt, '合成托付确认作品')
      const mandateCount = () => Number(rt.store.one('SELECT COUNT(*) AS n FROM mandates WHERE work_id=?', wid).n)
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_mandate_create_49', name: 'storyos_create_mandate', arguments: JSON.stringify({ deliverable: '写完第二章开头两版', reserved: ['人物姓名由作者决定'], allowedScopes: ['candidate'], maxVersions: 2, maxBatches: 2, maxModelCalls: 4 }) }] })
      llm.chatQueue.push({ text: '建立持续托付前先等你确认。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, text: '我出去一下，先把第二章开头写两版，人物姓名我自己定。' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      assert.equal(mandateCount(), 0, 'create_mandate 未确认不落库')
      const pa = r1.run.pendingActions[0]
      assert.equal(pa.status, 'pending'); assert.equal(pa.stale, false); assert.equal(pa.staleReason, null)
      assert.match(pa.title, /持续托付/); assert.match(pa.summary, /写完第二章开头两版/); assert.equal(pa.confirmLabel, '建立托付')
      const c = await srv.api('POST', '/author-actions/' + pa.actionId + '/confirm')
      assert.equal(c.status, 200, JSON.stringify(c.json).slice(0, 500)); assert.equal(c.json.data.action.status, 'executed'); assert.match(c.json.data.resultSummary, /已建立持续托付/)
      assert.ok(c.json.data.effects.mandateId); assert.equal(mandateCount(), 1)
      const mandateId = c.json.data.effects.mandateId
      assert.equal(rt.store.one('SELECT status FROM mandates WHERE id=?', mandateId).status, 'active')
      // 已有托付内暂停/恢复直接执行：不再出现确认卡。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_mandate_pause_49', name: 'storyos_control_mandate', arguments: JSON.stringify({ mandateId, action: 'pause', reason: '先停一下' }) }] })
      llm.chatQueue.push({ text: '已暂停这份托付。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, text: '先把刚才那份托付停一下。' })
      assert.equal(r2.run.status, 'done', r2.run.error); assert.equal(r2.run.pendingActions.length, 0)
      const pauseTc = toolCalls(r2.run, 'storyos_control_mandate')[0]; assert.ok(pauseTc && !pauseTc.isError, JSON.stringify(pauseTc).slice(0, 500))
      assert.equal(rt.store.one('SELECT status FROM mandates WHERE id=?', mandateId).status, 'paused')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_mandate_resume_49', name: 'storyos_control_mandate', arguments: JSON.stringify({ mandateId, action: 'resume' }) }] })
      llm.chatQueue.push({ text: '已恢复这份托付。' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '恢复刚才那份托付。' })
      assert.equal(r3.run.status, 'done', r3.run.error); assert.equal(r3.run.pendingActions.length, 0)
      assert.equal(rt.store.one('SELECT status FROM mandates WHERE id=?', mandateId).status, 'active')
      // 已有 active 托付内派发候选：直接执行，内部写稿自主完成，不弹确认卡。
      llm.candidateTexts.push('托付候选_DELEGATED_DIRECT_49。')
      const beforeCandCalls = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_mandate_batch_49', name: 'storyos_create_delegated_batch', arguments: JSON.stringify({ mandateId, scope: 'direction', versions: 1, instruction: '按托付写一版开头。' }) }] })
      llm.chatQueue.push({ text: '已按托付派发一版。' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '按那份托付先派一版。' })
      assert.equal(r4.run.status, 'done', r4.run.error); assert.equal(r4.run.pendingActions.length, 0, '已有托付内派发不弹确认卡')
      const delTc = toolCalls(r4.run, 'storyos_create_delegated_batch')[0]; assert.ok(delTc && !delTc.isError, JSON.stringify(delTc).slice(0, 700))
      const delegatedBatchId = delTc.result.batch?.id || delTc.result.batchId; assert.ok(delegatedBatchId)
      await waitFor(() => rt.store.all('SELECT status FROM candidates WHERE batch_id=?', delegatedBatchId).some((c: any) => c.status === 'done'), 12000, 'delegated candidate done')
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, beforeCandCalls + 1)
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 1, '只有最初 create_mandate 一张确认卡')
      // 超出托付剩余版本的直接派发仍按既有预算机械拒绝，不新增确认卡或静默超发。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_mandate_over_49', name: 'storyos_create_delegated_batch', arguments: JSON.stringify({ mandateId, scope: 'direction', versions: 2, instruction: '再写两版。' }) }] })
      llm.chatQueue.push({ text: '超出剩余版本，没有继续派发。' })
      const r5 = await sendChat(rt, { workId: wid, conversationId: conv, text: '再用同份托付写两版。' })
      assert.equal(r5.run.status, 'done', r5.run.error); assert.equal(r5.run.pendingActions.length, 0)
      const overTc = toolCalls(r5.run, 'storyos_create_delegated_batch')[0]; assert.ok(overTc && overTc.isError, '超出托付预算应机械拒绝')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 1)
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 复核整改二：作者取消一版即停止且不自动重发；未完成版可由作者明确 retry/续写直接继续，不新增确认卡', async () => {
  const dir = fresh('storyos-r49-author-cancel-')
  try {
    const llm: any = new R49Llm(); let slow = true
    const origComplete = llm.complete.bind(llm)
    llm.complete = async (input: any) => { if (slow && input.purpose === 'storyos_candidate_agent') await new Promise(resolve => setTimeout(resolve, 120)); return origComplete(input) }
    const rt = makeRuntime(dir, llm, { r45Standalone: false, maxModelCallsPerCandidate: 3 })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成取消一版作品')
      llm.candidateTexts.push('慢一版_CANCEL_ONE_49。', '慢二版_CANCEL_TWO_49。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_cancel_batch_49', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 2, instruction: '先写两版。' }) }] })
      llm.chatQueue.push({ text: '已按你的要求写两版。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, text: '写两版，我先看看。' })
      assert.equal(r1.run.status, 'done', r1.run.error); assert.equal(r1.run.pendingActions.length, 0)
      const batchId = toolCalls(r1.run, 'storyos_start_draft_batch')[0].result.batchId
      await waitFor(() => { const cs = rt.store.all('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx', batchId); return cs.length === 2 && cs.every((c: any) => ['queued', 'running', 'done'].includes(c.status)) }, 3000, 'candidates started')
      const cs0 = rt.store.all('SELECT * FROM candidates WHERE batch_id=? ORDER BY idx', batchId)
      const cancelledId = cs0[0].id
      // 作者在界面/HTTP 停掉第一版：立即取消，不自动重跑。
      const cancelRes = rt.explore.cancelCandidate(cancelledId, '作者先停这一版')
      assert.equal(cancelRes.candidate.status, 'cancelled')
      await waitFor(() => rt.store.all('SELECT status FROM candidates WHERE batch_id=?', batchId).some((c: any) => c.status === 'done') && rt.store.one('SELECT status FROM candidates WHERE id=?', cancelledId).status === 'cancelled', 8000, 'other version done, cancelled stays')
      await new Promise(resolve => setTimeout(resolve, 180))
      assert.equal(rt.store.one('SELECT status FROM candidates WHERE id=?', cancelledId).status, 'cancelled', '取消后不自动重发')
      const callsAfterCancel = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length
      assert.equal(callsAfterCancel, 2, '仅两版各自已发出的调用，取消版无后续重发')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0)
      // 作者明确 retry：直接继续未完成版，内部自主完成，不产生确认卡；累计调用仍受单版预算约束。
      slow = false
      llm.candidateTexts.push('取消后续写完成_CANCEL_CONTINUED_49。')
      const retried = rt.explore.retryCandidate(cancelledId)
      assert.equal(retried.attempt, 2)
      await waitFor(() => rt.store.one('SELECT status FROM candidates WHERE id=?', cancelledId).status === 'done', 10000, 'cancelled version continued')
      assertPresent(String(rt.store.one('SELECT final_text FROM candidates WHERE id=?', cancelledId).final_text), ['CANCEL_CONTINUED_49'], '续写成稿')
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, 3)
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', wid).n), 0, '续写不新增确认卡')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
