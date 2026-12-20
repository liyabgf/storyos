import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B } from './helpers.ts'
import { startApi } from './review-fix-helpers.ts'

function metaOf(rt: any, messageId: string): any { return JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', messageId).meta_json) }

test('R49 复核整改A：carriedExcerpts 服务端权威绑定当前接收方+授权代次；A 选段可发送，切乙/换回甲(代次递增)旧选段 409 且零请求零消息，新回复新代次可选；/health 公开安全接收方与代次', async () => {
  const dir = fresh('storyos-r49-carried-binding-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    const srv = await startApi(rt)
    try {
      const { wid, conv } = makeWorkConv(rt, '合成接收方绑定作品')
      const att = await addText(rt, conv, wid, '绑定原件_BIND_FILE_49.txt', 'BIND_ATT_SECRET_49 附件原文只供首答。')
      const reply = '开头甲 MARK_BIND_ONE_49 不随选段发送。\n开头乙 MARK_BIND_TWO_49 这段只带走。\n备用 MARK_BIND_THREE_49 不带走。'
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_bind_read_49', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: att.attachmentId }) }] })
      llm.chatQueue.push({ text: reply })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '先给我两个开头。BIND_FIRST_TEXT_49' })
      assert.equal(first.run.status, 'done', first.run.error)
      assert.equal(rt.dialogueMaterials.getAttachment(att.attachmentId).deliveryMode, 'off')
      const sourceA = first.sent.assistantMessageId
      const metaA = metaOf(rt, sourceA)
      assert.equal(metaA.r48Message, true); assert.equal(metaA.receiverId, RECEIVER_A); assert.equal(metaA.receiverConfirmed, true); assert.equal(metaA.receiverGeneration, 1)
      assert.equal(metaOf(rt, first.sent.userMessageId).receiverGeneration, 1, '即使用过附件的用户消息也记录当前代次')
      // /health 公开只读接收方与代次，不含密钥或指纹字段。
      const h1 = await srv.api('GET', '/health')
      assert.equal(h1.status, 200); assert.deepEqual(h1.json.data.deliveryReceiver, { id: RECEIVER_A, confirmed: true, basis: llm.receiver.basis })
      assert.equal(h1.json.data.receiverGeneration, 1)
      assert.equal(Object.keys(h1.json.data.deliveryReceiver).sort().join(','), 'basis,confirmed,id')
      const healthText = JSON.stringify(h1.json.data)
      assertAbsent(healthText, ['apiKey', 'credential', 'fingerprint', 'secret', 'Bearer'], '/health 公开字段')
      // 未切服务：A 的旧选段可在 A 成功发送，历史整条隐藏旧回复，只带入精确选段。
      const excerptA = 'MARK_BIND_TWO_49 这段只带走。'
      const start = reply.indexOf(excerptA); const end = start + excerptA.length
      llm.chatQueue.push({ text: '甲按你带入的选段继续写。' })
      const carriedA = await sendChat(rt, { workId: wid, conversationId: conv, authorNote: 'BIND_NOTE_49 补充说明照常生效。', carriedExcerpts: [{ messageId: sourceA, text: excerptA, start, end }], text: '按第二种开头继续写。BIND_A_SECOND_TEXT_49' })
      assert.equal(carriedA.run.status, 'done', carriedA.run.error)
      const reqA = lastChatRequest(llm)!
      assertPresent(blob(reqA), ['BIND_A_SECOND_TEXT_49', 'BIND_NOTE_49', '【作者本轮明确带入的此前助手文字', excerptA], 'A 同接收方同代次携带成功')
      assertAbsent(blob(reqA), ['MARK_BIND_ONE_49', 'MARK_BIND_THREE_49', 'BIND_ATT_SECRET_49', '绑定原件_BIND_FILE_49.txt'], 'A 同代次携带请求只含选段')
      const ctxA = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', carriedA.sent.userMessageId).context_json)
      assert.equal(ctxA.carriedExcerpts[0].sourceReceiver.id, RECEIVER_A); assert.equal(ctxA.carriedExcerpts[0].sourceReceiver.generation, 1)
      // 切到乙：/health 先核对变化，代次递增到 2；旧 A 选段发送 409、不调用模型、不写消息/运行。
      llm.setReceiver(RECEIVER_B)
      const h2 = await srv.api('GET', '/health')
      assert.equal(h2.status, 200); assert.equal(h2.json.data.deliveryReceiver.id, RECEIVER_B); assert.equal(h2.json.data.deliveryReceiver.confirmed, true); assert.equal(h2.json.data.receiverGeneration, 2)
      const msgCountBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?', conv).n)
      const runCountBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM runs WHERE conversation_id=?', conv).n)
      const callsBeforeB = llm.receiverLog.length
      const rejectB = await srv.api('POST', '/chat/send', { workId: wid, conversationId: conv, text: '还在吗？BIND_SEND_B_OLD_49', carriedExcerpts: [{ messageId: sourceA, text: excerptA, start, end }] })
      assert.equal(rejectB.status, 409, JSON.stringify(rejectB.json).slice(0, 500)); assert.equal(rejectB.json.ok, false)
      assert.equal(rejectB.json.error.code, 'CARRIED_EXCERPT_RECEIVER_CHANGED'); assert.match(rejectB.json.error.message, /之前的接收方或授权版本/); assert.match(rejectB.json.error.message, /重新选择|重新带入/)
      assert.equal(llm.receiverLog.length, callsBeforeB, '切乙后旧选段零模型请求')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?', conv).n), msgCountBefore, '被拒请求不写消息')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM runs WHERE conversation_id=?', conv).n), runCountBefore, '被拒请求不建运行')
      // 直接调用 agent.sendChat 同样抛出相同 code（非 HTTP 路径）。
      assert.throws(() => rt.agent.sendChat({ workId: wid, conversationId: conv, text: '再试一次旧选段。', carriedExcerpts: [{ messageId: sourceA, text: excerptA }] }), (e: any) => e.code === 'CARRIED_EXCERPT_RECEIVER_CHANGED' && e.status === 409)
      assert.equal(llm.receiverLog.length, callsBeforeB)
      // 乙的新回复：meta 记录 B+代次2（无附件也记录）；B 可在同代次带入，发送成功。
      llm.chatQueue.push({ text: '乙的新回复 MARK_BIND_B_49 可以选这一段。' })
      const bReply = await sendChat(rt, { workId: wid, conversationId: conv, text: '乙这边先普通聊一句。BIND_B_PLAIN_49' })
      assert.equal(bReply.run.status, 'done', bReply.run.error)
      const metaB = metaOf(rt, bReply.sent.assistantMessageId)
      assert.equal(metaB.receiverId, RECEIVER_B); assert.equal(metaB.receiverConfirmed, true); assert.equal(metaB.receiverGeneration, 2)
      const excerptB = 'MARK_BIND_B_49 可以选这一段。'
      llm.chatQueue.push({ text: '乙按带入的乙回复继续。' })
      const carriedB = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: bReply.sent.assistantMessageId, text: excerptB }], text: '按你刚才那段继续。BIND_B_CARRIED_49' })
      assert.equal(carriedB.run.status, 'done', carriedB.run.error)
      const reqB = lastChatRequest(llm)!
      assertPresent(blob(reqB), ['BIND_B_CARRIED_49', excerptB], 'B 新回复同代次可选段发送')
      assertAbsent(blob(reqB), ['MARK_BIND_ONE_49', 'MARK_BIND_THREE_49', 'BIND_ATT_SECRET_49', '绑定原件_BIND_FILE_49.txt'], 'B 请求不夹带旧 A 附件/旧回复')
      // 切回甲：代次递增到 3；即使接收方 ID 与旧 A 来源相同，旧代次选段仍拒绝；旧 B 也拒绝。
      llm.setReceiver(RECEIVER_A)
      const h3 = await srv.api('GET', '/health')
      assert.equal(h3.json.data.deliveryReceiver.id, RECEIVER_A); assert.equal(h3.json.data.receiverGeneration, 3)
      const callsBeforeReturnA = llm.receiverLog.length
      const rejectOldA = await srv.api('POST', '/chat/send', { workId: wid, conversationId: conv, text: '换回甲还带旧句。BIND_RETURN_A_OLD_49', carriedExcerpts: [{ messageId: sourceA, text: excerptA }] })
      assert.equal(rejectOldA.status, 409); assert.equal(rejectOldA.json.error.code, 'CARRIED_EXCERPT_RECEIVER_CHANGED')
      const rejectOldB = await srv.api('POST', '/chat/send', { workId: wid, conversationId: conv, text: '换回甲带乙的旧句。BIND_RETURN_B_OLD_49', carriedExcerpts: [{ messageId: bReply.sent.assistantMessageId, text: excerptB }] })
      assert.equal(rejectOldB.status, 409); assert.equal(rejectOldB.json.error.code, 'CARRIED_EXCERPT_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, callsBeforeReturnA, '换回甲后旧代次/旧接收方选段零请求')
      // 同一代次甲的新回复可以正常被带入。
      llm.chatQueue.push({ text: '回到甲的新回复 MARK_BIND_A_NEW_49 新代次。' })
      const aNew = await sendChat(rt, { workId: wid, conversationId: conv, text: '回到甲了，再聊一句。BIND_A_BACK_49' })
      assert.equal(aNew.run.status, 'done', aNew.run.error)
      const metaANew = metaOf(rt, aNew.sent.assistantMessageId)
      assert.equal(metaANew.receiverId, RECEIVER_A); assert.equal(metaANew.receiverGeneration, 3)
      const excerptANew = 'MARK_BIND_A_NEW_49 新代次。'
      llm.chatQueue.push({ text: '甲新代次按选段继续。' })
      const carriedANew = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: aNew.sent.assistantMessageId, text: excerptANew }], text: '按你刚回到甲说的那句继续。BIND_A_NEW_CARRIED_49' })
      assert.equal(carriedANew.run.status, 'done', carriedANew.run.error)
      assertPresent(blob(lastChatRequest(llm)!), [excerptANew, 'BIND_A_NEW_CARRIED_49'], '新代次甲回复可选段发送')
      // 接收方无法确认时 fail-closed。
      llm.setReceiver(null, false)
      const h4 = await srv.api('GET', '/health')
      assert.equal(h4.json.data.deliveryReceiver.confirmed, false); assert.equal(h4.json.data.deliveryReceiver.id, null); assert.equal(h4.json.data.receiverGeneration, 4)
      const callsBeforeUnconf = llm.receiverLog.length
      const rejectUnconf = await srv.api('POST', '/chat/send', { workId: wid, conversationId: conv, text: '接收方不明时带选段。', carriedExcerpts: [{ messageId: aNew.sent.assistantMessageId, text: excerptANew }] })
      assert.equal(rejectUnconf.status, 409); assert.equal(rejectUnconf.json.error.code, 'CARRIED_EXCERPT_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, callsBeforeUnconf)
    } finally { await srv.close(); rt.cleanup() }
  } finally { scrub(dir) }
})
