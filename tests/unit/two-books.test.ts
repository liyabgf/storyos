import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

function boot(dir: string, llm: any) {
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm, { maxConcurrentCandidates: 2, candidateCallTimeoutMs: 3000 }); const agent = new AgentService({ works, world, library }, llm, explore, { maxChatToolRounds: 4 })
  return { store, works, world, library, explore, agent }
}
async function terminal(agent: any, rid: string) { await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes(agent.store.one('SELECT status FROM runs WHERE id=?', rid)?.status)); return agent.getRun(rid) }
const reqText = (c: any) => JSON.stringify(c)

test('T22 两书完整联调：A 现实手写、B 导入非现实；各自对话→试写→采用/纠正→新章→重开/回退→导出；同名人物/私有资料/批次/历史不串', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-two-books-')); const calls: any[] = []
  const llm = candidateFake({ onCall: (input: any) => { calls.push(input); if (String(input.purpose).startsWith('storyos_chat')) return { text: '只在本作范围内回复；没有动正文。' }; return undefined } })
  let f: any = boot(dir, llm); let A: any, B: any, aPara: string, bPara: string, convA: string, convB: string
  try {
    // A：从空白直接建立现实题材；B：导入非现实合成稿，保留序章与两章。
    const wa = f.works.createWork({ title: '甲·现实雨夜（合成）' }); A = wa.workId; f.works.saveParagraph(A, wa.paragraphId, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。'); aPara = wa.paragraphId
    const bytes = Buffer.from('序章 雾海\nB_FANTASY_MARKER：潮水里浮着会发光的鳞片。\n\n第一章 星门\nB_TARGET_SECRET：星门只在退潮时出现。\n\n第二章 龙眠\n山下传来古老的呼吸。\n', 'utf8'); const imp = f.works.importWork({ filename: '乙非现实.txt', bytes, title: '乙·非现实星门（合成）' }); B = imp.workId; f.works.processPendingSync(B); let sB = f.works.getSnapshot(B); bPara = sB.chapters[1].paragraphs[0].id
    assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].id, aPara)
    // 两书各有同名人物“阿青”，但摘要/事实/关系互不相同。
    const aQ = f.world.createEntity(A, { kind: 'character', name: '阿青', summary: 'A_SUMMARY_SECRET：现实里的说话人' }); const bQ = f.world.createEntity(B, { kind: 'character', name: '阿青', summary: 'B_SUMMARY_SECRET：守望星门的龙族化形' })
    const bL = f.world.createEntity(B, { kind: 'location', name: '星门', summary: '退潮才显现' }); f.world.createRelation(B, { fromId: bQ.entityId, toId: bL.entityId, type: '守望', data: { conditions: '退潮时', cost: '不能离开雾海' } })
    f.world.createClaim(A, { entityId: aQ.entityId, channel: 'fact', content: 'A_FACT_SECRET：信在旧站台被写下', independent: true }); f.world.createClaim(B, { entityId: bQ.entityId, channel: 'fact', content: 'B_FACT_SECRET：星门通向龙眠之地', independent: true })
    // 资料室：A/B 各自私有，另有共享池与无归属灵感；偏好只限本作。
    const matA = f.library.addMaterial({ workId: A, title: 'A_MATERIAL_SECRET', kind: 'note', body: 'A_BODY_SECRET：旧站台雨声' }).material; const matB = f.library.addMaterial({ workId: B, title: 'B_MATERIAL_SECRET', kind: 'note', body: 'B_BODY_SECRET：会呼吸的鳞片' }).material; const shared = f.library.addMaterial({ workId: A, title: '共享意象', kind: 'note', body: '只共享这一段意象', visibility: 'pool' }).material; const inbox = f.library.addMaterial({ title: '无归属灵感', kind: 'note', body: '不自动属于任何书', visibility: 'inbox' }).material
    assert.ok(!f.library.listMaterials({ workId: A }).some((m: any) => m.id === matB.id)); assert.ok(!f.library.listMaterials({ workId: B }).some((m: any) => m.id === matA.id)); assert.ok(f.library.listMaterials({ workId: B }).some((m: any) => m.id === shared.id && m.id !== matA.id)); assert.throws(() => f.library.readMaterialForWork(B, matA.id), (e: any) => e.code === 'MATERIAL_FORBIDDEN')
    const prefA = f.library.rememberPreference(A, { kind: 'ban_expression', content: 'A_PREF：本书少用感叹号' }); assert.equal(f.library.activePreferences(B).length, 0); assert.equal(f.library.listPreferences(A).some((p: any) => p.id === prefA.preferenceId), true)
    // 两书各自真实 Explore/Agent 服务（Fake 传输）走自主候选，提示中只见本作冻结内容。
    const ra = f.explore.createBatch({ workId: A, scope: 'paragraph', targetParagraphId: aPara, versions: 2, instruction: 'A_REQUEST：把雨夜写得更克制，不引入奇幻。' }); const ba = await f.explore.waitForBatch(ra.batch.id); assert.equal(ba.status, 'done'); assert.equal(ba.candidates.length, 2)
    const rb = f.explore.createBatch({ workId: B, scope: 'paragraph', targetParagraphId: bPara, versions: 1, instruction: 'B_REQUEST：保持星门奇幻氛围。' }); const bb = await f.explore.waitForBatch(rb.batch.id); assert.equal(bb.status, 'done'); assert.equal(bb.candidates.length, 1)
    const aTrace = ba.candidates[0].id, bTrace = bb.candidates[0].id
    const callsA = calls.filter(c => c.purpose.startsWith('storyos_candidate')).filter(c => reqText(c).includes('A_REQUEST')), callsB = calls.filter(c => c.purpose.startsWith('storyos_candidate')).filter(c => reqText(c).includes('B_REQUEST'))
    assert.equal(callsA.length, 2, '甲书两版各一次自主写稿调用'); assert.equal(callsB.length, 1, '乙书一版一次自主写稿调用'); for (const c of callsA) { const t = reqText(c); assert.ok(t.includes('A_PARENT_SECRET')); for (const m of ['B_FANTASY_MARKER', 'B_REQUEST', 'B_SUMMARY_SECRET', 'B_FACT_SECRET', 'A_MATERIAL_SECRET的兄弟']) assert.ok(!t.includes(m)); for (const m of ['B_FANTASY_MARKER', 'B_REQUEST', 'B_SUMMARY_SECRET', 'B_FACT_SECRET', 'B_BODY_SECRET', 'B_MATERIAL_SECRET']) assert.ok(!t.includes(m), 'A候选请求泄露 '+m) }
    assert.ok(callsB.every(c => reqText(c).includes('B_TARGET_SECRET')) && callsB.every(c => reqText(c).includes('B_REQUEST')))
    for (const c of callsB) { const t = reqText(c); for (const m of ['A_PARENT_SECRET', 'A_REQUEST', 'A_SUMMARY_SECRET', 'A_FACT_SECRET', 'A_BODY_SECRET', 'A_MATERIAL_SECRET', 'A_PREF']) assert.ok(!t.includes(m), 'B候选请求泄露 '+m) }
    // 各自批次、候选、trace 按书查询；不存在跨书采用。
    assert.equal(f.explore.listBatches(A).length, 1); assert.equal(f.explore.listBatches(B).length, 1); assert.throws(() => f.explore.adoptCandidate(bb.candidates[0].id, { mode: 'full', workId: A }), () => true)
    // A 采用第一版整段→只改A；B 采用其唯一版→只改B目标段，B其他章保留。
    const adoptA = f.explore.adoptCandidate(ba.candidates[0].id, { mode: 'full' }); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, '第1版定稿第一句。第二句更凝练。'); assert.equal(f.works.getSnapshot(B).chapters[1].paragraphs[0].text, 'B_TARGET_SECRET：星门只在退潮时出现。')
    const adoptB = f.explore.adoptCandidate(bb.candidates[0].id, { mode: 'full' }); assert.ok(f.works.getSnapshot(B).chapters[0].paragraphs[0].text.includes('B_FANTASY_MARKER'))
    // A 纠正1：撤销旧采纳保留后来添加的新章/无关手改；B纠正2：手改其目标段。
    const aNext = f.works.createChapter(A, { title: 'A_NEXT_CHAPTER：第二天' }); f.works.addParagraph(A, aNext.chapterId, { text: 'A_NEW_CHAPTER_SECRET：作者后写的新章。' }); f.works.undoOperation(adoptA.opId); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。'); assert.ok(f.works.getSnapshot(A).chapters.some((c: any) => c.title === 'A_NEXT_CHAPTER：第二天'))
    const bSnap = f.works.getSnapshot(B); const bCur = bSnap.chapters[1].paragraphs[0]; const bBeforeCorrectionRev = f.works.listRevisions(B)[0]; f.works.saveParagraph(B, bPara, 'B_HAND_CORRECTED：星门在退潮时亮了。', { expectedVersion: bCur.version }); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text.includes('B_HAND'), false)
    // 各自独立会话：新会话绑定作品；强行复用他书会话被拒绝，B 请求不含 A 任何标记。
    const sa = f.agent.sendChat({ workId: A, currentParagraphId: aPara, text: 'A_CHAT：只讨论甲书，今天的雨。' }); const runA = await terminal(f.agent, sa.runId); assert.equal(runA.status, 'done'); assert.throws(() => f.agent.sendChat({ conversationId: sa.conversationId, workId: B, currentParagraphId: bPara, text: 'B_CHAT：强行复用甲会话' }), (e: any) => e.code === 'CONVERSATION_SCOPE_MISMATCH'); const sb = f.agent.sendChat({ workId: B, currentParagraphId: bPara, text: 'B_CHAT：只讨论乙书的星门。' }); const runB = await terminal(f.agent, sb.runId); assert.equal(runB.status, 'done'); assert.notEqual(sb.conversationId, sa.conversationId); const bChatReq = calls.filter(c => c.purpose.startsWith('storyos_chat')).map(reqText).find(t => t.includes('B_CHAT')); assert.ok(bChatReq && bChatReq.includes('B_HAND_CORRECTED')); for (const m of ['A_PARENT_SECRET', 'A_CHAT', 'A_SUMMARY_SECRET', 'A_FACT_SECRET', 'A_NEW_CHAPTER_SECRET', 'A_MATERIAL_SECRET', 'A_PREF']) assert.ok(!bChatReq.includes(m), 'B对话请求泄露 '+m)
    const threadA = f.agent.thread(sa.conversationId, { workId: A }); assert.equal(threadA.messages.length, 2); assert.deepEqual(threadA.messages.map((m: any) => m.workId), [A, A]); const threadB = f.agent.thread(sb.conversationId, { workId: B }); assert.equal(threadB.messages.length, 2); assert.deepEqual(threadB.messages.map((m: any) => m.workId), [B, B]); assert.ok(!JSON.stringify(threadB.messages).includes('A_CHAT'))
    // 重开数据库：用全新 Store/服务读同一目录，正文/同名人物的各自秘密/批次/私有资料/偏好均保留且隔离。
    f.store.close(); f = boot(dir, llm)
    assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。'); assert.equal(f.works.getSnapshot(B).chapters[1].paragraphs[0].text, 'B_HAND_CORRECTED：星门在退潮时亮了。'); assert.equal(f.works.getSnapshot(A).chapters.length, 2)
    assert.equal(f.world.listEntities(A, 'character').find((e: any) => e.name === '阿青').summary, 'A_SUMMARY_SECRET：现实里的说话人'); assert.equal(f.world.listEntities(B, 'character').find((e: any) => e.name === '阿青').summary, 'B_SUMMARY_SECRET：守望星门的龙族化形'); assert.ok(!JSON.stringify(f.world.getGraph(A, 'characters')).includes('B_SUMMARY_SECRET')); assert.ok(!JSON.stringify(f.world.getGraph(B, 'characters')).includes('A_SUMMARY_SECRET')); assert.equal(f.world.listRelations(A).length, 0); assert.equal(f.world.listRelations(B).length, 1)
    assert.equal(f.explore.listBatches(A).length, 1); assert.equal(f.explore.listBatches(B).length, 1); assert.equal(f.explore.listBatches(A)[0].id, ba.id); assert.equal(f.explore.listBatches(B)[0].id, bb.id); assert.equal(f.explore.candidateView(ba.candidates[0].id).status, 'done'); assert.equal(f.explore.candidateView(bb.candidates[0].id).status, 'adopted')
    assert.throws(() => f.library.readMaterialForWork(A, matB.id), (e: any) => e.code === 'MATERIAL_FORBIDDEN'); assert.equal(f.library.activePreferences(B).length, 0); assert.equal(f.library.activePreferences(A).length, 1)
    // B 整书恢复到手改前：B回到采用稿，A与B后续历史都不受影响；不存在重复采纳/重复记账。
    f.works.restoreRevision(B, bBeforeCorrectionRev.id); assert.equal(f.works.getSnapshot(B).chapters[1].paragraphs[0].text, '第1版定稿第一句。第二句更凝练。'); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。'); assert.throws(() => f.explore.adoptCandidate(ba.candidates[0].id, { mode: 'full', opId: adoptA.opId }), (e: any) => e.code === 'OP_UNDONE'); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。'); assert.equal(f.explore.candidateView(bb.candidates[0].id).status, 'adopted')
    // 导出：A/B 各自文本/开放格式只含本书标记和获准共享资料；不泄另一本私有秘密。
    const expA = Buffer.from(f.works.exportWork(A).bytes).toString('utf8'); assert.ok(expA.includes('A_PARENT_SECRET') && expA.includes('A_NEW_CHAPTER_SECRET') && expA.includes('A_NEXT_CHAPTER：第二天')); for (const m of ['B_FANTASY_MARKER', 'B_HAND_CORRECTED', 'B_SUMMARY_SECRET', 'B_REQUEST', 'B_MATERIAL_SECRET']) assert.ok(!expA.includes(m), 'A导出泄露 '+m)
    const expBOrig = f.works.exportWork(B); const expBText = Buffer.from(expBOrig.bytes).toString('utf8'); assert.ok(expBText.includes('B_FANTASY_MARKER') && expBText.includes('第1版定稿第一句') && expBText.includes('山下传来古老的呼吸。')); for (const m of ['A_PARENT_SECRET', 'A_NEW_CHAPTER_SECRET', 'A_NEXT_CHAPTER', 'A_MATERIAL_SECRET', 'A_BODY_SECRET']) assert.ok(!expBText.includes(m), 'B导出泄露 '+m)
    const openA = JSON.stringify(f.works.exportOpenFormat(A)), openB = JSON.stringify(f.works.exportOpenFormat(B)); for (const m of ['B_SUMMARY_SECRET', 'B_FACT_SECRET', 'B_BODY_SECRET', 'B_MATERIAL_SECRET', 'B_HAND_CORRECTED']) assert.ok(!openA.includes(m), 'A开放导出泄露 '+m); for (const m of ['A_SUMMARY_SECRET', 'A_FACT_SECRET', 'A_BODY_SECRET', 'A_MATERIAL_SECRET', 'A_PARENT_SECRET']) assert.ok(!openB.includes(m), 'B开放导出泄露 '+m); assert.ok(openA.includes('共享意象')); assert.ok(openB.includes('共享意象')); assert.ok(openA.includes('A_FACT_SECRET') && openB.includes('B_FACT_SECRET'))
    // 最终持久化再次重开验证恢复后的B文本，防止只改缓存。
    f.store.close(); f = boot(dir, llm); assert.equal(f.works.getSnapshot(B).chapters[1].paragraphs[0].text, '第1版定稿第一句。第二句更凝练。'); assert.equal(f.works.getSnapshot(A).chapters[0].paragraphs[0].text, 'A_PARENT_SECRET：雨落在旧站台，她叫了我的名字。')
  } finally { try { f.store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) }
})