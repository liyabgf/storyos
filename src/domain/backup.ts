import * as fs from 'node:fs'
import { existsSync, statSync, mkdirSync, readdirSync, copyFileSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha256 } from './text.ts'
import { StorageError, StoryStore } from './store.ts'

export interface BackupManifestPreference { id: string; workId: string | null; scope: string; kind: string; content: string; active: number; quarantined: number; updatedAt: string; opId: string | null }
export interface BackupManifest { format: 'storyos.backup.manifest'; formatVersion: 1; createdAt: string; sqliteSha256: string; opSeq: number; preferences: BackupManifestPreference[] }

function readBackupManifest(backupDir: string): BackupManifest | null {
  const p = join(backupDir, 'backup-manifest.json'); if (!existsSync(p)) return null
  try { const m = JSON.parse(fs.readFileSync(p, 'utf8')); if (m?.format !== 'storyos.backup.manifest' || m?.formatVersion !== 1 || typeof m.createdAt !== 'string' || typeof m.sqliteSha256 !== 'string' || !Array.isArray(m.preferences)) throw new Error('shape'); return m as BackupManifest } catch { throw new StorageError('BACKUP_CORRUPT', '备份清单缺失必要字段或不是合法 JSON') }
}

/** 把已校验的整库备份恢复到一个必须为空的独立目录；不触碰原库、不覆盖已有文件。旧的无清单备份仍可恢复，由 restoreBackupReviewed 负责待核隔离。 */
export function restoreBackup(backupDir: string, targetDir: string): { targetDir: string; files: string[]; sqliteSha256: string; manifestPresent: boolean; backupCreatedAt: string | null } {
  const src = resolve(backupDir), dst = resolve(targetDir)
  if (dst === src || dst.startsWith(src + '/') || src.startsWith(dst + '/')) throw new StorageError('BAD_RESTORE_TARGET', '恢复目标必须与备份目录相互独立')
  const srcDb = join(src, 'storyos.sqlite3')
  if (!existsSync(srcDb) || !statSync(srcDb).isFile()) throw new StorageError('BACKUP_MISSING', '备份目录缺少 storyos.sqlite3')
  const srcObjects = join(src, 'objects')
  if (!existsSync(srcObjects) || !statSync(srcObjects).isDirectory()) throw new StorageError('BACKUP_MISSING', '备份目录缺少 objects 附件目录')
  // 先校验备份，再写入目标：数据库头/清单摘要、对象文件名必须等于内容 SHA-256。
  const dbBytes = fs.readFileSync(srcDb)
  if (dbBytes.length < 100 || !dbBytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\u0000'))) throw new StorageError('BACKUP_CORRUPT', '备份数据库不是有效的 SQLite 文件')
  const manifest = readBackupManifest(src)
  if (manifest && manifest.sqliteSha256 !== sha256(dbBytes)) throw new StorageError('BACKUP_CORRUPT', '备份数据库与清单记录的 SHA-256 不一致')
  for (const name of readdirSync(srcObjects)) {
    const p = join(srcObjects, name); if (!statSync(p).isFile()) throw new StorageError('BACKUP_CORRUPT', '备份附件目录包含非文件条目')
    if (!/^[0-9a-f]{64}$/.test(name) || sha256(fs.readFileSync(p)) !== name) throw new StorageError('BACKUP_CORRUPT', '备份附件校验失败：' + name)
  }
  if (existsSync(dst)) { if (!statSync(dst).isDirectory() || readdirSync(dst).length > 0) throw new StorageError('BACKUP_NOT_EMPTY', '恢复目标必须为空目录或尚不存在'); } else mkdirSync(dst, { recursive: true, mode: 0o700 })
  const files: string[] = []
  copyFileSync(srcDb, join(dst, 'storyos.sqlite3')); files.push('storyos.sqlite3')
  mkdirSync(join(dst, 'objects'), { recursive: true, mode: 0o700 })
  for (const name of readdirSync(srcObjects)) { copyFileSync(join(srcObjects, name), join(dst, 'objects', name)); files.push('objects/' + name) }
  if (manifest) { copyFileSync(join(src, 'backup-manifest.json'), join(dst, 'backup-manifest.json')); files.push('backup-manifest.json') }
  return { targetDir: dst, files, sqliteSha256: sha256(dbBytes), manifestPresent: !!manifest, backupCreatedAt: manifest?.createdAt || null }
}

export interface RestoreReviewItem { id: string; reason: string; alreadyQuarantined: boolean; contentPreview: string; note?: string }
export interface RestoreReview extends ReturnType<typeof restoreBackup> {
  review: { reviewedAt: string; liveCompared: boolean; quarantined: RestoreReviewItem[]; liveOnlyGlobalIds: string[]; warnings: string[]; restoredPausedDeliveryIds?: string[]; restoredPausedDeliveryCount?: number; restoredPausedDeliveryCounts?: { total: number; forcedOff: number; pausedFromOnce: number; pausedFromAlways: number; clearedBindings: number }; restoredPausedShareIds?: string[]; restoredPausedShares?: number; restoredPausedLicenseIds?: string[]; restoredPausedLicenses?: number; restoredReceiverGeneration?: number | null }
}

/**
 * 带“未来决定”核对的安全恢复：先校验并复制到空目录，再与当前库的全局偏好逐项比较。
 * 备份之后被停用、恢复、确认/重新待核、改内容、仅更新时间或删除的全局规则，在旧快照里恢复后一律标 quarantined 待作者确认；当前库新增而快照没有的全局规则只报告，不伪造进旧快照。
 * 未提供可读当前库时无法核对，恢复的未隔离全局项一律先隔离待核；无清单但 live 可读时仍逐项比对，与 live 当前决定完全一致的项无需隔离。绝不修改 liveDataDir/备份源。
 */
export function restoreBackupReviewed(backupDir: string, targetDir: string, opts: { liveDataDir?: string; now?: string } = {}): RestoreReview {
  const res = restoreBackup(backupDir, targetDir); const src = resolve(backupDir); const dst = res.targetDir; const manifest = readBackupManifest(src); const now = opts.now || new Date().toISOString()
  // 让旧库在独立恢复目录内先完成现有 schema 迁移，再读恢复后的真实偏好状态；不会打开或迁移 liveDataDir。
  const migrated = new StoryStore({ dataDir: dst }); migrated.close()
  const restoredDb = new DatabaseSync(join(dst, 'storyos.sqlite3'))
  let restored: any[] = []; try { restored = restoredDb.prepare("SELECT id,content,active,quarantined,updated_at,op_id FROM preferences WHERE scope='global'").all() as any[] } finally { /* keep connection for quarantine writes */ }
  // R49：备份恢复不能重开未来持续授权。恢复后的对话附件一律关闭发送（持久 paused 等价状态），清除绑定/待发来源；
  // 恢复的跨书共享与方法借用一律转为 restore_paused，需要作者在当前库重新明确选择，不承认旧 active 行。
  // 这些写入失败必须让恢复失败（不静默吞授权状态），由上层清理暂存目录。
  const hasRestoredTable = (name: string): boolean => { try { return !!restoredDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) } catch { return false } }
  const restoredPausedDeliveryIds: string[] = []
  const restoredPausedDeliveryCounts = { total: 0, forcedOff: 0, pausedFromOnce: 0, pausedFromAlways: 0, clearedBindings: 0 }
  if (hasRestoredTable('dialogue_attachments')) {
    const rows = restoredDb.prepare('SELECT id,delivery_mode,delivery_origin,delivery_bound_receiver,delivery_bound_generation,delivery_paused_from FROM dialogue_attachments').all() as any[]
    restoredPausedDeliveryCounts.total = rows.length
    const upd = restoredDb.prepare("UPDATE dialogue_attachments SET delivery_mode='off', delivery_bound_receiver=NULL, delivery_bound_generation=NULL, delivery_origin=?, delivery_paused_from=?, delivery_paused_reason=?, delivery_paused_at=?, updated_at=? WHERE id=?")
    for (const row of rows) {
      const oldMode = String(row.delivery_mode || 'off')
      const oldOrigin = String(row.delivery_origin || '')
      const hadBinding = row.delivery_bound_receiver !== null && row.delivery_bound_receiver !== undefined || row.delivery_bound_generation !== null && row.delivery_bound_generation !== undefined
      const autoOrigin = ['author_choice', 'author_choice_unbound', 'new_default', 'new_default_bound', 'new_default_unbound', 'consumed'].includes(oldOrigin)
      const validAuthorization = oldMode === 'once' || oldMode === 'always' || hadBinding || autoOrigin || !!row.delivery_paused_from
      if (oldMode !== 'off') restoredPausedDeliveryCounts.forcedOff++
      if (hadBinding) restoredPausedDeliveryCounts.clearedBindings++
      if (!validAuthorization) { if (oldMode !== 'off' || hadBinding) upd.run(oldOrigin || 'restore_off', null, null, null, now, row.id); continue }
      if (oldMode === 'once') restoredPausedDeliveryCounts.pausedFromOnce++
      if (oldMode === 'always') restoredPausedDeliveryCounts.pausedFromAlways++
      const pausedFrom = oldMode === 'always' ? 'always' : oldMode === 'once' ? 'once' : (autoOrigin ? 'authorized_binding' : (row.delivery_paused_from || 'authorized'))
      upd.run('restore_paused', pausedFrom, 'backup_restore_requires_reselect', now, now, row.id)
      restoredPausedDeliveryIds.push(String(row.id))
    }
  }
  let restoredReceiverGeneration: number | null = null
  if (hasRestoredTable('dialogue_delivery_schema')) {
    // 递增恢复库的接收方代次：旧冻结绑定/旧消息代次即便遇到同一接收方也不自动视为当前授权；作者重新选择产生新代次绑定。
    const genRow = restoredDb.prepare("SELECT value FROM dialogue_delivery_schema WHERE key='receiver_generation'").get() as any
    const nextGen = Math.max(1, Number(genRow?.value) || 1) + 1
    restoredDb.prepare("INSERT INTO dialogue_delivery_schema(key,value) VALUES('receiver_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(nextGen))
    restoredReceiverGeneration = nextGen
  }
  const restoredPausedShareIds: string[] = []
  if (hasRestoredTable('material_shares')) {
    const rows = restoredDb.prepare("SELECT id FROM material_shares WHERE status='active'").all() as any[]
    const upd = restoredDb.prepare("UPDATE material_shares SET status='restore_paused', revoked_at=? WHERE id=? AND status='active'")
    for (const row of rows) { upd.run(now, row.id); restoredPausedShareIds.push(String(row.id)) }
  }
  const restoredPausedLicenseIds: string[] = []
  if (hasRestoredTable('method_licenses')) {
    const rows = restoredDb.prepare("SELECT id FROM method_licenses WHERE status='active'").all() as any[]
    const upd = restoredDb.prepare("UPDATE method_licenses SET status='restore_paused', revoked_at=? WHERE id=? AND status='active'")
    for (const row of rows) { upd.run(now, row.id); restoredPausedLicenseIds.push(String(row.id)) }
  }
  let live: any[] | null = null; const warnings: string[] = []; let liveCompared = false
  if (opts.liveDataDir) {
    const liveDb = join(resolve(opts.liveDataDir), 'storyos.sqlite3')
    if (existsSync(liveDb)) { try { const db = new DatabaseSync(liveDb, { readOnly: true }); try { live = db.prepare("SELECT id,content,active,quarantined,updated_at,op_id FROM preferences WHERE scope='global'").all() as any[]; liveCompared = true } finally { db.close() } } catch (e: any) { warnings.push('无法读取当前库的全局偏好用于核对，恢复的全局项将保守隔离：' + String(e?.message || e).slice(0, 120)) } }
    else warnings.push('未找到当前库的 SQLite 文件，无法核对备份之后的全局决定；恢复的全局项将保守隔离待核。')
  } else warnings.push('未提供用于核对的当前库，无法知道备份之后的全局决定；恢复的全局项将保守隔离待核。')
  if (!manifest) warnings.push('这是没有 backup-manifest.json 的旧式备份：无法知道精确备份时间或快照来源；若无可读 live 逐项核对，恢复的未隔离全局项会按最保守方式待核。')
  const liveById = new Map<string, any>((live || []).map((r: any) => [String(r.id), r])); const restoredById = new Map<string, any>(restored.map((r: any) => [String(r.id), r])); const quarantined: RestoreReviewItem[] = []
  try {
    for (const r of restored) {
      let reason = ''; let note = ''
      if (liveCompared && live) {
        const l = liveById.get(String(r.id))
        if (!l) { reason = '当前库已不存在这条全局规则（备份后被删除或迁移）'; note = '快照仍有旧文本，不可自动复活' }
        else if (Number(l.active) !== Number(r.active)) reason = '作者在备份后停用或恢复过这条全局规则'
        else if (Number(l.quarantined) !== Number(r.quarantined)) reason = '作者在备份后确认保留或重新待核过这条全局规则'
        else if (String(l.content) !== String(r.content)) reason = '作者在备份后修改过这条全局规则的内容'
        else if (String(l.updated_at) !== String(r.updated_at)) reason = '作者在备份后更新过这条全局规则'
      } else { if (Number(r.active) === 1) reason = '没有可核对的当前库，无法确认这条跨书全局规则在备份后是否已变更' }
      if (!reason) continue
      const already = Number(r.quarantined) === 1
      if (!already) restoredDb.prepare('UPDATE preferences SET quarantined=1, updated_at=? WHERE id=?').run(now, r.id)
      quarantined.push({ id: String(r.id), reason, alreadyQuarantined: already, contentPreview: String(r.content || '').slice(0, 80), ...(note ? { note } : {}) })
    }
    const liveOnlyGlobalIds: string[] = live ? live.filter((l: any) => !restoredById.has(String(l.id))).map((l: any) => String(l.id)) : []
    if (liveOnlyGlobalIds.length) warnings.push('当前库有 ' + liveOnlyGlobalIds.length + ' 条全局规则不在旧备份快照中（备份后新增或恢复前已删除）；旧备份不能恢复不存在于快照的文字，请在新库核对后重新录入或采用当前库。')
    if (restoredPausedDeliveryIds.length) warnings.push('恢复的对话附件发送范围已全部暂停为 off（' + restoredPausedDeliveryIds.length + ' 份）；即使使用同一接收方配置启动，也不会自动发送或恢复旧 always/once，需作者在新库重新选择。')
    if (restoredPausedShareIds.length) warnings.push('恢复的跨书资料共享已暂停（' + restoredPausedShareIds.length + ' 条），需要作者在当前库重新明确共享；旧 active 不自动复活。')
    if (restoredPausedLicenseIds.length) warnings.push('恢复的方法借用许可已暂停（' + restoredPausedLicenseIds.length + ' 条），需要作者在当前库重新明确借用；旧 active 不自动复活。')
    const summary = { reviewedAt: now, liveCompared, quarantined, liveOnlyGlobalIds, warnings, manifestPresent: res.manifestPresent, backupCreatedAt: res.backupCreatedAt, restoredPausedDeliveryIds, restoredPausedDeliveryCount: restoredPausedDeliveryIds.length, restoredPausedDeliveryCounts, restoredPausedShareIds, restoredPausedShares: restoredPausedShareIds.length, restoredPausedLicenseIds, restoredPausedLicenses: restoredPausedLicenseIds.length, restoredReceiverGeneration }
    restoredDb.prepare("INSERT INTO meta(key,value) VALUES('last_restore_review',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(summary))
    return { ...res, review: { reviewedAt: now, liveCompared, quarantined, liveOnlyGlobalIds, warnings, restoredPausedDeliveryIds, restoredPausedDeliveryCount: restoredPausedDeliveryIds.length, restoredPausedDeliveryCounts, restoredPausedShareIds, restoredPausedShares: restoredPausedShareIds.length, restoredPausedLicenseIds, restoredPausedLicenses: restoredPausedLicenseIds.length, restoredReceiverGeneration } }
  } finally { restoredDb.close() }
}

/** 只读校验整库备份：数据库头、清单 SHA-256、附件对象名等于内容摘要，再做 SQLite 完整性检查。不写入备份源或任何恢复目标。 */
export function inspectBackup(backupDir: string): { backupDir: string; manifestPresent: boolean; backupCreatedAt: string | null; sqliteSha256: string; objectCount: number; integrity: string; formatVersion: number | null; counts: { works: number; paragraphs: number; revisions: number; candidates: number; trials: number; preferences: number; methods: number; materials: number } } {
  const src = resolve(backupDir); const srcDb = join(src, 'storyos.sqlite3'); if (!existsSync(srcDb) || !statSync(srcDb).isFile()) throw new StorageError('BACKUP_MISSING', '备份目录缺少 storyos.sqlite3'); const srcObjects = join(src, 'objects'); if (!existsSync(srcObjects) || !statSync(srcObjects).isDirectory()) throw new StorageError('BACKUP_MISSING', '备份目录缺少 objects 附件目录')
  const dbBytes = fs.readFileSync(srcDb); if (dbBytes.length < 100 || !dbBytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\u0000'))) throw new StorageError('BACKUP_CORRUPT', '备份数据库不是有效的 SQLite 文件'); const manifest = readBackupManifest(src); const digest = sha256(dbBytes); if (manifest && manifest.sqliteSha256 !== digest) throw new StorageError('BACKUP_CORRUPT', '备份数据库与清单记录的 SHA-256 不一致')
  let objectCount = 0; for (const name of readdirSync(srcObjects)) { const p = join(srcObjects, name); if (!statSync(p).isFile()) throw new StorageError('BACKUP_CORRUPT', '备份附件目录包含非文件条目'); if (!/^[0-9a-f]{64}$/.test(name) || sha256(fs.readFileSync(p)) !== name) throw new StorageError('BACKUP_CORRUPT', '备份附件校验失败：' + name); objectCount++ }
  let db: DatabaseSync | null = null; try { db = new DatabaseSync(srcDb, { readOnly: true }); const integrity = (db.prepare('PRAGMA integrity_check').all() as any[]).map(r => String((r as any).integrity_check)).join('; '); if (integrity !== 'ok') throw new StorageError('BACKUP_CORRUPT', '备份数据库完整性检查未通过：' + integrity.slice(0, 120)); const meta = db.prepare('SELECT value FROM meta WHERE key=?').get('format_version') as any; const formatVersion = meta ? Number(meta.value) : null; const has = (t: string) => !!db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t); const count = (t: string) => { if (!has(t)) return 0; try { return Number((db!.prepare('SELECT COUNT(*) AS n FROM ' + t).get() as any).n) } catch { return 0 } }; return { backupDir: src, manifestPresent: !!manifest, backupCreatedAt: manifest?.createdAt || null, sqliteSha256: digest, objectCount, integrity, formatVersion, counts: { works: count('works'), paragraphs: count('paragraphs'), revisions: count('revisions'), candidates: count('candidates'), trials: count('r44_trials'), preferences: count('preferences'), methods: count('method_assets'), materials: count('materials') } } } catch (e: any) { if (e instanceof StorageError) throw e; throw new StorageError('BACKUP_CORRUPT', '备份数据库无法读取或不是兼容的 StoryOS 库：' + String(e?.message || e).slice(0, 160)) } finally { try { db?.close() } catch {} }
}

/**
 * 独立版安全恢复：先完整校验并在目标同级的隐藏暂存目录完成复制、现有 schema 迁移与完整性复核，成功后才原子改名为作者指定的新目录。
 * 目标必须尚不存在；原库、备份源与其他已有目录永不覆盖。任何校验/迁移失败或进程中断都只会留下可识别的暂存目录，不会发布半套目标库。
 */
export function restoreBackupStagedReviewed(backupDir: string, targetDir: string, opts: { liveDataDir?: string; now?: string } = {}): RestoreReview { const src = resolve(backupDir), dst = resolve(targetDir); if (!targetDir) throw new StorageError('BAD_RESTORE_TARGET', '请指定尚不存在的恢复目标目录'); if (existsSync(dst)) throw new StorageError('BACKUP_NOT_EMPTY', '安全恢复目标必须尚不存在；不会覆盖已有目录（包括空目录）'); if (dst === src || dst.startsWith(src + '/') || src.startsWith(dst + '/')) throw new StorageError('BAD_RESTORE_TARGET', '恢复目标必须与备份目录相互独立'); if (opts.liveDataDir) { const live = resolve(opts.liveDataDir); if (dst === live || dst.startsWith(live + '/') || live.startsWith(dst + '/')) throw new StorageError('BAD_RESTORE_TARGET', '恢复目标不能位于当前正在使用的作品库内') } inspectBackup(src); mkdirSync(dirname(dst), { recursive: true, mode: 0o700 }); const staging = join(dirname(dst), '.' + basename(dst) + '.restoring-' + process.pid + '-' + Math.random().toString(36).slice(2, 10)); if (existsSync(staging)) throw new StorageError('BACKUP_NOT_EMPTY', '暂存恢复目录已存在，请重试'); let res: RestoreReview | null = null; try { res = restoreBackupReviewed(src, staging, opts); const check = new StoryStore({ dataDir: staging }); let integrity = ''; try { integrity = check.integrityCheck() } finally { check.close() }; if (integrity !== 'ok') throw new StorageError('BACKUP_CORRUPT', '恢复后的数据库完整性检查未通过，未发布目标库'); if (existsSync(dst)) throw new StorageError('BACKUP_NOT_EMPTY', '恢复期间目标目录已被其他程序创建；未覆盖'); renameSync(staging, dst); return { ...res, targetDir: dst } } catch (e) { try { if (res || existsSync(staging)) rmSync(staging, { recursive: true, force: true }) } catch {} throw e }
}
