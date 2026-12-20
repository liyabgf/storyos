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
import { FakeLlm, waitUntil } from '../helpers/fake-llm.ts'

test('改草图按稳定项处理指代，未选择的人物与关系不变，过期版本不能覆盖',async()=>{
  const R5 = '把第二个人改成手艺人，撤回第四条，其余保留。'
  let next: any = null
  const llm = new FakeLlm((input: any) => { if (String(input.purpose || '') === 'storyos_chat' && next) { const a = next; next = null; return { toolCalls: [{ id: 'call_amend_keep', name: 'storyos_amend_structure', arguments: JSON.stringify(a) }], usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 } } } return { text: '已按作者明确范围核对。', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } })
  const dir = mkdtempSync(join(tmpdir(), 'storyos-b3-retention-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm as any, {}); const agent = new AgentService({ works, world, library }, llm as any, explore, {})
  try {
    const w = works.createWork({ title: 'B3 改口保留合成' }); const plan: any = agent.proposals.propose(w.workId, { title: '完整方案', items: [{ kind: 'entity', ref: 'linhe', name: '林禾', entityKind: 'character', summary: '人物。其余设定未定。' }, { kind: 'entity', ref: 'zhoushu', name: '周叔', entityKind: 'character', summary: '人物。其余设定未定。' }, { kind: 'entity', ref: 'gallery', name: '退潮照相馆', entityKind: 'location', summary: '地点。其余设定未定。' }, { kind: 'relation', fromRef: 'linhe', toRef: 'gallery', type: '常去', semantic: 'association' }, { kind: 'relation', fromRef: 'zhoushu', toRef: 'gallery', type: '被迫变卖', semantic: 'causal', conditions: '欠下修钟债务' }] })
    const by = (n: number) => plan.items[n - 1].itemId; const before5 = plan.items[4]; assert.equal(before5.status, 'proposed'); assert.equal(before5.source.kind, 'discussion')

    next = { proposalId: plan.proposalId, expectedVersion: 1, changes: { [by(2)]: { summary: '曾替人修钟、沉默寡言的手艺人' } }, removeItemIds: [by(4)] }
    const s = agent.sendChat({ workId: w.workId, text: R5 }); await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes((store.one('SELECT status FROM runs WHERE id=?', s.runId) as any)?.status)); const r = agent.getRun(s.runId); assert.equal(r.status, 'done'); const tc = r.toolCalls[0]; assert.equal(tc.name, 'storyos_amend_structure'); assert.equal(tc.isError, false, JSON.stringify(tc.result)); assert.throws(()=>agent.proposals.amend(plan.proposalId,{expectedVersion:1,removeItemIds:[by(5)]}),/更新/)
    const after: any = agent.proposals.get(plan.proposalId); const p2 = after.items.find((x: any) => x.itemId === by(2)), p4 = after.items.find((x: any) => x.itemId === by(4)), p5 = after.items.find((x: any) => x.itemId === by(5)); assert.equal(after.version, 2); assert.equal(p2.status, 'proposed'); assert.equal(p2.summary, '曾替人修钟、沉默寡言的手艺人'); assert.equal(p2.source.kind, 'author_revision'); assert.equal(p4.status, 'withdrawn'); assert.equal(p5.status, 'proposed', '明确要保留的因果项不能被模型带走'); assert.equal(p5.summary ?? p5.type, '被迫变卖'); assert.equal(p5.type, '被迫变卖'); assert.match(JSON.stringify(p5), /欠下修钟债务/, '条件的原始设定信息仍保留在方案项内'); assert.equal(p5.source.kind, 'discussion'); assert.equal(p5.source.authorMessageId, before5.source.authorMessageId, '被保护项仍指向原讨论来源，未记作作者修订'); assert.equal(after.status, 'open'); assert.equal(world.listEntities(w.workId).length, 0)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
