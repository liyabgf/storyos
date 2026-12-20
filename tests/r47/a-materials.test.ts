import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStoryOSServices } from '../../src/host/runtime.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function waitRun(agent: any, runId: string, timeout = 8000): Promise<any> { const end = Date.now() + timeout; let last: any = null; while (Date.now() < end) { last = agent.getRun(runId); if (last && ['done', 'failed', 'cancelled', 'unknown', 'truncated', 'unsupported', 'incomplete'].includes(last.status)) return last; await sleep(20) } throw new Error('run timeout ' + JSON.stringify(last)) }
function toolTexts(messages: any[]): string[] { return (messages || []).filter((m: any) => m.role === 'tool').map((m: any) => Array.isArray(m.content) ? m.content.map((b: any) => b.text || '').join('') : String(m.content || '')) }
function tempRuntime(llm: any, prefix = 'storyos-r47-mat-') { const dir = mkdtempSync(join(tmpdir(), prefix)); const rt: any = createStoryOSServices({ dataDir: dir, llm, version: 'r47-test', config: { r45Standalone: true, postReadEnabled: false } }); return { rt, dir, close() { try { rt.cleanup() } catch {} rmSync(dir, { recursive: true, force: true }) } } }

test('R47-A 无书空手仍轻；选中百万字长稿第一轮即获冻结版本只读工具，实际检索并回读中段，未选干扰稿不随行', async () => {
  // 合成长稿约 1.1M UTF-16 码元；中段事实与开头/结尾无重复，提问不含答案原句。
  const start = '开头标记 START_OLD_MANUSCRIPT。堂屋的钟停在午夜。'
  const secret = '每年霜降，守灯人只认一句暗语：海盐和旧铜钱，旁人不许外传。'
  const end = '结尾标记 END_OLD_MANUSCRIPT。院子里的雨终于停了。'
  const fill = '远处的屋檐一滴一滴落雨，桌上的茶早已凉透。她把旧信轻轻折好，没有多说什么。'
  const half = fill.repeat(15000)
  const longText = start + '\n' + half.slice(0, 510000) + '\n' + secret + '\n' + half.slice(0, 510000) + '\n' + end
  assert.ok(longText.length > 1_020_000, '需要百万字级合成稿：' + longText.length)
  assert.equal(longText.split(secret).length - 1, 1, '中段事实只出现一次')
  const body = { kind: 'search-read', search: null as any, read: null as any }
  const llm: any = new FakeLlm((input: any) => {
    assert.ok(String(input.purpose).startsWith('storyos_chat'), 'unexpected purpose ' + input.purpose)
    const msgs = input.messages || []; const tools = toolTexts(msgs); const names = (input.tools || []).map((t: any) => t.name)
    if (!names.includes('storyos_dialogue_materials_search')) return { text: '今天先歇一歇也好。茶凉了就重新沏一杯，不必急着写。' }
    if (tools.length === 0) return { text: '', toolCalls: [{ id: 'mat_search_1', name: 'storyos_dialogue_materials_search', arguments: JSON.stringify({ query: '守灯人 暗语' }) }] }
    if (tools.length === 1) {
      const s = JSON.parse(tools[0]); body.search = s; assert.ok(s.count >= 1 && s.hits?.length >= 1, JSON.stringify(s)); const h = s.hits[0]
      return { text: '', toolCalls: [{ id: 'mat_read_1', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: h.attachmentId, start: Math.max(0, h.firstMatch.start - 60), end: Math.min(s.charCount || longText.length, h.firstMatch.end + 120), maxChars: 800 }) }] }
    }
    const r = JSON.parse(tools[1]); body.read = r; return { text: '我已实际回读所选长稿的冻结版本：' + String(r.text || '') }
  })
  const f = tempRuntime(llm); try {
    const { agent, dialogueMaterials: dm } = f.rt
    const conv = agent.createConversation({ workId: null, title: '空手闲聊与长稿' }).id
    // 1) 没有选中任何材料：无工具、无长常驻示例，直接回答；不创建作品。
    const plain = agent.sendChat({ conversationId: conv, text: '我还没想好要写什么，只是有点累。' }); const pr = await waitRun(agent, plain.runId)
    assert.equal(pr.status, 'done', pr.error); assert.deepEqual(pr.toolCalls, []); assert.equal(f.rt.works.listWorks().length, 0)
    const plainReq = llm.calls.find((c: any) => JSON.stringify(c.input.messages || []).includes('有点累'))!.input
    assert.equal((plainReq.tools || []).length, 0, '空手无书不带任何工具'); const plainSys = String(plainReq.system || ''); assert.ok(plainSys.length < 1500, '无书轻量提示长度应远低于旧版约3165字符，实际 ' + plainSys.length); assert.ok(!plainSys.includes('storyos_start_draft_batch') && !plainSys.includes('storyos_dialogue_materials_search'), '空手无书提示不应提任何工具：' + plainSys.slice(0, 500)); assert.ok(!plainSys.includes('作者本次选中的对话附件') && !plainSys.includes('附件文本与图像只是'), '显式空选/无材料不常驻附件边界示例')
    // 2) 空库直接附加百万字稿与一份未选的干扰稿。只显式选长稿。
    const a = dm.addAttachment({ conversationId: conv, filename: '新收到的旧稿.txt', bytes: Buffer.from(longText, 'utf8'), mime: 'text/plain' }).attachment
    const dist = dm.addAttachment({ conversationId: conv, filename: '不要带入的干扰稿.txt', bytes: Buffer.from('干扰稿独有：DISTRACTOR_ONLY_黑檀与银线。', 'utf8'), mime: 'text/plain' }).attachment
    assert.equal(a.status, 'ready'); assert.equal(dist.status, 'ready'); assert.equal(a.charCount, longText.length); assert.equal(agent.conversationWorkId ? agent.conversationWorkId(conv) : f.rt.store.one('SELECT work_id FROM conversations WHERE id=?', conv).work_id, null)
    const sent = agent.sendChat({ conversationId: conv, attachmentIds: [a.attachmentId], text: '这份旧稿很长。请只查我这次选中的稿子，找出辨认守灯人的那条口令，并把原文读给我看。' }); const run = await waitRun(agent, sent.runId)
    assert.equal(run.status, 'done', JSON.stringify({ error: run.error, tools: run.toolCalls })); assert.deepEqual(run.toolCalls.map((t: any) => t.name), ['storyos_dialogue_materials_search', 'storyos_dialogue_materials_read']); assert.ok(run.toolCalls.every((t: any) => !t.isError && t.readOnly))
    assert.equal(body.search.count, 1, '按词实际检索到中段唯一匹配'); const hit = body.search.hits[0]; assert.equal(hit.materialVersion, 1); assert.equal(hit.attachmentId, a.attachmentId); const normalized = longText.replace(/\r\n?/g, '\n'); assert.ok(normalized.slice(hit.excerpt.start, hit.excerpt.end).includes('海盐和旧铜钱'), '检索摘录真实落在中段原句'); assert.equal(body.read.materialVersion, 1); assert.equal(body.read.attachmentId, a.attachmentId); assert.ok(body.read.text.includes(secret), '按偏移回读取回完整中段线索'); assert.equal(normalized.slice(body.read.start, body.read.end), body.read.text, '回执文字能逐字回到原稿同一范围')
    assert.match(run.message?.content || '', /海盐和旧铜钱/); assert.equal(f.rt.works.listWorks().length, 0, '全程未为了读稿而先建作品')
    // 用发送前落库的 request_json 快照核对首轮，不能看之后会被工具往返继续填充的内存数组。
    const sentRows = f.rt.store.all('SELECT seq,purpose,request_json FROM llm_calls WHERE run_id=? ORDER BY seq', sent.runId); assert.equal(sentRows.length, 3, '检索、回读、最终答复三次真实模型调用'); const materialReq = JSON.parse(sentRows[0].request_json); const firstReqText = sentRows[0].request_json
    assert.ok(materialReq.tools.some((t: any) => t.name === 'storyos_dialogue_materials_read'), '首轮直接提供回读入口，不等猜工具名'); assert.ok(materialReq.tools.some((t: any) => t.name === 'storyos_dialogue_materials_search')); assert.ok(!materialReq.tools.some((t: any) => t.name === 'storyos_discover_tools'), '已获准的读写范围无需再次发现'); assert.ok(firstReqText.includes('新收到的旧稿.txt') && firstReqText.includes('开头标记 START_OLD_MANUSCRIPT'), '实际请求带当前材料的开头有限摘录'); assert.ok(!firstReqText.includes(secret) && !firstReqText.includes('海盐和旧铜钱'), '中段线索只在真实工具回执之后到达，不靠预装全文'); assert.ok(!firstReqText.includes('不要带入的干扰稿') && !firstReqText.includes('DISTRACTOR_ONLY_'), '未选干扰稿的名字、摘录都不随行'); assert.ok(firstReqText.length < 140000, '百万字稿不整书塞进首轮请求，实际 ' + firstReqText.length); assert.ok(JSON.parse(sentRows[1].request_json).messages.some((m: any) => m.role === 'tool' && JSON.stringify(m).includes('海盐和旧铜钱')), '真实检索回执进入第二次请求'); assert.ok(JSON.parse(sentRows[2].request_json).messages.some((m: any) => m.role === 'tool' && JSON.stringify(m).includes('海盐和旧铜钱')), '真实回读回执进入最终答复请求')
    const storedUser = f.rt.store.one("SELECT context_json FROM messages WHERE id=?", sent.userMessageId); const ctx = JSON.parse(storedUser.context_json); assert.equal(ctx.dialogueMaterials.materials.length, 1); assert.equal(ctx.dialogueMaterials.materials[0].name, '新收到的旧稿.txt'); assert.equal(ctx.dialogueMaterials.materials[0].version, 1)
  } finally { f.close() }
})

test('R47-A 版本冻结：同名换稿、改名再换、撤销与移除；旧任务只读原 pin，新请求只冻结当前可读版本，历史线索保留', async () => {
  const llm: any = new FakeLlm(() => ({ text: '只返回普通回复。' }))
  const f = tempRuntime(llm, 'storyos-r47-ver-'); try {
    const { agent, dialogueMaterials: dm } = f.rt; const conv = agent.createConversation({ workId: null, title: '版本线索' }).id
    const v1 = '开头V1。\n' + '雨声落在檐下。'.repeat(220) + '\n旧稿暗语：海盐和旧铜钱。\n' + '灯影落在墙上。'.repeat(120) + '\n结尾V1。'
    const v2 = '开头V2。\n' + '风吹过旧窗。'.repeat(220) + '\n新稿口令：青瓷与松烟。\n' + '树影摇在阶前。'.repeat(120) + '\n结尾V2。'
    const v3 = '开头V3。\n' + '雾气漫过桥头。'.repeat(220) + '\n改名口令：雾凇与盐灯。\n' + '钟声散在河面。'.repeat(120) + '\n结尾V3。'
    const added = dm.addAttachment({ conversationId: conv, filename: '札记.txt', bytes: Buffer.from(v1, 'utf8'), mime: 'text/plain' }); assert.equal(added.ok, true); const id = added.attachment.attachmentId
    const c1 = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [id], messageId: 'msg_v1', query: '完全无关', supportsJson: false } as any)
    assert.equal(c1.materials.length, 1); assert.equal(c1.materials[0].version, 1); const pin1 = c1.readback.binding.pins![0]; assert.equal(pin1.version, 1); const tools1 = dm.createReadbackTools(c1.readback.binding); const search1 = tools1.find((t: any) => t.name === 'storyos_dialogue_materials_search'); const read1 = tools1.find((t: any) => t.name === 'storyos_dialogue_materials_read')
    const h1 = await search1!.handler({ query: '旧稿 暗语' }); assert.equal(h1.count, 1); assert.equal(h1.hits[0].materialVersion, 1); const r1 = await read1!.handler({ attachmentId: id, start: 0, end: 120 }); assert.ok(r1.text.includes('开头V1')); assert.equal(r1.materialVersion, 1)
    // 同名不同内容换稿：当前版本 v2，旧 pin 不被追写。
    const rep2 = dm.replaceAttachment(id, { filename: '札记.txt', bytes: Buffer.from(v2, 'utf8'), mime: 'text/plain' }); assert.equal(rep2.ok, true); assert.equal(rep2.attachment.version, 2); assert.notEqual(rep2.attachment.sha256, added.attachment.sha256)
    const oldAfterV2 = await search1!.handler({ query: '旧稿 暗语' }); assert.equal(oldAfterV2.count, 1, '已开始的旧任务仍可读其冻结 v1'); assert.ok(oldAfterV2.hits[0].excerpt.text.includes('海盐和旧铜钱')); assert.equal((await search1!.handler({ query: '青瓷 松烟' })).count, 0, '旧 pin 绝不静默改读新版'); assert.ok((await read1!.handler({ attachmentId: id, start: 0, end: 120 })).text.includes('开头V1'))
    const c2 = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [id], messageId: 'msg_v2', query: '完全无关' }); assert.equal(c2.materials[0].version, 2); const getTools = (ctx: any) => dm.createReadbackTools(ctx.readback.binding); const h2 = await getTools(c2).find((t: any) => t.name.endsWith('_search')).handler({ query: '新稿 口令' }); assert.equal(h2.count, 1); assert.equal(h2.hits[0].materialVersion, 2); assert.ok(h2.hits[0].excerpt.text.includes('青瓷与松烟')); assert.equal((await getTools(c2).find((t: any) => /_search$/.test(t.name)).handler({ query: '海盐 旧铜钱' })).count, 0, '新请求只见当前新版，不带旧摘录')
    // 不同文件名再换为 v3：旧 v1/v2 各留其版本线索。
    const rep3 = dm.replaceAttachment(id, { filename: '改名后的札记.md', bytes: Buffer.from(v3, 'utf8'), mime: 'text/markdown' }); assert.equal(rep3.ok, true); assert.equal(rep3.attachment.version, 3); assert.equal(rep3.attachment.filename, '改名后的札记.md'); assert.equal((await getTools(c2).find((t: any) => /_search$/.test(t.name)).handler({ query: '青瓷 松烟' })).hits[0].materialVersion, 2, '旧 v2 pin 保留自己的文件名与内容线索'); const c3 = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [id], messageId: 'msg_v3', query: '完全无关' }); assert.equal(c3.materials[0].version, 3); assert.equal(c3.materials[0].name, '改名后的札记.md'); const h3 = await getTools(c3).find((t: any) => /_search$/.test(t.name)).handler({ query: '改名 口令' }); assert.ok(h3.hits.length === 1 && h3.hits[0].excerpt.text.includes('雾凇与盐灯'))
    // 移除授权：所有旧 pin 立即停止新增读取，新请求不再带名称或摘录；已发生回执对象仍保留在内存/历史中。
    const removed = dm.removeAttachment(id); assert.equal(removed.removed, true); for (const [tools, query] of [[tools1, '旧稿 暗语'], [getTools(c2), '新稿 口令'], [getTools(c3), '改名 口令']] as any[]) { const s = await tools.find((t: any) => /_search$/.test(t.name)).handler({ query }); assert.equal(s.count, 0); assert.equal(s.hits.length, 0); assert.match(s.note, /撤销/); await assert.rejects(() => Promise.resolve(tools.find((t: any) => /_read$/.test(t.name)).handler({ attachmentId: id, start: 0, end: 40 })), (e: any) => e.code === 'ATTACHMENT_ACCESS_REVOKED') }
    const cGone = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [id], messageId: 'msg_gone', query: '守灯人' }); assert.equal(cGone.materials.length, 0); const goneText = JSON.stringify(cGone); for (const marker of ['改名后的札记.md', '札记.txt', '雾凇与盐灯', '青瓷与松烟', '海盐和旧铜钱']) assert.ok(!goneText.includes(marker), '移除后新冻结上下文不得残留：' + marker); assert.equal(cGone.omissions.removed, 1)
    assert.ok(h1.count === 1 && r1.text.includes('开头V1'), '历史回执仍可回看当时版本线索'); const history = dm.listAttachments(conv, { includeRemoved: true }); assert.equal(history[0].status, 'removed'); assert.equal(history[0].version, 3)
  } finally { f.close() }
})

test('R47-A 显式空选、撤销访问与切书：就绪附件不自动随行，空选仍可聊天；显式撤销同样立即失效', async () => {
  const llm: any = new FakeLlm((input: any) => ({ text: '收到。' }))
  const f = tempRuntime(llm, 'storyos-r47-empty-'); try {
    const { agent, dialogueMaterials: dm } = f.rt; const wA = f.rt.works.createWork({ title: '甲书' }); const wB = f.rt.works.createWork({ title: '乙书' }); const conv = agent.createConversation({ workId: null, title: '空选' }).id
    const a = dm.addAttachment({ conversationId: conv, filename: '已读但本次不带.txt', bytes: Buffer.from('就绪材料独有标记 READY_BUT_NOT_SELECTED。', 'utf8'), mime: 'text/plain' }).attachment; assert.equal(a.status, 'ready')
    const sent = agent.sendChat({ conversationId: conv, attachmentIds: [], text: '这次不带你列出的任何附件，只随便聊聊。' }); const run = await waitRun(agent, sent.runId); assert.equal(run.status, 'done', run.error); assert.deepEqual(run.toolCalls, []); const req = llm.calls.at(-1)!.input; assert.equal((req.tools || []).length, 0); const all = JSON.stringify({ system: req.system, messages: req.messages }); assert.ok(!all.includes('已读但本次不带') && !all.includes('READY_BUT_NOT_SELECTED'), '显式空选时文件名、摘录都不发送'); const ctx = JSON.parse(f.rt.store.one('SELECT context_json FROM messages WHERE id=?', sent.userMessageId).context_json); assert.equal(ctx.dialogueMaterials.materials.length, 0); assert.equal(ctx.dialogueMaterials.totals.selected, 0); assert.equal(ctx.dialogueMaterials.totals.included, 0); assert.equal(ctx.dialogueMaterials.totals.textMaterials, 0, '显式空选只冻结空列表，即使对话里已有就绪附件')
    // 撤销授权（不等同删除文件）：当前与所有冻结版本立即拒绝新读取；之后的自动发送也不再用它。
    const c = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [a.attachmentId], messageId: 'mrevoke', query: '完全无关' }); const tools = dm.createReadbackTools(c.readback.binding); const revoked = dm.revokeAttachment(a.attachmentId); assert.equal(revoked.ignored, true); const s = await tools.find((t: any) => /_search$/.test(t.name)).handler({ query: 'READY_BUT' }); assert.equal(s.count, 0); assert.match(s.note, /撤销/); await assert.rejects(() => Promise.resolve(tools.find((t: any) => /_read$/.test(t.name)).handler({ attachmentId: a.attachmentId, start: 0, end: 20 })), (e: any) => e.code === 'ATTACHMENT_ACCESS_REVOKED')
    // 切书隔离：临时附件在所属书会话可用，别书会话即使拿到 ID 也不能冻结、检索。
    const convA = agent.createConversation({ workId: wA.workId, title: '甲会话' }).id; const attA = dm.addAttachment({ conversationId: convA, workId: wA.workId, filename: '甲书私有参考.txt', bytes: Buffer.from('甲书：BOOK_A_ONLY_旧钟声。', 'utf8'), mime: 'text/plain' }).attachment; const inA = dm.freezeContext({ conversationId: convA, workId: wA.workId, attachmentIds: [attA.attachmentId], messageId: 'ma', query: '旧钟声' }); assert.equal(inA.materials.length, 1); const crossConv = agent.createConversation({ workId: wB.workId, title: '乙会话' }).id; const inB1 = dm.freezeContext({ conversationId: crossConv, workId: wB.workId, attachmentIds: [attA.attachmentId], query: '旧钟声' }); assert.equal(inB1.materials.length, 0); assert.ok(!JSON.stringify(inB1).includes('BOOK_A_ONLY') && !JSON.stringify(inB1).includes('甲书私有参考')); const inB2 = dm.freezeContext({ conversationId: convA, workId: wB.workId, attachmentIds: [attA.attachmentId], query: '旧钟声' }); assert.equal(inB2.materials.length, 0, '同一会话换到另一作品也不得沿用甲书归属材料'); const sec = dm.search({ conversationId: convA, workId: wB.workId, attachmentIds: [attA.attachmentId], query: '旧钟声' }); assert.equal(sec.count, 0); dm.chooseScope(attA.attachmentId, 'book_material', { workId: wA.workId }); assert.equal(dm.freezeContext({ conversationId: convA, workId: wA.workId, attachmentIds: [attA.attachmentId], query: '旧钟声' }).materials.length, 1); assert.equal(dm.freezeContext({ conversationId: convA, workId: wB.workId, attachmentIds: [attA.attachmentId], query: '旧钟声' }).materials.length, 0)
  } finally { f.close() }
})
