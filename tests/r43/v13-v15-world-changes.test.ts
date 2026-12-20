import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'

test('V13 净变化压缩、撤销、A→B→A、纯位置零模型调用、删除前邻接与继续写作', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成净变化' }); const wid = w.workId
    h.works.saveParagraph(wid, w.paragraphId, '灯周五亮，甲值班。')
    const hero = h.world.createEntity(wid, { kind: 'character', name: '甲' }); const place = h.world.createEntity(wid, { kind: 'location', name: '旅店' }); const lamp = h.world.createEntity(wid, { kind: 'event', name: '亮灯', data: { day: '周五' } }); const p1 = h.works.addParagraph(wid, w.chapterId, { text: '原初正文。' })
    const roster = h.world.createRelation(wid, { fromId: hero.entityId, toId: place.entityId, type: '值班', data: { thursday: '甲', friday: '甲' } }); const assoc = h.world.createRelation(wid, { fromId: place.entityId, toId: lamp.entityId, type: '关联', semantic: 'association' })
    const base = h.store.one('SELECT MAX(seq) AS n FROM operations WHERE work_id=?', wid)!.n as number
    // 纯视图：移动、缩放坐标、搜索、折叠全部不是故事操作，不调用模型
    h.world.setGraphPosition(wid, 'overview', lamp.entityId, 120, 88); h.world.setGraphPosition(wid, 'overview', lamp.entityId, 44, 12); h.works.search(wid, '亮灯'); h.world.getGraph(wid, 'overview')
    assert.equal((await h.r43.changes.inferCombinedChanges(wid, { sinceSeq: base })).hasChanges, false); assert.equal(h.llm.calls.length, 0)
    // 回到原值 A→B→A 和无净变化
    h.world.updateEntity(wid, lamp.entityId, { name: '灯亮' }); h.world.updateEntity(wid, lamp.entityId, { name: '亮灯' })
    let net = h.r43.changes.netChanges(wid, { sinceSeq: base }); assert.equal(net.hasChanges, false, '名称 A→B→A 不成为净变化'); assert.equal(net.changes.length, 0)
    const noChange = await h.r43.changes.inferCombinedChanges(wid, { sinceSeq: base }); assert.equal(noChange.status, 'no_change'); assert.equal(noChange.modelCalls, 0); assert.equal(h.llm.calls.length, 0); assert.match(noChange.summary, /改回|相抵|没有形成净/)
    // 三项语义修改，撤销其中一项：只剩净两项，A→B→C 只呈现 A→C
    const m1 = h.world.updateEntity(wid, lamp.entityId, { data: { day: '周四', location: '窗边' }, summary: '亮灯时间改到周四' })
    const m2 = h.world.updateRelation(wid, roster.relationId, { data: { thursday: '乙', friday: '甲' } })
    const m3 = h.world.deleteRelation(wid, assoc.relationId)
    h.works.undoOperation(m3.opId, { id: 'undo_one_of_three_v13' })
    net = h.r43.changes.netChanges(wid, { sinceSeq: base })
    assert.equal(net.hasChanges, true)
    const lampFields = net.changes.filter((c: any) => c.table === 'entities' && c.id === lamp.entityId && c.field === 'data_json')[0]; assert.ok(lampFields); assert.equal(lampFields.before.day, '周五'); assert.equal(lampFields.after.day, '周四'); assert.equal(lampFields.after.location, '窗边', 'A→B→C 只对模型呈现 A→C')
    const rosterField = net.changes.find((c: any) => c.table === 'relations' && c.id === roster.relationId && c.field === 'data_json'); assert.ok(rosterField); assert.equal(rosterField.before.thursday, '甲'); assert.equal(rosterField.after.thursday, '乙'); assert.equal(rosterField.after.friday, '甲', '未改字段保留')
    assert.equal(net.changes.some((c: any) => c.id === assoc.relationId), false, '已撤销的第三项不进入净变化')
    assert.ok(net.sourceOperations.some((o: any) => o.id === m1.opId) && net.sourceOperations.some((o: any) => o.id === m2.opId)); assert.ok(!net.sourceOperations.some((o: any) => o.id === m3.opId))
    // 删除一项，邻接在删除前获取（可在后续近似副本检查 delete 的 adjacency；这里单独做删除留痕）
    const victim = h.world.createEntity(wid, { kind: 'item', name: '钥匙' }); const edge = h.world.createRelation(wid, { fromId: hero.entityId, toId: victim.entityId, type: '携带', data: { conditions: '暴雨夜' } }); const base2 = h.store.one('SELECT MAX(seq) AS n FROM operations WHERE work_id=?', wid)!.n as number
    h.world.deleteRelation(wid, edge.relationId)
    const delNet = h.r43.changes.netChanges(wid, { sinceSeq: base2 }); const adj = delNet.adjacency.find((x: any) => x.relationId === edge.relationId); assert.ok(adj, '删除前邻接仍被组装'); assert.equal(adj.active, false); assert.equal(adj.fromName, '甲'); assert.equal(adj.toName, '钥匙'); assert.equal(adj.data.conditions, '暴雨夜'); assert.equal(h.world.listRelations(wid).some((r: any) => r.id === edge.relationId), false)
    // 不点推演按钮仍可继续写；未发起推演零模型调用
    const saved = h.works.saveParagraph(wid, p1.paragraphId, '作者继续写下去，不必先维护图谱。'); assert.ok(saved.opId); assert.equal(h.works.getSnapshot(wid).chapters.flatMap((c: any) => c.paragraphs).find((p: any) => p.id === p1.paragraphId).text, '作者继续写下去，不必先维护图谱。'); assert.equal(h.llm.calls.length, 0)
  } finally { h.close() }
})

test('V15 条件/成本/动机只来自关系与题材，不写死规则；假设停留于隔离候选，改源后旧推断不沿用', async () => {
  const h = makeR43Harness(); try {
    const domains = [
      { title: '现实钥匙', cond: '持有储物柜私人钥匙', cost: '暴露自己当晚回过旅店', why: '可以自行取物', result: '钥匙可能打破“没有值班即不能开门”的直觉，但持有钥匙仍需来源证据。' },
      { title: '宗门誓约', cond: '本人以本命立誓且誓约未破', cost: '折损寿元并被宗门察觉', why: '只有立誓者能开启禁地', result: '誓约条件与个人动机须分别核验，不能套用现实门锁规则。' },
      { title: '昨日备份复制人', cond: '记忆截止点仍停在昨日且备份可验证', cost: '法律上不承认其连续身份', why: '只有备份自己知道昨日口令', result: '记忆截止点限制可证事实，社会承认与其本人自述可能相反。' },
    ]
    for (const d of domains) {
      const w = h.works.createWork({ title: d.title }); const wid = w.workId; h.works.saveParagraph(wid, w.paragraphId, d.title + '的故事开头：' + d.cond + '。')
      const actor = h.world.createEntity(wid, { kind: 'character', name: '当事人' }); const gate = h.world.createEntity(wid, { kind: 'location', name: '禁地' })
      const rel = h.world.createRelation(wid, { fromId: actor.entityId, toId: gate.entityId, type: d.title + '通路', semantic: 'association', data: { conditions: d.cond, cost: d.cost, motivation: d.why, inactiveReason: '条件尚未满足' } })
      const opBefore = h.store.one('SELECT MAX(seq) AS n FROM operations WHERE work_id=?', wid)!.n
      let seenInput: any = null; h.queue.push((input: any) => { seenInput = input; return JSON.stringify({ summary: d.result, impacts: [{ title: d.title + '的条件路径', claim: d.result, kind: 'doubt', basis: [{ relationId: rel.relationId }, { paragraphId: w.paragraphId, quote: d.cond }], alternatives: ['保留原稿', '补证条件是否满足'], counterevidence: ['条件未成立时路径不激活'], confidence: 'possible', opportunity: false }], uncertainties: ['作者尚未确认条件'], noMaterialImpact: false }) })
      const res = await h.r43.changes.inferCombinedChanges(wid, { sinceSeq: 0, question: d.title + '下这项条件可能怎样起作用？' })
      const reqText = JSON.stringify(seenInput); assert.ok(reqText.includes(d.cond)); assert.ok(reqText.includes(d.cost)); assert.ok(reqText.includes(d.why)); assert.ok(reqText.includes('条件尚未满足'))
      assert.equal(res.status, 'done'); assert.equal(res.impacts.length, 1); assert.equal(res.impacts[0].claim, d.result); assert.ok(res.impacts[0].basis.some((b: any) => b.relationId === rel.relationId)); assert.match(res.summary, new RegExp(d.title + '|' + d.result.slice(0, 4)))
      assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text, d.title + '的故事开头：' + d.cond + '。', '推演不改正文'); assert.equal(h.store.one('SELECT MAX(seq) AS n FROM operations WHERE work_id=?', wid)!.n, opBefore, '默认分析零正式写入')
      // “如果是……”只在当前假设中试一条，不把候选标成正式事实或新规则；之后作者可搁置或拒绝
      const hyp = h.r43.changes.decideInsight(res.insightIds[0], 'accepted_hypothesis'); assert.equal(hyp.status, 'accepted_hypothesis'); assert.equal(h.world.listClaims(wid).length, 0); assert.equal(h.library.activePreferences(wid).length, 0); assert.equal(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text, d.title + '的故事开头：' + d.cond + '。')
      // 修改源段后，同一 accep ted_hypothesis 的来源不再成立：旧结果只作历史，不能原样沿用；当前来源校验/stale 明确
      const srcAnalysis = h.r43.changes.listAnalyses(wid, { kind: 'combined_impact' })[0]; assert.ok(srcAnalysis)
      h.works.saveParagraph(wid, w.paragraphId, '条件经过改写，不再成立。'); const staleAnalysis = h.r43.changes.listAnalyses(wid, { kind: 'combined_impact' })[0]; const evidenceStill = (staleAnalysis.result.impacts[0].basis || []).some((b: any) => b.quote && h.works.getSnapshot(wid).chapters[0].paragraphs[0].text.includes(b.quote)); assert.equal(evidenceStill, false, '依赖旧源句的条件推断已失据，后续不可当现行依据'); assert.equal(h.r43.changes.decideInsight(res.insightIds[0], 'shelved').status, 'shelved')
    }
    // 无任何“钥匙/誓约/复制人”硬编码的通用实现：整四个不同条件的作品都可运行，不依赖内置枚举
    const other = h.works.createWork({ title: '未内置题材' }); h.works.saveParagraph(other.workId, other.paragraphId, '这里的魔法靠借用一个名字。'); const a = h.world.createEntity(other.workId, { kind: 'character', name: '路人' }); const b = h.world.createEntity(other.workId, { kind: 'event', name: '借名仪式' }); h.world.createRelation(other.workId, { fromId: a.entityId, toId: b.entityId, type: '非内置关系', data: { conditions: '须自愿说出真名', cost: '失去名字一日', motivation: '救回同伴' } })
    let observed = ''; h.queue.push((input: any) => { observed = JSON.stringify(input); return JSON.stringify({ summary: '新题材条件可读。', impacts: [], uncertainties: ['等待作者决定'], noMaterialImpact: true }) })
    const test = await h.r43.changes.inferCombinedChanges(other.workId, { sinceSeq: 0 }); assert.equal(test.status, 'done'); assert.ok(observed.includes('须自愿说出真名') && observed.includes('失去名字一日')); assert.equal(test.noMaterialImpact, true); assert.equal(h.world.listClaims(other.workId).length, 0)
  } finally { h.close() }
})
