import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { restoreBackup, restoreBackupReviewed } from '../../src/domain/backup.ts'

test('C2 备份清单与带核对恢复：备份后停用/确认/改内容/删除/仅更新时间/新增的全局规则均按真实决定处理；旧备份有/无live与损坏清单边界', () => {
  const root = mkdtempSync(join(tmpdir(), 'storyos-bak-review-')); const dir = join(root, 'live'); const bdir = join(root, 'backup')
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const library = new LibraryService(works)
  let g1: any, g2: any, g3: any, g4: any, g5: any, g6: any, wp: any, workId = ''
  try {
    const w = works.createWork({ title: '恢复核对合成' }); workId = w.workId; works.saveParagraph(workId, w.paragraphId, '正文不应被恢复核对改变。')
    g1 = library.rememberPreference(null, { kind: 'ban_expression', content: '跨书规则一：旧快照仍启用但后来被作者停用', scope: 'global' }); g2 = library.rememberPreference(null, { kind: 'ban_expression', content: '跨书规则二：快照待核后来作者已确认', scope: 'global' }); wp = library.rememberPreference(workId, { kind: 'prefer_expression', content: '本书规则应保留' })
    g4 = library.rememberPreference(null, { kind: 'ban_expression', content: '跨书规则四：快照原文将被后来改内容', scope: 'global' }); g5 = library.rememberPreference(null, { kind: 'ban_expression', content: '跨书规则五：快照存在但后来被删除', scope: 'global' }); g6 = library.rememberPreference(null, { kind: 'ban_expression', content: '跨书规则六：只更新过时间戳', scope: 'global' })
    library.updatePreference(g2.preferenceId, { quarantined: true }) // 备份时：g2 仍是待核旧项
    const backup = works.backupTo(bdir); assert.ok(backup.files.includes('backup-manifest.json')); assert.equal(backup.sha256['backup-manifest.json'].length, 64)
    const manifest = JSON.parse(fs.readFileSync(join(bdir, 'backup-manifest.json'), 'utf8')); assert.equal(manifest.format, 'storyos.backup.manifest'); assert.equal(manifest.sqliteSha256, backup.sha256['storyos.sqlite3']); assert.equal(manifest.preferences.filter((p: any) => p.scope === 'global').length, 5); assert.ok(manifest.opSeq > 0 && typeof manifest.createdAt === 'string')
    // 备份之后的真实决定：停用 g1、作者集中确认 g2、改 g4 内容、删除 g5、仅推进 g6 updated_at、新建 g3。
    library.forgetPreference(g1.preferenceId, { expectedWorkId: workId }); library.updatePreference(g2.preferenceId, { quarantined: false }, { expectedWorkId: workId }); library.updatePreference(g4.preferenceId, { content: '跨书规则四：作者在备份后改成了新文字' }, { expectedWorkId: workId }); store.run('DELETE FROM preferences WHERE id=?', g5.preferenceId); store.run('UPDATE preferences SET updated_at=? WHERE id=?', '2099-01-01T00:00:00.000Z', g6.preferenceId); g3 = library.rememberPreference(null, { kind: 'prefer_expression', content: '备份之后新增的全局规则三', scope: 'global' })
  } finally { store.close() }
  const target = join(root, 'restored'); const res = restoreBackupReviewed(bdir, target, { liveDataDir: dir }); assert.equal(res.manifestPresent, true); assert.equal(res.review.liveCompared, true); assert.ok(res.files.includes('backup-manifest.json')); assert.deepEqual(res.review.liveOnlyGlobalIds, [g3.preferenceId]); assert.ok(res.review.warnings.some((x: string) => x.includes('不在旧备份快照')))
  const q1 = res.review.quarantined.find((x: any) => x.id === g1.preferenceId); assert.ok(q1 && q1.alreadyQuarantined === false); assert.match(q1.reason, /停用或恢复/); const q2 = res.review.quarantined.find((x: any) => x.id === g2.preferenceId); assert.ok(q2 && q2.alreadyQuarantined === true); assert.match(q2.reason, /确认保留|重新待核/)
  const q4 = res.review.quarantined.find((x: any) => x.id === g4.preferenceId), q5 = res.review.quarantined.find((x: any) => x.id === g5.preferenceId), q6 = res.review.quarantined.find((x: any) => x.id === g6.preferenceId); assert.ok(q4 && q4.alreadyQuarantined === false); assert.match(q4.reason, /修改过.*内容/); assert.ok(q5 && q5.alreadyQuarantined === false); assert.match(q5.reason, /不存在.*删除或迁移/); assert.ok(q6 && q6.alreadyQuarantined === false); assert.match(q6.reason, /更新过/)
  const s2 = new StoryStore({ dataDir: target }); const w2 = new WorkService(s2); const l2 = new LibraryService(w2)
  try {
    assert.equal(s2.integrityCheck(), 'ok'); assert.equal(w2.getSnapshot(workId).chapters[0].paragraphs[0].text, '正文不应被恢复核对改变。')
    const r1: any = s2.one('SELECT active,quarantined,content FROM preferences WHERE id=?', g1.preferenceId); assert.equal(r1.active, 1); assert.equal(r1.quarantined, 1, '旧文本仍在快照里，但必须隔离不能跨书复活'); const eff = l2.effectivePreferences(workId).map((p: any) => p.id); assert.ok(!eff.includes(g1.preferenceId) && !eff.includes(g2.preferenceId) && !eff.includes(g4.preferenceId) && !eff.includes(g5.preferenceId) && !eff.includes(g6.preferenceId)); assert.ok(eff.includes(wp.preferenceId)); assert.equal((s2.one('SELECT quarantined FROM preferences WHERE id=?', g5.preferenceId) as any).quarantined, 1, 'live 已删除的旧规则快照文字仍隔离保留供审计'); assert.equal((s2.one('SELECT content FROM preferences WHERE id=?', g4.preferenceId) as any).content, '跨书规则四：快照原文将被后来改内容', '恢复不会把备份后的新文字塞回旧快照'); const other = w2.createWork({ title: '恢复后的另一本书' }); assert.ok(!l2.effectivePreferences(other.workId).some((p: any) => p.id === g1.preferenceId))
    assert.ok(s2.one("SELECT value FROM meta WHERE key='last_restore_review'"))
    // 作者在恢复库中明确确认保留 g1：旧文字只在作者重新决定后才生效；不是恢复流程自动解除。
    l2.updatePreference(g1.preferenceId, { quarantined: false }, { expectedWorkId: workId }); assert.ok(l2.effectivePreferences(other.workId).some((p: any) => p.id === g1.preferenceId)); assert.ok(!l2.effectivePreferences(other.workId).some((p: any) => p.content.includes('备份之后新增')))
  } finally { s2.close() }
  // 无清单的旧式备份且没有当前库可核对：恢复的活跃全局项仍先隔离待核；原备份源不被修改。
  const oldDir = join(root, 'old-style-backup'); fs.cpSync(bdir, oldDir, { recursive: true }); fs.rmSync(join(oldDir, 'backup-manifest.json')); const oldTarget = join(root, 'old-restored'); const oldRes = restoreBackupReviewed(oldDir, oldTarget); assert.equal(oldRes.manifestPresent, false); assert.equal(oldRes.review.liveCompared, false); assert.ok(oldRes.review.warnings.some((x: string) => x.includes('旧式备份'))); assert.ok(oldRes.review.quarantined.some((x: any) => x.id === g1.preferenceId && x.alreadyQuarantined === false)); for (const g of [g4, g6]) assert.ok(oldRes.review.quarantined.some((x: any) => x.id === g.preferenceId && x.alreadyQuarantined === false && /无法确认/.test(x.reason))); const s3 = new StoryStore({ dataDir: oldTarget }); try { for (const g of [g1, g2, g4, g5, g6]) assert.equal((s3.one('SELECT quarantined FROM preferences WHERE id=?', g.preferenceId) as any).quarantined, 1, '无可核对live时所有快照全局项先待核：' + g.preferenceId) } finally { s3.close() }
  // 无清单但 live 可读：仍逐项比对。旧快照 g1 停用、g4 改内容、g5 删除、g6 更新；g2 快照已待核保持并报告 live 后来确认。
  const oldLiveTarget = join(root, 'old-with-live'); const oldLive = restoreBackupReviewed(oldDir, oldLiveTarget, { liveDataDir: dir }); assert.equal(oldLive.manifestPresent, false); assert.equal(oldLive.review.liveCompared, true); assert.ok(oldLive.review.warnings.some((x: string) => x.includes('旧式备份'))); assert.ok(!oldLive.review.warnings.some((x: string) => x.includes('未找到当前库'))); for (const [g, re] of [[g1, /停用或恢复/], [g4, /修改过.*内容/], [g5, /不存在.*删除或迁移/], [g6, /更新过/]] as any[]) { const item = oldLive.review.quarantined.find((x: any) => x.id === g.preferenceId); assert.ok(item && item.alreadyQuarantined === false, '无清单+live 应识别 ' + g.preferenceId); assert.match(item.reason, re) } const stillQ2 = oldLive.review.quarantined.find((x: any) => x.id === g2.preferenceId); assert.ok(stillQ2 && stillQ2.alreadyQuarantined === true, '快照时已待核的 g2 仍待核；备份后的确认不会自动带入旧快照'); assert.deepEqual(oldLive.review.liveOnlyGlobalIds, [g3.preferenceId]); const s4 = new StoryStore({ dataDir: oldLiveTarget }); try { for (const g of [g1, g2, g4, g5, g6]) assert.equal((s4.one('SELECT quarantined FROM preferences WHERE id=?', g.preferenceId) as any).quarantined, 1); assert.equal((s4.one('SELECT quarantined FROM preferences WHERE id=?', wp.preferenceId) as any).quarantined, 0) } finally { s4.close() }
  // 无清单仍可普通恢复到空目录；清单库摘要不匹配或对象损坏时拒绝写入新目标。
  const plainTarget = join(root, 'plain-old'); const plain = restoreBackup(oldDir, plainTarget); assert.equal(plain.manifestPresent, false); assert.ok(fs.existsSync(join(plainTarget, 'storyos.sqlite3')))
  const badDir = join(root, 'bad-manifest'); fs.cpSync(bdir, badDir, { recursive: true }); const mm = JSON.parse(fs.readFileSync(join(badDir, 'backup-manifest.json'), 'utf8')); mm.sqliteSha256 = '0'.repeat(64); fs.writeFileSync(join(badDir, 'backup-manifest.json'), JSON.stringify(mm)); const badTarget = join(root, 'bad-target'); assert.throws(() => restoreBackup(badDir, badTarget), (e: any) => e.code === 'BACKUP_CORRUPT'); assert.equal(fs.existsSync(badTarget), false)
  rmSync(root, { recursive: true, force: true })
})
