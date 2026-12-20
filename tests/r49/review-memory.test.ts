import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, lastChatRequest, blob, assertAbsent, assertPresent } from './helpers.ts'

test('R49 复核整改D：写作偏好作用域/到期/被后设覆盖后旧历史不复活；historyFor 与 renderContext 真实过滤 inactive/expired/覆盖规则', async () => {
  const dir = fresh('storyos-r49-memory-history-')
  try {
    const llm = new R49Llm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv, paragraphId: p1 } = makeWorkConv(rt, '合成偏好历史回归作品')
      const ch1 = rt.store.one('SELECT id FROM chapters WHERE work_id=? ORDER BY order_index LIMIT 1', wid).id
      rt.works.saveParagraph(wid, p1, '第一段原文。')
      const p2 = rt.works.addParagraph(wid, ch1, { text: '第二段原文。' }).paragraphId
      const ch2 = rt.works.createChapter(wid, { title: '下一章' }).chapterId
      const p4 = rt.works.addParagraph(wid, ch2, { text: '远处章节的段落。' }).paragraphId
      // 直接以作者本机库建立规则，避免模型待确认影响本回归对历史过滤的验证。
      const workPref = rt.library.rememberPreference(wid, { kind: 'ban_expression', content: '旧规矩词ZZ_REG_49', scope: 'work' })
      rt.library.rememberPreference(wid, { kind: 'word_choice', content: '这一章把养父称作周叔_REG_49', scope: 'chapter', chapterId: ch1 })
      rt.library.rememberPreference(wid, { kind: 'ban_expression', content: '这一场把码头称作渡口_REG_49', scope: 'scene', paragraphId: p1 })
      rt.library.rememberPreference(wid, { kind: 'ban_expression', content: '这一周只用现在时_REG_49', scope: 'work', expiresAt: '2000-01-01T00:00:00.000Z' })
      rt.library.rememberPreference(wid, { kind: 'style_note', content: '早先偏好的旧风格XYZ_REG_49', scope: 'work' })
      rt.library.rememberPreference(wid, { kind: 'style_note', content: '现在采用的新风格XYZ_REG_49', scope: 'work' })
      // 第一条历史消息本身写了会被后设覆盖/到期的旧词，用于验证旧消息历史不会让其复活。
      llm.chatQueue.push({ text: '好的。' })
      const s1 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p1, text: '请记住：这本书以后别用“旧规矩词ZZ_REG_49”；这一章把养父称作周叔_REG_49；这一场把码头称作渡口_REG_49；这一周只用现在时_REG_49；早先偏好的旧风格XYZ_REG_49，现在采用的新风格XYZ_REG_49。' })
      assert.equal(s1.run.status, 'done', s1.run.error)
      // 当前 p1：本章/本场/新风格/本书规则生效；到期规则和旧风格从历史与上下文中清除。
      llm.chatQueue.push({ text: '好的 P1。' })
      await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p1, text: '按刚才的偏好继续聊。' })
      const rawP1 = blob(lastChatRequest(llm)!)
      assertPresent(rawP1, ['这一章把养父称作周叔_REG_49', '这一场把码头称作渡口_REG_49', '现在采用的新风格XYZ_REG_49', '旧规矩词ZZ_REG_49'], 'p1 请求保留生效规则')
      assertAbsent(rawP1, ['早先偏好的旧风格XYZ_REG_49', '这一周只用现在时_REG_49'], 'p1 请求不含被覆盖/到期的旧规则（含旧历史）')
      assertPresent(rawP1, ['已失效规则'], '历史中的旧规则以中性占位替换')
      // 另一段 p2：本场规则不得从历史复活；本章与新风格仍生效。
      llm.chatQueue.push({ text: '好的 P2。' })
      await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p2, text: '换到另一段继续聊。' })
      const rawP2 = blob(lastChatRequest(llm)!)
      assertPresent(rawP2, ['这一章把养父称作周叔_REG_49', '现在采用的新风格XYZ_REG_49', '旧规矩词ZZ_REG_49'], 'p2 请求保留本章/本书/新风格')
      assertAbsent(rawP2, ['这一场把码头称作渡口_REG_49', '早先偏好的旧风格XYZ_REG_49', '这一周只用现在时_REG_49'], 'p2 请求不复活本场/旧风格/到期规则')
      // 下一章 p4：本章/本场/旧风格/到期都不得借历史生效；本书规则与新风格仍生效。
      llm.chatQueue.push({ text: '好的 P4。' })
      await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p4, text: '换到下一章继续聊。' })
      const rawP4 = blob(lastChatRequest(llm)!)
      assertPresent(rawP4, ['现在采用的新风格XYZ_REG_49', '旧规矩词ZZ_REG_49'], 'p4 请求保留本书/新风格')
      assertAbsent(rawP4, ['这一章把养父称作周叔_REG_49', '这一场把码头称作渡口_REG_49', '早先偏好的旧风格XYZ_REG_49', '这一周只用现在时_REG_49'], 'p4 请求不复活切章后的规则')
      // 作者忘记本书规则：系统摘要与历史原话里的旧规则都不再提供给模型。
      const forgot = rt.library.forgetPreference(workPref.preferenceId)
      assert.equal(forgot.forgotten, true)
      llm.chatQueue.push({ text: '好的忘记后。' })
      await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p1, text: '忘记旧规矩后继续聊。' })
      const rawAfterForget = blob(lastChatRequest(llm)!)
      assertAbsent(rawAfterForget, ['旧规矩词ZZ_REG_49', '早先偏好的旧风格XYZ_REG_49', '这一周只用现在时_REG_49'], '忘记后历史与上下文中旧规则不复活')
      assertPresent(rawAfterForget, ['这一章把养父称作周叔_REG_49', '这一场把码头称作渡口_REG_49', '现在采用的新风格XYZ_REG_49'], '忘记一条不影响其他生效规则')
      // 确认 effectivePreferences 真实状态：到期的未生效，被覆盖旧风格未生效但保留可查。
      const effP1 = rt.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 }).map((p: any) => p.content)
      assert.ok(effP1.includes('这一章把养父称作周叔_REG_49') && effP1.includes('这一场把码头称作渡口_REG_49') && effP1.includes('现在采用的新风格XYZ_REG_49'))
      assert.ok(!effP1.includes('早先偏好的旧风格XYZ_REG_49') && !effP1.includes('这一周只用现在时_REG_49') && !effP1.includes('旧规矩词ZZ_REG_49'))
      const listAll = rt.library.listPreferences(wid, { includeInactive: true }).map((p: any) => p.content)
      assert.ok(listAll.includes('早先偏好的旧风格XYZ_REG_49'), '旧风格与历史仍保留可查，只是不生效/不进模型')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
