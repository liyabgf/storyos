import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService, renderPreferencesPrompt } from '../../src/domain/library-service.ts'
import { ProposalService } from '../../src/domain/proposal-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { AssistantExtras } from '../../src/host/assistant-extras.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'
import { parseManuscript } from '../../src/domain/text.ts'
import { FakeLlm, candidateFake, waitUntil } from '../helpers/fake-llm.ts'

function fresh(llm: any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-c-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm, { maxConcurrentCandidates: 1, candidateCallTimeoutMs: 5000, ...config }); const agent = new AgentService({ works, world, library }, llm, explore, { maxChatToolRounds: 8, ...config }); const extras = new AssistantExtras({ works, world, library }, llm, explore, agent, config); agent.extras = extras
  return { dir, store, works, world, library, explore, agent, extras, done() { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}
async function waitRun(agent: any, runId: string) { await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown'].includes(agent.store.one('SELECT status FROM runs WHERE id=?', runId)?.status)); return agent.getRun(runId) }
function requestText(call: any): string { const i = call.input || call; return JSON.stringify({ system: i.system, messages: i.messages }) }
function allText(call: any): string { return JSON.stringify(call.input || call) }

test('C1 三入口统一偏好语义：禁用/偏爱同词、范文/反例、改前改后都进入真实请求且反例不被当范文', async () => {
  const cand = candidateFake(); const seen: any[] = []
  const llm = new FakeLlm((input: any, idx: number) => { seen.push(input); const p = String(input.purpose || ''); if (p === 'storyos_chat' || p === 'storyos_chat_tool_round') return { text: '先谈谈修改方向，不改正文。', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }; if (p.includes('candidate_')) return cand.handler(input, idx, cand as any); return JSON.stringify({ opinions: [] }) })
  const f = fresh(llm); try {
    const w = f.works.createWork({ title: '偏好语义合成甲' }); const text = '雨忽然停了。她把伞靠在旧站台边。'; f.works.saveParagraph(w.workId, w.paragraphId, text); f.works.processPendingSync(w.workId); const pid = w.paragraphId
    const other = f.works.createWork({ title: '偏好语义合成乙' }); f.works.saveParagraph(other.workId, other.paragraphId, '乙书原文。')
    const prefs = [
      { kind: 'ban_expression', content: '忽然' }, { kind: 'prefer_expression', content: '陡然' }, { kind: 'example', content: '范例原句：雨脚斜斜地钉在站台边。' }, { kind: 'counterexample', content: '反例原句：她的心像被雷劈中。' }, { kind: 'before_after', content: '少解释情绪', beforeText: '她很害怕。', afterText: '她把钥匙攥进掌心。' }
    ]
    for (const p of prefs) f.library.rememberPreference(w.workId, p as any)
    const prompt = renderPreferencesPrompt(f.library.effectivePreferences(w.workId))
    assert.ok(prompt.includes('禁用表达：「忽然」')); assert.ok(prompt.includes('偏爱表达：「陡然」')); assert.ok(prompt.includes('反例（明确不要仿写这种写法）：「反例原句：她的心像被雷劈中。」')); assert.ok(prompt.includes('范例（正向参考其写法') && prompt.includes('改前「她很害怕。」→改后「她把钥匙攥进掌心。」'))
    // 入口 1：主对话真实请求
    const sent = f.agent.sendChat({ workId: w.workId, currentParagraphId: pid, text: '先聊聊这段可怎么改，只给建议，别动正文。' }); const r = await waitRun(f.agent, sent.runId); assert.equal(r.status, 'done', r.error); const chatReq = seen.find(x => x.purpose === 'storyos_chat'); const chatText = allText(chatReq)
    // 入口 2：独立候选真实请求
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: pid, versions: 1, instruction: '只改一句，保持克制。' }); const b = await f.explore.waitForBatch(batch.id, 5000); assert.equal(b.status, 'done'); const candCalls = seen.filter(x => String(x.purpose).includes('candidate_')); assert.equal(candCalls.length, 1, '单段自主写稿实际只调用一次'); const candReqText = candCalls.map(allText).join('\n')
    // 入口 3：专业审稿真实请求
    await f.extras.runReview({ workId: w.workId, targetKind: 'paragraph', targetId: pid, role: 'editor', instruction: '看一次表达是否克制' }); const reviewCall = seen.find(x => String(x.purpose).includes('review')); assert.ok(reviewCall); const reviewText = allText(reviewCall)
    for (const [label, txt] of [['主对话', chatText], ['候选', candReqText], ['专业审稿', reviewText]] as any[]) {
      for (const must of ['禁用表达：「忽然」', '偏爱表达：「陡然」', '反例（明确不要仿写这种写法）：「反例原句：她的心像被雷劈中。」', '范例（正向参考其写法', '改前「她很害怕。」→改后「她把钥匙攥进掌心。」']) assert.ok(txt.includes(must), label + ' 缺少统一语义：' + must)
      assert.ok(!txt.includes('乙书原文'), label + ' 不得带入另一书')
    }
  } finally { f.done() }
})

test('C3 新会话不默认带入旧候选全文；点名才只读指定句段；弃稿不默认取用；会话按书归属', async () => {
  const llm = new FakeLlm(() => ({ text: '收到。' })); const f = fresh(llm); try {
    const w = f.works.createWork({ title: '候选污染合成' }); f.works.saveParagraph(w.workId, w.paragraphId, '雨落在旧站台。'); llm.handler = candidateFake().handler
    const { batch } = f.explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 3, instruction: '三版独立试写' }); const b = await f.explore.waitForBatch(batch.id, 8000); assert.equal(b.status, 'done'); const finals = b.candidates.map((c: any) => c.finalText); assert.equal(new Set(finals).size, 3)
    // 默认无关新对话：真实请求不含任何候选成稿/提纲/草稿。
    llm.handler = () => ({ text: '天气确实不错。' }); llm.calls.length = 0
    const cNew = f.agent.createConversation({ title: '新会话', workId: w.workId }); const s1 = f.agent.sendChat({ conversationId: cNew.id, workId: w.workId, text: '今天天气不错，只是聊聊。' }); assert.equal((await waitRun(f.agent, s1.runId)).status, 'done'); const firstReq = allText(llm.calls.find(c => c.purpose === 'storyos_chat')?.input); assert.ok(!firstReq.includes('定稿第一句') && !firstReq.includes('较平实') && !firstReq.includes('构思提纲'), '默认请求不得夹带旧候选全文/草稿'); assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '雨落在旧站台。')
    // 点名第二版最后一句：模型只调用只读工具取该句；返回与下一次请求只有该片段，没有同批其他版本全文。
    llm.calls.length = 0; let chatTurn = 0; llm.handler = (input: any) => { if (input.purpose === 'storyos_chat') { chatTurn++; if (chatTurn === 1) return { toolCalls: [{ id: 'call_read_last', name: 'storyos_read_candidate', arguments: JSON.stringify({ idx: 2, part: 'last-sentence' }) }], usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } } return { text: '第二版最后一句是「第二句更凝练。」——仅作查看，未改正文。', usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 } } }
    const s2 = f.agent.sendChat({ conversationId: cNew.id, workId: w.workId, text: '只看看第二版最后一句是什么，不要改任何东西。' }); const r2 = await waitRun(f.agent, s2.runId); assert.equal(r2.status, 'done', r2.error); assert.equal(r2.toolCalls.length, 1); const tc = r2.toolCalls[0]; assert.equal(tc.name, 'storyos_read_candidate'); assert.equal(tc.isError, false); assert.equal(tc.result.excerpt, '第二句更凝练。'); assert.equal(tc.result.finalText, undefined); assert.equal(tc.result.part, 'last-sentence'); assert.ok(!JSON.stringify(tc.result).includes('较平实') && !JSON.stringify(tc.result).includes('第1版') && !JSON.stringify(tc.result).includes('第3版'))
    const chatCalls = llm.calls.filter(c => String(c.purpose).startsWith('storyos_chat')); assert.equal(chatCalls.length, 2); const toolReturned = allText(chatCalls[1].input); assert.ok(toolReturned.includes('第二句更凝练。') && !toolReturned.includes('较平实') && !toolReturned.includes('第1版定稿') && !toolReturned.includes('第3版定稿'), '工具回传只含点名句段')
    // 默认/列表隔离：A 会话不出现在 B 书列表；B 书不能向 A 会话发送；无归属会话归书外桶。
    const wb = f.works.createWork({ title: '候选污染合成乙' }); const outside = f.agent.createConversation({ title: '书外聊', workId: null }); const ca = f.agent.listConversations({ workId: w.workId }).map((c: any) => c.id), cb = f.agent.listConversations({ workId: wb.workId }).map((c: any) => c.id), co = f.agent.listConversations({ workId: null }).map((c: any) => c.id)
    assert.ok(ca.includes(cNew.id) && !cb.includes(cNew.id) && !co.includes(cNew.id)); assert.ok(co.includes(outside.id) && !ca.includes(outside.id)); assert.throws(() => f.agent.sendChat({ conversationId: cNew.id, workId: wb.workId, text: '越界发送' }), (e: any) => e.code === 'CONVERSATION_SCOPE_MISMATCH')
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '雨落在旧站台。')
  } finally { f.done() }
})

test('C4 因果追因只沿明确有向因果且证据有效；普通/无向/阻断/未满足条件/未到时点单列，时点与版本可验', async () => {
  const f = fresh(new FakeLlm(() => ({ text: '' }))); try {
    const w = f.works.createWork({ title: '因果语义合成' }); const p1 = w.paragraphId; f.works.saveParagraph(w.workId, p1, '旧约被毁，信标无人维护。'); const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '信标熄灭后，钟差没有复核，最终钟声提前。' }).paragraphId
    const e = (name: string) => f.world.createEntity(w.workId, { kind: 'event', name }).entityId
    const a = e('旧约被毁'), b = e('信标无人维护'), c = e('终钟提前'), x = e('无关花瓣'), y = e('旁人的传闻'), z = e('守塔人离岗'), q = e('潮水上涨'), ww = e('尚未发生的因')
    const r1 = f.world.createRelation(w.workId, { fromId: a, toId: b, type: '导致', semantic: 'causal', sourceParagraphId: p1 }).relationId
    const r2 = f.world.createRelation(w.workId, { fromId: b, toId: c, type: '导致', semantic: 'causal', sourceParagraphId: p2, data: { conditions: '信标熄灭后', activated: true, cost: '守塔人失去一份补给', validFromPos: 100, validToPos: 500, consequences: '钟声逐日提前' } }).relationId
    const assoc = f.world.createRelation(w.workId, { fromId: x, toId: c, type: '飘落时看见', data: {} }).relationId
    const undir = f.world.createRelation(w.workId, { fromId: y, toId: c, type: '相似', directed: false, semantic: 'causal' }).relationId
    const blocked = f.world.createRelation(w.workId, { fromId: z, toId: c, type: '导致', semantic: 'causal', data: { inactiveReason: '守塔人始终没有离岗' } }).relationId
    const conditional = f.world.createRelation(w.workId, { fromId: q, toId: c, type: '导致', semantic: 'causal', data: { conditions: '必须恰逢大潮', activated: false } }).relationId
    const notYet = f.world.createRelation(w.workId, { fromId: ww, toId: c, type: '导致', semantic: 'causal', data: { validFromPos: 900 } }).relationId
    const traceTool = buildReadTools({ works: f.works, world: f.world, library: f.library } as any, w.workId, { role: 'lead' }).find((t: any) => t.name === 'storyos_trace_causal_chain')!
    let res: any = await traceTool.handler({ effectName: '终钟提前', maxHops: 4, asOfPos: 200 }); assert.equal(res.found, true); assert.equal(res.trace.upstreamChains.length, 2, '只有 A→B→C 两条明确、生效、有据的有向因果'); const longest = res.trace.upstreamChains.find((x: any) => x.hops === 2); assert.deepEqual(longest.steps.map((s: any) => s.relationId), [r1, r2]); assert.equal(longest.steps[1].condition, '信标熄灭后'); assert.equal(longest.steps[1].cost, '守塔人失去一份补给'); assert.equal(longest.steps[1].consequences, '钟声逐日提前'); assert.equal(longest.steps[0].evidence.status, 'verified'); assert.equal(longest.steps[1].evidence.status, 'verified'); assert.equal(longest.steps[1].evidence.revisionVersion, 1); assert.ok(longest.sources.length >= 1 && longest.sources.every((s: any) => s.text.includes('旧约') || s.text.includes('信标')))
    const ex: any[] = res.trace.excludedEdges; const reasonOf = (id: string) => ex.find((x: any) => x.relationId === id); assert.equal(reasonOf(assoc).status, 'association'); assert.equal(reasonOf(undir).status, 'noncausal'); assert.equal(reasonOf(blocked).status, 'blocked'); assert.equal(reasonOf(blocked).inactiveReason, '守塔人始终没有离岗'); assert.equal(reasonOf(conditional).status, 'conditional'); assert.equal(reasonOf(notYet).status, 'not_yet'); assert.ok(!reasonOf(assoc).reason.includes('诱导') && reasonOf(assoc).reason.includes('不凭关系名称'))
    // 到有效时段外，链不再成立；条件边即使满足也被时段拦住。
    res = await traceTool.handler({ effectName: '终钟提前', maxHops: 4, asOfPos: 600 }); assert.equal(res.trace.upstreamChains.length, 0); assert.equal(res.trace.excludedEdges.find((x: any) => x.relationId === r2).status, 'expired')
    // 来源段落版本改变后证据失效：不再作为有效因果链，并明确报告 stale。
    f.works.saveParagraph(w.workId, b === b ? p1 : p1, '旧约被毁，但这一段已被作者重写。'); res = await traceTool.handler({ effectName: '终钟提前', maxHops: 4, asOfPos: 200 }); assert.equal(res.trace.excludedEdges.find((x: any) => x.relationId === r1).evidence.status, 'stale'); assert.equal(res.trace.upstreamChains.some((ch: any) => ch.steps.some((s: any) => s.relationId === r1)), false)
    // 从地点/人物任一侧建立及提交前交换：updateRelation 可改端点/方向/语义；旧式无 semantic 的边迁移默认为 association。
    f.world.updateRelation(w.workId, assoc, { fromId: c, toId: x, directed: true, semantic: 'causal' }); const updated: any = f.world.listRelations(w.workId).find((r: any) => r.id === assoc); assert.equal(updated.fromId, c); assert.equal(updated.toId, x); assert.equal(updated.semantic, 'causal'); assert.equal(updated.directed, 1)
    const old = f.world.createRelation(w.workId, { fromId: c, toId: y, type: '导致', label: '老边仅凭名字不可推断' }).relationId; const oldRow: any = f.world.listRelations(w.workId).find((r: any) => r.id === old); assert.equal(oldRow.semantic, 'association')
  } finally { f.done() }
})

test('C5 证据撤回只影响依赖它的判断，独立设定仍在；私有认知/秘密/未读后文不穿透读者、角色、审稿', async () => {
  const seen: any[] = []; const llm = new FakeLlm((input: any) => { seen.push(input); const p = String(input.purpose || ''); if (p === 'storyos_reader_sim' || p === 'storyos_character_sim') return { text: '只依据当时所知回应。', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } }; if (p.includes('review')) return JSON.stringify({ opinions: [] }); return '{}' }); const f = fresh(llm); try {
    const w = f.works.createWork({ title: '认知边界合成' }); const p1 = w.paragraphId; f.works.saveParagraph(w.workId, p1, '第一幕：阿青说「信是我写的」。'); const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '第二幕：FUTURE_SECRET_22 阿白后来才起了疑心。' }).paragraphId
    const qing = f.world.createEntity(w.workId, { kind: 'character', name: '阿青' }); const bai = f.world.createEntity(w.workId, { kind: 'character', name: '阿白' }); const place = f.world.createEntity(w.workId, { kind: 'location', name: '码头' })
    const utt: any = f.world.recordUtterance(w.workId, { speakerId: qing.entityId, content: '信是我写的', quote: '信是我写的', paragraphId: p1, hearerIds: [bai.entityId], readersSee: true }); assert.equal(utt.saidClaimId && utt.derivedClaimIds.length, 2)
    const heard = utt.claims.find((c: any) => c.channel === 'heard'); const seenClaim = utt.claims.find((c: any) => c.channel === 'reader_seen')
    // 带证据与依据的认知仍必须标为 derived；独立标记的认知不被依据撤回连带。
    const derivedBelief: any = f.world.recordCognition(w.workId, { holderId: bai.entityId, channel: 'believes', content: '阿白相信信是阿青写的', narrativeParaId: p1, evidenceQuote: '信是我写的', basisClaimIds: [heard.id] }); const db: any = f.world.getClaim(w.workId, derivedBelief.claimId); assert.equal(db.derived, 1); assert.ok(db.basis.includes(heard.id)); assert.ok(db.evidence.length >= 1)
    const independent: any = f.world.recordCognition(w.workId, { holderId: bai.entityId, channel: 'believes', content: '阿白独立保留的信念', basisClaimIds: [heard.id], independent: true }); assert.equal(f.world.getClaim(w.workId, independent.claimId).derived, 0)
    const retr: any = f.world.retractClaim(w.workId, utt.saidClaimId, '作者纠错：这句话并非事实'); assert.ok(retr.retracted.includes(utt.saidClaimId)); assert.equal(f.world.getClaim(w.workId, heard.id).status, 'retracted'); assert.equal(f.world.getClaim(w.workId, seenClaim.id).status, 'retracted'); assert.equal(f.world.getClaim(w.workId, derivedBelief.claimId).status, 'retracted'); assert.equal(f.world.getClaim(w.workId, independent.claimId).status, 'active', '独立设定不因引用来源撤回而消失')
    // 主动撤回一个证据，独立设定保留，依赖项只随实际上失去依据者变化。
    const base: any = f.world.recordCognition(w.workId, { holderId: bai.entityId, channel: 'knows', content: '阿白知道码头有旧钟', narrativeParaId: p1, evidenceQuote: '信是我写的', independent: true }); const dep: any = f.world.recordCognition(w.workId, { holderId: bai.entityId, channel: 'suspects', content: '阿白由此怀疑信有副本', basisClaimIds: [base.claimId] }); const evId: string = f.world.getClaim(w.workId, base.claimId).evidence[0].id; const rem: any = f.world.removeEvidence(w.workId, evId, '这条来源不再作数'); assert.equal(f.world.getClaim(w.workId, base.claimId).status, 'retracted', '证据全失效时原记录可撤回'); assert.equal(f.world.getClaim(w.workId, dep.claimId).status, 'retracted', '仅依赖它的派生判断随之撤回')
    // 未被撤回的独立设定保持 active
    assert.equal(f.world.getClaim(w.workId, independent.claimId).status, 'active')
    // 时间：阿拉伯数字与中文数字都按时点比较；无时间记录不穿透指定故事时点；change_source 可被角色查阅。
    const late: any = f.world.createClaim(w.workId, { holderId: bai.entityId, channel: 'knows', content: 'LATE_DAY10', storyTime: '第10日' }); const early: any = f.world.createClaim(w.workId, { holderId: bai.entityId, channel: 'knows', content: 'EARLY_DAY2', storyTime: '第2日' }); const change: any = f.world.createClaim(w.workId, { holderId: bai.entityId, channel: 'change_source', content: 'CHANGE_DAY2', storyTime: '第2日午后' }); const noTime: any = f.world.createClaim(w.workId, { holderId: bai.entityId, channel: 'knows', content: 'TIMELESS_UNKNOWN' })
    const asof = f.world.knowledgeAsOf(w.workId, bai.entityId, undefined, { asOfStoryTime: '第3日' }); const texts = asof.map((c: any) => c.content); assert.ok(texts.includes('EARLY_DAY2') && texts.includes('CHANGE_DAY2')); assert.ok(!texts.includes('LATE_DAY10'), '第10日不能排在第二日之前'); assert.ok(!texts.includes('TIMELESS_UNKNOWN'), '没有时点的记录不得穿透指定时点')
    const future: any = f.world.createClaim(w.workId, { holderId: bai.entityId, channel: 'knows', content: 'FUTURE_DAY99_MARKER', storyTime: '第99日', narrativeParaId: p2 }); const authorOnly: any = f.world.createClaim(w.workId, { holderId: qing.entityId, channel: 'fact', content: 'AUTHOR_ONLY_SECRET_88', meta: { visibility: 'author_only' }, independent: true })
    // 关系：他人指向角色的秘密入边不应进入角色提示，角色自己的出边可见。
    const incoming = f.world.createRelation(w.workId, { fromId: qing.entityId, toId: bai.entityId, type: '暗中监视', label: 'SECRET_INCOMING_REL' }); const outgoing = f.world.createRelation(w.workId, { fromId: bai.entityId, toId: place.entityId, type: '常去', label: 'OUTGOING_KNOWN_REL' })
    const ch = await f.extras.simulateCharacter({ workId: w.workId, entityId: bai.entityId, question: '你现在怎么想？', at: { storyTime: '第3日' } }); const charReq = allText(seen.filter(x => x.purpose === 'storyos_character_sim').at(-1)); assert.ok(charReq.includes('EARLY_DAY2')); assert.ok(!charReq.includes('LATE_DAY10') && !charReq.includes('FUTURE_DAY99_MARKER') && !charReq.includes('AUTHOR_ONLY_SECRET_88') && !charReq.includes('SECRET_INCOMING_REL')); assert.ok(charReq.includes('OUTGOING_KNOWN_REL')); assert.ok(ch.injected.summary.some((s: string) => s.includes('CHANGE_DAY2')))
    await f.extras.simulateReader({ workId: w.workId, question: '你现在觉得信是谁写的？', upTo: { paragraphId: p1 } }); const readerReq = allText(seen.filter(x => x.purpose === 'storyos_reader_sim').at(-1)); assert.ok(readerReq.includes('信是我写的')); assert.ok(!readerReq.includes('FUTURE_SECRET_22') && !readerReq.includes('FUTURE_DAY99_MARKER') && !readerReq.includes('AUTHOR_ONLY_SECRET_88'))
    await f.extras.runReview({ workId: w.workId, targetKind: 'paragraph', targetId: p1, role: 'editor' }); const editorReq = allText(seen.filter(x => String(x.purpose).includes('review')).at(-1)); assert.ok(editorReq.includes('信是我写的')); assert.ok(!editorReq.includes('AUTHOR_ONLY_SECRET_88'), '作者私有秘密不进入审稿提示'); assert.ok(!editorReq.includes('FUTURE_DAY99_MARKER') && !editorReq.includes('FUTURE_DAY99_MARKER'))
    // 跨书目标直接拒绝
    const other = f.works.createWork({ title: '另一书目标' }); await assert.rejects(f.extras.runReview({ workId: other.workId, targetKind: 'paragraph', targetId: p1, role: 'editor' }), (e: any) => e.code === 'PARAGRAPH_WORK_MISMATCH')
  } finally { f.done() }
})

test('E1 从两次实改与一处反例形成待确认观察；未确认不进规则，确认本书/仅本场/驳回后不反复，重开仍生效且正文未变', async () => {
  const f = fresh(new FakeLlm(() => ({ text: '' }))); try {
    const w = f.works.createWork({ title: '偏好学习合成' }); f.works.saveParagraph(w.workId, w.paragraphId, '原句一：她感到非常害怕。'); const p1 = w.paragraphId; const p2 = f.works.addParagraph(w.workId, w.chapterId, { text: '原句二：他很愤怒。' }).paragraphId; const p3 = f.works.addParagraph(w.workId, w.chapterId, { text: '原句三：她感到很羞愧。' }).paragraphId; const ch1 = w.chapterId; const ch2 = f.works.createChapter(w.workId, { title: '远处新章' }).chapterId; const p4 = f.works.addParagraph(w.workId, ch2, { text: '远处：她感到非常伤心。' }).paragraphId
    const e1 = f.works.saveParagraph(w.workId, p1, '实改一：她把钥匙攥进掌心。'); const e2 = f.works.saveParagraph(w.workId, p2, '实改二：他把杯沿捏得发响。'); const ce = f.works.saveParagraph(w.workId, p4, '反例实改：她仍然写“她感到非常伤心”。')
    const bodyBefore = JSON.stringify(f.works.getSnapshot(w.workId).chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version])))
    const made: any = f.library.createObservation(w.workId, { kind: 'style_note', content: '情绪不直接命名，改写身体动作', evidence: [{ operationId: e1.opId }, { operationId: e2.opId }], counterexamples: [{ operationId: ce.opId }] }); assert.equal(made.suppressed, false); const obs = made.observation; assert.equal(obs.status, 'pending'); assert.equal(obs.evidence.length, 2); assert.ok(obs.evidence.every((e: any) => e.operationId && e.beforeText && e.afterText && e.paragraphId)); assert.equal(obs.counterexamples.length, 1); assert.ok(obs.counterexamples[0].operationId === ce.opId)
    assert.equal(f.library.listObservations(w.workId).length, 1); assert.equal(f.library.effectivePreferences(w.workId).length, 0, '待确认观察不是规则'); assert.ok(!f.library.activePreferences(w.workId).some((p: any) => p.content.includes('身体动作')))
    // 相同内容再次观察复用，不重复弹出
    const again = f.library.createObservation(w.workId, { kind: 'style_note', content: '情绪不直接命名，改写身体动作', evidence: [{ operationId: e1.opId }] }); assert.equal(again.reused, true); assert.equal(again.observation.id, obs.id); assert.equal(f.library.listObservations(w.workId).length, 1)
    // 确认“本书照做”：只写偏好，正文版本/文本一行不变。
    const ok: any = f.library.decideObservation(obs.id, 'work', { opId: 'op_confirm_work', messageId: 'ui_confirm_1' }); assert.equal(ok.observation.status, 'confirmed'); assert.equal(ok.observation.decision, 'work'); const pref = ok.preference; assert.equal(pref.scope, 'work'); assert.equal(pref.source, 'author_confirmed_observation'); assert.ok(pref.reason.includes(obs.id)); assert.equal(JSON.stringify(f.works.getSnapshot(w.workId).chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version]))), bodyBefore)
    assert.ok(f.library.effectivePreferences(w.workId).some((p: any) => p.id === pref.preferenceId)); const other = f.works.createWork({ title: '另一本不受影响' }); assert.equal(f.library.effectivePreferences(other.workId).length, 0)
    // 仅本场：锚点 p1 生效，其他段/下一章不生效；确认一次后不重复处理。
    const obs2: any = f.library.createObservation(w.workId, { kind: 'ban_expression', content: '本章场景临时称呼用“渡口”', evidence: [{ operationId: e1.opId }] }).observation; const sc: any = f.library.decideObservation(obs2.id, 'scene', { opId: 'op_confirm_scene', anchorParagraphId: p1 }); assert.equal(sc.preference.scope, 'scene'); assert.equal(sc.preference.paragraphId, p1); assert.ok(f.library.effectivePreferences(w.workId, { chapterId: ch1, paragraphId: p1 }).some((p: any) => p.id === sc.preference.preferenceId)); assert.ok(!f.library.effectivePreferences(w.workId, { chapterId: ch1, paragraphId: p2 }).some((p: any) => p.id === sc.preference.preferenceId)); assert.ok(!f.library.effectivePreferences(w.workId, { chapterId: ch2, paragraphId: p4 }).some((p: any) => p.id === sc.preference.preferenceId)); assert.equal(f.library.decideObservation(obs2.id, 'scene', { opId: 'again' }).alreadyDecided, true)
    // 驳回：记录抑制，不建立偏好；相同内容再次出现只返回 suppressed，不进入待确认列表。
    const obs3: any = f.library.createObservation(w.workId, { kind: 'style_note', content: '以后每段都用短句', evidence: [{ operationId: e1.opId }] }).observation; const rej: any = f.library.decideObservation(obs3.id, 'reject'); assert.equal(rej.suppressed, true); assert.equal(rej.observation.status, 'rejected'); assert.equal(f.library.listObservations(w.workId).some((o: any) => o.id === obs3.id), false); const repeat = f.library.createObservation(w.workId, { kind: 'style_note', content: '以后每段都用短句', evidence: [{ operationId: ce.opId }] }); assert.equal(repeat.suppressed, true); assert.equal(repeat.observation.id, obs3.id); assert.equal(f.library.listObservations(w.workId).length, 0); assert.ok(!f.library.effectivePreferences(w.workId).some((p: any) => p.content.includes('以后每段')))
    // 重开：确认规则/来源/被驳回抑制仍保留，正文不变。
    f.store.close(); const s2 = new StoryStore({ dataDir: f.dir }); const w2 = new WorkService(s2); const l2 = new LibraryService(w2); assert.ok(l2.effectivePreferences(w.workId).some((p: any) => p.id === pref.preferenceId)); const rejectAgain = l2.createObservation(w.workId, { kind: 'style_note', content: '以后每段都用短句', evidence: [{ operationId: e1.opId }] }); assert.equal(rejectAgain.suppressed, true); assert.equal(JSON.stringify(w2.getSnapshot(w.workId).chapters.flatMap((c: any) => c.paragraphs.map((p: any) => [p.id, p.text, p.version]))), bodyBefore); s2.close()
  } finally { try { f.store.close() } catch {} ; rmSync(f.dir, { recursive: true, force: true }) }
})

test('D1/D4 自主成稿失败不误报成功、保留已有草稿与成本；重试只补未完成交付并累计用量；无法修好的混版不冒充成稿', async () => {
  const purposes: string[] = []; let mode: 'budget' | 'retry' | 'bad' = 'budget'
  const llm = new FakeLlm((input: any) => { const p = String(input.purpose || ''); purposes.push(p); if (p !== 'storyos_candidate_agent') return '默认'; if (mode === 'budget') return { text: '', toolCalls: [{ id: 'call_checkpoint_draft', name: 'storyos_candidate_checkpoint', arguments: JSON.stringify({ kind: 'draft', content: '草稿第一段。' }) }] }; if (mode === 'retry') return JSON.stringify({ paragraphs: [{ targetId: null, text: '修订成稿第一段。' }], keepReason: '', note: '按已有草稿继续补完' }); return JSON.stringify({versions:['第一版：动作代替解释的草稿。','另一份备选。']}) })
  const f = fresh(llm, { maxModelCallsPerCandidate: 2 }); try {
    const w = f.works.createWork({ title: '恢复预算合成' }); f.works.saveParagraph(w.workId, w.paragraphId, '原稿第一段。')
    const r = f.explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '正式试写一版' }); const b = await f.explore.waitForBatch(r.batch.id, 5000); let c = b.candidates[0]; assert.equal(c.status, 'failed'); assert.equal(b.status, 'failed', '模型到最后一轮仍不交稿不得标完成'); assert.match(c.error, /最后一次|成稿/); assert.equal(c.draft, '草稿第一段。', '已保存的自由草稿在失败后原样可读，不要求固定阶段字段'); assert.equal(c.finalText || '', ''); assert.equal(c.usage.totalTokens > 0, true); const viewFail = f.explore.candidateView(c.id); assert.equal(viewFail.errorCode, 'TOOL_CLOSED'); assert.equal(viewFail.draft, '草稿第一段。'); assert.equal(viewFail.delivery?.state, 'draft')
    assert.deepEqual(purposes, ['storyos_candidate_agent', 'storyos_candidate_agent'], '两次真实调用共享同一版预算并都在账本中，没有暗中派发旧阶段'); const tokenBefore = c.usage.totalTokens
    purposes.length = 0; mode = 'retry'; const retry = f.explore.retryCandidate(c.id); assert.equal(retry.attempt, 2); const b2 = await f.explore.waitForBatch(r.batch.id, 5000); c = b2.candidates[0]; assert.equal(b2.status, 'done'); assert.equal(c.status, 'done'); assert.equal(c.attempt, 2); assert.deepEqual(purposes, ['storyos_candidate_agent'], '重试只继续这一版一次，不重发旧阶段'); assert.equal(c.finalText, '修订成稿第一段。'); assert.equal(c.revised, 1); assert.ok(c.usage.totalTokens > tokenBefore, '累计用量含之前失败尝试，不重复建父合计'); assert.ok(JSON.stringify(llm.calls.at(-1)?.input).includes('草稿第一段。'), '继续完成时带入作者可读的已有草稿')
    assert.equal(f.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '原稿第一段。')
    // 退回旧契约并无意义；保留的保护是：无法自动修好的混版交付不得报成功，残稿与成本如实保留。
    mode = 'bad'; purposes.length = 0; const rBad = f.explore.createBatch({ workId: w.workId, scope: 'direction', versions: 1, instruction: '写一版新的片段' }); const bb = await f.explore.waitForBatch(rBad.batch.id, 5000); const bc = bb.candidates[0]; assert.equal(bc.status, 'failed'); assert.equal(bc.errorCode, 'CANDIDATE_INVALID_FORMAT'); assert.equal(bc.finalText || '', ''); assert.match(bc.draft, /第一版：动作代替解释的草稿/); assert.equal(bc.usage.totalTokens > 0, true); assert.equal(purposes.length, 2, '一次原始交付加一次同版修复，仍不合法则失败，不无限重试'); assert.equal(bb.status, 'failed')
  } finally { f.done() }
})

test('D3 导入解析与计数：空文件明确拒绝、Markdown 首 H1 是书名不造空章、Unicode 码点口径一致、拆章预览边界落库校验', () => {
  const f = fresh(new FakeLlm(() => ({ text: '' }))); try {
    assert.throws(() => parseManuscript('  \n\t\n', 'txt'), (e: any) => e.code === 'EMPTY_FILE'); assert.throws(() => parseManuscript('', 'md'), (e: any) => e.code === 'EMPTY_FILE'); assert.throws(() => f.works.previewImport(Buffer.from(''), '空.txt'), (e: any) => e.code === 'EMPTY_FILE'); assert.throws(() => f.works.importWork({ filename: '空.txt', bytes: Buffer.from(' \n') }), (e: any) => e.code === 'EMPTY_FILE')
    const md = '# 退潮照相馆\n\n## 第一章 回馆\n许禾推门。\n\n## 第二章 底片\n周叔拖出方凳。\n'; const parsed = parseManuscript(md, 'md'); assert.equal(parsed.documentTitle, '退潮照相馆'); assert.deepEqual(parsed.chapters.map(c => c.title), ['第一章 回馆', '第二章 底片']); assert.ok(parsed.chapters.every(c => c.paragraphs.length > 0)); assert.equal(parsed.stats.characters, Array.from('许禾推门。周叔拖出方凳。').length)
    const pv = f.works.previewImport(Buffer.from(md, 'utf8'), '随便文件名.md'); assert.equal(pv.suggestedTitle, '退潮照相馆'); assert.equal(pv.chapters.length, 2); assert.equal(pv.chapters[0].title, '第一章 回馆'); const imp = f.works.importWork({ filename: '随便文件名.md', bytes: Buffer.from(md, 'utf8') }); assert.equal(imp.title, '退潮照相馆'); assert.equal(f.works.getSnapshot(imp.workId).chapters.length, 2)
    // Unicode 码点口径：扩展汉字、表情、组合字符在服务端统计与界面 Array.from 一致。
    const unicodeText = '𠮷😀e\u0301雨'; const uw = f.works.createWork({ title: 'Unicode计数' }); f.works.saveParagraph(uw.workId, uw.paragraphId, unicodeText); const snap = f.works.getSnapshot(uw.workId); const expected = Array.from(unicodeText).length; assert.equal(expected, 5); assert.equal(snap.stats.characters, expected); assert.equal(snap.stats.countUnit, 'unicode-code-points')
    // 拆分：服务端拒绝空边界/越界；合法拆分保留全部原文段落并在预览与实际使用同一边界。
    const w = f.works.createWork({ title: '拆章校验' }); f.works.saveParagraph(w.workId, w.paragraphId, '第一段有正文。'); f.works.addParagraph(w.workId, w.chapterId, { text: '   ' }); f.works.addParagraph(w.workId, w.chapterId, { text: '第三段有正文。' }); f.works.addParagraph(w.workId, w.chapterId, { text: '第四段有正文。' }); const before = f.works.getSnapshot(w.workId).chapters[0].paragraphs.map((p: any) => p.text)
    assert.throws(() => f.works.splitChapter(w.workId, w.chapterId, 1, '空边界新章'), (e: any) => e.code === 'BAD_INDEX'); assert.throws(() => f.works.splitChapter(w.workId, w.chapterId, 2, '空白之后'), (e: any) => e.code === 'BAD_INDEX'); assert.throws(() => f.works.splitChapter(w.workId, w.chapterId, 0, '零'), (e: any) => e.code === 'BAD_INDEX'); const sp = f.works.splitChapter(w.workId, w.chapterId, 3, '后半'); const after = f.works.getSnapshot(w.workId); assert.equal(after.chapters.length, 2); assert.equal(after.chapters[1].title, '后半'); assert.deepEqual(after.chapters.flatMap((c: any) => c.paragraphs.map((p: any) => p.text)), before)
    // 空资料/空随手记在服务端拒绝。
    assert.throws(() => f.library.addMaterial({ workId: w.workId, kind: 'note', title: '  ', body: '' }), (e: any) => e.code === 'BAD_REQUEST'); assert.throws(() => f.library.addMaterial({ workId: w.workId, kind: 'text', title: '资料', body: '   ' }), (e: any) => e.code === 'BAD_REQUEST')
  } finally { f.done() }
})