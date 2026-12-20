import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
import { normalizeCandidateOutput, assertSingleCandidateDelivery } from '../../src/host/explore-service.ts'

const invalid = JSON.stringify({ paragraphs:[{targetId:'wrong-target',text:'应保留的草稿'}] })
const seatText = (input: any) => (input.messages || []).map((m: any) => typeof m.content === 'string' ? m.content : (m.content || []).map((b: any) => b.text || '').join('')).join('\n')
const seatOf = (input: any) => Number(/候选席位 (\d+)\/\d+/.exec(seatText(input))?.[1] || 0)
const modelText = (input: any) => (input.messages || []).map((m: any) => typeof m.content === 'string' ? m.content : (m.content || []).map((b: any) => b.text || '').join('')).join('\n')

function parsePlan(id: string) { return { targets: [{ paragraphId: id, chapterId: 'chapter_x', version: 1, text: '旧段原句。', orderIndex: 1 }], anchorChapterId: 'chapter_x', anchorAfterParagraphId: id, rewrite: true, scope: 'paragraph' } }

test('R49 正文可出现编号方案，实际返回多份结构化稿件仍拒绝', () => {
  const plan = parsePlan('p_target')
  const text = '会议纪要上只写了两行。\n方案A：拆桥。\n方案B：封路。\n她把纸翻过来，背面写着父亲的名字。'
  const raw = JSON.stringify({paragraphs:[{targetId:'p_target',text}]})
  const parsed = normalizeCandidateOutput(raw,plan)
  assert.equal(parsed.text,text)
  assert.doesNotThrow(()=>assertSingleCandidateDelivery(parsed,raw))
  const topArray = JSON.stringify({ versions: [{ text: '甲' }, { text: '乙' }] }); assert.throws(() => assertSingleCandidateDelivery({ paragraphs: [{ targetId: 'p_target', text: '甲' }], note: '', keepReason: '', structured: true, raw: topArray, text: '甲' }, topArray), (e: any) => e.code === 'CANDIDATE_MULTIPLE_DELIVERIES')
})

test('R44-D 自主候选：模型自定先读、后存自己的草稿、再收束；另一版可直接交稿，没有固定阶段或每阶段轮次表', async () => {
  const seen = new Map<number, number>(); let target = ''
  const llm = new FakeLlm((input: any) => {
    assert.equal(String(input.purpose), 'storyos_candidate_agent'); const seat = seatOf(input); const n = (seen.get(seat) || 0) + 1; seen.set(seat, n)
    if (seat === 2) return n === 1 ? JSON.stringify({ paragraphs: [{ targetId: target, text: '露一点版直接成稿：她听见敲桌，眼光微动，又垂下去。' }], note: '已有上下文足够，直接写一版' }) : ''
    if (n === 1) { assert.ok(Array.isArray(input.tools) && input.tools.some((t: any) => t.name === 'storyos_candidate_checkpoint')); return { text: '', toolCalls: [{ id: 'call_read_first', name: 'storyos_read_paragraph', arguments: JSON.stringify({ paragraphId: target }) }] } }
    if (n === 2) { assert.ok(modelText(input).includes('旧段原句。')); return { text: '', toolCalls: [{ id: 'call_own_draft', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: '只属于本版的草稿：先写下她按住信纸的潮凉。' }) }] } }
    if (n === 3) { assert.ok(modelText(input).includes('本版私有工作台')); return JSON.stringify({ paragraphs: [{ targetId: target, text: '藏住版定稿：她垂眼听着三下敲桌，把没寄出的信往袖里收了收。' }], keepReason: '保留敲桌与未寄出的信，只写可见动作。' }) }
    throw new Error('unexpected candidate call ' + n)
  })
  const h = makeR43Harness({ exploreLlm: llm, config: { candidateExecution: 'autonomous', maxModelCallsPerCandidate: 8 } })
  try {
    const w = h.works.createWork({ title: '自主执行合成书' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, '旧段原句。')
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 2, instruction: '一版藏住，一版露一点，自定做法，只交本版。' }); const b = await h.explore.waitForBatch(started.batch.id, 5000)
    assert.equal(b.status, 'done'); assert.equal(b.candidates.every((c: any) => c.status === 'done'), true); assert.deepEqual([...seen.entries()].sort(), [[1, 3], [2, 1]], '第一版自选三步，第二版首次直接交稿；无统一固定阶段')
    assert.equal(llm.calls.every((c: any) => c.purpose === 'storyos_candidate_agent'), true)
    const c1 = b.candidates.find((c: any) => c.idx === 1), c2 = b.candidates.find((c: any) => c.idx === 2)
    assert.equal(c1.draft, '只属于本版的草稿：先写下她按住信纸的潮凉。'); assert.match(c1.finalText, /藏住版定稿/); assert.equal(c1.revised, 1); assert.equal(c1.keepReason, '保留敲桌与未寄出的信，只写可见动作。'); assert.equal(c2.draft, c2.finalText); assert.match(c2.finalText, /露一点版直接成稿/); assert.equal(c2.revised, 0); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '旧段原句。')
    const trace = h.explore.candidateView(c1.id, { includeTrace: true }); assert.deepEqual([...new Set(trace.toolCalls.map((t: any) => t.name))].sort(), ['storyos_candidate_checkpoint', 'storyos_read_paragraph']); assert.equal(trace.llmCalls.length, 3); assert.equal(trace.materialAudit.actual.permissions.allCallsReadOnly, true); assert.equal(trace.materialAudit.actual.calls.length, 1, '私有工作台不算外部取材'); assert.equal(trace.materialAudit.actual.workspaceActions.length, 1); assert.match(trace.materialAudit.preview.basis, /candidate_agent/); assert.equal(trace.materialAudit.preview.requestCallId, trace.llmCalls[0].id); assert.equal((c1.usage.totalTokens || 0), 90)
  } finally { h.close() }
})

test('R44-D 不可自动修好的第二版只失败该版：有效第一版保留，批次如实部分完成；作者重试仅重发第二版并保留旧交付', async () => {
  const seen = new Map<number, number>(); let target = '', acceptSecond = false
  const llm = new FakeLlm((input: any) => {
    assert.equal(String(input.purpose), 'storyos_candidate_agent'); const seat = seatOf(input); const n = (seen.get(seat) || 0) + 1; seen.set(seat, n)
    if (seat === 1) return JSON.stringify({ paragraphs: [{ targetId: target, text: '保留的成功版本：雨停之后，她只把信往茶碗边压了压。' }] })
    if (seat === 2 && !acceptSecond) return invalid
    return JSON.stringify({ paragraphs: [{ targetId: target, text: '重试后的干净成稿：她手贴碗沿，信纸角的潮意慢慢散开。' }] })
  })
  const h = makeR43Harness({ exploreLlm: llm, config: { candidateExecution: 'autonomous', maxModelCallsPerCandidate: 6, maxDeliveryRepairs: 1 } })
  try {
    const w = h.works.createWork({ title: '只失败失误版' }); target = w.paragraphId; h.works.saveParagraph(w.workId, target, '旧段原稿。')
    const started = h.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: target, versions: 2, instruction: '两版各一份，必须成功版本保留。' }); const b1 = await h.explore.waitForBatch(started.batch.id, 5000)
    const c1 = b1.candidates.find((c: any) => c.idx === 1), c2 = b1.candidates.find((c: any) => c.idx === 2)
    assert.equal(c1.status, 'done'); assert.equal(c2.status, 'failed'); assert.equal(c2.errorCode, 'CANDIDATE_OUT_OF_SCOPE'); assert.equal(c2.draft, invalid); assert.equal(c2.finalText, null); assert.equal(c2.usage.totalTokens, 60); assert.equal(b1.status, 'partial', '一版失败一版成功绝不标整批 done'); assert.deepEqual([...seen.entries()].sort(), [[1, 1], [2, 2]])
    acceptSecond = true; const retry = h.explore.retryCandidate(c2.id); assert.equal(retry.attempt, 2); const b2 = await h.explore.waitForBatch(started.batch.id, 5000)
    const c1After = b2.candidates.find((c: any) => c.idx === 1), c2After = b2.candidates.find((c: any) => c.idx === 2)
    assert.equal(c1After.status, 'done'); assert.equal(c1After.attempt, 1); assert.equal(c1After.updatedAt, c1.updatedAt); assert.equal(c1After.usage.totalTokens, 30); assert.equal(c2After.status, 'done'); assert.equal(c2After.attempt, 2); assert.match(c2After.finalText, /^重试后的干净成稿/); assert.equal(c2After.draft, invalid); assert.equal(c2After.revised, 1); assert.equal(c2After.usage.totalTokens, 90); assert.equal(b2.status, 'done'); assert.deepEqual([...seen.entries()].sort(), [[1, 1], [2, 3]], '重试仅第二版新增一次，第一版和先前失败/修正调用不重放')
  } finally { h.close() }
})
