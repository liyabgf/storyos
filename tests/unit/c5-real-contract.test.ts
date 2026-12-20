import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'

test('C5真实缺口回归：主对话world_lookup回传每条活跃证据的稳定evidenceId，可交remove_evidence；草稿角色仍只拿公开频道', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-c5-evidence-id-')); const s = new StoryStore({ dataDir: dir }); const works = new WorkService(s); const world = new WorldService(works); const library = new LibraryService(works)
  try {
    const w = works.createWork({ title: 'C5 证据ID合成' }); works.saveParagraph(w.workId, w.paragraphId, '林禾低声说：“信其实是阿澈写的。”')
    const linhe = world.createEntity(w.workId, { kind: 'character', name: '林禾' }); const base: any = world.recordCognition(w.workId, { holderId: linhe.entityId, channel: 'knows', content: '林禾知道信是阿澈写的', narrativeParaId: w.paragraphId, evidenceQuote: '信其实是阿澈写的', independent: true }); const dep: any = world.recordCognition(w.workId, { holderId: linhe.entityId, channel: 'suspects', content: '林禾怀疑周叔没听懂', basisClaimIds: [base.claimId] }); const secret: any = world.createClaim(w.workId, { holderId: linhe.entityId, channel: 'knows', content: 'PRIVATE_ONLY_LINHE', independent: true })
    const tool: any = buildReadTools({ works, world, library } as any, w.workId, { role: 'lead' }).find((t: any) => t.name === 'storyos_world_lookup'); const got: any = await tool.handler({ channel: 'knows', holderId: linhe.entityId }); const rec = got.claims.find((c: any) => c.claimId === base.claimId); assert.ok(rec); assert.equal(rec.evidence.length, 1); assert.match(rec.evidence[0].evidenceId, /^ev_[a-z0-9]+$/); assert.equal(rec.evidence[0].quote, '信其实是阿澈写的')
    works.addParagraph(w.workId, w.chapterId, { text: '第二段之后才发生的事。' }); const toWorld: any = world.createClaim(w.workId, { holderId: linhe.entityId, channel: 'knows', content: 'TIMELESS_INDEPENDENT_KNOW', independent: true }); const withTimeless = world.knowledgeAsOf(w.workId, linhe.entityId, 1_000_001, { includeUnpositioned: true }); assert.ok(withTimeless.some((c: any) => c.id === toWorld.claimId), '叙事位置试演必须注入未定位的独立认知'); assert.ok(withTimeless.some((c: any) => c.id === base.claimId)); assert.ok(!world.knowledgeAsOf(w.workId, linhe.entityId, 1_000_001).some((c: any) => c.id === toWorld.claimId), '底层默认口径不变，避免误破时序测试');
    const removed: any = world.removeEvidence(w.workId, rec.evidence[0].evidenceId, '作者确认来源不再作数'); assert.equal(world.getClaim(w.workId, base.claimId).status, 'retracted'); assert.equal(world.getClaim(w.workId, dep.claimId).status, 'retracted'); assert.equal(world.getClaim(w.workId, secret.claimId).status, 'active')
    const draftTool: any = buildReadTools({ works, world, library } as any, w.workId, { role: 'draft' }).find((t: any) => t.name === 'storyos_world_lookup'); const draftGot: any = await draftTool.handler({ holderId: linhe.entityId }); assert.ok(!JSON.stringify(draftGot).includes('PRIVATE_ONLY_LINHE')); assert.ok(!JSON.stringify(draftGot).includes('信其实是阿澈写的'))
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }) }
})
