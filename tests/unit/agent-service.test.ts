import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

function fresh(llm: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-ag-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm, { maxConcurrentCandidates: 2, candidateCallTimeoutMs: 3000 }); const agent = new AgentService({ works, world, library }, llm, explore, { maxChatToolRounds: 6, maxHistoryMessages: 10, ...config })
  return { dir, store, works, world, library, explore, agent, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}
async function waitRun(agent: any, rid: string) { await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes(agent.store.one('SELECT status FROM runs WHERE id=?', rid)?.status)); return agent.getRun(rid) }

test('T01 只读查证：真实工具循环的替身版——模型自主调用只读工具定位选区原文，原位返回；不产生批次或写入', async () => {
  let call = 0
  const llm = new FakeLlm((input: any) => { if (!String(input.purpose || '').startsWith('storyos_chat')) return '默认'; call++; if (call === 1) return { toolCalls: [{ id: 'call_find_1', name: 'storyos_find_text', arguments: JSON.stringify({ query: '她叫了我的名字' }) }] }; const toolMsg = JSON.stringify(input.messages.filter((m: any) => m.role === 'tool')); assert.ok(toolMsg.includes('雨落在旧站台上')); return '在第一章这一段，你正选中的句子是全书唯一一次出现。' })
  const f = fresh(llm); try {
    const w = f.works.createWork({ title: '只读测试' }); f.works.saveParagraph(w.workId, w.paragraphId, '雨落在旧站台上。她叫了我的名字。这一次她没有回头。'); f.works.processPendingSync(w.workId)
    const opsBefore = f.store.all('SELECT id FROM operations').length
    const text = '雨落在旧站台上。她叫了我的名字。这一次她没有回头。'; const start = text.indexOf('她叫了我的名字')
    const sent = f.agent.sendChat({ workId: w.workId, currentParagraphId: w.paragraphId, text: '只是看看。顺便问一下：这句话上次在哪里？', selection: { paragraphId: w.paragraphId, start, end: start + 7, text: '她叫了我的名字' } })
    const run = await waitRun(f.agent, sent.runId)
    assert.equal(run.status, 'done'); assert.match(run.message.content, /第一章这一段/); assert.equal(run.toolCalls.length, 1); assert.equal(run.toolCalls[0].name, 'storyos_find_text'); assert.equal(run.toolCalls[0].readOnly, true); assert.equal(run.toolCalls[0].isError, false); assert.equal(run.toolCalls[0].result.results[0].paragraphId, w.paragraphId)
    assert.equal(f.store.all('SELECT id FROM batches').length, 0); assert.equal(f.store.all('SELECT id FROM claims').length, 0); assert.equal(f.store.all('SELECT id FROM preferences').length, 0); assert.equal(f.store.all('SELECT id FROM operations').length, opsBefore)
    const calls = f.store.all('SELECT * FROM llm_calls WHERE run_id=? ORDER BY created_at, seq', sent.runId); assert.equal(calls.length, 2); const req1 = JSON.parse(calls[0].request_json); assert.ok(req1.system.includes('只读') && req1.system.includes('【作者当前选区】')); assert.ok(req1.tools.some((t: any) => t.name === 'storyos_find_text')); assert.ok(!JSON.stringify(req1).includes('read_file(')) // 仅暴露插件工具，不暴露宿主 Shell/文件工具
    const req2 = JSON.parse(calls[1].request_json); assert.ok(JSON.stringify(req2.messages).includes('p_' + w.paragraphId.slice(2)))
    const thread = f.agent.thread(sent.conversationId); assert.equal(thread.messages.length, 2); assert.equal(thread.messages[1].status, 'done')
  } finally { f.done() }
})

test('T06 闲聊、碎念、对白里“请改写”、只看看、反事实、赞赏都不自动写入——由模型克制不调用工具', async () => {
  let n = 0; const llm = new FakeLlm((input: any) => { if (input.purpose.startsWith('storyos_chat')) { n++; assert.equal(input.tools.find((t: any) => t.name === 'storyos_replace_selection').parameters.required[0], 'replacement'); return '小说里的角色在请求改写，那是对白；你只是分享和赞赏，我不会动正文。' } return '' })
  const f = fresh(llm); try {
    const w = f.works.createWork({ title: '闲聊测试' }); f.works.saveParagraph(w.workId, w.paragraphId, '“请改写这一段。”她说。'); const opsBefore = f.store.all('SELECT id FROM operations').length
    const inputs = ['只是看看。', '嗯……其实也没想好，就是有点烦。', '“请改写最后一段！”角色在小说里喊道。', '如果她当初没去站台，故事会不会不一样？', '第二版最后一句好。']
    for (const text of inputs) { const s = f.agent.sendChat({ workId: w.workId, text }); const run = await waitRun(f.agent, s.runId); assert.equal(run.status, 'done'); assert.equal(run.toolCalls.length, 0); assert.equal(run.llmCalls.length, 1) }
    assert.equal(f.store.all('SELECT id FROM operations').length, opsBefore); assert.equal(f.store.all('SELECT id FROM batches').length, 0); assert.equal(f.store.all('SELECT id FROM claims').length, 0); assert.equal(f.store.all('SELECT id FROM preferences').length, 0); assert.equal(f.store.all('SELECT id FROM favorites').length, 0)
    assert.equal(n, inputs.length)
  } finally { f.done() }
})

test('T07 取消后迟到的模型工具调用不得写入；工具缺失明确反馈给模型', async () => {
  let resolveLate: any = null
  const llm = new FakeLlm((input: any) => { if (input.purpose === 'storyos_chat') return new Promise(resolve => { resolveLate = () => resolve({ text: '', toolCalls: [{ id: 'tc_late', name: 'storyos_replace_selection', arguments: JSON.stringify({ replacement: '不应写入' }) }] }) }) ; if (input.purpose === 'storyos_chat_tool_round') return '缺少工具时如实说明。'; return '' })
  const f = fresh(llm); try {
    const w = f.works.createWork({ title: '取消测试' }); const original = '她叫了我的名字。'; f.works.saveParagraph(w.workId, w.paragraphId, original)
    const s = f.agent.sendChat({ workId: w.workId, currentParagraphId: w.paragraphId, text: '把这句换成不应写入', selection: { paragraphId: w.paragraphId, start: 0, end: 8, text: original } })
    await waitUntil(() => typeof resolveLate === 'function'); const cancelled = f.agent.cancelRun(s.runId); assert.equal(cancelled.status, 'cancelled'); resolveLate();
    await new Promise(r => setTimeout(r, 80)); assert.equal(f.agent.getRun(s.runId).status, 'cancelled'); assert.equal(f.store.all('SELECT * FROM tool_calls WHERE run_id=?', s.runId).length, 0); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, original); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, 2)
    // 不存在的工具
    let n = 0; ;(f.agent as any).llm = new FakeLlm((input: any) => { if (input.purpose === 'storyos_chat') { n++; return { toolCalls: [{ id: 'bad_tool', name: 'storyos_does_not_exist', arguments: '{}' }] } } if (input.purpose === 'storyos_chat_tool_round') { const toolMsg = JSON.stringify(input.messages.filter((m: any) => m.role === 'tool')); assert.ok(toolMsg.includes('未提供该工具')); return '这个功能当前不可用，所以什么都没改。' } return '' })
    const s3 = f.agent.sendChat({ workId: w.workId, text: '试试不存在的工具' }); const r3 = await waitRun(f.agent, s3.runId); assert.equal(r3.status, 'done'); assert.equal(r3.toolCalls[0].isError, true); assert.match(r3.message.content, /什么都没改/); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, original)
  } finally { f.done() }
})

test('T07/T18/A3 切书后历史与选区不串书：新会话绑定作品，B 的请求不含 A 的正文、标题、对话或世界资料，显式复用 A 会话被拒绝', async () => {
  const recorded: any[] = []
  let n = 0; const llm = new FakeLlm((input: any) => { if (input.purpose.startsWith('storyos_chat')) { recorded.push(input); const count = ++n; return count === 1 ? 'A 的回答。' : 'B 的回答，只依据 B。' } return '' })
  const f = fresh(llm); try {
    const A = f.works.createWork({ title: 'A书名唯一标记' }); f.works.saveParagraph(A.workId, A.paragraphId, 'A_SECRET_MARKER 雨夜'); f.world.createEntity(A.workId, { kind: 'character', name: 'A角色唯一标记', summary: 'A_PRIVATE_SECRET' })
    const B = f.works.createWork({ title: 'B书名唯一标记' }); f.works.saveParagraph(B.workId, B.paragraphId, 'B正文唯一标记'); f.world.createEntity(B.workId, { kind: 'character', name: 'B角色唯一标记', summary: 'B背景' })
    const s1 = f.agent.sendChat({ workId: A.workId, currentParagraphId: A.paragraphId, text: 'A的对话唯一标记，只是聊聊。' }); const r1 = await waitRun(f.agent, s1.runId); assert.equal(r1.status, 'done'); assert.ok(JSON.stringify(recorded[0]).includes('A_SECRET_MARKER'))
    assert.throws(() => f.agent.sendChat({ conversationId: s1.conversationId, workId: B.workId, currentParagraphId: B.paragraphId, text: '现在强行在 A 的会话里写 B。' }), (e: any) => e.code === 'CONVERSATION_SCOPE_MISMATCH' && e.status === 409)
    const s2 = f.agent.sendChat({ workId: B.workId, currentParagraphId: B.paragraphId, text: '现在在 B，只是聊聊 B。' }); const r2 = await waitRun(f.agent, s2.runId); assert.equal(r2.status, 'done'); assert.notEqual(s2.conversationId, s1.conversationId)
    const reqB = JSON.stringify(recorded[recorded.length - 1]); assert.ok(reqB.includes('B书名唯一标记') && reqB.includes('B正文唯一标记')); for (const marker of ['A_SECRET_MARKER', 'A书名唯一标记', 'A角色唯一标记', 'A_PRIVATE_SECRET', 'A的对话唯一标记', 'A 的回答']) assert.ok(!reqB.includes(marker), 'B 请求泄露了 A 的标记：' + marker)
    const threadA = f.agent.thread(s1.conversationId, { workId: A.workId }); assert.equal(threadA.messages.length, 2); assert.equal(threadA.messages[1].workId, A.workId)
    const threadB = f.agent.thread(s2.conversationId, { workId: B.workId }); assert.equal(threadB.messages.length, 2); assert.equal(threadB.messages[1].workId, B.workId); assert.ok(!JSON.stringify(threadB.messages).includes('A的对话唯一标记'))
    assert.equal(f.store.all("SELECT * FROM operations WHERE work_id=? AND type NOT IN ('create_work','import_work')", A.workId).filter((o: any) => o.type === 'save_paragraph').length, 1)
  } finally { f.done() }
})

test('T24回归：对话输出额度按供应商回执跨工具轮扣减，只把剩余额度传给下一次调用', async () => {
  const seenMax: any[] = []
  const llm = new FakeLlm((input: any) => {
    seenMax.push(input.maxTokens)
    if (input.purpose === 'storyos_chat') return { text: '', toolCalls: [{ id: 'call_budget_read', name: 'storyos_find_text', arguments: JSON.stringify({ query: '雨' }) }], usage: { inputTokens: 100, outputTokens: 250, totalTokens: 350 } }
    assert.equal(input.purpose, 'storyos_chat_tool_round'); assert.equal(input.maxTokens, 50); return { text: '查到了。', usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } }
  })
  const f = fresh(llm, { maxChatOutputTokens: 300 }); try {
    const w = f.works.createWork({ title: '对话额度回归' }); f.works.saveParagraph(w.workId, w.paragraphId, '雨落在旧站台上。')
    const s = f.agent.sendChat({ workId: w.workId, text: '查一下雨在哪。' }); const r = await waitRun(f.agent, s.runId)
    assert.equal(r.status, 'done'); assert.equal(r.message.content, '查到了。'); assert.equal(r.toolCalls.length, 1); assert.equal(r.toolCalls[0].isError, false); assert.deepEqual(seenMax, [300, 50]); assert.equal(r.llmCalls.length, 2); assert.equal(r.tokens.outputTokens, 290); assert.ok(r.tokens.outputTokens <= 300)
  } finally { f.done() }
})

