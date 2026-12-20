import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'

function fresh() { const dir = mkdtempSync(join(tmpdir(), 'storyos-wl-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); return { dir, store, works, world, library, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } } }

test('T15 实体改名即时反映在五视图，关系可改序，切换书完全隔离', () => {
  const f = fresh(); try {
    const A = f.works.createWork({ title: 'A 现实' }).workId; const B = f.works.createWork({ title: 'B 奇幻' }).workId
    const charA = f.world.createEntity(A, { kind: 'character', name: '林安', summary: '旧友' }); const locA = f.world.createEntity(A, { kind: 'location', name: '旧站台' })
    const evA = f.world.createEntity(A, { kind: 'event', name: '雨夜重逢' }); const ruleA = f.world.createEntity(A, { kind: 'world_rule', name: '现实规则' }); const outA = f.world.createEntity(A, { kind: 'outline', name: '第一章计划', data: { nodeType: 'chapter', order: 1 } })
    const charB = f.world.createEntity(B, { kind: 'character', name: '林安', summary: '另一个秘密' }); const ruleB = f.world.createEntity(B, { kind: 'world_rule', name: '魔法规则' })
    const r1 = f.world.createRelation(A, { fromId: charA.entityId, toId: locA.entityId, type: '到达', data: { conditions: '雨停前' } }); const r2 = f.world.createRelation(A, { fromId: evA.entityId, toId: locA.entityId, type: '发生于' })
    f.world.renameEntity(A, charA.entityId, '林安之')
    assert.equal(f.world.getGraph(A, 'characters').entities[0].name, '林安之'); assert.equal(f.world.getGraph(A, 'overview').entities.find((e:any)=>e.id===charA.entityId).name, '林安之')
    assert.equal(f.world.getGraph(B, 'characters').entities.length, 1); assert.equal(f.world.getGraph(B, 'characters').entities[0].name, '林安'); assert.ok(!JSON.stringify(f.world.getGraph(B, 'overview')).includes('林安之')); assert.ok(!f.world.getGraph(B, 'world').entities.some((e:any)=>e.id===ruleA.entityId))
    const viewNames = ['overview','outline','world','events'].map(v => f.world.getGraph(A, v)); assert.ok(viewNames.some(g => g.entities.some((e:any)=>e.id===ruleA.entityId))); assert.ok(viewNames.some(g => g.entities.some((e:any)=>e.id===outA.entityId)))
    f.world.reorderRelations(A, [r2.relationId, r1.relationId]); assert.deepEqual(f.world.listRelations(A).map((r:any)=>r.id), [r2.relationId, r1.relationId])
    f.world.setGraphPosition(A, 'overview', charA.entityId, 123, 234); assert.equal(f.world.getGraph(A, 'overview').positions[charA.entityId].x, 123)
    const imp = f.world.impactOf(A, charA.entityId); assert.ok(imp.claims.length === 0 && imp.relations.length === 1 && imp.relations[0].id === r1.relationId)
  } finally { f.done() }
})

test('T11 自述登记为说过/听过/读者见过，不等同相信或事实；恢复原文后失去依据的变化被移除，独立设定保留', () => {
  const f = fresh(); try {
    const w = f.works.createWork({ title: '信' }); const speaker = f.world.createEntity(w.workId, { kind: 'character', name: '阿青' }); const hearer = f.world.createEntity(w.workId, { kind: 'character', name: '阿白' })
    const early = f.works.addParagraph(w.workId, w.chapterId, { text: '许多年前，家里有一枚旧印章。' }); const p1 = f.works.addParagraph(w.workId, w.chapterId, { text: '她低头沉默了一会儿。' }); const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '阿白坐在旁边，没有作声。' })
    const beforeSelf = f.works.listRevisions(w.workId)[0]
    f.works.saveParagraph(w.workId, p1.paragraphId, '她说：「我亲手替她写了信。」')
    const fact = f.world.createClaim(w.workId, { entityId: speaker.entityId, channel: 'fact', content: '阿青确实曾亲手代笔写信', independent: true, meta: { note: '独立早期设定' } })
    const u = f.world.recordUtterance(w.workId, { speakerId: speaker.entityId, content: '我亲手替她写了信', quote: '我亲手替她写了信', paragraphId: p1.paragraphId, hearerIds: [hearer.entityId], readersSee: true, storyTime: '雨夜' })
    const byCh = Object.fromEntries(u.claims.map((c:any)=>[c.channel,c]))
    assert.equal(byCh.said.content, '我亲手替她写了信'); assert.equal(byCh.heard.holderId, hearer.entityId); assert.equal(byCh.reader_seen.holderId, 'reader'); assert.equal(u.claims.length, 3); assert.ok(!u.claims.some((c:any)=>['believes','fact','misbelieves'].includes(c.channel)))
    assert.ok(f.world.knowledgeAsOf(w.workId, hearer.entityId).some((c:any)=>c.channel==='heard')); assert.ok(!f.world.knowledgeAsOf(w.workId, hearer.entityId).some((c:any)=>c.channel==='believes'))
    // 作者另行明确记录“相信”，与听闻分开
    const bel = f.world.recordCognition(w.workId, { holderId: hearer.entityId, channel: 'believes', content: '她相信信是她亲手写的', basisClaimIds: [byCh.said.id] })
    assert.ok(f.world.knowledgeAsOf(w.workId, hearer.entityId).some((c:any)=>c.channel==='believes'))
    // 恢复原文到加入自述之前：失去依据的说过/听过/读者见过及依赖它的相信都移除，独立事实保留
    const restored = f.works.restoreRevision(w.workId, beforeSelf.id)
    assert.ok(restored.changedParagraphs.includes(p1.paragraphId)); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs.find((x:any)=>x.id===p1.paragraphId).text, '她低头沉默了一会儿。')
    const all = f.world.listClaims(w.workId, { includeInactive: true }); const said = all.find((c:any)=>c.id===u.saidClaimId); assert.equal(said.status, 'retracted')
    for (const c of u.claims.slice(1)) assert.equal(all.find((x:any)=>x.id===c.id).status, 'retracted')
    assert.equal(all.find((c:any)=>c.id===bel.claimId).status, 'retracted'); assert.equal(all.find((c:any)=>c.id===fact.claimId).status, 'active', '独立早期设定不应被移除')
    assert.equal(f.world.readerVisibleClaims(w.workId).length, 0)
  } finally { f.done() }
})

test('T16 多来源：删一个来源仍有有效依据则保留；全部移除才撤回；纠错提示只出现一次并可暂缓', () => {
  const f = fresh(); try {
    const w = f.works.createWork({}); const p1 = f.works.addParagraph(w.workId, w.chapterId, { text: '第一处写她带着铜钥匙。' }); const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '又一回，她拿出那把铜钥匙。' })
    const c = f.world.createClaim(w.workId, { channel: 'fact', content: '她随身带着铜钥匙', evidence: [{ paragraphId: p1.paragraphId, quote: '带着铜钥匙' }, { paragraphId: p2.paragraphId, quote: '拿出那把铜钥匙' }] })
    assert.equal(c.claim.evidence.length, 2)
    const rem1 = f.world.removeEvidence(w.workId, c.claim.evidence[0].id); assert.equal(rem1.stillSupported, true); assert.equal(rem1.retracted.length, 0); assert.equal(f.world.getClaim(w.workId, c.claimId).status, 'active')
    const rem2 = f.world.removeEvidence(w.workId, c.claim.evidence[1].id); assert.equal(rem2.stillSupported, false); assert.equal(f.world.getClaim(w.workId, c.claimId).status, 'retracted')
    const a = f.world.raiseAmbiguityOnce(w.workId, 'who_wrote', '这封信是谁写的存在两种读法，需要集中问一次'); const b = f.world.raiseAmbiguityOnce(w.workId, 'who_wrote', 'same'); assert.equal(a.created, true); assert.equal(b.created, false); assert.equal(f.world.listAmbiguities(w.workId).length, 1)
    f.world.postponeAmbiguity(a.prompt.id); assert.equal(f.world.listAmbiguities(w.workId)[0].status, 'postponed')
    f.world.resolveAmbiguity(a.prompt.id, '作者确认是代笔'); const c2 = f.world.raiseAmbiguityOnce(w.workId, 'who_wrote', 'again'); assert.equal(c2.created, false); assert.equal(c2.suppressed, true); assert.equal(f.world.listAmbiguities(w.workId).length, 1)
  } finally { f.done() }
})

test('T13 手写大纲插入、调序、拆并、落成空白章、正文偏离不覆盖计划、撤销还原', async () => {
  const f = fresh(); try {
    const w = f.works.createWork({ title: '结构书' }); const wId = w.workId
    const a = f.world.addOutlineNode(wId, { title: '第一幕 来信', content: '保留未知的寄信人', nodeType: 'chapter' }); const b = f.world.addOutlineNode(wId, { title: '第二幕 对质', content: '两人第一次正面冲突', nodeType: 'chapter' }); const c = f.world.addOutlineNode(wId, { title: '尾声', content: '', nodeType: 'chapter' })
    const list = () => f.world.getGraph(wId, 'outline').entities.slice().sort((x:any,y:any)=>(x.data.order??0)-(y.data.order??0)).map((e:any)=>e.name)
    assert.deepEqual(list(), ['第一幕 来信', '第二幕 对质', '尾声'])
    // 空内容保留，不强制扩写
    assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===c.entityId).summary, '')
    f.world.moveOutlineNode(wId, c.entityId, 1); assert.deepEqual(list(), ['第一幕 来信', '尾声', '第二幕 对质'])
    const sp = f.world.splitOutlineNode(wId, a.entityId, '第一幕下：读信', '细读信纸'); await new Promise(r=>setTimeout(r,2)); assert.ok(f.world.listEntities(wId,'outline').some((e:any)=>e.id===sp.newNodeId)); assert.ok(list().indexOf('第一幕下：读信') > list().indexOf('第一幕 来信')); assert.ok(sp.opId,'拆分创建节点必须返回可撤销opId'); const spUndo=f.works.undoOperation(sp.opId); assert.equal(spUndo.conflicts.length,0); assert.equal(f.world.listEntities(wId,'outline').some((e:any)=>e.id===sp.newNodeId),false); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===a.entityId).summary,'保留未知的寄信人'); const spRedo=f.works.redoOperation(sp.opId); assert.equal(spRedo.conflicts.length,0); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===sp.newNodeId).summary,'细读信纸'); assert.ok(list().indexOf('第一幕下：读信') > list().indexOf('第一幕 来信')); const gv=f.world.getGraph(wId,'outline').entities.map((e:any)=>e.name); assert.equal(gv.indexOf('第一幕下：读信'), gv.indexOf('第一幕 来信')+1, '图谱大纲必须按计划顺序而非创建顺序输出')
    const beforeInst = f.works.getSnapshot(wId).chapters.length; const inst = f.world.instantiateOutlineNode(wId, a.entityId); assert.ok(inst.chapterId && inst.opId); const snap1 = f.works.getSnapshot(wId); assert.equal(snap1.chapters.find((ch:any)=>ch.id===inst.chapterId).title, '第一幕 来信'); assert.equal(snap1.chapters.find((ch:any)=>ch.id===inst.chapterId).paragraphs.length, 0); assert.equal(snap1.chapters.length, beforeInst + 1); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===a.entityId).data.linkedChapterId, inst.chapterId); const undoneInst = f.works.undoOperation(inst.opId); assert.equal(undoneInst.conflicts.length, 0); assert.equal(f.works.getSnapshot(wId).chapters.length, beforeInst); assert.equal(f.works.getSnapshot(wId).chapters.some((ch:any)=>ch.id===inst.chapterId), false); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===a.entityId).data.linkedChapterId, null); const redoneInst = f.works.redoOperation(inst.opId); assert.equal(redoneInst.conflicts.length, 0); assert.equal(f.works.getSnapshot(wId).chapters.some((ch:any)=>ch.id===inst.chapterId), true); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===a.entityId).data.linkedChapterId, inst.chapterId)
    // 正文标题和内容偏离：仅建议，不改计划或正文
    f.works.renameChapter(wId, inst.chapterId, '第一章 意外改名'); f.works.addParagraph(wId, inst.chapterId, { text: '作者擅自写了计划外内容。' })
    const planBefore = JSON.stringify(f.world.listEntities(wId,'outline')); const textBefore = f.works.getSnapshot(wId).chapters.find((ch:any)=>ch.id===inst.chapterId).paragraphs[0].text
    const dev = f.world.outlineDeviations(wId); assert.ok(dev.some((d:any)=>d.kind==='title-diff')); assert.equal(JSON.stringify(f.world.listEntities(wId,'outline')), planBefore); assert.equal(f.works.getSnapshot(wId).chapters.find((ch:any)=>ch.id===inst.chapterId).paragraphs[0].text, textBefore)
    const m = f.world.addOutlineNode(wId, { title: '合并源', content: '源内容' }); const n = f.world.addOutlineNode(wId, { title: '合并目标', content: '目标内容' }); const mg=f.world.mergeOutlineNodes(wId, m.entityId, n.entityId); assert.ok(f.world.listEntities(wId,'outline').find((e:any)=>e.id===n.entityId).summary.includes('源内容')); assert.ok(mg.opId); const mgUndo=f.works.undoOperation(mg.opId); assert.equal(mgUndo.conflicts.length,0); assert.ok(f.world.listEntities(wId,'outline').some((e:any)=>e.id===m.entityId),'撤销合并恢复源节点'); assert.equal(f.world.listEntities(wId,'outline').find((e:any)=>e.id===n.entityId).summary,'目标内容')
  } finally { f.done() }
})

test('T17 资料室：无归属灵感、跨书仅获准材料、版本追溯、引用记录、缺失附件提示、收藏与书内偏好隔离', () => {
  const f = fresh(); try {
    const A = f.works.createWork({ title: 'A' }).workId; const B = f.works.createWork({ title: 'B' }).workId
    const inbox = f.library.addMaterial({ title: '雨夜灵感', kind: 'note', body: '站台广播忽然停了。', visibility: 'inbox' }).material; assert.equal(inbox.visibility, 'inbox'); assert.equal(inbox.workId, null)
    const privA = f.library.addMaterial({ workId: A, title: 'A 私有秘密', kind: 'note', body: '只有 A 知道的结局' }).material; assert.equal(privA.visibility, 'work')
    const pool = f.library.addMaterial({ workId: A, title: '共享意象', kind: 'note', body: '旧站台的灯', visibility: 'pool' }).material
    const listA = f.library.listMaterials({ workId: A }).map((m:any)=>m.id); const listB = f.library.listMaterials({ workId: B }).map((m:any)=>m.id)
    assert.ok(listA.includes(inbox.id) && listA.includes(privA.id) && listA.includes(pool.id)); assert.ok(listB.includes(inbox.id) && listB.includes(pool.id)); assert.ok(!listB.includes(privA.id))
    assert.throws(() => f.library.readMaterialForWork(B, privA.id), (e:any)=>e.code==='MATERIAL_FORBIDDEN')
    assert.equal(f.library.readMaterialForWork(B, pool.id).title, '共享意象')
    const v2 = f.library.updateMaterial(pool.id, { body: '旧站台的灯熄灭了' }); assert.equal(v2.version, 2); assert.equal(f.library.readMaterialForWork(A, pool.id, 1).body, '旧站台的灯'); assert.equal(f.library.readMaterialForWork(A, pool.id, 2).body, '旧站台的灯熄灭了')
    const p = f.works.addParagraph(A, f.works.getSnapshot(A).chapters[0].id, { text: '原文' }); const use = f.library.recordUsage(A, pool.id, { quote: '旧站台的灯', paragraphId: p.paragraphId }); assert.equal(use.materialVersion, 2); f.library.updateMaterial(pool.id, { body: '第三版' }); const usages = f.library.listUsages(A); assert.equal(usages[0].materialVersion, 2); assert.equal(usages[0].versionBody, '旧站台的灯熄灭了')
    const citation = f.library.citeIntoParagraph(A, inbox.id, { chapterId: f.works.getSnapshot(A).chapters[0].id, mode: 'quote' }); assert.ok(f.works.getSnapshot(A).chapters[0].paragraphs.some((x:any)=>x.id===citation.paragraphId)); assert.equal(f.library.listUsages(A).length, 2)
    const dir = mkdtempSync(join(tmpdir(), 'storyos-att-')); const path = join(dir, '存在.txt'); writeFileSync(path, 'x')
    const missing = f.library.addMaterial({ workId: A, title: '遗失录音', kind: 'audio', filePath: join(dir, '不存在.m4a') }).material; assert.equal(missing.missingAttachment, true)
    const present = f.library.addMaterial({ workId: A, title: '原图', kind: 'image', filePath: path }).material; assert.equal(present.missingAttachment, false); rmSync(dir, { recursive: true, force: true })
    // 收藏只来自明确调用
    const fav = f.library.addFavorite(A, { text: '旧站台的灯', note: '作者喜欢' }); assert.equal(f.library.listFavorites(A).length, 1); assert.equal(f.library.listFavorites(B).length, 0); f.library.removeFavorite(A, fav.favoriteId); assert.equal(f.library.listFavorites(A).length, 0)
    // 书内偏好与另一书隔离，忘记后不再进入取材，恢复可回
    const pref = f.library.rememberPreference(A, { kind: 'ban_expression', content: '本书禁用“仿佛整个世界都安静了”' }); assert.equal(f.library.activePreferences(A).length, 1); assert.equal(f.library.activePreferences(A).some((x:any)=>x.id===pref.preferenceId), true); assert.equal(f.library.activePreferences(B).length, 0); assert.equal(f.library.listPreferences(B).length, 0)
    f.library.forgetPreference(pref.preferenceId); assert.equal(f.library.activePreferences(A).length, 0); assert.equal(f.library.listPreferences(A, { includeInactive: true }).length, 1); assert.equal(f.library.listPreferences(A, { includeInactive: true })[0].source, 'author_explicit')
    f.library.updatePreference(pref.preferenceId, { active: true }); assert.equal(f.library.activePreferences(A).length, 1)
    assert.throws(() => f.library.rememberPreference(A, { content: '学习到的偏好', source: 'inferred' }), (e:any)=>e.code==='FORBIDDEN_SOURCE')
  } finally { f.done() }
})