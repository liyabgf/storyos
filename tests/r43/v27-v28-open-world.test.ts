import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'

test('V27 创作机会：有原文支撑的可探索读法、反证后收回、驳回不重复推送、无矛盾允许无建议且零正式写入', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成相机与灯' }); h.works.saveParagraph(w.workId, w.paragraphId, '第四章：那天她举着相机，镜头对准窗。')
    const p2 = h.works.addParagraph(w.workId, w.chapterId, { text: '第七章：她后来才买下第一台属于自己的相机。' }).paragraphId
    const prefBefore = h.library.listPreferences(w.workId).length
    const claimA = '她使用相机并不等于已经拥有：镜头可能借自他人，保留原稿也成立，可探索借来的解释。'
    h.queue.push(JSON.stringify({ summary: '先不把使用等同于拥有。', interpretations: [
      { title: '借来的相机', kind: 'ambiguity', claim: claimA, basis: [{ paragraphId: w.paragraphId, quote: '那天她举着相机，镜头对准窗。' }, { paragraphId: p2, quote: '她后来才买下第一台属于自己的相机。' }], counterevidence: ['尚无人说明相机是谁的'] },
      { title: '父亲的旧相机', kind: 'opportunity', claim: '相机也可能是父亲留下让她暂用的；这会让“属于自己的第一台”与家庭关系发生联系，但只是待作者取舍的读法。', basis: [{ paragraphId: w.paragraphId, quote: '镜头对准窗。' }] },
    ], noSuggestion: false }))
    const first = await h.r43.changes.exploreReading(w.workId, { question: '她还没买相机却已经举着相机，这能怎么读？作者还没说相机是谁的。', kind: 'opportunity' })
    assert.equal(first.writesFormal, false); assert.equal(first.interpretations.length, 2); assert.equal(first.noSuggestion, false); const idA = first.interpretations.find((i: any) => i.title === '借来的相机').id; const idB = first.interpretations.find((i: any) => i.title === '父亲的旧相机').id
    assert.ok(first.interpretations[0].evidence.every((e: any) => e.paragraphId && e.quote && e.version)); assert.equal(first.interpretations[0].status, 'open'); assert.match(first.interpretations[0].claim, /可能|保留原稿/); assert.equal(h.world.listClaims(w.workId).length, 0); assert.equal(h.library.listPreferences(w.workId).length, prefBefore); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第四章：那天她举着相机，镜头对准窗。')
    // 作者驳回“借来的”：仅搁置该解释，不改原稿/事实/规则
    const dismissed = h.r43.changes.decideInsight(idA, 'dismissed'); assert.equal(dismissed.status, 'dismissed'); assert.equal(h.world.listClaims(w.workId).length, 0); assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第四章：那天她举着相机，镜头对准窗。')
    // 模型试图再次提出同一解释，同时遇反证收回另一条开放解释
    h.queue.push(JSON.stringify({ summary: '反证后不再坚持父亲的旧相机，也不重提已被驳回的读法。', interpretations: [
      { title: '借来的相机（重复）', kind: 'ambiguity', claim: claimA, basis: [{ paragraphId: w.paragraphId, quote: '镜头对准窗。' }] },
      { title: '相机来路不明', kind: 'ambiguity', claim: '只写“使用”与“后来购买”之间仍有空白，可以不解释具体来路。', basis: [{ paragraphId: w.paragraphId, quote: '那天她举着相机' }] },
    ], retractInsightIds: [idB], noSuggestion: false }))
    const second = await h.r43.changes.exploreReading(w.workId, { question: '后来出现反证：相机一直锁在摄影社柜子里，听说只是借用陈列。请收回不成立的猜测。', paragraphIds: [w.paragraphId, p2], kind: 'opportunity' })
    assert.deepEqual(second.retractedInsightIds, [idB], '新反证下收回过强/被推翻解释'); assert.ok(second.suppressedRepeated.some((x: any) => x.existingId === idA && x.status === 'dismissed'), '驳回解释不再推送'); assert.equal(second.interpretations.length, 1); assert.equal(second.interpretations[0].title, '相机来路不明'); assert.equal(h.r43.changes.getInsight(idA).status, 'dismissed', '作者驳回状态不被模型改写'); assert.equal(h.r43.changes.getInsight(idB).status, 'retracted', '收回标记保留')
    assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '第四章：那天她举着相机，镜头对准窗。'); assert.equal(h.library.listPreferences(w.workId).length, prefBefore); assert.equal(h.world.listClaims(w.workId).length, 0)
    // 无实质矛盾的对照：合法地不给建议
    const w2 = h.works.createWork({ title: '合成无矛盾' }); h.works.saveParagraph(w2.workId, w2.paragraphId, '她买了票，然后进站候车。')
    h.queue.push(JSON.stringify({ summary: '买票后候车与常理一致，没有需要强找的矛盾。', interpretations: [], noSuggestion: true }))
    const none = await h.r43.changes.exploreReading(w2.workId, { question: '买票后进站候车有什么隐藏伏笔吗？', paragraphIds: [w2.paragraphId] })
    assert.equal(none.noSuggestion, true); assert.equal(none.interpretations.length, 0); assert.equal(h.r43.changes.listInsights(w2.workId).length, 0); assert.equal(h.world.listClaims(w2.workId).length, 0)
  } finally { h.close() }
})

test('V28 未内置题材维度：模型提出→作者保留→相反立场→改名撤回按来源重读，跨书不自动出现', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成复制人记忆' }); h.works.saveParagraph(w.workId, w.paragraphId, '阿复说：我只记得昨天的自己；原件阿原也声称自己才是连续的那一个。')
    const a = h.world.createEntity(w.workId, { kind: 'character', name: '阿原' }).entityId; const b = h.world.createEntity(w.workId, { kind: 'character', name: '阿复' }).entityId; const agency = h.world.createEntity(w.workId, { kind: 'organization', name: '登记署' }).entityId
    const other = h.works.createWork({ title: '无关的现代旅店' }); h.works.saveParagraph(other.workId, other.paragraphId, '钥匙在前台。')
    const proposed = h.r43.openWorld.proposeDimension(w.workId, { name: '记忆截止点', meaning: '该主体能连续记得的最晚时点；到期后的行为能否归责另看本书记忆法案与各人承认。', appliesTo: ['复制人', '原件'], validTime: '每次复制发生时更新', unknownPolicy: '未说明即未知，不默认等于出生或死亡', source: 'model', sourceRefs: [{ paragraphId: w.paragraphId, quote: '我只记得昨天的自己' }] })
    assert.equal(proposed.status, 'proposed'); assert.equal(proposed.author, 'model'); assert.equal(h.r43.openWorld.listDimensions(w.workId).length, 0, '模型提议不等于书内正式规则'); assert.equal(h.r43.openWorld.listDimensions(other.workId).length, 0); assert.throws(() => h.r43.openWorld.addPosition(proposed.id, { subjectId: b, stance: 'supports', valueText: '仍是昨天的我' }), (e: any) => e.code === 'DIMENSION_NOT_ACTIVE'); assert.throws(() => h.r43.openWorld.confirmDimension(proposed.id, { authorConfirmed: false }), (e: any) => e.code === 'AUTHOR_DECISION_REQUIRED')
    const dim = h.r43.openWorld.confirmDimension(proposed.id, { authorConfirmed: true, appliesTo: ['复制人', '原件', '登记署'] }); assert.equal(dim.status, 'active'); assert.equal(dim.version, 2); assert.equal(dim.events.some((e: any) => e.kind === 'retained_by_author'), true)
    assert.equal(h.r43.openWorld.listDimensions(other.workId).length, 0, '作者保留仅属于本书，不自动进入别书')
    const posMe = h.r43.openWorld.addPosition(dim.id, { subjectId: b, holderId: b, stance: 'supports', valueText: '我仍是昨天的我，今天醒来之前都算连续。', sourceRefs: [{ paragraphId: w.paragraphId, quote: '我只记得昨天的自己' }] })
    const posLaw = h.r43.openWorld.addPosition(dim.id, { subjectId: b, holderId: agency, stance: 'opposes', valueText: '登记只承认原件阿原连续；复制体记忆从昨日备份恢复，不构成本人同一。', sourceRefs: [{ paragraphId: w.paragraphId, quote: '原件阿原也声称自己才是连续的那一个' }] })
    const posOrigin = h.r43.openWorld.addPosition(dim.id, { subjectId: b, holderId: a, stance: 'opposes', valueText: '阿原坚持自己才有连续资格，不承认复制体是同一个我。', sourceRefs: [{ paragraphId: w.paragraphId, quote: '原件阿原也声称自己才是连续的那一个' }] })
    // 不同角色/机构相反立场并列保留；不把某一方压成世界唯一真相
    let listed = h.r43.openWorld.listDimensions(w.workId)[0]; assert.equal(listed.positions.length, 3, JSON.stringify(listed)); assert.ok(listed.positions.some((p: any) => p.stance === 'supports' && p.holderId === b)); assert.ok(listed.positions.some((p: any) => p.stance === 'opposes' && p.holderId === agency)); assert.ok(listed.positions.some((p: any) => p.stance === 'opposes' && p.holderId === a)); assert.notEqual(posMe.id, posLaw.id)
    // 改名保留旧名，不必改程序；新名称下仍可查
    const renamed = h.r43.openWorld.renameDimension(dim.id, '连续记忆截止时点'); assert.equal(renamed.name, '连续记忆截止时点'); assert.ok(renamed.renamedFrom.some((x: any) => x.oldName === '记忆截止点')); assert.equal(renamed.positions.length, 3); assert.equal(renamed.version, 3); assert.throws(() => h.r43.openWorld.renameDimension(dim.id, '连续记忆截止时点', { authorConfirmed: false }), (e: any) => e.code === 'AUTHOR_DECISION_REQUIRED')
    // 撤回一条相反立场只动该条；机构立场仍成立
    h.r43.openWorld.withdrawPosition(posOrigin.id); listed = h.r43.openWorld.listDimensions(w.workId)[0]; assert.equal(listed.positions.length, 2); assert.ok(listed.positions.some((p: any) => p.id === posLaw.id))
    // 按来源重读：作者改掉“自己才是连续的那一个”原句，依赖该句的机构立场失据，标 stale；个人立场所引原句仍在，仍有效
    h.works.saveParagraph(w.workId, w.paragraphId, '阿复说：我只记得昨天的自己；登记署尚未表态。')
    const recheck = h.r43.openWorld.recheckDimensionSources(dim.id); assert.equal(recheck.checked, 2); assert.deepEqual(recheck.invalidatedPositionIds, [posLaw.id]); assert.ok(h.r43.openWorld.getDimension(dim.id).positions.find((p: any) => p.id === posLaw.id).status === 'stale'); assert.equal(h.r43.openWorld.getDimension(dim.id).positions.find((p: any) => p.id === posMe.id).status, 'active'); assert.equal(h.r43.openWorld.getDimension(dim.id).events.some((e: any) => e.kind === 'source_recheck_invalidated'), true)
    // 撤回整个定义只影响本书；旧名/事件仍可追溯；无代码修订、无其他书副本
    const withdrew = h.r43.openWorld.withdrawDimension(dim.id, '作者决定不再用这个维度'); assert.equal(withdrew.status, 'withdrawn'); assert.equal(h.r43.openWorld.listDimensions(w.workId).length, 0); assert.equal(h.r43.openWorld.listDimensions(other.workId).length, 0)
    // 作者另建自己提出的未内置维度同样无需改程序
    const own = h.r43.openWorld.proposeDimension(w.workId, { name: '借名次数', meaning: '这一章里谁借过别人的名字', source: 'author', retain: true }); assert.equal(own.status, 'active'); assert.equal(h.r43.openWorld.listDimensions(other.workId).length, 0)
  } finally { h.close() }
})
