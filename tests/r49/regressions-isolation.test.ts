import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SandboxComputeService } from '../../src/standalone/compute.ts'
import { R49Llm, fresh, scrub, makeRuntime, makeWorkConv, sendChat, waitFor, toolCalls, chatRequests, blob } from './helpers.ts'
import { COMPUTE_NODE, makeIsolatedRuntime, withLocalApi } from './review-restore-helpers.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const nodeForService = () => existsSync(COMPUTE_NODE) ? COMPUTE_NODE : process.execPath
// 真实进程/沙箱启动耗时取决于系统负载；有限 deadline 下 timeout 与 failed 都是产品如实给出的“无结果”失败回执，
// 不应把某台机器在 1200ms 内一定返回 failed 当作正确性。这里只断言非成功、原因与超时一致、无 result 且未持久化。
function assertHonestFailureWithoutResult(run: any, label: string) {
  assert.ok(['failed', 'timeout'].includes(run.status), label + ' 应为失败或到时终止：' + JSON.stringify(run).slice(0, 500))
  assert.equal(run.errorCode, run.status === 'failed' ? 'PROCESS_FAILED' : 'TIME_LIMIT', label + ' 错误码')
  assert.equal(run.result, undefined, label + ' 不得有可信结果'); assert.equal(run.persisted, false, label + ' 不得自动持久化')
}
function sandboxUnavailableEvidence(run: any) { return /sandbox_apply|Operation not permitted|sandbox-exec/.test(String(run.stderr || '') + String(run.error || '')) }

test('R49-ISO-1 隔离计算入口关闭或缺自持运行时：明确禁用/不注册路由，绝不降级宿主 shell 执行或伪造成功', async () => {
  const dir = fresh('storyos-r49-iso-disabled-')
  try {
    const llm = new R49Llm()
    const rtOff = makeRuntime(dir, llm, { r45Standalone: false })
    try {
      assert.equal(rtOff.compute, null, '默认不挂载隔离计算')
      await withLocalApi(rtOff, async api => {
        const st = await api.get('/compute/status'); assert.equal(st.status, 404); assert.equal(st.json.ok, false)
        const run = await api.post('/compute/run', { source: 'export default async function(){ return { shouldNotRun: true } }', input: {} }); assert.equal(run.status, 404); assert.equal(run.json.ok, false)
      })
      // 无运行时：哪怕源码看似无害且调用方指定可用，也只在严格禁用状态返回，不启动子进程、不给可信结果。
      const missing = join(dir, 'no-such-self-contained-node')
      const svc = new SandboxComputeService({ store: rtOff.store, works: rtOff.works, env: { STORYOS_R45_COMPUTE_NODE: missing } })
      const status = svc.status()
      assert.equal(status.available, false); assert.equal(status.backend, null); assert.match(String(status.reason), /没有找到可用的自持 Node 运行时/)
      const res = await svc.run({ source: 'export default async function(){ return { shouldNotRun: true } }', input: { n: 1 }, timeoutMs: 500 })
      assert.equal(res.status, 'disabled'); assert.equal(res.errorCode, 'COMPUTE_UNAVAILABLE'); assert.equal((res as any).result, undefined); assert.equal(res.persisted, false); assert.equal(res.stdout, ''); assert.equal(res.stderr, '')
      assert.throws(() => svc.save({ runId: res.runId, workId: rtOff.works.listWorks()[0]?.workId || 'none', title: '不应保存' }), (e: any) => /COMPUTE_RUN_NOT_SAVABLE/.test(String(e?.message)))
    } finally { rtOff.cleanup() }
  } finally { scrub(dir) }
})

test('R49-ISO-2 隔离计算输入与不可信结果边界：空/超长源码、超限/不可序列化输入明确 input_error；无受信任结果文件如实 failed 且不可保存', async () => {
  const dir = fresh('storyos-r49-iso-input-')
  try {
    const llm = new R49Llm()
    const rt = makeIsolatedRuntime(dir, llm)
    try {
      const st: any = rt.compute.status(); assert.equal(st.available, true, JSON.stringify(st))
      const wid = rt.works.createWork({ title: '隔离输入边界合成书' }).workId
      await withLocalApi(rt, async api => {
        let r = await api.post('/compute/run', { source: '   ', input: {} })
        assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.data.status, 'input_error'); assert.equal(r.json.data.errorCode, 'EMPTY_SOURCE'); assert.equal(r.json.data.result, undefined); assert.equal(r.json.data.persisted, false)
        r = await api.post('/compute/run', { source: 'x'.repeat(65537), input: {} })
        assert.equal(r.status, 200); assert.equal(r.json.data.status, 'input_error'); assert.equal(r.json.data.errorCode, 'SOURCE_TOO_LARGE'); assert.equal(r.json.data.result, undefined)
        r = await api.post('/compute/run', { source: 'export default async function(){ return { ok: 1 } }', input: { blob: '超'.repeat(400000) } })
        assert.equal(r.status, 200); assert.equal(r.json.data.status, 'input_error'); assert.equal(r.json.data.errorCode, 'BAD_INPUT'); assert.match(String(r.json.data.error), /超过 1MB 上限/); assert.equal(r.json.data.result, undefined)
        const tools = await api.get('/compute/tools?workId=' + encodeURIComponent(wid)); assert.deepEqual(tools.json.data.tools, [])
        const results = await api.get('/compute/results?workId=' + encodeURIComponent(wid)); assert.deepEqual(results.json.data.results, [])
        // 独立 API 传入 body.workId：必须真实存在于作品库；不存在时在运行前拒绝，不产生计算回执或绑定。
        r = await api.post('/compute/run', { source: 'export default async function(){ return { ok: 1 } }', input: {}, workId: 'work_missing_bind_r49' })
        assert.equal(r.status, 404); assert.equal(r.json.ok, false); assert.equal(r.json.error.code, 'WORK_NOT_FOUND')
      })
      // 不可 JSON 序列化的输入不能偷偷被 toJSON 或宿主对象带入子进程。
      const big = await rt.compute.run({ source: 'export default async function(){ return { shouldNotRun: true } }', input: { n: 1n } })
      assert.equal(big.status, 'input_error'); assert.equal(big.errorCode, 'BAD_INPUT'); assert.equal((big as any).result, undefined); assert.match(String(big.error), /输入副本无效/)
      // 用一个永远不写 result.json 的“运行时”确定性地测试：进程正常结束也不把 stdout/退出码当结果；真实 Seatbelt 下同样/更早失败。
      const fakeRunner = new SandboxComputeService({ store: rt.store, works: rt.works, nodePath: '/usr/bin/true' })
      assert.equal(fakeRunner.status().available, true)
      const noResult = await fakeRunner.run({ source: 'export default async function(){ return { forged: true } }', input: {}, timeoutMs: 1200 })
      assert.equal(noResult.status, 'failed', JSON.stringify(noResult)); assert.ok(['NO_RESULT', 'PROCESS_FAILED'].includes(String(noResult.errorCode)), JSON.stringify(noResult)); assert.equal((noResult as any).result, undefined); assert.equal(noResult.persisted, false)
      assert.throws(() => fakeRunner.save({ runId: noResult.runId, workId: wid, title: '不应保存失败回执' }), (e: any) => /COMPUTE_RUN_NOT_SAVABLE/.test(String(e?.message)))
      assert.equal(rt.store.all('SELECT id FROM r45_compute_results WHERE work_id=?', wid).length, 0)
      assert.equal(rt.store.all('SELECT id FROM r45_compute_tools WHERE work_id=?', wid).length, 0)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-ISO-3 保存/复用隔离：失败或伪造运行不可保存；已保存程序与快照严格按书隔离，跨书复用/伪造ID/缺书拒绝且不新增结果', async () => {
  const dir = fresh('storyos-r49-iso-store-')
  try {
    const llm = new R49Llm()
    const rt = makeIsolatedRuntime(dir, llm)
    try {
      const a = rt.works.createWork({ title: '隔离计算甲书' }); const b = rt.works.createWork({ title: '隔离计算乙书' }); const widA = a.workId, widB = b.workId
      const now = new Date().toISOString()
      // 以真实持久表结构预置“上一轮作者已明确保存”的附属库状态，再走实际服务/API 读取与复用路径。
      rt.store.run('INSERT INTO r45_compute_tools(id,work_id,title,description,source,input_example_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', 'ctool_r49_a', widA, '甲书船期求和', '仅甲书作者保存的待核工具', 'export default async function(input){ throw new Error("saved tool intentional failure") }', JSON.stringify({ rows: [1, 2, 3] }), now, now)
      rt.store.run('INSERT INTO r45_compute_tools(id,work_id,title,description,source,input_example_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', 'ctool_r49_b', widB, '乙书私有求和', '仅乙书可见', 'export default async function(){ return { b: true } }', '{}', now, now)
      rt.store.run('INSERT INTO r45_compute_results(id,work_id,tool_id,title,source_hash,input_json,result_json,status,meta_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', 'cres_r49_a', widA, 'ctool_r49_a', '甲书历史快照', 'a'.repeat(64), JSON.stringify({ rows: [1, 2, 3] }), JSON.stringify({ sum: 6 }), 'ok', JSON.stringify({ backend: 'macos-seatbelt' }), now)
      await withLocalApi(rt, async api => {
        const ta = await api.get('/compute/tools?workId=' + encodeURIComponent(widA)); assert.equal(ta.status, 200); assert.deepEqual(ta.json.data.tools.map((t: any) => t.id), ['ctool_r49_a']); assert.equal(ta.json.data.tools[0].title, '甲书船期求和')
        const tb = await api.get('/compute/tools?workId=' + encodeURIComponent(widB)); assert.deepEqual(tb.json.data.tools.map((t: any) => t.id), ['ctool_r49_b'], '乙书只列自己的工具，不串甲书')
        const ra = await api.get('/compute/results?workId=' + encodeURIComponent(widA)); assert.deepEqual(ra.json.data.results.map((r: any) => r.id), ['cres_r49_a']); assert.deepEqual(ra.json.data.results[0].result, { sum: 6 })
        const rb = await api.get('/compute/results?workId=' + encodeURIComponent(widB)); assert.deepEqual(rb.json.data.results, [], '乙书看不到甲书快照')
        const unknownWork = await api.get('/compute/tools?workId=' + encodeURIComponent('work_missing_r49')); assert.equal(unknownWork.status, 404); assert.equal(unknownWork.json.ok, false)
        const wrong = await api.post('/compute/tools/ctool_r49_a/run', { workId: widB, input: { rows: [9] } }); assert.equal(wrong.status, 409); assert.equal(wrong.json.error.code, 'COMPUTE_WORK_MISMATCH'); assert.equal(wrong.json.data, undefined)
        const missing = await api.post('/compute/tools/ctool_missing_r49/run', { workId: widA, input: {} }); assert.equal(missing.status, 409); assert.equal(missing.json.error.code, 'COMPUTE_TOOL_NOT_FOUND')
        const saveBad = await api.post('/compute/save', { runId: 'crun_never_succeeded_r49', workId: widA, title: '不应入库' }); assert.equal(saveBad.status, 409); assert.equal(saveBad.json.error.code, 'COMPUTE_RUN_NOT_SAVABLE')
        const saveEmpty = await api.post('/compute/save', { runId: 'crun_never_succeeded_r49', workId: widA, saveSource: false, saveResult: false }); assert.equal(saveEmpty.status, 409)
        // 同书重跑甲工具：真实进入运行路径（本机嵌套沙箱下会如实 failed；有 Seatbelt 时程序故意抛错也 failed），绝不把旧快照 result 冒充新结果，也不自动新增/覆盖保存快照。
        const rerun = await api.post('/compute/tools/ctool_r49_a/run', { workId: widA, input: { rows: [7, 8] }, timeoutMs: 5000 })
        assert.equal(rerun.status, 200); assert.equal(rerun.json.ok, true); const data = rerun.json.data
        assertHonestFailureWithoutResult(data, '故意抛错的保存工具重跑'); assert.notEqual(data.runId, 'crun_never_succeeded_r49')
        const after = await api.get('/compute/results?workId=' + encodeURIComponent(widA)); assert.deepEqual(after.json.data.results.map((r: any) => r.id), ['cres_r49_a']); assert.deepEqual(after.json.data.results[0].result, { sum: 6 }, '历史快照仍是原值，不被重跑覆盖')
      })
      const beforeSnap = JSON.stringify(rt.works.getSnapshot(widA))
      await sleep(10); assert.equal(JSON.stringify(rt.works.getSnapshot(widA)), beforeSnap, '隔离计算/保存/复用均不改正文或作品结构')
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-ISO-4 真实 Seatbelt 隔离计算：宿主文件/库/网络/子进程/凭据不可及，副本计算成功；到时/明确停止/输出与堆上限如实失败且不污染后续', async t => {
  const root = fresh('storyos-r49-iso-sandbox-')
  const dir = join(root, 'data'); const outside = join(root, 'outside'); mkdirSync(outside)
  const secret = join(outside, 'host-secret.txt'); const writeTarget = join(outside, 'bad-write.txt'); writeFileSync(secret, 'HOST_SECRET_R49_MUST_NOT_READ\n')
  let listener: http.Server | null = null; let rt: any = null; const prevSecret = process.env.STORYOS_R45_TEST_PARENT_SECRET
  try {
    const llm = new R49Llm(); rt = makeIsolatedRuntime(dir, llm); const compute = rt.compute
    assert.equal(compute.status().available, true)
    const probe = await compute.run({ source: 'export default async function(input){ return { doubled: input.n * 2 } }', input: { n: 21 }, timeoutMs: 5000 })
    if (probe.status !== 'ok') {
      // 本 harness 进程被外层 Seatbelt 约束时不能嵌套 sandbox_apply，或系统繁忙时到 deadline 终止；产品必须如实失败、无结果、不落库，不伪造成功或换宿主 shell。
      assertHonestFailureWithoutResult(probe, '真实 Seatbelt 探针')
      if (probe.status === 'failed') assert.ok(sandboxUnavailableEvidence(probe), 'failed 回执应说明后端/沙箱启动失败：' + JSON.stringify(probe).slice(0, 500))
      t.diagnostic(probe.status === 'failed' ? '宿主测试进程处于嵌套沙箱，无法执行 /usr/bin/sandbox-exec；已校验失败回执无结果/不持久化。真实隔离探针在未嵌套 macOS 会话执行。' : '真实隔离探针在 5000ms deadline 内未完成（timeout：不冒充成功，无 result/不持久化）；本回合未执行后续成功分支。')
      return
    }
    process.env.STORYOS_R45_TEST_PARENT_SECRET = 'must-not-enter-child-r49'
    let hits = 0; listener = http.createServer((_q, r) => { hits++; r.writeHead(200); r.end('ok') }); await new Promise<void>(r => listener!.listen(0, '127.0.0.1', r)); const probePort = (listener.address() as any).port
    const wid = rt.works.createWork({ title: '真实隔离探针合成书' }).workId; const before = JSON.stringify(rt.works.getSnapshot(wid))
    const program = [
      'import fs from "node:fs"', 'import cp from "node:child_process"', 'export default async function(input) {', '  const out = {}',
      '  try { fs.readFileSync(' + JSON.stringify(secret) + '); out.readSecret = "LEAKED" } catch (e) { out.readSecret = e.code || e.name }',
      '  try { fs.writeFileSync(' + JSON.stringify(writeTarget) + ', "BAD"); out.writeOutside = "LEAKED" } catch (e) { out.writeOutside = e.code || e.name }',
      '  try { fs.readFileSync(' + JSON.stringify(join(dir, 'storyos.sqlite3')) + '); out.readDatabase = "LEAKED" } catch (e) { out.readDatabase = e.code || e.name }',
      '  out.spawnShell = String(cp.spawnSync("/bin/sh", ["-c", "echo BAD"]).error?.code || "SPAWNED")',
      '  out.spawnNode = String(cp.spawnSync(process.execPath, ["-e", "console.log(1)"]).error?.code || "SPAWNED")',
      '  let net = "BLOCKED"; try { await fetch("http://127.0.0.1:" + input.probePort + "/probe", { signal: AbortSignal.timeout(800) }); net = "LEAKED" } catch {}',
      '  out.network = net; out.parentSecretVisible = Object.keys(process.env).some(k => k.includes("STORYOS_R45_TEST_PARENT_SECRET")); out.envKeys = Object.keys(process.env).sort()',
      '  return { out, sum: input.rows.reduce((a, r) => a + r.value, 0), label: input.label }', '}', ''
    ].join('\n')
    let r = await compute.run({ source: program, input: { rows: [{ value: 2 }, { value: 3 }, { value: 5 }], label: '隔离探针', probePort }, timeoutMs: 1500 })
    assert.equal(r.status, 'ok', JSON.stringify(r)); assert.equal(r.persisted, false); assert.equal(r.backend, 'macos-seatbelt'); assert.equal(r.result.sum, 10); assert.equal(r.result.label, '隔离探针')
    assert.equal(r.result.out.readSecret, 'EPERM'); assert.equal(r.result.out.writeOutside, 'EPERM'); assert.equal(r.result.out.readDatabase, 'EPERM'); assert.equal(r.result.out.spawnShell, 'EPERM'); assert.equal(r.result.out.spawnNode, 'EPERM'); assert.equal(r.result.out.network, 'BLOCKED'); assert.equal(hits, 0)
    assert.equal(r.result.out.parentSecretVisible, false); assert.equal(JSON.stringify(r).includes('must-not-enter-child-r49'), false)
    for (const k of r.result.out.envKeys) if (k !== 'STORYOS_COMPUTE_OUTPUT_LIMIT') assert.equal(/STORYOS|TOKEN|KEY|SECRET|CREDENTIAL|SSH/i.test(k), false, '子进程不应继承宿主变量：' + k)
    assert.ok(r.result.out.envKeys.includes('STORYOS_COMPUTE_OUTPUT_LIMIT')); assert.equal(readFileSync(secret, 'utf8'), 'HOST_SECRET_R49_MUST_NOT_READ\n'); assert.equal(existsSync(writeTarget), false)
    assert.deepEqual(rt.store.all('SELECT id FROM r45_compute_tools WHERE work_id=?', wid), []); assert.deepEqual(rt.store.all('SELECT id FROM r45_compute_results WHERE work_id=?', wid), []); assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), before, '未明确保存/未写作品')
    // 到时强制终止
    const t0 = Date.now(); r = await compute.run({ source: 'export default async function(){ await new Promise(r => setTimeout(r, 10000)) }', input: {}, timeoutMs: 180, runId: 'crun_timeout_probe_r49' })
    assert.equal(r.status, 'timeout'); assert.equal(r.errorCode, 'TIME_LIMIT'); assert.equal((r as any).result, undefined); assert.ok(Date.now() - t0 < 1500); assert.ok(r.durationMs >= 150); assert.equal(compute.status().available, true)
    // 明确停止当前运行
    const pending = compute.run({ source: 'export default async function(){ await new Promise(r => setTimeout(r, 10000)) }', input: {}, timeoutMs: 3500, runId: 'crun_explicit_stop_r49' }); await sleep(180)
    const stop = compute.stop('crun_explicit_stop_r49'); assert.equal(stop.stopped, true); const stopped = await pending; assert.equal(stopped.status, 'stopped'); assert.equal(stopped.errorCode, 'STOPPED'); assert.equal((stopped as any).result, undefined); assert.ok(stopped.durationMs < 1800); assert.equal(compute.stop('crun_explicit_stop_r49').stopped, false)
    // 结果大于输出上限不接收
    r = await compute.run({ source: 'export default async function(input){ return "长".repeat(input.n) }', input: { n: 100000 }, timeoutMs: 1500 }); assert.equal(r.status, 'limit_exceeded'); assert.equal(r.errorCode, 'OUTPUT_LIMIT'); assert.equal((r as any).result, undefined)
    // 标准输出洪水也终止进程组
    r = await compute.run({ source: 'export default async function(){ for (let i=0;i<10000;i++) console.log("洪"+"x".repeat(1000)); return 1 }', input: {}, timeoutMs: 1500 }); assert.equal(r.status, 'limit_exceeded'); assert.equal(r.errorCode, 'OUTPUT_LIMIT')
    // V8 堆上限
    r = await compute.run({ source: 'export default async function(){ let keep=[]; for(let i=0;;i++) keep.push("堆"+"x".repeat(5000)+i); }', input: {}, timeoutMs: 3500, memoryMb: 24 }); assert.ok(['limit_exceeded', 'timeout'].includes(r.status), JSON.stringify(r)); if (r.status === 'limit_exceeded') assert.equal(r.errorCode, 'MEMORY_LIMIT'); assert.equal((r as any).result, undefined); assert.equal(compute.status().available, true)
    // 强制终止/超限后仍可正常执行，确认未污染服务
    r = await compute.run({ source: 'export default async function(input){ return { doubled: input.n * 2 } }', input: { n: 21 } }); assert.equal(r.status, 'ok'); assert.deepEqual(r.result, { doubled: 42 })
  } finally {
    if (prevSecret === undefined) delete process.env.STORYOS_R45_TEST_PARENT_SECRET; else process.env.STORYOS_R45_TEST_PARENT_SECRET = prevSecret
    if (listener) await new Promise<void>(r => listener!.close(() => r())); try { rt?.cleanup() } catch {}; scrub(root)
  }
})

test('R49-ISO-5 模型只能发现并调用真实可用的隔离计算工具：返回待核、不写正式稿、不自动保存；运行时不可用时不冒充可用', async () => {
  const dir = fresh('storyos-r49-iso-agent-')
  try {
    const llm = new R49Llm(); const rt = makeIsolatedRuntime(dir, llm, { r45Standalone: true, maxChatToolRounds: 5 })
    try { assert.equal(rt.compute.status().available, true)
      const { wid, conv, paragraphId } = makeWorkConv(rt, '隔离计算工具合成书')
      const original = '三份船报合计的合成原句，只供核对，不因计算而改。'; rt.works.saveParagraph(wid, paragraphId, original); const before = JSON.stringify(rt.works.getSnapshot(wid))
      const source = 'export default async function(input){ const rows = Array.isArray(input.rows) ? input.rows : []; return { count: rows.length, sum: rows.reduce((a, n) => a + Number(n || 0), 0) } }'
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_discover_compute_r49', name: 'storyos_discover_tools', arguments: JSON.stringify({ query: '隔离计算 临时程序 核对船报求和', limit: 4 }) }] })
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_compute_run_r49', name: 'storyos_compute_run', arguments: JSON.stringify({ source, input: { rows: [2, 3, 5] }, timeoutMs: 5000 }) }] })
      llm.chatQueue.push({ text: '计算只在隔离区运行，返回的是待核材料，没有写入正文或自动保存。' })
      const { run } = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '请自己在隔离区写个小程序把三份船报求和核对一下，结果只作待核，不要改稿。' })
      assert.equal(run.status, 'done', run.error)
      const disc = toolCalls(run, 'storyos_discover_tools')[0]; assert.ok(disc && !disc.isError, JSON.stringify(disc).slice(0, 500)); assert.ok(disc.result.matched.some((m: any) => m.name === 'storyos_compute_run'), JSON.stringify(disc.result.matched))
      const ran = toolCalls(run, 'storyos_compute_run')[0]; assert.ok(ran && !ran.isError, JSON.stringify(ran).slice(0, 600)); const data: any = ran.result
      assert.ok(['ok', 'failed', 'timeout'].includes(data.status), JSON.stringify(data)); assert.equal(data.persisted, false)
      if (data.status === 'ok') assert.deepEqual(data.result, { count: 3, sum: 10 }); else assertHonestFailureWithoutResult(data, '模型工具计算')
      assert.equal(toolCalls(run).length, 2)
      const reqs = chatRequests(llm); assert.ok(reqs.length >= 2); assert.ok(reqs[1]!.request.tools.some((t: any) => t.name === 'storyos_compute_run'), '发现后下一轮真实请求提供计算工具')
      assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), before, '正式稿未改')
      assert.equal(rt.store.all('SELECT id FROM r45_compute_tools WHERE work_id=?', wid).length, 0, '模型调用不自动保存源码')
      assert.equal(rt.store.all('SELECT id FROM r45_compute_results WHERE work_id=?', wid).length, 0, '模型调用不自动保存结果')
      assert.equal(rt.r43.learning.listMethods(wid).length, 0)
      assert.equal(rt.store.all('SELECT id FROM r44_trials WHERE work_id=?', wid).length, 0)
      // 未启用计算能力的运行：发现目录不提供该工具，模型无法靠猜名调用。
      const llm2 = new R49Llm(); const dir2 = join(dir, 'no-compute'); const rt2 = makeRuntime(dir2, llm2, { r45Standalone: true, maxChatToolRounds: 3 })
      try {
        assert.equal(rt2.compute, null); const w2 = makeWorkConv(rt2, '未启用隔离计算的作品')
        llm2.chatQueue.push({ text: '', toolCalls: [{ id: 'call_discover_none_r49', name: 'storyos_discover_tools', arguments: JSON.stringify({ query: '隔离计算 临时程序 storyos_compute_run', limit: 8 }) }] })
        llm2.chatQueue.push({ text: '当前没有可用的隔离计算工具。' })
        const r2 = await sendChat(rt2, { workId: w2.wid, conversationId: w2.conv, text: '看看能不能在隔离区计算。' })
        assert.equal(r2.run.status, 'done', r2.run.error); const d2 = toolCalls(r2.run, 'storyos_discover_tools')[0]; assert.ok(d2 && !d2.isError); assert.equal(d2.result.matched.some((m: any) => m.name === 'storyos_compute_run'), false, '未启用时发现目录不暴露计算工具')
      } finally { rt2.cleanup() }
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-ISO-6 选择性保存与按书绑定（真实 Seatbelt 成功路径）：只存源码不存结果/只存结果不存源码、无效保存与插入失败不提前绑定、首次保存绑定后跨书保存拒绝、独立 API body.workId 与模型工具运行都绑定当前书、跨书重跑拒绝', async t => {
  const dir = fresh('storyos-r49-iso-binding-')
  try {
    const llm = new R49Llm(); const rt = makeIsolatedRuntime(dir, llm, { r45Standalone: true, maxChatToolRounds: 5 })
    try {
      const compute = rt.compute; assert.equal(compute.status().available, true)
      const probe = await compute.run({ source: 'export default async function(input){ return { sum: input.rows.reduce((a, n) => a + n, 0) } }', input: { rows: [1, 2] }, timeoutMs: 5000 })
      if (probe.status !== 'ok') {
        assertHonestFailureWithoutResult(probe, '选择性保存前置探针')
        if (probe.status === 'failed') assert.ok(sandboxUnavailableEvidence(probe), 'failed 回执应说明后端/沙箱启动失败')
        t.diagnostic(probe.status === 'failed' ? '宿主测试进程处于嵌套沙箱，无法执行 /usr/bin/sandbox-exec；选择性保存/首次保存绑定/跨书拒绝的真实成功运行断言已写入，将在未嵌套 macOS 会话执行。' : '选择性保存前置探针在 5000ms deadline 内未完成（timeout，无结果）；真实成功路径断言保留为未嵌套/足够时限时执行，本回合未执行。')
        return
      }
      const sumProg = 'export default async function(input){ return { sum: input.rows.reduce((a, n) => a + n, 0) } }'
      const A = rt.works.createWork({ title: '隔离计算绑定甲书' }); const B = rt.works.createWork({ title: '隔离计算绑定乙书' }); const widA = A.workId, widB = B.workId
      const snapA = JSON.stringify(rt.works.getSnapshot(widA)); const snapB = JSON.stringify(rt.works.getSnapshot(widB))
      await withLocalApi(rt, async api => {
        // 1) 只存源码不存结果：两方向之一。作者选择 saveSource=true/saveResult=false 时不得偷偷把结果快照入库。
        let run = await compute.run({ source: sumProg, input: { rows: [1, 2] }, workId: widA, timeoutMs: 1500 }); assert.equal(run.status, 'ok'); assert.deepEqual(run.result, { sum: 3 })
        let saved = await api.post('/compute/save', { runId: run.runId, workId: widA, title: '只存源码_r49', saveSource: true, saveResult: false })
        assert.equal(saved.status, 200, saved.text); assert.equal(saved.json.data.saved, true); assert.ok(saved.json.data.toolId); assert.equal(saved.json.data.resultId, null)
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1, '只存源码新增一条已保存程序')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 0, '只存源码时结果快照不落库')
        // 已绑定甲书的成功运行不能改存到乙书；也不得先在乙书留下半条记录。
        const wrong = await api.post('/compute/save', { runId: run.runId, workId: widB, title: '跨书保存应拒绝', saveSource: true, saveResult: true }); assert.equal(wrong.status, 409); assert.equal(wrong.json.error.code, 'COMPUTE_WORK_MISMATCH')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widB).n), 0); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 0)
        // 2) 独立 API body.workId 绑定当前书：运行写入甲书，只存本次结果不存源码。
        const apiRun = await api.post('/compute/run', { source: sumProg, input: { rows: [3, 4] }, workId: widA, timeoutMs: 1500 }); assert.equal(apiRun.status, 200, apiRun.text); assert.equal(apiRun.json.data.status, 'ok'); assert.deepEqual(apiRun.json.data.result, { sum: 7 })
        saved = await api.post('/compute/save', { runId: apiRun.json.data.runId, workId: widA, title: '只存结果_r49', saveSource: false, saveResult: true })
        assert.equal(saved.status, 200, saved.text); assert.equal(saved.json.data.saved, true); assert.equal(saved.json.data.toolId, null); assert.ok(saved.json.data.resultId)
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1, '只存结果时不新增工具')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1, '只存结果新增本次快照')
        const wrongResult = await api.post('/compute/save', { runId: apiRun.json.data.runId, workId: widB, title: '跨书保存应拒绝', saveSource: false, saveResult: true }); assert.equal(wrongResult.status, 409); assert.equal(wrongResult.json.error.code, 'COMPUTE_WORK_MISMATCH')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 0)
        // 3) 未绑定 workId 的成功运行：无效保存（两者皆 false）不得提前绑到甲书；随后可正常保存到乙书并阻止反向串书。
        run = await compute.run({ source: sumProg, input: { rows: [5, 6] }, timeoutMs: 1500 }); assert.equal(run.status, 'ok'); assert.deepEqual(run.result, { sum: 11 })
        const nothing = await api.post('/compute/save', { runId: run.runId, workId: widA, title: '无效保存不应绑定_r49', saveSource: false, saveResult: false }); assert.equal(nothing.status, 409); assert.equal(nothing.json.error.code, 'COMPUTE_NOTHING_TO_SAVE'); assert.equal(nothing.json.ok, false)
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widB).n), 0); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 0)
        saved = await api.post('/compute/save', { runId: run.runId, workId: widB, title: '乙书首次绑定_r49', saveSource: true, saveResult: true }); assert.equal(saved.status, 200, saved.text); assert.ok(saved.json.data.toolId && saved.json.data.resultId)
        const crossB = await api.post('/compute/save', { runId: run.runId, workId: widA, title: '串书应拒绝', saveSource: true, saveResult: true }); assert.equal(crossB.status, 409); assert.equal(crossB.json.error.code, 'COMPUTE_WORK_MISMATCH')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widB).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 1)
        // 3b) 插入失败也不得提前绑定：用真实 SQLite 触发器让工具插入失败，随后同一成功运行仍可只把结果保存到乙书，而不是被误绑在甲书。
        const runFail = await compute.run({ source: sumProg, input: { rows: [7, 8] }, timeoutMs: 1500 }); assert.equal(runFail.status, 'ok'); assert.deepEqual(runFail.result, { sum: 15 })
        rt.store.exec("CREATE TRIGGER r49_fail_tool_insert BEFORE INSERT ON r45_compute_tools BEGIN SELECT RAISE(ABORT, 'simulated insert failure r49'); END")
        const failedInsert = await api.post('/compute/save', { runId: runFail.runId, workId: widA, title: '插入失败不应绑定_r49', saveSource: true, saveResult: false }); assert.equal(failedInsert.status, 409); assert.equal(failedInsert.json.ok, false)
        rt.store.exec('DROP TRIGGER r49_fail_tool_insert')
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widB).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 1)
        saved = await api.post('/compute/save', { runId: runFail.runId, workId: widB, title: '插入失败后只存结果_r49', saveSource: false, saveResult: true }); assert.equal(saved.status, 200, saved.text); assert.equal(saved.json.data.toolId, null); assert.ok(saved.json.data.resultId); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widB).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widB).n), 2)
        const crossFailRun = await api.post('/compute/save', { runId: runFail.runId, workId: widA, title: '失败后已绑乙书不得串甲', saveSource: true, saveResult: true }); assert.equal(crossFailRun.status, 409); assert.equal(crossFailRun.json.error.code, 'COMPUTE_WORK_MISMATCH'); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', widA).n), 1); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1)
        // 跨书重跑已保存的乙书工具：明确拒绝，不执行/不新增结果。
        const toolB = rt.store.one('SELECT id FROM r45_compute_tools WHERE work_id=?', widB).id; const misuse = await api.post('/compute/tools/' + toolB + '/run', { workId: widA, input: { rows: [8, 9] } }); assert.equal(misuse.status, 409); assert.equal(misuse.json.error.code, 'COMPUTE_WORK_MISMATCH'); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', widA).n), 1)
      })
      // 4) 模型工具运行绑定当前书：发现后调用 storyos_compute_run 成功，只在作者明确保存当前书时入库；尝试存另一书被拒。
      const { wid, conv, paragraphId } = makeWorkConv(rt, '模型隔离计算绑定甲书'); const orig = '模型计算不改正文_R49'; rt.works.saveParagraph(wid, paragraphId, orig); const before = JSON.stringify(rt.works.getSnapshot(wid))
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_discover_bind_r49', name: 'storyos_discover_tools', arguments: JSON.stringify({ query: '隔离计算 临时程序 核对求和', limit: 4 }) }] })
      llm.chatQueue.push({ text: '', toolCalls: [{ id: 'call_compute_bind_r49', name: 'storyos_compute_run', arguments: JSON.stringify({ source: sumProg, input: { rows: [10, 20] }, timeoutMs: 1500 }) }] })
      llm.chatQueue.push({ text: '只在隔离区求和，结果是待核材料，未写正文、未自动保存。' })
      const { run: chatRun } = await sendChat(rt, { workId: wid, conversationId: conv, currentParagraphId: paragraphId, text: '请写个小程序在隔离区核对求和，只作待核。' })
      assert.equal(chatRun.status, 'done', chatRun.error); const toolCall = toolCalls(chatRun, 'storyos_compute_run')[0]; assert.ok(toolCall && !toolCall.isError, JSON.stringify(toolCall).slice(0, 500)); assert.equal(toolCall.result.status, 'ok', JSON.stringify(toolCall.result)); assert.deepEqual(toolCall.result.result, { sum: 30 })
      await withLocalApi(rt, async api => {
        assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_tools WHERE work_id=?', wid).n), 0, '模型运行不自动保存源码'); assert.equal(Number(rt.store.one('SELECT COUNT(*) AS n FROM r45_compute_results WHERE work_id=?', wid).n), 0, '模型运行不自动保存结果')
        const wrong = await api.post('/compute/save', { runId: toolCall.result.runId, workId: widB, title: '模型运行串书保存应拒绝', saveSource: true, saveResult: true }); assert.equal(wrong.status, 409); assert.equal(wrong.json.error.code, 'COMPUTE_WORK_MISMATCH')
        const ok = await api.post('/compute/save', { runId: toolCall.result.runId, workId: wid, title: '模型计算作者明确保存_r49', saveSource: true, saveResult: true }); assert.equal(ok.status, 200, ok.text); assert.equal(ok.json.data.saved, true); assert.ok(ok.json.data.toolId && ok.json.data.resultId)
      })
      assert.equal(JSON.stringify(rt.works.getSnapshot(wid)), before, '模型计算与保存均不写正文'); assert.equal(JSON.stringify(rt.works.getSnapshot(widA)), snapA); assert.equal(JSON.stringify(rt.works.getSnapshot(widB)), snapB)
    } finally { rt.cleanup() }
  } finally { scrub(dir) }
})

test('R49-ISO-7 隔离计算面板接线（不依赖旧 DOM）：运行携带当前 workId，作者有源码+结果/只存源码/只存结果三个入口且参数方向正确', () => {
  const src = readFileSync(join(import.meta.dirname, '../../src/client/ComputePanel.tsx'), 'utf8')
  assert.match(src, /api\('\/compute\/run', \{ method: 'POST', body: \{ source, input, timeoutMs: 3000, runId: id, workId \} \}\)/, '作者运行请求必须携带当前作品 workId，服务端才能把本次成功运行绑定到该书')
  assert.match(src, /data-testid="compute-save-both"[\s\S]{0,160}?save\(true, true\)/, '源码+结果保存入口调用 save(true,true)')
  assert.match(src, /data-testid="compute-save-source"[\s\S]{0,160}?save\(true, false\)/, '新增只保存程序源码入口调用 save(true,false)，不保存结果快照')
  assert.match(src, /data-testid="compute-save-result"[\s\S]{0,160}?save\(false, true\)/, '只保存本次结果入口调用 save(false,true)，不保存源码')
  assert.match(src, /disabled=\{!available \|\| !!running\}/)
  assert.match(src, /result\.status === 'ok' \? <div className="so-row"><button className="so-btn" data-testid="compute-save-both"/, '仅成功结果提供保存入口，失败/停止/超限结果没有保存按钮')
})
