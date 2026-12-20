import test from 'node:test'
import assert from 'node:assert/strict'
import { makeHarness, scriptedTool, send, firstPara } from './harness.ts'

const denyUndo = ({ action, authorText }: any) => action === 'undo' && /不要撤销|别撤销/.test(authorText)
  ? { decision: 'deny', action: 'undo', reason: '作者明确禁止撤销，只是在询问影响。' }
  : { decision: 'allow', action, reason: '作者明确委托本次动作。' }

test('V00-新期望：只取末句且同时误传 full=true 时不得返回全文或草稿', async () => {
  const h = makeHarness({ policy: ({ action }: any) => ({ decision: 'allow', action, reason: '允许取指定末句' }) })
  try {
    const a = h.works.createWork({ title: '合成候选' })
    h.works.saveParagraph(a.workId, a.paragraphId, '原稿保持不动。')
    const { batch } = h.explore.createBatch({ workId: a.workId, scope: 'paragraph', targetParagraphId: a.paragraphId, versions: 1, instruction: '独立写一版' })
    const done = await h.explore.waitForBatch(batch.id, 5000)
    const candidate = done.candidates[0]
    const ask = '只读这一版的最后一句，不要读其余内容。'
    const r = await send(h.agent, { workId: a.workId, conversationId: h.agent.createConversation({ workId: a.workId }).id, text: ask }, [scriptedTool('read_candidate', { idx: 1, part: 'last-sentence', full: true })])
    const result = r.run.toolCalls[0]?.result
    assert.equal(r.run.toolCalls[0]?.isError, false)
    assert.ok(result?.excerpt)
    assert.equal(result?.finalText, undefined, '冲突的全文参数不得突破片段范围')
    assert.equal(result?.draft, undefined)
    assert.equal(result?.plan, undefined)
    assert.ok(!JSON.stringify(result).includes('试写提纲'))
  } finally { h.close() }
})

test('V00-新期望：关系清空四项可选字段后旧条件不再残留', () => {
  const h = makeHarness()
  try {
    const z = h.works.createWork({ title: '合成关系' })
    const from = h.world.createEntity(z.workId, { kind: 'character', name: '甲' }).entityId
    const to = h.world.createEntity(z.workId, { kind: 'location', name: '旅店' }).entityId
    const rel = h.world.createRelation(z.workId, { fromId: from, toId: to, type: '住在', data: { conditions: '天黑', cost: '一枚硬币', inactiveReason: '未入住', consequences: '留宿' } })
    h.world.updateRelation(z.workId, rel.relationId, { fromId: from, toId: to, type: '住在', label: '', directed: true, semantic: 'association', data: {} })
    const cleared = h.world.listRelations(z.workId).find((r: any) => r.id === rel.relationId)
    assert.deepEqual(cleared.data, {}, '清空条件、成本、阻因、后果不得被旧的合并逻辑复活')
    h.works.undoOperation((h.store.one("SELECT id FROM operations WHERE type='update_relation' ORDER BY seq DESC LIMIT 1") as any).id)
    const restored = h.world.listRelations(z.workId).find((r: any) => r.id === rel.relationId)
    assert.equal(restored.data.conditions, '天黑')
    assert.equal(restored.data.cost, '一枚硬币')
  } finally { h.close() }
})
