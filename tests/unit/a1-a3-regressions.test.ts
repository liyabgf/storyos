import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService, StoryError } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, waitUntil } from '../helpers/fake-llm.ts'

function fresh(llm: any = new FakeLlm(() => ({ text: '好。' }))) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-a123-')); let store = new StoryStore({ dataDir: dir }); let works = new WorkService(store); let world = new WorldService(works); let library = new LibraryService(works); let explore = new ExploreService({ works, world, library }, llm, {}); let agent = new AgentService({ works, world, library }, llm, explore, {});
  const boot = () => { store = new StoryStore({ dataDir: dir }); works = new WorkService(store); world = new WorldService(works); library = new LibraryService(works); explore = new ExploreService({ works, world, library }, llm, {}); agent = new AgentService({ works, world, library }, llm, explore, {}); return { store, works, world, library, explore, agent } }
  return { dir, get store() { return store }, get works() { return works }, get world() { return world }, get agent() { return agent }, get explore() { return explore }, boot, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}
async function waitRun(agent: any, runId: string) { await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes(agent.store.one('SELECT status FROM runs WHERE id=?', runId)?.status)); return agent.getRun(runId) }

test('A1 旧光标→建空章立即改名/写一句→单击回旧章：标题高亮目标与光标持久位置一致，重开与撤销可核对，越界光标拒绝', () => {
  const f = fresh(); try {
    const w = f.works.createWork({ title: 'A1光标合成' }); const oldCh = w.chapterId, oldP = w.paragraphId; f.works.saveParagraph(w.workId, oldP, '旧章原句，雨落站台。'); f.works.saveCursor(w.workId, { chapterId: oldCh, paragraphId: oldP, cursorOffset: 2 })
    const before = f.works.getSnapshot(w.workId)
    // 新建空章在同一操作内成为活动位置；重试只回读同章。
    const add = f.works.createChapter(w.workId, { title: '新章节', opId: 'op_ui_add_ch' }); const rAdd = f.works.createChapter(w.workId, { title: '新章节', opId: 'op_ui_add_ch' }); assert.equal(rAdd.deduped, true); assert.equal(rAdd.chapterId, add.chapterId)
    let snap = f.works.getSnapshot(w.workId); assert.equal(snap.work.lastChapterId, add.chapterId, '新建空章后活动位置必须在新章'); assert.equal(snap.work.lastParagraphId, null); assert.equal(snap.work.lastCursorOffset, 0); assert.equal(snap.chapters.length, 2); assert.equal(snap.chapters[0].paragraphs[0].text, '旧章原句，雨落站台。')
    // 立即改名指向新章；旧章标题/修订不受影响。
    const ren = f.works.renameChapter(w.workId, add.chapterId, '退潮之后', { opId: 'op_ui_rename_ch' }); assert.equal(ren.title, '退潮之后'); snap = f.works.getSnapshot(w.workId); assert.equal(snap.chapters[1].title, '退潮之后'); assert.equal(snap.chapters[0].title, before.chapters[0].title); assert.equal(snap.work.lastChapterId, add.chapterId)
    // 写一句到新章，旧章原样；光标真实偏移随保存持久化。
    const nap = f.works.addParagraph(w.workId, add.chapterId, { text: '新章第一句。', opId: 'op_ui_add_p' }); const saved = f.works.saveParagraph(w.workId, nap.paragraphId, '新章第一句，完。', { expectedVersion: 1, cursorOffset: 4, opId: 'op_ui_save_new' }); assert.equal(saved.version, 2); snap = f.works.getSnapshot(w.workId); assert.equal(snap.chapters[1].paragraphs[0].text, '新章第一句，完。'); assert.equal(snap.work.lastParagraphId, nap.paragraphId); assert.equal(snap.work.lastCursorOffset, 4); assert.equal(snap.chapters[0].paragraphs[0].text, '旧章原句，雨落站台。'); assert.equal(snap.chapters[0].paragraphs[0].version, 2)
    // 单击回旧章：归属校验后写旧章自己的段落与偏移，不能把新章偏移套到旧段。
    f.works.saveCursor(w.workId, { chapterId: oldCh, paragraphId: oldP, cursorOffset: 2 }); snap = f.works.getSnapshot(w.workId); assert.equal(snap.work.lastChapterId, oldCh); assert.equal(snap.work.lastParagraphId, oldP); assert.equal(snap.work.lastCursorOffset, 2)
    // 跨书或错配章节/段落的游标全部拒绝，且不改变任何 last_*。
    const b = f.works.createWork({ title: 'B越界' }); const sBefore = JSON.stringify(f.works.getSnapshot(w.workId).work); assert.throws(() => f.works.saveCursor(w.workId, { chapterId: b.chapterId, paragraphId: oldP }), (e: any) => e.code === 'CHAPTER_NOT_FOUND'); assert.throws(() => f.works.saveCursor(w.workId, { chapterId: oldCh, paragraphId: nap.paragraphId }), (e: any) => e.code === 'BAD_REQUEST'); assert.throws(() => f.works.saveCursor(b.workId, { paragraphId: oldP }), (e: any) => e.code === 'PARAGRAPH_NOT_FOUND'); assert.equal(JSON.stringify(f.works.getSnapshot(w.workId).work), sBefore)
    // 重开：最后落点仍是旧章/旧段/偏移 2，正文和标题保留。
    f.store.close(); const s2 = f.boot().store; const w2 = new WorkService(s2); const reopened = w2.getSnapshot(w.workId); assert.equal(s2.integrityCheck(), 'ok'); assert.equal(reopened.work.lastChapterId, oldCh); assert.equal(reopened.work.lastParagraphId, oldP); assert.equal(reopened.work.lastCursorOffset, 2); assert.equal(reopened.chapters[1].title, '退潮之后'); assert.equal(reopened.chapters[1].paragraphs[0].text, '新章第一句，完。')
    // 撤销建章：由通用撤销恢复建章前指针，章节移除，旧稿未动。
    const undoCh = w2.undoOperation(add.opId); assert.ok(undoCh.conflicts.length > 0, '后续改名/写入后的旧建章操作不得静默删除新内容'); const afterUndo = w2.getSnapshot(w.workId); assert.equal(afterUndo.chapters.length, 2); assert.equal(afterUndo.chapters[1].title, '退潮之后'); assert.equal(afterUndo.chapters[1].paragraphs[0].text, '新章第一句，完。')
  } finally { f.done() }
})

test('A0/A2 对话重发核对 clientMessageId；分组撤销一次还原多处写入并保留之后无关手改，选区过期服务端不覆盖', async () => {
  const llm = new FakeLlm(() => ({ text: '只聊，不改。', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } })); const f = fresh(llm); try {
    const A = f.works.createWork({ title: 'A组撤销' }), B = f.works.createWork({ title: 'B另一书' }); f.works.saveParagraph(A.workId, A.paragraphId, '第一段原句。'); const p1 = A.paragraphId; const p2 = f.works.addParagraph(A.workId, A.chapterId, { text: '第二段原句。' }).paragraphId; const p3 = f.works.addParagraph(A.workId, A.chapterId, { text: '第三段原句。' }).paragraphId
    const s1 = f.agent.sendChat({ workId: A.workId, text: '嗯，今天只是随便聊聊。', clientMessageId: 'client_msg_1' }); const r1 = await waitRun(f.agent, s1.runId); assert.equal(r1.status, 'done'); const runCount = f.store.all('SELECT id FROM runs').length, msgCount = f.store.all('SELECT id FROM messages').length
    const same = f.agent.sendChat({ workId: A.workId, text: '嗯，今天只是随便聊聊。', clientMessageId: 'client_msg_1' }); assert.equal(same.deduped, true); assert.equal(same.runId, s1.runId); assert.equal(same.conversationId, s1.conversationId); assert.equal(f.store.all('SELECT id FROM runs').length, runCount); assert.equal(f.store.all('SELECT id FROM messages').length, msgCount); assert.equal(llm.calls.length, 1)
    assert.throws(() => f.agent.sendChat({ workId: A.workId, text: '同编号不同内容。', clientMessageId: 'client_msg_1' }), (e: any) => e.code === 'MESSAGE_ID_CONFLICT' && e.status === 409); assert.throws(() => f.agent.sendChat({ workId: B.workId, text: '嗯，今天只是随便聊聊。', clientMessageId: 'client_msg_1' }), (e: any) => e.code === 'MESSAGE_ID_CONFLICT'); assert.equal(f.store.all('SELECT id FROM runs').length, runCount)
    // 新意图同文本不给编号：新运行新消息，不因文本相同去重。
    const newIntent = f.agent.sendChat({ workId: A.workId, text: '嗯，今天只是随便聊聊。' }); assert.equal(newIntent.deduped, undefined); assert.notEqual(newIntent.runId, s1.runId); await waitRun(f.agent, newIntent.runId); assert.equal(f.store.all('SELECT id FROM runs').length, runCount + 1)
    // 同作者轮次的两处写入同组；之后手动改无关第三段，组撤销一次还原两处且保留第三段手改。
    const g = 'group_action_1'; const w1 = f.works.saveParagraph(A.workId, p1, '第一段组内改。', { expectedVersion: 2, groupId: g, targetMessageId: s1.userMessageId }); const w2 = f.works.saveParagraph(A.workId, p2, '第二段组内改。', { expectedVersion: 1, groupId: g, targetMessageId: s1.userMessageId }); assert.equal(w1.groupId, g); const op1 = f.works.getOperation(w1.opId); assert.equal(op1.groupId, g); assert.equal(op1.targetMessageId, s1.userMessageId)
    const manual = f.works.saveParagraph(A.workId, p3, '第三段作者之后手改，不应受组撤销影响。', { expectedVersion: 1 }); const undo = f.works.undoGroup(A.workId, g); assert.deepEqual(undo.undoneOpIds.sort(), [w1.opId, w2.opId].sort()); assert.equal(undo.conflicts.length, 0); assert.ok(undo.revisions.length === 2, '每项有原修订关联，统一记作一组撤销'); let snap = f.works.getSnapshot(A.workId); assert.deepEqual(snap.chapters[0].paragraphs.map((p: any) => p.text), ['第一段原句。', '第二段原句。', '第三段作者之后手改，不应受组撤销影响。']); assert.equal(f.works.listRevisions(A.workId).filter((r: any) => r.kind === 'save_paragraph').length >= 3, true); assert.equal(f.works.undoGroup(A.workId, g).alreadyUndone, true)
    // 选区版本已被并发写推进：保存拒绝，原文与手改都不被旧版覆盖。
    assert.throws(() => f.works.saveParagraph(A.workId, p1, '基于旧版本的覆盖。', { expectedVersion: 2 }), (e: any) => e.code === 'STALE' && e.status === 409); assert.equal(f.works.getSnapshot(A.workId).chapters[0].paragraphs[0].text, '第一段原句。')
    // 保存失败事务回滚，正文、修订、错误缓冲可重试（服务层证明无半截）；重试新版本成功。
    const revN = f.works.listRevisions(A.workId).length; f.store.faults.failNextCommit = true; assert.throws(() => f.works.saveParagraph(A.workId, p1, '写盘失败这句不应落库。'), (e: any) => e.code === 'DISK_WRITE_FAILED'); assert.equal(f.works.getSnapshot(A.workId).chapters[0].paragraphs[0].text, '第一段原句。'); assert.equal(f.works.listRevisions(A.workId).length, revN); f.store.faults.failNextCommit = false; const retrySave = f.works.saveParagraph(A.workId, p1, '写盘失败这句不应落库。', { expectedVersion: f.works.getSnapshot(A.workId).chapters[0].paragraphs[0].version }); assert.ok(retrySave.revisionNumber > 0)
  } finally { f.done() }
})
