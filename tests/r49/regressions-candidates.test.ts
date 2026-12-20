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

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(fn: () => boolean | Promise<boolean>, timeout = 6000): Promise<void> {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await fn()) return; await sleep(10) }
  throw new Error('WAIT_TIMEOUT')
}
async function waitRun(agent: any, runId: string): Promise<any> {
  await until(() => ['done', 'failed', 'cancelled', 'unknown', 'partial', 'incomplete'].includes(agent.getRun(runId)?.status), 8000)
  return agent.getRun(runId)
}
function fresh(handler: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-cand-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new FakeLlm(handler); const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 3, candidateCallTimeoutMs: 6000, ...config })
  const w = works.createWork({ title: 'R49候选基础回归' }); works.saveParagraph(w.workId, w.paragraphId, '原稿第一句。原稿第二句。')
  return { dir, store, works, world, library, llm, explore, w, cleanup() { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}

test('R49回归·候选：三版请求互斥上下文、取消只停该版、旧版本可读、采用幂等且非采用时正文不变', async () => {
  const f = fresh((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_candidate_agent') {
      const flat = JSON.stringify(input.messages || [])
      const seat = Number(/候选席位 (\d+)\/(\d+)/.exec(flat)?.[1] || 0)
      if (seat === 2) return { hang: true }
      const target = /TARGET (p_[a-z0-9]+)/.exec(flat)?.[1] || null
      const text = seat === 1 ? '方向甲成稿：她克制地听。' : '方向丙成稿：灯沿微凉。'
      return { text: JSON.stringify({ paragraphs: [{ targetId: target, text }], note: '第' + seat + '版独立成稿', keepReason: '' }), usage: { inputTokens: 10 + seat, outputTokens: 20 + seat, totalTokens: 30 + 2 * seat } }
    }
    return '默认'
  })
  try {
    const wid = f.w.workId; const original = '原稿第一句。原稿第二句。'
    const dirA = '方向甲 ONLY_ALPHA：克制，只写倾听。'; const dirB = '方向乙 ONLY_BETA：停顿，只写沉默。'; const dirC = '方向丙 ONLY_GAMMA：触觉，只写灯沿微凉。'
    const created = f.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 3, instruction: '共同边界：只改写这一段，不改正文，不解释人物动机。', directions: [dirA, dirB, dirC] })
    // 等第二版真实在途调用出现后只取消它
    await until(() => f.store.one("SELECT COUNT(*) n FROM llm_calls l JOIN candidates c ON c.id=l.candidate_id WHERE c.batch_id=? AND c.idx=2 AND l.purpose='candidate_agent'", created.batch.id).n > 0)
    const c2id = f.store.one('SELECT id FROM candidates WHERE batch_id=? AND idx=2', created.batch.id).id
    f.explore.cancelCandidate(c2id, '作者取消第二版')
    const batch = await f.explore.waitForBatch(created.batch.id, 10000)
    assert.equal(batch.status, 'partial')
    const [c1, c2, c3] = batch.candidates
    assert.equal(c1.status, 'done'); assert.equal(c2.status, 'cancelled'); assert.equal(c3.status, 'done')
    // 取消只停该版：其他两版真实成稿，取消的那版不自动重试
    assert.equal(c1.idx, 1); assert.equal(c2.idx, 2); assert.equal(c3.idx, 3)
    assert.match(c1.finalText, /方向甲成稿/); assert.match(c3.finalText, /方向丙成稿/); assert.equal(c2.finalText, null)
    const candidateCalls = f.llm.calls.filter((c: any) => c.purpose === 'storyos_candidate_agent')
    assert.equal(candidateCalls.length, 3, '两版完成各一次 + 取消版在途一次；取消后不补发')
    assert.equal(candidateCalls.filter((c: any) => /候选席位 2\//.test(JSON.stringify(c.input.messages))).length, 1)
    // 每版请求只含共同边界+自己的方向与席位，不含兄弟方向；正式正文未动
    for (const c of [c1, c3]) {
      const trace = f.explore.candidateView(c.id, { includeTrace: true })
      assert.equal(trace.status, 'done'); assert.equal(trace.finalText, c.finalText); assert.equal(trace.llmCalls.length, 1)
      assert.equal(trace.llmCalls[0].purpose, 'candidate_agent')
      const req = JSON.stringify(trace.llmCalls[0].request)
      assert.ok(req.includes('候选席位 ' + c.idx + '/3'))
      const own = c.idx === 1 ? dirA : dirC; const others = c.idx === 1 ? [dirB, dirC] : [dirA, dirB]
      assert.ok(req.includes(own), '本版实际请求应含自己的方向')
      for (const other of others) assert.ok(!req.includes(other), '不得混入其他版本方向：' + other)
      assert.ok(!req.includes('方向甲成稿') && !req.includes('方向丙成稿'), '请求不得混入兄弟成稿')
    }
    assert.equal(f.explore.candidateView(c2id).status, 'cancelled')
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, original, '候选成稿/取消均不改正式正文')
    // 采用第三版（直接服务层）：旧版本仍可读；重复同一操作号只写一次
    const adopted = f.explore.adoptCandidate(c3.id, { mode: 'full', opId: 'op_r49_adopt_once' })
    assert.equal(adopted.adopted.length, 1); assert.equal(adopted.conflicts.length, 0)
    let snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, c3.finalText); const vAfterAdopt = snap.chapters[0].paragraphs[0].version
    assert.equal(f.explore.candidateView(c3.id).status, 'adopted'); assert.equal(f.explore.candidateView(c1.id).status, 'done')
    assert.equal(f.explore.candidateView(c1.id).finalText, c1.finalText, '未采用的旧版本仍可读回原文')
    const again = f.explore.adoptCandidate(c3.id, { mode: 'full', opId: 'op_r49_adopt_once' }); assert.equal(again.idempotent, true)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].version, vAfterAdopt, '重复采用不双写')
  } finally { f.cleanup() }
})

test('R49回归·候选：作者确认前正文保持原样、确认后只写一次；拒绝待确认采用零副作用；旧版本始终可读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-cand-confirm-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const explore = new ExploreService({ works, world, library }, candidateFake() as any, { maxConcurrentCandidates: 2, candidateCallTimeoutMs: 6000 })
  try {
    const w = works.createWork({ title: '候选采用确认回归' }); const wid = w.workId; const original = '原稿第一句。原稿第二句。'; works.saveParagraph(wid, w.paragraphId, original)
    const { batch } = explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: '两版各自独立改写这一段。' })
    const done = await explore.waitForBatch(batch.id, 8000); assert.equal(done.status, 'done'); const [c1, c2] = done.candidates
    assert.equal(c1.status, 'done'); assert.equal(c2.status, 'done'); assert.notEqual(c1.finalText, c2.finalText); assert.ok(c2.finalText.includes('第2版定稿'))
    let next: any = { candidateId: c2.id, mode: 'full' }
    const llm = new FakeLlm((input: any) => {
      if (String(input.purpose || '') === 'storyos_chat' && next) { const args = next; next = null; return { toolCalls: [{ id: 'call_adopt_confirm_' + Math.random().toString(36).slice(2, 6), name: 'storyos_adopt_candidate', arguments: JSON.stringify(args) }] } }
      return { text: '好的。' }
    })
    const agent = new AgentService({ works, world, library }, llm as any, explore, { maxChatToolRounds: 4 })
    const sendAdopt = async (body: any) => { const sent = agent.sendChat(body); return await waitRun(agent, sent.runId) }
    const r1 = await sendAdopt({ workId: wid, currentParagraphId: w.paragraphId, text: '把第二版正式采用进正文。' })
    const tc1 = r1.toolCalls[0]; assert.equal(tc1.name, 'storyos_adopt_candidate'); assert.equal(tc1.isError, false)
    assert.equal(tc1.result.status, 'awaiting_author'); assert.ok(tc1.result.actionId)
    // 未确认：正文、版本与候选状态都不变，只多了一条待确认建议
    assert.equal(works.getSnapshot(wid).chapters[0].paragraphs[0].text, original)
    assert.equal(explore.candidateView(c2.id).status, 'done'); assert.equal(explore.candidateView(c1.id).finalText, c1.finalText)
    assert.equal(agent.listAuthorActions(wid, 'pending').length, 1)
    // 作者确认：只执行这一次，真实写入并保留可撤销回执
    const confirmed = await agent.confirmAuthorAction(tc1.result.actionId); assert.equal(confirmed.action.status, 'executed')
    let snap = works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, c2.finalText); const vAfter = snap.chapters[0].paragraphs[0].version
    assert.equal(explore.candidateView(c2.id).status, 'adopted'); assert.equal(explore.candidateView(c1.id).status, 'done'); assert.equal(explore.candidateView(c1.id).finalText, c1.finalText, '采用另一版后较早版本仍可读回')
    const opsAfter = store.all('SELECT id FROM operations WHERE work_id=?', wid).length
    await agent.confirmAuthorAction(tc1.result.actionId)
    assert.equal(works.getSnapshot(wid).chapters[0].paragraphs[0].version, vAfter, '重复确认同一建议不双写')
    assert.equal(store.all('SELECT id FROM operations WHERE work_id=?', wid).length, opsAfter)
    // 再提出采用第一版的建议，作者拒绝：正文仍是已确认的第二版，第一版候选未被采用
    next = { candidateId: c1.id, mode: 'full' }
    const r2 = await sendAdopt({ conversationId: r1.conversationId, workId: wid, currentParagraphId: w.paragraphId, text: '那第一版也试试？先给我确认。' })
    const tc2 = r2.toolCalls[0]; assert.equal(tc2.name, 'storyos_adopt_candidate'); assert.equal(tc2.result.status, 'awaiting_author'); assert.ok(tc2.result.actionId)
    const rejected = agent.rejectAuthorAction(tc2.result.actionId); assert.equal(rejected.action.status, 'rejected')
    assert.equal(works.getSnapshot(wid).chapters[0].paragraphs[0].text, c2.finalText, '拒绝的建议零副作用')
    assert.equal(explore.candidateView(c1.id).status, 'done'); assert.equal(explore.candidateView(c1.id).finalText, c1.finalText)
  } finally { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})
