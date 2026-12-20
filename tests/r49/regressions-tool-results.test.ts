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
import { FakeLlm, waitUntil } from '../helpers/fake-llm.ts'

const TERMINAL = ['done', 'failed', 'cancelled', 'unknown', 'partial', 'incomplete']
async function waitRun(agent: any, runId: string): Promise<any> {
  await waitUntil(() => TERMINAL.includes(agent.getRun(runId)?.status), 8000)
  return agent.getRun(runId)
}
function freshAgent(handler: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-tools-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new FakeLlm(handler); const explore = new ExploreService({ works, world, library }, llm as any, {})
  const agent = new AgentService({ works, world, library }, llm as any, explore, { maxChatToolRounds: 4, ...config })
  return { dir, store, works, world, library, llm, explore, agent, cleanup() { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}
function freshExplore(handler: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-usage-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new FakeLlm(handler); const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 1, candidateCallTimeoutMs: 8000, ...config })
  const w = works.createWork({ title: 'R49失败用量回归' }); works.saveParagraph(w.workId, w.paragraphId, '原稿第一句。原稿第二句。')
  return { dir, store, works, world, library, llm, explore, w, cleanup() { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}

test('R49回归·回执：输出耗尽/空回复不冒充写入；选区替换确认前正文不变、确认后只改选区可撤销、重发不双写、手改使旧选区确认失败留错误回执', async () => {
  let mode = 'idle'; const queue: any[] = []
  const f = freshAgent((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_chat') {
      if (queue.length) return queue.shift()
      if (mode === 'exhausted') return { text: '', usage: { inputTokens: 8000, outputTokens: 8000, totalTokens: 16000 } }
      if (mode === 'empty') return { text: '' }
      return { text: '好的。' }
    }
    if (p === 'storyos_chat_tool_round') return { text: '已按实际工具回执处理。' }
    return '默认'
  }, { maxChatOutputTokens: 8000 })
  try {
    const w = f.works.createWork({ title: '回执与选区确认回归' }); const wid = w.workId; const pid = w.paragraphId
    const original = '雨落在旧站台上。她叫了我的名字。这一次她没有回头。'; f.works.saveParagraph(wid, pid, original)
    const opCount = () => f.store.one("SELECT COUNT(*) n FROM operations WHERE work_id=? AND type IN ('save_paragraph','undo')", wid).n
    const before = opCount()
    // 输出额度耗尽且无文字：如实标未完成，不写入
    mode = 'exhausted'
    const ex = await waitRun(f.agent, f.agent.sendChat({ workId: wid, currentParagraphId: pid, text: '只说一句。' }).runId)
    assert.equal(ex.status, 'incomplete'); assert.equal(ex.meta.outcome.kind, 'no_output_exhausted'); assert.equal(ex.meta.outcome.wrote, false)
    assert.match(ex.message.content, /耗尽|没有生成|未写入/); assert.equal(opCount(), before); assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, original)
    // 模型空回复无工具：如实标没有发生写入，不谎称完成
    mode = 'empty'
    const em = await waitRun(f.agent, f.agent.sendChat({ workId: wid, currentParagraphId: pid, text: '只说一句。' }).runId)
    assert.equal(em.status, 'incomplete'); assert.equal(em.meta.outcome.kind, 'empty_no_write'); assert.equal(em.meta.outcome.wrote, false)
    assert.match(em.message.content, /没有发生任何写入|没有任何写入/); assert.equal(opCount(), before); assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, original)
    // 真实选区替换：先成为待确认建议，确认前正文/操作数不变
    const selection = { paragraphId: pid, start: original.indexOf('她叫了我的名字。'), end: original.indexOf('她叫了我的名字。') + '她叫了我的名字。'.length, text: '她叫了我的名字。' }
    queue.push({ toolCalls: [{ id: 'call_sel_replace', name: 'storyos_replace_selection', arguments: JSON.stringify({ replacement: '她唤了我的名字。', rationale: '作者要求只换选中的这句' }) }] })
    const sent = f.agent.sendChat({ workId: wid, currentParagraphId: pid, text: '把这句换进正文，别的别动：她唤了我的名字。', selection, clientMessageId: 'op_r49_chat_replace_1' })
    const r = await waitRun(f.agent, sent.runId)
    const tc = r.toolCalls[0]; assert.equal(tc.name, 'storyos_replace_selection'); assert.equal(tc.isError, false)
    assert.equal(tc.result.status, 'awaiting_author'); assert.ok(tc.result.actionId); assert.equal(r.meta.outcome.kind, 'awaiting_author')
    let snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, original, '未确认前正文不变'); assert.equal(opCount(), before); assert.equal(r.pendingActions[0].status,'pending'); assert.doesNotMatch(r.message.content,/〔等待你确认/)
    assert.equal(f.agent.listAuthorActions(wid, 'pending').length, 1)
    // 作者确认：只改选区范围，产生可撤销修订与操作回执
    const confirmed = await f.agent.confirmAuthorAction(tc.result.actionId); assert.equal(confirmed.action.status, 'executed')
    snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, '雨落在旧站台上。她唤了我的名字。这一次她没有回头。')
    assert.equal(opCount(), before + 1)
    const op = f.store.one("SELECT * FROM operations WHERE work_id=? ORDER BY seq DESC LIMIT 1", wid); assert.equal(op.type, 'save_paragraph')
    assert.equal(f.store.all('SELECT id FROM batches').length, 0); assert.equal(f.store.all('SELECT id FROM preferences').length, 0)
    // 同 clientMessageId 重发：返回原运行，不再次调用模型、不再次写入
    const callsBeforeDup = f.llm.calls.length; const revsBeforeDup = f.store.all('SELECT id FROM revisions WHERE work_id=?', wid).length
    const dup = f.agent.sendChat({ workId: wid, currentParagraphId: pid, text: '把这句换进正文，别的别动：她唤了我的名字。', selection, clientMessageId: 'op_r49_chat_replace_1' })
    assert.equal(dup.deduped, true); assert.equal(dup.runId, sent.runId); assert.equal(f.llm.calls.length, callsBeforeDup)
    assert.equal(f.store.all('SELECT id FROM revisions WHERE work_id=?', wid).length, revsBeforeDup); assert.equal(opCount(), before + 1)
    // 撤销恢复原文
    const undone = f.works.undoOperation(op.id); assert.equal(undone.conflicts.length, 0)
    snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, original)
    // 发送后、确认前作者手改：旧选区确认必须失败并留下错误回执，不覆盖手改
    const cur0 = snap.chapters[0].paragraphs[0]; const sel2 = { paragraphId: pid, start: 0, end: '雨落在旧站台上。'.length, text: '雨落在旧站台上。', expectedVersion: cur0.version }
    queue.push({ toolCalls: [{ id: 'call_sel_replace_stale', name: 'storyos_replace_selection', arguments: JSON.stringify({ replacement: '旧选区不该写入。', rationale: '只换选中句' }) }] })
    const sent2 = f.agent.sendChat({ workId: wid, currentParagraphId: pid, text: '把选中的第一句换掉。', selection: sel2, clientMessageId: 'op_r49_chat_replace_stale' })
    const r2 = await waitRun(f.agent, sent2.runId); const tc2 = r2.toolCalls[0]
    assert.equal(tc2.result.status, 'awaiting_author'); assert.ok(tc2.result.actionId); assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, original)
    const manual = '作者在确认前亲手改了这一句，原文已经不同。'; f.works.saveParagraph(wid, pid, manual)
    await assert.rejects(() => f.agent.confirmAuthorAction(tc2.result.actionId), (e: any) => e && (e.code === 'STALE' || /选区|版本|变化|过期/.test(String(e.message || e))))
    assert.equal(f.agent.getAuthorAction(tc2.result.actionId).status, 'failed')
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, manual, '旧选区失效后确认失败不得覆盖作者手改')
    const afterFail = f.agent.getRun(sent2.runId); assert.equal(afterFail.toolCalls[0].isError, true, '失败确认必须留下 is_error 回执')
    assert.ok(/STALE|选区|版本|变化|过期/.test(JSON.stringify(afterFail.toolCalls[0].result.error || afterFail.toolCalls[0].result)))
  } finally { f.cleanup() }
})

test('R49回归·回执：缺失工具明确报错不谎称完成，已发生的模型调用用量不漏记且不写正式稿', async () => {
  const usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18 }
  const f = freshAgent((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_chat') return { toolCalls: [{ id: 'call_missing_tool', name: 'storyos_not_a_real_tool', arguments: '{}' }], usage }
    if (p === 'storyos_chat_tool_round') return { text: '没有执行任何写入。', usage }
    return { text: '', usage }
  })
  try {
    const w = f.works.createWork({ title: '工具失败回执回归' }); const original = '原稿只写这一句。'; f.works.saveParagraph(w.workId, w.paragraphId, original)
    const opsBefore = f.store.all('SELECT id FROM operations WHERE work_id=?', w.workId).length
    const s = f.agent.sendChat({ workId: w.workId, currentParagraphId: w.paragraphId, text: '调用一个不存在的工具改稿。' }); const r = await waitRun(f.agent, s.runId)
    assert.equal(r.toolCalls[0].name, 'storyos_not_a_real_tool'); assert.equal(r.toolCalls[0].isError, true, '缺失工具必须留下错误回执')
    assert.match(JSON.stringify(r.toolCalls[0].result.error || r.toolCalls[0].result), /未提供|不存在|不支持/)
    assert.equal(r.meta.outcome?.wrote, false, '失败工具不产生写入回执'); assert.equal(r.meta.outcome?.failures, 1)
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, original); assert.equal(f.store.all('SELECT id FROM operations WHERE work_id=?', w.workId).length, opsBefore)
    assert.equal(f.store.all('SELECT id FROM batches').length, 0); assert.equal(f.store.all('SELECT id FROM preferences').length, 0)
    // 实际模型调用数与真实记账一致：至少一次调用，其 usage 已进入运行累计，不因工具失败而记零
    assert.ok(f.llm.calls.length >= 1); assert.equal(r.llmCalls.length, f.llm.calls.length)
    assert.ok(Number(r.tokens.totalTokens) >= 18, '失败分支的真实调用用量必须入账'); assert.ok(Number(r.tokens.outputTokens) >= 7)
  } finally { f.cleanup() }
})

test('R49回归·用量与预算：候选失败仍结算每次真实调用用量；预算到限后不再额外调用也不冒充成稿', async () => {
  // 失败分支：两次真实调用都只交私有草稿（未成稿），候选失败但两次用量均入账
  const usage = { inputTokens: 5, outputTokens: 10, totalTokens: 15 }
  let called = 0
  const f = freshExplore((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_candidate_agent') { called++; return { text: '', toolCalls: [{ id: 'checkpoint_' + called, name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: '只属于自己的草稿正文。' }) }], usage } }
    return { text: '', usage }
  }, { maxModelCallsPerCandidate: 2 })
  try {
    const created = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '写一版新段，只形成候选。' })
    const b = await f.explore.waitForBatch(created.batch.id, 12000); const c = b.candidates[0]
    assert.notEqual(c.status, 'done'); assert.equal(c.status, 'failed'); assert.equal(called, 2, '最多两次真实模型调用，失败即停')
    assert.equal(f.llm.calls.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, 2)
    const rows = f.store.all("SELECT usage_json,status FROM llm_calls WHERE candidate_id=? ORDER BY seq", c.id)
    assert.equal(rows.length, called, '真实调用次数与逐次落库一致'); assert.ok(rows.every((r: any) => r.status !== 'ok' || true))
    const actualTotal = rows.reduce((n: number, r: any) => n + (Number(JSON.parse(r.usage_json || '{}').totalTokens) || 0), 0)
    assert.equal(actualTotal, 30, '两次调用各15 token 均已落库')
    assert.equal(Number(c.usage.totalTokens), actualTotal, '失败候选的汇总用量等于真实调用之和，不冒充免费')
    assert.ok(String(c.draft || '').includes('只属于自己的草稿正文。'), '失败前已有草稿仍保留可读')
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。', '失败候选不写正式稿')
    assert.equal(f.store.all('SELECT id FROM batches WHERE work_id=? AND status=?', f.w.workId, 'done').length, 0)
  } finally { f.cleanup() }
  // 预算到限：单次预算下模型首轮只交草稿，系统不得偷偷发第二次调用；如实失败并结算已发生的一次用量
  let budgetCalls = 0; const budgetUsage = { inputTokens: 9, outputTokens: 12, totalTokens: 21 }
  const f2 = freshExplore((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_candidate_agent') { budgetCalls++; return { text: '', toolCalls: [{ id: 'budget_checkpoint_' + budgetCalls, name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: '预算内唯一一次调用留下的草稿。' }) }], usage: budgetUsage } }
    return { text: '', usage: budgetUsage }
  }, { maxModelCallsPerCandidate: 1 })
  try {
    const created = f2.explore.createBatch({ workId: f2.w.workId, scope: 'direction', versions: 1, instruction: '只试一次，不写正式正文。' })
    const b = await f2.explore.waitForBatch(created.batch.id, 12000); const c = b.candidates[0]
    assert.equal(c.status, 'failed'); assert.equal(budgetCalls, 1, '预算1次时仅发生一次真实候选调用')
    await new Promise(r => setTimeout(r, 80)); assert.equal(budgetCalls, 1, '失败收尾后不得再补发隐藏调用')
    assert.equal(f2.llm.calls.filter((x: any) => x.purpose === 'storyos_candidate_agent').length, 1)
    assert.equal(Number(c.usage.totalTokens), 21, '已发生的一次真实用量仍结算')
    assert.equal(f2.store.all('SELECT id FROM llm_calls WHERE candidate_id=?', c.id).length, 1)
    assert.equal(f2.works.getSnapshot(f2.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。', '预算到限不写正文也不冒充成稿')
  } finally { f2.cleanup() }
})
