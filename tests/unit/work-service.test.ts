import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService, StoryError } from '../../src/domain/work-service.ts'
import { parseManuscript, decodeManuscript } from '../../src/domain/text.ts'

function fresh(faults = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-ws-')); const store = new StoryStore({ dataDir: dir, faults }); const svc = new WorkService(store)
  return { dir, store, svc, done() { try { store.close() } catch {} ; rmSync(dir, { recursive: true, force: true }) } }
}

test('空库无需建档即可写作：创建作品后直接保存正文并索引', () => {
  const f = fresh(); try {
    assert.equal(f.svc.listWorks().length, 0)
    const w = f.svc.createWork({})
    const snap = f.svc.getSnapshot(w.workId); assert.equal(snap.chapters.length, 1); assert.equal(snap.chapters[0].paragraphs.length, 1)
    const r = f.svc.saveParagraph(w.workId, w.paragraphId, '雨落在旧站台上。她叫了我的名字。')
    assert.equal(r.version, 2); assert.equal(f.svc.getSnapshot(w.workId).pendingSync.length, 1)
    const idx = f.svc.processPendingSync(w.workId); assert.equal(idx.synced, 1); assert.equal(f.svc.getSnapshot(w.workId).pendingSync.length, 0)
    const s = f.svc.search(w.workId, '旧站台'); assert.equal(s.results.length, 1); assert.equal(s.results[0].paragraphId, w.paragraphId)
    const s2 = f.svc.search(w.workId, '名字'); assert.equal(s2.results.length, 1) // 两字回退精确搜索
  } finally { f.done() }
})

test('改书名后手写增章与采纳，再撤销改名只回退书名', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({ title: '初始书名' });
    const rename = f.svc.renameWork(w.workId, '新书名');
    const save = f.svc.saveParagraph(w.workId, w.paragraphId, '第一段正文。')
    const ch = f.svc.createChapter(w.workId, { title: '第二章' })
    const undo = f.svc.undoOperation(rename.opId)
    assert.equal(undo.conflicts.length, 0)
    assert.equal(f.svc.getSnapshot(w.workId).work.title, '初始书名')
    assert.equal(f.svc.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第一段正文。')
    assert.equal(f.svc.getSnapshot(w.workId).chapters.length, 2)
    const again = f.svc.undoOperation(rename.opId); assert.equal(again.alreadyUndone, true)
    const redo = f.svc.redoOperation(rename.opId); assert.equal(redo.conflicts.length, 0)
    assert.equal(f.svc.getSnapshot(w.workId).work.title, '新书名')
    assert.ok(ch.chapterId && save.version === 2)
  } finally { f.done() }
})

test('幂等：同一 opId 仅原请求重试只写一次并回读原修订；同号不同请求拒绝；写盘失败回滚不留半截记录', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({});
    const a = f.svc.saveParagraph(w.workId, w.paragraphId, '只写一次', { opId: 'op_same' })
    const retry = f.svc.saveParagraph(w.workId, w.paragraphId, '只写一次', { opId: 'op_same' })
    assert.equal(a.version, 2); assert.equal(retry.version, 2); assert.equal(retry.deduped, true); assert.equal(retry.revisionId, a.revisionId); assert.equal(retry.revisionNumber, a.revisionNumber); assert.equal(retry.status, 'applied')
    assert.throws(() => f.svc.saveParagraph(w.workId, w.paragraphId, '第二个请求不应写入', { opId: 'op_same' }), (e: any) => e.code === 'OP_ID_CONFLICT' && e.status === 409)
    assert.equal(f.svc.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '只写一次')
    const revCount = f.svc.listRevisions(w.workId).length
    f.store.faults.failNextCommit = true
    assert.throws(() => f.svc.saveParagraph(w.workId, w.paragraphId, '写盘会失败'), (e: any) => e.code === 'DISK_WRITE_FAILED')
    assert.equal(f.svc.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '只写一次')
    assert.equal(f.svc.listRevisions(w.workId).length, revCount)
  } finally { f.done() }
})

test('锁定阻断该段、过期版本不静默覆盖', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({}); const base = f.svc.saveParagraph(w.workId, w.paragraphId, '旧稿');
    f.svc.setParagraphLock(w.workId, w.paragraphId, true)
    assert.throws(() => f.svc.saveParagraph(w.workId, w.paragraphId, '锁定不能写'), (e: any) => e.code === 'LOCKED')
    f.svc.setParagraphLock(w.workId, w.paragraphId, false)
    f.svc.saveParagraph(w.workId, w.paragraphId, '手改新的稿')
    assert.throws(() => f.svc.saveParagraph(w.workId, w.paragraphId, '过期覆盖', { expectedVersion: base.version }), (e: any) => e.code === 'STALE')
    assert.equal(f.svc.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '手改新的稿')
  } finally { f.done() }
})

test('导入原件无编辑时字节一致；编辑后按约定编码导出每段', () => {
  const f = fresh(); try {
    const orig = Buffer.concat([Buffer.from([0xEF,0xBB,0xBF]), Buffer.from('序言\r\n\r\n第一章 开始\r\n第一段，有异体字𠮷与表情😀。\r\n\r\n第一章 开始\r\n第二段。\r\n', 'utf8')])
    const pv = f.svc.previewImport(orig, '测试.txt'); assert.equal(pv.chapters.length, 3); assert.equal(pv.newline, '\r\n')
    const imp = f.svc.importWork({ filename: '测试.txt', bytes: orig })
    const out1 = f.svc.exportWork(imp.workId)
    assert.deepEqual(Buffer.from(out1.bytes), orig)
    const snap = f.svc.getSnapshot(imp.workId); const p = snap.chapters[1].paragraphs[0]
    f.svc.saveParagraph(imp.workId, p.id, '第一段，已改。' )
    const out2 = f.svc.exportWork(imp.workId); const text = Buffer.from(out2.bytes).toString('utf8')
    assert.ok(text.includes('第一段，已改。')); assert.ok(text.includes('第二段。')); assert.ok(text.includes('\r\n'))
    const re = parseManuscript(decodeManuscript(out2.bytes).text, 'txt'); assert.equal(re.chapters.length, 3); assert.equal(re.chapters[2].title, '第一章 开始')
  } finally { f.done() }
})

test('旧索引不会冒充新事实，过期同步丢弃', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({}); f.svc.saveParagraph(w.workId, w.paragraphId, '旧事实：信使是甲。'); f.svc.processPendingSync(w.workId)
    assert.equal(f.svc.search(w.workId, '信使是甲').results.length, 1)
    f.svc.saveParagraph(w.workId, w.paragraphId, '新事实：信使是乙。')
    // 未同步：旧索引不得返回旧句子
    assert.equal(f.svc.search(w.workId, '信使是甲').results.length, 0)
    const pending = f.svc.getSnapshot(w.workId).pendingSync; assert.equal(pending.length, 1)
    const res = f.svc.processPendingSync(w.workId); assert.equal(res.synced, 1); assert.equal(res.stale, 0)
    assert.equal(f.svc.search(w.workId, '信使是乙').results.length, 1)
  } finally { f.done() }
})

test('T12 两次修订的待同步，新更新先到、旧更新晚到：旧任务只标 stale，不覆盖当前索引', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({}); f.svc.saveParagraph(w.workId, w.paragraphId, '初始：站台很安静。'); f.svc.processPendingSync(w.workId)
    f.svc.saveParagraph(w.workId, w.paragraphId, '第三版：钟声从桥那边传来。'); f.svc.saveParagraph(w.workId, w.paragraphId, '第四版：灯塔熄灭了。')
    const jobs = f.store.all("SELECT * FROM pending_sync WHERE work_id=? AND status='pending' ORDER BY base_version ASC", w.workId); assert.equal(jobs.length, 2)
    const oldJob = jobs[0], newJob = jobs[1]; assert.ok(oldJob.base_version < newJob.base_version)
    const first = f.svc.processPendingSync(w.workId, newJob.id); assert.equal(first.synced, 1); assert.equal(first.stale, 0)
    assert.equal(f.svc.search(w.workId, '灯塔熄灭').results.length, 1); assert.equal(f.svc.search(w.workId, '钟声').results.length, 0)
    const late = f.svc.processPendingSync(w.workId, oldJob.id); assert.equal(late.stale, 1); assert.equal(late.synced, 0)
    assert.equal(f.store.one('SELECT status FROM pending_sync WHERE id=?', oldJob.id).status, 'stale'); assert.equal(f.store.one('SELECT status FROM pending_sync WHERE id=?', newJob.id).status, 'synced')
    assert.equal(f.svc.search(w.workId, '灯塔熄灭').results.length, 1); assert.equal(f.svc.search(w.workId, '钟声').results.length, 0)
    const fts = f.store.all('SELECT version,text FROM paragraph_fts WHERE paragraph_id=?', w.paragraphId); assert.equal(fts.length, 1); assert.equal(fts[0].version, '4'); assert.ok(fts[0].text.includes('灯塔熄灭了'))
    assert.equal(f.svc.getSnapshot(w.workId).pendingSync.length, 0)
  } finally { f.done() }
})

test('导入作品段落进入待同步并可被全文搜索：同步前不冒充已索引，同步后命中首尾与中段', () => {
  const f = fresh(); try {
    const bytes = new TextEncoder().encode('序言标记甲。\n\n第一章 起\n第一段唯一词晴空之约。\n\n第二章 承\n第二段唯一词灯塔之光。\n\n第三章 转\n第三段唯一词归航者号。'); const imp = f.svc.importWork({ filename: '导入索引回归.txt', bytes });
    assert.equal(f.svc.search(imp.workId, '灯塔之光').results.length, 0)
    const pending = f.svc.getSnapshot(imp.workId).pendingSync; assert.ok(pending.length >= 3)
    const idx = f.svc.processPendingSync(imp.workId); assert.ok(idx.synced >= 3); assert.equal(idx.failed, 0)
    for (const [q, expects] of [['序言标记甲', '序言'], ['晴空之约', '第一段'], ['灯塔之光', '第二段'], ['归航者号', '第三段']] as any[]) { const r = f.svc.search(imp.workId, q); assert.equal(r.results.length, 1, q + ' 应命中一次'); assert.ok(r.results[0].text.includes(expects), q + ' 命中正确段落') }
    assert.equal(f.svc.getSnapshot(imp.workId).pendingSync.length, 0)
  } finally { f.done() }
})

test('整书回退创建新修订，不改写历史并可恢复', () => {
  const f = fresh(); try {
    const w = f.svc.createWork({});
    const a = f.svc.saveParagraph(w.workId, w.paragraphId, '原文一。')
    const revA = f.svc.listRevisions(w.workId).find((r:any) => r.opId === a.opId)
    f.svc.saveParagraph(w.workId, w.paragraphId, '改后二。')
    f.svc.createChapter(w.workId, { title: '后来加的章' })
    const restored = f.svc.restoreRevision(w.workId, revA.id)
    let snap = f.svc.getSnapshot(w.workId); assert.equal(snap.chapters[0].paragraphs[0].text, '原文一。'); assert.equal(snap.chapters.length, 1)
    assert.ok(f.svc.listRevisions(w.workId).length > 3)
    const redo = f.svc.undoOperation(restored.opId)
    snap = f.svc.getSnapshot(w.workId); assert.equal(snap.chapters[0].paragraphs[0].text, '改后二。'); assert.equal(snap.chapters.length, 2)
    assert.equal(redo.conflicts.length, 0)
  } finally { f.done() }
})
