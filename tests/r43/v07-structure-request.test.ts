import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'
import { send, scriptedTool } from './harness.ts'

async function settle(h: any, r: any) {
  const tc = r.run.toolCalls?.[0]
  const res = tc?.result
  if (res && res.status === 'awaiting_author' && res.actionId) {
    await h.agent.confirmAuthorAction(res.actionId)
    return { ...r, run: h.agent.getRun(r.runId) }
  }
  return r
}

const structureItems = [
  { kind: 'entity', entityKind: 'character', ref: 'photog', name: '摄影学徒', summary: '总把相机举得很高。' },
  { kind: 'entity', entityKind: 'character', ref: 'back', name: '后座人', summary: '话很少。', unresolved: ['后座人究竟在等什么尚未决定'] },
  { kind: 'entity', entityKind: 'character', ref: 'keeper', name: '旅店老板', summary: '认得旧相机。' },
  { kind: 'entity', entityKind: 'location', ref: 'inn', name: '梧桐旅店', summary: '雨夜才开门。' },
  { kind: 'relation', fromRef: 'photog', toRef: 'inn', type: '暂住', label: '先住后付', semantic: 'association', directed: true, conditions: '雨夜', cost: '教老板用新相机', inactiveReason: '未谈妥房钱', consequences: '得到阁楼床位' },
  { kind: 'relation', fromRef: 'back', toRef: 'inn', type: '受雇', semantic: 'association', directed: true },
  { kind: 'outline', ref: 'act1', title: '第一幕 雨夜寄宿', content: '相机学徒敲开旅店门。', nodeType: 'chapter' },
  { kind: 'outline', ref: 'act2', title: '第二幕 底片显影', content: '旧底片里出现后座人的背影。', nodeType: 'chapter' },
  { kind: 'outline', ref: 'act3', title: '第三幕 后座空着', content: '座位空着，动机不写死。', nodeType: 'chapter', unresolved: ['后座人究竟在等什么尚未决定'] },
]

test('V07 散稿/讨论到落地：三人地点两关系三幕、未知动机保留；回读、后改保护、改口只动指定项、重复请求幂等', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成结构从讨论落地' }); h.works.saveParagraph(w.workId, w.paragraphId, '散稿开头：雨敲着照相馆的铁皮屋顶。'); const conv = h.agent.createConversation({ workId: w.workId }).id
    const authorAsk = '就按刚才讨论的，把三个人、旅店、两条关系和三幕结构先搭出来；后座人到底在等什么别替我定，正文一个字都别写。'; const cid = 'structure_build_v07'
    let run = await send(h.agent, { workId: w.workId, conversationId: conv, text: authorAsk, clientMessageId: cid }, [scriptedTool('build_structure', { title: '雨夜相机框架', items: structureItems }), { text: '框架已落地，可逐项读回或按组撤回。' }])
    run = await settle(h, run)
    const tc = run.run.toolCalls[0]; assert.equal(tc.isError, false, JSON.stringify(tc.result)); assert.equal(tc.result.applied, true); assert.ok(tc.result.opId); assert.equal(tc.result.proposal.status, 'applied'); assert.equal(tc.result.proposal.items.length, 9); assert.equal(tc.result.readback.entities.length, 4, '三人+地点读回'); assert.equal(tc.result.readback.relations.length, 2); assert.equal(tc.result.readback.outline.length, 3)
    const entities = h.world.listEntities(w.workId); assert.equal(entities.filter((e: any) => e.kind === 'character').length, 3); assert.equal(entities.filter((e: any) => e.kind === 'location').length, 1); assert.equal(entities.filter((e: any) => e.kind === 'outline').length, 3); assert.ok(entities.some((e: any) => e.name === '后座人')); const acts = entities.filter((e: any) => e.kind === 'outline').sort((a: any, b: any) => a.data.order - b.data.order); assert.deepEqual(acts.map((e: any) => e.name), ['第一幕 雨夜寄宿', '第二幕 底片显影', '第三幕 后座空着']); assert.ok(acts[2].data.unresolved.includes('后座人究竟在等什么尚未决定'), '未知动机原样保留为未决'); assert.ok(entities.find((e: any) => e.name === '后座人').data.unresolved.includes('后座人究竟在等什么尚未决定'))
    const relations = h.world.listRelations(w.workId); assert.equal(relations.length, 2); const stay = relations.find((r: any) => r.type === '暂住'); assert.equal(stay.label, '先住后付'); assert.equal(stay.data.conditions, '雨夜'); assert.equal(stay.data.cost, '教老板用新相机'); assert.equal(stay.data.inactiveReason, '未谈妥房钱'); assert.equal(stay.data.consequences, '得到阁楼床位'); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '散稿开头：雨敲着照相馆的铁皮屋顶。', '建立结构未写正文')
    const propRow = h.agent.proposals.get(tc.result.proposal.proposalId); assert.ok(propRow.version >= 1); assert.equal(propRow.items.every((i: any) => i.status === 'applied'), true)
    // 同一自然语言请求重复投递（同一 clientMessageId）不重建第二套对象/不重复收费
    const llmCount = h.mainLlm.calls.length; const dup = h.agent.sendChat({ workId: w.workId, conversationId: conv, text: authorAsk, clientMessageId: cid }); assert.equal(dup.deduped, true); assert.equal(dup.runId, run.runId); assert.equal(h.mainLlm.calls.length, llmCount); assert.equal(h.world.listEntities(w.workId).length, 7); assert.equal(h.world.listRelations(w.workId).length, 2)
    // 回读已落地结构后再手工改名，随后撤销整组建图：后改名字受保护，不被旧撤销覆盖
    const back = entities.find((e: any) => e.name === '后座人'); const renamed = h.world.renameEntity(w.workId, back.id, '后座的客人'); assert.equal(renamed.entity.name, '后座的客人')
    let undo = await send(h.agent, { workId: w.workId, conversationId: conv, text: '把刚才整组建图撤销，但我自己改的人名别动。' }, [scriptedTool('undo_operation', { groupId: run.runId }), { text: '按组处理结果如上，你手改的名字保留。' }])
    undo = await settle(h, undo)
    const ures = undo.run.toolCalls[0]?.result; assert.equal(undo.run.toolCalls[0]?.isError, false, JSON.stringify(ures)); assert.ok(ures.conflicts.some((c: any) => c.entityId === back.id || c.tableId === back.id || c.reason?.includes('后座') || JSON.stringify(c).includes(back.id)), '后改对象列冲突保护'); assert.equal(h.world.requireEntity(w.workId, back.id).name, '后座的客人', '手工改名未被旧组撤销覆盖'); assert.ok(!h.world.listEntities(w.workId).some((e: any) => e.name === '摄影学徒'), '其他未后改的组内对象被撤销')
    // 先讨论后建图的暂存方案：改口仅改指定项，其余稳定 itemId 与内容不动；未落地不写世界
    const w2 = h.works.createWork({ title: '合成先讨论后建图' }); h.works.saveParagraph(w2.workId, w2.paragraphId, '对话起点。'); const c2 = h.agent.createConversation({ workId: w2.workId }).id; const ask2 = '先只是想想：给我暂存一版三个人和一条关系，别落地。'
    let proposedRun = await send(h.agent, { workId: w2.workId, conversationId: c2, text: ask2, clientMessageId: 'proposal_once_v07' }, [scriptedTool('build_structure', { title: '暂存草案', items: structureItems.slice(0, 5), apply: false }), { text: '只是暂存方案，还可以改。' }])
    proposedRun = await settle(h, proposedRun)
    const pr = proposedRun.run.toolCalls[0]?.result; assert.equal(pr.applied, false); assert.equal(pr.status, 'open'); assert.equal(h.world.listEntities(w2.workId).length, 0, '讨论草案未确认不写正式世界'); assert.equal(h.world.listRelations(w2.workId).length, 0)
    const items = pr.items; const idFirst = items[0].itemId, idThird = items[1].itemId, idRel = items[4].itemId; assert.ok(idFirst && idThird && idRel)
    let amendRun = await send(h.agent, { workId: w2.workId, conversationId: c2, text: '只把摄影学徒的简介改成“其实怕黑”，其余暂存项都先保留；再把“后座人”那个名字改成“戴帽客人”。' }, [scriptedTool('amend_structure', { proposalId: pr.proposalId, expectedVersion: pr.version, changes: { [idFirst]: { summary: '其实怕黑，才总把相机举高挡脸。' }, [idThird]: { name: '戴帽客人' } }, note: '只改两处人物设定' }), { text: '只改了指定两项，其他保留。' }])
    amendRun = await settle(h, amendRun)
    const ar = amendRun.run.toolCalls[0]?.result; assert.equal(amendRun.run.toolCalls[0]?.isError, false, JSON.stringify(ar)); assert.equal(ar.version, pr.version + 1); assert.equal(ar.items.length, items.length, '改口没有增删其他项'); const changedItem = ar.items.find((i: any) => i.itemId === idFirst); const relAfter = ar.items.find((i: any) => i.itemId === idRel); assert.match(changedItem.summary, /其实怕黑/); assert.equal(changedItem.status, 'proposed'); const relBefore = items.find((i: any) => i.itemId === idRel); for (const k of ['type','fromRef','toRef','conditions','cost','inactiveReason','consequences','label']) assert.deepEqual(relAfter[k], relBefore[k], '未点名关系字段不变：' + k); assert.equal(relAfter.itemId, relBefore.itemId); assert.equal(ar.items.find((i: any) => i.itemId === idThird).name, '戴帽客人'); assert.equal(h.world.listEntities(w2.workId).length, 0, '改口只改暂存，不写正式'); assert.equal(h.store.all('SELECT id FROM proposals WHERE work_id=?', w2.workId).length, 1)
    // 同 ID 但载荷不同必须拒绝，不能把新改口伪装为旧回执
    const logLen = h.mainLlm.calls.length; const versionsBefore = h.agent.proposals.get(pr.proposalId).version; assert.throws(() => h.agent.sendChat({ workId: w2.workId, conversationId: c2, text: '换一个不同请求却复用旧消息编号。', clientMessageId: amendRun.userMessageId }), (e: any) => e.code === 'MESSAGE_ID_CONFLICT'); assert.equal(h.mainLlm.calls.length, logLen); assert.equal(h.agent.proposals.get(pr.proposalId).version, versionsBefore)
  } finally { h.close() }
})
