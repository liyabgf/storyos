import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService, StoryError } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

function fresh(llm: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-ex-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm, { maxConcurrentCandidates: 3, candidateCallTimeoutMs: 3000, ...config })
  return { dir, store, works, world, library, explore, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}
function setupText(f: any, text = '原稿第一句。原稿第二句。') { const w = f.works.createWork({ title: '合成测试书' }); f.works.saveParagraph(w.workId, w.paragraphId, text); return { workId: w.workId, chapterId: w.chapterId, paragraphId: w.paragraphId } }

test('T08 多版隔离预检与独立上下文：两版各有提纲/草稿/复读/修订，互不可见，候选不污染正文', async () => {
  const llm = candidateFake(); const f = fresh(llm); try {
    const w = setupText(f)
    const r = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: '把这一段改得克制一些，保留雨夜站台。' })
    assert.equal(r.deduped, false)
    const b = await f.explore.waitForBatch(r.batch.id)
    assert.equal(b.status, 'done'); assert.equal(b.candidates.length, 2)
    for (const c of b.candidates) { assert.equal(c.status, 'done'); assert.equal(c.delivery?.state, 'delivered'); assert.ok(c.draft.includes('第' + c.idx + '版定稿')); assert.ok(c.finalText.includes('第' + c.idx + '版定稿')); assert.ok(c.usage.totalTokens >= 30, '真实一次自主写稿用量如实入账，不再要求固定阶段累计') }
    assert.notEqual(b.candidates[0].finalText, b.candidates[1].finalText)
    // 每版的请求各自独立，不出现另一版文字或父对话秘密
    for (const c of b.candidates) {
      const trace = f.explore.candidateView(c.id, { includeTrace: true }); assert.equal(trace.llmCalls.length, 1, '首选单段正常路径真实只调用一次，没有为旧阶段重复请求'); assert.equal(trace.llmCalls[0].purpose, 'candidate_agent')
      assert.equal(trace.attempts.length, 1); assert.equal(trace.attempts[0].status, 'done')
      const other = c.idx === 1 ? 2 : 1
      const allText = trace.llmCalls.map((l: any) => JSON.stringify(l.request)).join('\n')
      assert.ok(!allText.includes('第' + other + '版'), '候选 ' + c.idx + ' 的请求不能带其他版本文字')
      assert.ok(trace.llmCalls.every((l: any) => (l.request.tools || []).every((t: any) => ['storyos_find_text', 'storyos_read_paragraph', 'storyos_read_chapter', 'storyos_world_lookup', 'storyos_materials_search', 'storyos_read_material', 'storyos_get_work_overview', 'storyos_trace_causal_chain', 'storyos_query_dimensions', 'storyos_query_methods', 'storyos_candidate_checkpoint'].includes(t.name))))
    }
    // 正式正文未改
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。')
  } finally { f.done() }
})

test('T04/T05/T10 整段采用、撤销只回退采纳保留手改、重复操作只写一次', async () => {
  const llm = candidateFake(); const f = fresh(llm); try {
    const w = setupText(f)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 1, instruction: '改写' }); const b = await f.explore.waitForBatch(batch.id); const c = b.candidates[0]
    const res = f.explore.adoptCandidate(c.id, { mode: 'full', opId: 'op_adopt_once' })
    assert.equal(res.adopted.length, 1); assert.equal(res.conflicts.length, 0); assert.equal(res.deduped, undefined)
    let snap = f.works.getSnapshot(w.workId); assert.ok(snap.chapters[0].paragraphs[0].text.includes('第1版定稿')); assert.equal(snap.chapters[0].paragraphs[0].version, 3)
    assert.equal(f.explore.candidateView(c.id).status, 'adopted'); assert.equal(f.explore.candidateView(c.id).adopted.length, 1)
    const again = f.explore.adoptCandidate(c.id, { mode: 'full', opId: 'op_adopt_once' }); assert.equal(again.idempotent, true); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, 3)
    // 采纳后新增无关段落，撤销旧采纳不应影响它
    const extra = f.works.addParagraph(w.workId, w.chapterId, { text: '采纳之后作者自己加的一段。' })
    const undo = f.works.undoOperation(res.opId)
    assert.equal(undo.conflicts.length, 0)
    snap = f.works.getSnapshot(w.workId); assert.equal(snap.chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。'); assert.equal(snap.chapters[0].paragraphs.find((p: any) => p.id === extra.paragraphId).text, '采纳之后作者自己加的一段。')
    assert.equal(f.explore.candidateView(c.id).status, 'done'); assert.equal(f.explore.candidateView(c.id).adopted.length, 0)
    const redo = f.works.redoOperation(res.opId); assert.equal(redo.conflicts.length, 0); assert.ok(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text.includes('第1版定稿'))
  } finally { f.done() }
})

test('T10 只采用候选最后一句：正文只换该句，第一句与手写无关段保留，可撤销', async () => {
  const llm = candidateFake(); const f = fresh(llm); try {
    const w = setupText(f)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: '改写' }); const b = await f.explore.waitForBatch(batch.id); const second = b.candidates[1]
    const res = f.explore.adoptCandidate(second.id, { mode: 'sentence', candidateText: '第二句更凝练。' })
    assert.equal(res.adopted.length, 1); assert.equal(res.adopted[0].replacedText, '原稿第二句。'); assert.equal(res.adopted[0].candidateText, '第二句更凝练。')
    let text = f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text; assert.equal(text, '原稿第一句。第二句更凝练。'); assert.ok(!text.includes('第2版定稿第一句'))
    assert.equal(f.explore.candidateView(second.id).status, 'partially_adopted')
    // 作者又手改第一句，然后撤销旧采纳，保留第一句手改
    const cur = f.works.getSnapshot(w.workId).chapters[0].paragraphs[0]; f.works.saveParagraph(w.workId, cur.id, '作者手改第一句。第二句更凝练。')
    f.works.undoOperation(res.opId)
    text = f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text; assert.equal(text, '作者手改第一句。原稿第二句。')
    assert.equal(f.explore.candidateView(second.id).status, 'done')
  } finally { f.done() }
})

test('T05 手改后整段采用不静默覆盖：严格给差异，非重叠可合并，重叠只列冲突，覆盖需明确', async () => {
  const base = '第一句不变。第二句原样。'
  const llm = new FakeLlm((input: any) => { const p = String(input.purpose || ''); if (p === 'storyos_candidate_agent') { const ids = [...JSON.stringify(input.messages).matchAll(/TARGET (p_[a-z0-9]+)（版本/g)].map(m => m[1]); return JSON.stringify({ paragraphs: ids.map(id => ({ targetId: id, text: '第一句不变。第二句被候选改写。' })), note: '直接成稿' }) } return '' })
  const f = fresh(llm); try {
    const w = setupText(f, base)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 1, instruction: '只改第二句' }); const b = await f.explore.waitForBatch(batch.id); const cid = b.candidates[0].id
    f.works.saveParagraph(w.workId, w.paragraphId, '第一句经过手改。第二句原样。')
    let err: any = null; try { f.explore.adoptCandidate(cid, { mode: 'full' }) } catch (e) { err = e }
    assert.ok(err && err.code === 'ADOPT_CONFLICT' && err.status === 409); assert.equal(err.details.conflicts[0].code, 'STALE'); assert.equal(err.details.conflicts[0].baseText, base); assert.equal(err.details.conflicts[0].currentText, '第一句经过手改。第二句原样。'); assert.ok(err.details.conflicts[0].mergePreview.ok === true)
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一句经过手改。第二句原样。')
    const merged = f.explore.adoptCandidate(cid, { mode: 'full', mergeMode: 'merge' }); assert.equal(merged.conflicts.length, 0); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一句经过手改。第二句被候选改写。')
    f.works.undoOperation(merged.opId); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一句经过手改。第二句原样。')
    // 重叠冲突：作者改动同一句
    f.works.saveParagraph(w.workId, w.paragraphId, '第一句不变。作者手改了第二句。')
    err = null; try { f.explore.adoptCandidate(cid, { mode: 'full', mergeMode: 'merge' }) } catch (e) { err = e }
    assert.equal(err.code, 'ADOPT_CONFLICT'); assert.equal(err.details.conflicts[0].code, 'CONFLICT'); assert.ok(err.details.conflicts[0].conflicts.length > 0)
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一句不变。作者手改了第二句。')
    const forced = f.explore.adoptCandidate(cid, { mode: 'full', mergeMode: 'force' }); assert.equal(forced.conflicts.length, 0); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一句不变。第二句被候选改写。')
  } finally { f.done() }
})

test('T05 一处锁定只阻断该处，其他候选段落仍写入并可撤销', async () => {
  const llm = candidateFake(); const f = fresh(llm); try {
    const w = setupText(f, '第一段原句。'); const ch = w.chapterId; const p2 = f.works.addParagraph(w.workId, ch, { text: '第二段原句。' })
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'chapter', mode: 'rewrite', versions: 1, instruction: '重写整章' }); const b = await f.explore.waitForBatch(batch.id); const c = b.candidates[0]; assert.equal(c.status, 'done')
    f.works.setParagraphLock(w.workId, w.paragraphId, true)
    const res = f.explore.adoptCandidate(c.id, { mode: 'full' })
    assert.equal(res.adopted.length, 1); assert.equal(res.adopted[0].paragraphId, p2.paragraphId); assert.equal(res.conflicts.length, 1); assert.equal(res.conflicts[0].code, 'LOCKED'); assert.equal(res.conflicts[0].paragraphId, w.paragraphId)
    let paras = f.works.getSnapshot(w.workId).chapters[0].paragraphs; assert.equal(paras.find((p: any) => p.id === w.paragraphId).text, '第一段原句。'); assert.ok(paras.find((p: any) => p.id === p2.paragraphId).text.includes('第1版定稿'))
    assert.equal(f.explore.candidateView(c.id).status, 'partially_adopted')
    f.works.undoOperation(res.opId); paras = f.works.getSnapshot(w.workId).chapters[0].paragraphs; assert.equal(paras.find((p: any) => p.id === p2.paragraphId).text, '第二段原句。')
    // 两段都被锁定时整次采用被阻断，不产生修订
    f.works.setParagraphLock(w.workId, p2.paragraphId, true)
    const before = f.works.getSnapshot(w.workId).headRevision.number; let err: any = null; try { f.explore.adoptCandidate(c.id, { mode: 'full' }) } catch (e) { err = e }
    assert.equal(err.code, 'LOCKED'); assert.equal(f.works.getSnapshot(w.workId).headRevision.number, before); assert.equal(f.explore.candidateView(c.id).status, 'done')
  } finally { f.done() }
})

test('T08 方向探索产生独立新增段候选，采用时只追加到正文且可撤销', async () => {
  const llm = candidateFake(); const f = fresh(llm); try {
    const w = setupText(f)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '写两种不同的雨夜氛围片段，只探索' }); const b = await f.explore.waitForBatch(batch.id); const c = b.candidates[0]
    assert.ok(c.finalText.includes('第1版定稿新增第一段')); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs.length, 1)
    const res = f.explore.adoptCandidate(c.id, { mode: 'full' }); assert.equal(res.adopted.length, 2); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs.length, 3)
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[2].text, '新增第二段。')
    f.works.undoOperation(res.opId); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs.length, 1)
  } finally { f.done() }
})

test('T09 一版取消一版完成；只重试失败版，不重发已完成版；预算到限保留已有成果', async () => {
  const llm = new FakeLlm((input: any, idx: number, self: FakeLlm) => {
    const p = String(input.purpose || ''); const all = JSON.stringify(input.messages); const seat = Number((/候选席位 (\d+)\//.exec(all) || [])[1] || 1)
    if (p === 'storyos_candidate_agent') {
      // 第二版首次真实请求挂起等作者取消；取消释放后它不交出成稿，重试时才独立交付。
      if (seat === 2 && !(self as any).cancelledOnce) return { hang: true }
      const ids = [...all.matchAll(/TARGET (p_[a-z0-9]+)（版本/g)].map(m => m[1]); return JSON.stringify({ paragraphs: ids.length ? ids.map((id: string) => ({ targetId: id, text: '第' + seat + '版成稿。' })) : [{ targetId: null, text: '第' + seat + '版成稿。' }], note: '独立成稿' })
    }
    return ''
  })
  // 取消路径：Fake hang 监听 abort；取消后下一轮重试应成功
  const origComplete = llm.complete.bind(llm); llm.complete = async (input: any) => { try { return await origComplete(input) } catch (e: any) { if (input.purpose === 'storyos_candidate_agent' && /候选席位 2\//.test(JSON.stringify(input.messages))) { (llm as any).cancelledOnce = true } throw e } }
  const f = fresh(llm, { maxConcurrentCandidates: 1 }); try {
    const w = setupText(f)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 3, instruction: '写三版' })
    await waitUntil(() => f.store.one("SELECT COUNT(*) n FROM llm_calls l JOIN candidates c ON c.id=l.candidate_id WHERE c.batch_id=? AND c.idx=2 AND l.purpose='candidate_agent'", batch.id)?.n > 0)
    f.explore.cancelCandidate(f.store.one('SELECT id FROM candidates WHERE batch_id=? AND idx=2', batch.id).id, '作者取消第二版')
    const b = await f.explore.waitForBatch(batch.id)
    assert.equal(b.status, 'partial'); const c2 = b.candidates.find((c: any) => c.idx === 2); assert.equal(c2.status, 'cancelled'); assert.ok(b.candidates.find((c: any) => c.idx === 1).status === 'done'); assert.ok(b.candidates.find((c: any) => c.idx === 3).status === 'done')
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。')
    const runsBefore = f.store.all('SELECT id,status FROM runs WHERE candidate_id IN (?,?) ORDER BY created_at', b.candidates[0].id, b.candidates[2].id).map((r: any) => r.id + r.status)
    const retried = f.explore.retryCandidate(c2.id); assert.equal(retried.attempt, 2)
    const b2 = await f.explore.waitForBatch(batch.id); assert.equal(b2.status, 'done'); const c2b = b2.candidates.find((c: any) => c.idx === 2); assert.equal(c2b.status, 'done'); assert.equal(c2b.attempt, 2)
    assert.deepEqual(f.store.all('SELECT id,status FROM runs WHERE candidate_id IN (?,?) ORDER BY created_at', b.candidates[0].id, b.candidates[2].id).map((r: any) => r.id + r.status), runsBefore)
    assert.throws(() => f.explore.retryCandidate(b.candidates[0].id), (e: any) => e.code === 'NOT_RETRYABLE')
    // 到限保护：只允许 2 次调用；模型把两次都花在私有草稿纸上、最后一轮仍不交稿，必须失败且已留下的草稿仍保留
    let budgetCalls = 0
    const llmBudget = new FakeLlm((input: any) => { budgetCalls++; const p = String(input.purpose || ''); if (p === 'storyos_candidate_agent') return { text: '', toolCalls: [{ id: 'budget_checkpoint_' + budgetCalls, name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: '草稿正文。' }) }] }; return '' })
    const f2 = fresh(llmBudget, { maxModelCallsPerCandidate: 2 }); try { const w2 = setupText(f2); const r = f2.explore.createBatch({ workId: w2.workId, scope: 'direction', versions: 1, instruction: '探索' }); const rb = await f2.explore.waitForBatch(r.batch.id); const c = rb.candidates[0]; assert.equal(c.status, 'failed'); assert.ok(/最后一次|成稿/.test(c.error)); assert.equal(c.draft, '草稿正文。'); assert.equal(c.usage.totalTokens, 60, '两次真实调用都结算，不因失败漏账'); assert.equal(budgetCalls, 2) } finally { f2.done() }
  } finally { f.done() }
})

test('T09 单版超时只失败该版；进程中断后对账为 unknown 且不自动重发', async () => {
  let hangOnce = true
  const llm = new FakeLlm((input: any) => { const p = String(input.purpose || ''); if (p === 'storyos_candidate_agent') { if (hangOnce) { hangOnce = false; return { hang: true } } const seat = Number((/候选席位 (\d+)\//.exec(JSON.stringify(input.messages)) || [])[1] || 1); return JSON.stringify({ paragraphs: [{ targetId: null, text: seat === 1 ? '最终稿恢复。' : '最终稿。' }], note: '直接成稿' }) } return '' })
  const f = fresh(llm, { candidateCallTimeoutMs: 90, maxConcurrentCandidates: 1 }); try {
    const w = setupText(f)
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'direction', versions: 2, instruction: '探索' })
    await waitUntil(() => { const c = f.store.one('SELECT status,error_code FROM candidates WHERE batch_id=? AND idx=1', batch.id); return c?.status === 'failed' || c?.status === 'done' }); const c1 = f.store.one('SELECT * FROM candidates WHERE batch_id=? AND idx=1', batch.id); assert.equal(c1.status, 'failed'); assert.equal(c1.error_code, 'TIMEOUT'); assert.equal(c1.final_text, null); assert.ok(!c1.draft, '该路径在模型输出任何文字前超时，不虚报残稿'); assert.equal(c1.phase, 'working')
    const b = await f.explore.waitForBatch(batch.id); assert.equal(b.status, 'partial'); assert.equal(b.candidates[1].status, 'done'); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs.length, 1)
    const r = f.explore.retryCandidate(c1.id); const b2 = await f.explore.waitForBatch(batch.id); assert.equal(b2.candidates[0].status, 'done'); assert.equal(b2.candidates[0].attempt, 2); assert.equal(r.attempt, 2); assert.equal(llm.calls.filter(c => c.input.purpose === 'storyos_candidate_agent').length, 3, '实际调用：第1版超时 + 第2版成稿 + 仅重试第1版一次')
  } finally { f.done() }
  // 中断对账：模拟另一条候选仍 running
  const hang = new FakeLlm((input: any) => { const p = String(input.purpose || ''); if (p === 'storyos_candidate_agent') return { hang: true }; return '' })
  const f2 = fresh(hang); try { const w = setupText(f2); const { batch } = f2.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 1, instruction: '改写' }); await waitUntil(() => f2.store.one('SELECT status FROM candidates WHERE batch_id=?', batch.id)?.status === 'running'); const callsBefore = hang.calls.length; const rec = f2.explore.reconcileInterrupted(); assert.equal(rec.candidates, 1); await new Promise(r => setTimeout(r, 60)); const c = f2.store.one('SELECT * FROM candidates WHERE batch_id=?', batch.id); assert.equal(c.status, 'unknown'); assert.equal(c.error_code, 'INTERRUPTED'); assert.equal(hang.calls.length, callsBefore, '对账不得自动重发'); assert.throws(() => f2.explore.adoptCandidate(c.id), (e: any) => e.code === 'CANDIDATE_NOT_READY' || e.code === 'CANDIDATE_NOT_FOUND' || /这一版没有可采用/.test(String(e.message||e))) } finally { f2.done() }
})