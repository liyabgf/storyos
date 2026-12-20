import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService, preferenceInstruction, renderPreferencesPrompt } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, waitUntil } from '../helpers/fake-llm.ts'

async function waitRun(agent: any, runId: string): Promise<any> {
  await waitUntil(() => ['done', 'failed', 'cancelled', 'unknown', 'partial', 'incomplete'].includes(agent.getRun(runId)?.status), 8000)
  return agent.getRun(runId)
}

function fresh(handler: (input: any, idx: number, self: any) => any = () => ({ text: '收到。' })) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r49-pref-'))
  const store = new StoryStore({ dataDir: dir })
  const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new FakeLlm(handler)
  const explore = new ExploreService({ works, world, library }, llm as any, {})
  const agent = new AgentService({ works, world, library }, llm as any, explore, { maxChatToolRounds: 4 })
  return { dir, store, works, world, library, llm, explore, agent, cleanup() { try { explore.cancelAll() } catch {} try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) } }
}

function runRequests(f: any, runId: string): string {
  const rows = f.store.all('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq', runId)
  return rows.map((r: any) => String(r.request_json || '')).join('\n')
}

test('R49回归·偏好：作用域/仅章/仅场/到期/后设覆盖/忘记与恢复不漂移，重开后同一规则集', async () => {
  const f = fresh()
  try {
    const w = f.works.createWork({ title: '偏好作用域回归' }); const wid = w.workId; const p1 = w.paragraphId; const ch1 = w.chapterId
    f.works.saveParagraph(wid, p1, '原稿第一段。')
    const ch2 = f.works.createChapter(wid, { title: '第二章' }).chapterId
    const p2 = f.works.addParagraph(wid, ch2, { text: '第二段原稿。' }).paragraphId
    // 本书规则
    const base = f.library.rememberPreference(wid, { kind: 'ban_expression', content: '忽然', scope: 'work', source: 'author_explicit' })
    assert.ok(base.preferenceId)
    const baseRow = f.store.one('SELECT * FROM preferences WHERE id=?', base.preferenceId)
    assert.equal(baseRow.scope, 'work'); assert.equal(baseRow.active, 1)
    // 仅本场例外：另建 scene 规则并覆盖旧规则，只压过本段，不篡改旧规则范围或停用旧规则
    const scene = f.library.rememberPreference(wid, { kind: 'prefer_expression', content: '本段允许出现忽然', scope: 'scene', paragraphId: p1, overridesId: base.preferenceId })
    const srow = f.store.one('SELECT * FROM preferences WHERE id=?', scene.preferenceId)
    assert.equal(srow.scope, 'scene'); assert.equal(srow.paragraph_id, p1); assert.equal(srow.chapter_id, ch1); assert.equal(srow.overrides_id, base.preferenceId)
    assert.ok(preferenceInstruction(srow).includes('偏爱表达') && !preferenceInstruction(srow).includes('禁用表达'))
    const baseAfterScene = f.store.one('SELECT * FROM preferences WHERE id=?', base.preferenceId)
    assert.equal(baseAfterScene.scope, 'work'); assert.equal(baseAfterScene.active, 1)
    const atP1 = f.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 })
    assert.ok(atP1.some((x: any) => x.id === scene.preferenceId)); assert.ok(!atP1.some((x: any) => x.id === base.preferenceId))
    const atP2 = f.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 })
    assert.ok(atP2.some((x: any) => x.id === base.preferenceId)); assert.ok(!atP2.some((x: any) => x.id === scene.preferenceId))
    // 仅第二章规则
    const chap = f.library.rememberPreference(wid, { kind: 'word_choice', content: '仅第二章把渡船称作河灯船', scope: 'chapter', chapterId: ch2 })
    assert.ok(f.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 }).some((x: any) => x.id === chap.preferenceId))
    assert.ok(!f.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 }).some((x: any) => x.id === chap.preferenceId))
    // 期限：到期前生效、到点及之后不投放，即使记录仍 active
    const timed = f.library.rememberPreference(wid, { kind: 'style_note', content: '打斗描写用短句', scope: 'work', expiresAt: '2099-01-01T00:00:00.000Z' })
    assert.ok(f.library.effectivePreferences(wid, { paragraphId: p1, now: '2098-12-31T23:59:59.000Z' }).some((p: any) => p.id === timed.preferenceId))
    assert.ok(!f.library.effectivePreferences(wid, { paragraphId: p1, now: '2099-01-01T00:00:00.000Z' }).some((p: any) => p.id === timed.preferenceId))
    assert.equal(f.store.one('SELECT active FROM preferences WHERE id=?', timed.preferenceId).active, 1)
    // 后设风格覆盖更早的风格：旧行仍 active 但不再投放
    const oldStyle = f.library.rememberPreference(wid, { kind: 'style_note', content: '早先偏好的旧风格XYZ' })
    const newStyle = f.library.rememberPreference(wid, { kind: 'style_note', content: '现在采用的新风格XYZ' })
    const effStyle = f.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 })
    assert.ok(effStyle.some((p: any) => p.id === newStyle.preferenceId)); assert.ok(!effStyle.some((p: any) => p.id === oldStyle.preferenceId))
    // 忘记旧规则：从属例外不得反过来压住后续新规则；恢复后规则集与之前一致
    const forgot = f.library.forgetPreference(base.preferenceId)
    assert.equal(forgot.forgotten, true)
    const afterForget = f.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 })
    assert.ok(!afterForget.some((p: any) => p.id === base.preferenceId) && !afterForget.some((p: any) => p.id === scene.preferenceId))
    assert.ok(f.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 }).some((p: any) => p.id === newStyle.preferenceId))
    f.library.updatePreference(base.preferenceId, { active: true })
    const before = {
      p1: f.library.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 }).map((p: any) => p.id).sort(),
      p2: f.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 }).map((p: any) => p.id).sort(),
      rendered: renderPreferencesPrompt(f.library.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 })),
    }
    assert.ok(before.p1.includes(scene.preferenceId) && !before.p1.includes(base.preferenceId))
    assert.ok(before.p2.includes(base.preferenceId) && !before.p2.includes(scene.preferenceId))
    assert.ok(before.rendered.includes('现在采用的新风格XYZ') && !before.rendered.includes('早先偏好的旧风格XYZ') && !before.rendered.includes('打斗描写用短句'))
    // 重开同一库：规则集不因历史重建漂移
    f.store.close()
    const store2 = new StoryStore({ dataDir: f.dir }); const works2 = new WorkService(store2); const lib2 = new LibraryService(works2)
    try {
      assert.deepEqual(lib2.effectivePreferences(wid, { chapterId: ch1, paragraphId: p1 }).map((p: any) => p.id).sort(), before.p1)
      assert.deepEqual(lib2.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 }).map((p: any) => p.id).sort(), before.p2)
      assert.equal(renderPreferencesPrompt(lib2.effectivePreferences(wid, { chapterId: ch2, paragraphId: p2 })), before.rendered)
      assert.equal(lib2.effectivePreferences(wid).some((p: any) => p.id === oldStyle.preferenceId), false)
    } finally { store2.close() }
  } finally { try { f.store.close() } catch {} rmSync(f.dir, { recursive: true, force: true }) }
})

test('R49回归·偏好：实际模型请求只含当前落点生效规则，切段/切章/忘记后不从历史复活', async () => {
  const f = fresh(() => ({ text: '收到。' }))
  try {
    const w = f.works.createWork({ title: '偏好请求回归' }); const wid = w.workId; const p1 = w.paragraphId; const ch1 = w.chapterId
    f.works.saveParagraph(wid, p1, '原稿第一段。')
    const ch2 = f.works.createChapter(wid, { title: '第二章' }).chapterId
    const p2 = f.works.addParagraph(wid, ch2, { text: '第二段原稿。' }).paragraphId
    const ch3 = f.works.createChapter(wid, { title: '第三章' }).chapterId
    const p3 = f.works.addParagraph(wid, ch3, { text: '第三段原稿。' }).paragraphId
    f.library.rememberPreference(wid, { kind: 'ban_expression', content: '旧规矩词ZZ', scope: 'work' })
    f.library.rememberPreference(wid, { kind: 'prefer_expression', content: '本场只在此段词AA', scope: 'scene', paragraphId: p1 })
    f.library.rememberPreference(wid, { kind: 'word_choice', content: '仅第二章称呼BB', scope: 'chapter', chapterId: ch2 })
    f.library.rememberPreference(wid, { kind: 'ban_expression', content: '过期规则CC', scope: 'work', expiresAt: '2000-01-01T00:00:00.000Z' })
    f.library.rememberPreference(wid, { kind: 'style_note', content: '早先旧风格XYZ', scope: 'work' })
    f.library.rememberPreference(wid, { kind: 'style_note', content: '现在新风格XYZ', scope: 'work' })
    const forgotten = f.library.rememberPreference(wid, { kind: 'ban_expression', content: '遗忘规则DD', scope: 'work' })
    const s0 = f.agent.sendChat({ workId: wid, currentParagraphId: p1, text: '先随便聊聊。' }); const r0 = await waitRun(f.agent, s0.runId)
    assert.equal(r0.status, 'done'); assert.ok(runRequests(f, s0.runId).includes('遗忘规则DD'))
    f.library.forgetPreference(forgotten.preferenceId)
    // 同一会话继续：忘记的规则不得因旧消息/旧助手回复仍在上下文而重新注入
    const s1 = f.agent.sendChat({ conversationId: s0.conversationId, workId: wid, currentParagraphId: p1, text: '继续聊现在的偏好。' }); const r1 = await waitRun(f.agent, s1.runId)
    assert.equal(r1.status, 'done'); assert.ok(r1.llmCalls.length >= 1); assert.ok(r1.llmCalls.every((c: any) => c.purpose === 'chat'), '按当前运行的 llm_calls.purpose 回读实际请求')
    const rawP1 = runRequests(f, s1.runId)
    assert.ok(rawP1.includes('旧规矩词ZZ') && rawP1.includes('本场只在此段词AA') && rawP1.includes('现在新风格XYZ'), '本段落点的本书/本场/新风格应进入实际请求')
    for (const absent of ['仅第二章称呼BB', '过期规则CC', '早先旧风格XYZ', '遗忘规则DD']) assert.ok(!rawP1.includes(absent), '不应进入本轮请求：' + absent)
    // 同章另一段：本场规则失效，仅章规则仍有效
    const s2 = f.agent.sendChat({ conversationId: s0.conversationId, workId: wid, currentParagraphId: p2, text: '按当前落点继续聊。' }); const r2 = await waitRun(f.agent, s2.runId)
    assert.equal(r2.status, 'done'); const rawP2 = runRequests(f, s2.runId)
    assert.ok(rawP2.includes('仅第二章称呼BB') && rawP2.includes('旧规矩词ZZ') && rawP2.includes('现在新风格XYZ'))
    for (const absent of ['本场只在此段词AA', '过期规则CC', '早先旧风格XYZ', '遗忘规则DD']) assert.ok(!rawP2.includes(absent), '换段后不应进入请求：' + absent)
    // 换下一章：仅章/仅场都不从旧历史复活
    const s3 = f.agent.sendChat({ conversationId: s0.conversationId, workId: wid, currentParagraphId: p3, text: '换到下一章继续。' }); const r3 = await waitRun(f.agent, s3.runId)
    assert.equal(r3.status, 'done'); const rawP3 = runRequests(f, s3.runId)
    assert.ok(rawP3.includes('旧规矩词ZZ') && rawP3.includes('现在新风格XYZ'))
    for (const absent of ['仅第二章称呼BB', '本场只在此段词AA', '过期规则CC', '早先旧风格XYZ', '遗忘规则DD']) assert.ok(!rawP3.includes(absent), '切章后不应进入请求：' + absent)
  } finally { f.cleanup() }
})

test('R49回归·偏好：作者确认前不落库，确认后一次生效并进入下一轮真实请求；跨书修改/停用/升全局被拒', async () => {
  let mode = 'remember'
  const f = fresh((input: any) => {
    const p = String(input.purpose || '')
    if (p === 'storyos_chat' && mode === 'remember') return { toolCalls: [{ id: 'call_pref_confirm', name: 'storyos_remember_preference', arguments: JSON.stringify({ kind: 'ban_expression', content: '确认后才生效词EE', scope: 'work' }) }] }
    if (p === 'storyos_chat' && mode === 'forget_foreign') return { toolCalls: [{ id: 'call_forget_foreign', name: 'storyos_forget_preference', arguments: JSON.stringify({ preferenceId: f.store.one("SELECT id FROM preferences WHERE content='乙书私有规则FF'")?.id || '' }) }] }
    return { text: '好。' }
  })
  try {
    const a = f.works.createWork({ title: '偏好确认甲' }); const b = f.works.createWork({ title: '偏好确认乙' })
    const s0 = f.agent.sendChat({ workId: a.workId, currentParagraphId: a.paragraphId, text: '请记住：这本书别用“确认后才生效词EE”。' })
    const r0 = await waitRun(f.agent, s0.runId)
    const tc0 = r0.toolCalls[0]; assert.equal(tc0.name, 'storyos_remember_preference'); assert.equal(tc0.isError, false)
    assert.equal(tc0.result.status, 'awaiting_author'); assert.ok(tc0.result.actionId)
    assert.equal(f.library.listPreferences(a.workId, { includeInactive: true }).some((p: any) => p.content === '确认后才生效词EE'), false, '未确认零持久偏好')
    assert.equal(f.agent.listAuthorActions(a.workId, 'pending').length, 1)
    const confirmed = await f.agent.confirmAuthorAction(tc0.result.actionId)
    assert.equal(confirmed.action.status, 'executed')
    const rows = f.store.all("SELECT * FROM preferences WHERE work_id=? AND content='确认后才生效词EE'", a.workId)
    assert.equal(rows.length, 1, '作者确认后恰好落库一条'); const prefId = rows[0].id
    assert.ok(f.library.effectivePreferences(a.workId).some((p: any) => p.id === prefId))
    mode = 'chat'
    const s1 = f.agent.sendChat({ conversationId: s0.conversationId, workId: a.workId, currentParagraphId: a.paragraphId, text: '继续写这一段。' }); const r1 = await waitRun(f.agent, s1.runId)
    assert.equal(r1.status, 'done'); assert.ok(runRequests(f, s1.runId).includes('确认后才生效词EE'))
    // 重复确认不重复写入/不叠加版本
    const countBefore = f.store.one('SELECT COUNT(*) n FROM preferences WHERE work_id=?', a.workId).n
    await f.agent.confirmAuthorAction(tc0.result.actionId)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM preferences WHERE work_id=?', a.workId).n, countBefore)
    // 跨书服务层拒绝：不能从甲书改/停用乙书私有规则，不能原地把本书规则升为全局
    const pb = f.library.rememberPreference(b.workId, { kind: 'ban_expression', content: '乙书私有规则FF' })
    const pa = f.library.rememberPreference(a.workId, { kind: 'ban_expression', content: '甲书私有规则AA' })
    assert.throws(() => f.library.updatePreference(pb.preferenceId, { content: '被甲书篡改' }, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_WORK_MISMATCH' && e.status === 409)
    assert.throws(() => f.library.forgetPreference(pb.preferenceId, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_WORK_MISMATCH')
    assert.equal(f.library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.content, '乙书私有规则FF')
    assert.equal(f.library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1)
    assert.throws(() => f.library.updatePreference(pa.preferenceId, { scope: 'global' }, { expectedWorkId: a.workId }), (e: any) => e.code === 'PREFERENCE_SCOPE_IMMUTABLE' && e.status === 409)
    assert.equal(f.store.one('SELECT scope FROM preferences WHERE id=?', pa.preferenceId).scope, 'work')
    assert.equal(f.library.effectivePreferences(b.workId).some((p: any) => p.id === pa.preferenceId), false)
    // Agent 拿着乙书私有 ID 发起停用：先成为待确认建议且零副作用；作者确认时仍被归属校验拒绝
    mode = 'forget_foreign'
    const s2 = f.agent.sendChat({ workId: a.workId, currentParagraphId: a.paragraphId, text: '把刚才那条偏好忘了。' }); const r2 = await waitRun(f.agent, s2.runId)
    const tc2 = r2.toolCalls[0]; assert.equal(tc2.name, 'storyos_forget_preference')
    assert.equal(tc2.result.status, 'awaiting_author'); assert.ok(tc2.result.actionId)
    assert.equal(f.library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1, '未确认前乙书规则不受影响')
    await assert.rejects(() => f.agent.confirmAuthorAction(tc2.result.actionId), (e: any) => e.code === 'PREFERENCE_WORK_MISMATCH' || /另一部作品/.test(String(e.message || '')))
    assert.equal(f.agent.getAuthorAction(tc2.result.actionId).status, 'failed')
    assert.equal(f.library.listPreferences(b.workId).find((p: any) => p.id === pb.preferenceId)?.active, 1, '确认失败后乙书规则仍有效')
    const freshR2 = f.agent.getRun(s2.runId); assert.equal(freshR2.toolCalls[0].isError, true, '失败确认必须留下错误回执而不是成功')
  } finally { f.cleanup() }
})
