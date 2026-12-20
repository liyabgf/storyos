import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { ProposalService } from '../../src/domain/proposal-service.ts'

test('B3/C5 部分采用不夹带未选关系：模型为已选对象生成的摘要若提及未选人物/关系类型，只保留不涉及未选项的整句并回执；完整采用与撤销重放仍可预期', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-partial-summary-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const proposals = new ProposalService(works, world)
  try {
    const w = works.createWork({ title: '部分采用摘要边界' }); const plan = proposals.propose(w.workId, { title: '先议后取', items: [
      { kind: 'entity', ref: 'linhe', name: '林禾', entityKind: 'character', summary: '主要人物之一；与退潮照相馆关系亲近，常去。' },
      { kind: 'entity', ref: 'zhoushu', name: '周叔', entityKind: 'character', summary: '被迫变卖照相馆的老人。' },
      { kind: 'entity', ref: 'hall', name: '退潮照相馆', entityKind: 'location', summary: '林禾常去；周叔被迫变卖。' },
      { kind: 'relation', fromRef: 'linhe', toRef: 'hall', type: '常去', semantic: 'association' },
      { kind: 'relation', fromRef: 'zhoushu', toRef: 'hall', type: '被迫变卖', semantic: 'causal', conditions: '欠下修钟债务' }
    ] }); const items = plan.items; const pick = [items.find((i: any) => i.ref === 'linhe').itemId, items.find((i: any) => i.ref === 'hall').itemId]
    const res: any = proposals.apply(plan.proposalId, { itemIds: pick, opId: 'op_partial_clean' }); assert.equal(res.status, 'applied'); assert.equal(res.appliedItems.length, 2); assert.equal(res.remainingProposed, 3); assert.equal(res.sanitized.length, 2, '两个已选对象的模型摘要都提及未选关系/人物')
    const sh: any = res.sanitized.find((x: any) => x.name === '退潮照相馆'); assert.equal(sh.field, 'summary'); assert.equal(sh.after, ''); assert.match(sh.before, /周叔/); const lin: any = res.sanitized.find((x: any) => x.name === '林禾'); assert.equal(lin.after, '主要人物之一；'); assert.ok(!lin.after.includes('常去') && !lin.after.includes('照相馆'))
    const graph = world.getGraph(w.workId, 'overview'); assert.equal(graph.entities.length, 2); assert.equal(graph.relations.length, 0, '未选周叔和两条关系绝不能落地'); const formedLin = graph.entities.find((e: any) => e.name === '林禾'), formedHall = graph.entities.find((e: any) => e.name === '退潮照相馆'); assert.equal(formedLin.summary, '主要人物之一；'); assert.equal(formedHall.summary, ''); assert.ok(!JSON.stringify(graph.entities).includes('被迫变卖') && !JSON.stringify(graph.entities).includes('周叔') && !JSON.stringify(graph.entities).includes('常去'), '正式已选对象不能暗带未选关系/人物')
    // 方案原文保留供作者查看；未选三项仍未应用。
    const pAfter: any = proposals.get(plan.proposalId); assert.equal(pAfter.status, 'partially_applied'); assert.deepEqual(pAfter.items.filter((i: any) => i.status === 'proposed').map((i: any) => i.kind), ['entity', 'relation', 'relation']); assert.match(pAfter.items.find((i: any) => i.ref === 'hall').summary, /周叔被迫变卖/)
    // 撤销部分采用：正式对象移除、方案可重新挑选；再完整采用所有项时未选关系/完整摘要才可落地。
    const undo = works.undoOperation('op_partial_clean'); assert.equal(undo.conflicts.length, 0); assert.equal(world.listEntities(w.workId).length, 0)
    const all: any = proposals.apply(plan.proposalId, { opId: 'op_full_after_undo' }); assert.equal(all.appliedItems.length, 5); assert.equal(all.sanitized.length, 0, '完整采用没有未选项，不需要清洗'); const fullGraph = world.getGraph(w.workId, 'overview'); assert.equal(fullGraph.relations.length, 2); const fullHall: any = fullGraph.entities.find((e: any) => e.name === '退潮照相馆'); assert.equal(fullHall.summary, '林禾常去；周叔被迫变卖。'); assert.equal(world.getGraph(w.workId, 'overview').relations.find((r: any) => r.type === '被迫变卖').semantic, 'causal')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
