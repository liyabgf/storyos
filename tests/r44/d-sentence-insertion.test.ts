import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

test('R44-D 自主扩写候选：只取新增的一句插在对应原句之间，不改原句内容；无对应位置时如实拒绝', async () => {
  const original = '夜班车离开旧码头以后，候车亭的灯还亮着。她把没寄出的信压在茶碗边。她坐着没动。'
  const expanded = '夜班车已经离开旧码头以后，候车亭的灯还亮着。她把没寄出的信压在茶碗边，纸角被水汽濡湿了。茶碗还温着，温热隔着纸页透到指腹上。渡口那边传来敲击声。她坐着没动。'
  let target = ''; const llm = new FakeLlm((input: any) => { assert.equal(String(input.purpose), 'storyos_candidate_agent'); return JSON.stringify({ paragraphs: [{ targetId: target, text: expanded }], note: '自主扩写触觉细节，保留首尾锚点' }) })
  const h = makeR43Harness({ exploreLlm: llm, postRead: false, config: { candidateExecution: 'autonomous' } }); try {
    const w = h.works.createWork({ title: '扩写逐句采用合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, original)
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 1, instruction: '写一版增加纸页与指尖触觉，不改夜里等渡口的原意。' }); const done = await h.explore.waitForBatch(started.batch.id, 5000); assert.equal(done.status, 'done'); const cid = done.candidates[0].id; assert.equal(h.store.all('SELECT id FROM reviews WHERE candidate_id=?', cid).length, 0)
    // 新增句没有原句可直接替换，但前后有可信原句锚点：只把这一句插在对应位置，不改原三句。
    const newSentence = '茶碗还温着，温热隔着纸页透到指腹上。'; const r = h.explore.adoptCandidate(cid, { workId: w.workId, mode: 'sentence', candidateText: newSentence }); assert.equal(r.adopted.length, 1); assert.equal(r.adopted[0].inserted, true); assert.equal(r.adopted[0].candidateText, newSentence); assert.equal(r.adopted[0].replacedText, ''); assert.equal(r.adopted[0].targetSpan.start, r.adopted[0].targetSpan.end)
    const expected = '夜班车离开旧码头以后，候车亭的灯还亮着。她把没寄出的信压在茶碗边。茶碗还温着，温热隔着纸页透到指腹上。她坐着没动。'; assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, expected); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, 3)
    // 再取同版另一候选句：相近改写句仍只替换它对应的原首句，其余保留；不是按句数或位置盲配。
    const editedFirst = '夜班车已经离开旧码头以后，候车亭的灯还亮着。'; const r2 = h.explore.adoptCandidate(cid, { workId: w.workId, mode: 'sentence', candidateText: editedFirst }); assert.equal(r2.adopted.length, 1); assert.equal(r2.adopted[0].inserted, false); assert.equal(r2.adopted[0].candidateText, editedFirst); const after2 = h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text; assert.equal(after2, '夜班车已经离开旧码头以后，候车亭的灯还亮着。她把没寄出的信压在茶碗边。茶碗还温着，温热隔着纸页透到指腹上。她坐着没动。'); assert.equal(after2.split('。').filter(Boolean).length, 4)
  } finally { h.close() }
})

test('R44-D 无可信锚点的全新候选句不得乱插；不破坏正文，报明确范围歧义', async () => {
  const original = '旧站台空着。雨忽然落下。'; let target = ''; const llm = new FakeLlm((input: any) => JSON.stringify({ paragraphs: [{ targetId: target, text: '完全另写的一段夜色与海潮，和原文没有共同句子。第二句讲灯塔的光。第三句讲远去的船。' }] }))
  const h = makeR43Harness({ exploreLlm: llm, postRead: false, config: { candidateExecution: 'autonomous' } }); try { const w = h.works.createWork({ title: '无锚点拒绝合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, original); const s = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 1, instruction: '另写一版。' }); const b = await h.explore.waitForBatch(s.batch.id, 5000); assert.equal(b.status, 'done'); assert.throws(() => h.explore.adoptCandidate(b.candidates[0].id, { workId: w.workId, mode: 'sentence', candidateText: '完全另写的一段夜色与海潮，和原文没有共同句子。' }), (e: any) => e.code === 'TARGET_AMBIGUOUS' && /没有可核对的对应锚点/.test(e.message)); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, original); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, 2); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=? AND type=?', w.workId, 'adopt_sentence')?.n, 0) } finally { h.close() }
})
