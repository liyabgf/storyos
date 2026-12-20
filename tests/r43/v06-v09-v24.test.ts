import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from './r43-harness.ts'
import { send, scriptedTool } from './harness.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

function guidedCandidateLlm(_planText: string, _farFact: string) {
  return new FakeLlm((input: any) => {
    const p = String(input.purpose || 'noop'); const messages = input.messages || []
    if (p === 'storyos_candidate_agent') {
      const hasTool = messages.some((m: any) => m.role === 'tool')
      if (!hasTool) return { toolCalls: [{ id: 're_read_1', name: 'storyos_read_chapter', arguments: JSON.stringify({ chapterId: 'PLACEHOLDER_FAR' }) }] }
      const t = /TARGET (p_[a-z0-9]+)/.exec(JSON.stringify(messages))?.[1] || null
      return JSON.stringify({ paragraphs: [{ targetId: t, text: '修订稿：风停了，钟楼里那把备用钥匙仍藏在第三层。' }], keepReason: '', note: '由本版实际回查远处章节后写成' })
    }
    return '默认回复'
  })
}

test('V08 复读发现只靠回查才能补的远处证据缺口：复读与修订都可只读回查，再用真实原文改稿', async () => {
  const h = makeR43Harness({ postRead: false })
  try {
    const w = h.works.createWork({ title: '合成远处证据' }); h.works.saveParagraph(w.workId, w.paragraphId, '站台风很大，她把信攥紧。'); const p = w.paragraphId
    const farChapter = h.works.createChapter(w.workId, { title: '远处第十九章' }).chapterId; const farFact = '钟楼里那把备用钥匙仍藏在第三层。'; const farP = h.works.addParagraph(w.workId, farChapter, { text: '遥远后章写着：' + farFact }).paragraphId
    const llm = guidedCandidateLlm('构思：写她的克制与紧张。', farFact)
    // 测试专用脚本给远处章节真实 ID；不改产品流程。
    ;(llm as any).handler = new Proxy((llm as any).handler, { apply(target, thisArg, args) { const out = target(...args); if (out && out.toolCalls) for (const tc of out.toolCalls) tc.arguments = tc.arguments.replace('PLACEHOLDER_FAR', farChapter); return out } })
    const explore = new ExploreService(h.svc as any, llm as any, { maxModelCallsPerCandidate: 8 }); h.r43.changes.postReadEnabled = false
    try {
      const created = explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: p, versions: 1, instruction: '改写这一段，让克制与紧张更具体。' })
      const batch = await explore.waitForBatch(created.batch.id, 8000); assert.equal(batch.status, 'done'); const c = batch.candidates[0]; assert.equal(c.finalText, '修订稿：风停了，钟楼里那把备用钥匙仍藏在第三层。')
      const trace = explore.candidateView(c.id, { includeTrace: true }); const tcalls = trace.toolCalls; assert.ok(tcalls.some((t: any) => t.name === 'storyos_read_chapter' && t.args.chapterId === farChapter && !t.isError), '写稿端实际回查后章，不是假装已知'); assert.equal(trace.llmCalls.length, 2, '实际一次回查 + 一次成稿，不靠固定阶段凑轮次'); assert.equal(trace.llmCalls[0].purpose, 'candidate_agent')
      // 首轮尚未拿到远处原文；只读工具回执进入下一次真实写稿请求，最终成稿实际使用该句。
      const firstReq = JSON.stringify(trace.llmCalls[0].request); const secondReq = JSON.stringify(trace.llmCalls[1].request); assert.ok(!firstReq.includes(farFact), '首轮请求不应凭记忆预先写入远处原文'); assert.ok(secondReq.includes(farFact), '工具回传的远处原文进入后续成稿请求'); assert.equal(c.delivery?.state, 'delivered')
      assert.ok(trace.toolCalls.filter((t: any) => t.name === 'storyos_read_chapter').every((t: any) => t.readOnly), '候选回查只读，不能写正式稿'); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '站台风很大，她把信攥紧。')
    } finally { explore.cancelAll() }
  } finally { h.close() }
})

test('V08 真实预算修复回归：单段自足候选的复读/修订不开放远程工具，四次调用内完成不被工具轮耗尽预算', async () => {
  const h = makeR43Harness({ postRead: false }); try {
    const w = h.works.createWork({ title: '单段预算回归' }); h.works.saveParagraph(w.workId, w.paragraphId, '原有这一句。'); let seen: any[] = []
    const scripted = new FakeLlm((input: any) => { const p = String(input.purpose || ''); seen.push({ purpose: p, tools: (input.tools || []).map((t: any) => t.name) }); if (p === 'storyos_candidate_agent') return JSON.stringify({ paragraphs: [{ targetId: w.paragraphId, text: '第一句：更稳的新稿。' }], keepReason: '只改现有段落，不需远查；保留结构，只压一词。', note: '直接成稿' }); return '默认' })
    const explore = new ExploreService(h.svc as any, scripted as any, { maxModelCallsPerCandidate: 10 }); try {
      const r = explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 1, instruction: '改写这一段' }); const b = await explore.waitForBatch(r.batch.id, 8000); assert.equal(b.status, 'done', b.error || JSON.stringify(b)); assert.equal(b.candidates[0].finalText, '第一句：更稳的新稿。'); assert.equal(scripted.calls.length, 1, '自足单段一次实际成稿即交付，不因无关工具轮消耗十次预算'); assert.equal(explore.candidateView(b.candidates[0].id, { includeTrace: true }).llmCalls.length, 1)
      assert.equal(seen[0].purpose, 'storyos_candidate_agent'); assert.ok(seen[0].tools.includes('storyos_find_text'), '只读查证能力仍在，是否需要由模型按任务自行决定')
    } finally { explore.cancelAll() }
  } finally { h.close() }
})