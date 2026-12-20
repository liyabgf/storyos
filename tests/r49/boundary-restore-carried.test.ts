import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { restoreBackupStagedReviewed } from '../../src/domain/backup.ts'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, waitRun, toolCalls, chatRequests, lastChatRequest, blob, assertAbsent, assertPresent, sleep } from './helpers.ts'

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

test('R49 一次性附件后的连续工作：carriedExcerpts 只发送作者明确选中的精确选段（非附件续期/非整条旧回复），下一条不自动续用；校验来源/原文子串/上限/authorNote', async () => {
  const dir = fresh('storyos-r49-carried-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成一次性带入作品')
      const att = await addText(rt, conv, wid, '原件文件名_CARRIED_FILE_49.txt', 'ATT_ORIGINAL_SECRET_49 这是附件原文，不能随带入选段再次发送。')
      const reply = '方案甲：MARK_SCHEME_ONE_49 揭开真相的开头。\n方案乙：MARK_SCHEME_TWO_49 只取这一段。\n其他段落：MARK_SCHEME_OTHER_49 不要带入。'
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_once_49', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: att.attachmentId }) }] })
      llm.chatQueue.push({ text: reply })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '一次性材料：请给两个开头。ORIGINAL_AUTHOR_TEXT_49' })
      assert.equal(first.run.status, 'done', first.run.error)
      assertPresent(String(first.run.message.content), ['MARK_SCHEME_ONE_49', 'MARK_SCHEME_TWO_49', 'MARK_SCHEME_OTHER_49'], '首答完整保存')
      assert.equal(rt.dialogueMaterials.getAttachment(att.attachmentId).deliveryMode, 'off', '一次性附件已消耗')
      assert.equal(rt.dialogueMaterials.getAttachment(att.attachmentId).deliveryOrigin, 'consumed')
      const assistantId = first.sent.assistantMessageId
      const excerpt = 'MARK_SCHEME_TWO_49 只取这一段。'
      const start = reply.indexOf(excerpt); const end = start + excerpt.length
      const prefsBefore = rt.store.all('SELECT id,content,active FROM preferences ORDER BY id')
      const matsBefore = rt.store.all('SELECT id,title,body FROM materials ORDER BY id')
      // 下一条：作者明确只带入“方案乙”选段（附 start/end 与原话/补充说明分开）。
      llm.chatQueue.push({ text: '好的，只按第二种写。' })
      const second = await sendChat(rt, { workId: wid, conversationId: conv, text: '只按第二种写。SECOND_AUTHOR_TEXT_49', authorNote: 'CARRIED_NOTE_49 补充要求，不替代原话。', carriedExcerpts: [{ messageId: assistantId, text: excerpt, start, end }] })
      assert.equal(second.run.status, 'done', second.run.error)
      const req2 = lastChatRequest(llm)!
      assertPresent(blob(req2), ['SECOND_AUTHOR_TEXT_49', 'CARRIED_NOTE_49', '【作者本轮明确带入的此前助手文字｜仅此选段，不代表旧回复其余内容获准或附件授权延长】逐字：', excerpt], '带入选段的实际请求')
      const req2User = (() => { const mm: any = req2.request.messages.filter((m: any) => m.role === 'user').at(-1); return Array.isArray(mm?.content) ? mm.content.map((b: any) => String(b?.text || '')).join('') : String(mm?.content || '') })()
      assertPresent(req2User, ['作者消息：', '只按第二种写。SECOND_AUTHOR_TEXT_49', '【作者补充说明｜不替代原话、不改写已选目标】', 'CARRIED_NOTE_49', '【作者本轮明确带入的此前助手文字｜仅此选段，不代表旧回复其余内容获准或附件授权延长】逐字：', excerpt], '带入选段与作者原话/补充说明在当前用户消息中各一次')
      assertAbsent(String(req2.request.system || ''), ['【作者原话】', 'SECOND_AUTHOR_TEXT_49', '【作者补充说明', 'CARRIED_NOTE_49', '【作者本轮明确带入的此前助手文字', excerpt], 'system 不重复当前作者原话/补充说明/带入选段')
      const req2All = String(JSON.stringify(req2.request)); for (const marker of ['SECOND_AUTHOR_TEXT_49', 'CARRIED_NOTE_49', excerpt]) assert.equal(req2All.split(marker).length - 1, 1, '当前请求中原文标记只出现一次：' + marker)
      assertAbsent(blob(req2), ['MARK_SCHEME_ONE_49', 'MARK_SCHEME_OTHER_49', 'ATT_ORIGINAL_SECRET_49', '原件文件名_CARRIED_FILE_49.txt', att.attachmentId, 'storyos_dialogue_materials_read'], '带入选段请求不得含旧回复其余部分/附件原文/文件名/回读工具')
      assert.ok(!JSON.stringify(req2.request.tools || []).includes('storyos_dialogue_materials_read'), '下一条未重新选择附件不提供回读工具')
      const storedCtx = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', second.sent.userMessageId).context_json)
      assert.equal(storedCtx.carriedExcerpts.length, 1)
      const ce = storedCtx.carriedExcerpts[0]
      assert.equal(ce.sourceMessageId, assistantId); assert.equal(ce.text, excerpt); assert.equal(ce.start, start); assert.equal(ce.end, end); assert.equal(ce.sha256, sha(excerpt))
      assert.equal(ce.receiver.id, llm.receiver.id); assert.equal(ce.receiver.confirmed, true); assert.equal(typeof ce.receiver.basis, 'string')
      const userMeta = JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', second.sent.userMessageId).meta_json)
      assert.equal(userMeta.carriedExcerpts[0].sourceMessageId, assistantId); assert.equal(userMeta.receiverId, llm.receiver.id)
      assert.equal(storedCtx.authorNote, 'CARRIED_NOTE_49 补充要求，不替代原话。')
      // 不写入偏好、材料、长期记忆；只读上下文。
      assert.deepEqual(rt.store.all('SELECT id,content,active FROM preferences ORDER BY id'), prefsBefore)
      assert.deepEqual(rt.store.all('SELECT id,title,body FROM materials ORDER BY id'), matsBefore)
      // 再下一条不带选段：不自动续用任何旧标记。
      llm.chatQueue.push({ text: '普通继续。' })
      const third = await sendChat(rt, { workId: wid, conversationId: conv, text: '先聊别的。THIRD_AUTHOR_TEXT_49' })
      assert.equal(third.run.status, 'done', third.run.error)
      const req3 = lastChatRequest(llm)!
      assertPresent(blob(req3), ['THIRD_AUTHOR_TEXT_49'], '第三条作者原话')
      assertAbsent(blob(req3), ['MARK_SCHEME_TWO_49', 'MARK_SCHEME_ONE_49', 'MARK_SCHEME_OTHER_49', 'ATT_ORIGINAL_SECRET_49', '原件文件名_CARRIED_FILE_49.txt', '【作者本轮明确带入的此前助手文字'], '下一条不带选段时不含任何旧标记/旧附件/带入标签')
      assertAbsent(req3.request.system, ['CARRIED_NOTE_49'], '补充说明不自动续用')
      // 校验：改写/非原文子串、范围不符、来源不是当前会话当前作品已完成助手消息、数量/长度上限。
      const beforeMsgCount = Number(rt.store.one('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?', conv).n)
      const assertReject = (body: any, code: string) => { const callsBefore = llm.receiverLog.length; assert.throws(() => rt.agent.sendChat({ workId: wid, conversationId: conv, text: '非法带入测试。', ...body }), (e: any) => e.code === code); assert.equal(llm.receiverLog.length, callsBefore, '校验失败不调用模型') }
      assertReject({ carriedExcerpts: [{ messageId: assistantId, text: '被改写过的第二种方案' }] }, 'CARRIED_EXCERPT_MISMATCH')
      assertReject({ carriedExcerpts: [{ messageId: assistantId, text: excerpt, start: start + 1, end: end + 1 }] }, 'CARRIED_EXCERPT_MISMATCH')
      assertReject({ carriedExcerpts: [{ messageId: second.sent.userMessageId, text: '只按第二种写。' }] }, 'CARRIED_EXCERPT_SOURCE_INVALID')
      assertReject({ carriedExcerpts: Array.from({ length: 9 }, () => ({ messageId: assistantId, text: excerpt })) }, 'CARRIED_EXCERPT_TOO_MANY')
      assertReject({ carriedExcerpts: [{ messageId: assistantId, text: 'X'.repeat(4001) }] }, 'CARRIED_EXCERPT_TOO_LONG')
      assertReject({ authorNote: 'N'.repeat(20001) }, 'AUTHOR_NOTE_TOO_LONG')
      assertReject({ authorNote: { bad: true } as any }, 'AUTHOR_NOTE_INVALID')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?', conv).n), beforeMsgCount, '校验失败不写入消息')
      // 总长 > 12000：另造一条长助手回复，四个合法 3500 字选段累计超限。
      const conv2 = rt.agent.createConversation({ workId: wid, title: '长回复会话' }).id
      llm.chatQueue.push({ text: 'A'.repeat(5000) })
      const longRun = await sendChat(rt, { workId: wid, conversationId: conv2, text: '请给一段很长的普通文字。' })
      assert.equal(longRun.run.status, 'done', longRun.run.error)
      const longId = longRun.sent.assistantMessageId
      assertReject({ conversationId: conv2, carriedExcerpts: Array.from({ length: 4 }, () => ({ messageId: longId, text: 'A'.repeat(3500) })) }, 'CARRIED_EXCERPTS_TOO_LONG')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 从无书讨论建书：保留原始来源元数据不漂白；复制附件仅作者显式选中的 temp/ready 且默认 off 不续旧 once；切乙后新书实际请求/read_discussion 不含旧秘密，原讨论不动', async () => {
  const dir = fresh('storyos-r49-promote-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const conv = rt.agent.createConversation({ title: '无书讨论_R49' }).id
      const att = await addText(rt, conv, null, '讨论附件_PROMOTE_FILE_49.txt', 'PROMOTE_ATT_SECRET_49 这是讨论时读过的附件正文。')
      const attOther = await addText(rt, conv, null, '未选附件_PROMOTE_OTHER_49.txt', 'NOT_SELECTED_ATT_SECRET_49 作者未选中不应复制。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_discuss_49', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: att.attachmentId }) }] })
      llm.chatQueue.push({ text: '助手讨论回复 PROMOTE_ASSISTANT_SECRET_49 根据附件写成方案。' })
      const first = await sendChat(rt, { conversationId: conv, workId: null, attachmentIds: [att.attachmentId], text: '先在无书讨论里读附件。PROMOTE_USER_TEXT_49' })
      assert.equal(first.run.status, 'done', first.run.error)
      assertPresent(String(first.run.message.content), ['PROMOTE_ASSISTANT_SECRET_49'], '讨论助手回复含秘密')
      const oldUserRaw = rt.store.one('SELECT * FROM messages WHERE id=?', first.sent.userMessageId)
      const oldAssistRaw = rt.store.one('SELECT * FROM messages WHERE id=?', first.sent.assistantMessageId)
      const oldMetaBefore = { user: oldUserRaw.meta_json, assist: oldAssistRaw.meta_json }
      const promoted = rt.agent.promoteConversation(conv, { title: '带讨论建书_PROMOTE_49', attachmentIds: [att.attachmentId] })
      assert.equal(promoted.copiedMessages, 2)
      assert.equal(promoted.copiedAttachmentIds.length, 1, '只复制作者显式选中的那一份附件')
      const newAttId = promoted.copiedAttachmentIds[0]
      assert.notEqual(newAttId, att.attachmentId)
      const newAtt = rt.dialogueMaterials.getAttachment(newAttId)
      assert.equal(newAtt.conversationId, promoted.conversationId); assert.equal(newAtt.scope, 'temp'); assert.equal(newAtt.status, 'ready')
      assert.equal(newAtt.deliveryMode, 'off', '新会话复制的附件默认 off，不续旧 once/授权'); assert.equal(newAtt.deliveryBoundReceiver, null)
      assert.equal(rt.dialogueMaterials.getAttachment(attOther.attachmentId).conversationId, conv, '未选附件没有被复制，仍在旧会话')
      const copied = rt.store.all('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at,rowid', promoted.conversationId)
      assert.equal(copied.length, 2)
      for (const m of copied) {
        const meta = JSON.parse(m.meta_json)
        assert.equal(meta.promotedFromConversationId, conv); assert.equal(meta.originalRole, m.role)
        assert.equal(meta.receiverId, llm.receiver.id, '接收方元数据随复制保留')
        assert.equal(meta.r48Message === true || m.role === 'user', true)
        if (m.role === 'assistant') { assert.equal(meta.r48Message, true); assert.equal(meta.materialDerived, true); assert.ok(meta.materialAttachmentIds.includes(att.attachmentId)); assert.equal(meta.promotedMaterialWithheld, true) }
        if (m.role === 'user') { assert.equal(meta.autoGenerated, false); assert.ok(meta.materialAttachmentIds.includes(att.attachmentId)) }
      }
      // 原讨论记录不动。
      assert.equal(rt.store.one('SELECT meta_json FROM messages WHERE id=?', first.sent.userMessageId).meta_json, oldMetaBefore.user)
      assert.equal(rt.store.one('SELECT meta_json FROM messages WHERE id=?', first.sent.assistantMessageId).meta_json, oldMetaBefore.assist)
      assert.ok(rt.store.one('SELECT content FROM messages WHERE id=?', first.sent.assistantMessageId).content.includes('PROMOTE_ASSISTANT_SECRET_49'))
      // 切乙后在新书发普通闲聊：实际新模型请求不含旧秘密/附件正文/文件名。
      llm.setReceiver('rcpt_r49_synthetic_B')
      llm.chatQueue.push({ text: '新书闲聊回复_PROMOTE_NEW_REPLY_49。' })
      const chat = await sendChat(rt, { workId: promoted.workId, conversationId: promoted.conversationId, text: '在新书里随便聊一句。PROMOTE_NEW_TEXT_49' })
      assert.equal(chat.run.status, 'done', chat.run.error)
      const req = lastChatRequest(llm)!
      assertPresent(blob(req), ['PROMOTE_NEW_TEXT_49'], '新书作者新消息')
      assertAbsent(blob(req), ['PROMOTE_ASSISTANT_SECRET_49', 'PROMOTE_ATT_SECRET_49', '讨论附件_PROMOTE_FILE_49.txt', '未选附件_PROMOTE_OTHER_49.txt', 'NOT_SELECTED_ATT_SECRET_49', 'storyos_dialogue_materials_read'], '切乙后建书闲聊的新模型请求')
      // read_discussion 同样整条隐藏旧的材料派生回复。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_disc_promote_49', name: 'storyos_read_discussion', arguments: JSON.stringify({ query: '' }) }] })
      llm.chatQueue.push({ text: '新书旧讨论不可引用。' })
      const disc = await sendChat(rt, { workId: promoted.workId, conversationId: promoted.conversationId, text: '看看这个新书会话的旧讨论。' })
      assert.equal(disc.run.status, 'done', disc.run.error)
      const discTc = toolCalls(disc.run, 'storyos_read_discussion')[0]
      assert.ok(discTc && !discTc.isError, JSON.stringify(discTc).slice(0, 300))
      assertAbsent(JSON.stringify(discTc.result), ['PROMOTE_ASSISTANT_SECRET_49', 'PROMOTE_ATT_SECRET_49', '讨论附件_PROMOTE_FILE_49.txt'], '新书 read_discussion 工具结果')
      const newRequests = llm.receiverLog.filter(x => x.receiverId === 'rcpt_r49_synthetic_B').map(blob).join('\n')
      assertAbsent(newRequests, ['PROMOTE_ASSISTANT_SECRET_49', 'PROMOTE_ATT_SECRET_49', '讨论附件_PROMOTE_FILE_49.txt'], '切乙后新书全部实际请求')
      // 作者本机新书记录仍保留复制原文与来源元数据。
      const localNew = rt.store.one('SELECT content,meta_json FROM messages WHERE conversation_id=? AND role=?', promoted.conversationId, 'assistant')
      assertPresent(localNew.content, ['PROMOTE_ASSISTANT_SECRET_49'], '本机复制原文保留')
      assert.equal(JSON.parse(localNew.meta_json).materialDerived, true)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 备份恢复授权：备份时附件 always 已选→备份后撤回/关闭→恢复到新目录→同一接收方配置启动新 runtime：待发为空/附件 off 暂停/共享与方法许可暂停；普通闲聊不含附件内容/文件名/回读工具；作者手动重新选择仍可用', async () => {
  const root = fresh('storyos-r49-restore-')
  const dir = join(root, 'live')
  const backupDir = join(root, 'backup')
  const restoredDir = join(root, 'restored')
  try {
    const llm = new R49Llm()
    let rt = makeRuntime(dir, llm, { r45Standalone: true })
    let attId = ''; let wid = ''; let conv = ''; let shareId = ''; let licenseId = ''; let methodId = ''
    try {
      const w = makeWorkConv(rt, '合成恢复授权作品'); wid = w.wid; conv = w.conv
      const att = await addText(rt, conv, wid, '恢复材料_RESTORE_FILE_49.txt', '恢复附件正文_RESTORE_BODY_49 仅用于合成恢复测试。')
      attId = att.attachmentId
      const always = rt.dialogueMaterials.setDeliveryMode(attId, 'always')
      assert.equal(always.deliveryMode, 'always'); assert.equal(always.deliveryOrigin, 'author_choice'); assert.equal(always.deliveryBoundReceiver, llm.receiver.id)
      // 同时在备份前存在有效的跨书共享与方法借用。
      const src = rt.works.createWork({ title: '恢复来源书_R49' })
      const mat = rt.library.addMaterial({ workId: src.workId, title: '恢复共享资料_SHARE_RESTORE_TITLE_49', kind: 'note', body: '恢复共享正文_SHARE_RESTORE_BODY_49' }).material
      const share = rt.r43.learning.createMaterialShare({ materialId: mat.id, targetWorkId: wid, mode: 'revocable' }); shareId = share.id
      const method = rt.r43.learning.saveMethod(src.workId, { title: '恢复借用方法_METHOD_RESTORE_TITLE_49', purpose: '恢复方法用途 METHOD_RESTORE_PURPOSE_49', steps: ['恢复步骤 METHOD_RESTORE_STEP_49'] }); methodId = method.id
      const granted = rt.r43.learning.grantMethod(methodId, wid, 'borrow'); licenseId = granted.license.id
      assert.equal(rt.r43.learning.effectiveMethods(wid).some((m: any) => m.borrowed), true)
      assert.ok(rt.r43.learning.listMaterialShares(wid).some((s: any) => s.id === shareId && s.status === 'active'))
      const backup = rt.works.backupTo(backupDir)
      assert.ok(backup.files.includes('storyos.sqlite3'))
      // 备份之后作者撤回/关闭，live 当前决定不再有效。
      rt.dialogueMaterials.setDeliveryMode(attId, 'off')
      rt.dialogueMaterials.revokeAttachment(attId, 'revoked_after_backup_49')
      rt.r43.learning.revokeMaterialShare(shareId)
      rt.r43.learning.revokeMethodLicense(licenseId)
      assert.equal(rt.dialogueMaterials.getAttachment(attId).ignored, true)
    } finally { rt.cleanup() }
    // 恢复到全新独立目录（不修改 live 或备份源），恢复审计摘要记录暂停项。
    const restored = restoreBackupStagedReviewed(backupDir, restoredDir, { liveDataDir: dir })
    assert.equal(restored.targetDir, restoredDir)
    assert.ok(restored.review.restoredPausedDeliveryIds?.includes(attId), JSON.stringify(restored.review))
    assert.equal(restored.review.restoredPausedDeliveryCount, 1)
    assert.equal(restored.review.restoredPausedDeliveryCounts?.pausedFromAlways, 1)
    assert.equal(restored.review.restoredPausedShares, 1)
    assert.equal(restored.review.restoredPausedLicenses, 1)
    assert.ok((restored.review.restoredPausedShareIds || []).includes(shareId))
    assert.ok((restored.review.restoredPausedLicenseIds || []).includes(licenseId))
    assert.ok((restored.review.restoredReceiverGeneration || 0) >= 2)
    // 用同一接收方配置启动新 runtime。
    const llm2 = new R49Llm(); llm2.setReceiver(llm.receiver.id)
    const rt2 = makeRuntime(restoredDir, llm2, { r45Standalone: true })
    try {
      const dm = rt2.dialogueMaterials
      const a = dm.getAttachment(attId)
      assert.equal(a.deliveryMode, 'off', '恢复后附件强制 off'); assert.equal(a.deliveryOrigin, 'restore_paused'); assert.equal(a.deliveryPausedFrom, 'always'); assert.equal(a.deliveryPausedReason, 'backup_restore_requires_reselect'); assert.equal(a.deliveryBoundReceiver, null); assert.equal(a.deliveryBoundGeneration, null)
      assert.deepEqual(dm.deliveryIdsForMessage(conv, wid, [], llm2.receiver), [], '待发列表为空')
      assert.deepEqual(dm.deliveryIdsForMessage(conv, wid, [attId], llm2.receiver), [], '旧授权不会自动复活')
      const shareRow = rt2.store.one('SELECT status FROM material_shares WHERE id=?', shareId); assert.equal(shareRow.status, 'restore_paused')
      const licRow = rt2.store.one('SELECT status FROM method_licenses WHERE id=?', licenseId); assert.equal(licRow.status, 'restore_paused')
      assert.equal(rt2.r43.learning.effectiveMethods(wid).filter((m: any) => m.borrowed).length, 0, '恢复的借用许可暂停，不生效')
      assert.ok(!rt2.r43.learning.listMaterialShares(wid).some((s: any) => s.id === shareId && s.status === 'active'))
      const metaRow = rt2.store.one("SELECT value FROM meta WHERE key='last_restore_review'")
      assert.ok(metaRow && metaRow.value)
      const audit = JSON.parse(metaRow.value)
      assert.ok(audit.restoredPausedDeliveryIds.includes(attId)); assert.equal(audit.restoredPausedShares, 1); assert.equal(audit.restoredPausedLicenses, 1)
      // 恢复后普通闲聊：不含附件正文/文件名/旧材料标记/回读工具。
      llm2.chatQueue.push({ text: '恢复后的普通闲聊回复。' })
      const casual = await sendChat(rt2, { workId: wid, conversationId: conv, text: '恢复后先随便聊聊。RESTORE_CHAT_TEXT_49' })
      assert.equal(casual.run.status, 'done', casual.run.error)
      const req = lastChatRequest(llm2)!
      assertPresent(blob(req), ['RESTORE_CHAT_TEXT_49'], '恢复后闲聊作者原话')
      assertAbsent(blob(req), ['恢复附件正文_RESTORE_BODY_49', '恢复材料_RESTORE_FILE_49.txt', attId, 'storyos_dialogue_materials_read', 'storyos_dialogue_materials_search'], '恢复后同一接收方普通闲聊请求')
      assert.ok(!JSON.stringify(req.request.tools || []).includes('storyos_dialogue_materials_read'))
      assert.equal(toolCalls(casual.run).length, 0)
      // 本地原件与历史未丢：附件仍可本机读取原文（作者界面/回读范围）。
      assertPresent(dm.readRange(attId, { workId: wid, conversationId: conv }).text, ['恢复附件正文_RESTORE_BODY_49'], '恢复后本机附件原文')
      assert.ok(rt2.store.one('SELECT content FROM messages WHERE id=?', casual.sent.assistantMessageId).content.includes('恢复后的普通闲聊回复'))
      // 授权解除来源暂停后，作者手动重新选择仍可用，并绑定当前（恢复后新代次的）接收方。
      const reselect = dm.setDeliveryMode(attId, 'once')
      assert.equal(reselect.deliveryMode, 'once'); assert.equal(reselect.deliveryOrigin, 'author_choice'); assert.equal(reselect.deliveryBoundReceiver, llm2.receiver.id); assert.equal(reselect.deliveryBoundGeneration, dm.receiverGeneration())
      assert.deepEqual(dm.deliveryIdsForMessage(conv, wid, [attId], llm2.receiver), [attId])
      llm2.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_restored_49', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] })
      llm2.chatQueue.push({ text: '已读作者重新选择的附件。' })
      const chosen = await sendChat(rt2, { workId: wid, conversationId: conv, attachmentIds: [attId], text: '现在作者手动重新选择这份附件。RESELECT_TEXT_49' })
      assert.equal(chosen.run.status, 'done', chosen.run.error)
      const firstChat = chatRequests(llm2).filter(x => x.request.purpose === 'storyos_chat').at(-1)!
      assertPresent(blob(firstChat), ['恢复附件正文_RESTORE_BODY_49', '恢复材料_RESTORE_FILE_49.txt', attId, 'storyos_dialogue_materials_read', 'RESELECT_TEXT_49'], '手动重新选择后的真实请求')
      const readTc = toolCalls(chosen.run, 'storyos_dialogue_materials_read')[0]
      assert.ok(readTc && !readTc.isError, JSON.stringify(readTc).slice(0, 300))
      assert.equal(dm.getAttachment(attId).deliveryMode, 'off', '手动 once 发送后正常消耗')
      assert.equal(dm.getAttachment(attId).deliveryOrigin, 'consumed')
      // 旧共享/借用仍未因恢复或手动选附件而复活。
      assert.equal(rt2.store.one('SELECT status FROM material_shares WHERE id=?', shareId).status, 'restore_paused')
      assert.equal(rt2.store.one('SELECT status FROM method_licenses WHERE id=?', licenseId).status, 'restore_paused')
    } finally { rt2.cleanup() }
  } finally { scrub(root) }
})
