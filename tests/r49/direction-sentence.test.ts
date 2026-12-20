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
import { FakeLlm } from '../helpers/fake-llm.ts'

test('R49-DIR 方向探索新段落可由作者挑一句：预览默认追加到锚点段，可改选替换，确认后写入并可撤销', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-direction-sentence-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const finalText = '潮声退到第三级石阶时，阿蘅把灯芯拨亮了一寸。她没有念出灯芯里那半行字，只把铜铃翻了个面。'
  const llm: any = new FakeLlm(() => JSON.stringify({ paragraphs: [{ targetId: null, text: finalText }], note: '新开头', keepReason: '' }))
  const explore = new ExploreService({ works, world, library } as any, llm, { maxConcurrentCandidates: 2, candidateCallTimeoutMs: 6000, autoSync: false })
  try {
    const w = works.createWork({ title: '合成方向选句' }); const original = '原稿第一句。原稿第二句。'; works.saveParagraph(w.workId, w.paragraphId, original)
    const created = explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '写一个新开头，先别揭底。', extraMeta: { authorOriginal: '写一个新开头，先别揭底。' } } as any)
    const batch = await explore.waitForBatch(created.batch.id, 15000); assert.equal(batch.candidates[0].status, 'done')
    const cid = batch.candidates[0].id; const first = '潮声退到第三级石阶时，阿蘅把灯芯拨亮了一寸。'; const second = '她没有念出灯芯里那半行字，只把铜铃翻了个面。'
    const span1 = { start: finalText.indexOf(first), end: finalText.indexOf(first) + first.length }; const span2 = { start: finalText.indexOf(second), end: finalText.indexOf(second) + second.length }
    // 预览零写入：默认把选中的第一句追加到锚点原段末尾
    const pv = explore.previewCandidateSentence(cid, { workId: w.workId, candidateSpan: span1 })
    assert.equal(pv.status, 'unique'); assert.equal(pv.placement.inserted, true); assert.equal(pv.targetParagraphId, w.paragraphId); assert.equal(pv.placement.start, original.length)
    assert.equal(pv.resultText, original + first); assert.equal((store.one('SELECT text FROM paragraphs WHERE id=?', w.paragraphId) as any).text, original, '预览不改正文')
    assert.equal(pv.verified, false); assert.ok(pv.options.some((o: any) => o.kind === 'replace') && pv.options.some((o: any) => o.kind === 'insert'))
    // 改选：替换原稿第二句
    const pv2 = explore.previewCandidateSentence(cid, { workId: w.workId, candidateSpan: span2, targetSpan: { start: original.indexOf('原稿第二句。'), end: original.indexOf('原稿第二句。') + '原稿第二句。'.length } })
    assert.equal(pv2.status, 'unique'); assert.equal(pv2.placement.inserted, false); assert.equal(pv2.resultText, '原稿第一句。' + second)
    // 确认采用选中的第一句（默认追加）
    const adopted = explore.adoptCandidate(cid, { workId: w.workId, mode: 'sentence', candidateSpan: span1, opId: 'op_r49_dir_insert' } as any)
    const after = (store.one('SELECT text,version FROM paragraphs WHERE id=?', w.paragraphId) as any)
    assert.equal(after.text, original + first); assert.equal(adopted.adopted?.[0]?.inserted, true); assert.equal(adopted.verified, false)
    // 撤销恢复原文
    works.undoOperation(adopted.opId, { id: 'op_r49_dir_undo' } as any)
    assert.equal((store.one('SELECT text FROM paragraphs WHERE id=?', w.paragraphId) as any).text, original)
    // 多段新候选不能猜落点，必须整版或明确指定
    llm.handler = () => JSON.stringify({ paragraphs: [{ targetId: null, text: '新段一。' }, { targetId: null, text: '新段二。' }] })
    const created2 = explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '写两段新开头。' } as any)
    const batch2 = await explore.waitForBatch(created2.batch.id, 15000)
    assert.throws(() => explore.previewCandidateSentence(batch2.candidates[0].id, { workId: w.workId, candidateSpan: { start: 0, end: 4 } }), /多个新增段落/)
  } finally { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})
