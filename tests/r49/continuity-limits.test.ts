import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, waitFor, toolCalls, toolNames, lastChatRequest, chatRequests, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B } from './helpers.ts'
import { startApi } from './review-fix-helpers.ts'

class ContinuityLlm extends R49Llm {
  rawFinish: string | null = null
  maxTokensPresence: boolean[] = []
  failNextChat: { code: string; partial: string; message?: string } | null = null
  routeFake(input: any): any {
    const p = String(input.purpose || '')
    if (this.failNextChat && p.startsWith('storyos_chat')) {
      const f = this.failNextChat; this.failNextChat = null
      throw Object.assign(new Error(f.message || ('合成中断：' + f.code)), { code: f.code, details: { partialText: f.partial } })
    }
    const r = super.routeFake(input)
    if (r && typeof r === 'object' && r.finishKind) this.rawFinish = String(r.finishKind)
    return r
  }
  async complete(input: any): Promise<any> {
    this.maxTokensPresence.push(Object.prototype.hasOwnProperty.call(input, 'maxTokens'))
    this.rawFinish = null
    const comp = await super.complete(input)
    if (this.rawFinish) { comp.finishKind = this.rawFinish; comp.finishReason = { kind: this.rawFinish } }
    return comp
  }
}

function setOutputCap(llm: any, cap: any) {
  const base = llm.status()
  llm.status = () => ({ ...base, maxOutputTokens: cap })
}

const count = (text: string, marker: string) => text.split(marker).length - 1
const textOf = (m: any): string => Array.isArray(m?.content) ? m.content.map((b: any) => String(b?.text || '')).join('') : String(m?.content || '')

test('R49 长续接·草稿：41,005 字聊天草稿逐字保存/清空/重启完整；编辑草稿与作者候选草稿路径不静默裁切', async () => {
  const dir = fresh('storyos-r49-cont-draft-')
  try {
    const llm = new ContinuityLlm(); let rt = makeRuntime(dir, llm)
    const key = 'r49:chat:work:draft_41005'
    const value = '草稿开头_DRAFT_49_' + '逐'.repeat(41005 - '草稿开头_DRAFT_49_'.length - '草稿结尾_DRAFT_TAIL_49'.length) + '草稿结尾_DRAFT_TAIL_49'
    assert.equal(value.length, 41005)
    try {
      const saved = rt.agent.saveChatDraft(key, value)
      assert.equal(saved.saved, true); assert.equal(saved.length, 41005); assert.equal(saved.updatedAt !== undefined, true)
      const list = rt.agent.listChatDrafts(); assert.equal(list.find((x: any) => x.key === key).value, value)
      const db = rt.store.one('SELECT value FROM r46_chat_drafts WHERE scope_key=?', key); assert.equal(db.value, value, 'SQLite 原样逐字保存 41,005 字')
      // 编辑器未提交草稿同样保留超长原文（既有路径无静默裁切）。
      const w = rt.works.createWork({ title: '长草稿作品' }); const p = w.paragraphId
      const editorText = '编辑器长草稿_EDITOR_49_' + '文'.repeat(41005) + '_EDITOR_TAIL_49'
      rt.works.saveEditorDraft(w.workId, p, { text: editorText })
      const ed = rt.store.one('SELECT text FROM r45_editor_drafts WHERE work_id=? AND paragraph_id=?', w.workId, p); assert.equal(ed.text, editorText, '编辑器未提交草稿完整保存')
      // 作者候选工作草稿（saveAuthorDraft）完整正文与版本不静默裁切。
      llm.candidateTexts.push('原候选稿。'); const batch = rt.explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '先给一版。' })
      const done = await rt.explore.waitForBatch(batch.batch.id, 10000); const cid = done.candidates[0].id
      const authorText = '作者长草稿_AUTHOR_49_' + '字'.repeat(41005) + '_AUTHOR_TAIL_49'
      rt.explore.saveAuthorDraft(cid, { text: authorText })
      const av: any = rt.explore.candidateView(cid, { includeDraftVersionContent: true }); assert.equal(av.draft, authorText); assert.ok(av.draftVersions.some((v: any) => v.source === 'author_edit' && v.content === authorText)); assert.ok(authorText.length > 41005)
    } finally { rt.cleanup() }
    // 关闭重开同一数据目录：完整读回，再清空。
    rt = makeRuntime(dir, new ContinuityLlm())
    try {
      const again = rt.agent.listChatDrafts().find((x: any) => x.key === key)
      assert.ok(again); assert.equal(again.value.length, 41005); assert.equal(again.value, value)
      assert.ok(again.value.startsWith('草稿开头_DRAFT_49_')); assert.ok(again.value.endsWith('草稿结尾_DRAFT_TAIL_49'))
      const cleared = rt.agent.saveChatDraft(key, '')
      assert.equal(cleared.saved, false); assert.equal(cleared.cleared, true); assert.equal(cleared.length, 0)
      assert.equal(rt.agent.listChatDrafts().some((x: any) => x.key === key), false)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 长续接·输出上限：用户单次上限每轮不递减；无配置不传 maxTokens；显式任务预算跨轮扣减；空回复不冒充写入', async () => {
  // 1) 作者单次上限 32768：首轮与工具往返都请求 32768，不因上一轮消耗递减。
  {
    const dir = fresh('storyos-r49-cont-cap32768-'); const llm = new ContinuityLlm(); setOutputCap(llm, 32768); const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '输出上限32768作品'); rt.works.saveParagraph(wid, paragraphId, '雨落在旧站台上。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_cap32768_49', name: 'storyos_read_environment', arguments: JSON.stringify({ query: '雨' }) }], usage: { inputTokens: 100, outputTokens: 1000, totalTokens: 1100 } })
      llm.chatQueue.push({ text: '查到了。', usage: { inputTokens: 80, outputTokens: 500, totalTokens: 580 } })
      const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '查一下雨在哪。' })
      assert.equal(r.run.status, 'done', r.run.error)
      const reqs = llm.receiverLog.filter((x: any) => ['storyos_chat', 'storyos_chat_tool_round'].includes(x.purpose))
      assert.deepEqual(reqs.map((x: any) => x.request.maxTokens), [32768, 32768], '作者单次上限每轮生效且不递减')
      assert.deepEqual(llm.maxTokensPresence, [true, true])
      const rows = rt.store.all('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq', r.sent.runId).map((x: any) => JSON.parse(x.request_json).maxTokens)
      assert.deepEqual(rows, [32768, 32768], '落库审计请求也如实记录每轮 maxTokens')
      assert.equal(r.run.meta.outcome.outputExhausted, false)
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 2) 作者单次上限 1024 + 工具往返：每轮都是 1024，不扣减成 624。
  {
    const dir = fresh('storyos-r49-cont-cap1024-'); const llm = new ContinuityLlm(); setOutputCap(llm, 1024); const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '输出上限1024作品'); rt.works.saveParagraph(wid, paragraphId, '灯在码头。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_cap1024_49', name: 'storyos_read_environment', arguments: JSON.stringify({ query: '灯' }) }], usage: { inputTokens: 50, outputTokens: 400, totalTokens: 450 } })
      llm.chatQueue.push({ text: '找到了。', usage: { inputTokens: 50, outputTokens: 100, totalTokens: 150 } })
      const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '灯在哪？' })
      assert.equal(r.run.status, 'done', r.run.error)
      const reqs = llm.receiverLog.filter((x: any) => ['storyos_chat', 'storyos_chat_tool_round'].includes(x.purpose))
      assert.deepEqual(reqs.map((x: any) => x.request.maxTokens), [1024, 1024], '1024 是单次上限，不是整次任务预算')
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 3) 显式任务预算 300 + 作者单次上限 4096：300 -> 50，跨轮扣减，完成时总输出不超 300。
  {
    const dir = fresh('storyos-r49-cont-budget300-'); const llm = new ContinuityLlm(); setOutputCap(llm, 4096); const rt = makeRuntime(dir, llm, { maxChatOutputTokens: 300 })
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '显式任务预算作品'); rt.works.saveParagraph(wid, paragraphId, '雨落在旧站台上。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_budget300_49', name: 'storyos_read_environment', arguments: JSON.stringify({ query: '雨' }) }], usage: { inputTokens: 100, outputTokens: 250, totalTokens: 350 } })
      llm.chatQueue.push({ text: '查到了。', usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } })
      const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '查一下雨在哪。' })
      assert.equal(r.run.status, 'done', r.run.error); assert.equal(r.run.message.content, '查到了。')
      const reqs = llm.receiverLog.filter((x: any) => ['storyos_chat', 'storyos_chat_tool_round'].includes(x.purpose))
      assert.deepEqual(reqs.map((x: any) => x.request.maxTokens), [300, 50], '显式任务预算与单次上限取更小并按真实用量扣减')
      assert.equal(r.run.tokens.outputTokens, 290); assert.ok(r.run.tokens.outputTokens <= 300)
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 4) 完全未配置单次上限/任务预算：每轮不发送 maxTokens（不替换成隐藏默认），空回复为 empty_no_write。
  {
    const dir = fresh('storyos-r49-cont-unlimited-'); const llm = new ContinuityLlm(); setOutputCap(llm, null); const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '无隐藏上限作品'); rt.works.saveParagraph(wid, paragraphId, '雨落在旧站台上。')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_nocap_49', name: 'storyos_read_environment', arguments: JSON.stringify({ query: '雨' }) }] })
      llm.chatQueue.push({ text: '查到了。' })
      const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '查一下。' })
      assert.equal(r.run.status, 'done', r.run.error)
      const reqs = llm.receiverLog.filter((x: any) => ['storyos_chat', 'storyos_chat_tool_round'].includes(x.purpose))
      assert.deepEqual(reqs.map((x: any) => x.request.maxTokens), [null, null], '未配置时请求没有固定 8000/32768 默认上限')
      assert.deepEqual(llm.maxTokensPresence, [false, false], '未配置 maxTokens 字段整体省略')
      // 空回复且无显式预算：如实 empty_no_write，不标输出耗尽。
      llm.chatQueue.push({ text: '', usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } })
      const empty = await sendChat(rt, { workId: wid, conversationId: conv, text: '只说一句。' })
      assert.equal(empty.run.status, 'incomplete'); assert.equal(empty.run.meta.outcome.kind, 'empty_no_write'); assert.equal(empty.run.meta.outcome.outputExhausted, false)
    } finally { rt.cleanup(); scrub(dir) }
  }
  // 5) 显式任务预算 100 真被空回复耗尽：如实 no_output_exhausted。
  {
    const dir = fresh('storyos-r49-cont-taskexhaust-'); const llm = new ContinuityLlm(); setOutputCap(llm, null); const rt = makeRuntime(dir, llm, { maxChatOutputTokens: 100 })
    try {
      const { wid, conv } = makeWorkConv(rt, '显式任务预算耗尽作品')
      llm.chatQueue.push({ text: '', usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 } })
      const r = await sendChat(rt, { workId: wid, conversationId: conv, text: '只说一句。' })
      assert.equal(r.run.status, 'incomplete'); assert.equal(r.run.meta.outcome.kind, 'no_output_exhausted'); assert.equal(r.run.meta.outcome.outputExhausted, true); assert.equal(r.run.meta.outcome.wrote, false)
      assert.equal(llm.receiverLog.filter((x: any) => ['storyos_chat', 'storyos_chat_tool_round'].includes(x.purpose))[0].request.maxTokens, 100)
    } finally { rt.cleanup(); scrub(dir) }
  }
})

test('R49 长续接·输入去重：当前作者原话/authorNote/选段原文/当前段落各在自己的合法位置出现；system 不重复作者输入或已展示选区', async () => {
  const dir = fresh('storyos-r49-cont-dedup-')
  try {
    const llm = new ContinuityLlm(); const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '输入去重作品')
      const original = '雨落在旧站台。她叫了我的名字_SELECTION_49。这一次她没有回头。'
      rt.works.saveParagraph(wid, paragraphId, original)
      llm.chatQueue.push({ text: '普通旧回复_OLD_CARRIED_49 只取这句。' })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '先给一句参考。FIRST_INPUT_49' })
      assert.equal(first.run.status, 'done', first.run.error)
      const firstAssistant = first.sent.assistantMessageId; const oldExcerpt = '普通旧回复_OLD_CARRIED_49 只取这句。'
      const longText = 'CURRENT_INPUT_HEAD_49 ' + '长'.repeat(16000) + ' CURRENT_INPUT_TAIL_49'
      const note = 'AUTHOR_NOTE_UNIQUE_49 只是补充说明。'
      const selStart = original.indexOf('她叫了我的名字_SELECTION_49'); const selEnd = selStart + '她叫了我的名字_SELECTION_49'.length
      llm.chatQueue.push({ text: '收到。' })
      const second = await sendChat(rt, {
        workId: wid, conversationId: conv, currentParagraphId: paragraphId,
        text: longText, authorNote: note,
        selection: { paragraphId, start: selStart, end: selEnd, text: '她叫了我的名字_SELECTION_49' },
        carriedExcerpts: [{ messageId: firstAssistant, text: oldExcerpt }],
      })
      assert.equal(second.run.status, 'done', second.run.error)
      const req = lastChatRequest(llm)!
      const system = String(req.request.system || '')
      const lastUser = textOf(req.request.messages.filter((m: any) => m.role === 'user').at(-1))
      const sysPlusUser = system + '\n--USER--\n' + lastUser
      const allMessagesText = String(req.request.messages.map((m: any) => textOf(m)).join('\n'))
      assertPresent(system, ['【当前段落】', original, '【作者当前选区】', '同一段、同一原文'], 'system 保留当前段落与选区范围说明')
      assertAbsent(system, ['【作者原话】', '【作者补充说明', '【作者本轮明确带入的此前助手文字', 'CURRENT_INPUT_HEAD_49', 'CURRENT_INPUT_TAIL_49', 'AUTHOR_NOTE_UNIQUE_49', 'OLD_CARRIED_49'], 'system 不重复当前作者原话/note/carried')
      assertPresent(lastUser, ['作者消息：', 'CURRENT_INPUT_HEAD_49', 'CURRENT_INPUT_TAIL_49', '【作者补充说明｜不替代原话、不改写已选目标】', 'AUTHOR_NOTE_UNIQUE_49', '【作者本轮明确带入的此前助手文字｜仅此选段，不代表旧回复其余内容获准或附件授权延长】逐字：', '「' + oldExcerpt + '」'], '当前用户消息保留作者原话/note/选段一次')
      assert.equal(count(lastUser, '她叫了我的名字_SELECTION_49'), 0, 'user 消息只说明选了选区，不重复选区原文')
      assert.equal(count(sysPlusUser, 'CURRENT_INPUT_HEAD_49'), 1); assert.equal(count(sysPlusUser, 'CURRENT_INPUT_TAIL_49'), 1); assert.equal(count(sysPlusUser, 'AUTHOR_NOTE_UNIQUE_49'), 1)
      assert.equal(count(sysPlusUser, '她叫了我的名字_SELECTION_49'), 1, '同段落选区原文仅在整段【当前段落】出现一次')
      assert.equal(count(sysPlusUser, 'OLD_CARRIED_49'), 1, 'system+当前用户消息中带入选段只出现一次')
      const allText = system + '\n' + allMessagesText
      assert.equal(count(allText, 'CURRENT_INPUT_HEAD_49'), 1); assert.equal(count(allText, 'AUTHOR_NOTE_UNIQUE_49'), 1); assert.equal(count(allText, '她叫了我的名字_SELECTION_49'), 1, '当前选区原文全请求仅出现一次（整段即当前段，不再重复选区原文）')
      assert.equal(count(allText, 'OLD_CARRIED_49'), 2, '普通可见旧回复历史各一份 + 本轮显式带入一份，各1次共2次，属语义所需')
      // 选区不在当前段落时：整段当前段落与选区原文分别各出现一次（不丢信息）。
      const p2 = rt.works.addParagraph(wid, rt.works.getSnapshot(wid).chapters[0].id, { text: '另一段_CURRENT_OTHER_49 正文。' })
      const p2id = p2.paragraphId || p2.id || rt.works.getSnapshot(wid).chapters[0].paragraphs.at(-1).id
      llm.chatQueue.push({ text: '好。' })
      const third = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: p2id, text: '只换一下选区。THIRD_CURRENT_INPUT_49', selection: { paragraphId, start: selStart, end: selEnd, text: '她叫了我的名字_SELECTION_49' } })
      assert.equal(third.run.status, 'done', third.run.error)
      const req3 = lastChatRequest(llm)!; const sys3 = String(req3.request.system || ''); const user3 = textOf(req3.request.messages.filter((m: any) => m.role === 'user').at(-1))
      assertPresent(sys3, ['另一段_CURRENT_OTHER_49', '【作者当前选区】', '「她叫了我的名字_SELECTION_49」'], '不同段时当前段落与选区原文都在 system')
      assert.equal(count(sys3, '另一段_CURRENT_OTHER_49'), 1); assert.equal(count(sys3 + user3, '她叫了我的名字_SELECTION_49'), 1)
      assert.equal(count(sys3 + user3, 'THIRD_CURRENT_INPUT_49'), 1)
      // 无书对话同样：原话与作者补充说明只在当前 user 消息各一次，system 不重复。
      llm.chatQueue.push({ text: '无书对话回复。' })
      const noWorkConv = rt.agent.getOrCreateConversation(null).id
      const nw = await sendChat(rt, { conversationId: noWorkConv, text: '无书原话_NOWORK_INPUT_49', authorNote: '无书补充_NOWORK_NOTE_49' })
      assert.equal(nw.run.status, 'done', nw.run.error); const reqNW = lastChatRequest(llm)!; const sysNW = String(reqNW.request.system || ''); const userNW = textOf(reqNW.request.messages.filter((m: any) => m.role === 'user').at(-1))
      assertAbsent(sysNW, ['【作者原话】', '【作者补充说明', 'NOWORK_INPUT_49', 'NOWORK_NOTE_49'], '无书 system 不重复当前作者原话/补充说明')
      assertPresent(userNW, ['NOWORK_INPUT_49', '【作者补充说明｜不替代原话、不改写已选目标】', 'NOWORK_NOTE_49'], '无书当前用户消息保留原话与补充说明')
      const nwAll = sysNW + '\n' + reqNW.request.messages.map((m: any) => textOf(m)).join('\n')
      assert.equal(count(nwAll, 'NOWORK_INPUT_49'), 1); assert.equal(count(nwAll, 'NOWORK_NOTE_49'), 1)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49 长续接·截断与中断：干净残稿保存在 meta；下一条在同接收方/同代次标未完成接着写，同服务换模型仍可；切乙/受限范围隐藏；无自动重试', async () => {
  const dir = fresh('storyos-r49-cont-truncated-')
  try {
    const llm = new ContinuityLlm(); const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '残稿续接作品'); rt.works.saveParagraph(wid, paragraphId, '原稿。')
      const checkCalls = (purpose: string) => llm.receiverLog.filter((x: any) => x.purpose === purpose).length
      // (1) finish_reason=length：残稿纯文本进 meta，作者可见内容/状态保留，不自动重试。
      const part1 = '甲残稿_CUT_TAIL_49 已写到这里但末尾尚未收束。'
      llm.chatQueue.push({ text: part1, finishKind: 'length', usage: { inputTokens: 20, outputTokens: 40, totalTokens: 60 } })
      const t1 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '先写一段开头。' })
      assert.equal(t1.run.status, 'truncated'); assert.equal(t1.run.message.status, 'truncated'); assert.match(String(t1.run.message.content), /CUT_TAIL_49/)
      const stored1 = rt.store.one('SELECT status,content,meta_json FROM messages WHERE id=?', t1.sent.assistantMessageId); const meta1 = JSON.parse(stored1.meta_json)
      assert.equal(stored1.status, 'truncated'); assert.equal(meta1.unfinishedText, part1, 'meta 保存干净残稿（不含程序回执/错误附注）'); assert.equal(meta1.unfinishedStatus, 'truncated'); assert.ok(meta1.unfinishedAt)
      assert.equal(meta1.receiverId, RECEIVER_A); assert.equal(meta1.receiverGeneration, 1)
      assert.equal(checkCalls('storyos_chat'), 1)
      await new Promise(r => setTimeout(r, 120)); assert.equal(checkCalls('storyos_chat'), 1, '截断后不会自动重试/自动收费调用')
      // 下一条同模型同接收方：历史含未完成块与尾部，明确不是成稿/已核实事实，优先接着写。
      llm.chatQueue.push({ text: '已接着从断点写完_CONTINUATION_49。' })
      const c1 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '从这里接着写，不要重写已有。' })
      assert.equal(c1.run.status, 'done', c1.run.error)
      const req1 = lastChatRequest(llm)!; const all1 = blob(req1)
      assertPresent(all1, [part1, '未完成回复', '截断（达到输出上限）', '不是完整成稿', '不是已核实事实', '优先从断点接着补写', '不重写已有有效部分', 'messageId=' + t1.sent.assistantMessageId], '下一条请求带入未完残稿并明确状态')
      assert.equal(c1.run.pendingActions.length, 0)
      // (2) 同服务同接收方换模型（receiver id/gen 不变）：仍可接续。
      const part2 = '换模型前残稿_CUT_MODEL_49 断点B仍需接上。'
      llm.chatQueue.push({ text: part2, finishKind: 'length', usage: { inputTokens: 15, outputTokens: 30, totalTokens: 45 } })
      const t2 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '再写一小段。' })
      assert.equal(t2.run.status, 'truncated')
      llm.route.model = 'fake-logic-model-B-same-receiver'
      assert.equal(llm.deliveryReceiverIdentity().id, RECEIVER_A, '仅换模型仍同实际接收方')
      llm.chatQueue.push({ text: '换模型后仍接着写_CONT_MODEL_DONE_49。' })
      const c2 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '继续刚才没写完的。' })
      assert.equal(c2.run.status, 'done', c2.run.error)
      const req2 = lastChatRequest(llm)!; assert.equal(req2.request.route.model, 'fake-logic-model-B-same-receiver'); assertPresent(blob(req2), [part2, '未完成回复', '截断（达到输出上限）', '不是完整成稿'], '同服务换模型仍带未完残稿')
      // (3) 切乙：未完成残稿不能随历史交给乙（普通未完成回复也绑定接收方/代次）。
      const partB = '甲专属残稿_CUT_TO_B_49 只能留在甲。'
      llm.chatQueue.push({ text: partB, finishKind: 'length', usage: { inputTokens: 10, outputTokens: 25, totalTokens: 35 } })
      const tB = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '这段先停在这里。' })
      assert.equal(tB.run.status, 'truncated')
      llm.setReceiver(RECEIVER_B)
      llm.chatQueue.push({ text: '乙的回答。' })
      const b1 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '换乙后普通问一句，不带旧选段。' })
      assert.equal(b1.run.status, 'done', b1.run.error)
      const reqB = lastChatRequest(llm)!; assert.equal(llm.receiver.id, RECEIVER_B)
      assertAbsent(blob(reqB), ['CUT_TO_B_49', partB], '切乙后甲未完成残稿不得进入请求')
      assertPresent(blob(reqB), ['之前的接收方或授权版本', '残片只保留在本机历史'], '切乙后只给中性占位，不冒充可续接')
      const storedB = rt.store.one('SELECT content,meta_json FROM messages WHERE id=?', tB.sent.assistantMessageId); assert.equal(JSON.parse(storedB.meta_json).unfinishedText, partB, '本机原残稿仍完整保留')
      // 乙端 read_discussion 同样不得命中或回读甲残稿原文。
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_disc_cutb_49', name: 'storyos_read_discussion', arguments: JSON.stringify({ query: 'CUT_TO_B_49' }) }] })
      llm.chatQueue.push({ text: '没有找到可引用的乙方历史。' })
      const b2 = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '按关键词查一下刚才的旧讨论。' })
      assert.equal(b2.run.status, 'done', b2.run.error); const discB = toolCalls(b2.run, 'storyos_read_discussion')[0]
      assertAbsent(JSON.stringify(discB.result), ['CUT_TO_B_49'], '切乙后 read_discussion 不泄漏未完成残稿')
      assert.equal(discB.result.messages.length, 0)
      // (4) 同接收方 A 但残稿由带入选段派生：下一次未重新带入时不显示残稿正文；重新明确带入同一选段后可接续。
      llm.setReceiver(RECEIVER_A)
      // 此时已切回 A 为新代次（3）；先让 A 生成普通源回复与新代次残稿。
      llm.chatQueue.push({ text: '普通源回复_SOURCE_CUT_49 句。' })
      const src = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '给一句参考。' })
      assert.equal(src.run.status, 'done', src.run.error)
      const srcMsg = src.sent.assistantMessageId; const srcText = '普通源回复_SOURCE_CUT_49 句。'
      llm.chatQueue.push({ text: '由选段产生的未完成残稿_CUT_CARRIED_49 还没写完。', finishKind: 'length', usage: { inputTokens: 12, outputTokens: 28, totalTokens: 40 } })
      const tCarry = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '按这个选段写一段。', carriedExcerpts: [{ messageId: srcMsg, text: srcText }] })
      assert.equal(tCarry.run.status, 'truncated')
      llm.chatQueue.push({ text: '不带选段的普通回复。' })
      const afterCarry = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '换个普通问题。' })
      assert.equal(afterCarry.run.status, 'done', afterCarry.run.error)
      assertAbsent(blob(lastChatRequest(llm)!), ['CUT_CARRIED_49'], '带入选段派生的未完成残稿未重新获准时不出现')
      llm.chatQueue.push({ text: '重新带入后接着写_CUT_CARRIED_DONE_49。' })
      const reCarry = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '还是按刚才那个选段接着写。', carriedExcerpts: [{ messageId: srcMsg, text: srcText }] })
      assert.equal(reCarry.run.status, 'done', reCarry.run.error)
      assertPresent(blob(lastChatRequest(llm)!), ['CUT_CARRIED_49', '未完成回复'], '同接收方重新明确带入同一选段可接着写未完成残稿')
      // (5) 异常中断带 partialText：保存干净残稿并在下一条继续；不自动重试。
      const partialUnknown = '异常中断残稿_UNKNOWN_PARTIAL_49 尾部仍在。'
      llm.failNextChat = { code: 'MODEL_STREAM_UNKNOWN', partial: partialUnknown, message: '流中途断开（不含正文）' }
      const callsBeforeUnknown = llm.receiverLog.length
      const unk = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '再写一段。' })
      assert.equal(unk.run.status, 'unknown')
      const storedUnk = rt.store.one('SELECT content,meta_json FROM messages WHERE id=?', unk.sent.assistantMessageId); const metaUnk = JSON.parse(storedUnk.meta_json)
      assert.equal(metaUnk.unfinishedText, partialUnknown); assert.equal(metaUnk.unfinishedStatus, 'unknown')
      assert.ok(!String(metaUnk.unfinishedText).includes('（未能完成'))
      assert.equal(llm.receiverLog.length, callsBeforeUnknown + 1); await new Promise(r => setTimeout(r, 100)); assert.equal(llm.receiverLog.length, callsBeforeUnknown + 1, '异常中断不自动重发')
      llm.chatQueue.push({ text: '从异常断点继续完成_UNKNOWN_CONTINUED_49。' })
      const afterUnk = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '接着刚才中断的地方写。' })
      assert.equal(afterUnk.run.status, 'done', afterUnk.run.error)
      assertPresent(blob(lastChatRequest(llm)!), [partialUnknown, '未完成回复', '中断，结果未知', '优先从断点接着补写'], '异常中断残稿下一条可接着写')
      // (6) 旧库 truncated 纯残稿（无 unfinished 元数据，但保留接收方快照）兼容恢复并剥离旧回执附注；原文不丢。
      const legacyText = '旧库截断残稿_LEGACY_TRUNC_49 到这里。'
      const metaNow = JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', srcMsg).meta_json)
      const legacyId = 'msg_legacy_trunc_49_' + Math.random().toString(36).slice(2, 8)
      rt.store.run("INSERT INTO messages(id,conversation_id,work_id,role,content,created_at,context_json,run_id,status,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?)", legacyId, conv, wid, 'assistant', legacyText + '\n\n〔实际回执〕\n・不应进入残稿正文', new Date().toISOString(), '{}', null, 'truncated', JSON.stringify({ r48Message: true, receiverId: RECEIVER_A, receiverConfirmed: true, receiverGeneration: metaNow.receiverGeneration }))
      llm.chatQueue.push({ text: '旧残稿已兼容接上_LEGACY_DONE_49。' })
      const legacyNext = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '把旧库那条截断也接着写。' })
      assert.equal(legacyNext.run.status, 'done', legacyNext.run.error)
      const legacyReq = blob(lastChatRequest(llm)!); assertPresent(legacyReq, [legacyText, '未完成回复', '截断（达到输出上限）'], '旧 truncated 纯残稿可兼容恢复'); assertAbsent(legacyReq, ['不应进入残稿正文'], '剥离旧程序回执附注，不混入残稿正文')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
test('R49 长续接·退出重开同接收方：已保存的未完成残稿仍可接着写；重开后切乙仍隐藏', async () => {
  const dir = fresh('storyos-r49-cont-restart-')
  try {
    let llm = new ContinuityLlm(); let rt = makeRuntime(dir, llm, { r45Standalone: false })
    const part = '重启前留下的未完成残稿_RESTART_CUT_49 还没写完。'
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '重启续接作品'); rt.works.saveParagraph(wid, paragraphId, '原稿。')
      llm.chatQueue.push({ text: part, finishKind: 'length', usage: { inputTokens: 10, outputTokens: 30, totalTokens: 40 } })
      const t = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '先写一段。' })
      assert.equal(t.run.status, 'truncated')
      // 把 IDs 存在 meta 便于重开后查询同一库/作品/会话（合成测试）。
      rt.store.run("INSERT OR REPLACE INTO r45_app_state(key,value,updated_at) VALUES('r49_cont_test_ids',?,?)", JSON.stringify({ wid, conv, paragraphId, assistantId: t.sent.assistantMessageId }), new Date().toISOString())
    } finally { rt.cleanup() }
    llm = new ContinuityLlm(); rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const ids = JSON.parse(rt.store.one("SELECT value FROM r45_app_state WHERE key='r49_cont_test_ids'").value)
      llm.chatQueue.push({ text: '重开后接着写完_RESTART_DONE_49。' })
      const next = await sendChat(rt, { workId: ids.wid, conversationId: ids.conv, currentParagraphId: ids.paragraphId, text: '接着刚才没写完的继续。' })
      assert.equal(next.run.status, 'done', next.run.error)
      assertPresent(blob(lastChatRequest(llm)!), [part, '未完成回复', '截断（达到输出上限）', '优先从断点接着补写'], '同接收方退出重开后未完成残稿仍可续')
      assert.equal(JSON.parse(rt.store.one('SELECT meta_json FROM messages WHERE id=?', ids.assistantId).meta_json).unfinishedText, part)
      // 重开后改切乙：同一库里的未完成残稿不发送给乙。
      const t2 = await sendChat(rt, { workId: ids.wid, conversationId: ids.conv, currentParagraphId: ids.paragraphId, text: '先停这里。' })
      assert.equal(t2.run.status, 'done', t2.run.error)
      // 制造一条新的甲残稿后切乙并重开仍隐藏。
      llm.chatQueue.push({ text: '重开后甲残稿_RESTART_TO_B_49。', finishKind: 'length' })
      const tr2 = await sendChat(rt, { workId: ids.wid, conversationId: ids.conv, currentParagraphId: ids.paragraphId, text: '再写一段。' })
      assert.equal(tr2.run.status, 'truncated')
      llm.setReceiver(RECEIVER_B); llm.chatQueue.push({ text: '乙回复。' })
      const b = await sendChat(rt, { workId: ids.wid, conversationId: ids.conv, currentParagraphId: ids.paragraphId, text: '换服务问一句。' })
      assert.equal(b.run.status, 'done', b.run.error); assertAbsent(blob(lastChatRequest(llm)!), ['RESTART_TO_B_49', 'RESTART_CUT_49'], '切乙后旧未完成残稿不随请求')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
