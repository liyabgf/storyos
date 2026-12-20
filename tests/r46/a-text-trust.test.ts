import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { makeR43Harness } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

test('R46-A1 草稿撤销回原文：带令牌清除自己的草稿，重开后不复活、不产生新修订', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r46-a1-'))
  try {
    let store = new StoryStore({ dataDir: dir }); let works = new WorkService(store)
    const w = works.createWork({ title: '草稿回退合成书' }); const original = '屋外雨停了。她把信放回抽屉。'; const appended = original + '她把门推开。'
    const saved = works.saveParagraph(w.workId, w.paragraphId, original, { expectedVersion: 1 }); const revsBefore = works.listRevisions(w.workId).length
    const d = works.saveEditorDraft(w.workId, w.paragraphId, { text: appended, baseVersion: saved.version, baseText: original, draftToken: 'draft_window_a_1' })
    assert.equal(d.saved, true); assert.equal(d.cleared, false); assert.equal(d.draftToken, 'draft_window_a_1'); assert.equal(works.listEditorDrafts(w.workId).length, 1)
    const reverted = works.saveEditorDraft(w.workId, w.paragraphId, { text: original, baseVersion: saved.version, baseText: original, expectedDraftToken: 'draft_window_a_1' })
    assert.equal(reverted.cleared, true); assert.equal(works.listEditorDrafts(w.workId).length, 0)
    store.close(); store = new StoryStore({ dataDir: dir }); works = new WorkService(store)
    const snap = works.getSnapshot(w.workId); assert.equal(snap.chapters[0].paragraphs[0].text, original); assert.equal(snap.chapters[0].paragraphs[0].version, saved.version); assert.equal(snap.drafts.length, 0); assert.equal(works.listRevisions(w.workId).length, revsBefore)
    store.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('R46-A1 并发草稿：另一窗口的新草稿不被旧令牌/旧回执清除；无令牌的旧调用仍能明确回退', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r46-a1b-')); try {
    const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const w = works.createWork({ title: '双窗草稿合成书' }); const original = '原文还在。'
    const saved = works.saveParagraph(w.workId, w.paragraphId, original, { expectedVersion: 1 })
    works.saveEditorDraft(w.workId, w.paragraphId, { text: '窗口甲临时句。', baseVersion: saved.version, baseText: original, draftToken: 'tok_a' })
    works.saveEditorDraft(w.workId, w.paragraphId, { text: '窗口乙后来写的新草稿。', baseVersion: saved.version, baseText: original, draftToken: 'tok_b' })
    const oldReceipt = works.saveEditorDraft(w.workId, w.paragraphId, { text: original, baseVersion: saved.version, baseText: original, expectedDraftToken: 'tok_a' })
    assert.equal(oldReceipt.cleared, false); assert.equal(oldReceipt.keptNewer, true); let ds = works.listEditorDrafts(w.workId); assert.equal(ds.length, 1); assert.equal(ds[0].text, '窗口乙后来写的新草稿。'); assert.equal(ds[0].draftToken, 'tok_b')
    // 旧版/无令牌调用者明确说“我已回到正式原文”：清除本段草稿；服务直接保存成功时也只按正文内容清除。
    const legacy = works.saveEditorDraft(w.workId, w.paragraphId, { text: original }); assert.equal(legacy.cleared, true); assert.equal(works.listEditorDrafts(w.workId).length, 0)
    works.saveEditorDraft(w.workId, w.paragraphId, { text: '窗口乙未提交。', baseVersion: saved.version, baseText: original, draftToken: 'tok_c' }); works.saveEditorDraft(w.workId, w.paragraphId, { text: original }); assert.equal(works.listEditorDrafts(w.workId).length, 0)
    store.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

async function withCandidate(original: string, candidateText: string, fn: (ctx: any) => Promise<void> | void) {
  let target = ''; const llm = new FakeLlm((input: any) => JSON.stringify({ paragraphs: [{ targetId: target, text: candidateText }], note: 'R46 合成候选' }))
  const h = makeR43Harness({ exploreLlm: llm, postRead: false, config: { candidateExecution: 'autonomous' } }); try {
    const w = h.works.createWork({ title: 'R46 单句落点合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, original)
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 1, instruction: '只形成合成候选，不改正文。' }); const done = await h.explore.waitForBatch(started.batch.id, 6000); assert.equal(done.status, 'done'); const cid = done.candidates[0].id
    await fn({ h, wid: w.workId, pid: target, cid, text: () => h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text })
  } finally { h.close() }
}

test('R46-A2 等长调序歧义零写入；预览显示落点，明确末尾插入保留完整原稿，撤销一次与TXT一致', async () => {
  const original = '屋外雨停了。她把信放回抽屉。', cand = '她把信放回抽屉。天色放晴。', extra = '天色放晴。'
  await withCandidate(original, cand, ({ h, wid, pid, cid, text }) => {
    const cs = { start: cand.lastIndexOf(extra), end: cand.lastIndexOf(extra) + extra.length }
    const before = h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n; const revBefore = h.works.listRevisions(wid).length
    const ambiguous = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: cs }); assert.equal(ambiguous.status, 'ambiguous'); assert.ok(ambiguous.options.length >= 4); assert.equal(ambiguous.currentText, original)
    assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: cs }), (e: any) => e.code === 'TARGET_AMBIGUOUS'); assert.equal(text(), original); assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].version, 2); assert.equal(h.works.listRevisions(wid).length, revBefore); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n, before)
    const atEnd = { start: original.length, end: original.length }; const pv = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: cs, targetSpan: atEnd }); assert.equal(pv.status, 'unique'); assert.equal(pv.placement.inserted, true); assert.equal(pv.resultText, '屋外雨停了。她把信放回抽屉。天色放晴。'); assert.equal(text(), original)
    const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: cs, targetSpan: atEnd }); assert.equal(r.adopted[0].inserted, true); assert.equal(r.adopted[0].replacedText, ''); const expected = '屋外雨停了。她把信放回抽屉。天色放晴。'; assert.equal(text(), expected)
    const txt = () => new TextDecoder().decode(h.works.exportWork(wid, { format: 'txt' }).bytes); assert.ok(txt().replace(/^\uFEFF/, '').includes(expected))
    h.works.undoOperation(r.opId, { id: 'r46_a2_undo' }); assert.equal(text(), original); assert.ok(txt().includes(original)); assert.equal(txt().includes('天色放晴'), false); assert.equal(h.store.one('SELECT status FROM operations WHERE id=?', r.opId).status, 'undone')
  })
})

test('R46-A2 明确替换只动目标句；手改后的目标复核保留无关改动，陈旧锚点拒绝且零写入', async () => {
  const original = '屋外雨停了。她把信放回抽屉。', cand = '她把信放回抽屉。天色放晴。', extra = '天色放晴。'
  await withCandidate(original, cand, ({ h, wid, pid, cid, text }) => {
    const cs = { start: cand.lastIndexOf(extra), end: cand.lastIndexOf(extra) + extra.length }; const secondStart = '屋外雨停了。'.length
    const pv = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: cs, targetSpan: { start: secondStart, end: original.length } }); assert.equal(pv.status, 'unique'); assert.equal(pv.placement.inserted, false); assert.equal(pv.placement.originalText, '她把信放回抽屉。'); assert.equal(pv.resultText, '屋外雨停了。天色放晴。'); assert.equal(text(), original)
    // 作者同时改了第一句无关文字：明确替换仍找到唯一原目标句，保留第一句手改。
    const edited = '屋外雨渐渐停了。她把信放回抽屉。'; const saved = h.works.saveParagraph(wid, pid, edited, { expectedVersion: 2 }); assert.equal(saved.version, 3)
    const pv2 = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: cs, targetSpan: { start: secondStart, end: original.length } }); assert.equal(pv2.status, 'unique'); assert.equal(pv2.resultText, '屋外雨渐渐停了。天色放晴。')
    const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: cs, targetSpan: { start: secondStart, end: original.length } }); assert.equal(text(), '屋外雨渐渐停了。天色放晴。'); assert.equal(h.store.one('SELECT version FROM paragraphs WHERE id=?', pid).version, 4)
    // 另一版本：目标句本身被手改成不复存在的原文，旧范围不能乱覆盖。
    h.works.undoOperation(r.opId, { id: 'r46_a2_undo_replace' }); assert.equal(text(), edited)
  })
  await withCandidate(original, cand, ({ h, wid, pid, cid, text }) => {
    const cs = { start: cand.lastIndexOf(extra), end: cand.lastIndexOf(extra) + extra.length }; const secondStart = '屋外雨停了。'.length
    const authorText = '屋外雨停了。她把信锁回抽屉。'; h.works.saveParagraph(wid, pid, authorText, { expectedVersion: 2 }); const opCount = h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n
    const pv = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: cs, targetSpan: { start: startOr(secondStart), end: original.length } }); assert.equal(pv.status, 'stale')
    assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: cs, targetSpan: { start: secondStart, end: original.length } }), (e: any) => e.code === 'STALE'); assert.equal(text(), authorText); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n, opCount)
  })
})
function startOr(n: number) { return n }

test('R46-A2 重复句、整段调序与末尾新增：无可信锚点不猜，末尾新增仍唯一入位', async () => {
  await withCandidate('甲来了。乙走了。', '乙走了。甲来了。新句。', ({ h, wid, cid, text }) => {
    const cand = '乙走了。甲来了。新句。', s = '新句。', at = cand.indexOf(s); const before = h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n
    const pv = h.explore.previewCandidateSentence(cid, { workId: wid, candidateSpan: { start: at, end: at + s.length } }); assert.equal(pv.status, 'ambiguous')
    assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: at, end: at + s.length } }), (e: any) => e.code === 'TARGET_AMBIGUOUS'); assert.equal(text(), '甲来了。乙走了。'); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n, before)
    // 纯调序取已存在句仍不改原文。
  })
  await withCandidate('甲来了。乙走了。丙笑了。', '丙笑了。甲来了。乙走了。', ({ h, wid, cid, text }) => { const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '丙笑了。' }); assert.equal(r.adopted[0].unchanged, true); assert.equal(text(), '甲来了。乙走了。丙笑了。') })
  await withCandidate('灯亮了。灯亮了。船走了。', '灯亮了。灯亮了。船走了。灯亮了。', ({ h, wid, cid, text }) => {
    assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '灯亮了。' }), (e: any) => e.code === 'SENTENCE_AMBIGUOUS')
    const original = '灯亮了。灯亮了。船走了。', appended = original + '灯亮了。'; const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: original.length, end: appended.length } }); assert.equal(r.adopted[0].inserted, true); assert.equal(text(), appended)
  })
  await withCandidate('雨停了。她把信放回抽屉。', '雨停了。她把信放回抽屉。门外有脚步声。', ({ h, wid, cid, text }) => {
    const s = '门外有脚步声。', cand = '雨停了。她把信放回抽屉。' + s; const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: s }); assert.equal(r.adopted[0].inserted, true); assert.equal(text(), '雨停了。她把信放回抽屉。门外有脚步声。')
  })
})
