import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

test('R44-A 自主候选在途：作者亲手改远处首章不误停原托付；真实冻结尾声上下文完成，交稿与字数保留', async () => {
  let release!: () => void; let gate: Promise<void> | null = new Promise<void>(r => { release = r }); let tailId = ''
  const llm = new FakeLlm(async (input: any) => {
    assert.equal(String(input.purpose), 'storyos_candidate_agent'); const all = JSON.stringify(input.messages)
    if (all.includes('尾声原稿') && gate) await gate
    if (gate) throw new Error('尾声候选不应读到后来作者首章新字')
    return JSON.stringify({ paragraphs: [{ targetId: tailId, text: '尾声自主成稿：报信人敲了三下木桌，女儿听见却没有回头。' }], keepReason: '只写这版尾声，不扩大范围。' })
  })
  const h = makeR43Harness({ exploreLlm: llm, postRead: false, config: { candidateExecution: 'autonomous', maxModelCallsPerCandidate: 4 } })
  try {
    const w = h.works.createWork({ title: '自主托付在场隔离合成书' }); const opening = w.paragraphId; h.works.saveParagraph(w.workId, opening, '第一章原稿：清晨的渡口还没有来客。'); const ch8 = h.works.createChapter(w.workId, { title: '第八章 节奏' }).chapterId; h.works.addParagraph(w.workId, ch8, { text: '第八章：女儿听见报信人敲桌的节奏。' }); const ch21 = h.works.createChapter(w.workId, { title: '第二十一章 尾声' }).chapterId; tailId = h.works.addParagraph(w.workId, ch21, { text: '尾声原稿：多年以后，母亲终于叫出那个名字。' }).paragraphId
    const m = h.r43.mandates.create(w.workId, { deliverable: '尾声候选一版，保留身世未知', reserved: ['不写死报信人与女儿的关系'], allowedScopes: ['candidate'], budget: { maxVersions: 1, maxBatches: 1, maxModelCalls: 12 } }); const started = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只写尾声这一段候选，保持远处原文一致。', targetParagraphId: tailId })
    await waitFor(() => h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent'", started.batch.id).n > 0, 4000)
    const newOpening = '第一章作者新句：天还没亮，渡口的灯先灭了。'; const saved = h.works.saveParagraph(w.workId, opening, newOpening, { expectedVersion: 2 }); assert.equal(h.r43.mandates.get(m.id).status, 'active'); assert.equal(h.store.one('SELECT status FROM candidates WHERE batch_id=?', started.batch.id).status, 'running')
    release(); gate = null; const done = await h.explore.waitForBatch(started.batch.id, 6000); assert.equal(done.status, 'done', JSON.stringify(done.candidates[0])); assert.equal(done.candidates[0].status, 'done'); assert.equal(done.candidates[0].finalText, '尾声自主成稿：报信人敲了三下木桌，女儿听见却没有回头。'); assert.equal(h.store.one('SELECT COUNT(*) n FROM runs WHERE batch_id=?', started.batch.id).n, 1); assert.equal(h.r43.mandates.get(m.id).id, m.id); assert.equal(h.r43.mandates.batchesFor(m.id).length, 1); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newOpening); assert.match(h.works.getSnapshot(w.workId).chapters[2].paragraphs[0].text, /尾声原稿/); const audit=h.explore.candidateView(done.candidates[0].id,{includeTrace:true}).materialAudit; assert.equal(audit.actual.permissions.allCallsReadOnly,true); assert.equal(audit.actual.calls.length,0,'本版直接凭授权上下文交稿，没有越界读取')
  } finally { if (gate) release(); h.close() }
})
