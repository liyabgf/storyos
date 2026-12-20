import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, waitFor, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B, resolveDeliveryReceiver } from './helpers.ts'

function switchTo(rt: any, llm: any, receiver: string | null, confirmed = true) {
  llm.setReceiver(receiver, confirmed)
  return rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
}
function reqsTo(llm: any, id: string) { return llm.receiverLog.filter((x: any) => x.receiverId === id) }
function metaOf(rt: any, id: string) { return JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', id).meta_json) }

test('R49-R4 甲用一次性材料答出两种想法→作者带入第二段→甲复述选段；切乙后乙收到新问题与切前无关讨论，但收不到旧选段/附件/复述及旧摘要；本机历史保留', async () => {
  const dir = fresh('storyos-r49-r4-carried-history-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成选段派生历史作品')
      // 与受限材料无关的旧讨论：切乙后应能正常承接。
      llm.chatQueue.push({ text: '可以先聊聊设定与口吻。UNRELATED_A_BEFORE_49' })
      const r0 = await sendChat(rt, { workId: wid, conversationId: conv, text: '先随便聊聊你打算怎么帮我。R4_PRE_ASK_49' })
      assert.equal(r0.run.status, 'done', r0.run.error)
      const att = await addText(rt, conv, wid, '受限参考_R4_HISTORY.txt', 'H4H_ATTACH_SECRET_49 这份附件正文只供当次使用。')
      const ideaOne = 'H4H_IDEA_ONE_49 旧铜铃的回声。'; const ideaTwo = 'H4H_IDEA_TWO_49 灯芯里藏着半行字，先不读出声。'
      llm.chatQueue.push({ text: '方案一：' + ideaOne + '\n方案二：' + ideaTwo })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '按这份一次性参考稿给我两种开头。R4_IDEA_ASK_49' })
      assert.equal(r1.run.status, 'done', r1.run.error); assert.equal(metaOf(rt, r1.sent.assistantMessageId).materialDerived, true)
      const r1Msg = r1.sent.assistantMessageId
      // 只带入第二段：甲实际复述选段独有内容（模拟真实模型会照抄/改写选段）。
      llm.chatQueue.push({ text: '你带入并让我照抄的是 H4H_IDEA_TWO_49；只读到你给的这一句。H4H_COPIED_REPLY_49' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1Msg, text: ideaTwo }], text: '把刚才选段里的独有标记照抄给我，别展开。R4_COPY_ASK_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      assertPresent(String(r2.run.message.content), ['H4H_IDEA_TWO_49', 'H4H_COPIED_REPLY_49'], '甲确实复述受限选段')
      const r2Meta = metaOf(rt, r2.sent.assistantMessageId)
      assert.equal(r2Meta.carriedExcerptDerived, true); assert.deepEqual(r2Meta.carriedExcerptSourceIds, [r1Msg]); assert.equal(r2Meta.carriedExcerptOrigins[0].sourceMessageId, r1Msg); assert.equal(r2Meta.carriedExcerptOrigins[0].sha256.length, 64)
      assert.equal(r2Meta.materialDerived, false, '第二轮没有附件，但回复由受限选段派生')
      // 同甲下一轮不再自动带入：复述回复对模型隐藏，甲的新无关回复正常。
      llm.chatQueue.push({ text: '好的，先聊点别的。UNRELATED_A_AFTER_49' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '接下来聊点别的吧。R4_AFTER_ASK_49' })
      assert.equal(r3.run.status, 'done', r3.run.error)
      const req3 = blob(lastChatRequest(llm)!)
      assertAbsent(req3, ['H4H_IDEA_TWO_49', 'H4H_IDEA_ONE_49', 'H4H_COPIED_REPLY_49', 'H4H_COPIED_REPLY_49', 'H4H_ATTACH_SECRET_49', '受限参考_R4_HISTORY.txt'], '同甲未重新带入时实际请求')
      assertPresent(req3, ['R4_AFTER_ASK_49', 'UNRELATED_A_BEFORE_49'], '同甲未重新带入时仍保留普通讨论')
      const r3Msg = r3.sent.assistantMessageId
      // 即使本地摘要已被旧版本写成含复述/旧秘密，也不能自动注入当前/B 的模型请求。
      rt.store.run('UPDATE conversations SET summary=? WHERE id=?', '旧版本地摘要 H4H_IDEA_TWO_49 H4H_COPIED_REPLY_49 H4H_ATTACH_SECRET_49', conv)
      const moved = switchTo(rt, llm, RECEIVER_B); assert.equal(moved.receiverChanged, true)
      const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '乙收到新问题了。R4_B_REPLY_49' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '切到乙后只问一个新问题，别复述旧内容。R4_B_NEW_QUESTION_49' })
      assert.equal(r4.run.status, 'done', r4.run.error)
      const bReqs = reqsTo(llm, RECEIVER_B).slice(beforeB)
      assert.equal(bReqs.length, 1, '乙只收到新问题这一轮（无多余审批/探查调用）')
      const bText = blob(bReqs[0]!)
      assertPresent(bText, ['R4_B_NEW_QUESTION_49', 'UNRELATED_A_BEFORE_49', 'UNRELATED_A_AFTER_49'], '乙收到作者新问题与无关讨论')
      assertAbsent(bText, ['H4H_IDEA_TWO_49', 'H4H_IDEA_ONE_49', 'H4H_COPIED_REPLY_49', 'H4H_ATTACH_SECRET_49', '受限参考_R4_HISTORY.txt', '旧版本地摘要', '【本会话本地摘要'], '乙实际请求不含旧选段/受限派生/旧摘要')
      // 作者本机历史、旧摘要、附件原文都未被删除。
      const localText = rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n')
      assertPresent(localText, ['H4H_IDEA_TWO_49', 'H4H_IDEA_ONE_49', 'H4H_COPIED_REPLY_49', 'UNRELATED_A_BEFORE_49', 'UNRELATED_A_AFTER_49'], '本机历史不丢')
      assertPresent(String(rt.store.one('SELECT summary FROM conversations WHERE id=?', conv).summary || ''), ['旧版本地摘要', 'H4H_COPIED_REPLY_49'], '旧本机摘要原样保留但未外发')
      assert.equal(rt.dialogueMaterials.readOriginalContent(att.attachmentId).bytes.toString('utf8').includes('H4H_ATTACH_SECRET_49'), true)
      // 新建本地确定性摘要时，由带入选段派生的复述不进入摘要；作者历史仍原样保留。
      const comp = rt.agent.compressConversation(conv, { maxMessages: 30 })
      assert.ok(comp.excludedRedactedMessageIds.includes(r2.sent.assistantMessageId), '带入选段派生回复被排除出模型承接摘要')
      assertAbsent(String(comp.summary), ['H4H_COPIED_REPLY_49', 'H4H_COPIED_REPLY_49'], '摘要不含带入选段的复述')
      assertPresent(rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n'), ['H4H_COPIED_REPLY_49'], '压缩摘要不改本机消息')
      assert.ok(r3Msg)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 同接收方显式重新带入同一选段可继续；不重新带入、切乙或切回甲（新代次）旧派生不复现', async () => {
  const dir = fresh('storyos-r49-r4-recarry-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成重新带入作品')
      llm.chatQueue.push({ text: '可选方向 A：H4R_SELECTED_49 让灯影先落在纸上。\n其他方向：H4R_UNSELECTED_49 不要带走。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, text: '给一个开头方向。R4R_FIRST_49' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      const excerpt = 'H4R_SELECTED_49 让灯影先落在纸上。'
      llm.chatQueue.push({ text: '甲按带入的选段复述：' + excerpt + ' 补充一句 H4R_DERIVED_EXTRA_49。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: excerpt }], text: '只按这一段展开。R4R_CARRY_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      // 同一实际接收方、同一代次，下一条明确再次带入同一选段：可继续引用上一轮由它派生的回复。
      llm.chatQueue.push({ text: '继续按同一选段讨论 H4R_SELECTED_49。R4R_RECARRIED_REPLY_49' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r2.sent.assistantMessageId, text: excerpt }], text: '继续刚才那个方向，这一段仍然有效。R4R_RECARRY_ASK_49' })
      assert.equal(r3.run.status, 'done', r3.run.error)
      const req3 = blob(lastChatRequest(llm)!)
      assertPresent(req3, ['R4R_RECARRY_ASK_49', excerpt, 'H4R_DERIVED_EXTRA_49'], '显式再次带入同一选段时，授权内可承接上一轮')
      // 来源是普通历史回复：原回复本来就属于当前会话普通历史，仍可见；由带入才产生的补充只在本轮重新带入时出现。
      assertPresent(req3, ['H4R_UNSELECTED_49'], '普通来源回复保持普通历史语义')
      // 同甲下一条不再带入：上一轮的两个带入选段派生回复都隐藏，普通作者消息仍在。
      llm.chatQueue.push({ text: '普通闲聊回复。R4R_PLAIN_AFTER_49' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '先不展开了，普通聊聊。R4R_NOCARRY_ASK_49' })
      assert.equal(r4.run.status, 'done', r4.run.error)
      const req4 = blob(lastChatRequest(llm)!)
      assertAbsent(req4, ['H4R_DERIVED_EXTRA_49', 'R4R_RECARRIED_REPLY_49'], '同甲不带入时旧选段派生的补充不再续用')
      assertPresent(req4, ['R4R_NOCARRY_ASK_49'], '作者原话照常发送')
      // 切乙：不带入旧选段的普通新问题成功；不能选回旧甲回复，也不能收到任何旧派生。
      switchTo(rt, llm, RECEIVER_B); const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '乙的普通回复。R4R_B_REPLY_49' })
      const r5 = await sendChat(rt, { workId: wid, conversationId: conv, text: '乙这边随便聊点别的。R4R_B_ASK_49' })
      assert.equal(r5.run.status, 'done', r5.run.error)
      const bNew = reqsTo(llm, RECEIVER_B).slice(beforeB); assert.equal(bNew.length, 1)
      assertAbsent(blob(bNew[0]!), ['R4R_RECARRIED_REPLY_49', 'R4R_RECARRIED_REPLY_49', 'H4R_DERIVED_EXTRA_49'], '切乙实际请求不含由选段派生的补充/再带入引用')
      const callsNow = llm.receiverLog.length
      const badCarry = await (async () => { try { rt.agent.sendChat({ workId: wid, conversationId: conv, text: '乙想偷偷带入旧甲的选段。', carriedExcerpts: [{ messageId: r2.sent.assistantMessageId, text: excerpt }] }); return null } catch (e: any) { return e } })()
      assert.ok(badCarry && badCarry.code === 'CARRIED_EXCERPT_RECEIVER_CHANGED'); assert.equal(llm.receiverLog.length, callsNow, '切乙带旧选段被拒且零请求')
      // 切回甲（新代次）：旧派生仍隐藏，新回复仍可直接正常对话。
      switchTo(rt, llm, RECEIVER_A); const beforeA2 = reqsTo(llm, RECEIVER_A).length
      llm.chatQueue.push({ text: '回到甲的新代次普通回复。R4R_A2_REPLY_49' })
      const r6 = await sendChat(rt, { workId: wid, conversationId: conv, text: '换回甲新聊一句。R4R_A2_ASK_49' })
      assert.equal(r6.run.status, 'done', r6.run.error)
      const a2Reqs = reqsTo(llm, RECEIVER_A).slice(beforeA2); assert.equal(a2Reqs.length, 1)
      assertAbsent(blob(a2Reqs[0]!), ['R4R_RECARRIED_REPLY_49', 'R4R_RECARRIED_REPLY_49', 'H4R_DERIVED_EXTRA_49'], '切回甲新代次实际请求不含旧选段派生的补充/再带入引用')
      assertPresent(blob(a2Reqs[0]!), ['R4R_A2_ASK_49'], '切回甲新问题')
      assertPresent(rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n'), ['H4R_DERIVED_EXTRA_49', 'R4R_RECARRIED_REPLY_49'], '本机旧派生仍可查看')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 旧版本仅记录 carriedExcerptSourceIds/replyTo 的助手回复：回退同轮冻结选段识别；缺摘要或来源记录时 fail-closed 隐藏', async () => {
  const dir = fresh('storyos-r49-r4-legacy-derived-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成旧元数据派生作品')
      const att = await addText(rt, conv, wid, '旧格式受限原件.txt', 'H4L_ATTACH_SECRET_49 这份一次性材料生成了旧格式选段来源。')
      llm.chatQueue.push({ text: '可选句：H4L_LEGACY_PICK_49 这是甲旧回复里的一段。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '给一句话。R4L_FIRST_49' })
      assert.equal(r1.run.status, 'done', r1.run.error); assert.equal(metaOf(rt, r1.sent.assistantMessageId).materialDerived, true)
      const excerpt = 'H4L_LEGACY_PICK_49 这是甲旧回复里的一段。'
      llm.chatQueue.push({ text: '旧版本回复复述 H4L_LEGACY_PICK_49；附带 H4L_OLD_REPLY_SECRET_49。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: excerpt }], text: '照抄选段。R4L_COPY_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      // 模拟上一版写入的助手 meta：只有 receiver 绑定、replyTo 与 carriedExcerptSourceIds，没有本轮新增的显式 origins 字段。
      const oldMeta = metaOf(rt, r2.sent.assistantMessageId); delete oldMeta.carriedExcerptDerived; delete oldMeta.carriedExcerptOrigins
      rt.store.run('UPDATE messages SET meta_json=? WHERE id=?', JSON.stringify(oldMeta), r2.sent.assistantMessageId)
      // 同甲无选段的下一轮：旧格式仍由 replyTo 指向的冻结用户消息还原来源并隐藏。
      llm.chatQueue.push({ text: '普通下一轮。R4L_PLAIN_49' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '不用带了，聊别的。R4L_AFTER_49' }); assert.equal(r3.run.status, 'done', r3.run.error)
      assertAbsent(blob(lastChatRequest(llm)!), ['H4L_LEGACY_PICK_49', 'H4L_OLD_REPLY_SECRET_49'], '旧格式同甲未带入')
      // 切乙：旧格式仍不泄漏旧派生，只收到新问题。
      switchTo(rt, llm, RECEIVER_B); const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '乙新回答。R4L_B_REPLY_49' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, text: '乙新问题。R4L_B_ASK_49' }); assert.equal(r4.run.status, 'done', r4.run.error)
      const bReq = blob(reqsTo(llm, RECEIVER_B)[beforeB])
      assertPresent(bReq, ['R4L_B_ASK_49', 'R4L_PLAIN_49'], '乙有新问题与无关回复')
      assertAbsent(bReq, ['H4L_LEGACY_PICK_49', 'H4L_OLD_REPLY_SECRET_49'], '乙旧格式派生不泄漏')
      // 真正无法还原摘要的旧记录（只有来源 ID 标记，冻结用户消息缺失）：仍 fail-closed，不在任何请求出现原复述。
      rt.store.run("UPDATE messages SET context_json='{}', meta_json='{}' WHERE id=?", r2.sent.userMessageId)
      switchTo(rt, llm, RECEIVER_A); const beforeA2 = llm.receiverLog.length
      llm.chatQueue.push({ text: '甲新代次普通回答。R4L_A2_REPLY_49' })
      const r5 = await sendChat(rt, { workId: wid, conversationId: conv, text: '再普通聊一句。R4L_A2_ASK_49' }); assert.equal(r5.run.status, 'done', r5.run.error)
      const newA = llm.receiverLog.slice(beforeA2); assert.equal(newA.length, 1)
      assertAbsent(blob(newA[0]), ['H4L_OLD_REPLY_SECRET_49'], '来源不完整的旧派生回复仍不可见')
      assertPresent(rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n'), ['H4L_OLD_REPLY_SECRET_49'], '旧回复原文只保留在本机')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 同一回复同时受附件与带入选段限制：需同接收方同代次并重新获准两者才进历史，缺任一隐藏；切乙都不可见', async () => {
  const dir = fresh('storyos-r49-r4-combined-origin-')
  try {
    const llm: any = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成双来源回复作品')
      const att0 = await addText(rt, conv, wid, '双来源选段原件.txt', 'H4C_SOURCE_ATT_SECRET_49 这份材料生成供带入的选段。')
      llm.chatQueue.push({ text: '可供带入的选段 H4C_EXCERPT_49 先留着。' })
      const r0 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att0.attachmentId], text: '先根据材料给一句可选的。R4C_SOURCE_49' }); assert.equal(r0.run.status, 'done', r0.run.error)
      assert.equal(metaOf(rt, r0.sent.assistantMessageId).materialDerived, true)
      const excerpt = 'H4C_EXCERPT_49 先留着。'
      const att = await addText(rt, conv, wid, '双来源合成附件.txt', 'H4C_ATTACH_SECRET_49 只供当次组合回复。')
      llm.chatQueue.push({ text: '综合带入的 H4C_EXCERPT_49 与附件，回复 H4C_COMBINED_ONLY_49。' })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], carriedExcerpts: [{ messageId: r0.sent.assistantMessageId, text: excerpt }], text: '同时参考这句话和附件回一句。R4C_BOTH_49' })
      assert.equal(r1.run.status, 'done', r1.run.error)
      const m1 = metaOf(rt, r1.sent.assistantMessageId); assert.equal(m1.materialDerived, true); assert.equal(m1.carriedExcerptDerived, true)
      // 都不重新获准：隐藏组合回复。
      llm.chatQueue.push({ text: '都不带的普通回复。R4C_NONE_49' })
      await sendChat(rt, { workId: wid, conversationId: conv, text: '先不带任何材料，继续写。R4C_NONE_ASK_49' })
      assertAbsent(blob(lastChatRequest(llm)!), ['H4C_COMBINED_ONLY_49', 'H4C_ATTACH_SECRET_49', 'H4C_SOURCE_ATT_SECRET_49', 'H4C_EXCERPT_49'], '两来源都不再获准')
      // 只重新获准附件：材料部分可见，但带入选段部分未重新带入，组合回复仍隐藏。附件需再次设为 once。
      rt.dialogueMaterials.setDeliveryMode(att.attachmentId, 'once')
      llm.chatQueue.push({ text: '只带附件时的回复。R4C_ONLY_ATT_49' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '只重新附上原件。R4C_ATT_ASK_49' })
      assert.equal(r2.run.status, 'done', r2.run.error)
      const req2 = blob(lastChatRequest(llm)!); assertPresent(req2, ['H4C_ATTACH_SECRET_49', '双来源合成附件.txt'], '重新附上原件的请求可读材料'); assertAbsent(req2, ['H4C_COMBINED_ONLY_49', 'H4C_EXCERPT_49', 'H4C_SOURCE_ATT_SECRET_49'], '只重新获准附件不恢复带入选段的派生或旧来源附件')
      // 只重新带入选段：原文选段出现，但附件与组合回复仍隐藏。
      llm.chatQueue.push({ text: '只带选段时的回复。R4C_ONLY_EXCERPT_49' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r0.sent.assistantMessageId, text: excerpt }], text: '只重新带入刚才的选段。R4C_EXCERPT_ASK_49' })
      assert.equal(r3.run.status, 'done', r3.run.error)
      const req3 = blob(lastChatRequest(llm)!); assertPresent(req3, [excerpt], '只带入选段仍可发送本身'); assertAbsent(req3, ['H4C_COMBINED_ONLY_49', 'H4C_ATTACH_SECRET_49'], '只重新获准选段不恢复附件派生')
      // 同一接收方同代次同时重新获准两者：组合回复才回到模型上下文。
      rt.dialogueMaterials.setDeliveryMode(att.attachmentId, 'once')
      llm.chatQueue.push({ text: '两个都重新带来时的回复。R4C_BOTH_AGAIN_49' })
      const r4 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], carriedExcerpts: [{ messageId: r0.sent.assistantMessageId, text: excerpt }], text: '两个都重新带上。R4C_BOTH_ASK_49' })
      assert.equal(r4.run.status, 'done', r4.run.error)
      assertPresent(blob(lastChatRequest(llm)!), ['H4C_COMBINED_ONLY_49', 'H4C_EXCERPT_49', 'H4C_ATTACH_SECRET_49'], '两来源都重新获准时组合回复可承接')
      // 切乙：即便作者新问题不带任何受限内容，乙也不能收到组合回复、旧选段、旧附件。
      switchTo(rt, llm, RECEIVER_B); const beforeB = reqsTo(llm, RECEIVER_B).length
      llm.chatQueue.push({ text: '乙普通回答。R4C_B_REPLY_49' })
      const r5 = await sendChat(rt, { workId: wid, conversationId: conv, text: '乙的新问题，聊别的。R4C_B_ASK_49' }); assert.equal(r5.run.status, 'done', r5.run.error)
      const bReq = blob(reqsTo(llm, RECEIVER_B)[beforeB]); assert.equal(reqsTo(llm, RECEIVER_B).length - beforeB, 1)
      assertPresent(bReq, ['R4C_B_ASK_49'], '乙收到新问题')
      assertAbsent(bReq, ['H4C_COMBINED_ONLY_49', 'H4C_ATTACH_SECRET_49', '双来源合成附件.txt', 'H4C_EXCERPT_49'], '切乙后乙实际请求')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 重启同库：切乙并重启后旧附件/旧选段/甲复述仍隐藏，无关讨论与新问题正常；接收方代次与原受限来源持久保留', async () => {
  const dir = fresh('storyos-r49-r4-restart-history-')
  try {
    const llm: any = new R49Llm(); let rt = makeRuntime(dir, llm, { r45Standalone: false })
    let wid = ''; let conv = ''; let r1Id = ''; let r2Id = ''
    try {
      const made = makeWorkConv(rt, '合成重启派生边界作品'); wid = made.wid; conv = made.conv
      llm.chatQueue.push({ text: '重启前无关旧讨论 R4X_UNRELATED_BEFORE_49。' })
      const r0 = await sendChat(rt, { workId: wid, conversationId: conv, text: '先聊聊设定。R4X_PRE_49' }); assert.equal(r0.run.status, 'done', r0.run.error)
      const att = await addText(rt, conv, wid, '重启边界一次性参考.txt', 'R4X_ATTACH_SECRET_49 只供首答。')
      const excerpt = 'R4X_IDEA_TWO_49 灯芯里的半行字先不读出声。'
      llm.chatQueue.push({ text: '一 R4X_IDEA_ONE_49。\n二 ' + excerpt })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '据材料给两个想法。R4X_IDEA_ASK_49' }); assert.equal(r1.run.status, 'done', r1.run.error); r1Id = r1.sent.assistantMessageId
      llm.chatQueue.push({ text: '甲复述选段内容 R4X_COPIED_REPLY_49。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1Id, text: excerpt }], text: '照抄选段独有标记。R4X_COPY_ASK_49' }); assert.equal(r2.run.status, 'done', r2.run.error); r2Id = r2.sent.assistantMessageId
      llm.chatQueue.push({ text: '不带入之后的普通无关讨论 R4X_UNRELATED_AFTER_49。' })
      const r3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '聊点别的。R4X_AFTER_49' }); assert.equal(r3.run.status, 'done', r3.run.error)
      const moved = switchTo(rt, llm, RECEIVER_B); assert.equal(moved.receiverChanged, true); assert.equal(moved.generation, 2)
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '切换本身不发模型请求')
    } finally { rt.cleanup() }
    // 完全关闭后重新打开同一数据目录，配置仍为乙：读取持久代次，不因进程重开重置为 1 或复活旧派生的可见性。
    const llm2: any = new R49Llm(); llm2.setReceiver(RECEIVER_B)
    rt = makeRuntime(dir, llm2, { r45Standalone: false })
    try {
      assert.equal(rt.dialogueMaterials.receiverGeneration(), 2, '重启后保持已持久化授权代次')
      llm2.chatQueue.push({ text: '乙重启后正常回答 R4X_B_REPLY_49。' })
      const rb = await sendChat(rt, { workId: wid, conversationId: conv, text: '重启后的新问题，只聊现在的安排。R4X_RESTART_B_ASK_49' }); assert.equal(rb.run.status, 'done', rb.run.error)
      const bReqs = reqsTo(llm2, RECEIVER_B); assert.equal(bReqs.length, 1); const bText = blob(bReqs[0]!)
      assertPresent(bText, ['R4X_RESTART_B_ASK_49', 'R4X_UNRELATED_BEFORE_49', 'R4X_UNRELATED_AFTER_49'], '重启后乙收到新问题与无关讨论')
      assertAbsent(bText, ['R4X_IDEA_ONE_49', 'R4X_IDEA_TWO_49', 'R4X_COPIED_REPLY_49', 'R4X_ATTACH_SECRET_49', '重启边界一次性参考.txt'], '重启后乙实际请求不含旧选段/附件/甲复述')
      // 本机历史与来源记录仍完整，来源/接收方元数据没有被重启清理。
      const local = rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n')
      assertPresent(local, ['R4X_IDEA_ONE_49', 'R4X_IDEA_TWO_49', 'R4X_COPIED_REPLY_49', 'R4X_UNRELATED_BEFORE_49', 'R4X_UNRELATED_AFTER_49', 'R4X_B_REPLY_49'], '重启后本机历史完整')
      const m2 = metaOf(rt, r2Id); assert.equal(m2.carriedExcerptDerived, true); assert.equal(m2.receiverId, RECEIVER_A); assert.equal(m2.receiverGeneration, 1); assert.equal(m2.carriedExcerptSourceIds[0], r1Id)
      const m1 = metaOf(rt, r1Id); assert.equal(m1.materialDerived, true); assert.equal(m1.receiverGeneration, 1)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

