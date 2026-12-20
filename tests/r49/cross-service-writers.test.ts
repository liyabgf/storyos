import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, waitFor, toolCalls, lastChatRequest, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B, resolveDeliveryReceiver } from './helpers.ts'
import { RoleCaller } from '../../src/host/r431-model.ts'

function switchTo(rt: any, llm: any, receiver: string | null, confirmed = true) {
  llm.setReceiver(receiver, confirmed)
  return rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
}
function reqsTo(llm: any, id: string) { return llm.receiverLog.filter((x: any) => x.receiverId === id) }
function candCalls(llm: any) { return llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent') }

test('R49-R4 普通自主试写（无任何选段/附件）写稿中途切乙：工作台已保存的旧稿留在本地，后续候选调用停止；重试与切回旧代次仍停在本地，切乙后的新委托正常写完', async () => {
  const dir = fresh('storyos-r49-r4-plain-writer-')
  try {
    const state: any = { allowNew: false, switched: false }
    let release: any = null
    let llm: any = null; let rt: any = null
    llm = new R49Llm(async (input: any, _idx: number, self: any) => {
      if (String(input.purpose) === 'storyos_candidate_agent') {
        if (state.allowNew) return self.routeFake(input)
        if (!state.switched) {
          state.switched = true; switchTo(rt, llm, RECEIVER_B)
          return { text: '', toolCalls: [{ id: 'call_r4_plain_checkpoint', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: 'R4CP_PARTIAL_DRAFT_49 普通试写已经写下的本机旧稿。' }) }] }
        }
        throw new Error('不应发生：切乙后旧普通试写再次调用模型')
      }
      return self.routeFake(input)
    })
    rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const w = rt.works.createWork({ title: '合成普通试写旧任务' })
      const created = rt.explore.createBatch({ workId: w.workId, conversationId: null, scope: 'direction', versions: 1, instruction: '普通试写：只写一个开头，不含任何材料或选段。R4CP_INSTRUCTION_49' })
      const batchId = created.batch.id
      const finished = await rt.explore.waitForBatch(batchId, 10000)
      assert.equal(state.switched, true); assert.equal(finished.candidates.length, 1)
      const candId = finished.candidates[0].id
      const cand = rt.store.one('SELECT * FROM candidates WHERE id=?', candId)
      assert.equal(cand.status, 'failed'); assert.equal(cand.error_code, 'DELEGATION_RECEIVER_CHANGED'); assert.match(String(cand.error), /接收方|授权版本|转投/)
      assert.equal(candCalls(llm).length, 1, '旧普通试写只发生切换前已派给甲的首轮'); assert.equal(candCalls(llm)[0].receiverId, RECEIVER_A)
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '乙实际收到零次模型请求')
      assertPresent(String(cand.draft), ['R4CP_PARTIAL_DRAFT_49'], '旧稿完整留在本机')
      const view: any = rt.explore.candidateView(candId); assertPresent(String(view.readableDraft || view.draft || ''), ['R4CP_PARTIAL_DRAFT_49'], '作者本机仍可读旧稿')
      const bm: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json)
      assert.deepEqual({ id: bm.delegationBinding.id, confirmed: bm.delegationBinding.confirmed, generation: bm.delegationBinding.generation }, { id: RECEIVER_A, confirmed: true, generation: 1 })
      // 乙上重试旧任务：在重置状态/构造请求前被同一冻结绑定拒绝。
      const logsBefore = llm.receiverLog.length
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'DELEGATION_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, logsBefore, '切乙重试旧普通试写零请求'); assert.equal(rt.store.one('SELECT status FROM candidates WHERE id=?', candId).status, 'failed')
      // 切回甲：授权代次已推进，旧任务也不复活；旧稿仍在。
      switchTo(rt, llm, RECEIVER_A); const logsBack = llm.receiverLog.length
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'DELEGATION_RECEIVER_CHANGED')
      assert.equal(llm.receiverLog.length, logsBack, '切回甲新代次重试旧普通试写零请求')
      assertPresent(String(rt.store.one('SELECT draft FROM candidates WHERE id=?', candId).draft), ['R4CP_PARTIAL_DRAFT_49'], '旧普通试写草稿本机保留')
      // 明确委托的新试写在当前接收方正常直接写稿（无需审批或关键词）；旧冻结绑定不影响新任务。
      switchTo(rt, llm, RECEIVER_B); state.allowNew = true; llm.candidateTexts.push('乙新委托普通候选 R4CP_NEW_DONE_49。')
      const freshBatch = rt.explore.createBatch({ workId: w.workId, conversationId: null, scope: 'direction', versions: 1, instruction: '新的普通试写委托 R4CP_NEW_INSTRUCTION_49' })
      const newDone = await rt.explore.waitForBatch(freshBatch.batch.id, 10000)
      assert.equal(newDone.candidates[0].status, 'done', JSON.stringify(newDone.candidates[0]).slice(0, 500))
      assertPresent(String(rt.store.one('SELECT final_text FROM candidates WHERE id=?', newDone.candidates[0].id).final_text), ['R4CP_NEW_DONE_49'], '新委托候选成稿')
      assert.equal(candCalls(llm).length, 2); assert.equal(candCalls(llm)[1].receiverId, RECEIVER_B, '新委托在乙上完成')
      assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r49_author_actions WHERE work_id=?', w.workId).n), 0, '普通自主写稿不产生审批卡')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 由带入选段写稿的候选在写稿中途切乙：本轮已保存的工作台草稿保留，下一轮/续写前持久暂停，乙零写稿请求', async () => {
  const dir = fresh('storyos-r49-r4-carried-writer-inflight-')
  try {
    const state: any = { phase: 'main', started: false }
    let release: any = null; const gate = new Promise<void>((r) => { release = r })
    let markStarted: any = null; const started = new Promise<void>((r) => { markStarted = r })
    let llm: any = null; let rt: any = null
    llm = new R49Llm(async (input: any, _idx: number, self: any) => {
      const p = String(input.purpose || '')
      if (p === 'storyos_candidate_agent') {
        if (!state.started) { state.started = true; markStarted(); await gate; switchTo(rt, llm, RECEIVER_B); return { text: '', toolCalls: [{ id: 'call_r4_carried_checkpoint', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: 'R4CC_PARTIAL_DRAFT_49 由选段写出的本机工作草稿。' }) }] } }
        throw new Error('不应发生：切乙后旧带入选段候选继续请求')
      }
      return self.routeFake(input)
    })
    rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成写稿中途切服务作品')
      const att = await addText(rt, conv, wid, '写稿中途原件.txt', 'R4CC_ATTACH_SECRET_49 一次性材料。')
      const excerpt = 'R4CC_IDEA_TWO_49 带入选段要求写两版中的一种开头。'
      llm.chatQueue.push({ text: '想法一 R4CC_IDEA_ONE_49。\n想法二 ' + excerpt })
      const r1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [att.attachmentId], text: '先根据材料给两个想法。R4CC_IDEA_ASK_49' }); assert.equal(r1.run.status, 'done', r1.run.error)
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_r4cc_start_batch', name: 'storyos_start_draft_batch', arguments: JSON.stringify({ scope: 'direction', versions: 1, instruction: '按作者带入的选段直接写一版开头。' }) }] })
      llm.chatQueue.push({ text: '已按明确委托直接开始一版，不改正式正文。' })
      const r2 = await sendChat(rt, { workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: r1.sent.assistantMessageId, text: excerpt }], text: '按这个选段直接写一版。R4CC_WRITE_ASK_49' })
      assert.equal(r2.run.status, 'done', r2.run.error); assert.equal(rt.agent.getRun(r2.sent.runId).pendingActions.length, 0)
      const batchId = toolCalls(r2.run, 'storyos_start_draft_batch')[0].result.batchId; assert.ok(batchId)
      await started
      // 主对话已在甲上正常收尾；此时才放行写稿端第一轮返回并模拟写稿途中切乙。
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0)
      release()
      let cand: any = null; await waitFor(() => { cand = rt.store.one('SELECT * FROM candidates WHERE batch_id=? LIMIT 1', batchId); return !!cand && !['queued', 'running'].includes(cand.status) }, 10000, 'carried writer stopped')
      assert.equal(cand.status, 'failed'); assert.equal(cand.error_code, 'CARRIED_EXCERPT_RECEIVER_CHANGED'); assert.match(String(cand.error), /选段|接收方|授权版本/)
      assert.equal(candCalls(llm).length, 1); assert.equal(candCalls(llm)[0].receiverId, RECEIVER_A, '写稿端仅切换前已派给甲的首轮')
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '乙实际收到零次请求（含写稿端）')
      assertPresent(String(cand.draft), ['R4CC_PARTIAL_DRAFT_49'], '切换前工作台已保存草稿留在本机')
      const bm: any = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json)
      assert.equal(bm.materialAuthorizationPaused?.reason, 'carried_excerpt_receiver_changed')
      // 同乙重试、切回甲新代次重试均持久暂停且零请求；旧稿仍可读。
      const logsBefore = llm.receiverLog.length
      assert.throws(() => rt.explore.retryCandidate(cand.id), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      switchTo(rt, llm, RECEIVER_A)
      assert.throws(() => rt.explore.retryCandidate(cand.id), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED')
      assert.equal(llm.receiverLog.length, logsBefore, '重试/切回旧代次不额外调用模型')
      assertPresent(String(rt.explore.candidateView(cand.id).readableDraft || rt.store.one('SELECT draft FROM candidates WHERE id=?', cand.id).draft), ['R4CC_PARTIAL_DRAFT_49'], '旧稿仍在本机')
    } finally { try { release() } catch {} rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 多轮只读角色调用（推演/审阅共用 RoleCaller）：首轮在甲返回工具调用并切换乙后，下一轮在模型请求前停止，乙零请求', async () => {
  const dir = fresh('storyos-r49-r4-role-tools-')
  try {
    let llm: any = null; let rt: any = null; let switched = false; let toolExecuted = 0
    llm = new R49Llm(async (input: any) => {
      if (String(input.purpose) === 'storyos_r4_tools_probe' && !switched) {
        switched = true; switchTo(rt, llm, RECEIVER_B)
        return { text: '', toolCalls: [{ id: 'call_r4_role_echo', name: 'echo_probe', arguments: JSON.stringify({ value: 'R4_ROLE_TOOL_VALUE_49' }) }] }
      }
      return { text: '不应到达第二轮：' + String(input.purpose || '') }
    })
    rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const w = rt.works.createWork({ title: '合成多轮角色工具绑定' })
      // 使用运行时实际装配的 StoryChangeService 角色调用器（已接 dialogueMaterials 代次），不是另造门禁实例。
      const caller = rt.r43.changes.caller
      const echoTool = { name: 'echo_probe', description: '合成只读回显工具', parameters: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false }, handler: async (args: any) => { toolExecuted++; return { echo: args?.value } } }
      await assert.rejects(() => caller.withTools({ workId: w.workId, role: 'probe-reader', purpose: 'storyos_r4_tools_probe', system: '只读探针，用于验证跨服务边界。', prompt: '请回显 R4_ROLE_PROMPT_49。', tools: [echoTool], maxRounds: 3 }), (e: any) => e.code === 'DELEGATION_RECEIVER_CHANGED' && /接收方|授权版本|转投/.test(String(e.message || '')))
      assert.equal(switched, true); assert.equal(toolExecuted, 1, '首轮返回的本地只读工具回执可留在本机')
      const roleLogs = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_r4_tools_probe')
      assert.equal(roleLogs.length, 1, '切换后不发起第二轮角色模型请求'); assert.equal(roleLogs[0].receiverId, RECEIVER_A)
      assertPresent(blob(roleLogs[0]!), ['R4_ROLE_PROMPT_49'], '首轮实际交给甲的是本次委托文本')
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '乙实际收到零次请求')
      // 切乙后的新只读角色委托仍能正常多轮直接执行（不增加审批/卡）。
      switchTo(rt, llm, RECEIVER_A) // 恢复为带授权的甲新代次；用新 RoleCaller 在甲上明确发起另一项工作
      let secondRound = 0
      llm.handler = async (input: any, _idx: number, self: any) => {
        if (String(input.purpose) === 'storyos_r4_tools_probe2' && secondRound++ === 0) return { text: '', toolCalls: [{ id: 'call_r4_role_echo2', name: 'echo_probe', arguments: JSON.stringify({ value: 'R4_ROLE_NEW_49' }) }] }
        if (String(input.purpose) === 'storyos_r4_tools_probe2') return { text: JSON.stringify({ ok: true, echo: 'R4_ROLE_NEW_49' }) }
        return self.routeFake(input)
      }
      const freshCaller = rt.r43.learning.caller
      const comp = await freshCaller.withTools({ workId: w.workId, role: 'probe-reader', purpose: 'storyos_r4_tools_probe2', system: '只读探针。', prompt: '新委托请回显 R4_ROLE_NEW_PROMPT_49。', tools: [echoTool], maxRounds: 3 })
      assert.equal(comp.calls, 2); assertPresent(String(comp.text), ['R4_ROLE_NEW_49'], '新委托多轮正常完成'); assert.equal(toolExecuted, 2)
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_r4_tools_probe2').length, 2)
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_r4_tools_probe2').every((x: any) => x.receiverId === RECEIVER_A), true)
      assert.equal(reqsTo(llm, RECEIVER_B).length, 0, '整轮验收中乙始终零请求')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
