import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStoryOSServices } from '../../src/host/runtime.ts'
import { GraphViewService } from '../../src/host/graph-views.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-graph-'))
  const llm: any = new FakeLlm(async () => ({ text: 'noop' }))
  const rt: any = createStoryOSServices({ dataDir: dir, llm, version: 'r49-graph-test', config: { r45Standalone: true, autoSync: false } })
  return { dir, rt, cleanup: () => { try { rt.cleanup() } catch {} try { rmSync(dir, { recursive: true, force: true }) } catch {} } }
}

test('R49 画布编排：只改可撤回视图，预览/保留/微调/撤销/恢复初始布局都不改正文、事实与许可', () => {
  const { rt, cleanup } = fresh()
  try {
    const { works, world, store } = rt
    const w = works.createWork({ title: '雾港合成图谱测试' }); const wid = w.workId
    const linche = world.createEntity(wid, { kind: 'character', name: '林澈', summary: '妹妹' }).entity
    const zhongjiang = world.createEntity(wid, { kind: 'character', name: '钟匠', summary: '修表人' }).entity
    const linan = world.createEntity(wid, { kind: 'character', name: '林安', summary: '哥哥' }).entity
    const clock = world.createEntity(wid, { kind: 'item', name: '逆时钟表', summary: '倒走' }).entity
    world.createRelation(wid, { fromId: zhongjiang.id, toId: linche.id, type: '认识', label: '旧识', directed: true })
    const beforeSnap = JSON.stringify(works.getSnapshot(wid))
    const beforeClaims = JSON.stringify(world.listClaims(wid, { includeInactive: true }))
    const beforeRels = JSON.stringify(world.listRelations(wid))
    const views = new GraphViewService(store, works, world)

    const preview = views.create(wid, { view: 'relations', instruction: '把林澈放在中间，钟匠和他一组', summary: '林澈居中，钟匠与林澈同组', changes: {
      positions: [{ name: '林澈', x: 0, y: 0, emphasis: true }, { entityId: zhongjiang.id, x: -220, y: -80 }],
      order: ['钟匠', '林安', '林澈', '逆时钟表'],
      focus: ['林澈'], groups: [{ label: '旧识', entities: ['钟匠', '林澈'] }], hidden: ['逆时钟表'],
    } })
    assert.equal(preview.status, 'preview')
    const g0 = world.getGraph(wid, 'relations')
    assert.deepEqual(Object.keys(g0.positions), [])
    assert.deepEqual(g0.layout.hidden, [])
    // 未应用的预览只存在提案里，不改变画布显示
    assert.equal(views.list(wid, { view: 'relations' }).filter((v: any) => v.status === 'preview').length, 1)

    const applied = views.apply(wid, preview.proposalId)
    assert.equal(applied.proposal.status, 'applied')
    const g1 = world.getGraph(wid, 'relations')
    assert.deepEqual(g1.positions[linche.id], { x: 0, y: 0 })
    assert.deepEqual(g1.positions[zhongjiang.id], { x: -220, y: -80 })
    assert.deepEqual(g1.layout.order, [zhongjiang.id, linan.id, linche.id, clock.id])
    assert.deepEqual(g1.layout.focus, [linche.id])
    assert.deepEqual(g1.layout.groups, [{ label: '旧识', entityIds: [zhongjiang.id, linche.id] }])
    assert.deepEqual(g1.layout.hidden, [clock.id])
    assert.deepEqual(g1.layout.emphasis, [linche.id])
    // 拖动微调覆盖编排坐标，线与关系数据不变
    world.setGraphPosition(wid, 'relations', zhongjiang.id, 66, 88)
    assert.deepEqual(world.getGraph(wid, 'relations').positions[zhongjiang.id], { x: 66, y: 88 })
    // 重新 apply 已应用提案被拒；预览可取消
    assert.throws(() => views.apply(wid, preview.proposalId), /已经保留|已保留|已取消|已撤销/)
    const p2 = views.create(wid, { view: 'relations', summary: '临时隐藏林安', changes: { hidden: ['林安'] } })
    assert.equal(views.cancel(wid, p2.proposalId).cancelled, true)
    assert.equal(world.getGraph(wid, 'relations').layout.hidden.includes(linan.id), false)
    // 撤销恢复应用前状态
    const undone = views.undo(wid, { view: 'relations' })
    assert.equal(undone.undone?.proposalId, preview.proposalId)
    const g2 = world.getGraph(wid, 'relations')
    assert.deepEqual(g2.layout.order, null)
    assert.deepEqual(g2.layout.hidden, [])
    assert.deepEqual(g2.layout.groups, null)
    assert.equal(views.list(wid).find((v: any) => v.proposalId === preview.proposalId)?.status, 'undone')
    // 恢复初始布局清除手排位置与叠加层
    world.setGraphPosition(wid, 'relations', linche.id, 12, 34)
    const restored = views.restoreInitial(wid, 'relations')
    assert.equal(restored.restored, true)
    assert.ok(restored.clearedManualPositions >= 1)
    const g3 = world.getGraph(wid, 'relations')
    assert.deepEqual(g3.positions, {})
    assert.deepEqual(g3.layout.positions, {})
    assert.equal(JSON.stringify(works.getSnapshot(wid)), beforeSnap)
    assert.equal(JSON.stringify(world.listClaims(wid, { includeInactive: true })), beforeClaims)
    assert.equal(JSON.stringify(world.listRelations(wid)), beforeRels)
  } finally { cleanup() }
})

test('R49 画布编排：拒绝视图外的对象、空变化与重复应用；不存在的对象不能经视图创建', () => {
  const { rt, cleanup } = fresh()
  try {
    const { works, world, store } = rt
    const w = works.createWork({ title: '合成图谱边界' }); const wid = w.workId
    world.createEntity(wid, { kind: 'character', name: '林安' })
    const world2 = world.createEntity(wid, { kind: 'world_rule', name: '潮汐规则' }).entity
    const views = new GraphViewService(store, works, world)
    assert.throws(() => views.create(wid, { view: 'characters', changes: { focus: ['潮汐规则'] } }), /不在当前画布视图/)
    assert.throws(() => views.create(wid, { view: 'characters', changes: { positions: [{ name: '不存在的人', x: 1, y: 2 }] } }), /不在当前画布视图/)
    assert.throws(() => views.create(wid, { view: 'characters', changes: { positions: [] } }), /没有产生任何视图变化/)
    assert.throws(() => views.create(wid, { view: 'no-such-view', changes: { hidden: ['林安'] } }), /未知画布视图/)
    const p = views.create(wid, { view: 'characters', changes: { positions: [{ name: '林安', x: 10, y: 20 }] } })
    // 预览微调：应用时带作者手动坐标
    const applied = views.apply(wid, p.proposalId, { positions: [{ entityId: world.listEntities(wid, 'character')[0].id, x: 99, y: -42 }] })
    assert.deepEqual(world.getGraph(wid, 'characters').positions[world.listEntities(wid, 'character')[0].id], { x: 99, y: -42 })
    assert.equal(applied.proposal.status, 'applied')
    assert.equal(world.listEntities(wid).length, 2)
    assert.equal(world2.kind, 'world_rule')
  } finally { cleanup() }
})
