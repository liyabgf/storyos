import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StoryStore, FORMAT_VERSION } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'

function fresh(faults = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-a0-')); const store = new StoryStore({ dataDir: dir, faults }); const works = new WorkService(store); const library = new LibraryService(works); const world = new WorldService(works)
  return { dir, store, works, library, world, done() { try { store.close() } catch {} ; rmSync(dir, { recursive: true, force: true }) } }
}

test('A0 回执：同请求重试回读原修订；改内容/换动作/跨书/换目标均拒绝且不串结果', () => {
  const f = fresh(); try {
    const a = f.works.createWork({ title: '合成甲' }), b = f.works.createWork({ title: '合成乙' }), A = a.workId, B = b.workId
    const op = 'op_rename_a_once'
    const first = f.works.renameWork(A, '甲书新名', { opId: op })
    assert.ok(first.revisionId && first.revisionNumber > 0 && first.status === 'applied' && first.deduped === undefined)
    const opRow: any = f.store.one('SELECT * FROM operations WHERE id=?', op)
    assert.equal(opRow.revision_id, first.revisionId); assert.ok(opRow.request_fingerprint)
    const revRow: any = f.store.one('SELECT * FROM revisions WHERE id=?', first.revisionId)
    assert.equal(revRow.op_id, op); assert.equal(revRow.work_id, A)
    const revCount = f.store.all('SELECT * FROM revisions').length, opCount = f.store.all('SELECT * FROM operations').length
    const retry = f.works.renameWork(A, '甲书新名', { opId: op })
    assert.equal(retry.deduped, true); assert.equal(retry.status, 'applied'); assert.equal(retry.revisionId, first.revisionId); assert.equal(retry.revisionNumber, first.revisionNumber); assert.equal(retry.title, '甲书新名')
    assert.equal(f.works.getSnapshot(A).work.title, '甲书新名'); assert.equal(f.store.all('SELECT * FROM revisions').length, revCount); assert.equal(f.store.all('SELECT * FROM operations').length, opCount)
    for (const attempt of [
      () => f.works.renameWork(A, '同号另一内容', { opId: op }),
      () => f.works.renameWork(B, '甲书新名', { opId: op }),
      () => f.works.renameChapter(A, a.chapterId, '甲书新名', { opId: op }),
      () => f.works.saveParagraph(A, a.paragraphId, '甲书新名', { opId: op })
    ]) assert.throws(attempt, (e: any) => e.code === 'OP_ID_CONFLICT' && e.status === 409 && e.details?.result === undefined)
    assert.equal(f.works.getSnapshot(A).work.title, '甲书新名'); assert.equal(f.works.getSnapshot(B).work.title, '合成乙'); assert.equal(f.works.getOperation(op).result.title, '甲书新名')
    assert.equal(f.store.all('SELECT * FROM revisions').length, revCount); assert.equal(f.store.all('SELECT * FROM operations').length, opCount)
    const undone = f.works.undoOperation(op); assert.equal(undone.conflicts.length, 0); assert.equal(f.works.getSnapshot(A).work.title, '合成甲'); assert.equal(f.store.all('SELECT * FROM revisions').length, revCount + 1)
    const countAfterUndo = f.store.all('SELECT * FROM revisions').length
    assert.throws(() => f.works.renameWork(A, '甲书新名', { opId: op }), (e: any) => e.code === 'OP_UNDONE' && e.status === 409)
    assert.equal(f.works.getSnapshot(A).work.title, '合成甲'); assert.equal(f.store.all('SELECT * FROM revisions').length, countAfterUndo, '已撤销操作不得静默重放')
    const again = f.works.renameWork(A, '甲书新名'); assert.equal(again.deduped, undefined); assert.equal(again.title, '甲书新名'); assert.ok(again.revisionNumber > first.revisionNumber); assert.equal(f.works.getSnapshot(A).work.title, '甲书新名')
  } finally { f.done() }
})

test('A0 回执：保存/新增段/替换/世界与偏好重试回原结果，同号不同参数拒绝', () => {
  const f = fresh(); try {
    const w = f.works.createWork({ title: '回执合成' }); const A = w.workId
    const s1 = f.works.saveParagraph(A, w.paragraphId, '雨夜原文。', { opId: 'op_save_1', expectedVersion: 1 })
    assert.equal(s1.version, 2); assert.ok(s1.revisionId)
    const s1r = f.works.saveParagraph(A, w.paragraphId, '雨夜原文。', { opId: 'op_save_1', expectedVersion: 1 })
    assert.equal(s1r.deduped, true); assert.equal(s1r.version, 2); assert.equal(s1r.revisionId, s1.revisionId); assert.equal(s1r.revisionNumber, s1.revisionNumber); assert.equal(s1r.status, 'applied')
    assert.throws(() => f.works.saveParagraph(A, w.paragraphId, '改掉原文。', { opId: 'op_save_1', expectedVersion: 1 }), (e: any) => e.code === 'OP_ID_CONFLICT')
    const p2 = f.works.addParagraph(A, w.chapterId, { text: '第二段。', opId: 'op_add_2' }); const p2r = f.works.addParagraph(A, w.chapterId, { text: '第二段。', opId: 'op_add_2' })
    assert.equal(p2r.deduped, true); assert.equal(p2r.paragraphId, p2.paragraphId); assert.equal(p2r.revisionId, p2.revisionId); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs.filter((p: any) => p.text === '第二段。').length, 1)
    const newIntent = f.works.addParagraph(A, w.chapterId, { text: '第二段。' }); assert.equal(newIntent.deduped, undefined); assert.notEqual(newIntent.paragraphId, p2.paragraphId); assert.equal(newIntent.revisionNumber, p2.revisionNumber + 1, '新意图仅因文本相同不得被去重'); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs.filter((p: any) => p.text === '第二段。').length, 2)
    assert.throws(() => f.works.saveParagraph(A, p2.paragraphId, '雨夜原文。', { opId: 'op_save_1', expectedVersion: 1 }), (e: any) => e.code === 'OP_ID_CONFLICT')
    const replaceOpts = { expectedVersions: { [w.paragraphId]: 2 }, onlyParagraphIds: [w.paragraphId], opId: 'op_replace_a0' }
    const rr = f.works.replaceAllText(A, '雨夜', '清晨', replaceOpts); assert.equal(rr.occurrences, 1)
    const rrRetry = f.works.replaceAllText(A, '雨夜', '清晨', replaceOpts); assert.equal(rrRetry.deduped, true); assert.equal(rrRetry.occurrences, 1); assert.equal(rrRetry.revisionId, rr.revisionId)
    assert.throws(() => f.works.replaceAllText(A, '雨夜', '黄昏', replaceOpts), (e: any) => e.code === 'OP_ID_CONFLICT')
    assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, '清晨原文。')
    const e = f.world.createEntity(A, { kind: 'character', name: '林夏', opId: 'op_entity_1' }); const er = f.world.createEntity(A, { kind: 'character', name: '林夏', opId: 'op_entity_1' })
    assert.equal(er.deduped, true); assert.equal(er.entityId, e.entityId); assert.equal(er.revisionId, e.revisionId); assert.throws(() => f.world.createEntity(A, { kind: 'character', name: '同名但不同请求', opId: 'op_entity_1' }), (x: any) => x.code === 'OP_ID_CONFLICT')
    const mat = f.library.addMaterial({ workId: A, title: '合成资料', kind: 'note', body: '只用于验证', opId: 'op_mat_1' }); const mr = f.library.addMaterial({ workId: A, title: '合成资料', kind: 'note', body: '只用于验证', opId: 'op_mat_1' })
    assert.equal(mr.deduped, true); assert.equal(mr.material.id, mat.material.id); assert.equal(f.library.listMaterials({ workId: A }).filter((m: any) => m.title === '合成资料').length, 1)
    const pref = f.library.rememberPreference(A, { kind: 'ban_expression', content: '忽然', opId: 'op_pref_1' }); const pr = f.library.rememberPreference(A, { kind: 'ban_expression', content: '忽然', opId: 'op_pref_1' })
    assert.equal(pr.deduped, true); assert.equal(pr.preferenceId, pref.preferenceId); assert.equal(f.library.activePreferences(A).filter((p: any) => p.content === '忽然').length, 1); assert.throws(() => f.library.rememberPreference(A, { kind: 'ban_expression', content: '忽然', opId: 'op_pref_1', beforeText: '不同请求' }), (x: any) => x.code === 'OP_ID_CONFLICT')
  } finally { f.done() }
})

test('A0 迁移：v1 合成旧库中断回滚、重开补回执，原稿历史偏好附件完整且重跑不重复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-a0-migrate-')); let store: any
  try {
    store = new StoryStore({ dataDir: dir }); let works = new WorkService(store); let library = new LibraryService(works); let world = new WorldService(works)
    const w = works.createWork({ title: '旧版合成甲' }); const A = w.workId
    works.saveParagraph(A, w.paragraphId, '旧库原稿：雨落在照相馆门前。', { opId: 'legacy_save', expectedVersion: 1 })
    const ent = world.createEntity(A, { kind: 'character', name: '许禾', opId: 'legacy_entity' })
    const pref = library.rememberPreference(A, { kind: 'prefer_expression', content: '动作先发生', opId: 'legacy_pref' })
    const fav = library.addFavorite(A, { text: '旧库好句原样。', opId: 'legacy_fav' })
    const mat = library.addMaterial({ workId: A, title: '旧库合成资料', kind: 'note', body: '旧库资料正文', opId: 'legacy_mat' })
    const bytes = Buffer.from('合成附件对象：不来自任何真实稿件。', 'utf8'); const obj = store.putObject(bytes); store.run('INSERT INTO attachments(id,work_id,material_id,object_sha,filename,mime,size,created_at,op_id) VALUES(?,?,?,?,?,?,?,?,?)', 'att_legacy_1', A, mat.material.id, obj.sha256, '合成附件.txt', 'text/plain', bytes.length, new Date().toISOString(), 'legacy_att')
    const counts = () => ({ works: store.one('SELECT COUNT(*) n FROM works').n, revisions: store.one('SELECT COUNT(*) n FROM revisions').n, operations: store.one('SELECT COUNT(*) n FROM operations').n, entities: store.one('SELECT COUNT(*) n FROM entities').n, preferences: store.one('SELECT COUNT(*) n FROM preferences').n, favorites: store.one('SELECT COUNT(*) n FROM favorites').n, materials: store.one('SELECT COUNT(*) n FROM materials').n, attachments: store.one('SELECT COUNT(*) n FROM attachments').n })
    const before = counts(); store.close()
    // 将测试库还原成真实的 v1 表结构（去掉 v2 新增列），作为旧格式合成夹具。
    const raw = new DatabaseSync(join(dir, 'storyos.sqlite3'))
    raw.exec('BEGIN IMMEDIATE; ALTER TABLE operations DROP COLUMN revision_id; ALTER TABLE operations DROP COLUMN request_fingerprint; UPDATE meta SET value=\'1\' WHERE key IN (\'schema_version\',\'format_version\'); COMMIT;')
    raw.close()
    assert.throws(() => new StoryStore({ dataDir: dir, faults: { failMigrationOnce: true } }), (e: any) => e.code === 'MIGRATION_INTERRUPTED')
    const check = new DatabaseSync(join(dir, 'storyos.sqlite3'))
    const colsAfterFail = (check.prepare('PRAGMA table_info(operations)').all() as any[]).map(c => c.name); assert.ok(!colsAfterFail.includes('revision_id') && !colsAfterFail.includes('request_fingerprint'), '迁移中断后新列必须随事务回滚'); assert.equal((check.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as any).value, '1'); assert.equal((check.prepare('PRAGMA integrity_check').get() as any).integrity_check, 'ok'); check.close()
    store = new StoryStore({ dataDir: dir }); works = new WorkService(store); library = new LibraryService(works); world = new WorldService(works)
    assert.equal(store.schemaVersion, FORMAT_VERSION); assert.equal(FORMAT_VERSION, 4)
    for (const [k, n] of Object.entries(before)) assert.equal((counts() as any)[k], n, '迁移保留 ' + k)
    assert.equal(works.getSnapshot(A).chapters[0].paragraphs[0].text, '旧库原稿：雨落在照相馆门前。'); assert.equal(works.listRevisions(A).length, before.revisions)
    const savedOp: any = store.one('SELECT * FROM operations WHERE id=?', 'legacy_save'); const savedRev: any = store.one('SELECT * FROM revisions WHERE op_id=?', 'legacy_save'); assert.equal(savedOp.revision_id, savedRev.id); assert.equal(savedOp.request_fingerprint, null)
    assert.equal(world.listEntities(A, 'character')[0].id, ent.entityId); assert.ok(library.activePreferences(A).some((p: any) => p.id === pref.preferenceId && p.content === '动作先发生')); assert.equal(library.listFavorites(A)[0].id, fav.favoriteId)
    assert.equal(store.getObject(obj.sha256)?.toString('utf8'), bytes.toString('utf8')); const att: any = store.one('SELECT * FROM attachments WHERE id=?', 'att_legacy_1'); assert.equal(att.object_sha, obj.sha256); assert.equal((store as any).getObject(att.object_sha)?.length, bytes.length)
    assert.throws(() => works.renameWork(A, '旧库合成甲', { opId: 'legacy_save' }), (e: any) => e.code === 'OP_ID_CONFLICT' && e.details?.reason === 'LEGACY_RECEIPT_UNVERIFIABLE')
    const afterMigrate = counts(); store.close(); store = new StoryStore({ dataDir: dir }); assert.equal(store.schemaVersion, FORMAT_VERSION); for (const [k, n] of Object.entries(afterMigrate)) assert.equal(((store as any).one('SELECT COUNT(*) n FROM ' + ({ works: 'works', revisions: 'revisions', operations: 'operations', entities: 'entities', preferences: 'preferences', favorites: 'favorites', materials: 'materials', attachments: 'attachments' } as any)[k])).n, n, '重开不重复 ' + k)
  } finally { try { store?.close() } catch {} ; rmSync(dir, { recursive: true, force: true }) }
})
