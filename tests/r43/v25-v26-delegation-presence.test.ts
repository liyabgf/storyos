import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness, waitFor } from './r43-harness.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { send } from './harness.ts'

function explorationModel(opts: { block?: () => Promise<void> | null; needsToolFirst?: boolean } = {}) {
  const llm = new FakeLlm(async (input: any) => {
    const p = String(input.purpose || '')
    const msgs = JSON.stringify(input.messages || [])
    // R47：默认候选是自主工具循环，不再有固定的取材/草稿/复读/修订阶段 purpose。
    if (p === 'storyos_candidate_agent') {
      const wait = opts.block?.(); if (wait) await wait
      const target = /TARGET (p_[a-z0-9]+)/.exec(msgs)?.[1] || null
      if (opts.needsToolFirst && !(input.messages || []).some((m: any) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'call_read_budget', name: 'storyos_read_paragraph', arguments: JSON.stringify({ paragraphId: target }) }] }
      let text: string
      if (msgs.includes('作者接手后：她只在门边站了一瞬。')) text = '新版本接着作者改后的句子写：她只在门边站了一瞬，随后抬手。'
      else text = '候选定稿：她停在门外，屋内的人是谁仍未定。'
      return JSON.stringify({ paragraphs: [{ targetId: target, text }], note: '独立候选，不改正文', keepReason: '' })
    }
    return '默认'
  })
  return llm
}

test('V25 持续托付：后台完成约定两版且保留未知；预算耗尽不扩发；接管只失效受影响稿；交还只用新句且不重跑未改工作；暂停/取消/重启不盲重发', async () => {
  // A：作者离界面后真实后台完成两版；原正文不动；保留项进入候选上下文；预算耗尽不追加
  const exA = explorationModel(); const h = makeR43Harness({ postRead: false, exploreLlm: exA }); try {
    const w = h.works.createWork({ title: '合成持续托付' }); h.works.saveParagraph(w.workId, w.paragraphId, '雨夜，她走到旅店门口，还没有推门。'); const conv = h.agent.createConversation({ workId: w.workId }).id
    const m = h.r43.mandates.create(w.workId, { conversationId: conv, authorText: '先按这个方向写出她进门前的两版候选，屋内的人是谁先别定；我出去一下，预算最多两版。', deliverable: '她进门前的两版可读候选', reserved: ['屋内的人身份由作者决定，不得写死', '只写到进门之前，不扩成整章'], allowedScopes: ['candidate'], budget: { maxVersions: 2 } })
    assert.equal(m.status, 'active'); assert.deepEqual(m.remaining.versions, 2)
    const call0 = exA.calls.length
    const started = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 2, instruction: '写她进门前的两版独立候选；屋内的人是谁留空，只形成候选。', targetParagraphId: w.paragraphId })
    assert.equal(started.batch.versions, 2); assert.equal(started.mandate.used.versions, 2)
    // 作者离开 UI，仅等后台真实完成（非外层替写，候选由 ExploreService 主流程产生）
    const done = await h.explore.waitForBatch(started.batch.id, 10000); assert.equal(done.status, 'done'); assert.equal(done.candidates.length, 2); assert.ok(done.candidates.every((c: any) => c.status === 'done' && c.finalText.includes('屋内的人是谁仍未定')))
    assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '雨夜，她走到旅店门口，还没有推门。', '托付交付的是候选，不改正式正文')
    const reqs = exA.calls.slice(call0).map((c: any) => JSON.stringify(c.input)).join('\n'); assert.ok(reqs.includes('屋内的人身份由作者决定，不得写死')); assert.ok(reqs.includes('只写到进门之前，不扩成整章')); assert.ok(reqs.includes('她进门前的两版可读候选')); assert.ok(!reqs.includes('屋内的人是旅店老板') && !reqs.includes('身份是'))
    const callsBeforeExhaust = exA.calls.length; assert.throws(() => h.r43.mandates.createDelegatedBatch(m.id, { scope: 'direction', versions: 1, instruction: '再加一版' }), (e: any) => e.code === 'MANDATE_BUDGET_EXHAUSTED'); assert.equal(h.r43.mandates.get(m.id).status, 'exhausted'); assert.equal(exA.calls.length, callsBeforeExhaust, '预算耗尽不发起新调用'); assert.equal(h.explore.listBatches(w.workId).length, 1); assert.ok(h.r43.mandates.get(m.id).events.some((e: any) => e.kind === 'batch_started')); assert.equal(h.r43.mandates.get(m.id).remaining.versions, 0)
  } finally { h.close() }

  // B：作者在工作进行中只改一句再交还；受影响在途旧稿取消；无关已完成工作不重跑；后续使用新句
  let release!: () => void; let gate: Promise<void> | null = null
  const model = explorationModel({ block: () => gate })
  const h2 = makeR43Harness({ exploreLlm: model, postRead: false }); try {
    const w = h2.works.createWork({ title: '合成接管交还' }); h2.works.saveParagraph(w.workId, w.paragraphId, '原先第一段：她站在门外。'); const p2 = h2.works.addParagraph(w.workId, w.chapterId, { text: '第二段：雨落在屋檐。' }).paragraphId
    const m = h2.r43.mandates.create(w.workId, { deliverable: '两处候选', reserved: ['不覆盖作者已改的字'], allowedScopes: ['candidate'], budget: { maxVersions: 4, maxModelCalls: 30 } })
    const first = h2.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只写第二段雨景候选。', targetParagraphId: p2 }); const done1 = await h2.explore.waitForBatch(first.batch.id, 8000); assert.equal(done1.status, 'done'); const unrelatedId = done1.candidates[0].id
    // 开启一个正在改写第一段的在途候选，进入真实 drafting 后挂起等作者插手
    let resolver!: () => void; gate = new Promise<void>(r => { resolver = r }); release = () => { gate = null; resolver() }
    const pending = h2.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '改写第一段候选。', targetParagraphId: w.paragraphId }).batch.id
    const pendingCandId = h2.r43.mandates.batchesFor(m.id).find((b: any) => b.id === pending)!.id; const pc = await (async () => { let found: string | null = null; await waitFor(() => { const b = h2.explore.batchView(pending); const c = b.candidates[0]; if (c && ['running'].includes(c.status) && h2.store.one('SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE ?', pending, '%candidate_agent%').n > 0) { found = c.id; return true } return false }, 4000); return found! })()
    const beforeCalls = model.calls.length
    // 作者中途亲手改这一句；在途旧稿失去资格，但只影响这段，不动另一段已完成候选
    const newSentence = '作者接手后：她只在门边站了一瞬。'
    const take = h2.r43.mandates.authorTakeover(m.id, { paragraphId: w.paragraphId, text: newSentence, expectedVersion: h2.works.getSnapshot(w.workId).chapters[0].paragraphs[0].version, note: '这里我自己来，后面接着写。' })
    assert.ok(take.saved.opId); assert.equal(h2.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newSentence); assert.equal(take.mandate.status, 'handback'); assert.ok(take.cancelledCandidateIds.includes(pc)); assert.equal(h2.explore.candidateView(pc).status, 'cancelled'); assert.equal(h2.explore.candidateView(unrelatedId).status, 'done'); assert.equal(h2.explore.batchView(pending).status, 'cancelled'); assert.match(take.mandate.checkpoint.handover.protectedText, /作者接手后/)
    release(); await new Promise(r => setTimeout(r, 40)); assert.equal(h2.explore.candidateView(pc).status, 'cancelled', '迟到的挂起旧回传不能覆盖/复活取消稿'); assert.equal(h2.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newSentence, '旧回传不能覆盖作者新句'); assert.equal(model.calls.length, beforeCalls, '挂起只解除原调用，没有新增重发')
    // 交还：不自动重跑；已完成且未受影响的候选仍可复用，取消稿不复活
    const callsBeforeReturn = model.calls.length; const returned = h2.r43.mandates.returnToModel(m.id, '后面按我改的接着写'); assert.equal(returned.mandate.status, 'active'); assert.equal(returned.continuation.rerunAutomatically, false); assert.equal(model.calls.length, callsBeforeReturn); assert.match(returned.continuation.protectedText, /作者接手后/); assert.ok(returned.continuation.reuseCandidates.some((c: any) => c.candidateId === unrelatedId)); assert.ok(!returned.continuation.reuseCandidates.some((c: any) => c.candidateId === pc)); assert.equal(h2.explore.candidateView(unrelatedId).llmCalls?.length || (h2.explore.candidateView(unrelatedId, { includeTrace: true }).llmCalls.length), 1, '未改工作不重跑，实际仍只有一版一次调用')
        // 交还后的新工作读取作者新句而非旧稿（先让我们脚本识别新句）；只新增这一版，采用候选也不会覆盖新句
    const cBefore = model.calls.length
    const cont = h2.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '沿用我改的这一句，后面只续写候选。', targetParagraphId: w.paragraphId }); const cb = await h2.explore.waitForBatch(cont.batch.id, 8000); assert.equal(cb.status, 'done'); const cc = cb.candidates[0]; assert.match(cc.finalText, /新版本接着作者改后的句子写/); assert.ok(cc.finalText.includes('她只在门边站了一瞬')); const newReq = model.calls.slice(cBefore).map((c: any) => JSON.stringify(c.input)).join('\n'); assert.ok(newReq.includes(newSentence)); assert.ok(!newReq.includes('原先第一段：她站在门外。'), '交还后不恢复被作者改掉的旧句'); assert.equal(h2.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, newSentence, '新候选不自动覆盖作者句'); assert.equal(h2.r43.mandates.get(m.id).used.versions, 3)
    assert.ok(pendingCandId && pc)
  } finally { if (gate) release(); h2.explore.cancelAll(); h2.close() }

  // C/D：暂停、取消、重启恢复：没有新授权绝不自行恢复或重发未知付费调用
  let rel3!: () => void; let g3: Promise<void> | null = null; const m3model = explorationModel({ block: () => g3 }); const h3 = makeR43Harness({ exploreLlm: m3model, postRead: false }); try {
    const w = h3.works.createWork({ title: '合成暂停取消' }); h3.works.saveParagraph(w.workId, w.paragraphId, '原句仍在。'); const m = h3.r43.mandates.create(w.workId, { deliverable: '候选', allowedScopes: ['candidate'], budget: { maxVersions: 3 } })
    let resolveG!: () => void; g3 = new Promise<void>(r => { resolveG = r }); rel3 = () => { g3 = null; resolveG() }
    const b = h3.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '候选', targetParagraphId: w.paragraphId }).batch.id
    await waitFor(() => h3.store.one('SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE ?', b, '%candidate_agent%').n > 0, 4000)
    const callCount = m3model.calls.length
    const paused = h3.r43.mandates.pause(m.id, '作者暂停'); assert.equal(paused.status, 'paused'); assert.equal(h3.explore.batchView(b).status, 'cancelled'); rel3(); await new Promise(r => setTimeout(r, 30)); assert.equal(h3.r43.mandates.get(m.id).status, 'paused'); assert.equal(m3model.calls.length, callCount); assert.throws(() => h3.r43.mandates.createDelegatedBatch(m.id, { scope: 'direction', versions: 1, instruction: '暂停时不能派' }), (e: any) => e.code === 'MANDATE_NOT_ACTIVE'); assert.equal(m3model.calls.length, callCount)
    assert.equal(h3.r43.mandates.resume(m.id).status, 'active'); const cancelled = h3.r43.mandates.cancel(m.id, '作者取消'); assert.equal(cancelled.status, 'cancelled'); assert.throws(() => h3.r43.mandates.resume(m.id), (e: any) => e.code === 'MANDATE_NOT_PAUSED'); assert.throws(() => h3.r43.mandates.createDelegatedBatch(m.id, { scope: 'direction', versions: 1, instruction: '取消后不能派' }), (e: any) => e.code === 'MANDATE_NOT_ACTIVE'); assert.equal(m3model.calls.length, callCount)
  } finally { if (g3) rel3(); h3.explore.cancelAll(); h3.close() }
  // D：进程恢复对账（独立挂起调用）只标 unknown/needs_attention，不自动重发
  let rel4!: () => void; let g4: Promise<void> | null = null; const m4model = explorationModel({ block: () => g4 }); const h4 = makeR43Harness({ exploreLlm: m4model, postRead: false }); try {
    const w = h4.works.createWork({ title: '合成恢复' }); h4.works.saveParagraph(w.workId, w.paragraphId, '重启前的正文。'); const m = h4.r43.mandates.create(w.workId, { deliverable: '候选', allowedScopes: ['candidate'], budget: { maxVersions: 2, maxModelCalls: 12 } })
    let resolveG4!: () => void; g4 = new Promise<void>(r => { resolveG4 = r }); rel4 = () => { g4 = null; resolveG4() }
    const b = h4.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '候选', targetParagraphId: w.paragraphId }).batch.id
    await waitFor(() => h4.store.one('SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE ?', b, '%candidate_agent%').n > 0, 4000)
    const callsBefore = m4model.calls.length; const ex = h4.explore.reconcileInterrupted(); const affected = h4.r43.mandates.reconcileAfterRestart(); assert.ok(ex.candidates >= 1); assert.equal(affected.length, 1); assert.equal(affected[0].status, 'needs_attention'); assert.ok(affected[0].events.some((e: any) => e.kind === 'interrupted_needs_attention')); assert.equal(m4model.calls.length, callsBefore, '重启对账不自动重发未知调用'); assert.equal(h4.r43.mandates.get(m.id).status, 'needs_attention')
    rel4(); await new Promise(r => setTimeout(r, 30)); assert.equal(h4.r43.mandates.get(m.id).status, 'needs_attention'); assert.equal(m4model.calls.length, callsBefore)
  } finally { if (g4) rel4(); h4.explore.cancelAll(); h4.close() }
})

test('V26 作者当前现场：选区/刚撤销/对照作为可过期线索，不构成授权；切书解绑失效、清理与查看无副作用', async () => {
  const h = makeR43Harness(); try {
    const A = h.works.createWork({ title: '现场甲' }); const B = h.works.createWork({ title: '现场乙' }); h.works.saveParagraph(A.workId, A.paragraphId, '原来的句子写在这里。'); h.works.saveParagraph(B.workId, B.paragraphId, '乙书自己的句子。')
    const cA = h.agent.createConversation({ workId: A.workId }).id; const cB = h.agent.createConversation({ workId: B.workId }).id; const llm0 = h.mainLlm.calls.length
    const p0 = h.r43.presence.setPresence(cA, { workId: A.workId, paragraphId: A.paragraphId, selection: { paragraphId: A.paragraphId, start: 0, end: 5, text: '原来的句子' }, note: '这里不对', compare: { a: '第一版候选的末句', b: '第二版候选的末句' } })
    assert.equal(p0.selection.text, '原来的句子'); assert.equal(p0.version, 1); assert.equal(h.r43.presence.setPresence(cB, { workId: B.workId, paragraphId: B.paragraphId }).workId, B.workId)
    // 只看 / 停留 / 反复读取：不调用模型、不改版本或绑定状态
    const vBefore = h.r43.presence.getPresence(cA).version, uBefore = h.r43.presence.getPresence(cA).updatedAt; for (let i = 0; i < 5; i++) h.r43.presence.getPresence(cA); assert.equal(h.r43.presence.getPresence(cA).version, vBefore); assert.equal(h.r43.presence.getPresence(cA).updatedAt, uBefore); assert.equal(h.mainLlm.calls.length, llm0); assert.equal(h.store.all('SELECT id FROM preferences').length, 0)
    // 选它来聊：“这里”对应现场原句与对照两版进入请求；不是永久学习或自动改稿
    const s1 = await send(h.agent, { workId: A.workId, conversationId: cA, text: '这里不对，还是刚才那个感觉；顺便对照一下两版，先别改。' }, ['你指的是这句“原来的句子写在这里。”吧？你先说说哪里不对。'])
    const req1 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', s1.runId).request_json; assert.ok(req1.includes('原来的句子写在这里。')); assert.ok(req1.includes('第一版候选的末句') && req1.includes('第二版候选的末句')); assert.ok(req1.includes('不是永久偏好或改稿授权')); assert.equal(h.works.getSnapshot(A.workId).chapters[0].paragraphs[0].text, '原来的句子写在这里。'); assert.equal(h.library.listPreferences(A.workId).length, 0); assert.equal(h.mainLlm.reviews.length, 0, '只聊现场不触发写工具复核或派工')
    // 作者真的改了一句（版本前进）：旧选区过期，不能再拿旧版本位置当“这里”去直接改；仍可分析/澄清
    const edit = h.works.saveParagraph(A.workId, A.paragraphId, '作者改过的句子写在这里。'); const stale = h.r43.presence.presenceForModel(cA, A.workId); assert.equal(stale.selection.valid, false); assert.equal(stale.selection.stale, true); assert.equal(stale.currentParagraph.version, 3); assert.equal(stale.currentParagraph.text, '作者改过的句子写在这里。')
    const s2 = await send(h.agent, { workId: A.workId, conversationId: cA, text: '这里的“原来的句”现在还算数吗？' }, ['那是上一个版本的话，你现在改成了“作者改过的句子写在这里。”；我只能先分析，不能直接替换旧位置。'])
    const req2 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', s2.runId).request_json; assert.ok(req2.includes('现场选区已过期') || req2.includes('已过期/版本改变')); assert.ok(req2.includes('作者改过的句子写在这里。')); assert.ok(!JSON.stringify(s2.run).includes('"replacement"'))
    // 刚撤销的一笔：作者真实撤销后现场记录操作 ID，下一句“还是刚才那个”能看见
    const undo = h.works.undoOperation(edit.opId); const undoId = undo.opId || undo.result?.undoOpId || h.store.one("SELECT id FROM operations WHERE work_id=? AND type LIKE 'undo%' ORDER BY seq DESC LIMIT 1", A.workId).id; h.r43.presence.noteOperation(A.workId, cA, undoId)
    const seenP = h.r43.presence.presenceForModel(cA, A.workId); assert.ok(seenP.recentOperations.some((o: any) => o.opId === undoId && o.status === 'applied')); assert.equal(seenP.currentParagraph.text, '原来的句子写在这里。')
    const s3 = await send(h.agent, { workId: A.workId, conversationId: cA, text: '还是刚才撤销前那句吗？' }, ['对，撤销后回到了“原来的句子写在这里。”。'])
    const req3 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', s3.runId).request_json; assert.ok(req3.includes('最近操作：') && req3.includes(undoId)); assert.equal(h.works.getSnapshot(A.workId).chapters[0].paragraphs[0].text, '原来的句子写在这里。')
    // 切书/解绑：旧会话的现场不得指向当前乙书；旧引用无权跨书，重新在新会话绑定乙现场才可用
    assert.equal(h.r43.presence.presenceForModel(cA, B.workId).expired, true); assert.equal(h.r43.presence.presenceForModel(cB, B.workId).paragraphId, B.paragraphId); assert.throws(() => h.agent.sendChat({ workId: B.workId, conversationId: cA, text: '换到乙书继续。' }), (e: any) => e.code === 'CONVERSATION_SCOPE_MISMATCH'); const runsBefore = h.store.all('SELECT id FROM runs').length
    const sb = await send(h.agent, { workId: B.workId, conversationId: cB, text: '这里才是乙书的现场吗？' }, ['这里是乙书“乙书自己的句子。”这一段。']); const reqB = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', sb.runId).request_json; assert.ok(reqB.includes('乙书自己的句子。')); assert.ok(!reqB.includes('作者改过的句子写在这里。')); assert.ok(!reqB.includes('第一版候选的末句')); assert.equal(h.store.all('SELECT id FROM runs').length, runsBefore + 1)
    // 作者清理：现场不再进入后续请求
    const cleared = h.r43.presence.clearPresence(cA, '作者清除'); assert.equal(cleared.workId, null); assert.equal(h.r43.presence.presenceForModel(cA, A.workId), null)
    const s4 = await send(h.agent, { workId: A.workId, conversationId: cA, text: '清掉以后还记得“这里”吗？' }, ['现场线索已清掉，我现在只看到当前正文，需要你重新指出。'])
    const req4 = h.store.one('SELECT request_json FROM llm_calls WHERE run_id=? ORDER BY seq LIMIT 1', s4.runId).request_json; assert.ok(!req4.includes('作者当前现场')); assert.ok(!req4.includes('第一版候选的末句')); assert.equal(h.mainLlm.reviews.length, 0, '全程没有因查看现场或普通聊天发起写审')
  } finally { h.close() }
})

test('V25 审计回归：maxModelCalls=1 时真实模型只准执行1次，第2次发出前即停并如实耗尽', async () => {
  // 让第一调用先要一次真实补读，于是第二次成稿调用必须在发出前就被同一额度挡住。
  const ex = explorationModel({ needsToolFirst: true }); const h = makeR43Harness({ exploreLlm: ex, postRead: false }); try {
    const w = h.works.createWork({ title: '硬额度一调用' }); h.works.saveParagraph(w.workId, w.paragraphId, '原句仍在。');
    const m = h.r43.mandates.create(w.workId, { deliverable: '一版候选', allowedScopes: ['candidate'], budget: { maxVersions: 3, maxModelCalls: 1 } });
    const started = h.r43.mandates.createDelegatedBatch(m.id, { scope: 'paragraph', versions: 1, instruction: '只试一次。', targetParagraphId: w.paragraphId }); const done = await h.explore.waitForBatch(started.batch.id, 8000); const c = done.candidates[0];
    assert.equal(ex.calls.length, 1, '不能先发完取材/草稿/复读/修订再事后记账'); assert.equal(c.status, 'failed'); assert.equal(c.errorCode, 'MANDATE_BUDGET_EXHAUSTED'); assert.equal(Number(h.store.one('SELECT COUNT(*) n FROM llm_calls WHERE batch_id=?', started.batch.id).n), 1);
    const after = h.r43.mandates.get(m.id); assert.equal(after.status, 'exhausted'); assert.equal(after.remaining.modelCalls, 0); assert.equal(after.remaining.usedModelCalls, 1); assert.ok(after.events.some((e: any) => e.kind === 'budget_exhausted')); assert.throws(() => h.r43.mandates.createDelegatedBatch(m.id, { scope: 'direction', versions: 1, instruction: '不能再发' }), (e: any) => e.code === 'MANDATE_NOT_ACTIVE' && e.status === 409); assert.equal(ex.calls.length, 1);
    assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text, '原句仍在。');
  } finally { h.close() }
})

test('V26 审计回归：已绑定当前段后仅更新compare/note不丢段落与选区，会话id不被误当段落id', () => {
  const h = makeR43Harness(); try { const w = h.works.createWork({ title: '现场仅更新对照' }); h.works.saveParagraph(w.workId, w.paragraphId, '原来的句子写在这里。'); const c = h.agent.createConversation({ workId: w.workId }).id;
    const first = h.r43.presence.setPresence(c, { workId: w.workId, paragraphId: w.paragraphId, selection: { paragraphId: w.paragraphId, start: 0, end: 5, text: '原来的句子' }, note: '这里不对' }); assert.equal(first.paragraphId, w.paragraphId);
    const updated = h.r43.presence.setPresence(c, { workId: w.workId, compare: { a: '第一版候选的末句', b: '第二版候选的末句' }, note: '对照两版' });
    assert.equal(updated.paragraphId, w.paragraphId); assert.deepEqual(updated.selection, first.selection, '仅更新compare不清掉已冻结选区'); assert.deepEqual(updated.compare, { a: '第一版候选的末句', b: '第二版候选的末句' }); assert.equal(updated.workId, w.workId); assert.equal(updated.note, '对照两版');
    const modelP = h.r43.presence.presenceForModel(c, w.workId); assert.equal(modelP.paragraphId, w.paragraphId); assert.equal(modelP.currentParagraph.text, '原来的句子写在这里。'); assert.equal(modelP.selection.valid, true); assert.equal(modelP.compare.b, '第二版候选的末句');
    const autoPresence = h.r43.presence.setPresence(c, { workId: w.workId, paragraphId: w.paragraphId }); assert.equal(autoPresence.note, '对照两版', '界面自动同步段/选区不带note时不能误清作者对照备注'); assert.deepEqual(autoPresence.compare, updated.compare); const authorEdit = h.works.saveParagraph(w.workId, w.paragraphId, '作者刚在界面改过的新句。'); assert.equal(h.r43.presence.noteOperation(w.workId, null, authorEdit.opId!).updated, 1); const noted = h.r43.presence.presenceForModel(c, w.workId); assert.ok(noted.recentOperations.some((o: any) => o.opId === authorEdit.opId)); assert.equal(noted.currentParagraph.text, '作者刚在界面改过的新句。', '模型可看见刚撤销/改过的实际来源');
  } finally { h.close() }
})

test('V25 正常编辑器保存自动接管：活跃托付转handback、仅取消同段在途稿、保存的不是假装仍在后台', async () => {
  let release!:()=>void;let gate:Promise<void>|null=null;const model=explorationModel({block:()=>gate});const h=makeR43Harness({exploreLlm:model,postRead:false});try{
    const w=h.works.createWork({title:'普通编辑器接管'});h.works.saveParagraph(w.workId,w.paragraphId,'作者原来这句。');const m=h.r43.mandates.create(w.workId,{deliverable:'候选',allowedScopes:['candidate'],budget:{maxVersions:2,maxModelCalls:30}})
    let resolveG!:()=>void;gate=new Promise<void>(r=>{resolveG=r});release=()=>{gate=null;resolveG()};const started=h.r43.mandates.createDelegatedBatch(m.id,{scope:'paragraph',versions:1,instruction:'候选',targetParagraphId:w.paragraphId});const bid=started.batch.id
    await waitFor(()=>h.store.one('SELECT COUNT(*) n FROM llm_calls WHERE batch_id=? AND purpose LIKE ?',bid,'%candidate_agent%').n>0,4000);const running=h.explore.batchView(bid).candidates[0];assert.equal(running.status,'running')
    const newSentence='作者在普通编辑器改成这句。';const saved=h.works.saveParagraph(w.workId,w.paragraphId,newSentence);const hooked=h.r43.mandates.noteAuthorSaved(w.workId,w.paragraphId,saved);assert.equal(hooked.updated,1);assert.ok(hooked.cancelledCandidateIds.includes(running.id))
    const hm=h.r43.mandates.get(m.id);assert.equal(hm.status,'handback');assert.equal(hm.checkpoint.handover.protectedText,newSentence);assert.equal(hm.checkpoint.handover.sourceOpId,saved.opId);assert.ok(hm.events.some((e:any)=>e.kind==='author_took_over'&&e.detail.via==='author_editor_save'));assert.equal(h.explore.candidateView(running.id).status,'cancelled')
    release();await new Promise(r=>setTimeout(r,40));assert.equal(h.explore.candidateView(running.id).status,'cancelled');assert.equal(h.works.getSnapshot(w.workId).chapters[0].paragraphs[0].text,newSentence,'迟到旧回传不能覆盖普通编辑器新句');assert.equal(h.r43.mandates.get(m.id).status,'handback')
  }finally{if(gate)release();h.close()}
})
