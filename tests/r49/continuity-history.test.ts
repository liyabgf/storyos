import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, toolCalls, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A } from './helpers.ts'

const textOf = (m: any): string => Array.isArray(m?.content) ? m.content.map((b: any) => String(b?.text || '')).join('') : String(m?.content || '')
const count = (text: string, marker: string) => text.split(marker).length - 1

class HistoryLlm extends R49Llm {
  rawFinish: string | null = null
  routeFake(input: any): any {
    const r = super.routeFake(input)
    if (r && typeof r === 'object' && r.finishKind) this.rawFinish = String(r.finishKind)
    return r
  }
  async complete(input: any): Promise<any> {
    this.rawFinish = null
    const c = await super.complete(input)
    if (this.rawFinish) { c.finishKind = this.rawFinish; c.finishReason = { kind: this.rawFinish } }
    return c
  }
}

async function callRead(rt: any, llm: R49Llm, conv: string, workId: string, args: any): Promise<any> {
  llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_read_disc_' + Math.random().toString(36).slice(2, 8), name: 'storyos_read_discussion', arguments: JSON.stringify(args) }] })
  llm.chatQueue.push({ text: '已按需查过历史。' })
  const r = await sendChat(rt, { workId, conversationId: conv, text: '查一下旧讨论。' })
  assert.equal(r.run.status, 'done', r.run.error)
  const tc = toolCalls(r.run, 'storyos_read_discussion')[0]
  assert.ok(tc && !tc.isError, JSON.stringify(tc).slice(0, 600))
  return tc.result
}

test('R49 长续接·长聊默认保留超过16条的早期约定；contextHistory/read_environment 只读报告实际带入范围与真实输出设置/余量', async () => {
  const dir = fresh('storyos-r49-cont-longchat-')
  try {
    const llm = new HistoryLlm(); const baseStatus = llm.status(); llm.status = () => ({ ...baseStatus, maxOutputTokens: 32768 })
    const rt = makeRuntime(dir, llm, { maxChatOutputTokens: 5000 })
    try {
      const { wid, conv } = makeWorkConv(rt, '长聊早期约定作品')
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '最开始约定_HISTORY_HEAD_734 请一直记得。' })
      assert.equal(first.run.status, 'done', first.run.error)
      for (let i = 1; i <= 10; i++) {
        const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '第' + i + '轮短聊_49，继续推进。' })
        assert.equal(r.run.status, 'done', r.run.error)
      }
      // 第 12 次发送：请求里同时调用只读环境仪表，核对真实输出与历史范围元数据。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_env_hist_49', name: 'storyos_read_environment', arguments: '{}' }] })
      llm.chatQueue.push({ text: '已经回看首条约定。' })
      const last = await sendChat(rt, { workId: wid, conversationId: conv, text: '回问一句：最开始约定是什么？' })
      assert.equal(last.run.status, 'done', last.run.error)
      const req = lastChatRequest(llm)!; const reqBlob = blob(req)
      assertPresent(reqBlob, ['HISTORY_HEAD_734', '最开始约定_HISTORY_HEAD_734'], '超过10轮/16条消息后默认上下文仍保留首条约定')
      assert.equal(count(reqBlob, 'HISTORY_HEAD_734'), 1, '首条约定历史只出现一次')
      assertPresent(String(req.request.system || ''), ['【本轮对话历史可见范围】', '本次请求自动带入 22 条历史消息', '较早或未展示消息仍完整保存在本机会话历史', 'storyos_read_discussion'], 'system 给模型可见历史范围')
      const ch = last.run.meta.contextHistory
      assert.equal(ch.budgetSource, 'default'); assert.ok(ch.budgetChars >= 100000, '默认上下文预算足够容纳正常多轮聊天，不硬切16条'); assert.equal(ch.includedCount, 22); assert.equal(ch.omittedEarlierCount, 0)
      assert.equal(ch.included[0].messageId, first.sent.userMessageId)
      // 环境仪表报告作者单次上限、显式任务预算、本轮真实用量/余量与当前带入范围（只元数据，不倾倒正文）。
      const env: any = toolCalls(last.run, 'storyos_read_environment')[0].result
      assert.equal(env.runtime.maxOutputTokens, 32768); assert.equal(env.runtime.maxChatOutputTokens, 5000)
      assert.equal(env.runtime.outputLimits.configuredPerCallOutputTokens, 32768); assert.equal(env.runtime.outputLimits.perCallLimitSource, 'author_model_setting')
      assert.equal(env.runtime.outputLimits.taskOutputBudget, 5000); assert.equal(env.runtime.outputLimits.taskBudgetSource, 'explicit_config_maxChatOutputTokens')
      assert.ok(env.runtime.outputLimits.currentRunOutputTokens >= 0); assert.ok(env.runtime.outputLimits.taskOutputRemaining >= 0 && env.runtime.outputLimits.taskOutputRemaining <= 5000)
      assert.equal(env.contextHistory.includedCount, 22); assert.equal(env.contextHistory.omittedEarlierCount, 0); assert.equal(env.contextHistory.budgetChars, ch.budgetChars)
      assert.ok(env.contextHistory.included.every((e: any) => typeof e.totalChars === 'number' && !('content' in e)), '环境仅给历史元数据，不输出消息正文')
      assertAbsent(JSON.stringify(env.contextHistory), ['HISTORY_HEAD_734'], '环境历史元数据不含正文')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 长续接·上下文预算剪枝只作用于本次请求；最新一轮仍在；未完成长残稿优先展示末段并给总长/区间/回读方式，原文全量可按位置回读', async () => {
  // 1) 普通较早历史超预算被剪枝：不硬切固定条数，按字符预算保留最近，给可见范围说明。
  {
    const dir = fresh('storyos-r49-cont-prune-'); const llm = new HistoryLlm(); const rt = makeRuntime(dir, llm, { r45Standalone: false, maxChatHistoryChars: 1000 })
    try {
      const { wid, conv } = makeWorkConv(rt, '预算剪枝作品')
      for (let i = 0; i < 7; i++) {
        const text = 'PRUNE_MSG_' + i + '_49 ' + ('段落内容' + i + '。').repeat(45)
        const r = await sendChat(rt, { workId: wid, conversationId: conv, text })
        assert.equal(r.run.status, 'done', r.run.error)
      }
      const final = await sendChat(rt, { workId: wid, conversationId: conv, text: '最后提问_PRUNE_FINAL_49。' })
      assert.equal(final.run.status, 'done', final.run.error)
      const req = lastChatRequest(llm)!; const reqBlob = blob(req); const system = String(req.request.system || '')
      assertAbsent(reqBlob, ['PRUNE_MSG_0_49', 'PRUNE_MSG_1_49'], '较早消息因预算未自动带入本次请求')
      assertPresent(reqBlob, ['PRUNE_MSG_6_49', '受控普通回复。'], '保留近期一轮用户与助手并保证最新一轮不被旧消息挤掉')
      assertPresent(system, ['【本轮对话历史可见范围】', '另有 ', '条较早或未展示消息仍完整保存在本机会话历史', '不是不存在、也没有被删除', 'storyos_read_discussion', 'messageId + start/end'], 'system 明确可见范围与回读方式')
      const ch = final.run.meta.contextHistory
      assert.equal(ch.budgetChars, 1000); assert.equal(ch.budgetSource, 'maxChatHistoryChars'); assert.ok(ch.omittedEarlierCount >= 2); assert.ok(ch.includedCount < 14)
      assert.ok(ch.included.reduce((n: number, e: any) => n + e.shownChars, 0) <= 1000, '本次展示历史内容不超过配置预算')
      assert.equal(ch.included[ch.included.length - 1].role, 'assistant', '按时间升序且包含上一轮助手回复')
      // 较早未展示的消息仍在库中，可用 read_discussion 搜到。
      const old = await callRead(rt, llm, conv, wid, { query: 'PRUNE_MSG_0_49' })
      assert.ok(old.messages.some((m: any) => m.messageId === ch.included[0]?.messageId || String(m.content).includes('PRUNE_MSG_0_49') || m.totalChars > 1000), '旧消息可回查')
      const oldHit = old.messages.find((m: any) => String(m.snippet || m.content).includes('PRUNE_MSG_0_49'))
      assert.ok(oldHit, '被上下文剪掉的早期消息仍可按关键词检索'); assert.equal(oldHit.role, 'user')
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 2) 未完成长残稿超预算：优先最新末段、给出总长/UTF-16区间/按 messageId 回读；全文仍在本机。
  {
    const dir = fresh('storyos-r49-cont-longunfin-'); const llm = new HistoryLlm(); const rt = makeRuntime(dir, llm, { r45Standalone: false, maxChatHistoryChars: 500 })
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '长残稿预算作品')
      const longUnfinished = '未完成头部_LONG_UNFIN_HEAD_49 ' + '长'.repeat(900) + ' 未完成尾部_LONG_UNFIN_TAIL_49'
      llm.chatQueue.push({ text: longUnfinished, finishKind: 'length', usage: { inputTokens: 30, outputTokens: 120, totalTokens: 150 } })
      const tr = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '写一段很长但先停在这里。' })
      assert.equal(tr.run.status, 'truncated')
      const fullStored = JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', tr.sent.assistantMessageId).meta_json).unfinishedText
      assert.equal(fullStored, longUnfinished, '本机 meta 保留完整残稿')
      llm.chatQueue.push({ text: '按末段接着写完。' })
      const next = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '接着写完刚才的。' })
      assert.equal(next.run.status, 'done', next.run.error)
      const req = lastChatRequest(llm)!; const all = blob(req); const total = longUnfinished.length
      assertAbsent(all, ['LONG_UNFIN_HEAD_49'], '超预算时优先最新末段，较早头部不自动带入')
      assertPresent(all, ['未完成尾部_LONG_UNFIN_TAIL_49', '未完成回复', '不是完整成稿', '不是已核实事实', '原文共 ' + total + ' 字符', '[' + (total - 500) + ', ' + total + ')', 'messageId=' + tr.sent.assistantMessageId, 'storyos_read_discussion'], '超预算未完成块标总长/展示区间/回读方式')
      const u = next.run.meta.contextHistory.unfinishedIncluded[0]
      assert.equal(u.messageId, tr.sent.assistantMessageId); assert.equal(u.totalChars, total); assert.equal(u.shownStart, total - 500); assert.equal(u.shownEnd, total); assert.equal(u.shownChars, 500); assert.equal(u.truncated, true); assert.equal(u.unfinished, true)
      assert.ok(next.run.meta.contextHistory.truncatedMessages.some((e: any) => e.messageId === u.messageId && e.truncated === true))
      // 按 messageId+start/end 回读被预算剪掉的开头原文。
      const head = await callRead(rt, llm, conv, wid, { messageId: tr.sent.assistantMessageId, start: 0, end: 80 })
      assert.equal(head.mode, 'read'); assert.equal(head.messages[0].content, longUnfinished.slice(0, 80)); assert.equal(head.readback.totalChars, total); assert.equal(head.readback.hasMore, true)
      assertPresent(head.messages[0].content, ['LONG_UNFIN_HEAD_49'], '被预算省略的头部可由 read_discussion 精确回读')
      assert.equal(head.messages[0].status, 'truncated'); assert.equal(head.messages[0].unfinished, true)
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 3) 显式 maxHistoryMessages 作为额外条数上限仍兼容（r43/v02 的显式30 等）。
  {
    const dir = fresh('storyos-r49-cont-capmsg-'); const llm = new HistoryLlm(); const rt = makeRuntime(dir, llm, { maxHistoryMessages: 2 })
    try {
      const { wid, conv } = makeWorkConv(rt, '显式条数上限作品')
      await sendChat(rt, { workId: wid, conversationId: conv, text: 'CAP_MSG_FIRST_49' })
      await sendChat(rt, { workId: wid, conversationId: conv, text: 'CAP_MSG_SECOND_49' })
      const last = await sendChat(rt, { workId: wid, conversationId: conv, text: 'CAP_MSG_FINAL_49' })
      const reqBlob = blob(lastChatRequest(llm)!)
      assertAbsent(reqBlob, ['CAP_MSG_FIRST_49'], '显式条数上限仍裁掉更早消息')
      assertPresent(reqBlob, ['CAP_MSG_SECOND_49', '受控普通回复。'], '显式条数上限保留最近消息')
      assert.equal(last.run.meta.contextHistory.maxMessagesCap, 2); assert.ok(last.run.meta.contextHistory.includedCount <= 2)
    } finally { rt.cleanup(); scrub(dir) }
  }
})

test('R49 长续接·read_discussion 投影后全文搜索、命中摘录/多处偏移、messageId+start/end/offset+length 精确回读、列表预览与受限隐藏', async () => {
  const dir = fresh('storyos-r49-cont-lookup-')
  try {
    const llm = new HistoryLlm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '历史回查长消息作品')
      const toolConv = rt.agent.createConversation({ workId: wid, title: '回查工具会话' }).id
      const filler = '甲'.repeat(850)
      const longText = 'LOOKUP_HEAD_49 ' + filler + ' LOOKUP_MID_49 ' + filler + ' LOOKUP_REPEAT_49 间隔文字 ' + '乙'.repeat(240) + ' LOOKUP_REPEAT_49 ' + filler + ' LOOKUP_TAIL_49'
      assert.ok(longText.length > 2500)
      const longId = 'msg_lookup_long_49'; const now = new Date().toISOString()
      const metaA = { r48Message: true, receiverId: RECEIVER_A, receiverConfirmed: true, receiverGeneration: 1, materialAttachmentIds: [], materialDerived: false }
      rt.store.run("INSERT INTO messages(id,conversation_id,work_id,role,content,created_at,context_json,run_id,status,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)", longId, conv, wid, 'assistant', longText, now, '{}', null, 'done', JSON.stringify(metaA))
      // 受限带入选段派生的旧回复：未重新带入时，工具只返回中性占位，不泄漏原文/不命中秘密。
      const restrictedId = 'msg_lookup_restricted_49'
      rt.store.run("INSERT INTO messages(id,conversation_id,work_id,role,content,created_at,context_json,run_id,status,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)", restrictedId, conv, wid, 'assistant', 'SECRET_HIST_49 受限带入选段正文。', now, '{}', null, 'done', JSON.stringify({ ...metaA, carriedExcerptDerived: true, carriedExcerptSourceIds: ['msg_src_49'], carriedExcerptOrigins: [{ sourceMessageId: 'msg_src_49', sha256: 'a'.repeat(64) }] }))
      // 旧库未完成回复（无 unfinishedText meta）也可在全文搜索/按位置回读中读到实际纯文本并标记状态。
      const legacyUnfinished = '未完成读回_HEAD_READ_49 ' + ('残'.repeat(650)) + ' 未完成读回_TAIL_READ_49'
      const unfinId = 'msg_lookup_unfinished_49'
      rt.store.run("INSERT INTO messages(id,conversation_id,work_id,role,content,created_at,context_json,run_id,status,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)", unfinId, conv, wid, 'assistant', legacyUnfinished, now, '{}', null, 'truncated', JSON.stringify(metaA))
      // 1) 全文搜索命中长消息头部（旧实现先 slice(1200) 只能查到头）。
      const head = await callRead(rt, llm, toolConv, wid, { query: 'LOOKUP_HEAD_49' })
      assert.equal(head.mode, 'search'); assert.equal(head.count, 1); const hm = head.messages[0]
      assert.equal(hm.messageId, longId); assert.equal(hm.totalChars, longText.length); assert.equal(hm.count, 1); assert.equal(hm.offset, 0); assert.equal(hm.hits[0].offset, 0); assert.equal(hm.hits[0].length, 'LOOKUP_HEAD_49'.length); assert.ok(hm.snippet.includes('LOOKUP_HEAD_49'))
      // 2) 尾部/中部独有词都在 >1200 字位置命中，snippet/offset/totalChars 正确。
      const tailQuery = 'LOOKUP_TAIL_49'; const tailOffset = longText.indexOf(tailQuery)
      const tail = await callRead(rt, llm, toolConv, wid, { query: tailQuery })
      assert.equal(tail.count, 1); const tm = tail.messages[0]; assert.equal(tm.messageId, longId); assert.equal(tm.count, 1); assert.equal(tm.offset, tailOffset); assert.equal(tm.hits[0].offset, tailOffset); assert.ok(tailOffset > 1200); assert.ok(tm.snippet.includes(tailQuery)); assert.equal(tm.totalChars, longText.length)
      const midQuery = 'LOOKUP_MID_49'; const midOffset = longText.indexOf(midQuery)
      const mid = await callRead(rt, llm, toolConv, wid, { query: midQuery, contextChars: 40 }); assert.equal(mid.messages[0].offset, midOffset); assert.ok(mid.messages[0].snippet.includes(midQuery))
      // 3) 多处命中：count/hits 偏移均精确。
      const repeat = await callRead(rt, llm, toolConv, wid, { query: 'LOOKUP_REPEAT_49' }); const rm = repeat.messages[0]
      const expectedOffsets = [longText.indexOf('LOOKUP_REPEAT_49'), longText.indexOf('LOOKUP_REPEAT_49', longText.indexOf('LOOKUP_REPEAT_49') + 1)]
      assert.equal(rm.count, 2); assert.deepEqual(rm.hits.map((h: any) => h.offset), expectedOffsets); assert.equal(rm.offset, expectedOffsets[0]); assert.ok(rm.hits.every((h: any) => h.snippet.includes('LOOKUP_REPEAT_49')))
      // 4) 按 messageId+start/end 精确回读任意区间（开头/尾部），返回 totalChars/start/end/hasMore/原文分块。
      const r0 = await callRead(rt, llm, toolConv, wid, { messageId: longId, start: 0, end: 120 })
      assert.equal(r0.mode, 'read'); assert.equal(r0.readback.found, true); assert.equal(r0.readback.totalChars, longText.length); assert.equal(r0.readback.start, 0); assert.equal(r0.readback.end, 120); assert.equal(r0.readback.hasMore, true); assert.equal(r0.readback.hasPrevious, false)
      assert.equal(r0.count, 1); assert.equal(r0.messages[0].content, longText.slice(0, 120)); assert.equal(r0.messages[0].totalChars, longText.length); assert.equal(r0.content, longText.slice(0, 120))
      const ts = longText.length - 140; const rTail = await callRead(rt, llm, toolConv, wid, { messageId: longId, start: ts, end: longText.length })
      assert.equal(rTail.readback.hasMore, false); assert.equal(rTail.readback.hasPrevious, true); assert.equal(rTail.messages[0].content, longText.slice(ts)); assert.ok(rTail.messages[0].content.includes('LOOKUP_TAIL_49'))
      // 5) offset + length 等价于 start/end，并可读取中段。
      const os = longText.indexOf('LOOKUP_MID_49') - 25; const rMid = await callRead(rt, llm, toolConv, wid, { messageId: longId, offset: os, length: 100 })
      assert.equal(rMid.readback.start, os); assert.equal(rMid.readback.end, os + 100); assert.equal(rMid.messages[0].content, longText.slice(os, os + 100)); assert.equal(rMid.readback.hasMore, true)
      // 6) 最近列表模式兼容：默认仅 1200 字预览但 totalChars/hasMore/定位元数据完整，不倾倒全文。
      const list = await callRead(rt, llm, toolConv, wid, { conversationId: conv, limit: 30 })
      assert.equal(list.mode, 'recent'); const lm = list.messages.find((m: any) => m.messageId === longId)
      assert.ok(lm); assert.equal(lm.content.length, 1200); assert.equal(lm.previewChars, 1200); assert.equal(lm.totalChars, longText.length); assert.equal(lm.hasMore, true); assert.equal(lm.content, longText.slice(0, 1200))
      // 7) 未完成/截断消息可回读，标明状态，不冒充成稿。
      const ut = await callRead(rt, llm, toolConv, wid, { query: '未完成读回_TAIL_READ_49' }); assert.equal(ut.count, 1); const um = ut.messages[0]
      assert.equal(um.messageId, unfinId); assert.equal(um.status, 'truncated'); assert.equal(um.unfinished, true); assert.equal(um.unfinishedStatus, 'truncated'); assert.equal(um.totalChars, legacyUnfinished.length); assert.ok(um.snippet.includes('未完成读回_TAIL_READ_49'))
      const ur = await callRead(rt, llm, toolConv, wid, { messageId: unfinId, start: 0, end: 50 }); assert.equal(ur.messages[0].content, legacyUnfinished.slice(0, 50)); assert.equal(ur.messages[0].unfinished, true); assert.equal(ur.readback.hasMore, true)
      // 8) 受限带入选段来源未重新获准：搜索不命中秘密，按 messageId 只返回中性占位；原文仍在本机。
      const secretHit = await callRead(rt, llm, toolConv, wid, { query: 'SECRET_HIST_49' }); assert.equal(secretHit.messages.length, 0, '受限旧回复不可被关键词命中')
      const secretRead = await callRead(rt, llm, toolConv, wid, { messageId: restrictedId }); assert.equal(secretRead.count, 1); assert.equal(secretRead.messages[0].withheld, true)
      assertAbsent(JSON.stringify(secretRead), ['SECRET_HIST_49', '受限带入选段正文'], '按 ID 回读受限旧回复不泄漏原文'); assert.equal(rt.store.one('SELECT content FROM messages WHERE id=?', restrictedId).content, 'SECRET_HIST_49 受限带入选段正文。', '本机原文不删除')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
