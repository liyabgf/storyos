import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService, StoryError } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { restoreBackup } from '../../src/domain/backup.ts'
import { candidateFake } from '../helpers/fake-llm.ts'
import { makeHarness, scriptedTool, send } from './harness.ts'

function requests(h: any) { return h.llm.calls.map((c: any) => JSON.stringify(c.input)).join('\n') }

test('V02 单次跨稿授权不进入后续轮、新会话、旧话工具、直接定位、摘要重建、角色、重试与恢复', async () => {
  const h = makeHarness({ policy: ({ action }: any) => ({ decision: 'allow', action: action === 'any' ? undefined : action, reason: '本测试只观察来源裁剪' }) as any })
  try {
    const a = h.works.createWork({ title: '合成甲书唯一名' }); const b = h.works.createWork({ title: '乙书秘密标题_不能外露' })
    h.works.saveParagraph(a.workId, a.paragraphId, '甲书正文：雨落在站台。')
    const secret = '仅供当次引用_CROSS_MARK_731'; const outside = '未选中其余_NEVER_982'
    h.works.saveParagraph(b.workId, b.paragraphId, outside + secret + outside)
    const bp = h.works.getSnapshot(b.workId).chapters[0].paragraphs[0]; const start = outside.length
    const sel = { workId: b.workId, paragraphId: bp.id, start, end: start + secret.length, expectedVersion: bp.version, expectedText: secret }
    // 第一轮真实明示授权：只露选段，不露标题/未选部分
    const conv = h.agent.createConversation({ workId: a.workId }).id
    // 把主模型脚本写成会复述来源标记的回复，作为需要被后续过滤的派生回复
    const first = await send(h.agent, { workId: a.workId, conversationId: conv, text: '这次只授权引用乙书这段，用来核称呼，不要写入。', crossWorkSelections: [sel], clientMessageId: 'grant_once_1' }, ['核称呼时看到了：' + secret])
    assert.equal(first.run.status, 'done', first.run.error)
    const firstReq = JSON.stringify(h.llm.calls.at(-1)!.input)
    // FakeLlm.complete logs input object by reference; use DB raw request snapshot to verify first request.
    assert.ok(firstReq.includes(secret), '当次明确授权选段必须可见')
    assert.ok(!firstReq.includes(outside) || firstReq.split(outside).length <= 2, '其余未选部分不得进入请求')
    assert.ok(!firstReq.includes('乙书秘密标题_不能外露'), '无权不暴露来源标题')
    const firstStored = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', first.runId)
    assert.ok(firstStored.request_json.includes(secret) && !firstStored.request_json.includes('乙书秘密标题_不能外露'))
    assert.ok(!firstStored.request_json.includes('未选中其余_NEVER_982'))

    // 下一轮同会话：历史里的助手派生回复、甚至作者曾转述的旧引用，均不能重新成为输入
    await send(h.agent, { workId: a.workId, conversationId: conv, text: '继续聊本书吧，别再引用刚才的跨稿内容。' }, ['本书雨夜继续。'])
    let req = h.store.all('SELECT request_json FROM llm_calls WHERE run_id=(SELECT id FROM runs WHERE work_id=? ORDER BY created_at DESC LIMIT 1)', a.workId).map((r: any) => r.request_json).join('\n')
    assert.ok(!req.includes(secret), '下一轮不得从历史带入过期选段')
    assert.ok(req.includes('甲书正文：雨落在站台。'), '本书正对照仍在')

    // 新会话
    const conv2 = h.agent.createConversation({ workId: a.workId }).id
    const newTurn = await send(h.agent, { workId: a.workId, conversationId: conv2, text: '新会话里我们聊过什么？' }, ['只看到本书。'])
    req = h.store.one('SELECT request_json FROM llm_calls WHERE id=(SELECT id FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1)', newTurn.runId).request_json
    assert.ok(!req.includes(secret) && req.includes('甲书正文'))

    // 查旧讨论（关键词、直接消息 ID）及工具返回后的下一次请求
    const taintedAssistant = first.run.assistantMessageId
    const disc = await send(h.agent, { workId: a.workId, conversationId: conv2, text: '回顾一下旧讨论，只读。' }, [scriptedTool('read_discussion', { query: secret }), '没有找到可在当前会话引用的内容。'])
    const qResult = JSON.stringify(disc.run.toolCalls[0]?.result || {})
    assert.ok(!qResult.includes(secret), 'read_discussion 工具返回不得含秘密片段')
    assert.equal(disc.run.toolCalls[0]?.result?.count, 0, '失效内容不得经关键词命中或计数侧信道暴露')
    req = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq DESC LIMIT 1', disc.runId).request_json
    assert.ok(!req.includes(secret), '工具结果后的模型请求不得被污染')
    const direct = await send(h.agent, { workId: a.workId, conversationId: conv2, text: '按消息编号再读那条旧回复。' }, [scriptedTool('read_discussion', { messageId: taintedAssistant }), '那条旧引用已失效。'])
    assert.ok(!JSON.stringify(direct.run.toolCalls[0]?.result || {}).includes(secret))
    assert.ok(!h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq DESC LIMIT 1', direct.runId).request_json.includes(secret))

    // 本地压缩/重建与摘要注入
    const comp = h.agent.compressConversation(conv)
    assert.ok(comp.excludedRedactedMessageIds.includes(taintedAssistant), '过期的跨稿派生回复不得写入摘要')
    assert.ok(!comp.summary.includes(secret))
    await send(h.agent, { workId: a.workId, conversationId: conv, text: '摘要重建后继续写。' }, ['继续。'])
    req = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=(SELECT id FROM runs WHERE work_id=? ORDER BY created_at DESC LIMIT 1)', a.workId).request_json
    assert.ok(!req.includes(secret) && req.includes('【本会话本地摘要'))
    // 直接模拟旧版本留下的不洁摘要，也必须经同一过滤
    h.store.run('UPDATE conversations SET summary=? WHERE id=?', '旧摘要错误残留：' + secret + ' / ' + outside, conv)
    await send(h.agent, { workId: a.workId, conversationId: conv, text: '再读摘要。' }, ['好。'])
    req = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=(SELECT id FROM runs WHERE work_id=? ORDER BY created_at DESC LIMIT 1)', a.workId).request_json
    assert.ok(!req.includes(secret), '不洁旧摘要中的失效跨稿片段注入前必须剔除'); assert.ok(!req.includes('旧摘要错误残留：' + secret))

    // 同一 clientMessageId 重试：不新增调用/轮次
    const beforeCalls = h.llm.calls.length; const beforeRuns = h.store.all('SELECT id FROM runs').length
    const retry = h.agent.sendChat({ workId: a.workId, conversationId: conv2, text: '新会话里我们聊过什么？', clientMessageId: newTurn.userMessageId, crossWorkSelections: undefined })
    // newTurn was sent without clientMessageId; use an explicit stable retry on a fresh turn below instead.
    assert.ok(retry.runId)
    const idem = 'stable_retry_v02'
    const r0 = await send(h.agent, { workId: a.workId, conversationId: conv2, text: '重复提交不应重新计费。', clientMessageId: idem }, ['只回复一次。'])
    const callsAfterFirst = h.llm.calls.length, runsAfterFirst = h.store.all('SELECT id FROM runs').length
    const dup = h.agent.sendChat({ workId: a.workId, conversationId: conv2, text: '重复提交不应重新计费。', clientMessageId: idem })
    assert.equal(dup.runId, r0.runId); assert.equal(dup.deduped, true); assert.equal(h.llm.calls.length, callsAfterFirst); assert.equal(h.store.all('SELECT id FROM runs').length, runsAfterFirst)
    assert.throws(() => h.agent.sendChat({ workId: a.workId, conversationId: conv2, text: '不同载荷复用编号。', clientMessageId: idem }), (e: any) => e.code === 'MESSAGE_ID_CONFLICT')

    // 角色：候选草稿只用公开渠道，不带角色私有认知/其他书
    const worldRes = await (await import('../../src/host/read-tools.ts')).buildReadTools({ works: h.works, world: h.world, library: h.library } as any, a.workId, { role: 'draft' }).find((t: any) => t.name === 'storyos_world_lookup')!.handler({ includeInactive: false } as any)
    assert.ok(!JSON.stringify(worldRes).includes(secret))

    // 导出正文不夹带会话秘密；灾备恢复后旧授权仍只是失效历史
    const exported = h.works.exportOpenFormat(a.workId); assert.ok(!JSON.stringify(exported).includes(secret) && !JSON.stringify(exported).includes('乙书秘密标题'))
    const backupDir = mkdtempSync(join(tmpdir(), 'storyos-r431-v02-backup-')); const restoreDir = join(backupDir, 'restored')
    h.store.backupTo(backupDir + '/b') // backupTo expects nonexistent/empty target directory
    restoreBackup(backupDir + '/b', restoreDir)
    const store2 = new StoryStore({ dataDir: restoreDir }); try {
      const works2 = new WorkService(store2), world2 = new WorldService(works2), lib2 = new LibraryService(works2)
      const llm2: any = new (h.llm.constructor as any)([], () => ({ decision: 'allow', action: 'any', reason: 'ok' }))
      const ex2 = new ExploreService({ works: works2, world: world2, library: lib2 }, candidateFake() as any, {})
      const ag2 = new AgentService({ works: works2, world: world2, library: lib2 }, llm2 as any, ex2, { maxHistoryMessages: 30 })
      const s = ag2.sendChat({ workId: a.workId, conversationId: conv, text: '恢复后普通继续，不带旧跨稿。' }); await new Promise(r => setTimeout(r, 80))
      const rr = store2.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq DESC LIMIT 1', s.runId)
      assert.ok(rr?.request_json && !rr.request_json.includes(secret) && rr.request_json.includes('恢复后普通继续'))
    } finally { store2.close(); rmSync(backupDir, { recursive: true, force: true }) }
  } finally { h.close() }
})

test('V02 再次取得必须重新明示授权且来源版本改变后旧偏移被拒绝', () => {
  const h = makeHarness({ policy: ({ action }: any) => ({ decision: 'allow', action: action === 'any' ? undefined : action, reason: 'only source check' }) as any })
  try {
    const a = h.works.createWork({ title: '甲' }); const b = h.works.createWork({ title: '乙' })
    h.works.saveParagraph(a.workId, a.paragraphId, '甲文。'); const bst = h.works.saveParagraph(b.workId, b.paragraphId, '旧稿旧标记。')
    const bpg = h.works.getSnapshot(b.workId).chapters[0].paragraphs[0]
    assert.throws(() => h.agent.sendChat({ workId: a.workId, text: '越界', crossWorkSelections: [{ workId: b.workId, paragraphId: bpg.id, start: 0, end: 2, expectedVersion: bpg.version, expectedText: '旧稿旧标' }] }), (e: any) => e.code === 'CROSS_WORK_SELECTION_STALE')
    h.works.saveParagraph(b.workId, b.paragraphId, '新稿另一内容。')
    assert.throws(() => h.agent.sendChat({ workId: a.workId, text: '旧偏移重来', crossWorkSelections: [{ workId: b.workId, paragraphId: bpg.id, start: 0, end: 2, expectedVersion: bpg.version, expectedText: '旧稿' }] }), (e: any) => e.code === 'CROSS_WORK_SELECTION_STALE')
  } finally { h.close() }
})
