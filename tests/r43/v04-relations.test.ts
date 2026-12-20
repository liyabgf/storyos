import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'
import { relationKind, relationVisual } from '../../src/client/relation-view.ts'

test('V04 关系两端创建、交换、无向、单项编辑、清空、重开、撤销、删除与旧格式一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r431-v04-'))
  let store = new StoryStore({ dataDir: dir }); let world = new WorldService(new WorkService(store))
  try {
    const work = new WorkService(store).createWork({ title: '合成旅店' }); const wid = work.workId
    const a = world.createEntity(wid, { kind: 'character', name: '甲' }); const b = world.createEntity(wid, { kind: 'character', name: '乙' }); const h = world.createEntity(wid, { kind: 'location', name: '旅店' })
    // 从人和从地点两端分别创建同一方向，不互换语义
    const rGuest = world.createRelation(wid, { fromId: a.entityId, toId: h.entityId, type: '住进', directed: true, data: { conditions: '天黑', cost: '一元', inactiveReason: '客满', consequences: '留宿' } })
    const rPlace = world.createRelation(wid, { fromId: h.entityId, toId: b.entityId, type: '接待', directed: true, data: { condition: '下雨', inactive_reason: '打烊', consequences: '留宿' } })
    const fromPlace = world.listRelations(wid).find((r: any) => r.id === rPlace.relationId)
    assert.equal(fromPlace.fromId, h.entityId); assert.equal(fromPlace.toId, b.entityId, '从地点出发仍是该方向，不自动反转')
    assert.equal(fromPlace.data.conditions, '下雨', '旧 condition 统一为 conditions'); assert.equal(fromPlace.data.inactiveReason, '打烊', '旧 inactive_reason 统一为 inactiveReason')

    // 删除一条只影响它自己；不重建其他对象
    const beforeIds = world.listRelations(wid).map((r: any) => r.id)
    const del = world.deleteRelation(wid, rPlace.relationId)
    assert.deepEqual(world.listRelations(wid).map((r: any) => r.id), [rGuest.relationId])
    assert.equal(world.listEntities(wid).length, 3); assert.deepEqual(world.listEntities(wid).map((e: any) => e.id).sort(), [a.entityId, b.entityId, h.entityId].sort())
    const undoDel = world.works.undoOperation(del.opId, { id: 'undo_del_rel_v04' })
    assert.equal(undoDel.conflicts.length, 0); assert.deepEqual(world.listRelations(wid).map((r: any) => r.id).sort(), beforeIds.slice().sort(), '撤回删除恢复同一关系 ID')
    assert.equal(world.listRelations(wid).find((r: any) => r.id === rGuest.relationId).data.conditions, '天黑')

    // 交换端点（仍同一条关系 ID），改无向；图/读工具一致
    const swap = world.updateRelation(wid, rGuest.relationId, { fromId: h.entityId, toId: a.entityId, type: '收留', label: '主客', directed: false, semantic: 'association' })
    let rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId)
    assert.equal(rel.fromId, h.entityId); assert.equal(rel.toId, a.entityId); assert.equal(rel.type, '收留'); assert.equal(rel.label, '主客'); assert.equal(rel.directed, 0); assert.equal(relationKind(rel), 'undirected'); assert.equal(relationVisual(rel).arrow, false)
    const graph = world.getGraph(wid, 'overview'); assert.equal(graph.relations.find((r: any) => r.id === rel.id).fromId, h.entityId)
    assert.equal(world.getGraph(wid, 'characters').relations.some((r: any) => r.id === rel.id), false, '无向关系跨地点与人物视图不凭箭头硬造方向')
    // 交换/无向可撤销，回原方向原语义
    const undoSwap = world.works.undoOperation(swap.opId, { id: 'undo_swap_v04' }); assert.equal(undoSwap.conflicts.length, 0)
    rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId); assert.equal(rel.fromId, a.entityId); assert.equal(rel.toId, h.entityId); assert.equal(rel.directed, 1)

    // 编辑单项：只改成本，条件/阻因/后果保持；再清空四项（编辑表单发 data:{}）
    const editCost = world.updateRelation(wid, rGuest.relationId, { data: { cost: '两枚硬币' } })
    rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId)
    assert.equal(rel.data.cost, '两枚硬币'); assert.equal(rel.data.conditions, '天黑'); assert.equal(rel.data.inactiveReason, '客满'); assert.equal(rel.data.consequences, '留宿')
    world.works.undoOperation(editCost.opId, { id: 'undo_cost_v04' })
    const clear = world.updateRelation(wid, rGuest.relationId, { fromId: a.entityId, toId: h.entityId, type: '住进', label: '', directed: true, semantic: 'causal', data: {} })
    rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId)
    assert.deepEqual(rel.data, {}, '四项全清后不应有旧字段残留')
    assert.equal(rel.semantic, 'causal'); assert.equal(rel.directed, 1); assert.equal(relationKind(rel), 'causal')

    // 重开同库保持清空；撤销可完整还原
    store.close(); store = new StoryStore({ dataDir: dir }); world = new WorldService(new WorkService(store))
    rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId)
    assert.deepEqual(rel.data, {}); assert.equal(world.listRelations(wid).length, 2); assert.equal(world.listEntities(wid).length, 3)
    // 清空后的推演/因果输入不得再受旧阻断：causal 且 directed，无未满足条件
    const traceTool = buildReadTools({ works: world.works, world, library: new LibraryService(world.works) } as any, wid, { role: 'lead' }).find((t: any) => t.name === 'storyos_trace_causal_chain')!
    const traced = await traceTool.handler({ effectName: '旅店' })
    // 方向为甲→旅店，查询旅店应有甲这个上游，且其条件/成本/阻断为空，不是 conditional/blocked
    const chain = traced.trace.upstreamChains.find((c: any) => c.steps.some((s: any) => s.relationId === rel.id))
    assert.ok(chain); const step = chain.steps.find((s: any) => s.relationId === rel.id); assert.equal(step.conditions, null); assert.equal(step.cost, null); assert.equal(step.inactiveReason, null); assert.equal(step.timeStatus, 'active'); assert.equal(traced.trace.excludedEdges.some((x: any) => x.relationId === rel.id), false)
    const undoClear = world.works.undoOperation(clear.opId, { id: 'undo_clear_v04' }); assert.equal(undoClear.conflicts.length, 0)
    rel = world.listRelations(wid).find((r: any) => r.id === rGuest.relationId)
    assert.equal(rel.semantic, 'association'); assert.equal(rel.data.conditions, '天黑'); assert.equal(rel.data.cost, '一元'); assert.equal(rel.data.inactiveReason, '客满'); assert.equal(rel.data.consequences, '留宿')
    // 全链 ids 未重建
    assert.deepEqual(world.listRelations(wid).map((r: any) => r.id).sort(), beforeIds.slice().sort())
  } finally { try { store.close() } catch {} ; rmSync(dir, { recursive: true, force: true }) }
})
