import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
import { StoryAPI } from '../../src/host/api.ts'

async function withApi(h: any, fn: (call: (method: string, path: string, body?: any) => Promise<any>) => Promise<void>) {
  const api = new StoryAPI({ works: h.works, world: h.world, library: h.library, explore: h.explore, agent: h.agent, llm: h.llm, config: {}, version: 'r44-test', bootInfo: {}, r43: h.r43 } as any)
  const server = createServer((req, res) => { void api.handle(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  try { await fn(async (method, path, body) => { const r = await fetch('http://127.0.0.1:' + port + '/storyos/api' + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return await r.json() }) } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}

function sharedGatedModel(gateFor: (msgs: string) => Promise<void> | null, tailId: () => string | null = () => null) {
  return new FakeLlm(async (input: any) => {
    const p = String(input.purpose || ''); const msgs = JSON.stringify(input.messages || [])
    // R47：自主写稿端在自己的第一轮就可以取材/落笔；这里直接交付完整一版，不再经过固定四阶段。
    if (p.endsWith('candidate_agent')) {
      const gate = gateFor(msgs); if (gate) await gate
      const target = /TARGET (p_[a-z0-9]+)/.exec(msgs)?.[1] || tailId() || null
      return JSON.stringify({ paragraphs: [{ targetId: target, text: '尾声候选定稿：报信人敲了三下桌面，女儿没有回头。' }], keepReason: '', note: '独立定稿' })
    }
    return '默认'
  })
}

test('R44-A 复现：尾声候选取材中被卡住时，正常保存无关首章不会误停原托付，释放后候选照常完成', async () => {
  let release!: () => void; let gate: Promise<void> | null = new Promise<void>(r => { release = r })
  let tailId: string | null = null
  const model = sharedGatedModel(msgs => msgs.includes('TARGET ' + tailId) || msgs.includes(tailId || '__none__') ? gate : null, () => tailId)
  const h = makeR43Harness({ exploreLlm: model, postRead: false }); try {
    const w = h.works.createWork({ title: '合成书·渡口尾声' })
    const opening = w.paragraphId; h.works.saveParagraph(w.workId, opening, '第一章原稿：清晨的渡口还没有来客。')
    const ch8 = h.works.createChapter(w.workId, { title: '第八章 节奏' }).chapterId
    const known = h.works.addParagraph(w.workId, ch8, { text: '第八章：女儿听见报信人敲桌的节奏。' }).paragraphId
    const ch21 = h.works.createChapter(w.workId, { title: '第二十一章 尾声' }).chapterId
    tailId = h.works.addParagraph(w.workId, ch21, { text: '尾声原稿：多年以后，母亲终于叫出那个名字。' }).paragraphId
    const m = h.r43.mandates.create(w.workId, { deliverable: '尾声候选一版，保留身世未知', reserved: ['不写死报信人与女儿的关系'], allowedScopes: ['candidate'], budget: { maxVersions: 1, maxBatches: 1, maxModelCalls: 12 } })
    const started = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只写尾声这一段候选，保持远处原文一致。', targetParagraphId: tailId! })
    await waitFor(() => h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent%'", started.batch.id).n > 0, 4000)
    const newOpening = '第一章作者新句：天还没亮，渡口的灯先灭了。'
    await withApi(h, async call => {
      const resp = await call('PATCH', '/works/' + w.workId + '/paragraphs/' + opening, { text: newOpening, expectedVersion: 2 })
      assert.equal(resp.ok, true, JSON.stringify(resp)); assert.equal(resp.data.paragraphId, opening); assert.ok(resp.data.opId);
      assert.equal(resp.data.authorPresence?.updated, 0, '保存无关首章不应接管尾声托付');
    })
    const opened = h.works.getSnapshot(w.workId).chapters[0].paragraphs[0]; assert.equal(opened.text, newOpening)
    const during = h.r43.mandates.get(m.id); assert.equal(during.status, 'active', '无关保存后原托付仍应 active'); assert.equal(during.id, m.id); assert.equal(h.explore.batchView(started.batch.id).candidates[0].status, 'running')
    const callsDuring = model.calls.length; release(); gate = null
    const done = await h.explore.waitForBatch(started.batch.id, 8000)
    assert.equal(done.status, 'done', JSON.stringify(done.candidates[0])); assert.equal(done.candidates.length, 1); assert.equal(done.candidates[0].status, 'done'); assert.match(done.candidates[0].finalText, /尾声候选定稿/)
    const after = h.r43.mandates.get(m.id); assert.equal(after.id, m.id, '修复不能靠取消重建托付'); assert.equal(after.status, 'active'); assert.equal(after.used.versions, 1); assert.equal(after.events.filter((e: any) => e.kind === 'created').length, 1)
    assert.equal(h.explore.listBatches(w.workId).length, 1, '没有新增同题派发'); assert.equal(model.calls.length, callsDuring, '原在途调用继续完成，没有取消重建或重复发出'); assert.equal(h.explore.candidateView(done.candidates[0].id, { includeTrace: true }).llmCalls.length, 1); assert.equal(h.r43.mandates.batchesFor(m.id).length, 1)
    assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newOpening, '作者新字保持'); assert.match(h.works.getSnapshot(w.workId).chapters[2].paragraphs[0].text, /尾声原稿/)
  } finally { if (gate) release(); h.close() }
})
function targetGatedModel(gates: Map<string, Promise<void>>) {
  return new FakeLlm(async (input: any) => {
    const p = String(input.purpose || ''); const msgs = JSON.stringify(input.messages || []); const target = /TARGET (p_[a-z0-9]+)/.exec(msgs)?.[1] || null
    if (p.endsWith('candidate_agent')) { const gate = target ? gates.get(target) : undefined; if (gate) await gate; return JSON.stringify({ paragraphs: [{ targetId: target, text: '候选定稿｜' + target + '｜独立收束。' }], keepReason: '', note: '定稿' }) }
    return '默认'
  })
}

test('R44-A 同书两项独立托付：改其中一项目标只取消那一处的在途稿，另一项照常完成且原 ids 不变', async () => {
  const gates = new Map<string, Promise<void>>(); const releases: Record<string, () => void> = {}
  const model = targetGatedModel(gates); const h = makeR43Harness({ postRead: false, exploreLlm: model }); try {
    const w = h.works.createWork({ title: '合成书·两项并行托付' }); const opening = w.paragraphId; h.works.saveParagraph(w.workId, opening, '第一章原稿：渡口天还没亮。')
    const tailCh = h.works.createChapter(w.workId, { title: '第二十一章 尾声' }).chapterId; const tail = h.works.addParagraph(w.workId, tailCh, { text: '尾声原稿：母亲在灯下等远方来信。' }).paragraphId
    for (const id of [opening, tail]) { gates.set(id, new Promise<void>(r => { releases[id] = r })) }
    const m1 = h.r43.mandates.create(w.workId, { deliverable: '开头候选', allowedScopes: ['candidate'], budget: { maxVersions: 1, maxBatches: 1, maxModelCalls: 20 } })
    const m2 = h.r43.mandates.create(w.workId, { deliverable: '尾声候选', allowedScopes: ['candidate'], budget: { maxVersions: 1, maxBatches: 1, maxModelCalls: 20 } })
    const b1 = h.r43.mandates.createDelegatedBatch(m1.id, { scope: 'paragraph', versions: 1, instruction: '只写开头一处候选。', targetParagraphId: opening }).batch.id
    const b2 = h.r43.mandates.createDelegatedBatch(m2.id, { scope: 'paragraph', versions: 1, instruction: '只写尾声一处候选。', targetParagraphId: tail }).batch.id
    await waitFor(() => h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent%'", b1).n > 0 && h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent%'", b2).n > 0, 5000)
    const c1 = h.explore.batchView(b1).candidates[0].id, c2 = h.explore.batchView(b2).candidates[0].id
    const newSentence = '第一章作者手改：渡口起雾了。'
    const saved = h.works.saveParagraph(w.workId, opening, newSentence); const hook = h.r43.mandates.noteAuthorSaved(w.workId, opening, saved)
    assert.equal(hook.updated, 1); assert.deepEqual(hook.handovers.map((x: any) => x.mandateId), [m1.id]); assert.ok(hook.cancelledCandidateIds.includes(c1)); assert.ok(!hook.cancelledCandidateIds.includes(c2))
    assert.equal(h.r43.mandates.get(m1.id).status, 'handback'); assert.equal(h.explore.candidateView(c1).status, 'cancelled'); releaseOpening()
    assert.equal(h.r43.mandates.get(m2.id).status, 'active', '另一项托付不受影响'); assert.equal(h.r43.mandates.get(m2.id).id, m2.id); assert.ok(!h.r43.mandates.get(m2.id).events.some((e: any) => e.kind === 'author_took_over'))
    releases[tail]!(); gates.delete(tail)
    const done2 = await h.explore.waitForBatch(b2, 8000); assert.equal(done2.status, 'done', JSON.stringify(done2.candidates[0])); assert.equal(done2.candidates[0].id, c2); assert.match(done2.candidates[0].finalText, /候选定稿/)
    assert.equal(h.r43.mandates.get(m2.id).status, 'active'); assert.equal(h.r43.mandates.get(m1.id).status, 'handback'); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newSentence)
    function releaseOpening() { releases[opening]?.(); gates.delete(opening) }
  } finally { for (const r of Object.values(releases)) r(); h.close() }
})

test('R44-A 同一托付两项在途候选：只取消写到被改目标的旧稿，另一候选在 handback 下仍获准完成', async () => {
  const gates = new Map<string, Promise<void>>(); const releases: Record<string, () => void> = {}
  const model = targetGatedModel(gates); const h = makeR43Harness({ postRead: false, exploreLlm: model }); try {
    const w = h.works.createWork({ title: '合成书·同托付两处' }); const first = w.paragraphId; h.works.saveParagraph(w.workId, first, '第一章原稿：灯刚刚点上。')
    const otherCh = h.works.createChapter(w.workId, { title: '第十二章 远处' }).chapterId; const second = h.works.addParagraph(w.workId, otherCh, { text: '第十二章原稿：钟楼的门没有关。' }).paragraphId
    for (const id of [first, second]) gates.set(id, new Promise<void>(r => { releases[id] = r }))
    const m = h.r43.mandates.create(w.workId, { deliverable: '两处独立候选', allowedScopes: ['candidate'], budget: { maxVersions: 2, maxBatches: 2, maxModelCalls: 40 } })
    const bA = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只写第一章这一处。', targetParagraphId: first }).batch.id
    const bB = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只写第十二章这一处。', targetParagraphId: second }).batch.id
    await waitFor(() => h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent%'", bA).n > 0 && h.store.one("SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE '%candidate_agent%'", bB).n > 0, 5000)
    const cA = h.explore.batchView(bA).candidates[0].id, cB = h.explore.batchView(bB).candidates[0].id
    const newFirst = '第一章作者新写：灯芯爆了一下。'; const saved = h.works.saveParagraph(w.workId, first, newFirst); const hook = h.r43.mandates.noteAuthorSaved(w.workId, first, saved)
    assert.equal(hook.updated, 1); assert.deepEqual(hook.cancelledCandidateIds, [cA]); assert.equal(h.explore.candidateView(cA).status, 'cancelled'); assert.equal(h.explore.candidateView(cB).status, 'running')
    assert.equal(h.r43.mandates.get(m.id).status, 'handback'); releases[first]!(); gates.delete(first); await new Promise(r => setTimeout(r, 30)); assert.equal(h.explore.candidateView(cA).status, 'cancelled', '迟到旧回传不复活取消稿')
    releases[second]!(); gates.delete(second)
    const doneB = await h.explore.waitForBatch(bB, 8000); assert.equal(doneB.status, 'done', JSON.stringify(doneB.candidates[0])); assert.equal(doneB.candidates[0].id, cB); assert.match(doneB.candidates[0].finalText, /候选定稿/)
    assert.equal(h.r43.mandates.get(m.id).status, 'handback'); assert.equal(h.explore.candidateView(cA).status, 'cancelled'); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newFirst); assert.equal(h.r43.mandates.batchesFor(m.id).length, 2, '没有重建派发')
  } finally { for (const r of Object.values(releases)) r(); h.close() }
})

test('R44-A 改到同一目标：旧已完成稿只留比较、采用被版本核对阻断；再次实改以最后一次为准，明确继续才派新版且不自动写正文', async () => {
  const model = targetGatedModel(new Map()); const h = makeR43Harness({ postRead: false, exploreLlm: model }); try {
    const w = h.works.createWork({ title: '合成书·改目标再接着写' }); const opening = w.paragraphId; h.works.saveParagraph(w.workId, opening, '第一章原稿：信使还没上船。')
    const tailCh = h.works.createChapter(w.workId, { title: '尾声' }).chapterId; const tail = h.works.addParagraph(w.workId, tailCh, { text: '尾声原稿：她把信折成很小的方块。' }).paragraphId
    const m = h.r43.mandates.create(w.workId, { deliverable: '尾声候选', authorText: '只处理尾声这一处，保留作者决定。', allowedScopes: ['candidate'], budget: { maxVersions: 2, maxBatches: 2, maxModelCalls: 40 } })
    const first = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '先写一版尾声候选。', targetParagraphId: tail }); const done = await h.explore.waitForBatch(first.batch.id, 8000); const oldId = done.candidates[0].id; assert.equal(done.status, 'done')
    const firstEdit = '作者第一次实改：她把信压在灯座下。'
    await withApi(h, async call => { const resp = await call('PATCH', '/works/' + w.workId + '/paragraphs/' + tail, { text: firstEdit, expectedVersion: 1 }); assert.equal(resp.ok, true, JSON.stringify(resp)); assert.equal(resp.data.authorPresence.updated, 1); assert.deepEqual(resp.data.authorPresence.cancelledCandidateIds, [], '已完成稿不取消，保留比较'); assert.ok(resp.data.authorPresence.affected[0].directCandidateIds.includes(oldId)) })
    const hb1 = h.r43.mandates.get(m.id); assert.equal(hb1.status, 'handback'); assert.equal(hb1.id, m.id); assert.equal(hb1.checkpoint.handover.protectedText, firstEdit); assert.equal(h.explore.candidateView(oldId).status, 'done'); assert.ok(h.explore.candidateView(oldId).authorImpacts.some((x: any) => x.kind === 'target_edited' && x.stale && x.forComparison))
    assert.throws(() => h.explore.adoptCandidate(oldId, { workId: w.workId }), (e: any) => e.code === 'ADOPT_CONFLICT' && JSON.stringify(e.details || e.result || {}).includes('STALE'))
    assert.equal(h.works.getSnapshot(w.workId).chapters[1].paragraphs[0].text, firstEdit, '旧候选不能覆盖作者新句')
    const secondEdit = '作者最后实改：钟声响过，她才把信收进袖口。'
    const saved2 = h.works.saveParagraph(w.workId, tail, secondEdit); const hook2 = h.r43.mandates.noteAuthorSaved(w.workId, tail, saved2); assert.equal(hook2.updated, 1); assert.equal(hook2.handovers.length, 1)
    const hb2 = h.r43.mandates.get(m.id); assert.equal(hb2.status, 'handback'); assert.equal(hb2.checkpoint.handover.protectedText, secondEdit); assert.equal(hb2.checkpoint.handover.sourceOpId, saved2.opId); assert.equal(h.store.one('SELECT COUNT(*) n FROM handovers WHERE mandate_id=?', m.id).n, 2, '两次实改各留一份受保护原文')
    const callsBefore = model.calls.length, batchesBefore = h.explore.listBatches(w.workId).length; await new Promise(r => setTimeout(r, 30)); assert.equal(model.calls.length, callsBefore, '没有继续指令不盲发'); assert.equal(h.explore.listBatches(w.workId).length, batchesBefore)
    const continued = h.r43.mandates.continueAfterHandback(m.id, { versions: 1 }); assert.equal(continued.mandate.status, 'active'); assert.equal(continued.mandate.id, m.id); assert.equal(continued.mandate.used.versions, 2); assert.equal(continued.continuation.protectedText, secondEdit); assert.equal(continued.continuation.rerunAutomatically, false); assert.ok(continued.continuation.affectedCandidates.includes(oldId))
    const secondDone = await h.explore.waitForBatch(continued.batch.id, 8000); assert.equal(secondDone.status, 'done', JSON.stringify(secondDone.candidates[0])); assert.match(secondDone.candidates[0].finalText, /候选定稿/)
    const newCalls = model.calls.slice(callsBefore).map((c: any) => JSON.stringify(c.input)).join('\n'); assert.ok(newCalls.includes(secondEdit)); assert.ok(!newCalls.includes(firstEdit), '不恢复前一次旧稿'); assert.ok(newCalls.includes('只续写这一处候选'))
    const after = h.r43.mandates.get(m.id); assert.equal(after.id, m.id); assert.equal(after.used.versions, 2); assert.equal(h.r43.mandates.list(w.workId).length, 1, '沿用原托付而非重建'); assert.equal(h.explore.listBatches(w.workId).length, 2)
    assert.equal(h.works.getSnapshot(w.workId).chapters[1].paragraphs[0].text, secondEdit, '继续只形成候选，不自动写正文'); assert.equal(h.explore.candidateView(oldId).status, 'done', '旧候选仍留作比较')
  } finally { h.close() }
})

test('R44-A 只改远处依据：标出实际读过的受影响候选、保留托付与旧稿，并可按需只对受影响一版局部复读最新原文', async () => {
  let opening = ''; let target = ''
  const model = new FakeLlm(async (input: any) => {
      const p = String(input.purpose || ''); const hasToolResult = (input.messages || []).some((m: any) => m.role === 'tool')
      // 默认自主写稿：先由写稿端自己实际回读远处首章，再交付依赖该回执的整段成稿。
      if (p.endsWith('candidate_agent')) { if (!hasToolResult) return { text: '', toolCalls: [{ name: 'storyos_read_paragraph', arguments: JSON.stringify({ paragraphId: opening }), id: 'read_opening' }] }; return JSON.stringify({ paragraphs: [{ targetId: target, text: '第八章定稿：她听见灯芯轻响，像远处旧灯在雾里呼吸。' }], keepReason: '', note: '定稿依赖本版实际回读' }) }
      return '默认'
  }); const h = makeR43Harness({ postRead: false, exploreLlm: model }); try {
    const w = h.works.createWork({ title: '合成书·远处依据' }); opening = w.paragraphId; const oldOpening = '第一章原稿：渡口的雾里有一盏旧灯。'; h.works.saveParagraph(w.workId, opening, oldOpening)
    const ch8 = h.works.createChapter(w.workId, { title: '第八章' }).chapterId; target = h.works.addParagraph(w.workId, ch8, { text: '第八章原稿：她还没有回头。' }).paragraphId
    const m = h.r43.mandates.create(w.workId, { deliverable: '第八章候选一版', allowedScopes: ['candidate'], budget: { maxVersions: 2, maxBatches: 2, maxModelCalls: 30 } })
    const first = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '写第八章候选，按需回查远处首章的灯。', targetParagraphId: target }); const done = await h.explore.waitForBatch(first.batch.id, 8000); const oldId = done.candidates[0].id; assert.equal(done.status, 'done')
    assert.ok(h.store.all('SELECT * FROM tool_calls WHERE candidate_id=?', oldId).some((t: any) => t.name === 'storyos_read_paragraph' && String(t.args_json).includes(opening)))
    const newOpening = '第一章实改：渡口根本没有灯，只有渔火。'; const callsBefore = model.calls.length; const saved = h.works.saveParagraph(w.workId, opening, newOpening); const hook = h.r43.mandates.noteAuthorSaved(w.workId, opening, saved)
    assert.equal(hook.updated, 1); assert.deepEqual(hook.cancelledCandidateIds, []); assert.equal(hook.handovers.length, 0, '远处依据不直接接管候选目标'); assert.ok(hook.affected[0].evidenceCandidateIds.includes(oldId)); assert.equal(hook.affected[0].localRereadAvailable, true)
    const active = h.r43.mandates.get(m.id); assert.equal(active.status, 'active'); assert.equal(active.checkpoint.handover, undefined); const ev = active.events.findLast((e: any) => e.kind === 'author_evidence_changed'); assert.ok(ev); assert.deepEqual(ev.detail.evidenceCandidateIds, [oldId]); assert.ok(ev.detail.evidenceReasons[0].reasons.some((x: string) => x.includes('storyos_read_paragraph')))
    const oldView = h.explore.candidateView(oldId); assert.equal(oldView.status, 'done', '可保留供比较'); assert.ok(oldView.authorImpacts.some((x: any) => x.kind === 'evidence_changed' && x.evidenceMayBeStale && x.localRereadAvailable && x.forComparison))
    assert.equal(model.calls.length, callsBefore, '只标记影响，不自动重发'); assert.equal(h.explore.listBatches(w.workId).length, 1)
    const reread = h.r43.mandates.localRereadAfterAuthorEdit(m.id, { candidateId: oldId }); assert.equal(reread.mandate.id, m.id); assert.equal(reread.mandate.used.versions, 2); assert.equal(reread.batch.meta.rereadOfCandidateId, oldId); assert.equal(reread.batch.meta.sourceImpactId, ev.detail ? active.checkpoint.impacts.find((x: any) => x.kind === 'evidence_changed').id : '')
    const done2 = await h.explore.waitForBatch(reread.batch.id, 8000); assert.equal(done2.status, 'done', JSON.stringify(done2.candidates[0])); const newId = done2.candidates[0].id; assert.notEqual(newId, oldId)
    const newTool = h.store.all('SELECT * FROM tool_calls WHERE candidate_id=?', newId).find((t: any) => t.name === 'storyos_read_paragraph'); assert.ok(newTool); assert.ok(String(newTool.result_json).includes(newOpening)); assert.ok(!String(newTool.result_json).includes(oldOpening)); assert.ok(String(newTool.result_json).includes('"version":3'))
    const newCalls = model.calls.slice(callsBefore).map((c: any) => JSON.stringify(c.input)).join('\n'); assert.ok(newCalls.includes(newOpening)); assert.ok(!newCalls.includes(oldOpening)); assert.equal(h.r43.mandates.get(m.id).status, 'active'); assert.equal(h.explore.candidateView(oldId).status, 'done'); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newOpening)
  } finally { h.close() }
})