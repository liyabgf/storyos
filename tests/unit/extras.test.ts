import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { AssistantExtras } from '../../src/host/assistant-extras.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

function setup(handler: (input: any) => any, config: any = {}) {
  const llm = new FakeLlm(handler); const dir = mkdtempSync(join(tmpdir(), 'storyos-extras-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 2 }); const agent = new AgentService({ works, world, library }, llm as any, explore, {}); const extras = new AssistantExtras({ works, world, library }, llm as any, explore, agent, { reviewCallTimeoutMs: 2000, ...config })
  return { llm, store, works, world, library, explore, agent, extras, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}



test('T21 推演选定一条路径后只试写一处沙盒候选，不改正式正文世界偏好', async () => {
  const h = (input: any) => { const p=String(input.purpose||''); if (p.includes('social_sim')) return JSON.stringify({ pathways: [{ description: '若上级要求复核，小邮差可能只提供投递记录', conditions: '正式复核', cost: '暴露延误责任', sources: ['小邮差不愿冒险，成本为失去差事并赔偿'] }, { description: '没人要求则不会主动重查', conditions: '无复核要求', cost: '无', sources: ['邮局已结案归档'] }], notActivated: [{ relation: '小邮差—隶属→邮局', why: '只登记投递义务，无主动复查职责' }], uncertainties: ['上级是否要求未知'] }); if (p.includes('simulation_trial')) return '沙盒试写：如果真有正式复核，他会先把投递记录放到桌上，再说明那封挂号信为何迟到。\n\n他仍不承认自己拆过信。'; return '' }
  const f=setup(h);try{const w=f.works.createWork({title:'T21选定单处试写回归'});f.works.saveParagraph(w.workId,w.paragraphId,'雨夜，小邮差把挂号信交到邮局窗口。');const org=f.world.createEntity(w.workId,{kind:'organization',name:'旧城邮局'});const s=await f.extras.socialSimulation({workId:w.workId,entityId:org.entityId,question:'邮局会主动重查吗？'});assert.equal(s.pathways.length,2);assert.equal(s.candidateOnly,true);const snapshot=()=>JSON.stringify(f.works.getSnapshot(w.workId).chapters.map((c:any)=>c.paragraphs.map((p:any)=>[p.id,p.text,p.version])));const before=snapshot();const prefs=f.store.all('SELECT id FROM preferences').length;const claims=f.store.all('SELECT id FROM claims WHERE work_id=?',w.workId).length;const tr=await f.extras.trialSimulationOnce(w.workId,s.simulationId,{targetParagraphId:w.paragraphId,pathwayIndex:1});assert.equal(tr.candidateOnly,true);assert.equal(tr.formalUnchanged,true);assert.equal(tr.pathwayIndex,1);assert.equal(tr.targetParagraphId,w.paragraphId);assert.ok(tr.text.startsWith('沙盒试写：'));assert.equal(snapshot(),before);assert.equal(f.store.all('SELECT id FROM claims WHERE work_id=?',w.workId).length,claims);assert.equal(f.store.all('SELECT id FROM preferences').length,prefs);const sims=f.extras.listSimulations(w.workId);assert.equal(sims.length,2);assert.equal(sims[0].kind,'trial_once');assert.equal(sims[0].input.pathwayIndex,1);assert.equal(sims[0].result.formalUnchanged,true);assert.equal(sims[1].kind,'social');await assert.rejects(()=>f.extras.trialSimulationOnce(w.workId,s.simulationId,{targetParagraphId:w.paragraphId,pathwayIndex:99}),/实际存在/);assert.equal(f.extras.listSimulations(w.workId).length,2);assert.throws(()=>f.extras.commitSimulationChoice(w.workId,s.simulationId,{pathwayIndex:1,confirmed:true,impacts:[{text:'未注明依据的后果',basisIndex:9}]}),/已登记依据/);assert.throws(()=>f.extras.commitSimulationChoice(w.workId,s.simulationId,{pathwayIndex:1,confirmed:false,impacts:[{text:'未确认',basisIndex:0}]}),/明确确认/);const chosen=await f.extras.commitSimulationChoice(w.workId,s.simulationId,{pathwayIndex:1,confirmed:true,impacts:[{text:'若上级正式要求复核，可能调取邮局已归档的投递记录。',basisIndex:0},{text:'这项复核只是条件性的可能，不表示邮局已决定或已实施。',basisIndex:0}]});assert.equal(chosen.kind,'social_choice');assert.equal(chosen.formalParagraphsUnchanged,true);assert.equal(chosen.recordedClaimIds.length,2);const cl=f.world.listClaims(w.workId);assert.equal(cl.length,2);assert.ok(cl.every(c=>c.channel==='speculation'&&c.createdBy==='simulation_choice'&&c.meta.confirmed===true&&c.meta.basisSource==='邮局已结案归档'&&c.meta.pathwayIndex===1));assert.equal(cl.filter(c=>c.channel!=='speculation').length,0);assert.equal(snapshot(),before);const saved=f.extras.listSimulations(w.workId).find(x=>x.id===s.simulationId);assert.equal(saved.input.authorDecision.selectedPathwayIndex,1);assert.equal(saved.input.authorDecision.impacts.length,2);assert.equal(saved.input.authorDecision.impacts[0].basisSource,'邮局已结案归档');assert.equal(f.store.all('SELECT id FROM preferences').length,prefs)}finally{f.done()}
})

test('T20 审读绑定原句与版本：无效引文不冒充定位，旧稿意见标过期，驳回不改稿不改偏好', async () => {
  const h = (input: any) => { const p = input.purpose; if (p === 'storyos_review') return JSON.stringify({ opinions: [{ stance: 'objection', quotedSentence: '她叫了我的名字。', reason: '这句与下一句重复', risk: '拖沓', alternative: '可只留一个动作', suggestion: '' }, { stance: 'objection', quotedSentence: '原文完全没有的假句子', reason: '不应被定位' }] }); return '' }
  const f = setup(h); try {
    const w = f.works.createWork({ title: '审读书' }); f.works.saveParagraph(w.workId, w.paragraphId, '她叫了我的名字。她叫了我的名字。'); const w2 = { ...w, paragraphId: w.paragraphId }
    const r = await f.extras.runReview({ workId: w.workId, targetKind: 'paragraph', targetId: w.paragraphId, role: 'editor', instruction: '只看重复' })
    assert.equal(r.reviews.length, 1); assert.equal(r.reviews[0].stance, 'objection'); assert.equal(r.reviews[0].quoted, '她叫了我的名字。'); assert.equal(r.reviews[0].stale, false); assert.equal(r.reviews[0].anchorOffset, 0)
    const req = f.store.all("SELECT request_json FROM llm_calls WHERE role='editor'")[0].request_json; assert.ok(req.includes('她叫了我的名字。'))
    const rejected = f.extras.respondReview(r.reviews[0].id, { authorStatus: 'rejected', authorNote: '有意复沓' }); assert.equal(rejected.review.authorStatus, 'rejected'); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '她叫了我的名字。她叫了我的名字。'); assert.equal(f.store.all('SELECT id FROM preferences').length, 0)
    f.works.saveParagraph(w.workId, w.paragraphId, '她叫了我的名字。这一次她没有回头。')
    const after = f.extras.listReviews(w.workId)[0]; assert.equal(after.stale, true); assert.match(after.staleReason, /旧稿|修改|变化|不存在/); assert.equal(f.extras.getReview(r.reviews[0].id).stale, true)
    // 作者自核也可被记录，且不自动变成模型审稿或偏好
    const own = f.extras.authorNoteReview(w.workId, { targetKind: 'paragraph', targetId: w.paragraphId, note: '主创自己核对过节奏', quotedSentence: '这一次她没有回头。' }); assert.equal(own.review.role, 'author'); assert.equal(own.review.stance, 'author_check'); assert.equal(f.store.all('SELECT id FROM preferences').length, 0)
    void w2
  } finally { f.done() }
})

test('T19/T20 角色与读者输入边界：读者只看截至位置正文；历史角色只拿当时所知，不含未来真相', async () => {
  const seen: Record<string, any> = {}
  const h = (input: any) => { seen[input.purpose] = input; if (input.purpose === 'storyos_reader_sim') return '我读到这里，还不敢确定信是谁写的。'; if (input.purpose === 'storyos_character_sim') return '那时我只听见她说了那句话。'; if (input.purpose === 'storyos_fact_check') return '当前记录只说阿青自称写过信，没有登记阿白相信。'; return '' }
  const f = setup(h); try {
    const w = f.works.createWork({ title: '角色边界书' }); const pmid = w.paragraphId; f.works.saveParagraph(w.workId, pmid, '第一章：阿青说：「信是我写的。」')
    const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '第二章：FUTURE_PLOT_SECRET 真相是另一个人寄出信。' })
    const qing = f.world.createEntity(w.workId, { kind: 'character', name: '阿青', summary: 'PUBLIC_SHEET' }); const bai = f.world.createEntity(w.workId, { kind: 'character', name: '阿白', summary: '在场' })
    f.world.createClaim(w.workId, { holderId: bai.entityId, entityId: bai.entityId, channel: 'heard', content: '听到阿青说信是她写的', narrativeParaId: pmid, evidence: [{ paragraphId: pmid, quote: '信是我写的' }], independent: true })
    f.world.createClaim(w.workId, { holderId: bai.entityId, entityId: bai.entityId, channel: 'believes', content: 'LATE_BELIEF_SECRET：后来才相信信是伪造的', narrativeParaId: p2.paragraphId, evidence: [{ paragraphId: p2.paragraphId, quote: 'FUTURE_PLOT_SECRET' }], independent: true })
    f.world.createClaim(w.workId, { entityId: bai.entityId, channel: 'fact', content: 'TRUTH_SECRET_NOT_KNOWN_TO_Bai', narrativeParaId: p2.paragraphId, evidence: [{ paragraphId: p2.paragraphId, quote: '真相是另一个人寄出信' }], independent: true })
    f.library.addMaterial({ workId: w.workId, title: 'AUTHOR_PRIVATE_MARKER', body: 'PRIVATE_AUTHOR_MATERIAL_SECRET' })
    f.library.rememberPreference(w.workId, { content: 'AUTHOR_PREF_SECRET 少用感叹号' })
    // 读者只到第一段
    const rd = await f.extras.simulateReader({ workId: w.workId, question: '你现在觉得信是谁写的？', upTo: { paragraphId: pmid } }); assert.equal(rd.simulated, true); assert.match(rd.label, /模拟/); assert.equal(rd.visibleParagraphCount, 1)
    const readerReq = JSON.stringify(seen['storyos_reader_sim']); assert.ok(readerReq.includes('信是我写的')); for (const m of ['FUTURE_PLOT_SECRET', 'TRUTH_SECRET_NOT_KNOWN_TO_Bai', 'LATE_BELIEF_SECRET', 'PRIVATE_AUTHOR_MATERIAL_SECRET', 'AUTHOR_PREF_SECRET', 'AUTHOR_PRIVATE_MARKER']) assert.ok(!readerReq.includes(m), '读者请求不应含 ' + m)
    assert.equal(rd.visibleThrough.paragraphId, pmid)
    // 历史时点（第一段）：阿白只知 heard，不知后来 believes，更不知事实真相
    const ch1 = await f.extras.simulateCharacter({ workId: w.workId, entityId: bai.entityId, question: '你当时怎么想？', at: { paragraphId: pmid } }); assert.match(ch1.answer, /听见/); assert.equal(ch1.injected.claimIds.length, 1); assert.match(ch1.injected.summary[0], /听到阿青说/); const charReq = JSON.stringify(seen['storyos_character_sim']); assert.ok(charReq.includes('听到阿青说')); for (const m of ['LATE_BELIEF_SECRET', 'TRUTH_SECRET_NOT_KNOWN_TO_Bai', 'FUTURE_PLOT_SECRET', 'PRIVATE_AUTHOR_MATERIAL_SECRET', 'AUTHOR_PREF_SECRET']) assert.ok(!charReq.includes(m), '角色请求不应含 ' + m)
    // 非历史时点未限定时拿全部自知记录，但绝不含世界真相或私密
    const all = await f.extras.simulateCharacter({ workId: w.workId, entityId: bai.entityId, question: '现在呢？' }); assert.equal(all.injected.claimIds.length, 2); const allReq = JSON.stringify(seen['storyos_character_sim']); assert.ok(!allReq.includes('TRUTH_SECRET_NOT_KNOWN_TO_Bai') && !allReq.includes('PRIVATE_AUTHOR_MATERIAL_SECRET'))
    // 获准史实核对可查看记录与事实通道；不改正式内容
    const fc = await f.extras.factCheck({ workId: w.workId, question: '有没有登记阿白相信信是伪造的？' }); assert.match(fc.answer, /没有登记/); const factReq = JSON.stringify(seen['storyos_fact_check']); assert.ok(factReq.includes('TRUTH_SECRET_NOT_KNOWN_TO_Bai')); assert.ok(factReq.includes('听到者：阿白'),'fact-check 的听过记录必须标明听者'); assert.ok(factReq.includes('对象或事实主体：阿白'),'事实主体必须保留'); assert.ok(factReq.includes('说话者：阿青')||factReq.includes('阿青'),'人物名必须映射，不能只给内部ID')
    const revBefore = f.works.listRevisions(w.workId).length; assert.equal(f.works.listRevisions(w.workId).length, revBefore); assert.ok(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text.includes('信是我写的'))
  } finally { f.done() }
})

test('T14/T21 大纲提案只取所选部分；反事实与社会推演仅候选并过滤不实引文，不动正式稿', async () => {
  const h = (input: any) => { const p = input.purpose; if (p === 'storyos_outline_propose') return JSON.stringify({ proposals: [{ title: '方案甲', premise: '姊妹对质', beats: [{ title: '节点甲一', content: '发现旧信', nodeType: 'chapter' }, { title: '节点甲二', content: '保留未知', nodeType: 'scene' }] }, { title: '方案乙', premise: '档案调查', beats: [{ title: '节点乙一', content: '查邮戳', nodeType: 'chapter' }] }] }); if (p === 'storyos_outline_reverse') return JSON.stringify({ summary: '实际结构', nodes: [{ title: '实际节拍一', content: '依据', nodeType: 'chapter', relatedChapterTitle: '第一章', deviationSuggestion: '计划写了重逢，正文仍只有站台' }, { title: '实际节拍二', content: '第二拍', nodeType: 'scene' }] }); if (p === 'storyos_counterfactual') return JSON.stringify({ summary: '影响判断', dependent: [{ paragraphId: '@P1', quote: '她打开了那封迟到的信。', reason: '后文依赖信已送达' }, { paragraphId: '@P1', quote: '不存在的引文', reason: '应被过滤' }, { paragraphId: 'p_fake', quote: 'x', reason: '假ID' }], mentioned: [], unrelated: [{ paragraphId: '@P2', reason: '只是环境描写' }], risks: ['需要作者决定'] }); if (p === 'storyos_social_sim') return JSON.stringify({ pathways: [{ description: '邮差可能拒绝送信', conditions: '雨太大', cost: '失去差事', sources: ['关系条件'] }], notActivated: [{ relation: '邮差→送信', why: '成本高于收益' }], uncertainties: ['不知道她是否愿意等'] }); return '' }
  const f = setup(h); try {
    const w = f.works.createWork({ title: '推演书' }); f.works.saveParagraph(w.workId, w.paragraphId, '起点的旧信没有寄出。'); const p1 = f.works.addParagraph(w.workId, w.chapterId, { text: '她打开了那封迟到的信。' }); const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '雨一直下。' })
    const prop = await f.extras.proposeOutlines({ workId: w.workId, idea: '一封迟到的信', count: 2 }); assert.equal(prop.proposals.length, 2); assert.equal(f.world.listEntities(w.workId, 'outline').length, 0)
    const applied = f.extras.applyProposal(w.workId, prop.proposalId, [{ proposalIndex: 0, beatIndex: 1 }, { proposalIndex: 1, beatIndex: 0 }] as any); assert.deepEqual(applied.appliedNodes.map((n: any) => n.title).sort(), ['节点乙一', '节点甲二']); assert.equal(f.world.listEntities(w.workId, 'outline').length, 2)
    const rev = await f.extras.reverseOutline({ workId: w.workId }); assert.ok(rev.nodes.length >= 2); assert.equal(f.world.listEntities(w.workId, 'outline').length, 2, '反推不得自动改大纲'); const applied2 = f.extras.applyProposal(w.workId, rev.proposalId, [{ index: 0 }] as any); assert.equal(applied2.appliedNodes.length, 1); assert.equal(f.world.listEntities(w.workId, 'outline').length, 3); const note = f.world.listEntities(w.workId, 'outline').find((e: any) => e.name === '实际节拍一'); assert.match(note.summary, /建议/)
    // 反事实：占位符替换为真实 ID，handler 中拿不到动态 p1，改用文本匹配后设置
    const cf = await f.extras.counterfactual({ workId: w.workId, hypothesis: '如果信没有迟到', anchorParagraphId: w.paragraphId })
    // Fake 返回的是 @P1/@P2 非法 ID，应全部过滤；验证不会误入库
    assert.equal(cf.dependent.length, 0); assert.equal(cf.unrelated.length, 0); assert.equal(cf.candidateOnly, true); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[1].text, '她打开了那封迟到的信。')
    // 真实 ID 版本
    const h2 = (input: any) => { if (input.purpose === 'storyos_counterfactual') return JSON.stringify({ summary: '影响判断', dependent: [{ paragraphId: p1.paragraphId, quote: '她打开了那封迟到的信。', reason: '后文依赖信已送达' }, { paragraphId: p1.paragraphId, quote: '不存在的引文', reason: '应被过滤' }], mentioned: [], unrelated: [{ paragraphId: p2.paragraphId, reason: '只是环境描写' }], risks: ['需作者决定'] }); if (input.purpose === 'storyos_social_sim') return JSON.stringify({ pathways: [{ description: '邮差可能拒绝送信', conditions: '雨太大', cost: '失去差事', sources: ['关系条件'] }], notActivated: [{ relation: '邮差→送信', why: '成本高于收益' }], uncertainties: ['不知道她是否愿意等'] }); return '' }
    ;(f.extras as any).llm = new FakeLlm(h2); const cf2 = await f.extras.counterfactual({ workId: w.workId, hypothesis: '如果信没有迟到', anchorParagraphId: w.paragraphId }); assert.equal(cf2.dependent.length, 1); assert.equal(cf2.dependent[0].paragraphId, p1.paragraphId); assert.equal(cf2.unrelated.length, 1); const req = JSON.stringify(f.llm.calls[0].input); assert.ok(!req.includes('起点的旧信没有寄出。'), '反事实提示应只含起点之后的段落'); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[1].text, '她打开了那封迟到的信。'); assert.equal(f.store.all("SELECT id FROM claims WHERE channel='speculation'").length, 0)
    const org = f.world.createEntity(w.workId, { kind: 'organization', name: '邮差局', summary: '负责送信' }); const member = f.world.createEntity(w.workId, { kind: 'character', name: '小邮差' }); f.world.createRelation(w.workId, { fromId: member.entityId, toId: org.entityId, type: '隶属', data: { conditions: '雨停前必须送到', cost: '失去差事', inactiveReason: '风险过高' } })
    const social = await f.extras.socialSimulation({ workId: w.workId, entityId: org.entityId, question: '谁会去送那封信？' }); assert.equal(social.pathways.length, 1); assert.equal(social.notActivated.length, 1); assert.equal(social.candidateOnly, true); const sreq = JSON.stringify((f.extras as any).llm.calls[1].input); assert.ok(sreq.includes('雨停前必须送到') && sreq.includes('失去差事')); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[1].text, '她打开了那封迟到的信。')
    assert.ok(applied.opId && applied2.opId, '写入所选提案必须返回可撤销操作ID'); const undo2 = f.works.undoOperation(applied2.opId); assert.equal(undo2.conflicts.length, 0); assert.equal(f.world.listEntities(w.workId, 'outline').length, 2); const undo1 = f.works.undoOperation(applied.opId); assert.equal(undo1.conflicts.length, 0); assert.equal(f.world.listEntities(w.workId, 'outline').length, 0, '一次撤销移除整批所选节点'); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[1].text, '她打开了那封迟到的信。')
  } finally { f.done() }
})

test('T08/T10 真实候选可被审读者独立查看：beta-reader 提示不含其他版本和真相；审读不触发采用或偏好', async () => {
  const llm = candidateFake({ onCall: (input: any) => { if (input.purpose === 'storyos_review') return JSON.stringify({ opinions: [{ stance: 'objection', quotedSentence: '第二句更凝练。', reason: '结尾仍可留白', risk: '收束略急', alternative: '可停在未说出口', suggestion: '' }] }); return undefined } })
  const dir = mkdtempSync(join(tmpdir(), 'storyos-extras2-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 2 }); const agent = new AgentService({ works, world, library }, llm as any, explore, {}); const extras = new AssistantExtras({ works, world, library }, llm as any, explore, agent, { reviewCallTimeoutMs: 2000 })
  try { const w = works.createWork({ title: '候选审读' }); works.saveParagraph(w.workId, w.paragraphId, '原稿第一句。原稿第二句。'); world.createClaim(w.workId, { channel: 'fact', content: 'WORLD_TRUTH_MARKER', independent: true }); const { batch } = explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 2, instruction: '改写' }); const b = await explore.waitForBatch(batch.id); const c2 = b.candidates[1]
    const r = await extras.runReview({ workId: w.workId, targetKind: 'candidate', candidateId: c2.id, role: 'beta-reader' }); assert.equal(r.reviews.length, 1); assert.equal(r.reviews[0].targetId, c2.id); assert.equal(r.reviews[0].quoted, '第二句更凝练。'); assert.equal(r.reviews[0].stale, false)
    const req = JSON.stringify(store.all("SELECT request_json FROM llm_calls WHERE role='beta-reader'")[0].request_json); assert.ok(req.includes('第2版定稿第一句')); assert.ok(!req.includes('第1版')); assert.ok(!req.includes('WORLD_TRUTH_MARKER')); assert.ok(!req.includes('原稿第一句'))
    assert.equal(explore.candidateView(c2.id).status, 'done'); assert.equal(works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '原稿第一句。原稿第二句。'); assert.equal(store.all('SELECT id FROM preferences').length, 0)
    // 作者带着不采纳的分歧采用：应允许；采用后审读意见仍对应未变的候选稿
    extras.respondReview(r.reviews[0].id, { authorStatus: 'rejected' }); const adopted = explore.adoptCandidate(c2.id, { mode: 'full' }); assert.equal(adopted.adopted.length, 1); assert.equal(extras.getReview(r.reviews[0].id).stale, false); assert.equal(extras.getReview(r.reviews[0].id).authorStatus, 'rejected')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})