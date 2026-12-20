import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { send } from '../r43/harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

async function withCandidate(original: string, candidateText: string, fn: (ctx: any) => Promise<void> | void) {
  let target = ''; const seen: any[] = []
  const exploreLlm = new FakeLlm((input: any) => { seen.push(input); return JSON.stringify({ paragraphs: [{ targetId: target, text: candidateText }], note: '合成受控候选' }) })
  const h = makeR43Harness({ exploreLlm, postRead: false, config: { candidateExecution: 'autonomous' } })
  try {
    const w = h.works.createWork({ title: '乙选句合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, original)
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 1, instruction: '受控合成改写，只形成候选。' }); const done = await h.explore.waitForBatch(started.batch.id, 6000); assert.equal(done.status, 'done'); const cid = done.candidates[0].id
    await fn({ h, wid: w.workId, pid: target, cid, text: () => h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, seen })
  } finally { h.close() }
}
function undoText(h: any, wid: string, res: any): string { assert.ok(res.opId); h.works.undoOperation(res.opId, { id: 'op_undo_' + res.opId }); return h.works.getSnapshot(wid).chapters[0].paragraphs[0].text }

test('B3 只取新增句：末尾保留全部原句，新增句唯一入位且撤销恢复原文', async () => {
  const original = '雨停了。她把信放回抽屉。', extra = '门外响起脚步声。'
  await withCandidate(original, original + extra, ({ h, wid, pid, cid, text }) => {
    const extraStart = original.length; const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: extraStart, end: extraStart + extra.length } }); assert.equal(r.adopted.length, 1); assert.equal(r.adopted[0].inserted, true); assert.equal(r.adopted[0].replacedText, ''); assert.equal(r.adopted[0].targetSpan.start, r.adopted[0].targetSpan.end); assert.equal(r.adopted[0].targetSpan.start, original.length); assert.equal(text(), original + extra); assert.equal(h.store.one('SELECT version FROM paragraphs WHERE id=?', pid).version, 3); assert.equal(undoText(h, wid, r), original); assert.equal(h.store.one('SELECT status FROM operations WHERE id=?', r.opId).status, 'undone'); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=? AND type=?', wid, 'adopt_sentence').n, 1)
  })
})

test('B3 新增句可落在段中、光标处或显式原文选区，未选原文不被误改', async () => {
  const original = '雨停了。她把信放回抽屉。', extra = '门外响起脚步声。'
  // 段中新增：前后原句都是锚点，只插在对应位置。
  await withCandidate('灯还亮着。她坐着没动。她终于起身。', '灯还亮着。她坐着没动。门外有雪落下。她终于起身。', ({ h, wid, cid, text }) => {
    const cText = '灯还亮着。她坐着没动。门外有雪落下。她终于起身。', newText = '门外有雪落下。'; const at = cText.indexOf(newText); const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: at, end: at + newText.length } }); assert.equal(r.adopted[0].inserted, true); assert.equal(text(), '灯还亮着。她坐着没动。门外有雪落下。她终于起身。'); assert.equal(undoText(h, wid, r), '灯还亮着。她坐着没动。她终于起身。')
  })
  // 光标插入：明确零宽落点，不能按候选位置自作主张放到句尾。
  await withCandidate(original, original + extra, ({ h, wid, cid, text }) => {
    const cursor = original.indexOf('她把信'); const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: extra, targetSpan: { start: cursor, end: cursor } }); assert.equal(r.adopted[0].inserted, true); assert.equal(r.adopted[0].targetSpan.start, cursor); assert.equal(r.adopted[0].targetSpan.end, cursor); assert.equal(text(), original.slice(0, cursor) + extra + original.slice(cursor)); assert.equal(undoText(h, wid, r), original)
  })
  // 明确原文选区：只替换选中的那句，其余原句与标点保持。
  await withCandidate('甲句。乙句。丙句。', '甲句。乙改。丙句。', ({ h, wid, cid, text }) => {
    const old = '乙句。', replacement = '乙改。'; const start = '甲句。'.length; const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: replacement, targetSpan: { start, end: start + old.length } }); assert.equal(r.adopted[0].inserted, false); assert.equal(r.adopted[0].replacedText, old); assert.equal(text(), '甲句。乙改。丙句。'); assert.equal(undoText(h, wid, r), '甲句。乙句。丙句。')
  })
  // 明确选择原末句为替换目标时，才允许覆盖原末句。
  await withCandidate(original, original + extra, ({ h, wid, cid, text }) => {
    const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: extra, targetSentenceIndex: 1 }); assert.equal(r.adopted[0].inserted, false); assert.equal(r.adopted[0].replacedText, '她把信放回抽屉。'); assert.equal(text(), '雨停了。' + extra); assert.equal(undoText(h, wid, r), original)
  })
})

test('B3 重复句、调序与不可靠目标：按候选位置消歧，无唯一锚点不落笔', async () => {
  const original = '灯亮了。灯亮了。船走了。', appended = original + '灯亮了。'
  await withCandidate(original, appended, ({ h, wid, cid, text }) => {
    assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '灯亮了。' }), (e: any) => e.code === 'SENTENCE_AMBIGUOUS'); assert.equal(text(), original); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=? AND type=?', wid, 'adopt_sentence').n, 0)
    const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: original.length, end: appended.length } }); assert.equal(r.adopted[0].inserted, true); assert.equal(text(), appended); assert.equal(undoText(h, wid, r), original)
  })
  const ordered = '甲来了。乙走了。'
  await withCandidate(ordered, '乙走了。甲来了。新句。', ({ h, wid, cid, text }) => {
    const cand = '乙走了。甲来了。新句。', newText = '新句。'; const at = cand.indexOf(newText); assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateSpan: { start: at, end: at + newText.length } }), (e: any) => e.code === 'TARGET_AMBIGUOUS'); assert.equal(text(), ordered); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=? AND type=?', wid, 'adopt_sentence').n, 0)
  })
  // 纯调序且没有新增时，取已存在句不把内容写到别的位置，也不伪改原文。
  await withCandidate('甲来了。乙走了。丙笑了。', '丙笑了。甲来了。乙走了。', ({ h, wid, cid, text }) => {
    const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '丙笑了。' }); assert.equal(r.adopted[0].unchanged, true); assert.equal(text(), '甲来了。乙走了。丙笑了。')
  })
})

test('B3 并发手改：无关处更新保留，锚点被改/重复或光标失效则拒绝且零写入', async () => {
  const original = '雨停了。她把信放回抽屉。', extra = '门外响起脚步声。', candidate = original + extra
  await withCandidate(original, candidate, ({ h, wid, pid, cid, text }) => {
    const saved = h.works.saveParagraph(wid, pid, '雨渐渐停了。她把信放回抽屉。', { actor: 'author' }); assert.equal(saved.version, 3); const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: extra }); assert.equal(r.adopted[0].inserted, true); assert.equal(text(), '雨渐渐停了。她把信放回抽屉。' + extra)
  })
  await withCandidate(original, candidate, ({ h, wid, pid, cid, text }) => {
    const authorText = '雨停了。她把信锁回抽屉。'; h.works.saveParagraph(wid, pid, authorText, { actor: 'author' }); const before = h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n; assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: extra }), (e: any) => e.code === 'STALE'); assert.equal(text(), authorText); assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?', wid).n, before)
  })
  await withCandidate(original, candidate, ({ h, wid, pid, cid, text }) => {
    const saved = h.works.saveParagraph(wid, pid, '雨停了。她把信放回抽屉。门外风也停了。', { actor: 'author' }); assert.equal(saved.version, 3); assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: extra, targetSpan: { start: 0, end: 0 } }), (e: any) => e.code === 'STALE'); assert.equal(text(), '雨停了。她把信放回抽屉。门外风也停了。')
  })
  await withCandidate('甲句。乙句。丙句。', '甲句。乙改。丙句。', ({ h, wid, pid, cid, text }) => {
    const authorText = '甲句。乙句。丙改好了。'; h.works.saveParagraph(wid, pid, authorText, { actor: 'author' }); const start = '甲句。'.length; const r = h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '乙改。', targetSpan: { start, end: start + '乙句。'.length } }); assert.equal(r.adopted[0].replacedText, '乙句。'); assert.equal(text(), '甲句。乙改。丙改好了。')
  })
  await withCandidate('甲句。乙句。丙句。', '甲句。乙改。丙句。', ({ h, wid, pid, cid, text }) => {
    const authorText = '甲句。乙句新。丙句。'; h.works.saveParagraph(wid, pid, authorText, { actor: 'author' }); const start = '甲句。'.length; assert.throws(() => h.explore.adoptCandidate(cid, { workId: wid, mode: 'sentence', candidateText: '乙改。', targetSpan: { start, end: start + '乙句。'.length } }), (e: any) => e.code === 'STALE'); assert.equal(text(), authorText)
  })
})

test('B4 当前试改只看发送时明确选中的一版：较新的乙不冒充甲，空选与换书不沿用', async () => {
  const h = makeR43Harness({ mainQueue: [] }); try {
    const w = h.works.createWork({ title: '过河合成书' }).workId, p = h.works.getSnapshot(w).chapters[0].paragraphs[0].id; h.works.saveParagraph(w, p, '她走出家门。')
    let first = '', second = ''
    for (const name of ['港口甲', '城内乙']) { const t = h.r43.trials.create(w, { name, hypothesis: '假设' + name }); h.r43.trials.addChange(t.id, { kind: 'paragraph', paragraphId: p, after: name + '改动' }); if (!first) first = t.id; else second = t.id; await new Promise(r => setTimeout(r, 15)) }
    h.r43.trials.get(first); h.r43.trials.adjacency(first)
    // 乙较新，但作者明确选的是甲：实际发给主模型的首个请求只含甲。
    const r1 = await send(h.agent, { workId: w, currentParagraphId: p, text: '把这几处一起看看', selectedTrialId: first }, ['收到，只看港口甲。']); assert.equal(r1.run.status, 'done', JSON.stringify(r1.run.error)); const req1 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', r1.runId).request_json as string
    assert.ok(req1.includes(first) && req1.includes('港口甲改动') && req1.includes('假设港口甲')); assert.equal(req1.includes(second), false); assert.equal(req1.includes('城内乙'), false); assert.equal(req1.includes('假设城内乙'), false); assert.equal(req1.includes('优先指第一项'), false)
    // 同一会话下一次没有选中任何试改：旧选中甲不因会话历史继续随行，最近修改的乙也不被擅选。
    const r2 = await send(h.agent, { workId: w, conversationId: r1.conversationId, currentParagraphId: p, text: '先不管试改，聊聊窗外。', selectedTrialId: null }, ['好，只聊窗外。']); assert.equal(r2.run.status, 'done', JSON.stringify(r2.run.error)); const req2 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', r2.runId).request_json as string
    for (const forbidden of [first, second, '港口甲改动', '城内乙改动', '假设港口甲', '假设城内乙']) assert.equal(req2.includes(forbidden), false, '未选中时不应带入：' + forbidden)
    // 改点乙后请求确实收到乙；换到另一本书仍拿甲的对象来发必须拒绝，不能误用到别的作品。
    const r3 = await send(h.agent, { workId: w, currentParagraphId: p, text: '这几处照乙的可能来看', selectedTrialId: second }, ['收到，只看城内乙。']); assert.equal(r3.run.status, 'done'); const req3 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', r3.runId).request_json as string
    assert.ok(req3.includes(second) && req3.includes('城内乙改动') && req3.includes('假设城内乙')); assert.equal(req3.includes(first), false); assert.equal(req3.includes('港口甲改动'), false)
    const other = h.works.createWork({ title: '另一部合成书' }).workId; assert.throws(() => h.agent.sendChat({ workId: other, text: '看这几处', selectedTrialId: first }), (e: any) => e.code === 'TRIAL_NOT_FOUND'); assert.equal(h.store.all('SELECT id FROM runs WHERE work_id=?', other).length, 0)
    // 选中版本一旦搁置，也不得静默改用仍 active 的乙。
    h.r43.trials.shelve(first); assert.throws(() => h.agent.sendChat({ workId: w, text: '还看刚才那版', selectedTrialId: first }), (e: any) => e.code === 'TRIAL_NOT_ACTIVE'); assert.equal(h.store.all('SELECT id FROM runs WHERE work_id=? AND status=?', w, 'running').length, 0)
  } finally { h.close() }
})

test('B5 排除假设后旧摘要与解读失效：新取材、候选、推演和重试都不再收到，旧记录仍可主动回看', async () => {
  const originalText = '她走出家门。'; let target = ''; const exploreInputs: string[] = []
  const exFake = new FakeLlm((input: any) => { exploreInputs.push(JSON.stringify(input)); return JSON.stringify({ paragraphs: [{ targetId: target, text: '春天来了。她去了月海港。' }], note: '合成候选' }) })
  const h = makeR43Harness({ exploreLlm: exFake, postRead: false, mainQueue: [], config: { candidateExecution: 'autonomous' } }); try {
    const w = h.works.createWork({ title: '候船合成书' }).workId, p = h.works.getSnapshot(w).chapters[0].paragraphs[0].id; target = p; h.works.saveParagraph(w, p, originalText)
    const t = h.r43.trials.create(w, { name: '调整去处' }); h.r43.trials.addChange(t.id, { kind: 'paragraph', paragraphId: p, after: '春天来了。她去了月海港。' }); const t2 = h.r43.trials.addChange(t.id, { kind: 'hypothesis', label: '是否逃走', description: '假设梦中见到的琥珀船长是她父亲。' }); const hid = t2.changes.find((c: any) => c.kind === 'hypothesis').id
    const modelReply = JSON.stringify({ summary: '旧摘要-留意琥珀船长的身份', impacts: [{ title: '旧解读-琥珀船长', claim: '旧解读-琥珀船长可能是她父亲，影响逃走动机。', kind: 'doubt', classification: 'uncertain', basis: [{ paragraphId: p, quote: '她走出家门' }], alternatives: ['也可能只是陌生人'], counterevidence: [], confidence: 'possible', opportunity: false }], uncertainties: ['琥珀船长身份未知'], noMaterialImpact: false }); h.queue.push(modelReply)
    const inferred = await h.r43.trials.infer(t.id, { question: '把这两处一起看看' }); assert.equal(inferred.status, 'done', JSON.stringify(inferred)); assert.ok(inferred.analysisId); const currentDigest = h.r43.trials.computeNet(t.id).digest
    const before = h.r43.trials.contextForTask(w, t.id); assert.ok(before.latestAnalysis?.summary.includes('旧摘要') && before.latestAnalysis.summary.includes('琥珀船长'));
    h.r43.trials.excludeChange(t.id, hid)
    const current = h.r43.trials.contextForTask(w, t.id); assert.equal(current.latestAnalysis, null); assert.equal(JSON.stringify(current).includes('琥珀船长'), false); assert.equal(JSON.stringify(current).includes('旧摘要'), false); assert.equal(current.groups.some((g: any) => g.table === 'paragraphs' && JSON.stringify(g).includes('月海港')), true)
    const active = h.r43.trials.activeContext(w); assert.equal(JSON.stringify(active).includes('琥珀船长'), false); assert.equal(JSON.stringify(active).includes('旧摘要'), false)
    const ins = h.r43.changes.getInsight(inferred.insightIds[0]); assert.equal(ins.status, 'stale'); assert.equal(h.r43.changes.listInsights(w).some((i: any) => i.id === ins.id), false); assert.equal(h.r43.changes.listInsights(w, { includeStale: true }).some((i: any) => i.id === ins.id), true, '旧解读仍可由作者主动回看但不能当现行')
    const oldAnalysis = h.r43.changes.getAnalysis(inferred.analysisId); assert.equal(oldAnalysis.status, 'superseded'); assert.ok(oldAnalysis.result.summary.includes('旧摘要') && oldAnalysis.result.summary.includes('琥珀船长')); assert.notEqual(current.digest, currentDigest)
    // 排除后新派候选：实际模型输入只含当前选中净变化，不带被排除的假设或旧推演摘要。
    const started = h.explore.createBatch({ workId: w, scope: 'paragraph', targetParagraphId: p, versions: 1, instruction: '只按当前选中的内容试写', trialId: t.id }); const batch = await h.explore.waitForBatch(started.batch.id, 6000); assert.equal(batch.status, 'done', JSON.stringify(batch.candidates?.[0])); const seen = exploreInputs.join('\n'); assert.ok(seen.includes('月海港')); for (const forbidden of ['琥珀船长', '旧摘要', '是她父亲', '旧解读']) assert.equal(seen.includes(forbidden), false, '排除后新请求仍含失效材料：' + forbidden)
    // 对话所选同一试改也只收到现行净变化；被排除内容不再从旧摘要或旧缓存回来。
    const chat = await send(h.agent, { workId: w, currentParagraphId: p, text: '把这几处一起看看', selectedTrialId: t.id }, ['已按现行选中项查看。']); assert.equal(chat.run.status, 'done', JSON.stringify(chat.run.error)); const req = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', chat.runId).request_json as string; assert.ok(req.includes('月海港')); for (const forbidden of ['琥珀船长', '旧摘要', '是她父亲', '旧解读']) assert.equal(req.includes(forbidden), false, '排除后的对话请求仍含失效材料：' + forbidden)
    assert.equal(h.works.getSnapshot(w).chapters[0].paragraphs[0].text, originalText)
  } finally { h.close() }
})

test('B5 排除后不许失败旧稿靠重试缓存续发：重试在调用模型前拒绝，既有记录与用量保留', async () => {
  let target = '', calls = 0
  const exFake = new FakeLlm(() => { calls++; if (calls === 1) return { error: { message: '合成受控失败', code: 'SYNTHETIC_FAIL' } }; return JSON.stringify({ paragraphs: [{ targetId: target, text: '不应发出的旧稿' }], note: '不应重发' }) })
  const h = makeR43Harness({ exploreLlm: exFake, postRead: false, config: { candidateExecution: 'autonomous' } }); try {
    const w = h.works.createWork({ title: '重试失效合成书' }).workId, p = h.works.getSnapshot(w).chapters[0].paragraphs[0].id; target = p; h.works.saveParagraph(w, p, '她走出家门。')
    const t = h.r43.trials.create(w, { name: '将排除前提' }); h.r43.trials.addChange(t.id, { kind: 'paragraph', paragraphId: p, after: '临时条件改动。' }); const t2 = h.r43.trials.addChange(t.id, { kind: 'hypothesis', label: '待排除假设', description: '琥珀船长暗号假设。' }); const hid = t2.changes.find((c: any) => c.kind === 'hypothesis').id
    const started = h.explore.createBatch({ workId: w, scope: 'paragraph', targetParagraphId: p, versions: 1, instruction: '按临时条件试写。', trialId: t.id }); const failed = await h.explore.waitForBatch(started.batch.id, 5000); assert.equal(failed.candidates[0].status, 'failed'); assert.equal(calls, 1)
    h.r43.trials.excludeChange(t.id, hid)
    h.explore.retryCandidate(failed.candidates[0].id, { opId: 'op_explicit_retry_after_premise_change' }); const after = await h.explore.waitForBatch(started.batch.id, 5000)
    assert.equal(calls, 1, '前提已变后重试不得再调用模型'); assert.equal(after.candidates[0].status, 'failed'); assert.match(String(after.candidates[0].error || ''), /临时版本已被修改|失效材料/); assert.equal(h.works.getSnapshot(w).chapters[0].paragraphs[0].text, '她走出家门。')
  } finally { h.close() }
})

