import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

const terminal = ['done', 'failed', 'cancelled', 'unknown']

function setupTrial(h: any, wid: string, pid: string) {
  const dim = h.r43.openWorld.proposeDimension(wid, { name: '渡口旧灯读法', meaning: '渡船离岸以后，旧灯仍亮着可能只是守夜人的习惯，不代表船会回头；不能把旧灯当作渡船仍在等待的证据。', appliesTo: ['渡船', '旧灯'], validTime: '离岸后的夜晚', unknownPolicy: '未说明为何亮灯时保持未知', source: 'author', retain: true })
  const method = h.r43.learning.saveMethod(wid, { title: '离岸旧灯核对法', purpose: '核对渡船离岸后旧灯仍亮是否代表船等待，分开灯的习惯与船实际去向。', applicability: '临时版本假设渡船已离岸且旧灯仍亮时', materialsNeeded: ['离岸前后的正式原文'], steps: ['先标正式原句中的离岸状态，再记录旧灯仍亮的描述', '对照守夜人的习惯与渡船去向，不能把旧灯直接当等待证据', '缺少去向记录就保留未知'] })
  const t = h.r43.trials.create(wid, { name: '离岸旧灯试改', hypothesis: '如果渡船已经离岸，旧灯为什么仍亮着？' })
  const changed = h.r43.trials.addChange(t.id, { kind: 'paragraph', paragraphId: pid, after: '临时试改：渡船已经离岸，旧灯仍亮着。', reason: '只在临时版本试改' })
  const hyp = h.r43.trials.addChange(t.id, { kind: 'hypothesis', label: '离岸后旧灯仍亮', description: '只把离岸和旧灯仍亮作为可能，不断言守夜人身份。', affects: [{ kind: 'paragraph', id: pid }] })
  const withExcluded = h.r43.trials.addChange(t.id, { kind: 'hypothesis', label: 'EXCLUDED_船没有离岸', description: 'EXCLUDED_已排除的另一种假设绝不能送给模型。' }); const excludedId = withExcluded.changes[withExcluded.changes.length - 1].id; h.r43.trials.excludeChange(t.id, excludedId); const excluded = { id: excludedId }
  return { dim, method, t, changed, hyp, excluded }
}

test('R44-C 面板临时版本→独立多版：仅选中净变化作创作条件，获准维度和方法同入请求；排除/后改不污染冻结上下文', async () => {
  const seen: any[] = []; let target = ''
  const flm = new FakeLlm((input: any) => {
    assert.equal(String(input.purpose), 'storyos_candidate_agent'); seen.push(input); const all = JSON.stringify(input); assert.ok(all.includes('离岸旧灯试改') && all.includes('临时试改：渡船已经离岸，旧灯仍亮着。') && all.includes('离岸后旧灯仍亮')); assert.ok(all.includes('渡口旧灯读法') && all.includes('离岸旧灯核对法')); assert.ok(all.includes('再对照守夜人的习惯') || all.includes('守夜人的习惯与渡船去向')); assert.equal(all.includes('EXCLUDED_船没有离岸'), false); assert.equal(all.includes('EXCLUDED_已排除'), false)
    const seat = /候选席位 (\d+)\/(\d+)/.exec(all)?.[1] || '1'; return JSON.stringify({ paragraphs: [{ targetId: target, text: seat === '1' ? '按这种可能写的克制版：渡船离岸后，旧灯仍亮着，她只记下灯与船的方向。' : '按这种可能写的触觉版：她摸着潮凉的灯沿，想起渡船已经离岸，旧灯却仍未熄。' }], note: '只以选中的离岸与旧灯可能为条件，不写成事实。' })
  })
  const h = makeR43Harness({ exploreLlm: flm, postRead: false, config: { candidateExecution: 'autonomous' } })
  try {
    const w = h.works.createWork({ title: '临时版本到多版合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, '正式原稿：渡船靠岸以后，旧灯在渡口亮着。'); const fixture = setupTrial(h, w.workId, target)
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 2, directions: ['克制版：只写离岸与旧灯仍亮。', '触觉版：从灯沿潮凉写离岸后的旧灯。'], instruction: '就按当前试改的这几处可能各写一版；这是试写，不是把假设写成正式事实，保留两种写法。', trialId: fixture.t.id }); const done = await h.explore.waitForBatch(started.batch.id, 5000)
    assert.equal(done.status, 'done'); assert.equal(done.candidates.every((c: any) => c.status === 'done'), true); assert.equal(seen.length, 2); assert.deepEqual([...new Set(done.candidates.map((c: any) => c.finalText))].length, 2)
    const batchRow = h.store.one('SELECT meta_json FROM batches WHERE id=?', started.batch.id), bm = JSON.parse(batchRow.meta_json); assert.equal(bm.trialId, fixture.t.id); assert.ok(Array.isArray(bm.trialSnapshot.groups) && bm.trialSnapshot.groups.some((g: any) => g.table === 'paragraphs' && JSON.stringify(g).includes('临时试改：渡船已经离岸'))); assert.equal(JSON.stringify(bm.trialSnapshot).includes('EXCLUDED_船没有离岸'), false)
    // 批次派发后再改动临时版本，不改变已冻结给这一批的输入；正式稿仍原封不动。
    h.r43.trials.addChange(fixture.t.id, { kind: 'hypothesis', label: '后来加的版本内变化', description: 'NOT_IN_FROZEN_BATCH_后来变化' }); assert.equal(JSON.stringify(h.store.one('SELECT meta_json FROM batches WHERE id=?', started.batch.id).meta_json).includes('NOT_IN_FROZEN_BATCH'), false); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '正式原稿：渡船靠岸以后，旧灯在渡口亮着。')
    // 普通候选不传 trialId 时不自动夹带临时版本，不把试改变成默认写作事实。
    const plain = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 1, instruction: '不参考任何试改，只按正式原稿写这一段。' }); await h.explore.waitForBatch(plain.batch.id, 5000); const plainReq = JSON.stringify(flm.calls.find((c: any) => JSON.stringify(c.input).includes('不参考任何试改'))?.input || {}); assert.equal(plainReq.includes('临时试改：渡船已经离岸') || plainReq.includes('如果渡船已经离岸，旧灯为什么仍亮着？') || plainReq.includes('离岸旧灯试改'), false, '不带 trialId 的正常候选不夹带临时版本内容（作者主动保留的获准方法仍可按相关性进入）'); assert.equal(JSON.parse(h.store.one('SELECT meta_json FROM batches WHERE id=?', plain.batch.id).meta_json).trialSnapshot, undefined)
  } finally { h.close() }
})

