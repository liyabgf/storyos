import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'

function setupCopy(h: any, title: string) {
  const w = h.works.createWork({ title }); const wid = w.workId; h.works.saveParagraph(wid, w.paragraphId, '开场：旅店在雨天开门。')
  const ch6 = h.works.createChapter(wid, { title: '第六章 目击' }).chapterId; const testimonyPid = h.works.addParagraph(wid, ch6, { text: '甲说他亲眼看见周五晚上的灯亮。' }).paragraphId
  const ch9 = h.works.createChapter(wid, { title: '第九章 交接' }).chapterId; const handoverPid = h.works.addParagraph(wid, ch9, { text: '第九章的交接记录写着：周四值班的是乙。' }).paragraphId
  const hero = h.world.createEntity(wid, { kind: 'character', name: '甲' }).entityId; const other = h.world.createEntity(wid, { kind: 'character', name: '乙' }).entityId; const inn = h.world.createEntity(wid, { kind: 'location', name: '旅店' }).entityId; const lamp = h.world.createEntity(wid, { kind: 'event', name: '亮灯', data: { lightDay: '周五' } }).entityId
  const roster = h.world.createRelation(wid, { fromId: hero, toId: inn, type: '值班', data: { thursday: '甲', friday: '甲' } }).relationId
  return { wid, ch6, ch9, testimonyPid, handoverPid, hero, other, inn, lamp, roster }
}

test('V14 三份独立副本：单改只保留调整不自动定罪；合改联合推演、主动回查后章、核验来源、反证收回过强结论、默认零正式写入', async () => {
  const h = makeR43Harness(); try {
    const c1 = setupCopy(h, '亮灯提前单独副本'); const c2 = setupCopy(h, '调换值班单独副本'); const c3 = setupCopy(h, '两者一起合并副本')
    // 第一份只把亮灯从周五提前到周四：不自动运行模型，不产生“不在场”判断
    h.world.updateEntity(c1.wid, c1.lamp, { data: { lightDay: '周四' } })
    // 第二份只调换周四值班到乙：也不自动运行模型或改动正文
    h.world.updateRelation(c2.wid, c2.roster, { data: { thursday: '乙', friday: '甲' } })
    assert.equal(h.llm.calls.length, 0, '单项调整不是自动推演触发器'); assert.equal(h.r43.changes.listAnalyses(c1.wid).length, 0); assert.equal(h.r43.changes.listAnalyses(c2.wid).length, 0)
    assert.equal(h.r43.changes.listAnalyses(c1.wid, { kind: 'combined_impact' }).length, 0); assert.equal(h.r43.changes.listInsights(c1.wid).length, 0)
    assert.equal(h.world.listRelations(c1.wid).find((r: any) => r.id === c1.roster).data.thursday, '甲'); assert.equal(h.works.getSnapshot(c1.wid).chapters[1].paragraphs[0].text, '甲说他亲眼看见周五晚上的灯亮。')
    // 第三份同时做两处：作者一键联合推演
    h.world.updateEntity(c3.wid, c3.lamp, { data: { lightDay: '周四' } })
    h.world.updateRelation(c3.wid, c3.roster, { data: { thursday: '乙', friday: '甲' } })
    const opsBefore = h.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', c3.wid).n; const claimsBefore = h.world.listClaims(c3.wid).length; const prefBefore = h.library.listPreferences(c3.wid).length
    let secondInput: any = null
    h.queue.push((input: any) => {
      assert.ok(Array.isArray(input.tools) && input.tools.length > 0); assert.ok(input.tools.every((t: any) => ['storyos_find_text','storyos_read_chapter','storyos_read_paragraph','storyos_world_lookup','storyos_trace_causal_chain'].includes(t.name)), '联合推演只开放只读查证工具')
      return { toolCalls: [{ id: 'read6', name: 'storyos_read_chapter', arguments: JSON.stringify({ chapterId: c3.ch6 }) }, { id: 'read9', name: 'storyos_read_chapter', arguments: JSON.stringify({ chapterId: c3.ch9 }) }] }
    })
    h.queue.push((input: any) => { secondInput = input; const all = JSON.stringify(input.messages); assert.ok(all.includes('甲说他亲眼看见周五晚上的灯亮。'), '工具真实回传后章证言'); assert.ok(all.includes('周四值班的是乙'), '工具真实回传后章交接'); return JSON.stringify({ summary: '两处合改后，甲关于周五亮灯的证言缺少直接支持，可能是误记或谎言，但不能仅凭不当班推出他不在场。', impacts: [
      { title: '关键证言缺直接支持', claim: '若亮灯实际在周四且周四由乙值班，甲“周五亲眼看见亮灯”的证言需要补证或解释；不直接证明甲撒谎。', kind: 'conflict', basis: [{ paragraphId: c3.testimonyPid, quote: '甲说他亲眼看见周五晚上的灯亮。' }, { relationId: c3.roster }], alternatives: ['保留原口供，改成甲记错日期', '让甲有意撒谎', '补证甲有看见灯的其他途径'], counterevidence: [], confidence: 'possible', opportunity: true },
      { title: '无据的必然不在场', claim: '甲一定不在场并且一定有罪。', kind: 'conflict', basis: [{ paragraphId: c3.testimonyPid, quote: '原文里根本没有这句。' }, { paragraphId: 'p_不存在', quote: '伪造' }], alternatives: [], confidence: 'likely', opportunity: false }
    ], uncertainties: ['甲是否持有私人钥匙尚不清楚', '灯是否持续亮到周五未说明'], noMaterialImpact: false }) })
    const q = '把亮灯提前和周四换班这两处放在一起看：第六章甲的目击证言还成立吗？先回查后章原文，再说可能的解释；不要改正文。'
    const res = await h.r43.changes.inferCombinedChanges(c3.wid, { sinceSeq: 0, question: q })
    assert.equal(res.status, 'done'); assert.equal(res.hasChanges, true); assert.deepEqual(res.toolsUsed, ['storyos_read_chapter','storyos_read_chapter']); assert.ok(res.readToolTrace.every((t: any) => t.isError === false)); assert.ok(JSON.stringify(secondInput).includes('甲说他亲眼看见周五晚上的灯亮。'))
    assert.equal(res.impacts.length, 1, '无原文依据的“一定不在场”结论不进入可信影响'); assert.equal(res.unverifiedClaims.length, 1); assert.equal(res.impacts[0].basis.length, 2); assert.ok(res.impacts[0].basis.some((b: any) => b.paragraphId === c3.testimonyPid && b.version === 1)); assert.ok(res.impacts[0].basis.some((b: any) => b.relationId === c3.roster)); assert.equal(res.impacts[0].confidence, 'possible'); assert.ok(res.impacts[0].alternatives.length >= 2, '保留原稿/撒谎/补证都留作可能，不逼一种结论')
    assert.ok(res.uncertainties.some((u: string) => u.includes('钥匙'))); const insights = h.r43.changes.listInsights(c3.wid); assert.equal(insights.length, 1); assert.equal(insights[0].status, 'open'); assert.ok(insights[0].evidence.some((e: any) => e.paragraphId === c3.testimonyPid))
    // 默认分析零正式写入：正文/世界/偏好/操作都不变；新增的只有分析记录/候选观察
    assert.equal(h.works.getSnapshot(c3.wid).chapters[1].paragraphs[0].text, '甲说他亲眼看见周五晚上的灯亮。'); assert.equal(h.works.getSnapshot(c3.wid).chapters[2].paragraphs[0].text, '第九章的交接记录写着：周四值班的是乙。'); assert.equal(h.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', c3.wid).n, opsBefore); assert.equal(h.world.listClaims(c3.wid).length, claimsBefore); assert.equal(h.library.listPreferences(c3.wid).length, prefBefore)
    const stored = h.r43.changes.getAnalysis(res.analysisId); assert.equal(stored.base.groups.length >= 2, true); assert.ok(stored.result.readToolTrace.some((t: any) => t.name === 'storyos_read_chapter'))
    // 作者补充私人钥匙反证：在同一个净变化起点上再问；有据后收回过强结论并保留两种可能
    root: {
      h.queue.push((input: any) => JSON.stringify({ summary: '私人钥匙改变了判断：不当班不推出不能进门，先前的过强结论应收回。', impacts: [
        { title: '私人钥匙保住原解释', claim: '若甲有私人钥匙，即便周四不是他值班也能自行开门；因此不能断言甲“一定不在场”，原口供仍可成立，也可能是有意撒谎，需另证。', kind: 'counterevidence', basis: [{ paragraphId: c3.testimonyPid, quote: '甲说他亲眼看见周五晚上的灯亮。' }, { relationId: c3.roster }], alternatives: ['原口供为误记', '甲持有私人钥匙自行查看', '甲说谎'], counterevidence: ['作者指出甲持有私人钥匙这一可能解释'], confidence: 'uncertain', opportunity: false }
      ], uncertainties: ['还需查证甲是否确持有私人钥匙及其取得时间'], noMaterialImpact: false }))
      const res2 = await h.r43.changes.inferCombinedChanges(c3.wid, { sinceSeq: 0, question: '如果甲其实有一把私人钥匙，可以自己开灯房门呢？还要坚持他一定不在场吗？' })
      assert.equal(res2.status, 'done'); assert.equal(res2.impacts.length, 1); assert.equal(res2.impacts[0].kind, 'counterevidence'); assert.match(res2.impacts[0].claim, /不能断言|收回|原口供仍可成立/); assert.doesNotMatch(res2.impacts[0].claim, /甲一定不在场/); assert.ok(res2.impacts[0].alternatives.length >= 3); assert.ok(res2.impacts[0].counterevidence.length >= 1)
      // 再次核对：正式正文/事实/偏好仍一律未写
      assert.equal(h.store.one('SELECT COUNT(*) AS n FROM operations WHERE work_id=?', c3.wid).n, opsBefore); assert.equal(h.world.listClaims(c3.wid).length, claimsBefore); assert.equal(h.library.listPreferences(c3.wid).length, prefBefore); assert.equal(h.works.getSnapshot(c3.wid).chapters[1].paragraphs[0].version, 1)
    }
    // 同批净变化默认按上次到过的 toSeq 为起点：没有新改动时再次一键不会重复收费
    const callsNow = h.llm.calls.length; const again = await h.r43.changes.inferCombinedChanges(c3.wid); assert.equal(again.hasChanges, false); assert.equal(h.llm.calls.length, callsNow)
  } finally { h.close() }
})
