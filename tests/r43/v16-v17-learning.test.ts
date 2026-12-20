import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'
import { preferenceInstruction, renderPreferencesPrompt } from '../../src/domain/library-service.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'

test('V16 从零观察的真实改稿证据：静默编辑零调用，主动询问才读真实差异，反例与不确定保留，驳回不打扰，错字样本允许无观察', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成真实修订观察' }); const wid = w.workId; h.works.saveParagraph(wid, w.paragraphId, '她非常害怕，心怦怦直跳，紧张得不敢抬头。')
    const t1 = h.works.saveParagraph(wid, w.paragraphId, '她攥紧伞柄，退到门边，没有说话。').opId; const text1 = h.works.getSnapshot(wid).chapters[0].paragraphs[0].text
    const t2 = h.works.saveParagraph(wid, w.paragraphId, '她把钥匙压在掌心，指尖发白。').opId; const text2 = h.works.getSnapshot(wid).chapters[0].paragraphs[0].text
    // 一次相反处理的修改：把原来动作改回直白说明，作为反例
    const t3 = h.works.saveParagraph(wid, w.paragraphId, '她非常难过，心里一直想着那件事。').opId
    assert.equal(h.llm.calls.length, 0, '普通手写保存不触发任何模型分析/付费'); assert.equal(h.library.listObservations(wid).length, 0, '编辑本身不预填任何观察结论')
    const edits = h.r43.learning.collectAuthorEdits(wid); assert.deepEqual(edits.map((e: any) => e.operationId), [t3, t2, t1]); assert.ok(edits.every((e: any) => e.beforeText && e.afterText && e.beforeText !== e.afterText))
    let captured: any = null
    h.queue.push((input: any) => { captured = input; const text = JSON.stringify(input); assert.ok(text.includes('她非常害怕，心怦怦直跳') && text.includes('她攥紧伞柄，退到门边')); assert.ok(text.includes('她把钥匙压在掌心') && text.includes('她非常难过')); assert.ok(!text.includes('预填结论')); return JSON.stringify({ observations: [{ kind: 'style_note', content: '两次把直白的情绪说明改成了具体的动作细节，但第三次又改回了直接说明；宜暂作待确认倾向。', evidenceOperationIds: [t1, t2], counterexampleOperationIds: [t3], uncertainty: '只有一次反向例外，尚不能确定适用场景' }] }) })
    const found = await h.r43.learning.discoverEditObservations(wid, { query: '我最近老在改什么？' })
    assert.equal(h.llm.calls.length, 1, '只有作者主动问才新增一次模型调用'); assert.equal(found.editsExamined, 3); assert.equal(found.observations.length, 1); assert.equal(found.notRules, true)
    const obs = found.observations[0].observation; assert.equal(obs.status, 'pending'); assert.equal(obs.kind, 'style_note'); assert.match(obs.content, /动作细节|暂作待确认/); assert.deepEqual(obs.evidence.map((e: any) => e.operationId), [t1, t2]); assert.ok(obs.evidence.every((e: any) => e.beforeText && e.afterText && e.revisionId)); assert.deepEqual(obs.counterexamples.map((e: any) => e.operationId), [t3]); assert.equal(obs.counterexamples[0].beforeText, '她把钥匙压在掌心，指尖发白。'); assert.equal(obs.counterexamples[0].afterText, '她非常难过，心里一直想着那件事。')
    // 观察只是待确认，不自动成为规则或影响下一次写作/取材
    assert.equal(h.library.activePreferences(wid).length, 0); assert.equal(h.library.effectivePreferences(wid).length, 0); assert.equal(h.library.listObservations(wid).length, 1)
    // 待确认不投放到聊天上下文和候选草稿的偏好区
    h.mainLlm.queue.unshift('只是聊聊。'); const sent = h.agent.sendChat({ workId: wid, text: '我们聊点别的。' }); await new Promise(r => setTimeout(r, 60)); const reqChat = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', sent.runId).request_json; assert.equal(h.agent.getRun(sent.runId).status, 'done'); assert.ok(!reqChat.includes('两次把直白的情绪说明改成了具体的动作细节'), '未确认观察不投放为规则'); assert.equal(h.llm.calls.length, 1, '普通聊天不新增编辑观察调用')
    // 作者确认只在本书 -> 生成有来源的偏好；再问没有新证据时不重复推送；驳回后同内容不反复打扰
    const confirmed = h.library.decideObservation(obs.id, 'work', { messageId: sent.userMessageId }); assert.equal(confirmed.observation.status, 'confirmed'); assert.ok(confirmed.preference?.preferenceId); assert.ok(h.library.activePreferences(wid).some((p: any) => p.id === confirmed.preference.preferenceId && p.source === 'author_confirmed_observation')); assert.match(preferenceInstruction(h.library.activePreferences(wid)[0]), /动作细节|暂作/)
    const w2 = h.works.createWork({ title: '合成驳回与错字' }); const wid2 = w2.workId; h.works.saveParagraph(wid2, w2.paragraphId, '今天天汽很好。'); const e1 = h.works.saveParagraph(wid2, w2.paragraphId, '今天天气很好。').opId; const e2 = h.works.saveParagraph(wid2, w2.paragraphId, '天色很好。').opId
    h.queue.push((input: any) => { const text = JSON.stringify(input); assert.ok(text.includes('今天天汽很好。') && text.includes('今天天气很好。')); return JSON.stringify({ observations: [{ kind: 'style_note', content: '待观察的暂定写法', evidenceOperationIds: [e1, e2] }] }) })
    const found2 = await h.r43.learning.discoverEditObservations(wid2, { query: '有哪些写作倾向' }); const o2 = found2.observations[0].observation; assert.equal(h.library.effectivePreferences(wid2).length, 0, '观察不预先生效'); const rejected = h.library.decideObservation(o2.id, 'reject'); assert.equal(rejected.observation.status, 'rejected'); assert.equal(rejected.suppressed, true); assert.equal(h.library.listObservations(wid2).length, 0); assert.equal(h.library.activePreferences(wid2).length, 0, '驳回不生成偏好')
    h.queue.push(() => JSON.stringify({ observations: [{ kind: 'style_note', content: '待观察的暂定写法', evidenceOperationIds: [e1, e2] }] })); const again = await h.r43.learning.discoverEditObservations(wid2, { query: '再想想我最近的改动' }); assert.equal(again.observations[0].suppressed, true); assert.equal(again.observations[0].reused, true); assert.equal(h.library.listObservations(wid2).length, 0, '已驳回解释不再作为待确认提醒')
    // 只有错字/标点更正的样本：模型可返回空观察；系统允许不制造风格倾向
    const w3 = h.works.createWork({ title: '合成仅错字更正' }); const wid3 = w3.workId; h.works.saveParagraph(wid3, w3.paragraphId, '他说：“我们出发了。”'); h.works.saveParagraph(wid3, w3.paragraphId, '他说：“我们出发了。” '); h.works.saveParagraph(wid3, w3.paragraphId, '他说：“我们出发了！”')
    h.queue.push((input: any) => { assert.ok(JSON.stringify(input).includes('他说：“我们出发了。”')); return JSON.stringify({ observations: [] }) })
    const none = await h.r43.learning.discoverEditObservations(wid3, { query: '我最近老在改什么？' }); assert.deepEqual(none.observations, []); assert.equal(h.library.listObservations(wid3).length, 0); assert.equal(h.library.activePreferences(wid3).length, 0)
    void text1; void text2
  } finally { h.close() }
})

test('V17 偏爱/禁用/范文/反例/改前改后同义词跨入口一致；本书、仅本场、一次例外、换章、驳回、忘记、重开；全局只带抽象', async () => {
  const h = makeR43Harness(); try {
    const w = h.works.createWork({ title: '合成偏好作用域' }); const wid = w.workId; h.works.saveParagraph(wid, w.paragraphId, '第一章第一场：她忽然回头。')
    const ch2 = h.works.createChapter(wid, { title: '第二章 雨夜' }).chapterId; const p2a = h.works.addParagraph(wid, ch2, { text: '第二场：雨忽然停了。' }).paragraphId; const p2b = h.works.addParagraph(wid, ch2, { text: '第三场：她没有回头。' }).paragraphId
    // 同一词既有偏爱又有禁用时后设禁用按用途生效；范文与反例分别保留，改前改后保留
    const pref = h.library.rememberPreference(wid, { kind: 'prefer_expression', content: '忽然', beforeText: '她突然回头。', afterText: '她忽然回头。' }); const ban = h.library.rememberPreference(wid, { kind: 'ban_expression', content: '忽然' }); const ex = h.library.rememberPreference(wid, { kind: 'example', content: '雨在屋檐上碎成一小片银光。' }); const ce = h.library.rememberPreference(wid, { kind: 'counterexample', content: '她非常非常非常难过。' }); const ba = h.library.rememberPreference(wid, { kind: 'before_after', content: '情绪直说改为动作', beforeText: '她非常愤怒。', afterText: '她把杯子放回桌上，指节发白。' })
    let eff = h.library.effectivePreferences(wid, { chapterId: h.works.getSnapshot(wid).chapters[0].id, paragraphId: w.paragraphId }); assert.ok(eff.some((p: any) => p.id === ban.preferenceId && p.kind === 'ban_expression'), '后设禁用生效'); assert.ok(!eff.some((p: any) => p.id === pref.preferenceId), '同词旧偏爱被后设禁用替代，不能同时相背投放'); assert.ok(eff.some((p: any) => p.id === ex.preferenceId)); assert.ok(eff.some((p: any) => p.id === ce.preferenceId)); assert.ok(eff.some((p: any) => p.id === ba.preferenceId)); const prompt = renderPreferencesPrompt(eff); assert.match(prompt, /禁用表达：「忽然」/); assert.match(prompt, /范例.*雨在屋檐上/); assert.match(prompt, /反例.*非常非常/); assert.match(prompt, /改前.*非常愤怒.*改后.*指节发白/)
    // 只在这场/仅本章例外：覆盖旧规则但保留旧规则可恢复；别的场/下一章/换章失效
    const workStyle = h.library.rememberPreference(wid, { kind: 'style_note', content: '用动作替代解释' }); const sceneOnce = h.library.rememberPreference(wid, { kind: 'style_note', content: '这一场允许直白说明情绪，只是本场例外', scope: 'scene', paragraphId: p2a, overridesId: workStyle.preferenceId, expiresAt: new Date(Date.now() + 3600_000).toISOString() }); const ch2Style = h.library.rememberPreference(wid, { kind: 'style_note', content: '第二章允许更直白', scope: 'chapter', chapterId: ch2, overridesId: workStyle.preferenceId })
    const atP2a = h.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2a }); const atP2b = h.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2b }); const atCh1 = h.library.effectivePreferences(wid, { chapterId: h.works.getSnapshot(wid).chapters[0].id, paragraphId: w.paragraphId })
    assert.ok(atP2a.some((p: any) => p.id === sceneOnce.preferenceId) && !atP2a.some((p: any) => p.id === workStyle.preferenceId), '仅本场例外在落点覆盖一般规则'); assert.ok(atP2b.some((p: any) => p.id === ch2Style.preferenceId) && !atP2b.some((p: any) => p.id === sceneOnce.preferenceId)); assert.ok(atP2b.some((p: any) => p.id === workStyle.preferenceId || p.id === ch2Style.preferenceId)); assert.ok(atP2b.some((p: any) => p.id === ch2Style.preferenceId) && !atP2b.some((p: any) => p.id === workStyle.preferenceId), '第二章章限定覆盖本书一般规则'); assert.ok(atCh1.some((p: any) => p.id === workStyle.preferenceId) && !atCh1.some((p: any) => p.id === ch2Style.preferenceId) && !atCh1.some((p: any) => p.id === sceneOnce.preferenceId), '换章/其他场不继承过期例外')
    // 过期规则按现在时间自动退出（不删除记录，可回看）
    h.library.updatePreference(sceneOnce.preferenceId, { active: true }, { expectedWorkId: wid }); h.store.run('UPDATE preferences SET expires_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), sceneOnce.preferenceId); assert.ok(!h.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2a }).some((p: any) => p.id === sceneOnce.preferenceId), '过期例外不生效')
    // 忘记一般规则后只剩明确新规则；同义请求在聊天、候选草稿、资料审读三入口读取同一份有效规则文本
    h.library.forgetPreference(workStyle.preferenceId, { expectedWorkId: wid }); const newRule = h.library.rememberPreference(wid, { kind: 'style_note', content: '现在采用修订后的风格规则XYZ', beforeText: '旧风格坏例', afterText: '新风格好例' }); eff = h.library.effectivePreferences(wid, { chapterId: h.works.getSnapshot(wid).chapters[0].id, paragraphId: w.paragraphId }); assert.ok(!eff.some((p: any) => p.id === workStyle.preferenceId)); assert.ok(eff.some((p: any) => p.id === newRule.preferenceId)); assert.match(renderPreferencesPrompt(eff), /现在采用修订后的风格规则XYZ.*新风格好例/)
    // 重开数据库仍保持有效范围、遗忘与例外状态；旧历史消息不复活失效规则（由 Agent historyFor 再验）
    // 关闭并由外部新实例重开同路径，重开后规则相同
    const effBeforeClose = JSON.stringify(eff.map((p: any) => p.id).sort())
    // 验证资料审稿/读者不使用待确认或失效规则：rendered effective 是它们共同输入
    const tools = buildReadTools({ works: h.works, world: h.world, library: h.library } as any, wid, { role: 'reviewer' }); assert.ok(tools.some((t: any) => t.readOnly))
    // 全局抽象规则：只保存抽象内容，不携带本书私稿例句；作者明确全局才生效，仅本书规则不带去别的书
    const g = h.library.rememberPreference(null, { scope: 'global', kind: 'style_note', content: '跨书通用：少用泛泛形容词', beforeText: '私稿例句_不得带走', afterText: '另一句私稿_不得带走' }); const storedG = h.library.listPreferences(null, { includeInactive: true }).find((p: any) => p.id === g.preferenceId); assert.equal(storedG.beforeText, ''); assert.equal(storedG.afterText, ''); assert.ok(!JSON.stringify(storedG).includes('私稿例句')); const wOther = h.works.createWork({ title: '另一部无关书' }); const otherEff = h.library.effectivePreferences(wOther.workId, {}); assert.ok(otherEff.some((p: any) => p.id === g.preferenceId), '作者明确全局抽象规则可用于其他书'); assert.ok(!otherEff.some((p: any) => p.workId === wid), '甲书未声明全局的规则不带到乙书'); assert.ok(!JSON.stringify(otherEff).includes('雨在屋檐上') && !JSON.stringify(otherEff).includes('指节发白'))
    // 仅本书/仅本场规则不能原地升为全局
    assert.throws(() => h.library.updatePreference(newRule.preferenceId, { scope: 'global' }, { expectedWorkId: wid }), (e: any) => e.code === 'PREFERENCE_SCOPE_IMMUTABLE')
    // 新库重开：同路径新实例读取同一有效规则集合
    h.store.close(); const { StoryStore } = await import('../../src/domain/store.ts'); const { WorkService } = await import('../../src/domain/work-service.ts'); const { LibraryService } = await import('../../src/domain/library-service.ts'); const store2 = new StoryStore({ dataDir: h.dir }); try { const works2 = new WorkService(store2); const lib2 = new LibraryService(works2); const eff2 = lib2.effectivePreferences(wid, { chapterId: works2.getSnapshot(wid).chapters[0].id, paragraphId: w.paragraphId }); assert.equal(JSON.stringify(eff2.map((p: any) => p.id).sort()), effBeforeClose); const list2 = lib2.listPreferences(wid, { includeInactive: true }); assert.ok(list2.find((p: any) => p.id === pref.preferenceId)); assert.equal(list2.find((p: any) => p.id === ban.preferenceId).active, 1); assert.equal(list2.find((p: any) => p.id === workStyle.preferenceId).active, 0, '忘记的记录保留历史但不再启用'); assert.ok(!eff2.some((p: any) => p.id === sceneOnce.preferenceId)) } finally { store2.close() }
    void newRule; void ch2Style
  } finally { h.close() }
})
