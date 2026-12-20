import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, waitRun, toolCalls, chatRequests, blob, assertAbsent, assertPresent, RECEIVER_A, RECEIVER_B, resolveDeliveryReceiver } from './helpers.ts'

function switchTo(rt: any, llm: any, receiver: string | null, confirmed = true) {
  llm.setReceiver(receiver, confirmed)
  return rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
}

test('R49-R4 主对话工具往返中切换：首次请求在甲流式等待，保存切乙后放行工具调用，旧任务停在本地、乙零请求、本地历史保留', async () => {
  const dir = fresh('storyos-r49-r4-inflight-tool-')
  try {
    const state: any = { armed: false, started: false }
    let release: any = null; const gate = new Promise<void>((r) => { release = r })
    let markStarted: any = null; const started = new Promise<void>((r) => { markStarted = r })
    const llm: any = new R49Llm(async (input: any, _idx: number, self: any) => {
      const p = String(input.purpose || '')
      if (state.armed && (p === 'storyos_chat' || p === 'storyos_chat_tool_round') && !state.started) {
        state.started = true; markStarted(); await gate
        return { text: '', toolCalls: [{ id: 'call_r4_inflight_env', name: 'storyos_read_environment', arguments: '{}' }] }
      }
      return self.routeFake(input)
    })
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成工具往返切服务作品')
      llm.chatQueue.push({ text: '甲的开头 MARK_R4_INFLIGHT_SOURCE_49 选这一段。' })
      const first = await sendChat(rt, { workId: wid, conversationId: conv, text: '先给一句开头。R4_FIRST_49' })
      assert.equal(first.run.status, 'done', first.run.error)
      const excerpt = 'MARK_R4_INFLIGHT_SOURCE_49 选这一段。'
      const beforeB = llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_B).length
      state.armed = true
      const second = { sent: rt.agent.sendChat({ workId: wid, conversationId: conv, carriedExcerpts: [{ messageId: first.sent.assistantMessageId, text: excerpt }], text: '只查环境，看一下现在能做什么。R4_INFLIGHT_ASK_49' }) }
      await started
      const runningLogs = llm.receiverLog.filter((x: any) => x.purpose === 'storyos_chat' || x.purpose === 'storyos_chat_tool_round')
      assert.equal(runningLogs.filter((x: any) => x.receiverId === RECEIVER_A).length, 2, '第一轮旧任务已真实向甲发出')
      assertPresent(blob(runningLogs[runningLogs.length - 1]), [excerpt, 'R4_INFLIGHT_ASK_49'], '甲实际收到的旧任务首轮')
      // 类似在界面保存服务乙：切换接收方并核对授权代次；甲仍在途的请求无法撤回，但不得再进入工具或下一轮。
      const moved = switchTo(rt, llm, RECEIVER_B)
      assert.equal(moved.receiverChanged, true)
      release()
      const run = await waitRun(rt.agent, second.sent.runId)
      assert.notEqual(run.status, 'done', JSON.stringify({ status: run.status, error: run.error }).slice(0, 500))
      assert.match(String(run.error || ''), /接收方|授权版本|转投/)
      const logs = llm.receiverLog
      assert.equal(logs.filter((x: any) => x.receiverId === RECEIVER_B).length, beforeB, '乙实际收到零个请求')
      assert.equal(logs.filter((x: any) => x.receiverId === RECEIVER_A).length, 2, '旧任务向甲也只发过在途的首轮，不再发下一轮')
      assert.equal(toolCalls(run).length, 0, '切服务后不执行旧任务返回的工具调用')
      const local = rt.agent.thread(conv).messages.map((m: any) => String(m.content || '')).join('\n')
      assertPresent(local, ['MARK_R4_INFLIGHT_SOURCE_49', '只查环境，看一下现在能做什么。R4_INFLIGHT_ASK_49'], '本地历史与作者原话保留')
      assertAbsent(local, ['不应出现'], '本地历史')
    } finally { try { release() } catch {} rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 工具执行后、下一轮模型调用前切乙：工具真实回执留在本地，后续请求不再发给乙或换回的甲旧代次', async () => {
  const dir = fresh('storyos-r49-r4-after-tool-')
  try {
    const llm: any = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv } = makeWorkConv(rt, '合成工具执行后切服务作品')
      // 包装只读环境工具：真实执行后立即切乙（模拟工具异步返回期间作者改了设置）。
      const origLead = (rt.agent as any).leadTools.bind(rt.agent)
      let switched = false
      ;(rt.agent as any).leadTools = (run: any) => {
        const tools = origLead(run)
        const env = tools.find((t: any) => t.name === 'storyos_read_environment')
        if (env && !switched) {
          const original = env.handler
          env.handler = async (args: any, exec: any) => { const res = await original(args, exec); switched = true; switchTo(rt, llm, RECEIVER_B); return res }
        }
        return tools
      }
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_r4_after_tool_env', name: 'storyos_read_environment', arguments: '{}' }] })
      llm.chatQueue.push({ text: '不应发给乙的第二轮答复。' })
      const { sent, run } = await sendChat(rt, { workId: wid, conversationId: conv, text: '先查一下环境。R4_AFTER_TOOL_49' })
      assert.notEqual(run.status, 'done'); assert.match(String(run.error || ''), /接收方|授权版本|转投/)
      assert.equal(switched, true)
      const envTc = toolCalls(run, 'storyos_read_environment')
      assert.equal(envTc.length, 1); assert.equal(envTc[0].isError, false); assert.ok(envTc[0].result && typeof envTc[0].result === 'object', '旧任务在甲上已执行的只读工具回执如实留在本机')
      assert.equal(llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_B).length, 0, '乙零请求')
      assert.equal(llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_A).length, 1, '甲只收到切换前首轮')
      assert.equal(llm.receiverLog.filter((x: any) => x.purpose === 'storyos_chat_tool_round').length, 0, '工具往返后的下一轮没有派出')
      assert.ok(rt.store.one('SELECT id FROM runs WHERE id=?', sent.runId))
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 发送中先切乙再切回甲：授权代次已推进，旧任务虽看到相同接收方编号也必须停下，甲乙均无第二轮', async () => {
  const dir = fresh('storyos-r49-r4-away-back-')
  try {
    let llmRef: any = null; let rtRef: any = null; let switched = false
    const llm: any = new R49Llm(async (input: any, _idx: number, self: any) => {
      const p = String(input.purpose || '')
      if (p === 'storyos_chat' && !switched) {
        switched = true
        switchTo(rtRef, llmRef, RECEIVER_B); switchTo(rtRef, llmRef, RECEIVER_A)
        return { text: '', toolCalls: [{ id: 'call_r4_awayback_env', name: 'storyos_read_environment', arguments: '{}' }] }
      }
      return self.routeFake(input)
    })
    llmRef = llm; const rt = makeRuntime(dir, llm, { r45Standalone: false }); rtRef = rt
    try {
      const { wid, conv } = makeWorkConv(rt, '合成换出换回作品')
      const { run } = await sendChat(rt, { workId: wid, conversationId: conv, text: '先查环境再回答。R4_AWAY_BACK_49' })
      assert.equal(switched, true)
      assert.notEqual(run.status, 'done'); assert.match(String(run.error || ''), /接收方|授权版本|转投/)
      assert.equal(llm.receiverLog.length, 1, '只发生已发给甲的首次调用；换回甲的新代次也不接收旧任务下一轮')
      assert.equal(llm.receiverLog[0].receiverId, RECEIVER_A)
      assert.equal(toolCalls(run).length, 0)
      assert.ok(rt.dialogueMaterials.receiverGeneration() >= 3)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-R4 普通无选段主对话中途切乙同样停下；同接收方正常多轮工具往返直接继续，无额外确认', async () => {
  const dir = fresh('storyos-r49-r4-plain-and-normal-')
  try {
    const llm: any = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const a = makeWorkConv(rt, '合成普通对话切服务作品')
      let firstPlain = true
      const originalHandler = llm.handler
      llm.handler = (input: any, idx: number, self: any) => {
        if (firstPlain && String(input.purpose) === 'storyos_chat') { firstPlain = false; switchTo(rt, llm, RECEIVER_B); return { text: '', toolCalls: [{ id: 'call_r4_plain_env', name: 'storyos_read_environment', arguments: '{}' }] } }
        return originalHandler(input, idx, self)
      }
      const switched = await sendChat(rt, { workId: a.wid, conversationId: a.conv, text: '普通问题不选任何附件或选段。R4_PLAIN_SWITCH_49' })
      assert.notEqual(switched.run.status, 'done'); assert.match(String(switched.run.error || ''), /接收方|授权版本|转投/)
      assert.equal(llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_B).length, 0, '普通对话旧任务也不转投乙')
      assert.equal(llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_A).length, 1)
      // 同一接收方（乙）的新委托正常执行多轮；不因为切过服务就要求确认或阻断。
      const b = makeWorkConv(rt, '合成切后正常作品')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_r4_normal_env', name: 'storyos_read_environment', arguments: '{}' }] })
      llm.chatQueue.push({ text: '乙这边的普通正常回复。R4_NORMAL_B_49' })
      const normal = await sendChat(rt, { workId: b.wid, conversationId: b.conv, text: '看看现在能做什么。R4_NORMAL_ASK_49' })
      assert.equal(normal.run.status, 'done', normal.run.error)
      const bLogs = llm.receiverLog.filter((x: any) => x.receiverId === RECEIVER_B)
      assert.equal(bLogs.length, 2, '乙新委托两轮工具往返直接完成')
      assert.ok(bLogs.every((x: any) => x.request.purpose === 'storyos_chat' || x.request.purpose === 'storyos_chat_tool_round'))
      assert.equal(toolCalls(normal.run, 'storyos_read_environment').length, 1)
      assert.equal(toolCalls(normal.run, 'storyos_read_environment')[0].isError, false)
      assert.equal(rt.agent.getRun(normal.sent.runId).pendingActions.length, 0, '直接执行不产生额外确认卡')
      assertPresent(String(normal.run.message.content), ['乙这边的普通正常回复。R4_NORMAL_B_49'], '正常答复保留')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
