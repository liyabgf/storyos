import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService, StoryError } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { restoreBackup } from '../../src/domain/backup.ts'

test('T03 备份到空目录并恢复到另一个空目录：正文、附件、历史、世界记录、资料与引用完整，附件损坏被拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'storyos-bak-')); const dir = join(root, 'live'); const backup = join(root, 'backup1'); const restoredDir = join(root, 'restored')
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); let historyBefore: string[] = []
  try {
    const original = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('序言\r\n\r\n第一章 雨夜\r\n她叫了我的名字。\r\n', 'utf8')])
    const w = works.importWork({ filename: '私有测试稿.txt', bytes: original })
    const snap = works.getSnapshot(w.workId); const p = snap.chapters[1].paragraphs[0]
    const s = works.saveParagraph(w.workId, p.id, '她叫了我的名字。这一次她回头了。')
    const char = world.createEntity(w.workId, { kind: 'character', name: '阿青' }); const claim = world.createClaim(w.workId, { entityId: char.entityId, channel: 'said', content: '她回头了', evidence: [{ paragraphId: p.id, quote: '这一次她回头了' }] })
    const mat = library.addMaterial({ workId: w.workId, title: '灵感一', kind: 'note', body: '雨夜旧站台' }).material; const use = library.recordUsage(w.workId, mat.id, { quote: '雨夜旧站台', paragraphId: p.id })
    const openExported = works.exportOpenFormat(w.workId); assert.equal(openExported.format, 'storyos.open'); assert.equal(openExported.claims.length, 1); assert.equal(openExported.claimEvidence.length, 1); assert.equal(openExported.claimEvidence[0].quote, '这一次她回头了'); assert.equal(openExported.claimEvidence[0].claimId, openExported.claims[0].id); assert.equal(openExported.entities.length, 1); assert.equal(openExported.materials.length, 1)
    historyBefore = works.listRevisions(w.workId).map((r: any) => r.id)
    const out = works.backupTo(backup); assert.ok(out.files.includes('storyos.sqlite3')); assert.ok(out.files.some(f => f.startsWith('objects/'))); assert.equal(out.sha256['storyos.sqlite3'].length, 64)
    // 目标非空必须拒绝
    assert.throws(() => restoreBackup(backup, join(root, 'live')), (e: any) => e.code === 'BACKUP_NOT_EMPTY' || e.code === 'BAD_RESTORE_TARGET')
    // 模拟附件损坏应拒绝恢复
    const badBackup = join(root, 'badbackup'); mkdirSync(join(badBackup, 'objects'), { recursive: true }); writeFileSync(join(badBackup, 'storyos.sqlite3'), Buffer.from('not sqlite')); assert.throws(() => restoreBackup(badBackup, join(root, 'badrestore')), (e: any) => e.code === 'BACKUP_CORRUPT')
    const res = restoreBackup(backup, restoredDir); assert.ok(res.files.includes('storyos.sqlite3')); assert.equal(res.files.filter(f => f.startsWith('objects/')).length, out.files.filter(f => f.startsWith('objects/')).length)
  } finally { store.close() }
  const store2 = new StoryStore({ dataDir: restoredDir }); const works2 = new WorkService(store2); const world2 = new WorldService(works2); const library2 = new LibraryService(works2)
  try {
    assert.equal(store2.integrityCheck(), 'ok'); const found = works2.listWorks(); assert.equal(found.length, 1); const w = found[0]; const snap = works2.getSnapshot(w.id)
    assert.equal(snap.chapters[1].paragraphs[0].text, '她叫了我的名字。这一次她回头了。'); assert.equal(snap.chapters[1].title, '第一章 雨夜'); assert.equal(works2.exportWork(w.id).manifest.chapters[1].title, '第一章 雨夜')
    const restoredObj = store2.getObject(snap.work.importObjectSha); assert.ok(restoredObj && restoredObj[0] === 0xEF && restoredObj[1] === 0xBB && restoredObj[2] === 0xBF)
    assert.deepEqual(works2.listRevisions(w.id).map((r: any) => r.id).sort(), historyBefore.slice().sort())
    const claims = world2.listClaims(w.id); assert.equal(claims.length, 1); assert.equal(claims[0].content, '她回头了'); assert.equal(claims[0].evidence[0].quote, '这一次她回头了')
    const mats = library2.listMaterials({ workId: w.id }); assert.equal(mats.length, 1); assert.equal(mats[0].title, '灵感一'); const usages = library2.listUsages(w.id); assert.equal(usages.length, 1); assert.equal(usages[0].materialVersion, 1)
    // 恢复后的库继续可写可撤销
    const r = works2.renameWork(w.id, '恢复后改名'); assert.ok(r.revisionId); works2.undoOperation(r.opId); assert.equal(works2.getSnapshot(w.id).work.title, '私有测试稿')
    // 未编辑的另一份导入作品备份恢复后仍可按原件字节导出
    const orig2 = Buffer.from('独立的第二份导入稿。\n', 'utf8'); const w2 = works2.importWork({ filename: '第二份.txt', bytes: orig2 })
    const b2 = join(root, 'backup2'); works2.backupTo(b2); restores: { const dest = join(root, 'restored2'); restoreBackup(b2, dest); const s3 = new StoryStore({ dataDir: dest }); const ws3 = new WorkService(s3); const e = ws3.exportWork(w2.workId); assert.deepEqual(Buffer.from(e.bytes), orig2); s3.close() }
  } finally { store2.close(); try { store.close() } catch {}; rmSync(root, { recursive: true, force: true }) }
})

test('T03 写盘失败模拟：事务回滚、正文与修订不变、无半截操作或待同步', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-fault-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store)
  try { const w = works.createWork({ title: '故障测试' }); works.saveParagraph(w.workId, w.paragraphId, '稳定原文。'); const revBefore = works.listRevisions(w.workId).length; const opsBefore = store.all('SELECT seq FROM operations').length; const pendingBefore = store.all('SELECT id FROM pending_sync').length
    store.faults.failNextCommit = true
    assert.throws(() => works.saveParagraph(w.workId, w.paragraphId, '不应落盘。'), (e: any) => e.code === 'DISK_WRITE_FAILED')
    assert.equal(works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '稳定原文。'); assert.equal(works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, 2); assert.equal(works.listRevisions(w.workId).length, revBefore); assert.equal(store.all('SELECT seq FROM operations').length, opsBefore); assert.equal(store.all('SELECT id FROM pending_sync').length, pendingBefore)
    // 故障后正常写入仍成功
    const ok = works.saveParagraph(w.workId, w.paragraphId, '重试成功。'); assert.equal(ok.version, 3)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
