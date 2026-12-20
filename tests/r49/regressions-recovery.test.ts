import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { inspectBackup, restoreBackupStagedReviewed } from '../../src/domain/backup.ts'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, toolCalls } from './helpers.ts'
import { sha256File, treeHash, withLocalApi } from './review-restore-helpers.ts'

const stagingLeft = (root: string) => readdirSync(root).filter(n => n.includes('.restoring-'))
const storageErr = (code: string) => (e: any) => e?.code === code

function makeFixture(root: string) {
  const legacyDir = join(root, 'legacy'); const backupDir = join(root, 'backup')
  const store = new StoryStore({ dataDir: legacyDir }); const works = new WorkService(store)
  const w = works.createWork({ title: '故障保护合成书' })
  works.saveParagraph(w.workId, w.paragraphId, '不能弄丢的一句合成原文。')
  const obj = store.putObject(Buffer.from('protected synthetic attachment R49', 'utf8'))
  const backup = works.backupTo(backupDir); store.close()
  return { legacyDir, backupDir, wid: w.workId, title: '故障保护合成书', objSha: obj.sha256, backup, backupHash: treeHash(backupDir), legacyHash: treeHash(legacyDir) }
}

function recomputeManifest(dir: string) {
  const p = join(dir, 'backup-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf8')); m.sqliteSha256 = sha256File(join(dir, 'storyos.sqlite3')); writeFileSync(p, JSON.stringify(m, null, 2))
}

function copyBackup(backupDir: string, root: string, name: string): string { const d = join(root, name); cpSync(backupDir, d, { recursive: true }); return d }

test('R49-REC-1 备份只读校验与损坏/截断/清单摘要不符/缺文件：全部明确失败，不创建目标或暂存，不触碰原件/当前库', async () => {
  const root = fresh('storyos-r49-rec-corrupt-')
  try {
    const f = makeFixture(root)
    const llm = new R49Llm(); const rt = makeRuntime(join(root, 'live'), llm, { r45Standalone: false })
    try {
      const { wid } = makeWorkConv(rt, '恢复前当前库合成稿'); const snapBefore = JSON.stringify(rt.works.getSnapshot(wid)); const liveBefore = treeHash(join(root, 'live'))
      // 1) 数据库中间字节损坏：清单摘要自洽，仍必须由只读校验识别。
      const corrupt = copyBackup(f.backupDir, root, 'corrupt-db'); const cp = join(corrupt, 'storyos.sqlite3'); const bytes = readFileSync(cp); bytes[Math.floor(bytes.length / 2)] ^= 0xff; writeFileSync(cp, bytes); recomputeManifest(corrupt)
      assert.throws(() => inspectBackup(corrupt), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(corrupt, join(root, 'corrupt-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'corrupt-target')), false)
      // 2) 半截写入/截断数据库（头仍是 SQLite 但完整性失败）。
      const trunc = copyBackup(f.backupDir, root, 'truncated-db'); const tp = join(trunc, 'storyos.sqlite3'); const tb = readFileSync(tp); writeFileSync(tp, tb.subarray(0, Math.floor(tb.length * 0.45))); recomputeManifest(trunc)
      assert.throws(() => inspectBackup(trunc), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(trunc, join(root, 'truncated-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'truncated-target')), false)
      // 3) 清单与数据库摘要不符；清单不是合法 JSON / 缺必要字段。
      const digest = copyBackup(f.backupDir, root, 'digest-mismatch'); const mp = join(digest, 'backup-manifest.json'); const mm = JSON.parse(readFileSync(mp, 'utf8')); mm.sqliteSha256 = '0'.repeat(64); writeFileSync(mp, JSON.stringify(mm));
      assert.throws(() => inspectBackup(digest), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(digest, join(root, 'digest-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'digest-target')), false)
      const badJson = copyBackup(f.backupDir, root, 'bad-manifest-json'); writeFileSync(join(badJson, 'backup-manifest.json'), '{not valid json'); assert.throws(() => inspectBackup(badJson), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(badJson, join(root, 'badjson-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'badjson-target')), false)
      const badShape = copyBackup(f.backupDir, root, 'bad-manifest-shape'); const bp = join(badShape, 'backup-manifest.json'); const bm = JSON.parse(readFileSync(bp, 'utf8')); delete bm.formatVersion; writeFileSync(bp, JSON.stringify(bm)); assert.throws(() => inspectBackup(badShape), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(badShape, join(root, 'badshape-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'badshape-target')), false)
      // 4) 缺数据库文件 / 缺 objects 目录。
      const noDb = copyBackup(f.backupDir, root, 'missing-db'); rmSync(join(noDb, 'storyos.sqlite3')); assert.throws(() => inspectBackup(noDb), storageErr('BACKUP_MISSING')); assert.throws(() => restoreBackupStagedReviewed(noDb, join(root, 'nodb-target')), storageErr('BACKUP_MISSING')); assert.equal(existsSync(join(root, 'nodb-target')), false)
      const noObj = copyBackup(f.backupDir, root, 'missing-objects'); rmSync(join(noObj, 'objects'), { recursive: true, force: true }); assert.throws(() => inspectBackup(noObj), storageErr('BACKUP_MISSING')); assert.throws(() => restoreBackupStagedReviewed(noObj, join(root, 'noobj-target')), storageErr('BACKUP_MISSING')); assert.equal(existsSync(join(root, 'noobj-target')), false)
      assert.deepEqual(stagingLeft(root), [], '校验阶段失败不留下本次暂存目录'); assert.equal(existsSync(join(root, 'corrupt-target')), false)
      assert.equal(treeHash(f.backupDir), f.backupHash, '备份源逐字节未变'); assert.equal(treeHash(f.legacyDir), f.legacyHash, '合成旧库逐字节未变'); assert.equal(treeHash(join(root, 'live')), liveBefore, '当前库逐字节未变'); assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), snapBefore)
    } finally { rt.cleanup() }
  } finally { scrub(root) }
})

test('R49-REC-2 损坏附件对象/非法对象条目/未来格式版本：恢复明确失败并原子清理暂存，不发布半套目标；API 同样 409；之后正常备份仍可恢复', async () => {
  const root = fresh('storyos-r49-rec-atomic-')
  try {
    const f = makeFixture(root)
    const llm = new R49Llm(); const rt = makeRuntime(join(root, 'live'), llm, { r45Standalone: false })
    try {
      const { wid } = makeWorkConv(rt, '恢复失败不污染当前库作品'); const before = JSON.stringify(rt.works.getSnapshot(wid)); const liveBefore = treeHash(join(root, 'live'))
      // 附件对象内容被篡改：文件名摘要不符。
      const badObj = copyBackup(f.backupDir, root, 'bad-object'); const objNames = readdirSync(join(badObj, 'objects')); assert.ok(objNames.length >= 1); writeFileSync(join(badObj, 'objects', objNames[0]!), Buffer.from('tampered'));
      assert.throws(() => inspectBackup(badObj), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(badObj, join(root, 'bad-object-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'bad-object-target')), false)
      // 对象目录混入非法条目（非 64 位内容摘要文件名）。
      const extraObj = copyBackup(f.backupDir, root, 'extra-object'); writeFileSync(join(extraObj, 'objects', 'not-a-content-hash'), Buffer.from('x')); assert.throws(() => inspectBackup(extraObj), storageErr('BACKUP_CORRUPT')); assert.throws(() => restoreBackupStagedReviewed(extraObj, join(root, 'extra-object-target')), storageErr('BACKUP_CORRUPT')); assert.equal(existsSync(join(root, 'extra-object-target')), false)
      // 版本过新：数据库与清单自洽且完整性 ok，但迁移必然失败；此时已完成暂存复制，失败必须删除暂存、不发布目标、不触碰当前库。
      const future = copyBackup(f.backupDir, root, 'future-version'); const db = new DatabaseSync(join(future, 'storyos.sqlite3')); db.exec("UPDATE meta SET value='999' WHERE key IN ('format_version','schema_version')"); db.close(); recomputeManifest(future)
      const inspected = inspectBackup(future); assert.equal(inspected.formatVersion, 999); assert.equal(inspected.integrity, 'ok'); const futureHash = treeHash(future)
      assert.throws(() => restoreBackupStagedReviewed(future, join(root, 'future-target'), { liveDataDir: join(root, 'live') }), storageErr('FORMAT_TOO_NEW'))
      assert.equal(existsSync(join(root, 'future-target')), false, '不兼容版本不得发布半套新库'); assert.deepEqual(stagingLeft(root), [], '迁移失败的本次暂存已清理'); assert.equal(treeHash(future), futureHash, '只读校验与失败恢复不改备份源')
      // 真实 HTTP API 映射：损坏与不兼容均 409 明确错误码，不返回成功。
      await withLocalApi(rt, async api => {
        const badDb = copyBackup(f.backupDir, root, 'api-corrupt'); const p = join(badDb, 'storyos.sqlite3'); const b = readFileSync(p); b[Math.floor(b.length / 2)] ^= 0xff; writeFileSync(p, b); recomputeManifest(badDb)
        let r = await api.post('/library/backup/inspect', { backupDir: badDb }); assert.equal(r.status, 409); assert.equal(r.json.ok, false); assert.equal(r.json.error.code, 'BACKUP_CORRUPT')
        r = await api.post('/library/restore', { backupDir: badDb, targetDir: join(root, 'api-corrupt-target') }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'BACKUP_CORRUPT'); assert.equal(existsSync(join(root, 'api-corrupt-target')), false)
        r = await api.post('/library/restore', { backupDir: future, targetDir: join(root, 'api-future-target') }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'FORMAT_TOO_NEW'); assert.equal(existsSync(join(root, 'api-future-target')), false)
        r = await api.post('/library/restore', { backupDir: badObj, targetDir: join(root, 'api-badobj-target') }); assert.equal(r.status, 409); assert.equal(r.json.error.code, 'BACKUP_CORRUPT'); assert.equal(existsSync(join(root, 'api-badobj-target')), false)
      })
      assert.deepEqual(stagingLeft(root), []); assert.equal(treeHash(join(root, 'live')), liveBefore, '当前库逐字节未变'); assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), before); assert.equal(treeHash(f.backupDir), f.backupHash)
      // 失败不污染后续：同一进程稍后用原始正常备份恢复到全新目标成功，内容完整。
      const goodTarget = join(root, 'after-failures-target'); const ok = restoreBackupStagedReviewed(f.backupDir, goodTarget, { liveDataDir: join(root, 'live') }); assert.equal(ok.targetDir, goodTarget); assert.equal(ok.manifestPresent, true)
      assert.ok(existsSync(join(goodTarget, 'storyos.sqlite3'))); const check = new DatabaseSync(join(goodTarget, 'storyos.sqlite3'), { readOnly: true }); try { assert.equal((check.prepare('SELECT title FROM works WHERE id=?').get(f.wid) as any).title, f.title); assert.equal(sha256File(join(goodTarget, 'objects', f.objSha)), f.objSha) } finally { check.close() }
      assert.deepEqual(stagingLeft(root), []); assert.equal(treeHash(join(root, 'live')), liveBefore)
    } finally { rt.cleanup() }
  } finally { scrub(root) }
})

test('R49-REC-3 恢复目标保护：非空目录/已有空目录/当前库及内部/备份目录内部/空目标一律拒绝，已有文件字节与当前库不变', async () => {
  const root = fresh('storyos-r49-rec-targets-')
  try {
    const f = makeFixture(root)
    const llm = new R49Llm(); const rt = makeRuntime(join(root, 'live'), llm, { r45Standalone: false })
    try {
      const { wid, paragraphId } = makeWorkConv(rt, '目标保护当前库作品'); rt.works.saveParagraph(wid, paragraphId, '当前库原本的合成正文。'); const snapBefore = JSON.stringify(rt.works.getSnapshot(wid)); const liveDir = join(root, 'live'); const liveBefore = treeHash(liveDir)
      // 非空目标：已有保持文件不得被覆盖或混合发布。
      const nonEmpty = join(root, 'occupied'); mkdirSync(nonEmpty); writeFileSync(join(nonEmpty, 'keep.txt'), 'KEEP_R49'); assert.throws(() => restoreBackupStagedReviewed(f.backupDir, nonEmpty, { liveDataDir: liveDir }), storageErr('BACKUP_NOT_EMPTY')); assert.deepEqual(readdirSync(nonEmpty), ['keep.txt']); assert.equal(readFileSync(join(nonEmpty, 'keep.txt'), 'utf8'), 'KEEP_R49')
      // 已存在的空目录：安全恢复要求目标尚不存在（不覆盖已有目录），原空目录保持空。
      const emptyExisting = join(root, 'already-empty'); mkdirSync(emptyExisting); assert.throws(() => restoreBackupStagedReviewed(f.backupDir, emptyExisting, { liveDataDir: liveDir }), storageErr('BACKUP_NOT_EMPTY')); assert.deepEqual(readdirSync(emptyExisting), [])
      // 当前库本身（已存在）按非空目标拒绝；当前库内部尚不存在路径按当前库目标拒绝。
      assert.throws(() => restoreBackupStagedReviewed(f.backupDir, liveDir, { liveDataDir: liveDir }), storageErr('BACKUP_NOT_EMPTY')); assert.equal(treeHash(liveDir), liveBefore)
      const insideLive = join(liveDir, 'restore-inside'); assert.throws(() => restoreBackupStagedReviewed(f.backupDir, insideLive, { liveDataDir: liveDir }), storageErr('BAD_RESTORE_TARGET')); assert.equal(existsSync(insideLive), false); assert.equal(treeHash(liveDir), liveBefore)
      // 目标位于备份源内部/备份源本身/与备份同一路径，均拒绝且不写备份。
      const insideBackup = join(f.backupDir, 'restore-inside'); assert.throws(() => restoreBackupStagedReviewed(f.backupDir, insideBackup), storageErr('BAD_RESTORE_TARGET')); assert.equal(existsSync(insideBackup), false)
      assert.throws(() => restoreBackupStagedReviewed(f.backupDir, f.backupDir), storageErr('BACKUP_NOT_EMPTY')); assert.equal(treeHash(f.backupDir), f.backupHash, '备份源逐字节未变')
      assert.throws(() => restoreBackupStagedReviewed(f.backupDir, ''), storageErr('BAD_RESTORE_TARGET'))
      assert.deepEqual(stagingLeft(root), [], '所有拒绝都不留暂存目录'); assert.equal(treeHash(liveDir), liveBefore); assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), snapBefore); assert.equal(readFileSync(join(nonEmpty, 'keep.txt'), 'utf8'), 'KEEP_R49')
    } finally { rt.cleanup() }
  } finally { scrub(root) }
})

test('R49-REC-4 上次中断留下的半截隐藏暂存不冒充有效库、不被擅自删除；新恢复原子发布到新目标，旧碎片与当前库/备份原样保留', async () => {
  const root = fresh('storyos-r49-rec-stale-')
  try {
    const f = makeFixture(root)
    const llm = new R49Llm(); const rt = makeRuntime(join(root, 'live'), llm, { r45Standalone: false })
    try {
      const { wid } = makeWorkConv(rt, '中断碎片期间当前库作品'); const snapBefore = JSON.stringify(rt.works.getSnapshot(wid)); const liveBefore = treeHash(join(root, 'live'))
      const target = join(root, 'retry-target'); const stale = join(root, '.retry-target.restoring-999-interrupted'); mkdirSync(stale); writeFileSync(join(stale, 'storyos.sqlite3'), 'PARTIAL-NOT-A-LIBRARY'); writeFileSync(join(stale, 'INCOMPLETE'), 'interrupted')
      const ok = restoreBackupStagedReviewed(f.backupDir, target, { liveDataDir: join(root, 'live') }); assert.equal(ok.targetDir, target); assert.equal(ok.manifestPresent, true)
      const manifest = JSON.parse(readFileSync(join(target, 'backup-manifest.json'), 'utf8')); assert.equal(manifest.format, 'storyos.backup.manifest')
      const rdb = new DatabaseSync(join(target, 'storyos.sqlite3'), { readOnly: true }); try { assert.equal((rdb.prepare('SELECT title FROM works WHERE id=?').get(f.wid) as any).title, f.title); assert.equal((rdb.prepare('SELECT text FROM paragraphs LIMIT 1').get() as any).text, '不能弄丢的一句合成原文。') } finally { rdb.close() }
      assert.equal(sha256File(join(target, 'objects', f.objSha)), f.objSha)
      assert.ok(existsSync(stale) && readFileSync(join(stale, 'INCOMPLETE'), 'utf8') === 'interrupted', '恢复流程不擅自删除来历不明的旧暂存'); assert.equal(readFileSync(join(stale, 'storyos.sqlite3'), 'utf8'), 'PARTIAL-NOT-A-LIBRARY')
      assert.deepEqual(stagingLeft(root), ['.retry-target.restoring-999-interrupted'], '成功恢复不留下本次暂存，也不误删旧碎片')
      assert.equal(treeHash(join(root, 'live')), liveBefore, '当前库逐字节未变'); assert.equal(treeHash(f.backupDir), f.backupHash, '备份源逐字节未变'); assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), snapBefore)
    } finally { rt.cleanup() }
  } finally { scrub(root) }
})

test('R49-REC-5 恢复成功保留修订/世界/偏好/方法/资料/试改/附件/未提交草稿并可导出；在途候选重开只对账为 unknown、不自动重发、不新增尝试', async () => {
  const root = fresh('storyos-r49-rec-full-')
  try {
    const liveDir = join(root, 'live'), backupDir = join(root, 'backup'), restoredDir = join(root, 'restored')
    const llm = new R49Llm(); const rt = makeRuntime(liveDir, llm, { r45Standalone: false })
    let wid = '', conv = '', paragraphId = '', cid = '', batchId = '', trialId = '', entityId = '', attId = '', callsBefore = 0, attemptsBefore = 0, revsBefore = 0, backupHash = '', backup: any
    try {
      const mc = makeWorkConv(rt, '旧稿迁移合成书'); wid = mc.wid; conv = mc.conv; paragraphId = mc.paragraphId
      const title = '旧稿迁移合成书'; const orig = '旧渡口的灯是暖黄色。她把船票收进账本。'
      rt.works.saveParagraph(wid, paragraphId, orig); rt.works.saveParagraph(wid, paragraphId, orig + '船还没有来。')
      entityId = rt.world.createEntity(wid, { kind: 'character', name: '旧渡口守夜人_R49' }).entityId
      const mat = rt.library.addMaterial({ workId: wid, kind: 'md', title: '合成参考资料_R49', body: '# 旧灯\n\n暖黄色旧灯是合成资料。' }); assert.ok(mat.material || mat.materialId)
      rt.library.rememberPreference(null, { kind: 'ban_expression', content: '合成跨书旧规则_R49', scope: 'global' }); rt.library.rememberPreference(wid, { kind: 'prefer_expression', content: '合成本书偏好_R49' })
      const method = rt.r43.learning.saveMethod(wid, { title: '合成旧灯核对法_R49', purpose: '核对灯色与船期的关系，保留未知。', applicability: '灯仍亮但船期未定', steps: ['分开灯色与到达时间', '缺船期记录保留未知'] }); assert.ok(method.id || method.methodId)
      const trial = rt.r43.trials.create(wid, { name: '迁移合成试改_R49', hypothesis: '假设船在第二天才靠岸。' }); trialId = trial.id
      rt.r43.trials.addChange(trialId, { kind: 'paragraph', paragraphId, after: '旧渡口的灯是暖黄色。她还没等到船。' })
      rt.r43.trials.addChange(trialId, { kind: 'hypothesis', label: '合成排除前提_R49', description: '这条被排除的假设不应进入净变化。' }); const excludedId = rt.r43.trials.get(trialId).changes.at(-1).id; rt.r43.trials.excludeChange(trialId, excludedId); rt.r43.trials.shelve(trialId, '迁移时故意搁置的试改，理由已知。')
      const att = await addText(rt, conv, wid, '恢复合成附件_R49.txt', '恢复附件正文_R49 只供本机核对。'); attId = att.attachmentId
      rt.works.saveEditorDraft(wid, paragraphId, { text: '未提交草稿_R49 只存在临时表，不算正式修订。' })
      llm.candidateTexts.push('恢复前在途候选草稿_R49'); const started = rt.explore.createBatch({ workId: wid, scope: 'direction', versions: 1, instruction: '受控合成候选，用于恢复在途。' }); batchId = started.batch.id
      const done = await rt.explore.waitForBatch(batchId, 8000); assert.equal(done.status, 'done', done.error); cid = done.candidates[0].id
      callsBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM llm_calls').n); attemptsBefore = Number(rt.store.one('SELECT COUNT(*) AS n FROM candidate_attempts WHERE candidate_id=?', cid).n); assert.ok(attemptsBefore >= 1)
      revsBefore = rt.works.listRevisions(wid).length; assert.ok(revsBefore >= 3, '保存初稿与续写产生修订历史')
      // 模拟备份时仍在途：去掉已完成终态/成稿，保持有真实在途尝试记录。
      rt.store.run("UPDATE candidates SET status='running', phase='drafting', finished_at=NULL, final_text=NULL WHERE id=?", cid); rt.store.run("UPDATE batches SET status='running' WHERE id=?", batchId)
      backup = rt.works.backupTo(backupDir); assert.ok(backup.files.includes('storyos.sqlite3')); assert.ok(backup.files.includes('objects/' + readdirSync(join(liveDir, 'objects'))[0]))
    } finally { rt.cleanup() }
    backupHash = treeHash(backupDir); const liveHash = sha256File(join(liveDir, 'storyos.sqlite3'))
    const restored = restoreBackupStagedReviewed(backupDir, restoredDir, { liveDataDir: liveDir }); assert.equal(restored.targetDir, restoredDir); assert.equal(restored.manifestPresent, true)
    assert.equal(treeHash(backupDir), backupHash, '恢复不改备份源'); assert.equal(sha256File(join(liveDir, 'storyos.sqlite3')), liveHash, '恢复不改当前使用中的库数据库字节'); assert.deepEqual(stagingLeft(root), [])
    const llm2 = new R49Llm(); const rt2 = makeRuntime(restoredDir, llm2, { r45Standalone: false })
    try {
      const snap = rt2.works.getSnapshot(wid); assert.equal(snap.work.title, '旧稿迁移合成书'); assert.equal(snap.chapters[0].paragraphs[0].text, '旧渡口的灯是暖黄色。她把船票收进账本。船还没有来。'); assert.ok(snap.chapters[0].paragraphs[0].version >= 3)
      assert.equal(rt2.works.listRevisions(wid).length, revsBefore, '修订历史逐条保留'); assert.deepEqual(rt2.works.listEditorDrafts(wid).map((d: any) => d.text), ['未提交草稿_R49 只存在临时表，不算正式修订。'], '未提交草稿保留，不冒充正式修订')
      assert.ok(rt2.world.listEntities(wid).some((e: any) => e.id === entityId && e.name === '旧渡口守夜人_R49'))
      const prefs = rt2.store.all('SELECT content,scope,active,quarantined FROM preferences ORDER BY content'); assert.ok(prefs.some((p: any) => p.content === '合成本书偏好_R49')); assert.ok(prefs.some((p: any) => p.content === '合成跨书旧规则_R49' && p.scope === 'global'), JSON.stringify(prefs))
      assert.ok(rt2.store.all('SELECT title FROM materials WHERE work_id=?', wid).some((m: any) => m.title === '合成参考资料_R49'))
      const methods = rt2.r43.learning.listMethods(wid); assert.equal(methods.length, 1); assert.equal(methods[0].title, '合成旧灯核对法_R49'); assert.deepEqual(methods[0].steps, ['分开灯色与到达时间', '缺船期记录保留未知'])
      const trialAfter = rt2.r43.trials.get(trialId); assert.equal(trialAfter.status, 'shelved'); assert.equal(trialAfter.name, '迁移合成试改_R49'); assert.deepEqual(trialAfter.hypothesis, { text: '假设船在第二天才靠岸。', question: '' }); const net = rt2.r43.trials.computeNet(trialId); assert.equal(JSON.stringify(net.groups).includes('合成排除前提_R49'), false); assert.ok(net.excluded.some((x: any) => String(x.label || '').includes('合成排除前提_R49'))); assert.match(JSON.stringify(net.groups), /还没等到船|暖黄色/)
      const dm = rt2.dialogueMaterials; const attAfter = dm.getAttachment(attId); assert.equal(attAfter.filename, '恢复合成附件_R49.txt'); assert.match(dm.readRange(attId, { workId: wid, conversationId: conv }).text, /恢复附件正文_R49/)
      // 恢复后重开：启动对账只把在途候选标 unknown，不新增模型调用或候选尝试，旧尝试保留只读。
      const candRow = rt2.store.one('SELECT status,error_code,error,final_text FROM candidates WHERE id=?', cid); assert.equal(candRow.status, 'unknown'); assert.equal(candRow.error_code, 'INTERRUPTED'); assert.match(String(candRow.error), /中断|未知|重发/); assert.equal(candRow.final_text, null)
      const batchRow = rt2.store.one('SELECT status FROM batches WHERE id=?', batchId); assert.equal(batchRow.status, 'unknown'); assert.equal(rt2.explore.candidateView(cid).status, 'unknown'); assert.equal(rt2.explore.candidateView(cid).finalText, null)
      assert.equal(rt2.store.one('SELECT COUNT(*) AS n FROM llm_calls').n, callsBefore, '重开恢复不新增模型调用'); assert.equal(rt2.store.one('SELECT COUNT(*) AS n FROM candidate_attempts WHERE candidate_id=?', cid).n, attemptsBefore, '旧尝试记录只读保留，不自动重发'); assert.equal(llm2.receiverLog.length, 0, '恢复启动零模型请求')
      // 可实际导出旧稿并读取开放格式修订。
      const txt = rt2.works.exportWork(wid, { format: 'txt' }); assert.match(Buffer.from(txt.bytes).toString('utf8'), /旧渡口的灯是暖黄色/); assert.match(Buffer.from(txt.bytes).toString('utf8'), /船还没有来/)
      const open = rt2.works.exportOpenFormat(wid); assert.equal(open.format, 'storyos.open'); assert.equal(open.work.title, '旧稿迁移合成书'); assert.ok(open.revisions.length >= revsBefore)
    } finally { rt2.cleanup() }
    assert.equal(treeHash(backupDir), backupHash); assert.equal(sha256File(join(liveDir, 'storyos.sqlite3')), liveHash)
  } finally { scrub(root) }
})

test('R49-REC-6 合成旧 v4 备份缺 R45/R46 增补表：只读校验与恢复补齐 schema，旧稿/附件保留，新草稿与附属计算库为空且不伪造历史', async () => {
  const root = fresh('storyos-r49-rec-legacy-') 
  try {
    const f = makeFixture(root); const old = copyBackup(f.backupDir, root, 'old-v4-without-r45'); const db = new DatabaseSync(join(old, 'storyos.sqlite3'))
    for (const t of ['r45_editor_drafts', 'r45_app_state', 'r46_chat_drafts', 'r45_compute_tools', 'r45_compute_results']) db.exec('DROP TABLE IF EXISTS ' + t)
    db.exec("UPDATE meta SET value='4' WHERE key IN ('schema_version','format_version')"); db.close(); recomputeManifest(old); const oldHash = treeHash(old)
    const inspected = inspectBackup(old); assert.equal(inspected.integrity, 'ok'); assert.equal(inspected.formatVersion, 4); assert.equal(inspected.counts.works, 1)
    const target = join(root, 'migrated-restored'); const restored = restoreBackupStagedReviewed(old, target); assert.equal(restored.manifestPresent, true); assert.equal(treeHash(old), oldHash, '恢复不改旧备份源')
    const store = new StoryStore({ dataDir: target }); try {
      const tables = store.all("SELECT name FROM sqlite_master WHERE type='table'").map((r: any) => String(r.name))
      for (const t of ['r45_editor_drafts', 'r45_app_state', 'r46_chat_drafts', 'r45_compute_tools', 'r45_compute_results']) assert.ok(tables.includes(t), '旧库重开补齐增补表：' + t)
      const works = new WorkService(store); assert.equal(works.getSnapshot(f.wid).chapters[0].paragraphs[0].text, '不能弄丢的一句合成原文。'); assert.deepEqual(works.listEditorDrafts(f.wid), [])
      assert.equal(store.all('SELECT id FROM r45_compute_tools').length, 0); assert.equal(store.all('SELECT id FROM r45_compute_results').length, 0); assert.equal(sha256File(join(target, 'objects', f.objSha)), f.objSha)
    } finally { store.close() }
  } finally { scrub(root) }
})
