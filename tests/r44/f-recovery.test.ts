import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, cpSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StoryStore, FORMAT_VERSION } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { StoryR431Service } from '../../src/domain/r431.ts'
import { sha256 } from '../../src/domain/text.ts'
import { restoreBackup } from '../../src/domain/backup.ts'

test('R44-F 旧 v4 合成库升级补齐 R44 表且旧稿/修订保留；热备份校验、空目录恢复含临时版本与归档；升级前副本可回退且损坏备份不冒充可用', () => {
  const root = mkdtempSync(join(tmpdir(), 'storyos-r44-recovery-'))
  const legacyDir = join(root, 'legacy'), rollbackDir = join(root, 'pre-upgrade-copy'), backupDir = join(root, 'backup'), restoredDir = join(root, 'restored-empty'), corruptDir = join(root, 'corrupt-copy')
  let legacy: any = null, upgraded: any = null, restored: any = null
  try {
    // 1. 造 v4 旧数据后移除 R44 增量表，形成升级前副本。
    legacy = new StoryStore({ dataDir: legacyDir }); const lw = new WorkService(legacy); const w = lw.createWork({ title: '旧 v4 合成书' }); const wid = w.workId, pid = w.paragraphId
    lw.saveParagraph(wid, pid, '升级前正文：灯火在旧渡口。'); lw.saveParagraph(wid, pid, '升级前正文修订二：灯火在旧渡口，船还没有来。')
    const oldVersion = lw.getSnapshot(wid).chapters[0].paragraphs[0].version, oldOps = legacy.all('SELECT id,type,status FROM operations WHERE work_id=? ORDER BY seq', wid), oldRevs = Number(legacy.one('SELECT COUNT(*) n FROM revisions WHERE work_id=?', wid).n)
    legacy.close(); legacy = null
    const raw = new DatabaseSync(join(legacyDir, 'storyos.sqlite3')); raw.exec('DROP TABLE r44_decisions; DROP TABLE r44_trials;'); raw.exec("UPDATE meta SET value='4' WHERE key IN ('format_version','schema_version')"); raw.close()
    cpSync(legacyDir, rollbackDir, { recursive: true }); const rollbackHash = sha256(readFileSync(join(rollbackDir, 'storyos.sqlite3')))
    const preCheck = new DatabaseSync(join(rollbackDir, 'storyos.sqlite3'), { readOnly: true }); assert.equal(preCheck.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'r44_%'").all().length, 0); preCheck.close()
    // 2. 新代码打开旧 v4：不升版本号、幂等补表，旧数据逐项保留。
    upgraded = new StoryStore({ dataDir: legacyDir }); assert.equal(upgraded.schemaVersion, FORMAT_VERSION); assert.equal(FORMAT_VERSION, 4)
    const tables = upgraded.all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'r44_%' ORDER BY name").map((r: any) => r.name); assert.deepEqual(tables, ['r44_decisions', 'r44_trials'])
    const uw = new WorkService(upgraded), uwWorld = new WorldService(uw), ulib = new LibraryService(uw); const snap = uw.getSnapshot(wid); assert.equal(snap.work.title, '旧 v4 合成书'); assert.equal(snap.chapters[0].paragraphs[0].text, '升级前正文修订二：灯火在旧渡口，船还没有来。'); assert.equal(snap.chapters[0].paragraphs[0].version, oldVersion)
    assert.deepEqual(upgraded.all('SELECT id,type,status FROM operations WHERE work_id=? ORDER BY seq', wid), oldOps); assert.equal(Number(upgraded.one('SELECT COUNT(*) n FROM revisions WHERE work_id=?', wid).n), oldRevs)
    // 3. 升级后写临时版本与归档，做热备份；正式稿不得改变。
    const r43 = new StoryR431Service({ works: uw, world: uwWorld, library: ulib }, null, {}, {}); const trial = r43.trials.create(wid, { name: '升级后的试改', hypothesis: '若船提前到岸，渡口的灯会怎样？' })
    r43.trials.addChange(trial.id, { kind: 'paragraph', paragraphId: pid, after: '临时试改：灯火提前熄灭，船仍没有来。' }); r43.trials.addChange(trial.id, { kind: 'hypothesis', label: '船提前到岸', description: '只把到岸时间提前一刻，不改变人物身份。' }); r43.trials.shelve(trial.id, '先保留原稿，等下一章确认船期')
    assert.equal(uw.getSnapshot(wid).chapters[0].paragraphs[0].text, '升级前正文修订二：灯火在旧渡口，船还没有来。', '试改/归档绝不改正式稿')
    const backup = uw.backupTo(backupDir); const manifest = JSON.parse(readFileSync(join(backupDir, 'backup-manifest.json'), 'utf8')); assert.equal(manifest.format, 'storyos.backup.manifest'); assert.equal(manifest.formatVersion, 1); assert.equal(manifest.sqliteSha256, sha256(readFileSync(join(backupDir, 'storyos.sqlite3')))); assert.equal(backup.sha256['storyos.sqlite3'], manifest.sqliteSha256); assert.ok(backup.files.includes('storyos.sqlite3')); assert.throws(() => uw.backupTo(backupDir), (e: any) => e.code === 'BACKUP_NOT_EMPTY')
    // 4. 备份复制到全新空目录后离线冷开：正文、试改、作者理由、前提均在；继续写只落恢复库。
    const restoredInfo = restoreBackup(backupDir, restoredDir); assert.equal(restoredInfo.manifestPresent, true); assert.equal(restoredInfo.sqliteSha256, manifest.sqliteSha256); restored = new StoryStore({ dataDir: restoredDir }); const rw = new WorkService(restored), rworld = new WorldService(rw), rlib = new LibraryService(rw), rr = new StoryR431Service({ works: rw, world: rworld, library: rlib }, null, {}, {}); const rs = rw.getSnapshot(wid); assert.equal(rs.work.title, '旧 v4 合成书'); assert.equal(rs.chapters[0].paragraphs[0].text, '升级前正文修订二：灯火在旧渡口，船还没有来。'); assert.equal(rs.chapters[0].paragraphs[0].version, oldVersion)
    const rt = rr.trials.get(trial.id); assert.equal(rt.status, 'shelved'); assert.equal(rt.name, '升级后的试改'); assert.equal(rt.changes.length, 2); assert.equal(rt.net.hasChanges, true)
    const recall = rr.trials.recallDecisions(wid, '船期'); assert.equal(recall.count, 1); assert.equal(recall.decisions[0].reasonText, '先保留原稿，等下一章确认船期'); assert.equal(recall.decisions[0].snapshot.changes.find((c: any) => c.kind === 'paragraph').after, '临时试改：灯火提前熄灭，船仍没有来。'); assert.equal(recall.decisions[0].premisesChanged, false)
    rw.saveParagraph(wid, pid, '恢复后作者继续写：灯火在雾里亮了一夜。'); assert.equal(restored.integrityCheck(), 'ok'); restored.close(); restored = null
    const reopened = new StoryStore({ dataDir: restoredDir }); assert.equal(new WorkService(reopened).getSnapshot(wid).chapters[0].paragraphs[0].text, '恢复后作者继续写：灯火在雾里亮了一夜。'); reopened.close()
    // 5. 回退副本字节未变、无 R44 表；只读 SQLite 直接核对旧版表格与旧稿，不拿新程序打开副本。
    assert.equal(sha256(readFileSync(join(rollbackDir, 'storyos.sqlite3'))), rollbackHash); const rb = new DatabaseSync(join(rollbackDir, 'storyos.sqlite3'), { readOnly: true }); assert.equal((rb.prepare("SELECT value FROM meta WHERE key='format_version'").get() as any).value, '4'); assert.equal(rb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'r44_%'").all().length, 0, '升级前副本未被原地迁移'); assert.equal((rb.prepare('SELECT text FROM paragraphs WHERE work_id=? AND deleted_at IS NULL').get(wid) as any).text, '升级前正文修订二：灯火在旧渡口，船还没有来。'); assert.equal(Number((rb.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get() as any).n) > 40, true); rb.close()
    // 6. 汇出备份的坏副本：改坏字节后 manifest 不符且不能冒充完整库；不得改原备份或升级库。
    cpSync(backupDir, corruptDir, { recursive: true }); const badFile = join(corruptDir, 'storyos.sqlite3'); const bytes = readFileSync(badFile); bytes[Math.floor(bytes.length / 2)] ^= 0xff; writeFileSync(badFile, bytes); assert.notEqual(sha256(readFileSync(badFile)), manifest.sqliteSha256); const badTarget = join(root, 'must-stay-empty'); assert.throws(() => restoreBackup(corruptDir, badTarget), (e: any) => e.code === 'BACKUP_CORRUPT'); assert.equal(existsSync(badTarget), false, '校验失败时不得写入恢复目标'); assert.equal(sha256(readFileSync(join(backupDir, 'storyos.sqlite3'))), manifest.sqliteSha256, '坏副本试验不改原备份')
    upgraded.close(); upgraded = null; const still = new StoryStore({ dataDir: legacyDir }); assert.equal(still.integrityCheck(), 'ok'); assert.equal(still.one("SELECT value FROM meta WHERE key='format_version'").value, '4'); assert.equal(new WorkService(still).getSnapshot(wid).chapters[0].paragraphs[0].text, '升级前正文修订二：灯火在旧渡口，船还没有来。'); still.close()
  } finally { try { legacy?.close() } catch {} try { upgraded?.close() } catch {} try { restored?.close() } catch {} rmSync(root, { recursive: true, force: true }) }
})