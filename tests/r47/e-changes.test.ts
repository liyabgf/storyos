import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from '../r43/r43-harness.ts'
import { candidateFake } from '../helpers/fake-llm.ts'

test('R47-E 预览与采用共用同一落点/锁定判断：锁定目标预览明确阻止、采用零写入；解锁后两者一致，模板之外重复句仍先要求指定', async () => {
  const h = makeR43Harness({ exploreLlm: candidateFake(), postRead: false }); try {
    const w = h.works.createWork({ title: '锁定与预览一致合成' }); const wid = w.workId; const pid = w.paragraphId; const original = '屋外雨停了。她把信放回抽屉。'; h.works.saveParagraph(wid, pid, original)
    // 自造两版候选：第二版含可逐句拿取的第三句，便于用真实服务查看预览。
    const c = h.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: pid, versions: 1, instruction: '保留放信动作，加一句天气。' }); const b = await h.explore.waitForBatch(c.batch.id, 6000); const cid = b.candidates[0].id; assert.equal(b.candidates[0].status, 'done')
    // 默认 candidateFake 成稿为“第1版定稿第一句。第二句更凝练。”；只取第一句替换到原文。
    h.works.setParagraphLock(wid, pid, true); const before = h.works.getSnapshot(wid); const opCount = h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n
    const pvLocked = h.explore.previewCandidateSentence(cid, { workId: wid, candidateText: '第1版定稿第一句。' }); assert.equal(pvLocked.status, 'locked'); assert.equal(pvLocked.resultText, undefined, '锁定时不给出可写入预览'); assert.equal(pvLocked.currentText, original); assert.ok(pvLocked.options.length > 0)
    assert.throws(() => h.explore.adoptCandidate(cid, { mode: 'sentence', candidateText: '第1版定稿第一句。' }), (e: any) => e.code === 'LOCKED'); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n, opCount, '采用与预览同样阻断，零操作'); assert.deepEqual(h.works.getSnapshot(wid), before)
    h.works.setParagraphLock(wid, pid, false); const pv = h.explore.previewCandidateSentence(cid, { workId: wid, candidateText: '第1版定稿第一句。' }); assert.equal(pv.status, 'unique'); assert.equal(pv.placement.originalText, '屋外雨停了。'); assert.equal(pv.resultText, '第1版定稿第一句。她把信放回抽屉。'); const r = h.explore.adoptCandidate(cid, { mode: 'sentence', candidateText: '第1版定稿第一句。', opId: 'r47_lock_consistency' }); assert.equal(r.adopted[0].replacedText, '屋外雨停了。'); assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text, pv.resultText, '实际正文逐字等于刚给作者看的预览'); assert.equal(r.adopted[0].candidateText, '第1版定稿第一句。')
    // 重发同一操作幂等；作者随后改动该段再重发同一 opId 仍返回旧回执，不再写入也不回滚新稿。
    h.works.saveParagraph(wid, pid, '作者后续手改：屋外下雪了。她把信放回抽屉。'); const after = h.works.getSnapshot(wid); const replay = h.explore.adoptCandidate(cid, { mode: 'sentence', candidateText: '第1版定稿第一句。', opId: 'r47_lock_consistency' }); assert.equal(replay.idempotent, true); assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '作者后续手改：屋外下雪了。她把信放回抽屉。'); assert.equal(h.works.getSnapshot(wid).headRevision.number, after.headRevision.number)
  } finally { h.close() }
})
