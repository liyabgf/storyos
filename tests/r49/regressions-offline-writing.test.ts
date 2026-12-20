import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-offline-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store)
  return { dir, store, works, cleanup() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}

test('R49回归·离线写作：段落版本/修订回读/STALE/锁定/撤销重做与旧操作不覆盖后来手改', () => {
  const f = fresh()
  try {
    const w = f.works.createWork({ title: '离线写作事务回归' }); const wid = w.workId; const pid = w.paragraphId
    const first = f.works.saveParagraph(wid, pid, '第一稿，雨落在旧站台。')
    assert.equal(first.version, 2); assert.ok(first.revisionId)
    const second = f.works.saveParagraph(wid, pid, '第二稿，她把伞收好。', { expectedVersion: 2 })
    assert.equal(second.version, 3); assert.ok(second.revisionId && second.revisionId !== first.revisionId)
    let snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, '第二稿，她把伞收好。'); assert.equal(snap.chapters[0].paragraphs[0].version, 3)
    // 修订回读：旧修订仍是当时真实正文，不被后续编辑重写
    assert.equal(f.works.stateAtRevision(wid, first.revisionId).paragraphs.get(pid).text, '第一稿，雨落在旧站台。')
    assert.equal(f.works.stateAtRevision(wid, second.revisionId).paragraphs.get(pid).text, '第二稿，她把伞收好。')
    // 旧版本号提交：STALE 且零写入，当前手改不被静默覆盖
    assert.throws(() => f.works.saveParagraph(wid, pid, '过期版本不得覆盖', { expectedVersion: 2 }), (e: any) => e.code === 'STALE' && e.status === 409)
    snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, '第二稿，她把伞收好。'); assert.equal(snap.chapters[0].paragraphs[0].version, 3)
    // 锁定只阻断该段写入，解锁后可正常保存
    f.works.setParagraphLock(wid, pid, true)
    const vLocked = f.works.getSnapshot(wid).chapters[0].paragraphs[0].version
    assert.throws(() => f.works.saveParagraph(wid, pid, '锁定期间不能写', { expectedVersion: vLocked }), (e: any) => e.code === 'LOCKED' && e.status === 423)
    snap = f.works.getSnapshot(wid); assert.equal(snap.chapters[0].paragraphs[0].text, '第二稿，她把伞收好。'); assert.equal(snap.chapters[0].paragraphs[0].version, vLocked)
    f.works.setParagraphLock(wid, pid, false)
    const vUnlocked = f.works.getSnapshot(wid).chapters[0].paragraphs[0].version
    const third = f.works.saveParagraph(wid, pid, '第三稿，风停了。', { expectedVersion: vUnlocked }); assert.equal(third.version, vUnlocked + 1)
    // 撤销/重做往返，版本仍向前递增而正文回到对应修订
    const undone = f.works.undoOperation(third.opId); assert.equal(undone.conflicts.length, 0)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '第二稿，她把伞收好。')
    const redone = f.works.redoOperation(third.opId); assert.equal(redone.conflicts.length, 0)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '第三稿，风停了。')
    // 后来手改后再撤销更早的保存：旧撤销不得覆盖已经不同的当前手改，只列冲突
    f.works.saveParagraph(wid, pid, '作者后来亲手改的稿。')
    const staleUndo = f.works.undoOperation(second.opId)
    assert.ok(staleUndo.conflicts.length > 0, '撤销旧保存必须发现当前正文已被后续手改')
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '作者后来亲手改的稿。')
  } finally { f.cleanup() }
})

test('R49回归·离线写作：幂等重发只写一次，同号异载荷拒绝；并发草稿令牌不误清另一窗口的新输入', () => {
  const f = fresh()
  try {
    const w = f.works.createWork({ title: '离线幂等回归' }); const wid = w.workId; const pid = w.paragraphId
    const opsBefore = f.store.all('SELECT id FROM operations WHERE work_id=?', wid).length
    const revBefore = f.works.listRevisions(wid).length
    const once = f.works.saveParagraph(wid, pid, '只写一次。', { opId: 'op_r49_write_once', expectedVersion: 1 })
    assert.equal(once.version, 2); assert.equal(once.status, 'applied')
    const revAfter = f.works.listRevisions(wid).length; assert.ok(revAfter > revBefore)
    // 相同请求重发（同 opId）：回读原修订，不再写入、不再生成修订/操作或推进版本
    const repeat = f.works.saveParagraph(wid, pid, '只写一次。', { opId: 'op_r49_write_once', expectedVersion: 1 })
    assert.equal(repeat.deduped, true); assert.equal(repeat.version, 2); assert.equal(repeat.revisionId, once.revisionId); assert.equal(repeat.revisionNumber, once.revisionNumber)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '只写一次。')
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].version, 2)
    assert.equal(f.works.listRevisions(wid).length, revAfter)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM operations WHERE id=?', 'op_r49_write_once').n, 1)
    assert.equal(f.store.all('SELECT id FROM operations WHERE work_id=?', wid).length, opsBefore + 1)
    // 同操作号换载荷：明确拒绝，不把新内容伪装成旧回执
    assert.throws(() => f.works.saveParagraph(wid, pid, '同号不同内容不得写入。', { opId: 'op_r49_write_once' }), (e: any) => e.code === 'OP_ID_CONFLICT' && e.status === 409)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '只写一次。')
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].version, 2)
    // 并发草稿：窗口甲先保存草稿拿到自己的令牌；窗口乙随后保存新草稿；甲回到正式原文时只能清自己的草稿，不能误清新草稿
    const original = f.works.getSnapshot(wid).chapters[0].paragraphs[0]
    const d1 = f.works.saveEditorDraft(wid, pid, { text: '窗口甲尚未保存的句子。', baseVersion: original.version, baseText: original.text, draftToken: 'draft_token_window_A' })
    assert.equal(d1.saved, true); assert.equal(d1.cleared, false); assert.equal(d1.draftToken, 'draft_token_window_A')
    const d2 = f.works.saveEditorDraft(wid, pid, { text: '窗口乙更新一点的未发内容。', baseVersion: original.version, baseText: original.text, draftToken: 'draft_token_window_B' })
    assert.equal(d2.draftToken, 'draft_token_window_B')
    // 甲把输入撤回到正式原文（text===正式稿），带旧令牌：检测到已有更新草稿，保留之
    const staleClear = f.works.saveEditorDraft(wid, pid, { text: original.text, expectedDraftToken: 'draft_token_window_A' })
    assert.equal(staleClear.saved, true); assert.equal(staleClear.keptNewer, true)
    let drafts = f.works.listEditorDrafts(wid); assert.equal(drafts.length, 1); assert.equal(drafts[0].text, '窗口乙更新一点的未发内容。'); assert.equal(drafts[0].draftToken, 'draft_token_window_B')
    // 乙带自己的令牌撤回：只清自己那份，重开后不复活
    const ownClear = f.works.saveEditorDraft(wid, pid, { text: original.text, expectedDraftToken: 'draft_token_window_B' })
    assert.equal(ownClear.cleared, true); assert.equal(ownClear.clearedExisting, true)
    assert.equal(f.works.listEditorDrafts(wid).length, 0)
    assert.equal(f.works.getSnapshot(wid).chapters[0].paragraphs[0].text, '只写一次。')
  } finally { f.cleanup() }
})
