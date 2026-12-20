import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeR43Harness } from '../r43/r43-harness.ts'
import { FakeLlm, candidateFake } from '../helpers/fake-llm.ts'
import { StoryAPI } from '../../src/host/api.ts'

async function withApi(h: any, fn: (call: (method: string, path: string, body?: any) => Promise<any>) => Promise<void>) {
  const api = new StoryAPI({ works: h.works, world: h.world, library: h.library, explore: h.explore, agent: h.agent, llm: h.llm, config: {}, version: 'r44-test', bootInfo: {}, r43: h.r43 } as any)
  const server = createServer((req, res) => { void api.handle(req, res) }); await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); const port = (server.address() as AddressInfo).port
  try { await fn(async (method, path, body) => { const r = await fetch('http://127.0.0.1:' + port + '/storyos/api' + path, { method, headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return await r.json() }) } finally { await new Promise<void>(r => server.close(() => r())) }
}

test('R44-D 两版各有清楚独立方向与共同边界：实际请求逐版隔离、成稿可辨、空稿/错目标/未完成被挡住；同批另一版不因单版重试重发', async () => {
  let seat2Calls = 0
  const ex = new FakeLlm(async (input: any) => {
    const p = String(input.purpose || ''); const flat = JSON.stringify(input.messages || []); const seat = Number(/候选席位 (\d+)\/(\d+)/.exec(flat)?.[1] || 1); const target = /TARGET (p_[a-z0-9]+)/.exec(flat)?.[1] || null
    if (p.endsWith('candidate_agent')) {
      // R47：每版由同一自主写稿端独立完成。第二版首次尝试持续只交空稿，经一次同版修复仍不合格后失败；重试时才交出完整成稿。
      if (seat === 2) { seat2Calls++; if (seat2Calls <= 2) return JSON.stringify({ paragraphs: [{ targetId: target, text: '' }], note: '空稿失误' }) }
      return JSON.stringify({ paragraphs: [{ targetId: target, text: seat === 1 ? '藏住版定稿：她垂眼听着三下敲桌，手指没有停，谁也不知道她是否认出。' : '露一点版定稿：她听见三下敲桌，眼神一变，又很快垂下去。' }], keepReason: '', note: seat === 1 ? '只走藏住方向，保留未知动机' : '只走露一点方向，不公开父亲身份' })
    }
    return '默认'
  })
  const h = makeR43Harness({ exploreLlm: ex, postRead: false }); try {
    const w = h.works.createWork({ title: '合成两版视角' }); const wid = w.workId; h.works.saveParagraph(wid, w.paragraphId, '第八章原稿：报信人敲了三下桌面，她没有抬头。')
    const common = '共同边界：只改写这一段，不改正文，不写死她是否认出父亲，保留未知动机。'
    assert.throws(() => h.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: common, directions: ['只有一个方向'] }), (e: any) => e.code === 'BAD_DIRECTIONS')
    assert.throws(() => h.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: common, directions: ['有效方向', '   '] }), (e: any) => e.code === 'EMPTY_DIRECTION')
    const d1 = 'DIRECTION_HIDE_R44：藏住——只写她克制地听，读者不能确定她是否知道。'; const d2 = 'DIRECTION_REVEAL_R44：露一点——只给读者一条可见反应线索，不公开父亲身份。'
    const started = h.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: common, directions: [d1, d2] }); assert.equal(started.batch.candidates[0].direction, d1); assert.equal(started.batch.candidates[1].direction, d2)
    const first = await h.explore.waitForBatch(started.batch.id, 8000); const c1 = first.candidates[0], c2 = first.candidates[1]; assert.equal(c1.status, 'done'); assert.equal(c2.status, 'failed'); assert.ok(['EMPTY_CANDIDATE', 'CANDIDATE_INCOMPLETE'].includes(c2.errorCode), String(c2.errorCode)); assert.match(c2.error, /空|遗漏|没有段落|不完整/); assert.match(c1.finalText, /藏住版定稿/); assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '第八章原稿：报信人敲了三下桌面，她没有抬头。')
    const c1CallsBeforeRetry = h.explore.candidateView(c1.id, { includeTrace: true }).llmCalls.length; assert.equal(c1CallsBeforeRetry, 1, '第一版一次自主调用即成稿，重试第二版不能重发它')
    // 只重试失误的第二版；第一版保留首次成稿、用量、调用记录，不重发。
    const retried = h.explore.retryCandidate(c2.id); assert.equal(retried.attempt, 2); const second = await h.explore.waitForBatch(started.batch.id, 8000); assert.equal(second.status, 'done', JSON.stringify(second.candidates)); const c2done = second.candidates[1]; assert.equal(c2done.status, 'done'); assert.equal(c2done.attempt, 2); assert.match(c2done.finalText, /露一点版定稿/); assert.doesNotMatch(c2done.finalText, /藏住版/); assert.equal(second.candidates[0].finalText, c1.finalText, '已完成第一版不被改写或重跑'); assert.equal(h.explore.candidateView(c1.id, { includeTrace: true }).llmCalls.length, c1CallsBeforeRetry); assert.equal(h.explore.candidateView(c2.id, { includeTrace: true }).attempts.length, 2); assert.equal(h.explore.candidateView(c2.id, { includeTrace: true }).attempts[0].status, 'failed'); assert.equal(h.explore.candidateView(c2.id, { includeTrace: true }).attempts[1].status, 'done')
    // 逐版实际请求：只看到共同边界和自己的方向，不含兄弟方向/成稿。
    const tr1 = h.explore.candidateView(c1.id, { includeTrace: true }); const tr2 = h.explore.candidateView(c2.id, { includeTrace: true }); const req1 = JSON.stringify(tr1.llmCalls.map((l: any) => l.request)); const req2 = JSON.stringify(tr2.llmCalls.map((l: any) => l.request)); assert.ok(req1.includes('DIRECTION_HIDE_R44') && req1.includes('只改写这一段，不改正文，不写死她是否认出父亲')); assert.ok(!req1.includes('DIRECTION_REVEAL_R44') && !req1.includes('露一点版')); assert.ok(req2.includes('DIRECTION_REVEAL_R44') && req2.includes('只改写这一段，不改正文，不写死她是否认出父亲')); assert.ok(!req2.includes('DIRECTION_HIDE_R44') && !req2.includes('藏住版')); assert.ok(tr1.llmCalls.some((l: any) => String(l.purpose).endsWith('candidate_agent') && String(l.responseText).includes('藏住版定稿'))); assert.ok(tr2.llmCalls.some((l: any) => String(l.purpose).endsWith('candidate_agent') && JSON.stringify(l.request).includes('DIRECTION_REVEAL_R44') && String(l.responseText).includes('露一点版定稿'))); assert.equal(tr1.llmCalls.filter((l: any) => String(l.purpose).endsWith('candidate_agent')).length, 1, '第一版只实际成稿一次'); assert.equal(tr2.llmCalls.filter((l: any) => String(l.purpose).endsWith('candidate_agent')).length, 3, '第二版首次空稿用尽一次同版修复后失败，重试另起一次实际成稿；第一版不被重发'); assert.equal(tr2.llmCalls.filter((l: any) => String(l.responseText || '').includes('露一点版定稿')).length, 1)
    // 章后变化跟随本版：各自阅读只收到本版正文，不用兄弟稿。
    h.queue.push((input: any) => { const text = JSON.stringify(input); assert.ok(text.includes(c1.finalText) && !text.includes(c2done.finalText)); return JSON.stringify({ summary: '藏住版只写克制倾听，不透露是否知情。', changes: [{ kind: 'image', summary: '垂眼听敲桌，手指未停', quote: '她垂眼听着三下敲桌，手指没有停', readerVisible: true }], noChangeReason: '' }) })
    h.queue.push((input: any) => { const text = JSON.stringify(input); assert.ok(text.includes(c2done.finalText) && !text.includes(c1.finalText)); return JSON.stringify({ summary: '露一点版让读者先看到眼神变化。', changes: [{ kind: 'knowledge', summary: '读者先看见她神色一变', quote: '眼神一变，又很快垂下去', holders: [], readerVisible: true }], noChangeReason: '' }) })
    const a1 = await h.r43.changes.analyzeCandidate(c1.id); const a2 = await h.r43.changes.analyzeCandidate(c2.id); assert.equal(a1.status, 'done'); assert.equal(a2.status, 'done'); assert.equal(a1.result.changes[0].quote.includes('垂眼听着三下敲桌'), true); assert.equal(a2.result.changes[0].quote.includes('眼神一变'), true); const l1 = h.r43.changes.listAnalyses(wid, { kind: 'candidate_changes' }).filter((a: any) => a.candidateId === c1.id); const l2 = h.r43.changes.listAnalyses(wid, { kind: 'candidate_changes' }).filter((a: any) => a.candidateId === c2.id); assert.equal(l1.length, 1); assert.equal(l2.length, 1); assert.notEqual(l1[0].id, l2[0].id); assert.ok(!JSON.stringify(l1[0].result).includes('眼神一变')); assert.ok(!JSON.stringify(l2[0].result).includes('手指没有停'))
  } finally { h.close() }
})
