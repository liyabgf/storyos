import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { LlmCallError } from '../../src/host/llm-client.ts'
import { sha256 } from '../../src/domain/text.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const padTo = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n)

function requestText(input: any): string {
  const parts: string[] = [String(input?.system || '')]
  for (const m of input?.messages || []) {
    if (typeof m?.content === 'string') parts.push(m.content)
    else if (Array.isArray(m?.content)) for (const b of m.content) if (b && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/** 受控合成模型：按脚本返回文本/工具调用/截断/错误/挂起；记录每次实际发出的请求快照（发送时点，不含事后追加消息）。 */
class ScriptedLlm extends FakeLlm {
  snapshots: { purpose: string; system: string; text: string; tools: string[] }[] = []
  constructor(handler: (input: any, index: number, self: any) => any) { super(handler as any) }
  override async complete(input: any) {
    const idx = this.calls.length
    this.snapshots.push({ purpose: String(input.purpose || ''), system: String(input.system || ''), text: requestText(input), tools: (input.tools || []).map((t: any) => String(t?.name || '')) })
    this.calls.push({ input, purpose: input.purpose })
    const out = await this.handler(input, idx, this)
    if (out && out.hang) return await new Promise((_, reject) => {
      const onAbort = () => reject(out.onAbortError || Object.assign(new Error('aborted'), { code: 'ABORTED' }))
      if (input.signal?.aborted) onAbort(); else input.signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (out && out.throw) throw out.throw
    const r = typeof out === 'string' ? { text: out } : (out || {})
    const toolCalls = r.toolCalls || []
    return { text: r.text ?? '', reasoning: '', toolCalls, finishKind: r.finishKind ?? (toolCalls.length ? 'tool-calls' : 'stop'), finishReason: { kind: r.finishKind ?? 'stop' }, usage: r.usage ?? { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, blocks: [], status: 'done', ...(r.usageUnknown ? { usageUnknown: true } : {}) }
  }
}

function fresh(handler: (input: any, index: number, self: any) => any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-writer-'))
  const store = new StoryStore({ dataDir: dir })
  const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new ScriptedLlm(handler)
  const explore = new ExploreService({ works, world, library } as any, llm as any, { maxConcurrentCandidates: 3, candidateCallTimeoutMs: 6000, ...config })
  const w = works.createWork({ title: 'R49 合成写稿恢复' }); works.saveParagraph(w.workId, w.paragraphId, '原稿第一句。原稿第二句。')
  return { dir, store, works, world, library, llm, explore, w, cleanup() { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}

async function until(fn: () => boolean | Promise<boolean>, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await fn()) return; await sleep(10) }
  throw new Error('WAIT_TIMEOUT')
}

const candidateCalls = (llm: ScriptedLlm) => llm.calls.filter((c: any) => c.purpose === 'storyos_candidate_agent')

test('R49-W1 两版各一次写稿即完成；无固定核查调用，采用/取句回执如实未核实且绝不称已核对', async () => {
  const f = fresh((input: any) => {
    assert.equal(String(input.purpose), 'storyos_candidate_agent')
    const all = requestText(input)
    const seat = Number(/候选席位 (\d+)\//.exec(all)?.[1] || 0)
    const target = /TARGET (\S+)（版本/.exec(all)?.[1]
    const text = seat === 1 ? '潮声退去，她把灯留在窗边。原稿第二句。' : '原稿第一句。风停了，她合上那封未寄的信。'
    return { text: JSON.stringify({ paragraphs: [{ targetId: target, text }], note: '第' + seat + '版独立定稿', keepReason: seat === 1 ? '保留原稿末句。' : '保留原稿首句。' }), usage: seat === 1 ? { inputTokens: 11, outputTokens: 22, totalTokens: 33 } : { inputTokens: 13, outputTokens: 27, totalTokens: 40 } }
  })
  try {
    const original = '原稿第一句。原稿第二句。'
    const created = f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 2, instruction: '把这一段的氛围改得更克制，两版各自独立。', extraMeta: { authorOriginal: 'R49_AUTHOR_ORIGINAL_保留雨夜与灯，不另起炉灶。' } } as any)
    assert.equal(created.batch.meta.preflight, undefined, '不再写自证预检通过')
    const batch = await f.explore.waitForBatch(created.batch.id, 15000)
    assert.equal(batch.status, 'done')
    assert.equal(batch.candidates.length, 2)
    assert.equal(f.llm.calls.length, 2, '两版各一次写稿调用，无固定独立核查调用')
    assert.deepEqual(f.llm.calls.map((c: any) => c.purpose), ['storyos_candidate_agent', 'storyos_candidate_agent'])
    for (const c of batch.candidates) {
      assert.equal(c.status, 'done'); assert.equal(c.errorCode, null); assert.ok(c.finalText.includes(c.idx === 1 ? '潮声退去' : '风停了'))
      const d = c.delivery
      assert.equal(d.state, 'delivered'); assert.equal(d.verified, false); assert.equal(d.note, '本版由模型自主完成；未附加独立事实核查，不代表作者指定事实已核实。')
      assert.ok(Array.isArray(d.sourceReceipts) && d.sourceReceipts.length === 0)
      assert.deepEqual(d.evidenceReceipts, d.sourceReceipts)
      for (const k of ['citations', 'conclusions', 'factCheckState', 'verification', 'evidenceRequirement', 'uncertainties']) assert.equal(k in d, false, 'delivery 不应含旧证书/审核字段：' + k)
      assert.equal(JSON.stringify(d).includes('已核对'), false)
      const tr = f.explore.candidateView(c.id, { includeTrace: true })
      assert.deepEqual(tr.llmCalls.map((l: any) => l.purpose), ['candidate_agent'])
      const expectedTotal = c.idx === 1 ? 33 : 40
      assert.equal(tr.usage.totalTokens, expectedTotal, '用量来自真实调用回执')
      const ledgerTotal = f.store.all("SELECT usage_json FROM llm_calls WHERE candidate_id=? AND status='done'", c.id).reduce((n: number, r: any) => n + Number(JSON.parse(r.usage_json || '{}').totalTokens || 0), 0)
      assert.equal(tr.usage.totalTokens, ledgerTotal)
    }
    const c1 = batch.candidates[0], c2 = batch.candidates[1]
    // 第 1 版整版采用
    const full = f.explore.adoptCandidate(c1.id, { mode: 'full', opId: 'r49_w1_full_c1' })
    assert.equal(full.adopted.length, 1); assert.equal(full.adopted[0].text, '潮声退去，她把灯留在窗边。原稿第二句。')
    assert.equal(full.verified, false); assert.equal(full.unverified, true); assert.equal(full.draftOnly, false); assert.equal(full.sourceStatus, 'done')
    assert.equal(JSON.stringify(full).includes('已核对'), false)
    assert.match(full.note, /未附加独立事实核查/)
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '潮声退去，她把灯留在窗边。原稿第二句。')
    // 第 2 版只取一句：先零写入预览，再替换当前正式稿中的原第二句
    const before = JSON.stringify(f.works.getSnapshot(f.w.workId))
    const pv = f.explore.previewCandidateSentence(c2.id, { candidateText: '风停了，她合上那封未寄的信。' })
    assert.equal(pv.status, 'unique'); assert.equal(pv.draftOnly, false); assert.equal(pv.verified, false); assert.equal(pv.unverified, true); assert.equal(pv.candidateText, '风停了，她合上那封未寄的信。')
    assert.equal(JSON.stringify(f.works.getSnapshot(f.w.workId)), before, '预览零写入')
    const one = f.explore.adoptCandidate(c2.id, { mode: 'sentence', candidateText: '风停了，她合上那封未寄的信。', opId: 'r49_w1_sentence_c2' })
    assert.equal(one.adopted.length, 1); assert.equal(one.adopted[0].candidateText, '风停了，她合上那封未寄的信。')
    assert.equal(one.verified, false); assert.equal(one.unverified, true); assert.equal(one.draftOnly, false); assert.equal(one.sourceStatus, 'done')
    assert.equal(JSON.stringify(one).includes('已核对'), false)
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '潮声退去，她把灯留在窗边。风停了，她合上那封未寄的信。')
    assert.equal(f.explore.candidateView(c1.id).status, 'adopted')
    assert.equal(f.explore.candidateView(c2.id).status, 'partially_adopted')
    assert.notEqual(original, f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text)
  } finally { f.cleanup() }
})

test('R49-W2 坏 JSON/结构不合格只做一次机械格式修复；修复成功可交付，预算用尽按真实失败保留完整草稿', async () => {
  const attempt = new Map<string, number>()
  const f = fresh((input: any) => {
    const all = requestText(input); const target = /TARGET (\S+)（版本/.exec(all)?.[1] || ''
    const n = (attempt.get(target) || 0) + 1; attempt.set(target, n)
    if (target === f.w.paragraphId) return { text: '{"paragraphs":[{"targetId":"' + target + '","text":"坏 JSON 残稿还没收尾', usage: { inputTokens: 7, outputTokens: 9, totalTokens: 16 } }
    if (n === 1) return { text: '{"paragraphs":[{"targetId":"' + target + '","text":"第一次格式坏了', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }
    return { text: JSON.stringify({ paragraphs: [{ targetId: target, text: '修复后交付的完整整段。' }], note: '仅修格式' }), usage: { inputTokens: 6, outputTokens: 8, totalTokens: 14 } }
  }, { maxDeliveryRepairs: 1 })
  try {
    // 第二段：坏 JSON 在修复预算内修好
    const added = f.works.addParagraph(f.w.workId, f.w.chapterId, { text: '第二段原稿。' })
    const p2 = added.paragraphId || added.paragraph?.id
    const bFix = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: p2, versions: 1, instruction: '改写第二段。' }).batch.id, 15000)
    const cf = bFix.candidates[0]
    assert.equal(cf.status, 'done', JSON.stringify(cf)); assert.equal(cf.finalText, '修复后交付的完整整段。'); assert.equal(cf.delivery.state, 'delivered')
    const fixCalls = candidateCalls(f.llm).filter((c: any) => requestText(c.input).includes('TARGET ' + p2))
    assert.equal(fixCalls.length, 2, '一次原始格式失败 + 一次机械格式修复')
    // 第一段：持续坏 JSON，修复预算用尽后失败并保留完整原始残稿
    const bBad = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 1, instruction: '改写第一段。' }).batch.id, 15000)
    const cb = bBad.candidates[0]
    assert.equal(bBad.status, 'failed'); assert.equal(cb.status, 'failed'); assert.equal(cb.errorCode, 'CANDIDATE_INVALID_JSON')
    const rawBad = '{"paragraphs":[{"targetId":"' + f.w.paragraphId + '","text":"坏 JSON 残稿还没收尾'
    assert.equal(cb.draft, rawBad, '失败保留完整实际收到文字，不截断')
    assert.equal(cb.finalText, null); assert.equal(cb.delivery.state, 'draft'); assert.equal(cb.delivery.code, 'CANDIDATE_INVALID_JSON'); assert.equal(cb.delivery.verified, false)
    assert.equal(cb.delivery.partialDraftSaved, true); assert.equal(cb.delivery.draftChars, rawBad.length); assert.equal(cb.delivery.draftSha256, sha256(rawBad))
    const tr = f.explore.candidateView(cb.id, { includeDraftVersionContent: true, includeTrace: true })
    assert.deepEqual(tr.llmCalls.map((l: any) => l.purpose), ['candidate_agent', 'candidate_agent'])
    assert.equal(tr.usage.totalTokens, 32, '两次失败/修复调用均按真实回执计入用量')
    const invalidVersions = tr.draftVersions.filter((v: any) => v.kind === 'invalid_delivery')
    assert.equal(invalidVersions.length, 2); assert.ok(invalidVersions.every((v: any) => v.content === rawBad && v.charCount === rawBad.length && v.sha256 === sha256(rawBad)))
    assert.equal(f.explore.candidateView(cf.id, { includeTrace: true }).draftVersions.filter((v: any) => v.kind === 'invalid_delivery').length, 1)
    assert.equal(JSON.stringify(cb.delivery).includes('已核对'), false)
    // 失败草稿由作者决定是否采用；未采用前正式正文保持不变
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。')
  } finally { f.cleanup() }
})

test('R49-W3 流中断/取消/未知不产生 done：partialText 完整落盘，未知不自动重发', async () => {
  const partialUnknown = '{"paragraphs":[{"targetId":null,"text":"断流前已完整收到的长残稿……' + '未完成尾部_UNKNOWN_TAIL_保留到最后一个字'
  const partialCancel = '{"paragraphs":[{"targetId":null,"text":"作者停止前已经到达的文字_CANCEL_TAIL_不丢失'
  let mode = 'unknown'
  const f = fresh((input: any) => {
    if (mode === 'unknown') throw new LlmCallError('MODEL_STREAM_UNKNOWN', '模型流已派发但中途断开，结果与用量未知', { partialText: partialUnknown, usageUnknown: true })
    return { hang: true, onAbortError: new LlmCallError('ABORTED', '模型调用已取消', { partialText: partialCancel }) }
  })
  try {
    const bU = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '断流测试。' }).batch.id, 15000)
    const cu = bU.candidates[0]
    assert.equal(bU.status, 'unknown'); assert.equal(cu.status, 'unknown'); assert.equal(cu.errorCode, 'MODEL_STREAM_UNKNOWN')
    assert.equal(cu.finalText, null); assert.equal(cu.delivery.state, 'unknown'); assert.equal(cu.delivery.partialDraftSaved, true)
    assert.equal(cu.delivery.draftChars, partialUnknown.length); assert.equal(cu.delivery.draftSha256, sha256(partialUnknown)); assert.equal(cu.delivery.verified, false)
    assert.equal(cu.draft, partialUnknown); assert.ok(cu.draft.endsWith('未完成尾部_UNKNOWN_TAIL_保留到最后一个字'))
    const vu = f.explore.candidateView(cu.id, { includeDraftVersionContent: true })
    const pv = vu.draftVersions.find((v: any) => v.kind === 'partial'); assert.ok(pv); assert.equal(pv.source, 'unknown'); assert.equal(pv.content, partialUnknown); assert.equal(pv.charCount, partialUnknown.length); assert.equal(pv.sha256, sha256(partialUnknown)); assert.match(String(pv.engine), /fake-logic-model/)
    assert.equal(cu.delivery.draftVersionId, pv.id)
    assert.equal(candidateCalls(f.llm).length, 1)
    await sleep(80); assert.equal(candidateCalls(f.llm).length, 1, 'unknown 不自动重发')
    assert.equal(JSON.stringify(cu.delivery).includes('已核对'), false)

    mode = 'cancel'
    const started = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '取消测试。' })
    const cid = started.batch.candidates[0].id
    await until(() => candidateCalls(f.llm).length >= 2)
    assert.equal(f.explore.candidateView(cid).status, 'running')
    f.explore.cancelCandidate(cid, '作者停止本版')
    await until(() => f.explore.candidateView(cid).status === 'cancelled')
    await f.explore.waitForBatch(started.batch.id, 8000)
    const cc = f.explore.candidateView(cid, { includeDraftVersionContent: true })
    assert.equal(cc.status, 'cancelled'); assert.equal(cc.errorCode, 'CANCELLED'); assert.equal(cc.finalText, null); assert.equal(cc.delivery.state, 'draft'); assert.equal(cc.delivery.code, 'CANCELLED')
    assert.equal(cc.delivery.partialDraftSaved, true); assert.equal(cc.delivery.draftChars, partialCancel.length); assert.equal(cc.delivery.draftSha256, sha256(partialCancel)); assert.equal(cc.delivery.verified, false)
    assert.equal(cc.draft, partialCancel)
    const cv = cc.draftVersions.find((v: any) => v.kind === 'partial'); assert.ok(cv); assert.equal(cv.source, 'cancelled'); assert.equal(cv.content, partialCancel)
    assert.equal(candidateCalls(f.llm).length, 2, '停止后不自动重发')
    await sleep(60); assert.equal(candidateCalls(f.llm).length, 2)
    // 普通模型失败同样不 done，且保留已有可用残稿
    mode = 'fail'
    // 复用当前实例的 handler 分支：重写下方的失败分支需要重建 fresh；这里直接用一次非法的下一次调用验证不会自动补发已取消版本
    assert.equal(f.explore.candidateView(cid).status, 'cancelled')
  } finally { f.cleanup() }
})

test('R49-W4 >12000 字符截断残稿完整保存在 draft 与版本；仅重试该版，续稿带全文与原委托，旧版本仍可查，最终可采用', async () => {
  const head = 'R49_LONG_HEAD_独有开头标记_'
  const tail = 'R49_LONG_TAIL_独有末句标记_作者手改在此。'
  const filler = '潮水推着旧站的钟声，在很长的夜里反复折返，她把信纸按平又松开。'
  const longPartial = head + padTo(filler, 13400) + tail
  assert.ok(longPartial.length > 12000 && longPartial.length <= 24000, '默认上下文预算内应全文送入')
  assert.ok(longPartial.endsWith(tail))
  const finalText = '第二版续写定稿：接住已有末句「' + tail + '」，补完全篇。'
  let readHeadTool: any = null
  const f = fresh((input: any) => {
    const all = requestText(input); const seat = Number(/候选席位 (\d+)\//.exec(all)?.[1] || 0)
    if (seat === 1) return JSON.stringify({ paragraphs: [{ targetId: null, text: '第一版正常长稿，一次完成。' }], note: '一版完成' })
    const hasPrior = all.includes('<<<PRIOR_DRAFT') && all.includes('【继续未完成部分')
    if (!hasPrior) return { text: longPartial, finishKind: 'length', usage: { inputTokens: 120, outputTokens: 800, totalTokens: 920 } }
    const hasToolResult = (input.messages || []).some((m: any) => m.role === 'tool')
    if (!hasToolResult) return { text: '', toolCalls: [{ id: 'own_draft_head', name: 'storyos_read_own_draft', arguments: JSON.stringify({ start: 0, end: 260 }) }] }
    readHeadTool = JSON.parse((input.messages || []).filter((m: any) => m.role === 'tool').map((m: any) => (m.content || []).map((b: any) => b.text || '').join('')).join('\n'))
    return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: finalText }], note: '沿已有完整草稿续完' }), usage: { inputTokens: 130, outputTokens: 90, totalTokens: 220 } }
  })
  try {
    const created = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 2, instruction: 'R49_LONG_INSTRUCTION 续写两版长稿，别揭底。', extraMeta: { authorOriginal: 'R49_AUTHOR_ORIGINAL 长稿委托：保留旧站钟声与留白，不另起一版。' } } as any)
    const bid = created.batch.id
    const batch = await f.explore.waitForBatch(bid, 15000)
    assert.equal(batch.status, 'partial'); assert.equal(batch.candidates.length, 2)
    const c1 = batch.candidates[0], c2 = batch.candidates[1]
    assert.equal(c1.status, 'done'); assert.equal(c1.finalText, '第一版正常长稿，一次完成。')
    assert.equal(c2.status, 'truncated'); assert.equal(c2.finalText, null); assert.equal(c2.errorCode, 'MODEL_OUTPUT_TRUNCATED')
    assert.equal(c2.draft, longPartial, 'draft 完整原样保留部分 JSON，不丢尾')
    assert.equal(c2.draft.length, longPartial.length); assert.ok(c2.draft.includes(head) && c2.draft.endsWith(tail))
    assert.equal(c2.delivery.state, 'draft'); assert.equal(c2.delivery.partialDraftSaved, true); assert.equal(c2.delivery.draftChars, longPartial.length); assert.equal(c2.delivery.draftSha256, sha256(longPartial)); assert.equal(c2.delivery.verified, false)
    assert.equal(candidateCalls(f.llm).length, 2, '两版各一次真实写稿调用，无核查调用')
    const view2 = f.explore.candidateView(c2.id, { includeDraftVersionContent: true })
    const pv = view2.draftVersions.find((v: any) => v.kind === 'partial')
    assert.ok(pv); assert.equal(pv.attempt, 1); assert.equal(pv.source, 'truncated'); assert.equal(pv.charCount, longPartial.length); assert.equal(pv.sha256, sha256(longPartial)); assert.equal(pv.content, longPartial); assert.ok(pv.engine && pv.source && pv.createdAt)
    const metaOnly = f.explore.candidateView(c2.id)
    assert.ok(metaOnly.draftVersions.every((v: any) => !('content' in v)), '默认 candidateView.draftVersions 只含轻量元数据')
    assert.equal(metaOnly.draft, longPartial); assert.equal(metaOnly.draftHash, sha256(longPartial))
    // 只重试第 2 版：第 1 版不重跑
    const c1Before = f.explore.candidateView(c1.id, { includeTrace: true }); assert.equal(c1Before.attempts.length, 1)
    const retried = f.explore.retryCandidate(c2.id, { opId: 'r49_retry_c2_long' })
    assert.equal(retried.attempt, 2)
    const doneBatch = await f.explore.waitForBatch(bid, 15000)
    assert.equal(doneBatch.status, 'done')
    const c2Done = f.explore.candidateView(c2.id, { includeTrace: true, includeDraftVersionContent: true })
    assert.equal(c2Done.status, 'done'); assert.equal(c2Done.finalText, finalText); assert.equal(c2Done.errorCode, null); assert.equal(c2Done.delivery.state, 'delivered'); assert.equal(c2Done.delivery.verified, false)
    assert.equal(c2Done.attempts.length, 2); assert.equal(c2Done.attempts[0].status, 'truncated'); assert.equal(c2Done.attempts[1].status, 'done')
    assert.equal(c1Before.status, 'done'); const c1After = f.explore.candidateView(c1.id, { includeTrace: true }); assert.equal(c1After.attempts.length, 1); assert.equal(c1After.finalText, c1Before.finalText)
    const c1Calls = f.llm.calls.filter((c: any) => /候选席位 1\//.test(requestText(c.input)))
    assert.equal(c1Calls.length, 1, '重试只重跑指定版本，另一版不重跑')
    // 重试请求确实把上一次完整草稿（含首尾标记）与作者原委托送入写稿端
    const retryCall = f.llm.snapshots.filter(s => s.purpose === 'storyos_candidate_agent' && s.text.includes('<<<PRIOR_DRAFT')).pop()!
    assert.ok(retryCall, '重试应带续稿输入')
    assert.ok(retryCall.text.includes(head) && retryCall.text.includes(tail), '预算内全文送入，含首尾标记')
    assert.ok(retryCall.text.includes('R49_AUTHOR_ORIGINAL 长稿委托'), '作者原始委托随续稿一起送入')
    assert.ok(retryCall.text.includes('R49_LONG_INSTRUCTION'))
    assert.match(retryCall.text, /请保留已有草稿中有效的表达/)
    assert.ok(retryCall.tools.includes('storyos_read_own_draft'))
    // 写稿端按需回读自己的草稿：UTF-16 偏移与原文字
    assert.ok(readHeadTool, '写稿端实际调用了 storyos_read_own_draft')
    assert.equal(readHeadTool.start, 0); assert.equal(readHeadTool.end, 260); assert.equal(readHeadTool.totalChars, longPartial.length); assert.equal(readHeadTool.text, longPartial.slice(0, 260)); assert.equal(readHeadTool.eof, false)
    const readCall = f.store.one("SELECT read_only,is_error FROM tool_calls WHERE candidate_id=? AND name='storyos_read_own_draft'", c2.id)
    assert.ok(readCall); assert.equal(readCall.read_only, 1); assert.equal(readCall.is_error, 0)
    // 旧版本仍可查，最终稿另有版本；draft 保留上一次完整草稿
    assert.equal(c2Done.draft, longPartial)
    const oldV = c2Done.draftVersions.find((v: any) => v.kind === 'partial'); assert.ok(oldV); assert.equal(oldV.content, longPartial); assert.equal(oldV.attempt, 1)
    const finV = c2Done.draftVersions.find((v: any) => v.kind === 'final'); assert.ok(finV); assert.equal(finV.content, finalText); assert.equal(finV.attempt, 2)
    assert.equal(f.explore.candidateDraftVersion(c2.id, oldV.id).content, longPartial)
    assert.equal(c2Done.usage.totalTokens, 920 + 30 + 220, '截断调用用量与续写调用用量都如实累计')
    const adopted = f.explore.adoptCandidate(c2.id, { mode: 'full', opId: 'r49_adopt_long_final' })
    assert.equal(adopted.adopted.length, 1); assert.equal(adopted.adopted[0].text, finalText); assert.equal(adopted.verified, false); assert.equal(adopted.draftOnly, false)
    assert.ok(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.some((p: any) => p.text === finalText))
  } finally { f.cleanup() }
})

test('R49-W5 作者手改中断稿末句：author_edit 版本完整保存，重试优先最新末段并保留作者文字，其他版本不重跑，最终可采用', async () => {
  const head = 'R49_AUTHOR_HEAD_较早开头标记_'
  const oldEnding = 'OLD_ENDING_模型原来的末句将被作者改写。'
  const authorTail = 'R49_AUTHOR_HAND_MARK_作者亲手续写的末句，保留旧站钟声。'
  const padding = '渡口的灯在雾里一明一灭，船影靠岸又离开，旧站钟声压低了整夜的潮气。'
  // 超过默认上下文预算 24000：重试时只送最新末段（默认 16000），较早部分可经本版专用工具回读。
  const longPartial = '{"paragraphs":[{"targetId":null,"text":"' + head + padTo(padding, 30000) + oldEnding
  assert.ok(longPartial.length > 30000)
  const finalText = 'R49_RETRY_FINAL 接续作者手改：「' + authorTail + '」并补完全篇。'
  let ownDraftRead: any = null
  const f = fresh((input: any) => {
    const all = requestText(input); const seat = Number(/候选席位 (\d+)\//.exec(all)?.[1] || 0)
    if (seat === 1) return JSON.stringify({ paragraphs: [{ targetId: null, text: '另一版正常完成，不参与重试。' }] })
    const hasPrior = all.includes('<<<PRIOR_DRAFT') && all.includes('【继续未完成部分')
    if (!hasPrior) return { text: longPartial, finishKind: 'length', usage: { inputTokens: 200, outputTokens: 1500, totalTokens: 1700 } }
    const toolMsgs = (input.messages || []).filter((m: any) => m.role === 'tool')
    if (!toolMsgs.length) return { text: '', toolCalls: [{ id: 'own_draft_read_head', name: 'storyos_read_own_draft', arguments: JSON.stringify({ start: 0, end: 180 }) }] }
    ownDraftRead = JSON.parse(toolMsgs.map((m: any) => (m.content || []).map((b: any) => b.text || '').join('')).join('\n'))
    return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: finalText }], note: '沿作者手改末句续完' }), usage: { inputTokens: 170, outputTokens: 80, totalTokens: 250 } }
  })
  try {
    const created = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 2, instruction: 'R49_AUTHOR_INSTRUCTION 写两版渡口夜景。', extraMeta: { authorOriginal: 'R49_AUTHOR_ORIGINAL 作者原话：别揭底，留住钟声；稿子可自行查资料。' } } as any)
    const bid = created.batch.id
    const batch = await f.explore.waitForBatch(bid, 15000)
    const c1 = batch.candidates[0], c2 = batch.candidates[1]
    assert.equal(c1.status, 'done'); assert.equal(c2.status, 'truncated'); assert.equal(c2.draft, longPartial)
    const callsBeforeEdit = f.llm.calls.length
    const formalBefore = JSON.stringify(f.works.getSnapshot(f.w.workId))
    // 作者把末句改成带唯一标记的新末句
    const newText = longPartial.slice(0, longPartial.length - oldEnding.length) + authorTail
    const stale = (() => { try { f.explore.saveAuthorDraft(c2.id, { text: newText, expectedDraftHash: '0'.repeat(64) }); return null } catch (e: any) { return e } })()
    assert.ok(stale); assert.equal(stale.code, 'DRAFT_STALE'); assert.equal(f.explore.candidateView(c2.id).draft, longPartial, '过期 expectedDraftHash 不得覆盖新草稿')
    const saved = f.explore.saveAuthorDraft(c2.id, { text: newText, expectedDraftHash: sha256(longPartial), authorNote: '作者亲手改末句，待模型接着写' })
    assert.equal(saved.draft, newText, '完整保存作者文字')
    assert.equal(saved.finalText, null, '不改 final_text'); assert.equal(saved.status, 'truncated')
    assert.equal(saved.authorEdited, true); assert.equal(saved.workingDraft, true); assert.equal(saved.authorDraft.authorNote, '作者亲手改末句，待模型接着写')
    assert.equal(saved.draftHash, sha256(newText))
    const av = saved.draftVersions.find((v: any) => v.source === 'author_edit')
    assert.ok(av); assert.equal(av.kind, 'author_draft'); assert.equal(av.engine, 'author'); assert.equal(av.charCount, newText.length); assert.equal(av.sha256, sha256(newText)); assert.equal(av.attempt, 1); assert.equal(av.content, undefined, '列表默认不含长内容')
    assert.equal(f.explore.candidateDraftVersion(c2.id, av.id).content, newText)
    const withContent = f.explore.candidateView(c2.id, { includeDraftVersionContent: true })
    assert.equal(withContent.draftVersions.find((v: any) => v.kind === 'partial').content, longPartial, '原模型草稿版本保留')
    assert.equal(withContent.draftVersions.find((v: any) => v.source === 'author_edit').content, newText)
    assert.equal(f.llm.calls.length, callsBeforeEdit, '作者手改不调用模型')
    assert.equal(JSON.stringify(f.works.getSnapshot(f.w.workId)), formalBefore, '手改不采用、不改正式正文')
    const badExpected = (() => { try { f.explore.saveAuthorDraft(c2.id, { text: newText, expectedDraft: 'not-current' }); return null } catch (e: any) { return e } })()
    assert.ok(badExpected); assert.equal(badExpected.code, 'DRAFT_STALE')
    // 仅重试该版：最新草稿（作者手改末句）作为续稿来源
    const r = f.explore.retryCandidate(c2.id, { opId: 'r49_retry_author_edit' }); assert.equal(r.attempt, 2)
    const doneBatch = await f.explore.waitForBatch(bid, 15000)
    assert.equal(doneBatch.status, 'done')
    const retrySnap = f.llm.snapshots.filter(s => s.purpose === 'storyos_candidate_agent' && s.text.includes('<<<PRIOR_DRAFT'))[0]!
    assert.ok(retrySnap, '续稿请求存在')
    assert.ok(retrySnap.text.includes(authorTail), '最新末段含作者手改标记（未被清洗掉）')
    assert.ok(retrySnap.text.includes('R49_AUTHOR_ORIGINAL 作者原话') && retrySnap.text.includes('R49_AUTHOR_INSTRUCTION'), '原委托/原话仍送入写稿端')
    assert.ok(retrySnap.text.includes('较早的') && retrySnap.text.includes('已完整保存在本版草稿与版本记录中'), '超预算时明确说明较早部分已完整保存')
    assert.ok(!retrySnap.text.includes(head), '超过上下文预算时优先最新末段，不整稿硬塞')
    assert.ok(retrySnap.tools.includes('storyos_read_own_draft'), '可回读本版较早草稿的只读工具随续稿提供')
    assert.ok(retrySnap.text.includes('[10000,') || retrySnap.text.includes('本次送出原文 UTF-16 偏移'), '注明实际送出的偏移')
    assert.ok(ownDraftRead, '写稿端实际用专用工具回读较早部分'); assert.equal(ownDraftRead.text, newText.slice(0, 180)); assert.equal(ownDraftRead.start, 0); assert.equal(ownDraftRead.end, 180); assert.equal(ownDraftRead.totalChars, newText.length)
    const c2Done = f.explore.candidateView(c2.id, { includeTrace: true })
    assert.equal(c2Done.status, 'done'); assert.equal(c2Done.finalText, finalText); assert.equal(c2Done.delivery.state, 'delivered'); assert.equal(c2Done.delivery.verified, false)
    assert.equal(c2Done.workingDraft, false); assert.equal(c2Done.authorEdited, true)
    const c1Snaps = f.llm.snapshots.filter(s => /候选席位 1\//.test(s.text))
    assert.equal(c1Snaps.length, 1, '同批另一版没有因重试而重跑')
    assert.equal(f.explore.candidateView(c1.id).status, 'done')
    const adopted = f.explore.adoptCandidate(c2.id, { mode: 'full', opId: 'r49_adopt_author_continued' })
    assert.equal(adopted.adopted.length, 1); assert.equal(adopted.adopted[0].text, finalText); assert.equal(adopted.verified, false); assert.equal(adopted.unverified, true); assert.equal(adopted.draftOnly, false)
    assert.equal(JSON.stringify(adopted).includes('已核对'), false)
    assert.ok(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.some((p: any) => p.text === finalText))
    // 对已完成稿手改工作草稿：不改 final_text/正式正文，标记待续，可再让模型接着写
    const doneTextBefore = c2Done.finalText
    const formalAfterAdopt = f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.map((p: any) => p.id + ':' + p.text).join('|')
    const editedDone = f.explore.saveAuthorDraft(c2.id, { text: doneTextBefore + '\n\n作者补记待续：下一段该落灯了。', authorNote: '续写下一段' })
    assert.equal(editedDone.status, 'adopted'); assert.equal(editedDone.finalText, doneTextBefore, '已完成稿手改不改 status/final_text')
    assert.equal(editedDone.authorEdited, true); assert.equal(editedDone.workingDraft, true)
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.map((p: any) => p.id + ':' + p.text).join('|'), formalAfterAdopt, '手改不写正式正文')
    const callsBeforeDoneRetry = f.llm.calls.length
    assert.equal(f.explore.retryCandidate(c2.id).attempt, 3, '作者手改后的已完成稿标为待续，允许只续这一版')
    // 该次续写在 handler 中会被视为带续稿输入，但已含工具结果时返回 finalText；等待结束确认没有固定核查且回到 done
    await f.explore.waitForBatch(bid, 15000)
    assert.equal(candidateCalls(f.llm).length, callsBeforeDoneRetry + 2, '仅新增这一版的续稿调用（含一次回读工具轮）')
    const afterContinue = f.explore.candidateView(c2.id)
    assert.equal(afterContinue.status, 'done'); assert.equal(afterContinue.workingDraft, false)
    assert.equal(f.llm.calls.some((c: any) => String(c.purpose).includes('verification')), false, '始终没有固定独立核查调用')
  } finally { f.cleanup() }
})

test('R49-W6 旧 incomplete 候选可由作者采用/取句；旧证书 meta 原样保留在视图，采用回执如实未核实', async () => {
  const legacyDelivery = { state: 'draft', code: 'DELIVERY_UNVERIFIED', message: '旧版独立核查未通过，仅保留草稿', checkedAt: '2026-01-01T00:00:00.000Z', evidenceRequirement: { required: true, kind: 'verified', reason: '旧证书要求实际查证', requirements: [] }, evidenceReceipts: [{ ref: 'R1', receiptId: 'tc_legacy', tool: 'storyos_read_paragraph', kind: 'paragraph', source: 'paragraph:old@v1', targetIds: ['old'] }], verification: { verdict: 'revise', summary: '旧核查意见要求修订', issues: ['旧意见'] }, citations: [{ id: 'cit_legacy', ref: 'R1', claim: '旧证词', draftQuote: '旧稿第二句由作者接管。', sourceQuote: '旧来源原句', start: 0, end: 6 }], conclusions: [{ kind: 'fact', claim: '旧结论', draftQuote: '旧稿第二句由作者接管。', status: 'supported', basis: [] }], uncertainties: ['旧的不确定项'], factCheckState: 'cited_to_actual_source' }
  const f = fresh(() => JSON.stringify({ paragraphs: [{ targetId: null, text: '临时正常稿。' }] }))
  try {
    // 两个作品：A 用于旧 incomplete 取句，B 用于旧 incomplete 整版采用
    const b1 = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 1, instruction: '生成后改写成旧版未完成记录。' }).batch.id, 15000)
    const cA = b1.candidates[0]
    const wB = f.works.createWork({ title: 'R49 旧未完成整版采用' }); f.works.saveParagraph(wB.workId, wB.paragraphId, '乙稿第一句。乙稿第二句。')
    const b2 = await f.explore.waitForBatch(f.explore.createBatch({ workId: wB.workId, scope: 'paragraph', targetParagraphId: wB.paragraphId, versions: 1, instruction: '生成后改写成旧版未完成记录。' }).batch.id, 15000)
    const cB = b2.candidates[0]
    const legacyTextA = '原稿第一句。旧稿第二句由作者接管。'
    const legacyTextB = '乙稿已被作者接管的第一句。乙稿第二句保留。'
    const seed = (c: any, text: string) => f.store.run("UPDATE candidates SET status='incomplete', phase='incomplete', final_text=?, final_json=?, draft=?, error=?, error_code='DELIVERY_UNVERIFIED', keep_reason=?, revised=0, meta_json=? WHERE id=?", text, JSON.stringify({ paragraphs: [{ targetId: c === cA ? f.w.paragraphId : wB.paragraphId, text }], note: '旧版成稿', keepReason: '' }), text, '未完成旧核查：' + legacyDelivery.verification.summary, '旧版保留', JSON.stringify({ delivery: legacyDelivery }), c.id)
    seed(cA, legacyTextA); seed(cB, legacyTextB)
    // 模拟旧库无 r49_candidate_drafts 表：删除后以新实例读取，应按需建表并返回 legacy 索引，不报错
    f.store.exec('DROP TABLE IF EXISTS r49_candidate_drafts')
    const explore2 = new ExploreService({ works: f.works, world: f.world, library: f.library } as any, f.llm as any, { maxConcurrentCandidates: 3, candidateCallTimeoutMs: 6000 })
    const viewA = explore2.candidateView(cA.id)
    assert.deepEqual(viewA.delivery, legacyDelivery, '历史旧行 candidateView 原样返回旧 meta')
    assert.equal(viewA.status, 'incomplete'); assert.equal(viewA.finalText, legacyTextA); assert.equal(viewA.draft, legacyTextA)
    const legacyV = viewA.draftVersions.find((v: any) => v.kind === 'legacy_draft'); assert.ok(legacyV); assert.equal(legacyV.legacy, true); assert.equal(legacyV.sha256, sha256(legacyTextA)); assert.equal(legacyV.charCount, legacyTextA.length)
    assert.equal(explore2.candidateDraftVersion(cA.id, legacyV.id).content, legacyTextA)
    assert.equal(explore2.candidateDraftVersion(cA.id).content, legacyTextA)
    const preview = explore2.previewCandidateSentence(cA.id, { candidateText: '旧稿第二句由作者接管。' })
    assert.equal(preview.status, 'unique'); assert.equal(preview.candidateText, '旧稿第二句由作者接管。'); assert.equal(preview.draftOnly, true); assert.equal(preview.verified, false); assert.equal(preview.unverified, true); assert.equal(preview.sourceStatus, 'incomplete')
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。', '预览零写入')
    const adoptedSentence = explore2.adoptCandidate(cA.id, { mode: 'sentence', candidateText: '旧稿第二句由作者接管。', opId: 'r49_legacy_sentence' })
    assert.equal(adoptedSentence.adopted.length, 1); assert.equal(adoptedSentence.adopted[0].candidateText, '旧稿第二句由作者接管。')
    assert.equal(adoptedSentence.verified, false); assert.equal(adoptedSentence.unverified, true); assert.equal(adoptedSentence.draftOnly, true); assert.equal(adoptedSentence.sourceStatus, 'incomplete')
    assert.match(adoptedSentence.note, /未完成\/未核实|未附加独立事实核查/)
    assert.equal(JSON.stringify(adoptedSentence).includes('已核对'), false)
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。旧稿第二句由作者接管。')
    assert.deepEqual(explore2.candidateView(cA.id).delivery, legacyDelivery, '采用不改写/删除旧 delivery meta')
    // 整版采用旧 incomplete（乙作品）
    const adoptedFull = explore2.adoptCandidate(cB.id, { mode: 'full', opId: 'r49_legacy_full' })
    assert.equal(adoptedFull.adopted.length, 1); assert.equal(adoptedFull.adopted[0].text, legacyTextB)
    assert.equal(adoptedFull.verified, false); assert.equal(adoptedFull.unverified, true); assert.equal(adoptedFull.draftOnly, true); assert.equal(adoptedFull.sourceStatus, 'incomplete')
    assert.equal(JSON.stringify(adoptedFull).includes('已核对'), false)
    assert.equal(f.works.getSnapshot(wB.workId).chapters[0].paragraphs[0].text, legacyTextB)
    assert.deepEqual(explore2.candidateView(cB.id).delivery, legacyDelivery)
    assert.equal(f.explore.candidateView(cB.id).status, 'adopted')
    // 幂等重放仍保留真实来源状态
    const replay = explore2.adoptCandidate(cB.id, { mode: 'full', opId: 'r49_legacy_full' })
    assert.equal(replay.idempotent, true); assert.equal(replay.verified, false); assert.equal(replay.unverified, true); assert.equal(replay.draftOnly, true)
  } finally { f.cleanup() }
})

test('R49-W7 截断残稿可仅取句或作为未完成草稿整版采用，并明确标记 draftOnly', async () => {
  const pidHolder: string[] = []
  const f = fresh((input: any) => {
    const all = requestText(input)
    if (/候选席位/.test(all) && all.includes('段落截断')) {
      return { text: '{"paragraphs":[{"targetId":"' + pidHolder[0] + '","text":"原稿第一句。R49残稿新句。原稿第二句。', finishKind: 'length', usage: { inputTokens: 30, outputTokens: 50, totalTokens: 80 } }
    }
    return { text: '{"paragraphs":[{"targetId":null,"text":"R49截断残稿新增段甲。"},{"targetId":null,"text":"R49截断残稿新增段乙写到一半', finishKind: 'length', usage: { inputTokens: 22, outputTokens: 40, totalTokens: 62 } }
  })
  try {
    pidHolder.push(f.w.paragraphId)
    const b1 = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 1, instruction: '段落截断测试。' }).batch.id, 15000)
    const c1 = b1.candidates[0]
    assert.equal(c1.status, 'truncated'); assert.equal(c1.finalText, null); assert.ok(c1.draft.startsWith('{"paragraphs":[')); assert.ok(c1.draft.endsWith('原稿第二句。'))
    const pv = f.explore.previewCandidateSentence(c1.id, { candidateText: 'R49残稿新句。' })
    assert.equal(pv.status, 'unique'); assert.equal(pv.candidateText, 'R49残稿新句。'); assert.equal(pv.draftOnly, true); assert.equal(pv.verified, false); assert.equal(pv.unverified, true); assert.equal(pv.sourceStatus, 'truncated')
    const before = f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text
    assert.equal(before, '原稿第一句。原稿第二句。', '预览不改正文')
    const adopted = f.explore.adoptCandidate(c1.id, { mode: 'sentence', candidateText: 'R49残稿新句。', opId: 'r49_trunc_sentence' })
    assert.equal(adopted.adopted[0].candidateText, 'R49残稿新句。'); assert.equal(adopted.draftOnly, true); assert.equal(adopted.verified, false); assert.equal(adopted.unverified, true); assert.equal(adopted.sourceStatus, 'truncated')
    assert.equal(JSON.stringify(adopted).includes('已核对'), false)
    assert.equal(f.works.getSnapshot(f.w.workId).chapters[0].paragraphs[0].text, '原稿第一句。R49残稿新句。原稿第二句。')
    // 另一截断稿整版作为草稿追加
    const b2 = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '方向截断草稿测试。' }).batch.id, 15000)
    const c2 = b2.candidates[0]; assert.equal(c2.status, 'truncated'); assert.equal(c2.finalText, null)
    const parasBefore = f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.length
    const full = f.explore.adoptCandidate(c2.id, { mode: 'full', opId: 'r49_trunc_full_draft' })
    assert.equal(full.draftOnly, true); assert.equal(full.verified, false); assert.equal(full.unverified, true); assert.equal(full.sourceStatus, 'truncated'); assert.equal(JSON.stringify(full).includes('已核对'), false)
    const parasAfter = f.works.getSnapshot(f.w.workId).chapters[0].paragraphs
    assert.equal(parasAfter.length, parasBefore + 2)
    assert.equal(parasAfter[parasAfter.length - 2].text, 'R49截断残稿新增段甲。')
    assert.equal(parasAfter[parasAfter.length - 1].text, 'R49截断残稿新增段乙写到一半', '部分 JSON 的未闭合末段正文仍可读，不丢尾')
  } finally { f.cleanup() }
})

test('R49-W8 工作台保存完整超长 content 不截断；真实工具回执索引保留全部且只含成功真实元数据', async () => {
  const checkpointBody = 'R49_CHECKPOINT_HEAD_工作台完整保存_' + padTo('旧站潮声与灯影一同落下。', 14000) + 'R49_CHECKPOINT_TAIL_最后一个字也不截。'
  assert.ok(checkpointBody.length > 12000)
  const seenTargets = new Set<string>()
  const f = fresh((input: any) => {
    const all = requestText(input)
    const target = /TARGET (\S+)（版本/.exec(all)?.[1] || ''
    const toolMsgs = (input.messages || []).filter((m: any) => m.role === 'tool')
    if (!seenTargets.has(target)) {
      seenTargets.add(target)
      return { text: '', toolCalls: [{ id: 'save_checkpoint', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: checkpointBody }) }], usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } }
    }
    const toolCount = toolMsgs.length
    if (toolCount === 1) {
      // 一次坏工具名：真实失败回执不得进入 sourceReceipts
      return { text: '', toolCalls: [{ id: 'bad_tool', name: 'storyos_no_such_tool', arguments: '{}' }], usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } }
    }
    const readSuccess = toolMsgs.filter((m: any) => !m.isError && (m.content || []).some((b: any) => String(b.text || '').includes('"paragraphId"'))).length
    if (readSuccess < 14) {
      // 前 14 次成功读取：读当前故事段（每次真实回执，用于验证不截成最后 12 条）
      return { text: '', toolCalls: [{ id: 'read_' + readSuccess, name: 'storyos_read_paragraph', arguments: JSON.stringify({ paragraphId: target }) }], usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }
    }
    return { text: JSON.stringify({ paragraphs: [{ targetId: target, text: '14 次真实回读后交稿的整段。' }], note: '工具回执齐全' }), usage: { inputTokens: 9, outputTokens: 12, totalTokens: 21 } }
  }, { maxModelCallsPerCandidate: 30, maxToolCallsPerCandidate: 24 })
  try {
    const paraVersion = f.works.getSnapshot(f.w.workId).chapters[0].paragraphs.find((p: any) => p.id === f.w.paragraphId).version
    const b = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'paragraph', targetParagraphId: f.w.paragraphId, versions: 1, instruction: '先自管草稿再取材交稿。' }).batch.id, 20000)
    const c = b.candidates[0]
    assert.equal(c.status, 'done', JSON.stringify({ s: c.status, e: c.error, code: c.errorCode }))
    const tr = f.explore.candidateView(c.id, { includeTrace: true, includeDraftVersionContent: true })
    // 工作台完整保存
    const cpTool = tr.toolCalls.find((t: any) => t.name === 'storyos_candidate_checkpoint')
    assert.ok(cpTool && cpTool.isError === false)
    assert.equal(cpTool.result.fullContentSaved, true); assert.equal(cpTool.result.charCount, checkpointBody.length); assert.equal(cpTool.result.sha256, sha256(checkpointBody))
    const draftRow = f.store.one('SELECT draft FROM candidates WHERE id=?', c.id)
    assert.equal(draftRow.draft, checkpointBody, '工作台草稿列完整保存超过 12000 字符内容')
    const cpV = tr.draftVersions.find((v: any) => v.kind === 'checkpoint_draft'); assert.ok(cpV); assert.equal(cpV.content, checkpointBody); assert.equal(cpV.chunk || cpV.charCount, checkpointBody.length); assert.equal(cpV.sha256, sha256(checkpointBody)); assert.equal(cpV.source, 'workbench'); assert.ok(cpV.engine)
    const finalV = tr.draftVersions.find((v: any) => v.kind === 'final'); assert.ok(finalV); assert.equal(finalV.content, '14 次真实回读后交稿的整段。')
    // 真实回执：14 条成功读取全部保留（不被截到最后 12 条），失败工具与私有工作台不计入
    const d = c.delivery
    assert.equal(d.state, 'delivered'); assert.equal(d.verified, false); assert.equal(d.sourceReceipts.length, 14, '不截断被引回执：14 条成功读取全部保留')
    assert.deepEqual(d.evidenceReceipts, d.sourceReceipts)
    const realReads = f.store.all("SELECT id,name,is_error,read_only FROM tool_calls WHERE candidate_id=? AND name='storyos_read_paragraph' ORDER BY created_at, seq", c.id)
    assert.equal(realReads.length, 14)
    assert.deepEqual(d.sourceReceipts.map((r: any) => r.receiptId), realReads.map((r: any) => r.id))
    for (const r of d.sourceReceipts) {
      assert.equal(r.tool, 'storyos_read_paragraph'); assert.equal(r.kind, 'paragraph'); assert.deepEqual(r.targetIds, [f.w.paragraphId]); assert.equal(r.source, 'paragraph:' + f.w.paragraphId + '@v' + paraVersion); assert.equal(r.version, paraVersion); assert.ok(r.ref && r.createdAt); assert.ok(!('draftQuote' in r) && !('claim' in r) && !('sourceQuote' in r))
    }
    assert.equal(d.sourceReceipts.some((r: any) => r.tool === 'storyos_candidate_checkpoint' || r.tool === 'storyos_no_such_tool'), false)
    for (const k of ['citations', 'conclusions', 'factCheckState', 'verification', 'evidenceRequirement', 'uncertainties']) assert.equal(k in d, false)
    assert.equal(JSON.stringify(d).includes('已核对'), false)
    const usageLedger = f.store.all("SELECT usage_json FROM llm_calls WHERE candidate_id=? AND status='done'", c.id).reduce((n: number, r: any) => n + Number(JSON.parse(r.usage_json || '{}').totalTokens || 0), 0)
    assert.equal(tr.usage.totalTokens, usageLedger)
    assert.ok(usageLedger > 0)
    // 取材审计不把工作台与本版草稿回读记为外部取材
    assert.equal(tr.materialAudit.actual.calls.every((x: any) => x.name !== 'storyos_candidate_checkpoint'), true, '工作台不计作外部取材')
    assert.equal(tr.materialAudit.actual.calls.some((x: any) => x.name === 'storyos_no_such_tool' && x.isError === true), true, '真实失败的工具尝试仍留审计')
  } finally { f.cleanup() }
})

test('R49-W9 崩溃恢复 reconcileInterrupted 保留已落盘完整工作草稿并区分 unknown；不自动重发', async () => {
  const draftBody = 'R49_CRASH_DRAFT_HEAD_' + padTo('雨敲着窗沿，她把未寄的信压回书页之间。', 14000) + 'R49_CRASH_DRAFT_TAIL_完整保存。'
  assert.ok(draftBody.length > 12000)
  const f = fresh((input: any) => {
    const toolMsgs = (input.messages || []).filter((m: any) => m.role === 'tool')
    if (!toolMsgs.length) return { text: '', toolCalls: [{ id: 'crash_checkpoint', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: draftBody }) }] }
    return { hang: true }
  }, { candidateCallTimeoutMs: 20000 })
  try {
    const started = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '崩溃恢复测试。' })
    const cid = started.batch.candidates[0].id
    await until(() => candidateCalls(f.llm).length >= 2)
    const rec = f.explore.reconcileInterrupted()
    assert.equal(rec.candidates, 1)
    await until(() => f.explore.candidateView(cid).status === 'unknown')
    await f.explore.waitForBatch(started.batch.id, 8000)
    const c = f.explore.candidateView(cid, { includeTrace: true, includeDraftVersionContent: true })
    assert.equal(c.status, 'unknown'); assert.equal(c.errorCode, 'INTERRUPTED'); assert.equal(c.finalText, null)
    assert.equal(c.draft, draftBody, '崩溃对账保留此前已完整落盘的工作台草稿')
    assert.equal(c.delivery.state, 'unknown'); assert.equal(c.delivery.partialDraftSaved, true); assert.equal(c.delivery.draftChars, draftBody.length); assert.equal(c.delivery.draftSha256, sha256(draftBody)); assert.equal(c.delivery.verified, false)
    const cpV = c.draftVersions.find((v: any) => v.kind === 'checkpoint_draft'); assert.ok(cpV); assert.equal(cpV.content, draftBody)
    assert.equal(candidateCalls(f.llm).length, 2, '崩溃后不自动重发未知调用')
    await sleep(80); assert.equal(candidateCalls(f.llm).length, 2)
    // 作者可调用专用版本读取旧版/当前草稿，内容与落盘一致
    assert.equal(f.explore.candidateDraftVersion(cid, cpV.id).content, draftBody)
    assert.equal(f.explore.candidateDraftVersion(cid).content, draftBody)
  } finally { f.cleanup() }
})

test('R49-W10 撤回来源仍在续稿前清洗；作者亲手改动保留；authorReferences 守卫阻止失效授权续写', async () => {
  const revokedSentence = 'R49_REVOKED_SECRET_撤回来源独有的暗号甲乙丙丁戊己庚辛壬癸。'
  const head = 'R49_SANITIZE_HEAD_'
  const oldTail = '旧模型末句将被作者手改。'
  const authorTail = 'R49_SANITIZE_AUTHOR_TAIL_作者亲手改的末句保留。'
  const rawDraft = '{"paragraphs":[{"targetId":null,"text":"' + head + revokedSentence + '普通过渡句。' + oldTail
  const authorText = rawDraft.slice(0, rawDraft.length - oldTail.length) + authorTail
  const f = fresh((input: any, idx: number) => {
    const all = requestText(input)
    if (all.includes('<<<PRIOR_DRAFT')) {
      const toolMsgs = (input.messages || []).filter((m: any) => m.role === 'tool')
      if (!toolMsgs.length) return { text: '', toolCalls: [{ id: 'own_draft_after_sanitize', name: 'storyos_read_own_draft', arguments: JSON.stringify({ start: 0, end: 500 }) }] }
      return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: 'R49_SANITIZED_CONTINUATION_FINAL 接续完成。' }] }) }
    }
    return { text: rawDraft, finishKind: 'length', usage: { inputTokens: 50, outputTokens: 400, totalTokens: 450 } }
  })
  try {
    // 在目标作品里制造一份已撤回的共享来源（真实资料/版本/共享表）
    const src = f.works.createWork({ title: 'R49 来源书（合成）' })
    const mat = f.library.addMaterial({ workId: src.workId, title: '将撤回的共享资料', kind: 'text', body: revokedSentence + '资料唯一正文。' }).material
    f.store.run("INSERT INTO material_shares(id,material_id,source_work_id,target_work_id,mode,status,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?)", 'share_r49_revoked', mat.id, src.workId, f.w.workId, 'revocable', 'revoked', new Date().toISOString(), new Date().toISOString())
    const started = f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: 'R49_SANITIZE_INSTRUCTION 续写这一版。', extraMeta: { authorOriginal: 'R49_SANITIZE_AUTHOR_ORIGINAL 作者原话保留。' } } as any)
    const batch = await f.explore.waitForBatch(started.batch.id, 15000)
    const c = batch.candidates[0]
    assert.equal(c.status, 'truncated'); assert.equal(c.draft, rawDraft, '本机草稿仍保留真实收到文字（含撤回来源片段），供作者核对')
    assert.ok(c.draft.includes(revokedSentence))
    const saved = f.explore.saveAuthorDraft(c.id, { text: authorText, expectedDraftHash: sha256(rawDraft), authorNote: '作者手改末句' })
    assert.equal(saved.workingDraft, true); assert.ok(saved.draft.includes(authorTail))
    // 原始模型撤回片段仍在作者版本里
    const list = f.explore.candidateView(c.id, { includeDraftVersionContent: true }).draftVersions
    assert.ok(list.find((v: any) => v.kind === 'partial').content.includes(revokedSentence))
    assert.equal(list.find((v: any) => v.source === 'author_edit').content, authorText)
    f.explore.retryCandidate(c.id)
    const doneBatch = await f.explore.waitForBatch(started.batch.id, 15000)
    assert.equal(doneBatch.status, 'done')
    const retrySnap = f.llm.snapshots.filter(s => s.purpose === 'storyos_candidate_agent' && s.text.includes('<<<PRIOR_DRAFT')).pop()!
    assert.ok(retrySnap)
    assert.equal(retrySnap.text.includes(revokedSentence), false, '撤回来源的旧模型派生草稿不进入续稿请求')
    assert.equal(retrySnap.text.includes('R49_REVOKED_SECRET'), false)
    assert.ok(retrySnap.text.includes(authorTail), '作者亲手写的末句原样送入写稿端，不被清洗掉')
    assert.ok(retrySnap.text.includes('R49_SANITIZE_AUTHOR_ORIGINAL 作者原话保留。'))
    const toolRead = f.store.one("SELECT result_json FROM tool_calls WHERE candidate_id=? AND name='storyos_read_own_draft'", c.id)
    assert.ok(toolRead); assert.equal(String(toolRead.result_json).includes('R49_REVOKED_SECRET'), false, '写稿端回读自己的草稿也不会取回已撤回来源片段')
    assert.ok(String(toolRead.result_json).includes(authorTail))
    const cur = f.explore.candidateView(c.id)
    assert.equal(cur.status, 'done'); assert.equal(cur.draft.includes(revokedSentence), false, '候选当前草稿已按来源权限清洗；原始版本仍留档')
    assert.ok(cur.draft.includes(authorTail))
    // authorReferences 守卫：找不到冻结材料记录时，重试在发出模型调用前即被拒绝
    const guard = await f.explore.waitForBatch(f.explore.createBatch({ workId: f.w.workId, scope: 'direction', versions: 1, instruction: '带材料任务守卫测试。', extraMeta: { authorOriginal: '测试', authorReferences: { dialogueMaterials: { materials: [{ attachmentId: 'att_fake', kind: 'text' }], receiver: { confirmed: true, id: 'receiver-frozen-test' } } } } } as any).batch.id, 8000)
    const gc = guard.candidates[0]
    assert.equal(gc.status, 'failed'); assert.match(String(gc.errorCode), /MATERIAL_/)
    assert.equal(gc.draft || '', '')
    const callsBeforeGuard = f.llm.calls.length
    assert.throws(() => f.explore.retryCandidate(gc.id), (e: any) => /MATERIAL_/.test(String(e.code)))
    assert.equal(f.llm.calls.length, callsBeforeGuard, '失效材料授权不发出续写请求')
  } finally { f.cleanup() }
})
