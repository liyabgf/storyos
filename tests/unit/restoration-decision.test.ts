import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { restoreBackupReviewed } from '../../src/domain/backup.ts'

test('恢复后待核偏好：领域只允许作者明确确认或拒绝；确认才投放，拒绝停用并继续隔离，留审计且不复活未确认项', () => {
  const root = mkdtempSync(join(tmpdir(), 'storyos-restore-decision-')); const live = join(root, 'live'), backup = join(root, 'backup'), restored = join(root, 'restored'); let workId = '', otherId = '', gaId = '', gbId = '', gcId = ''
  try {
    const s = new StoryStore({ dataDir: live }); const w = new WorkService(s); const lib = new LibraryService(w); const a = w.createWork({ title: '恢复决定合成甲' }); workId = a.workId; w.saveParagraph(workId, a.paragraphId, '恢复决定不应改正文。'); otherId = w.createWork({ title: '恢复决定合成乙' }).workId
    gaId = lib.rememberPreference(null, { content: 'GLOBAL_R12_CONFIRM：旧跨书规则甲', scope: 'global' }).preferenceId; gbId = lib.rememberPreference(null, { content: 'GLOBAL_R12_REJECT：旧跨书规则乙', scope: 'global' }).preferenceId; gcId = lib.rememberPreference(null, { content: 'GLOBAL_R12_UNRESOLVED：未决定旧跨书规则丙', scope: 'global' }).preferenceId
    w.backupTo(backup); lib.forgetPreference(gaId, { expectedWorkId: workId }); lib.updatePreference(gbId, { content: '备份后作者改过的新文字' }); s.run('UPDATE preferences SET updated_at=? WHERE id=?', '2099-01-01T00:00:00.000Z', gcId); s.close()
    const res: any = restoreBackupReviewed(backup, restored, { liveDataDir: live }); for (const id of [gaId, gbId, gcId]) assert.ok(res.review.quarantined.some((x: any) => x.id === id), '恢复后旧全局项先隔离待核: ' + id + ' ids=' + [gaId, gbId, gcId].join(',') + ' actual=' + JSON.stringify(res.review.quarantined.map((x: any) => x.id)))
    const s2 = new StoryStore({ dataDir: restored }); const w2 = new WorkService(s2); const l2 = new LibraryService(w2)
    try {
      for (const wid of [workId, otherId]) { const ids = l2.effectivePreferences(wid).map((p: any) => p.id); for (const id of [gaId, gbId, gcId]) assert.ok(!ids.includes(id), '未由作者决定前不得投放') }
      assert.throws(() => l2.resolveRestoredPreference(gaId, 'maybe' as any, { expectedWorkId: workId, opId: 'op_bad_decision' }), (e: any) => e.code === 'BAD_RESTORE_DECISION')
      const conf: any = l2.resolveRestoredPreference(gaId, 'confirm', { expectedWorkId: workId, opId: 'op_r12_confirm' }); assert.equal(conf.decision, 'confirm'); assert.equal(Number(conf.preference.active), 1); assert.equal(Number(conf.preference.quarantined), 0); assert.equal(conf.preference.workId ?? null, null); assert.ok(l2.effectivePreferences(otherId).some((p: any) => p.id === gaId), '明确确认后旧全局规则才跨书投放')
      const rej: any = l2.resolveRestoredPreference(gbId, 'reject', { expectedWorkId: workId, opId: 'op_r12_reject' }); assert.equal(rej.decision, 'reject'); const rb: any = s2.one('SELECT * FROM preferences WHERE id=?', gbId); assert.equal(rb.active, 0); assert.equal(rb.quarantined, 1); assert.ok(rb.forgotten_at); assert.match(rb.content, /GLOBAL_R12_REJECT：旧跨书规则乙/, '恢复的旧快照原文字保留供审计，不写回备份后新文字'); for (const wid of [workId, otherId]) assert.ok(!l2.effectivePreferences(wid).some((p: any) => p.id === gbId), '拒绝后绝不投放'); const unresolved: any = s2.one('SELECT active,quarantined FROM preferences WHERE id=?', gcId); assert.equal(unresolved.active, 1); assert.equal(unresolved.quarantined, 1, '未决定项保持隔离')
      assert.throws(() => l2.resolveRestoredPreference(gbId, 'confirm', { expectedWorkId: workId, opId: 'op_should_fail' }), (e: any) => e.code === 'NOT_RESTORED_PENDING', '已拒绝的不再是待核项，必须走明确恢复流程'); assert.equal((s2.one('SELECT active,quarantined FROM preferences WHERE id=?', gcId) as any).quarantined, 1, '其它待核项不因操作某一条而被自动确认')
      const ops: any[] = s2.all("SELECT id,type,summary,result_json,status FROM operations WHERE type='resolve_restored_preference' ORDER BY seq"); assert.deepEqual(ops.map(o => o.id), ['op_r12_confirm', 'op_r12_reject']); assert.deepEqual(ops.map(o => JSON.parse(o.result_json).decision), ['confirm', 'reject']); assert.ok(ops[0].summary.includes('确认') && ops[1].summary.includes('拒绝')); assert.equal(s2.integrityCheck(), 'ok')
      // 重放同操作幂等：不再次改状态、不新增审计。
      const rep: any = l2.resolveRestoredPreference(gaId, 'confirm', { expectedWorkId: workId, opId: 'op_r12_confirm' }); assert.ok(rep.alreadyApplied || rep.already || rep.deduped || rep.already === 1, '相同 opId 重放按原回执返回'); assert.equal(s2.one("SELECT COUNT(*) n FROM operations WHERE type='resolve_restored_preference'").n, 2)
      const snap = w2.getSnapshot(workId); assert.equal(snap.chapters[0].paragraphs[0].text, '恢复决定不应改正文。')
    } finally { s2.close() }
    // 只读来源备份未改：恢复后决定不回写备份目录。
    const s3 = new StoryStore({ dataDir: backup }); try { assert.equal((s3.one('SELECT active FROM preferences WHERE id=?', gaId) as any).active, 1); assert.equal(s3.one('SELECT quarantined FROM preferences WHERE id=?', gaId).quarantined, 0, '备份原件仍为旧快照') } finally { s3.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})
