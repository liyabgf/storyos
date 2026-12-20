import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, waitFor, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B, resolveDeliveryReceiver } from './helpers.ts'
import { candidateMaterialOrigin } from '../../src/host/model-visibility.ts'

function switchTo(rt: any, llm: any, receiver: string | null, confirmed = true) {
  llm.setReceiver(receiver, confirmed)
  return rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
}
function reqsTo(llm: any, id: string) { return llm.receiverLog.filter((x: any) => x.receiverId === id) }
function metaOf(rt: any, id: string) { return JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', id).meta_json) }

test('R49-R4 由带入选段直接写出的候选：切乙后模型读候选、显式审读、显式章后分析均在调用前拒绝且零乙请求；本地候选保留，切回甲新代次仍拒', async () => {
  const dir = fresh('storyos-r49-r4-carried-candidate-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成选段候选隔离作品')
      const att = await addText(rt, conv, wid, '一次性参考.txt', 'H4K_ATTACH_SECRET_49 这份材料生成两种开头。')
      const ideaOne = 'H4K_IDEA_ONE_49 旧铜铃的回声。'; const ideaTwo = 'H4K_IDEA_TWO_49 灯芯里藏着半行字，先不读出声。'
      llm.chatQueue.push({ text: '方案一：' + ideaOne + '\n方案二：' + ideaTwo })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '按材料给我两种开头。H4K_IDEA_ASK_49' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      llm.candidateTexts.push('H4K_CANDIDATE_SECRET_49 承接带入选段：' + ideaTwo)
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_h4k_start_batch', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '按作者本轮明确带入的选段直接写一版开头。' }) }] })
      llm.chatQueue.push({ text: '已按你的委托直接写一版，只形成候选，不改正文。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: ideaTwo }], text: '按这个选段直接写一版开头。H4K_WRITE_ASK_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      assert.equal(rt.agent.getRun(r2.sent.runId).pendingActions.length, 0, '明确委托直接执行，不产生额外审批卡')
      const tc = toolCalls(r2.run, 'storyos_start_draft_batch')[0]; assert.ok(tc && !tc.isError, JSON.stringify(tc).slice(0, 600))
      const batchId = tc.result.batchId; assert.ok(batchId)
      let cand: any = null; await waitFor(() => { cand = rt.store.one('SELECT * FROM candidates WHERE batch_id=? LIMIT 1', batchId); return !!cand && cand.status === 'done' }, 10000, 'carried candidate done')
      const candId = cand.id; assertPresent(String(cand.final_text), ['H4K_CANDIDATE_SECRET_49', 'H4K_IDEA_TWO_49'], '候选由选段写成')
      const origin: any = candidateMaterialOrigin(rt.store, cand)
      assert.ok(origin && origin.restricted === true && origin.originKind === 'carried_excerpts'); assert.equal(origin.receiverId, RECEIVER_A); assert.equal(origin.receiverGeneration, 1); assert.equal(origin.carriedExcerpts.length, 1)
      const batchMeta: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json)
      assert.deepEqual({ id: batchMeta.delegationBinding.id, confirmed: batchMeta.delegationBinding.confirmed, generation: batchMeta.delegationBinding.generation }, { id: RECEIVER_A, confirmed: true, generation: 1 })
      // 切乙：所有会把候选正文交给模型的动作都必须停在本地，实际乙请求数保持不变。
      switchTo(rt, llm, RECEIVER_B); const beforeB = llm.receiverLog.length
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0)
      await assert.rejects(() => rt.extras.runReview({ workId: wid, targetKind: 'candidate', candidateId: candId, role: 'editor', instruction: '审一下 H4K_REVIEW_ASK_49' }), (e: any) => e.code === 'CANDIDATE_MATERIAL_WITHHELD' && /选段|受限|接收方/.test(String(e.message || '')))
      await assert.rejects(() => rt.r43.changes.analyzeCandidate(candId), (e: any) => e.code === 'CARRIED_EXCERPT_RECEIVER_CHANGED' && /选段|接收方|授权/.test(String(e.message || '')))
      assert.equal(llm.receiverLog.length, beforeB, '切乙后显式审读/分析未发出任何模型请求')
      // 作者本机仍可查看已完成候选。
      const localCand: any = rt.explore.candidateView(candId); assertPresent(String(localCand.finalText), ['H4K_CANDIDATE_SECRET_49'], '作者本机仍可读旧候选')
      // 乙对话里模型尝试读旧候选全文：工具在模型请求前被拒，第二轮请求也不含候选正文。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_h4k_read_candidate', name: 'storyos_read_candidate', arguments: JSON.stringify({ candidateId: candId, full: true }) }] })
      llm.chatQueue.push({ text: '乙这边读不到旧候选正文，只看到受限提示。H4K_B_REPLY_49' })
      const rb = await sendChat(rt, { workId: wid, conversationId: conv, text: '乙能读一下刚才那一版的候选全文吗？H4K_B_ASK_49' })
      assert.equal(rb.run.status, 'done', rb.run.error)
      const readTc = toolCalls(rb.run, 'storyos_read_candidate')[0]; assert.ok(readTc && readTc.isError === true, JSON.stringify(readTc).slice(0, 500)); assert.equal(readTc.result.error.code, 'CANDIDATE_MATERIAL_WITHHELD'); assert.match(String(readTc.result.error.message), /选段|受限|接收方/)
      const bReqs = reqsTo(llm, RECEIVER_B); assert.equal(bReqs.length, 2, '乙只有新问题与工具回执后的两轮普通对话，没有审读/分析调用')
      for (const r of bReqs) assertAbsent(blob(r), ['H4K_CANDIDATE_SECRET_49', 'H4K_IDEA_TWO_49', 'H4K_IDEA_ONE_49', 'H4K_ATTACH_SECRET_49', '一次性参考.txt'], '乙实际请求')
      assertPresent(blob(bReqs[0]), ['H4K_B_ASK_49'], '作者新问题到达乙')
      // 切回甲（新代次）：旧候选的审读/分析仍被拒绝，不会因为改回地址而恢复旧权限。
      switchTo(rt, llm, RECEIVER_A); const beforeReturn = llm.receiverLog.length
      await assert.rejects(() => rt.extras.runReview({ workId: wid, targetKind: 'candidate', candidateId: candId, role: 'editor' }), (e: any) => e.code === 'CANDIDATE_MATERIAL_WITHHELD')
      await assert.rejects(() => rt.r43.changes.analyzeCandidate(candId), (e: any) => e.code === 'CARRIED_EXCERPT_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, beforeReturn, '切回甲新代次也不恢复旧候选的模型调用')
      assert.equal(reqsTo(llm, RECEIVER_B).length, 2, '乙请求总数保持 2，零增量')
      assertPresent(String(rt.explore.candidateView(candId).finalText), ['H4K_CANDIDATE_SECRET_49'], '切回后本机候选仍在')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 由带入选段候选产生的显式章后分析：切乙后 read_changes 只返回中性说明，乙实际请求无候选/分析复述；本机分析与候选原样保留', async () => {
  const dir = fresh('storyos-r49-r4-carried-analysis-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成选段分析投影作品')
      const att = await addText(rt, conv, wid, '分析来源参考.txt', 'H4A_ATTACH_SECRET_49 附件生成的选段来源。')
      const ideaTwo = 'H4A_IDEA_TWO_49 灯芯里藏着半行字。'
      llm.chatQueue.push({ text: '方案一 H4A_IDEA_ONE_49。\n方案二 ' + ideaTwo })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '给两个开头。H4A_IDEA_ASK_49' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      llm.candidateTexts.push('H4A_CANDIDATE_SECRET_49 承接 ' + ideaTwo)
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_h4a_start_batch', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '按作者带入的选段写一版开头。' }) }] })
      llm.chatQueue.push({ text: '已直接启动一版，形成候选后才做分析。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: ideaTwo }], text: '按选段直接写一版。H4A_WRITE_ASK_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      const batchId = toolCalls(r2.run, 'storyos_start_draft_batch')[0].result.batchId
      let cand: any = null; await waitFor(() => { cand = rt.store.one('SELECT * FROM candidates WHERE batch_id=? LIMIT 1', batchId); return !!cand && cand.status === 'done' }, 10000, 'h4a candidate done')
      const candId = cand.id
      // 同甲同代次，作者明确查看候选变化：分析在甲的模型上完成，来源随记录持久化。
      llm.changeText = JSON.stringify({ summary: 'H4A_ANALYSIS_SECRET_49 对这一版的分析解释', changes: [{ kind: 'fact', summary: 'H4A_CHANGE_SUMMARY_49 可能推断', quote: 'H4A_CANDIDATE_SECRET_49', after: '角色可能已经动身 H4A_AFTER_TEXT_49', uncertainty: 'H4A_UNCERTAIN_49' }] })
      const analysis = await rt.r43.changes.analyzeCandidate(candId)
      assert.equal(analysis.status, 'done', analysis.error)
      assertPresent(String(analysis.result.summary), ['H4A_ANALYSIS_SECRET_49'], '同甲明确分析真实完成')
      const row = rt.store.one('SELECT base_json,result_json FROM analysis_records WHERE id=?', analysis.id)
      const base = JSON.parse(row.base_json)
      assert.equal(base.materialOrigin.restricted, true); assert.equal(base.materialOrigin.originKind, 'carried_excerpts'); assert.equal(base.materialOrigin.receiverId, RECEIVER_A); assert.equal(base.materialOrigin.receiverGeneration, 1); assert.equal(base.materialOrigin.carriedExcerpts.length, 1)
      // 切乙：模型若尝试 read_changes（以及列出的相关推论），工具返回只含中性投影，不含分析、候选、选段或附件内容。
      switchTo(rt, llm, RECEIVER_B); const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_h4a_read_changes', name: 'storyos_read_changes', arguments: JSON.stringify({ limit: 10 }) }] })
      llm.chatQueue.push({ text: '旧的改动分析在当前服务不可读，只保留在本机。H4A_B_REPLY_49' })
      const rb = await sendChat(rt, { workId: wid, conversationId: conv, text: '看看最近的改动分析，读给我听。H4A_B_ASK_49' })
      assert.equal(rb.run.status, 'done', rb.run.error)
      const readTc = toolCalls(rb.run, 'storyos_read_changes')[0]; assert.ok(readTc && readTc.isError === false, JSON.stringify(readTc).slice(0, 500))
      const projected = JSON.stringify(readTc.result)
      assertAbsent(projected, ['H4A_ANALYSIS_SECRET_49', 'H4A_CANDIDATE_SECRET_49', 'H4A_CHANGE_SUMMARY_49', 'H4A_AFTER_TEXT_49', 'H4A_UNCERTAIN_49', 'H4A_IDEA_TWO_49', 'H4A_IDEA_ONE_49', 'H4A_ATTACH_SECRET_49'], '乙通过 read_changes 获得的投影')
      assert.match(projected, /受限|withheld|保留在本机|不向当前模型/, '明确中性不可读说明')
      const bReqs = reqsTo(llm, RECEIVER_B).slice(beforeB); assert.equal(bReqs.length, 2)
      for (const r of bReqs) assertAbsent(blob(r), ['H4A_ANALYSIS_SECRET_49', 'H4A_CANDIDATE_SECRET_49', 'H4A_CHANGE_SUMMARY_49', 'H4A_AFTER_TEXT_49', 'H4A_UNCERTAIN_49', 'H4A_IDEA_TWO_49', 'H4A_ATTACH_SECRET_49', '分析来源参考.txt'], '乙实际请求')
      assertPresent(blob(bReqs[0]), ['H4A_B_ASK_49'], '乙收到新问题')
      // 本机记录与分析内容完好，作者仍可正常本地查看。
      assertPresent(String(rt.store.one('SELECT result_json FROM analysis_records WHERE id=?', analysis.id).result_json), ['H4A_ANALYSIS_SECRET_49', 'H4A_CHANGE_SUMMARY_49'], '本机分析记录未删改')
      assertPresent(JSON.stringify(rt.r43.changes.listAnalyses(wid)), ['H4A_ANALYSIS_SECRET_49'], '本机 listAnalyses 仍可读')
      assertPresent(String(rt.explore.candidateView(candId).finalText), ['H4A_CANDIDATE_SECRET_49'], '本机候选成稿仍在')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 read_discussion 跨服务回读：甲复述选段后的旧回复/旧附件派生只返回中性占位，不把本地历史原文交给乙', async () => {
  const dir = fresh('storyos-r49-r4-discussion-tool-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成讨论回读作品')
      const att = await addText(rt, conv, wid, '讨论附件.txt', 'H4D_ATTACH_SECRET_49 讨论附件原文。')
      const excerpt = 'H4D_IDEA_TWO_49 只带这一段。'
      llm.chatQueue.push({ text: '一 H4D_IDEA_ONE_49。\n二 ' + excerpt })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '根据材料给两个想法。H4D_IDEA_ASK_49' }); assert.equal(r1.run.status, 'done', r1.run.error)
      llm.chatQueue.push({ text: '甲复述 H4D_COPIED_SECRET_49。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: excerpt }], text: '照抄选段里的标记。H4D_COPY_ASK_49' }); assert.equal(r2.run.status, 'done', r2.run.error)
      llm.chatQueue.push({ text: '普通无关回复 H4D_UNRELATED_OK_49。' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '接下来聊点别的。H4D_UNRELATED_ASK_49' }); assert.equal(r3.run.status, 'done', r3.run.error)
      switchTo(rt, llm, RECEIVER_B); const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_h4d_read_discussion', name: 'storyos_read_discussion', arguments: JSON.stringify({ limit: 30 }) }] })
      llm.chatQueue.push({ text: '只看到了中性占位与无关讨论。H4D_B_REPLY_49' })
      const rb = await sendChat(rt, { workId: wid, conversationId: conv, text: '回看一下之前的讨论。H4D_B_ASK_49' }); assert.equal(rb.run.status, 'done', rb.run.error)
      const tc = toolCalls(rb.run, 'storyos_read_discussion')[0]; assert.ok(tc && !tc.isError, JSON.stringify(tc).slice(0, 400)); const toolText = JSON.stringify(tc.result)
      assertAbsent(toolText, ['H4D_IDEA_ONE_49', 'H4D_IDEA_TWO_49', 'H4D_COPIED_SECRET_49', 'H4D_ATTACH_SECRET_49', '讨论附件.txt'], '乙工具回读旧讨论')
      assert.match(toolText, /受限选段|只保留在本机|不随请求发送/, '受限旧回复以中性占位返回')
      const bReqs = reqsTo(llm, RECEIVER_B).slice(beforeB); assert.equal(bReqs.length, 2)
      for (const r of bReqs) assertAbsent(blob(r), ['H4D_IDEA_ONE_49', 'H4D_IDEA_TWO_49', 'H4D_COPIED_SECRET_49', 'H4D_ATTACH_SECRET_49', '讨论附件.txt'], '乙实际请求')
      // 本机原文与历史原样保留。
      const local = rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n'); assertPresent(local, ['H4D_IDEA_ONE_49', 'H4D_COPIED_SECRET_49', 'H4D_UNRELATED_OK_49'], '本机历史')
      assertPresent(toolText, ['H4D_UNRELATED_OK_49'], '无关普通讨论仍可用于新服务')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 从无书讨论带入新书：附件派生与带入选段派生的旧回复都保留来源，新书模型不自动收到；本机副本与无关历史仍可看', async () => {
  const dir = fresh('storyos-r49-r4-promote-origin-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const conv = rt.agent.createConversation({ title: '无书合成讨论 H4P' }).id
      llm.chatQueue.push({ text: '这是无关的普通讨论 H4P_UNRELATED_BEFORE_49。' })
      const r0 = await sendChat(rt, { conversationId: conv, workId: null, text: '先普通聊聊。H4P_PRE_ASK_49' }); assert.equal(r0.run.status, 'done', r0.run.error)
      const att = await addText(rt, conv, null, '讨论一次性参考.txt', 'H4P_ATTACH_SECRET_49 讨论附件。')
      const excerpt = 'H4P_IDEA_TWO_49 灯芯里藏着半行字，先不读出声。'
      llm.chatQueue.push({ text: '方案一 H4P_IDEA_ONE_49。\n方案二 ' + excerpt })
      const r1 = await sendChat(rt, { conversationId: conv, workId: null, attachmentIds: [att.attachmentId], text: '根据一次性参考稿给两个想法。H4P_IDEA_ASK_49' }); assert.equal(r1.run.status, 'done', r1.run.error)
      llm.chatQueue.push({ text: '甲复述 H4P_COPIED_SECRET_49，来自带入选段。' })
      const r2 = await sendChat(rt, { conversationId: conv, workId: null, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: excerpt }], text: '照抄选段里的独有标记。H4P_COPY_ASK_49' }); assert.equal(r2.run.status, 'done', r2.run.error)
      const promoted = rt.agent.promoteConversation(conv, { title: '新书_H4P' })
      assert.ok(promoted.conversationId && promoted.workId); assert.equal(reqsTo(llm, RECEIVER_A).length, 3, '三次发送各一轮；提升/复制本身不调用模型')
      const copied = rt.agent.thread(promoted.conversationId).messages
      const copiedAssistant = copied.filter((m: any) => m.role === 'assistant'); assert.equal(copiedAssistant.length, 3)
      const localCopy = copiedAssistant.map((m: any) => String(m.content || '')).join('\n'); assertPresent(localCopy, ['H4P_UNRELATED_BEFORE_49', 'H4P_IDEA_TWO_49', 'H4P_COPIED_SECRET_49'], '新书本机副本保留全部原文')
      for (const m of copiedAssistant.filter((m: any) => String(m.content).includes('H4P_IDEA_TWO_49') || String(m.content).includes('H4P_COPIED_SECRET_49'))) {
        const meta = m.meta || JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', m.id).meta_json)
        assert.equal(meta.promotedMaterialWithheld, true, '附件派生/带入选段派生的复制回复保留受限标记')
      }
      // 新书仍在甲：普通新问题应到达甲，并保留无关的普通旧讨论；受限派生回复、附件内容、旧选段复制/共同回复都不得随行。
      llm.chatQueue.push({ text: '新书里的普通新回复 H4P_NEW_REPLY_49。' })
      const rn = await sendChat(rt, { workId: promoted.workId, conversationId: promoted.conversationId, text: '新书里接着聊点别的。H4P_NEW_ASK_49' }); assert.equal(rn.run.status, 'done', rn.run.error)
      const reqText = blob(lastChatRequest(llm)!); assertPresent(reqText, ['H4P_NEW_ASK_49', 'H4P_UNRELATED_BEFORE_49'], '新书请求包含新问题与无关普通历史'); assertAbsent(reqText, ['H4P_IDEA_ONE_49', 'H4P_IDEA_TWO_49', 'H4P_COPIED_SECRET_49', 'H4P_ATTACH_SECRET_49', '讨论一次性参考.txt'], '新书实际请求不自动带入受限派生')
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '乙始终零请求')
      // 原始讨论与新书本机副本均未被迁移/投影删改。
      assertPresent(rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n'), ['H4P_IDEA_ONE_49', 'H4P_IDEA_TWO_49', 'H4P_COPIED_SECRET_49', 'H4P_UNRELATED_BEFORE_49'], '原讨论本机原文保留')
      assertPresent(rt.dialogueMaterials.readOriginalContent(att.attachmentId).bytes.toString('utf8'), ['H4P_ATTACH_SECRET_49'], '原件仍保留在本机附件仓')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
