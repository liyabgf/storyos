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
import { candidateFake } from '../helpers/fake-llm.ts'
function fresh() { const dir = mkdtempSync(join(tmpdir(), 'storyos-t16-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, candidateFake() as any, { maxConcurrentCandidates: 2, candidateCallTimeoutMs: 3000 }); return { dir, store, works, world, explore, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } } }
test('T16 实际写入入口：手写与整版采用分属两处证据，逐步撤回及依赖认知同步，独立设定保留；跨版句采用也触发同步', async () => {
  const f = fresh(); const dir = f.dir; let reopened: any = null
  try {
    const w = f.works.createWork({ title: 'T16 三路径合成' }); const wid = w.workId; const reader = f.world.createEntity(wid, { kind: 'character', name: '读者甲' }).entityId; const p = w.paragraphId;
    const pKeep = f.works.addParagraph(wid, w.chapterId, { text: '第二来源保留标记仍在。手写留下的证据。' }).paragraphId; const p2 = f.works.addParagraph(wid, w.chapterId, { text: '旧站台很安静。旧钟没有响。' }).paragraphId
    f.works.saveParagraph(wid, p, '第一来源保留标记仍在。后半句普通。'); f.works.saveParagraph(wid, p2, '旧站台很安静。旧钟没有响。')
    const fact = f.world.createClaim(wid, { channel: 'fact', content: '独立早期设定：老屋有一枚旧印章', independent: true })
    const multi = f.world.createClaim(wid, { channel: 'fact', content: '渡口同时留下两处可核对痕迹', evidence: [{ paragraphId: p, quote: '第一来源保留标记' }, { paragraphId: pKeep, quote: '第二来源保留标记' }] }); assert.equal(multi.claim.evidence.length, 2)
    const batch = f.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: p, versions: 1, instruction: '改写第一段' }); const done = await f.explore.waitForBatch(batch.batch.id); assert.equal(done.candidates[0].status, 'done')
    const adopted = f.explore.adoptCandidate(done.candidates[0].id, { mode: 'full', opId: 't16_whole_adopt' }); assert.equal(adopted.adopted.length, 1); assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs.find((x: any) => x.id === p).text, '第1版定稿第一句。第二句更凝练。')
    const belief = f.world.recordCognition(wid, { holderId: reader, channel: 'believes', content: '读者相信两处痕迹确实存在', basisClaimIds: [multi.claim.id] })
    // 整版采用实际改写了第一段，手写来源自动失效；另一段手写来源仍有效，所以事实与依赖它的认知不撤回。
    assert.equal(f.world.getClaim(wid, multi.claim.id).status, 'active'); assert.equal(f.world.getClaim(wid, belief.claimId).status, 'active'); assert.equal(f.world.getClaim(wid, multi.claim.id).evidence.filter((e: any) => e.active).length, 1); assert.equal(f.world.getClaim(wid, multi.claim.id).evidence.find((e: any) => e.active).paragraphId, pKeep)
    // 作者再手写改掉最后来源，事实及依赖它的认知撤回；独立设定不动。
    f.works.saveParagraph(wid, pKeep, '第二来源也被作者手写改写，不再有旧引文。')
    assert.equal(f.world.getClaim(wid, multi.claim.id).status, 'retracted'); assert.equal(f.world.getClaim(wid, belief.claimId).status, 'retracted'); assert.equal(f.world.getClaim(wid, multi.claim.id).evidence.filter((e: any) => e.active).length, 0); assert.equal(f.world.getClaim(wid, fact.claim.id).status, 'active')
    // 跨版句采用入口：从两版候选中只采用第二版最后一句，再建立证据并由作者手写改写触发撤回。
    const b2 = f.explore.createBatch({ workId: wid, scope: 'paragraph', targetParagraphId: p2, versions: 2, instruction: '各改写一版' }); const done2 = await f.explore.waitForBatch(b2.batch.id); const cand2 = done2.candidates[1]
    const sent = f.explore.adoptCandidate(cand2.id, { mode: 'sentence', candidateText: '第二句更凝练。' }); assert.equal(sent.adopted.length, 1); assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs.find((x: any) => x.id === p2).text, '旧站台很安静。第二句更凝练。')
    const sentenceClaim = f.world.createClaim(wid, { channel: 'fact', content: '修订采用了候选末句', evidence: [{ paragraphId: p2, quote: '第二句更凝练' }] })
    f.works.saveParagraph(wid, p2, '旧站台很安静。作者又手改了这一句。'); assert.equal(f.world.getClaim(wid, sentenceClaim.claim.id).status, 'retracted'); assert.equal(f.world.getClaim(wid, fact.claim.id).status, 'active')
    // 真正关闭并重开隔离库，撤回/保留状态持久化。
    f.store.close(); reopened = new StoryStore({ dataDir: dir }); const ww = new WorldService(new WorkService(reopened))
    assert.equal(ww.getClaim(wid, multi.claim.id).status, 'retracted'); assert.equal(ww.getClaim(wid, belief.claimId).status, 'retracted'); assert.equal(ww.getClaim(wid, sentenceClaim.claim.id).status, 'retracted'); assert.equal(ww.getClaim(wid, fact.claim.id).status, 'active'); assert.equal(reopened.integrityCheck(), 'ok')
  } finally { try { reopened?.close() } catch {} try { f.store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})