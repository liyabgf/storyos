import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from '../r43/r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
import { send } from '../r43/harness.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'

test('R44-B 保留维度改名、反向改回、撤回立场与按来源重查都进入净变化；改回抵消，旧依据失效且撤销不误改正文', () => {
  const h = makeR43Harness({ postRead: false }); try {
    const w = h.works.createWork({ title: '合成记忆维度净变化' }); const wid = w.workId; const p = w.paragraphId; h.works.saveParagraph(wid, p, '阿复说：我只记得霜降前的备份，却否认霜降后的经历。')
    const a = h.world.createEntity(wid, { kind: 'character', name: '阿复' }).entityId; const b = h.world.createEntity(wid, { kind: 'character', name: '阿原' }).entityId
    const dim = h.r43.openWorld.proposeDimension(wid, { name: '复制体记忆截止', meaning: '复制体只保留霜降前的备份，之后的经历属于原件；两者不能混为一人。', appliesTo: ['复制体', '原件'], validTime: '每次复制时点', unknownPolicy: '未说明即未知', source: 'author', retain: true })
    const existingPos = h.r43.openWorld.addPosition(dim.id, { subjectId: a, holderId: b, stance: 'opposes', valueText: '原件阿原认为复制体没有继承霜降后的经历。', sourceRefs: [{ paragraphId: p, quote: '我只记得霜降前的备份' }] })
    const baseline = Number(h.store.one('SELECT COALESCE(MAX(seq),0) n FROM operations WHERE work_id=?', wid).n); const beforeText = h.works.getSnapshot(wid).chapters[0].paragraphs[0].text
    const renamed = h.r43.openWorld.renameDimension(dim.id, '连续记忆起点'); assert.equal(renamed.version, 2); assert.ok(renamed.opId || h.store.one("SELECT id FROM operations WHERE work_id=? AND type='dimension_rename' ORDER BY seq DESC LIMIT 1", wid))
    let net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, true); assert.ok(net.changes.some((c: any) => c.table === 'custom_dimensions' && c.field === 'name' && c.before === '复制体记忆截止' && c.after === '连续记忆起点')); assert.ok(net.groups.some((g: any) => g.label.includes('自定义维度')))
    h.r43.openWorld.renameDimension(dim.id, '复制体记忆截止'); net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, false, '改名又改回原值应抵消，不发起联合推演'); assert.equal(net.modelCalls, undefined); assert.deepEqual(net.changes, [])
    const fresh = h.r43.openWorld.addPosition(dim.id, { subjectId: a, stance: 'supports', valueText: '阿复只记得霜降前的备份，霜降后没有亲历。', sourceRefs: [{ paragraphId: p, quote: '我只记得霜降前的备份' }] }); net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, true); assert.ok(net.changes.some((c: any) => c.table === 'dimension_positions' && c.id === fresh.id && c.field === 'value_text' && c.after.includes('霜降前')))
    h.r43.openWorld.withdrawPosition(fresh.id, '刚登记又撤回'); net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, false, '新立场在同轮撤回，净变化归零'); assert.equal(h.r43.openWorld.listDimensions(wid)[0].positions.length, 1)
    h.r43.openWorld.withdrawPosition(existingPos.id, '作者不再采用这条相反立场'); net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, true); assert.ok(net.changes.some((c: any) => c.table === 'dimension_positions' && c.id === existingPos.id && c.field === 'status' && c.before === 'active' && c.after === 'withdrawn'))
    const op = h.store.one("SELECT id FROM operations WHERE work_id=? AND type='dimension_position_withdraw' ORDER BY seq DESC LIMIT 1", wid); const undone = h.works.undoOperation(op.id); assert.ok(undone.undoOpId || undone.opId); assert.equal(h.r43.openWorld.getDimension(dim.id).positions.find((x: any) => x.id === existingPos.id).status, 'active', '撤销撤回后原立场仍有效')
    net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.equal(net.hasChanges, false, '撤回后再撤销恢复原值，净变化仍抵消')
    const evidencePos = h.r43.openWorld.addPosition(dim.id, { subjectId: a, stance: 'supports', valueText: '霜降后那段记忆不属于阿复。', sourceRefs: [{ paragraphId: p, quote: '却否认霜降后的经历' }] })
    h.works.saveParagraph(wid, p, '阿复说：我只记得霜降前的备份，不再提霜降后的事。'); const recheck = h.r43.openWorld.recheckDimensionSources(dim.id); assert.ok(recheck.invalidatedPositionIds.includes(evidencePos.id)); const after = h.r43.openWorld.getDimension(dim.id); const stale = after.positions.find((x: any) => x.id === evidencePos.id); assert.equal(stale.status, 'stale'); assert.ok(after.events.some((e: any) => e.kind === 'source_recheck_invalidated')); assert.equal(after.positions.find((x: any) => x.id === existingPos.id).status, 'active', '仍被原句支持的立场不被连带作废')
    net = h.r43.changes.netChanges(wid, { sinceSeq: baseline }); assert.ok(net.changes.some((c: any) => c.table === 'dimension_positions' && c.id === evidencePos.id && c.field === 'status' && c.after === 'stale')); assert.equal(h.r43.openWorld.listDimensions(wid)[0].positions.some((x: any) => x.id === evidencePos.id), false, '失效立场不再作为当前有效依据投放')
    const withdrew = h.r43.openWorld.withdrawDimension(dim.id, '作者结束这个维度'); assert.equal(withdrew.status, 'withdrawn'); assert.equal(h.r43.openWorld.listDimensions(wid).length, 0); assert.equal(h.r43.openWorld.getDimension(dim.id).positions.every((x: any) => x.status === 'withdrawn'), true); assert.ok(h.works.getSnapshot(wid).chapters[0].paragraphs[0].text.includes('只记得霜降前的备份')); void beforeText
  } finally { h.close() }
})
test('R44-B 实际写稿、联合推演与章后阅读按自然要求取得借用方法和乙书保留维度；不相关书不注入整库', async () => {
  const writingModel = new FakeLlm(async (input: any) => {
    const p = String(input.purpose || ''); const msgs = input.messages || []; const hasTool = msgs.some((m: any) => m.role === 'tool')
    if (p.endsWith('candidate_agent')) {
      // R47：自主写稿端自行决定先查获准的方法与维度，再据实际工具回执写出整段成稿。
      if (!hasTool) return { text: '', toolCalls: [{ name: 'storyos_query_methods', arguments: JSON.stringify({ query: '核对复制体霜降前的备份和证词' }), id: 'q_method' }, { name: 'storyos_query_dimensions', arguments: JSON.stringify({ query: '复制体只记得霜降前' }), id: 'q_dim' }] }
      return JSON.stringify({ paragraphs: [{ targetId: targetB, text: '定稿：阿复只记得霜降前的备份，却不把原件在霜降后的经历当作自己的亲历。' }], keepReason: '', note: '依据获准方法与保留维度核对记忆范围，保留未知' })
    }
    return '默认'
  })
  let targetB = ''
  const h = makeR43Harness({ exploreLlm: writingModel, postRead: false }); try {
    // 甲书：只借出抽象方法；人物私稿和偏好不得随行。
    const A = h.works.createWork({ title: '完成的甲书' }).workId; h.works.saveParagraph(A, h.works.getSnapshot(A).chapters[0].paragraphs[0].id, '甲书原文：水下钟楼。')
    h.world.createEntity(A, { kind: 'character', name: '甲书旧人物', summary: 'PRIVATE_A_PROFILE_R44' }); h.library.rememberPreference(A, { kind: 'style_note', content: 'PRIVATE_A_PREF_R44' })
    const method = h.r43.learning.saveMethod(A, { title: '霜降备份交叉核对法', purpose: '核对复制体证词时，先定位霜降前最后一次备份，再审查霜降后的经历归谁。', applicability: '复制体或原件对霜降前后的记忆发生冲突时', materialsNeeded: ['霜降前后的原文', '备份时点与登记记录'], steps: ['先标出霜降前最后一次备份的时间戳', '再并排核对证词发生时间与备份覆盖范围', '把霜降后的原件经历与复制体亲历分开，不互相填补', '证据不足时保留未知，不把可能当事实'], failures: ['把原件的记忆直接算到复制体头上'], counterexamples: ['备份时点缺失时声称复制体一定记得'] })
    // 乙书：保留自定义维度及相反立场；尾注只借方法，不自动获得甲书世界。
    const B = h.works.createWork({ title: '乙书·复制体证词' }).workId; const pB0 = h.works.getSnapshot(B).chapters[0].paragraphs[0].id
    const pbText = '霜降后，阿复在登记署说：“我只记得霜降前的备份，不记得霜降后的事。”登记署却记录：“他昨天来过。”'; h.works.saveParagraph(B, pB0, pbText); targetB = pB0
    const fu = h.world.createEntity(B, { kind: 'character', name: '阿复' }).entityId; const yuan = h.world.createEntity(B, { kind: 'character', name: '阿原' }).entityId; const bureau = h.world.createEntity(B, { kind: 'organization', name: '登记署' }).entityId
    const proposed = h.r43.openWorld.proposeDimension(B, { name: '复制体记忆截止', meaning: '复制体只记得霜降前最后一次备份覆盖的经历，霜降后的经历属于原件，不能当作复制体亲历。', appliesTo: ['复制体', '原件'], validTime: '每次复制发生的时点', unknownPolicy: '未说明是否知道霜降后的事情时保持未知，不默认补全。', source: 'model', sourceRefs: [{ paragraphId: pB0, quote: '我只记得霜降前的备份' }] })
    const dim = h.r43.openWorld.confirmDimension(proposed.id, { authorConfirmed: true }); assert.equal(dim.status, 'active')
    const posSelf = h.r43.openWorld.addPosition(dim.id, { subjectId: fu, holderId: fu, stance: 'supports', valueText: '阿复只记得霜降前的备份，不记得霜降后登记署的谈话。', sourceRefs: [{ paragraphId: pB0, quote: '我只记得霜降前的备份' }] })
    const posLaw = h.r43.openWorld.addPosition(dim.id, { subjectId: fu, holderId: bureau, stance: 'opposes', valueText: '登记署认为，霜降后的到访记录直接指向阿复，不能仅凭记忆截止免除责任。', sourceRefs: [{ paragraphId: pB0, quote: '登记署却记录：“他昨天来过。”' }] }); assert.notEqual(posSelf.id, posLaw.id)
    const borrow = h.r43.learning.grantMethod(method.id, B, 'borrow'); assert.equal(borrow.modeUsed, 'borrow')
    // 写稿：模型自己查询取回的抽象方法与保留维度，草稿/定稿的实际请求都含具体内容。
    const started = h.explore.createBatch({ workId: B, scope: 'paragraph', targetParagraphId: pB0, versions: 1, instruction: '按我们借来的查证方法写这一段候选，把复制体只记得霜降前的立场与另一种解释都保留。' })
    const done = await h.explore.waitForBatch(started.batch.id, 8000); const cid = done.candidates[0].id; assert.equal(done.status, 'done', JSON.stringify(done.candidates[0]))
    const writes = h.store.all("SELECT purpose,request_json FROM llm_calls WHERE candidate_id=? ORDER BY created_at,seq", cid); assert.ok(writes.length >= 2, '写稿端实际查询回执后又调用一次成稿')
    const wrote = JSON.stringify(writes); assert.ok(wrote.includes('霜降备份交叉核对法') && wrote.includes('先标出霜降前最后一次备份的时间戳'), '实际写稿请求带入借用方法的抽象步骤'); assert.ok(wrote.includes('复制体记忆截止') && wrote.includes('霜降后的经历属于原件') && wrote.includes('登记署认为'), '实际写稿请求带入保留维度、未知与相反立场'); assert.ok(!wrote.includes('PRIVATE_A_PROFILE_R44') && !wrote.includes('PRIVATE_A_PREF_R44'))
    const calls = h.store.all('SELECT name,args_json,result_json,is_error FROM tool_calls WHERE candidate_id=? ORDER BY created_at,rowid', cid); const readMethod = calls.find((t: any) => t.name === 'storyos_query_methods'); const readDim = calls.find((t: any) => t.name === 'storyos_query_dimensions'); assert.ok(readMethod && !readMethod.is_error && readMethod.result_json.includes('霜降备份交叉核对法')); assert.ok(readMethod.result_json.includes('先标出霜降前最后一次备份的时间戳')); assert.ok(readDim && !readDim.is_error && readDim.result_json.includes('复制体记忆截止') && readDim.result_json.includes('supports') && readDim.result_json.includes('opposes')); assert.ok(!readMethod.result_json.includes('PRIVATE_A_PROFILE_R44') && !readDim.result_json.includes('PRIVATE_A_PROFILE_R44'))
    assert.match(done.candidates[0].finalText, /阿复只记得霜降前的备份.*不把原件在霜降后的经历当作自己的亲历/)
    // 章后阅读：用同一权限查询，再只核本版最终正文；实际工具回执含方法与维度，结果只引用本版。
    let postRound = 0; const postInputs: string[] = []
    const postHandler = (input: any) => { postRound++; postInputs.push(JSON.stringify(input)); if (postRound === 1) return { toolCalls: [{ name: 'storyos_query_methods', arguments: JSON.stringify({ query: '核对复制体霜降后的证词与备份范围' }), id: 'post_m' }, { name: 'storyos_query_dimensions', arguments: JSON.stringify({ query: '复制体只记得霜降前' }), id: 'post_d' }] }; assert.ok(postInputs[1].includes('先标出霜降前最后一次备份的时间戳') && postInputs[1].includes('霜降后的经历属于原件')) ; return JSON.stringify({ summary: '只把霜降前的备份写成阿复记得的内容，未把霜降后经历当成他的亲历。', changes: [{ kind: 'knowledge', summary: '阿复只记得霜降前的备份，霜降后原件经历未被写成他的亲历。', quote: '阿复只记得霜降前的备份', holders: ['阿复'], readerVisible: true }], noChangeReason: '' }) }; h.queue.push(postHandler, postHandler)
    const toolsBefore = Number(h.store.one('SELECT COUNT(*) n FROM tool_calls WHERE candidate_id IS NULL').n); const analysis = await h.r43.changes.analyzeCandidate(cid); assert.equal(analysis.status, 'done', JSON.stringify(analysis)); assert.equal(analysis.result.changes.length, 1); assert.ok(analysis.result.changes[0].quote.includes('阿复只记得霜降前的备份')); assert.equal(analysis.result.changes[0].paragraphId, pB0); assert.equal(postRound, 2); assert.ok(postInputs[0].includes('借用') && postInputs[0].includes('复制体记忆截止') && postInputs[0].includes('阿复只记得霜降前的备份'))
    const postTools = h.store.all('SELECT name,result_json FROM tool_calls WHERE candidate_id IS NULL ORDER BY created_at,rowid').slice(toolsBefore); assert.ok(postTools.some((t: any) => t.name === 'storyos_query_methods' && t.result_json.includes('霜降备份交叉核对法'))); assert.ok(postTools.some((t: any) => t.name === 'storyos_query_dimensions' && t.result_json.includes('登记署认为'))); assert.ok(!postInputs.join('\n').includes('PRIVATE_A_PROFILE_R44'))
    // 联合推演：新增一条保留维度的立场进入净变化；模型回查刚借来的方法与维度，结论指向具体内容与真实原文依据。
    const baseline = Number(h.store.one('SELECT COALESCE(MAX(seq),0) n FROM operations WHERE work_id=?', B).n)
    const newPos = h.r43.openWorld.addPosition(dim.id, { subjectId: fu, stance: 'supports', valueText: '阿复在霜降后的“记得”只能证明他听说过备份，不能证明他亲历昨晚。', sourceRefs: [{ paragraphId: pB0, quote: '我只记得霜降前的备份' }] })
    let infRound = 0; const infInputs: string[] = []
    const infHandler = (input: any) => { infRound++; infInputs.push(JSON.stringify(input)); if (infRound === 1) return { toolCalls: [{ name: 'storyos_query_methods', arguments: JSON.stringify({ query: '霜降后证词与备份时点核对' }), id: 'inf_m' }, { name: 'storyos_query_dimensions', arguments: JSON.stringify({ query: '复制体只记得霜降前的备份' }), id: 'inf_d' }] }; assert.ok(infInputs[1].includes('先标出霜降前最后一次备份的时间戳')); assert.ok(infInputs[1].includes('不能证明他亲历昨晚')); return JSON.stringify({ summary: '新增立场使霜降后的“记得”只能当作待核对证词。', impacts: [{ title: '霜降后的记得需要核对备份范围', claim: '按借用方法「霜降备份交叉核对法」先标出霜降前最后备份时间戳，再核对证词时间；按保留维度「复制体记忆截止」，霜降后的原件经历不能算复制体亲历，因此不能把“他记得昨晚”直接写成事实，只能保留为待核对证词或传闻。', kind: 'conflict', basis: [{ paragraphId: pB0, quote: '我只记得霜降前的备份' }], alternatives: ['保留原对话，允许阿复只是听说或误记'], counterevidence: [], confidence: 'likely', opportunity: false }], uncertainties: ['原文没有给出备份的精确时间戳'], noMaterialImpact: false }) }; h.queue.push(infHandler, infHandler)
    const inferred = await h.r43.changes.inferCombinedChanges(B, { sinceSeq: baseline, question: '把刚才新增的霜降后立场与借来的方法合在一看看，证词哪里需要处理？' })
    assert.equal(inferred.status, 'done', JSON.stringify(inferred)); assert.equal(inferred.hasChanges, true); assert.equal(infRound, 2); assert.ok(inferred.net.groups.some((g: any) => g.table === 'dimension_positions' && g.id === newPos.id)); assert.ok(infInputs[0].includes('霜降备份交叉核对法') && infInputs[0].includes('复制体记忆截止') && infInputs[0].includes('不能证明他亲历昨晚')); assert.ok(infInputs[1].includes('先标出霜降前最后一次备份的时间戳')); assert.equal(inferred.impacts.length, 1); assert.match(inferred.impacts[0].claim, /霜降备份交叉核对法.*霜降前最后备份时间戳/); assert.match(inferred.impacts[0].claim, /复制体记忆截止.*不能算复制体亲历/); assert.deepEqual(inferred.impacts[0].basis.map((b: any) => b.paragraphId), [pB0]); assert.equal(inferred.impacts[0].basis[0].version, 2); assert.ok(inferred.readToolTrace.some((t: any) => t.name === 'storyos_query_methods' && !t.isError)); assert.ok(inferred.readToolTrace.some((t: any) => t.name === 'storyos_query_dimensions' && !t.isError)); assert.ok(!JSON.stringify(inferred.readToolTrace).includes('PRIVATE_A_PROFILE_R44')); assert.equal(h.works.getSnapshot(B).chapters[0].paragraphs[0].text, pbText, '推演和写作均不改正式正文')
  } finally { h.close() }
  // 无关书：没有借用方法、没有保留维度，不把别的书或整库内容注入请求。
  const h2 = makeR43Harness({ postRead: false }); try {
    const C = h2.works.createWork({ title: '无关旅店' }).workId; const pC = h2.works.getSnapshot(C).chapters[0].paragraphs[0].id; h2.works.saveParagraph(C, pC, '旅店前台只留着一把铜钥匙。'); h2.world.createEntity(C, { kind: 'character', name: '旅店老板', summary: 'PRIVATE_C_PROFILE_R44' }); const mat = h2.library.addMaterial({ workId: C, title: '无关剪报', kind: 'note', body: 'PRIVATE_C_BODY_R44 只记录旅店钥匙丢失。' })
    const run = h2.explore.createBatch({ workId: C, scope: 'paragraph', targetParagraphId: pC, versions: 1, instruction: '安静地续写一句旅店钥匙的描写，只形成候选。' }); const out = await h2.explore.waitForBatch(run.batch.id, 8000); assert.equal(out.status, 'done')
    const allRequests = JSON.stringify((h2.explore.llm as any).calls.map((c: any) => c.input)); for (const secret of ['PRIVATE_A_PROFILE_R44', 'PRIVATE_A_PREF_R44', 'PRIVATE_C_BODY_R44', '霜降备份交叉核对法', '复制体记忆截止', '登记署认为', '先标出霜降前最后一次备份的时间戳']) assert.ok(!allRequests.includes(secret), '不相关请求不应出现：' + secret); assert.ok(allRequests.includes('旅店前台只留着一把铜钥匙')); assert.ok(!allRequests.includes('【作者已保留的本书维度')); assert.ok(!allRequests.includes('【作者已获准用于本书的抽象方法')); void mat
  } finally { h2.close() }
})
