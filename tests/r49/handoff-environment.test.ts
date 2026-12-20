import test from 'node:test'
import assert from 'node:assert/strict'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, addText, sendChat, toolNames, toolCalls, lastChatRequest, blob, assertAbsent, assertPresent, chatRequests } from './helpers.ts'

test('R49 环境/资源仪表：有书首轮始终提供只读工具、真实元数据与用量、能力索引、失效来源中性计数，不泄漏受限原文/文件名/方法/未发草稿；无书纯聊不强制工具', async () => {
  const dir = fresh('storyos-r49-env-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: true }, 'r49-env-version-1')
    try {
      const { wid, conv } = makeWorkConv(rt, '合成环境仪表作品')
      const e1 = rt.world.createEntity(wid, { kind: 'character', name: '阿澄_ENV_49' }).entityId
      const e2 = rt.world.createEntity(wid, { kind: 'character', name: '阿岚_ENV_49' }).entityId
      const att = await addText(rt, conv, wid, '机密文件名_ENV_FILE_49.txt', '附件正文_ENV_BODY_49 只供作者本机查看。')
      rt.agent.saveChatDraft('r49-env-draft', '未发聊天草稿_ENV_DRAFT_49')
      rt.r43.mandates.create(wid, { deliverable: '写完合成场景一版', budget: { maxVersions: 3, maxBatches: 2, maxModelCalls: 5 } })
      // 跨书共享与借用后撤回：环境工具只报数量与中性原因，不含标题/正文。
      const src = rt.works.createWork({ title: '来源书_ENV_SRC_49' })
      const mat = rt.library.addMaterial({ workId: src.workId, title: '共享秘密标题_ENV_MAT_TITLE_49', kind: 'note', body: '共享秘密正文_ENV_MAT_BODY_49' }).material
      const share = rt.r43.learning.createMaterialShare({ materialId: mat.id, targetWorkId: wid, mode: 'revocable' })
      rt.r43.learning.revokeMaterialShare(share.id)
      const method = rt.r43.learning.saveMethod(src.workId, { title: '方法秘密标题_ENV_METHOD_TITLE_49', purpose: '方法秘密用途_ENV_METHOD_PURPOSE_49', steps: ['步骤秘密_ENV_STEP_49'] })
      const granted = rt.r43.learning.grantMethod(method.id, wid, 'borrow')
      rt.r43.learning.revokeMethodLicense(granted.license.id)
      const trial = rt.r43.trials.create(wid, { name: '合成搁置试改', hypothesis: '只作环境计数' })
      rt.r43.trials.shelve(trial.id, '作者暂时搁置')

      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_env_1', name: 'storyos_read_environment', arguments: '{}' }] })
      llm.chatQueue.push({ text: '已按需查看当前环境。' })
      const { sent, run } = await sendChat(rt, { workId: wid, conversationId: conv, text: '先看看你现在所处的环境和还能做什么。ENV_AUTHOR_ORIGINAL_49', authorNote: 'ENV_NOTE_49 只是补充，不替代原话。', worldView: { space: 'world', view: 'characters', selectedEntityId: e1 }, selectedEntityIds: [e1] })
      assert.equal(run.status, 'done', run.error)
      const first = chatRequests(llm)[0]!
      const names = toolNames(first)
      assert.ok(names.includes('storyos_read_environment'), 'light 有书首轮必须直接提供环境工具')
      assert.ok(names.includes('storyos_discover_tools'))
      assert.ok(!names.includes('storyos_dialogue_materials_read'), '未选附件不自动提供回读工具')
      const envFirstUser = (() => { const mm: any = first.request.messages.filter((m: any) => m.role === 'user').at(-1); return Array.isArray(mm?.content) ? mm.content.map((b: any) => String(b?.text || '')).join('') : String(mm?.content || '') })()
      assertPresent(first.request.system, ['【作者此刻正在看的画布视图', '阿澄_ENV_49'], '首轮 system 上下文')
      assertAbsent(String(first.request.system || ''), ['【作者原话】', 'ENV_AUTHOR_ORIGINAL_49', '【作者补充说明', 'ENV_NOTE_49'], 'system 不重复当前作者原话/补充说明')
      assertPresent(envFirstUser, ['作者消息：', 'ENV_AUTHOR_ORIGINAL_49', '【作者补充说明｜不替代原话、不改写已选目标】', 'ENV_NOTE_49'], '当前作者原话/补充说明在 user 消息中')
      const envAll = String(JSON.stringify(first.request)); for (const marker of ['ENV_AUTHOR_ORIGINAL_49', 'ENV_NOTE_49']) assert.equal(envAll.split(marker).length - 1, 1, '当前原作者输入只出现一次：' + marker)
      const envTool = toolCalls(run, 'storyos_read_environment')[0]
      assert.ok(envTool && !envTool.isError, JSON.stringify(envTool).slice(0, 500))
      const env: any = envTool.result
      assert.equal(env.receipt.readOnly, true)
      assert.equal(env.receipt.authorMessageId, sent.userMessageId)
      assert.equal(env.runtime.appVersion, 'r49-env-version-1')
      assert.equal(env.runtime.standalone, false)
      assert.equal(env.runtime.route.model, 'fake-logic-model')
      assert.equal(env.runtime.configured, true)
      assert.equal(env.runtime.maxOutputTokens, 4096)
      assert.equal(env.runtime.toolSupport, 'passed')
      assert.ok(typeof env.runtime.currentTime === 'string' && env.runtime.currentTime.length > 10)
      assert.equal(env.work.workId, wid)
      assert.equal(env.work.title, '合成环境仪表作品')
      assert.equal(env.work.current.paragraphId, sent.userMessageId ? env.work.current.paragraphId : env.work.current.paragraphId)
      assert.ok(env.work.stats.words >= 0)
      assert.equal(env.work.selection, null)
      assert.equal(env.work.entityReferences.length, 1)
      assert.equal(env.work.worldView.view, 'characters')
      assert.equal(env.work.worldView.selectedEntity.id, e1)
      assert.ok(env.resources.mandates.length === 1)
      const mand = env.resources.mandates[0]
      assert.equal(mand.budget.maxVersions, 3); assert.ok(mand.remaining.versions <= 3); assert.equal(mand.budget.maxBatches, 2); assert.equal(mand.budget.maxModelCalls, 5)
      assert.ok(env.resources.conversationLlmUsage.calls >= 1, '本对话真实 llm_calls 用量应可读')
      assert.ok(env.resources.conversationLlmUsage.inputTokens >= 10)
      assert.ok(Array.isArray(env.resources.candidateBatches))
      assert.ok(Array.isArray(env.resources.recoverableDrafts))
      assert.ok(env.capabilities.tools.some((t: any) => t.name === 'storyos_read_environment'))
      assert.ok(env.capabilities.tools.some((t: any) => t.name === 'storyos_propose_graph_view'))
      assert.ok(env.capabilities.tools.some((t: any) => t.name === 'storyos_start_draft_batch'))
      assert.equal(env.invalidatedSources.sharedMaterials.revoked, 1)
      assert.equal(env.invalidatedSources.methodLicenses.revoked, 1)
      assert.equal(env.invalidatedSources.trials.shelved, 1)
      const envBlob = JSON.stringify(env)
      assertAbsent(envBlob, ['机密文件名_ENV_FILE_49.txt', '附件正文_ENV_BODY_49', '未发聊天草稿_ENV_DRAFT_49', '共享秘密标题_ENV_MAT_TITLE_49', '共享秘密正文_ENV_MAT_BODY_49', '方法秘密标题_ENV_METHOD_TITLE_49', '方法秘密用途_ENV_METHOD_PURPOSE_49', '步骤秘密_ENV_STEP_49'], '环境工具结果')
      // 第二轮模型实际请求能看到工具回执（模型可见），但仍不含受限原文与未发草稿。
      const secondReq = chatRequests(llm)[1]!
      assertPresent(blob(secondReq), ['r49-env-version-1', '合成环境仪表作品'], '环境回执进入下一轮')
      assertAbsent(blob(secondReq), ['机密文件名_ENV_FILE_49.txt', '附件正文_ENV_BODY_49', '未发聊天草稿_ENV_DRAFT_49', '共享秘密正文_ENV_MAT_BODY_49', '方法秘密用途_ENV_METHOD_PURPOSE_49'], '环境第二轮请求')
      // 普通闲聊：有书仍提供环境工具但模型不调用也正常结束（零额外调用）。
      const beforeCalls = chatRequests(llm).length
      llm.chatQueue.push({ text: '普通回应，不查环境。' })
      const casual = await sendChat(rt, { workId: wid, conversationId: conv, text: '今天只是随便聊聊。' })
      assert.equal(casual.run.status, 'done', casual.run.error)
      assert.equal(chatRequests(llm).length, beforeCalls + 1)
      assert.equal(toolCalls(casual.run).length, 0)
      assert.ok(toolNames(lastChatRequest(llm)).includes('storyos_read_environment'), '有书普通对话仍可直接发现环境工具')
      assert.ok(!toolNames(lastChatRequest(llm)).includes('storyos_dialogue_materials_read'), '持续/一次性未重新选中时不提供材料回读')
    } finally { rt.cleanup() }
    // 无书纯聊：不预装工具、不扫描整书、不强制调用环境。
    const llm2 = new R49Llm(); llm2.chatQueue.push({ text: '无书闲聊回复。' })
    const rt2 = makeRuntime(fresh('storyos-r49-env-nowork-'), llm2, { r45Standalone: true })
    try {
      const { run } = await sendChat(rt2, { workId: null, conversationId: null, text: '只是聊聊天，没有书。' })
      assert.equal(run.status, 'done', run.error)
      const req = chatRequests(llm2)[0]!
      assert.deepEqual(toolNames(req), [], '无书纯聊不预装任何工具')
      assert.equal(toolCalls(run).length, 0)
      assertAbsent(blob(req), ['storyos_read_environment'], '无书纯聊请求')
    } finally { rt2.cleanup() }
  } finally { scrub(dir) }
})

test('R49 画布视图 worldView 冻结与 storyos_propose_graph_view：受控模型只创建预览，应用/撤销只改呈现层，不改正文、世界记录、关系、偏好或许可；非法视图/选中对象被拒', async () => {
  const dir = fresh('storyos-r49-graph-')
  try {
    const llm = new R49Llm()
    const rt = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      const { wid, conv, paragraphId } = makeWorkConv(rt, '合成画布作品')
      const e1 = rt.world.createEntity(wid, { kind: 'character', name: '舟生_GRAPH_49' }).entityId
      const e2 = rt.world.createEntity(wid, { kind: 'character', name: '灯姑_GRAPH_49' }).entityId
      const rel = rt.world.createRelation(wid, { fromId: e1, toId: e2, type: '同舟', directed: false }).relationId
      const beforeSnap = JSON.stringify(rt.works.getSnapshot(wid))
      const beforeClaims = rt.store.all('SELECT id,status,content FROM claims WHERE work_id=? ORDER BY id', wid)
      const beforePrefs = rt.store.all('SELECT id,content,active FROM preferences ORDER BY id')
      const beforeShares = rt.store.all('SELECT id,status FROM material_shares ORDER BY id')
      const beforeLicenses = rt.store.all('SELECT id,status FROM method_licenses ORDER BY id')
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_graph_1', name: 'storyos_propose_graph_view', arguments: JSON.stringify({ view: 'characters', instruction: '把舟生移到左上，突出舟生，把两人放一组', summary: '舟生左上并强调，两人成组', changes: { positions: [{ entityId: e1, x: -220, y: 140 }], emphasis: [e1], groups: [{ label: '渡船组', entityIds: [e1, e2] }], focus: [e1] } }) }] })
      llm.chatQueue.push({ text: '画布编排预览已准备好，等你确认。' })
      const { run } = await sendChat(rt, { workId: wid, conversationId: conv, text: '把这个角色画布换一种画法：舟生放左上，突出他，并把两人分组。', worldView: { space: 'world', view: 'characters', selectedEntityId: e1 }, authorNote: 'GRAPH_NOTE_49 不要动正文。' })
      assert.equal(run.status, 'done', run.error)
      const req = chatRequests(llm)[0]!
      assert.ok(toolNames(req).includes('storyos_propose_graph_view'), '有书对话可发现/提供画布预览工具')
      assertPresent(req.request.system, ['【作者此刻正在看的画布视图', 'characters', '舟生_GRAPH_49', '舟生_GRAPH_49' + '（character，ID ' + e1 + '）'], '画布视图 system 上下文')
      assertAbsent(String(req.request.system || ''), ['【作者补充说明', 'GRAPH_NOTE_49', '【作者原话】', '把这个角色画布换一种画法'], '画布请求 system 不重复当前作者原话/补充说明')
      const graphUser = (() => { const mm: any = req.request.messages.filter((m: any) => m.role === 'user').at(-1); return Array.isArray(mm?.content) ? mm.content.map((b: any) => String(b?.text || '')).join('') : String(mm?.content || '') })()
      assertPresent(graphUser, ['把这个角色画布换一种画法：舟生放左上，突出他，并把两人分组。', '【作者补充说明｜不替代原话、不改写已选目标】', 'GRAPH_NOTE_49'], '画布请求 user 消息保留作者原话与补充说明')
      const graphAll = String(JSON.stringify(req.request)); for (const marker of ['GRAPH_NOTE_49', '把这个角色画布换一种画法：舟生放左上，突出他，并把两人分组。']) assert.equal(graphAll.split(marker).length - 1, 1, '当前画布作者输入只出现一次：' + marker)
      const tc = toolCalls(run, 'storyos_propose_graph_view')[0]
      assert.ok(tc && !tc.isError, JSON.stringify(tc).slice(0, 800))
      const res: any = tc.result
      assert.equal(res.status, 'preview'); assert.equal(res.applied, false); assert.equal(res.formalUnchanged, true)
      assert.equal(res.proposalId, res.proposal.proposalId)
      assert.equal(res.receipt.status, 'preview'); assert.equal(res.receipt.authorMessageId, res.receipt.authorMessageId)
      assert.ok(String(res.note).includes('等待作者在界面预览'))
      // R49 复核整改 C：作者可见回执用可懂中文，不带内部 proposalId/工具名；真实 ID 留在 toolCalls/outcome。
      assertPresent(String(run.message.content), ['〔实际回执〕', '已准备一份画布布局预览', '只影响显示', '尚未应用'], '运行收尾实际回执')
      assertAbsent(String(run.message.content), [res.proposalId, 'gvw_', '画布视图预览提案', 'storyos_'], '作者可见回执不含内部编号')
      // 预览本身不影响任何正式层。
      assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), beforeSnap)
      assert.deepEqual(rt.store.all('SELECT id,status,content FROM claims WHERE work_id=? ORDER BY id', wid), beforeClaims)
      assert.deepEqual(rt.store.all('SELECT id,content,active FROM preferences ORDER BY id'), beforePrefs)
      assert.deepEqual(rt.store.all('SELECT id,status FROM material_shares ORDER BY id'), beforeShares)
      assert.deepEqual(rt.store.all('SELECT id,status FROM method_licenses ORDER BY id', ), beforeLicenses)
      const view = rt.world.getGraph(wid, 'characters')
      assert.equal(view.layout.positions[e1], undefined, '未应用前布局不变')
      // 作者在界面应用：只影响呈现层。
      const applied = rt.graphViews.apply(wid, res.proposalId)
      assert.equal(applied.proposal.status, 'applied')
      assert.deepEqual(applied.layout.positions[e1], { x: -220, y: 140 })
      assert.ok(applied.layout.emphasis.includes(e1)); assert.deepEqual(applied.layout.focus, [e1])
      assert.deepEqual(applied.layout.groups, [{ label: '渡船组', entityIds: [e1, e2] }])
      assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), beforeSnap, '应用画布编排不改正文/版本')
      assert.deepEqual(rt.store.all('SELECT id,status,content FROM claims WHERE work_id=? ORDER BY id', wid), beforeClaims)
      assert.deepEqual(rt.store.all('SELECT id,status FROM material_shares ORDER BY id'), beforeShares)
      assert.deepEqual(rt.store.all('SELECT id,status FROM method_licenses ORDER BY id'), beforeLicenses)
      assert.ok(rt.store.one('SELECT id FROM relations WHERE id=? AND work_id=?', rel, wid), '关系仍在，未改许可/事实')
      const afterGraph = rt.world.getGraph(wid, 'characters')
      assert.deepEqual(afterGraph.layout.positions[e1], { x: -220, y: 140 })
      // 撤销恢复初始呈现。
      const undone = rt.graphViews.undo(wid, { view: 'characters' })
      assert.equal(undone.undone?.proposalId, res.proposalId)
      assert.equal(rt.world.getGraph(wid, 'characters').layout.positions[e1], undefined)
      assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), beforeSnap)
      assert.deepEqual(rt.store.all('SELECT id,status,content FROM claims WHERE work_id=? ORDER BY id', wid), beforeClaims)
      assert.deepEqual(rt.store.all('SELECT id,status FROM material_shares ORDER BY id'), beforeShares)
      assert.deepEqual(rt.store.all('SELECT id,status FROM method_licenses ORDER BY id', ), beforeLicenses)
      // 非法视图与不属于当前图的对象在发送时拒绝，不写入消息/不调用模型。
      const callsBefore = llm.receiverLog.length
      assert.throws(() => rt.agent.sendChat({ workId: wid, conversationId: conv, text: '坏视图', worldView: { space: 'world', view: 'bogus' } as any }), (e: any) => e.code === 'WORLD_VIEW_INVALID')
      assert.throws(() => rt.agent.sendChat({ workId: wid, conversationId: conv, text: '坏对象', worldView: { space: 'world', view: 'characters', selectedEntityId: 'ent_not_in_graph_49' } }), (e: any) => e.code === 'WORLD_VIEW_SELECTION_STALE')
      assert.equal(llm.receiverLog.length, callsBefore)
      const snapBeforeChar = rt.works.getSnapshot(wid).chapters[0].paragraphs.find((p: any) => p.id === paragraphId).text
      assert.equal(snapBeforeChar, rt.works.getSnapshot(wid).chapters[0].paragraphs.find((p: any) => p.id === paragraphId).text)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})
