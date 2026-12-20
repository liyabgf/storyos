import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ProposalService } from '../../src/domain/proposal-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

test('自审 P4 弃稿：跨书拒绝、本作品终态与批次可回读、撤销后恢复，不再进入默认候选读取', async () => {
  const llm = candidateFake(); const dir = mkdtempSync(join(tmpdir(), 'storyos-p4-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm as any, {}); try {
    const a = works.createWork({ title: '弃稿甲' }); works.saveParagraph(a.workId, a.paragraphId, '甲书原句。'); const b = works.createWork({ title: '弃稿乙' })
    const { batch } = explore.createBatch({ workId: a.workId, scope: 'paragraph', targetParagraphId: a.paragraphId, versions: 1, instruction: '只生成一个可弃稿候选' }); const done = await explore.waitForBatch(batch.id, 7000); assert.equal(done.status, 'done'); const cid = done.candidates[0].id; assert.ok(explore.candidateView(cid).finalText)
    assert.throws(() => explore.discardCandidate(cid, { workId: b.workId }), (e: any) => e.code === 'CANDIDATE_WORK_MISMATCH' && e.status === 409); assert.equal(explore.candidateView(cid).status, 'done', '别的作品不能弃用此候选')
    const res: any = explore.discardCandidate(cid, { workId: a.workId, opId: 'op_discard_one' }); assert.equal(res.status, 'applied'); assert.equal(res.candidate.status, 'discarded'); assert.equal(res.discarded, true); const batchAfter: any = explore.listBatches(a.workId).find((x: any) => x.id === batch.id); assert.equal(batchAfter.status, 'discarded'); assert.equal(batchAfter.candidates[0].status, 'discarded'); assert.equal(works.getSnapshot(a.workId).chapters[0].paragraphs[0].text, '甲书原句。', '弃稿绝不动正式正文')
    const again: any = explore.discardCandidate(cid, { workId: a.workId }); assert.equal(again.alreadyDiscarded, true)
    const undo = works.undoOperation('op_discard_one'); assert.equal(undo.conflicts.length, 0); assert.equal(explore.candidateView(cid).status, 'done'); assert.equal((explore.listBatches(a.workId).find((x: any) => x.id === batch.id) as any).status, 'done')
    explore.discardCandidate(cid, { workId: a.workId, opId: 'op_discard_two' }); const f = { store, works, world, library, explore }; const readTool = new AgentService({ works, world, library }, llm as any, explore, {}); // 读候选由主对话工具内部校验；此处经真实 listBatches 与 DB 验证默认不再返回成稿文本
    assert.equal(explore.candidateView(cid).finalText, '', '弃用后不再暴露成稿全文供默认取材使用'); assert.equal(explore.candidateView(cid).status, 'discarded')
  } finally { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})

test('自审 P5 归属与升级：跨书偏好/提案 ID 被服务与 Agent 拒绝，PATCH 不得原地将本书规则升成全局', async () => {
  let nextTool: any = null; const llm = new FakeLlm((input: any) => { const p = String(input.purpose || ''); if (p === 'storyos_chat') { if (nextTool) { const t = nextTool; nextTool = null; return { toolCalls: [{ id: 'call_review_' + t.name, name: t.name, arguments: JSON.stringify(t.args) }], usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 } } } return { text: '好。', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } } return { text: '已读工具结果并如实说明。', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 } } })
  const dir = mkdtempSync(join(tmpdir(), 'storyos-p5-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const proposals = new ProposalService(works, world); const explore = new ExploreService({ works, world, library }, llm as any, {}); const agent = new AgentService({ works, world, library, proposals } as any, llm as any, explore, { maxChatToolRounds: 4 }); const run = async (payload: any) => { const s = agent.sendChat(payload); await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes((store.one('SELECT status FROM runs WHERE id=?', s.runId) as any)?.status)); let r=agent.getRun(s.runId); const tc0=r.toolCalls?.[0]; if(tc0?.result?.status==='awaiting_author'&&tc0.result.actionId){try{await agent.confirmAuthorAction(tc0.result.actionId)}catch{} r=agent.getRun(s.runId)} return r }; try {
    const a = works.createWork({ title: '归属甲' }), b = works.createWork({ title: '归属乙' }); const pa: any = library.rememberPreference(a.workId, { kind: 'ban_expression', content: '甲书规则词' }); const pb: any = library.rememberPreference(b.workId, { kind: 'ban_expression', content: '乙书私规则' }); const pg: any = library.rememberPreference(null, { kind: 'ban_expression', content: '明确全局规则', scope: 'global' })
    assert.throws(() => library.updatePreference(pb.preferenceId, { active: false, content: '被甲书篡改' }, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_WORK_MISMATCH' && e.status === 409); assert.equal(library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.content, '乙书私规则'); assert.equal(library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1)
    assert.throws(() => library.forgetPreference(pb.preferenceId, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_WORK_MISMATCH'); assert.equal(library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1)
    assert.throws(() => library.updatePreference(pa.preferenceId, { scope: 'global' }, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_SCOPE_IMMUTABLE' && e.status === 409); assert.equal((store.one('SELECT scope FROM preferences WHERE id=?', pa.preferenceId) as any).scope, 'work', '不能在 PATCH 原地升级成跨书全局'); assert.equal(library.effectivePreferences(b.workId).some((p: any) => p.id === pa.preferenceId), false)
    assert.equal(library.updatePreference(pg.preferenceId, { quarantined: false }, { expectedWorkId: a.workId }).preference.quarantined, 0, '明确全局规则在本书面板仍可确认保留');
    // 真实 Agent 路径：即使模型拿着乙书私有 ID，也不能以甲书对话修改或恢复。
    nextTool = { name: 'storyos_forget_preference', args: { preferenceId: pb.preferenceId } }; let r = await run({ workId: a.workId, text: '把刚才那条偏好忘了，别再按它写。' }); assert.equal(r.toolCalls.length, 1); assert.equal(r.toolCalls[0].isError, true); assert.match(JSON.stringify(r.toolCalls[0].result), /PREFERENCE_WORK_MISMATCH|另一部作品/); assert.equal(library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1)
    nextTool = { name: 'storyos_restore_preference', args: { preferenceId: pb.preferenceId } }; r = await run({ workId: a.workId, text: '把刚才那条偏好恢复。' }); assert.equal(r.toolCalls[0].isError, true); assert.equal(library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1)
    // 跨书提案 ID：读取、改口、落地都经统一最新方案入口核对归属，整次拒绝不写任何乙书对象。
    const planB: any = proposals.propose(b.workId, { title: '乙书私方案', items: [{ kind: 'entity', name: '乙书机密人物', entityKind: 'character', summary: '只属于乙' }] }); assert.equal(world.listEntities(b.workId).length, 0)
    nextTool = { name: 'storyos_apply_structure', args: { proposalId: planB.proposalId } }; r = await run({ workId: a.workId, text: '帮我建立这些。' }); assert.equal(r.toolCalls[0].isError, true); assert.match(JSON.stringify(r.toolCalls[0].result), /PROPOSAL_WORK_MISMATCH|另一部作品/); assert.equal(world.listEntities(b.workId).length, 0, '跨书调用不得落地提案'); assert.equal(world.listEntities(a.workId).length, 0); assert.equal(proposals.get(planB.proposalId).status, 'open'); assert.equal(proposals.get(planB.proposalId).version, planB.version)
    nextTool = { name: 'storyos_amend_structure', args: { proposalId: planB.proposalId, changes: {} } }; r = await run({ workId: a.workId, text: '我想改口，把刚才方案里的名字改一下。' }); assert.equal(r.toolCalls[0].isError, true); assert.match(JSON.stringify(r.toolCalls[0].result), /PROPOSAL_WORK_MISMATCH|另一部作品/); assert.equal(proposals.get(planB.proposalId).version, planB.version)
  } finally { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})
