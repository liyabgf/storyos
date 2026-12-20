import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  StandaloneModelClient, ResponsesStreamAccumulator, selectWireProtocol, effectiveMaxOutputTokens,
  toResponsesRequest, toResponsesInput, toResponsesTools, outputTokenLimitField
} from '../../src/standalone/model-client.ts'

const KEY = 'storyos-synthetic-placeholder-r46'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
function freshDir(): string { return mkdtempSync(join(tmpdir(), 'storyos-r46-protocol-')) }
function sse(obj: any, eventName?: string): string { return (eventName ? 'event: ' + eventName + '\n' : '') + 'data: ' + JSON.stringify(obj) + '\n\n' }
const RESPONSE_JSON_HEADERS = { 'Content-Type': 'application/json' }
function responsesJson(text: string, usage: any = { input_tokens: 4, output_tokens: 2, total_tokens: 6 }) { return { id: 'resp_synth', object: 'response', status: 'completed', output: [{ type: 'message', id: 'msg_synth', role: 'assistant', content: [{ type: 'output_text', text }] }], usage } }
async function listen(server: http.Server): Promise<number> { await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); return (server.address() as any).port }
function closeServer(server: http.Server): Promise<void> { return new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()) }) }
const TOOL = { name: 'storyos_find_text', description: '查找原文', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } } } }
const SSE_HEADERS = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }
const JSON_HEADERS = { 'Content-Type': 'application/json' }

test('R46-C1 纯转换与选择：自动协议对 OpenAI 官方端点统一 Responses（含推理留空/普通无工具），兼容端点保持 Chat；显式能力可覆盖；单次上限统一截断；请求转换与流事件可独立测试', () => {
  // 协议选择：官方端点的模型原生支持 Responses/工具，自动时不得等“有工具且显式选推理”才切，否则首句 400。
  assert.equal(selectWireProtocol('https://api.openai.com/v1', { hasTools: true, reasoningEffort: 'high' }), 'responses')
  assert.equal(selectWireProtocol('https://api.openai.com/v1', { hasTools: true }), 'responses')
  assert.equal(selectWireProtocol('https://api.openai.com/v1', { hasTools: false }), 'responses')
  assert.equal(selectWireProtocol('https://api.openai.com/v1', { hasTools: false, reasoningEffort: 'high' }), 'responses')
  assert.equal(selectWireProtocol('https://compat.example.invalid/v1', { hasTools: true, reasoningEffort: 'high' }), 'chat-completions')
  assert.equal(selectWireProtocol('https://compat.example.invalid/v1', { protocol: 'responses', hasTools: true, reasoningEffort: 'high' }), 'responses')
  assert.equal(selectWireProtocol('https://api.openai.com/v1', { protocol: 'chat-completions', hasTools: true, reasoningEffort: 'high' }), 'chat-completions')
  assert.equal(outputTokenLimitField('https://api.openai.com/v1'), 'max_completion_tokens')
  assert.equal(outputTokenLimitField('https://compat.example.invalid/v1'), 'max_tokens')

  // 单次上限：配置上限截断显式值；未配置上限保持旧行为；无值不发送。
  assert.equal(effectiveMaxOutputTokens(100, 40), 40)
  assert.equal(effectiveMaxOutputTokens(100, 8000), 100)
  assert.equal(effectiveMaxOutputTokens(100, undefined), 100)
  assert.equal(effectiveMaxOutputTokens(2048, 777), 777)
  assert.equal(effectiveMaxOutputTokens(undefined, 8000), 8000)
  assert.equal(effectiveMaxOutputTokens(undefined, 1), 1)
  assert.equal(effectiveMaxOutputTokens(undefined, undefined), undefined)
  assert.equal(effectiveMaxOutputTokens(100, 0), 100)
  assert.equal(effectiveMaxOutputTokens(100, 40.9), 40)

  // 内部消息 -> Responses 无状态 input：文本与每个工具调用/回执顺序一致，call_id 一一对应。
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '请回查渡船' }] },
    { role: 'assistant', content: [{ type: 'text', text: '我先查。' }, { type: 'tool-call', id: 'call_1', name: 'storyos_find_text', arguments: '{"query":"渡船"}' }, { type: 'tool-call', id: 'call_2', name: 'storyos_read', arguments: { limit: 2 } }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '{"hits":1}' }] },
    { role: 'tool', toolCallId: 'call_2', content: '{}' }
  ]
  assert.deepEqual(toResponsesInput(messages), [
    { role: 'user', content: '请回查渡船' },
    { role: 'assistant', content: '我先查。' },
    { type: 'function_call', call_id: 'call_1', name: 'storyos_find_text', arguments: '{"query":"渡船"}' },
    { type: 'function_call', call_id: 'call_2', name: 'storyos_read', arguments: '{"limit":2}' },
    { type: 'function_call_output', call_id: 'call_1', output: '{"hits":1}' },
    { type: 'function_call_output', call_id: 'call_2', output: '{}' }
  ])
  // 只有工具调用的 assistant 消息不凭空插入空文本项。
  assert.deepEqual(toResponsesInput([{ role: 'assistant', content: [{ type: 'tool-call', id: 'call_x', name: 'f', arguments: '{}' }] }]), [
    { type: 'function_call', call_id: 'call_x', name: 'f', arguments: '{}' }
  ])
  const tools = [{ type: 'function', function: { name: 'storyos_find_text', description: '查找原文', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }]
  assert.deepEqual(toResponsesTools(tools), [{ type: 'function', name: 'storyos_find_text', description: '查找原文', parameters: { type: 'object', properties: { query: { type: 'string' } } } }])

  const req = toResponsesRequest({ model: 'synthetic-model', system: '系统说明', messages, tools: [TOOL], maxOutputTokens: 100, temperature: 0.2, reasoningEffort: 'high' })
  assert.equal(req.model, 'synthetic-model')
  assert.equal(req.instructions, '系统说明')
  assert.equal(req.stream, true)
  assert.equal(req.store, false)
  assert.equal(req.max_output_tokens, 100)
  assert.equal(req.temperature, 0.2)
  assert.deepEqual(req.reasoning, { effort: 'high' })
  assert.deepEqual(req.tools, [{ type: 'function', name: 'storyos_find_text', description: '查找原文', parameters: TOOL.parameters }])
  assert.equal(req.tool_choice, 'auto')
  assert.equal('messages' in req, false)
  assert.equal('reasoning_effort' in req, false)
  assert.equal('max_tokens' in req, false)
  assert.equal('max_completion_tokens' in req, false)
  assert.deepEqual(req.input, toResponsesInput(messages))
  const noTools = toResponsesRequest({ model: 'synthetic-model', messages: [{ role: 'user', content: 'hello' }], stream: false })
  assert.equal(noTools.stream, false)
  assert.equal('tools' in noTools, false)
  assert.equal('reasoning' in noTools, false)
  assert.equal('max_output_tokens' in noTools, false)

  // 独立事件归并：参数增量拼接 + done 终态；completed 带完整 output 时以最终 output 为准。
  const acc = new ResponsesStreamAccumulator()
  acc.applyEvent({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } })
  acc.applyEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"q":' })
  acc.applyEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"渡船"}' })
  acc.applyEvent({ type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"q":"渡船"}' })
  acc.applyEvent({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } })
  const out = acc.finalize()
  assert.equal(out.terminal, 'completed')
  assert.equal(out.finishKind, 'tool-calls')
  assert.deepEqual(out.toolCalls, [{ id: 'call_1', name: 'lookup', arguments: '{"q":"渡船"}' }])
  assert.deepEqual(out.usage, { inputTokens: 5, outputTokens: 2, totalTokens: 7 })
  const acc2 = new ResponsesStreamAccumulator()
  acc2.applyEvent({ type: 'response.output_text.delta', delta: '草稿片段' })
  acc2.applyEvent({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '最终文字' }] }, { type: 'function_call', call_id: 'call_final', name: 'f', arguments: '{}' }], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } })
  const out2 = acc2.finalize()
  assert.equal(out2.text, '最终文字')
  assert.deepEqual(out2.toolCalls, [{ id: 'call_final', name: 'f', arguments: '{}' }])
  assert.deepEqual(out2.usage, { inputTokens: 6, outputTokens: 3, totalTokens: 9 })
})

test('R46-C2 显式 Responses 协议真实流：基础探活只证基本生成；流式文字、工具参数拼接、工具回传后续答、上限 40/100 与验证状态', async t => {
  const dir = freshDir(); const calls: any[] = []
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : null
    calls.push({ method: req.method, url: req.url, headers: req.headers, body })
    if (req.url !== '/v1/responses' || req.method !== 'POST') { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ error: { message: 'no route' } })); return }
    if (body.stream === false) { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ id: 'resp_probe', object: 'response', status: 'completed', output: [{ type: 'message', id: 'msg_probe', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } })); return }
    const inputText = JSON.stringify(body.input || [])
    res.writeHead(200, SSE_HEADERS); res.flushHeaders()
    const write = (obj: any) => { if (!res.destroyed) res.write(sse(obj)) }
    if (inputText.includes('RESP_TOOL_FOLLOWUP')) { write({ type: 'response.output_text.delta', delta: '工具回传后：' }); write({ type: 'response.output_text.delta', delta: '渡船在第二章。' }); write({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 42, output_tokens: 8, total_tokens: 50 } } }); res.end(); return }
    if (inputText.includes('RESP_TOOL_CALL')) {
      write({ type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_round_1', name: 'storyos_find_text', arguments: '' } })
      write({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"qu' })
      write({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: 'ery":"渡船","limit":2}' })
      write({ type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"query":"渡船","limit":2}' })
      write({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 20, output_tokens: 9, total_tokens: 29 } } })
      res.end(); return
    }
    // 默认文字流：带 event 行、任意字节分片、推理摘要与完整用量；completed 不列 output，验证文字/参数来自增量归并。
    const all = [
      sse({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }, 'response.created'),
      sse({ type: 'response.reasoning_summary_text.delta', delta: '先想一想' }),
      sse({ type: 'response.output_text.delta', delta: '你' }),
      sse({ type: 'response.output_text.delta', delta: '好，世界' }),
      sse({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } } } })
    ].join('')
    const buf = Buffer.from(all, 'utf8')
    for (let i = 0; i < buf.length;) { const n = (i % 9) + 1; res.write(buf.subarray(i, i + n)); i += n; await sleep(1) }
    res.end()
  })
  const port = await listen(server)
  t.after(async () => { await closeServer(server); rmSync(dir, { recursive: true, force: true }) })
  const client = new StandaloneModelClient({ dataDir: dir, env: { STORYOS_R45_MODEL_BASE_URL: 'http://127.0.0.1:' + port + '/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-responses-model', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100', STORYOS_R45_MODEL_API_PROTOCOL: 'responses' } })
  client.configure({ reasoningEffort: 'high' })
  let st = client.status()
  assert.equal(st.configured, true); assert.equal(st.apiProtocol, 'responses'); assert.equal(st.toolsProtocol, 'responses'); assert.equal(st.maxOutputTokens, 100)
  assert.equal(st.verification?.basic, 'untested'); assert.equal(st.verification?.tools, 'untested'); assert.equal(JSON.stringify(st).includes(KEY), false)

  // 基础探活：遵守 100 tokens 上限、非流式、无工具、无推理选项；仅标记 basic passed，不标记工具通过。
  const probe = await client.probeModel()
  assert.equal(probe.ok, true); assert.equal(probe.protocol, 'responses'); assert.equal(probe.basicOnly, true); assert.equal(probe.toolsVerified, false)
  assert.match(probe.message, /基础生成探活/); assert.match(probe.message, /不代表.*工具可用/); assert.match(probe.message, /100 tokens/)
  let call = calls.at(-1)!
  assert.equal(call.url, '/v1/responses'); assert.equal(call.headers.authorization, 'Bearer ' + KEY); assert.equal(call.body.stream, false); assert.equal(call.body.max_output_tokens, 100)
  assert.equal('tools' in call.body, false); assert.equal('reasoning' in call.body, false)
  st = client.status(); assert.equal(st.verification?.basic, 'passed'); assert.equal(st.verification?.tools, 'untested'); assert.equal(JSON.stringify(probe).includes(KEY), false)

  // 流式文字：任意分片、推理摘要、用量映射；配置上限 100 截断显式 8000。
  const textComp = await client.complete({ system: '系统说明', messages: [{ role: 'user', content: [{ type: 'text', text: 'RESP_TEXT 流式' }] }], tools: [TOOL], maxTokens: 8000, sessionId: 'run_r46' })
  assert.equal(textComp.text, '你好，世界'); assert.equal(textComp.reasoning, '先想一想'); assert.deepEqual(textComp.toolCalls, []); assert.equal(textComp.finishKind, 'stop')
  assert.deepEqual(textComp.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19, cacheReadTokens: 3, reasoningTokens: 2 }); assert.equal(textComp.usageUnknown, undefined)
  call = calls.at(-1)!
  assert.equal(call.url, '/v1/responses'); assert.equal(call.headers.authorization, 'Bearer ' + KEY); assert.equal(call.headers['x-storyos-session'], 'run_r46')
  assert.equal(call.body.model, 'synthetic-responses-model'); assert.equal(call.body.stream, true); assert.equal(call.body.store, false); assert.equal(call.body.instructions, '系统说明')
  assert.deepEqual(call.body.reasoning, { effort: 'high' }); assert.equal(call.body.max_output_tokens, 100)
  assert.equal('messages' in call.body, false); assert.equal('max_tokens' in call.body, false); assert.equal('max_completion_tokens' in call.body, false); assert.equal('reasoning_effort' in call.body, false)
  assert.equal(call.body.tools[0].type, 'function'); assert.equal(call.body.tools[0].name, 'storyos_find_text'); assert.equal(call.body.tools[0].function, undefined)
  assert.equal(client.status().verification?.tools, 'untested')

  // 工具参数拼接：首轮返回 tool-calls（pending），不冒充已验证。
  const toolComp = await client.complete({ system: '系统说明', messages: [{ role: 'user', content: [{ type: 'text', text: 'RESP_TOOL_CALL 查渡船' }] }], tools: [TOOL], maxTokens: 8000 })
  assert.equal(toolComp.finishKind, 'tool-calls'); assert.deepEqual(toolComp.toolCalls, [{ id: 'call_round_1', name: 'storyos_find_text', arguments: '{"query":"渡船","limit":2}' }])
  assert.deepEqual(toolComp.usage, { inputTokens: 20, outputTokens: 9, totalTokens: 29 }); assert.equal(client.status().verification?.tools, 'pending')

  // 工具回传后续答：function_call + function_call_output 的 call_id 对齐；显式 40 被保留；验证状态转 passed。
  const followMsgs = [
    { role: 'user', content: [{ type: 'text', text: 'RESP_TOOL_FOLLOWUP 查渡船' }] },
    { role: 'assistant', content: [{ type: 'text', text: '' }, { type: 'tool-call', id: 'call_round_1', name: 'storyos_find_text', arguments: '{"query":"渡船","limit":2}' }] },
    { role: 'tool', toolCallId: 'call_round_1', content: [{ type: 'text', text: '{"results":[{"text":"渡船在第二章"}]}' }] }
  ]
  const follow = await client.complete({ system: '系统说明', messages: followMsgs, tools: [TOOL], maxTokens: 40 })
  assert.equal(follow.text, '工具回传后：渡船在第二章。'); assert.equal(follow.finishKind, 'stop'); assert.deepEqual(follow.usage, { inputTokens: 42, outputTokens: 8, totalTokens: 50 })
  call = calls.at(-1)!
  assert.equal(call.body.max_output_tokens, 40); assert.deepEqual(call.body.reasoning, { effort: 'high' })
  assert.deepEqual(call.body.input, [
    { role: 'user', content: 'RESP_TOOL_FOLLOWUP 查渡船' },
    { type: 'function_call', call_id: 'call_round_1', name: 'storyos_find_text', arguments: '{"query":"渡船","limit":2}' },
    { type: 'function_call_output', call_id: 'call_round_1', output: '{"results":[{"text":"渡船在第二章"}]}' }
  ])
  st = client.status(); assert.equal(st.verification?.basic, 'passed'); assert.equal(st.verification?.tools, 'passed'); assert.ok(st.verification?.toolsAt); assert.equal(JSON.stringify(st).includes(KEY), false)
  // 同一次工具往返只发两轮真实请求（首轮工具调用 + 回传后续答），探活另计，绝不自动重发。
  assert.equal(calls.filter(c => c.body && c.body.stream === true).length, 3)
})

test('R46-C3 显式 Responses 的截断/用量未知/取消/断流/错误分类，以及兼容 Chat 冲突的可操作错误：全部不自动重发、密钥不回显', async t => {
  const dir = freshDir(); const dirCompat = freshDir(); const calls: any[] = []
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c
    const body = raw ? JSON.parse(raw) : null; calls.push({ url: req.url, headers: req.headers, body })
    const inputText = JSON.stringify(body?.input || body?.messages || [])
    if (req.url === '/v1/chat/completions' && inputText.includes('CHAT_CONFLICT')) {
      if (body.tools && body.reasoning_effort) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ error: { message: 'Function tools are not supported with reasoning_effort in Chat Completions', code: 'invalid_request_error' } })); return }
      res.writeHead(500, JSON_HEADERS); res.end(JSON.stringify({ error: { message: 'unexpected chat request' } })); return
    }
    if (req.url !== '/v1/responses') { res.writeHead(404, JSON_HEADERS); res.end(JSON.stringify({ error: { message: 'no route' } })); return }
    if (inputText.includes('RESP_HTTP_REASONING')) { res.writeHead(400, JSON_HEADERS); res.end(JSON.stringify({ error: { message: 'reasoning effort is not supported for this model', code: 'invalid_request_error' } })); return }
    res.writeHead(200, SSE_HEADERS); res.flushHeaders()
    const write = (obj: any) => { if (!res.destroyed) res.write(sse(obj)) }
    if (inputText.includes('RESP_LENGTH')) {
      write({ type: 'response.output_text.delta', delta: '已经写出的半句' })
      write({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', content: [{ type: 'output_text', text: '已经写出的半句' }] }], usage: { input_tokens: 11, output_tokens: 100, total_tokens: 111 } } })
      res.end(); return
    }
    if (inputText.includes('RESP_USAGE_UNKNOWN')) {
      write({ type: 'response.output_text.delta', delta: '没有用量回执的完整回复' })
      write({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '没有用量回执的完整回复' }] }] } })
      res.end(); return
    }
    if (inputText.includes('RESP_ERROR_EVENT')) {
      res.write(sse({ type: 'error', message: 'synthetic upstream failure for ' + String(req.headers.authorization || ''), code: 'server_error' }))
      res.end(); return
    }
    if (inputText.includes('RESP_RESPONSE_FAILED')) {
      write({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'synthetic failed terminal event for ' + KEY } } })
      res.end(); return
    }
    if (inputText.includes('RESP_DROP')) { write({ type: 'response.output_text.delta', delta: '已派发但只收到半句' }); await sleep(30); res.destroy(); return }
    if (inputText.includes('RESP_CANCEL')) { write({ type: 'response.output_text.delta', delta: '正在生成的半句' }); await sleep(1800); if (!res.destroyed) res.end(); return }
    write({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }); res.end()
  })
  const port = await listen(server)
  t.after(async () => { await closeServer(server); rmSync(dir, { recursive: true, force: true }); rmSync(dirCompat, { recursive: true, force: true }) })
  const baseEnv = { STORYOS_R45_MODEL_BASE_URL: 'http://127.0.0.1:' + port + '/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-responses-model', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100', STORYOS_R45_MODEL_API_PROTOCOL: 'responses' }
  const client = new StandaloneModelClient({ dataDir: dir, env: baseEnv }); client.configure({ reasoningEffort: 'high' })
  const send = (marker: string, signal?: AbortSignal, extra: any = {}) => client.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: marker }] }], signal, maxTokens: 40, ...extra })
  const countMarker = (marker: string) => calls.filter(c => JSON.stringify(c.body?.input || c.body?.messages || '').includes(marker)).length

  // 截断：保留部分文字与 finishKind=length，不当成完整 stop，也不抛成未知。
  const len = await send('RESP_LENGTH 长回复')
  assert.equal(len.finishKind, 'length'); assert.equal(len.text, '已经写出的半句'); assert.deepEqual(len.usage, { inputTokens: 11, outputTokens: 100, totalTokens: 111 }); assert.equal(len.status, 'done'); assert.equal(client.status().state, 'configured')
  // 用量未知与流式成功可区分：完成但无 usage -> usage={} 且 usageUnknown=true。
  const unknown = await send('RESP_USAGE_UNKNOWN 无用量')
  assert.equal(unknown.text, '没有用量回执的完整回复'); assert.deepEqual(unknown.usage, {}); assert.equal(unknown.usageUnknown, true); assert.equal(unknown.finishKind, 'stop'); assert.equal(countMarker('RESP_USAGE_UNKNOWN'), 1)

  // 取消：立即以 ABORTED 结束，不冒充成功未知，不计重发。
  const ac = new AbortController(); setTimeout(() => ac.abort(), 90); const started = Date.now()
  await assert.rejects(() => send('RESP_CANCEL 取消我', ac.signal), (e: any) => e.code === 'ABORTED')
  assert.ok(Date.now() - started < 1400); await sleep(80); assert.equal(countMarker('RESP_CANCEL'), 1)

  // 错误事件：失败与未知流可区分，错误消息即使被上游拼接 Bearer/密钥也不回显。
  await assert.rejects(() => send('RESP_ERROR_EVENT 错误'), (e: any) => e.code === 'MODEL_RESPONSE_FAILED' && /模型响应失败事件/.test(e.message) && !e.message.includes(KEY) && !e.message.includes('Bearer ' + KEY))
  assert.equal(client.status().state, 'failed'); assert.equal(client.status().lastErrorCode, 'MODEL_RESPONSE_FAILED'); assert.equal(JSON.stringify(client.status()).includes(KEY), false); assert.equal(countMarker('RESP_ERROR_EVENT'), 1)
  // response.failed 终态同样明确失败且清洗密钥，不自动重发。
  await assert.rejects(() => send('RESP_RESPONSE_FAILED 失败终态'), (e: any) => e.code === 'MODEL_RESPONSE_FAILED' && /failed terminal event/.test(e.message) && !e.message.includes(KEY))
  assert.equal(client.status().state, 'failed'); assert.equal(JSON.stringify(client.status()).includes(KEY), false); await sleep(80); assert.equal(countMarker('RESP_RESPONSE_FAILED'), 1)

  // 断流未知：已派发、用量未知、保留半句，状态 unknown，不自动重试。
  await assert.rejects(() => send('RESP_DROP 断开'), (e: any) => e.code === 'MODEL_STREAM_UNKNOWN' && e.details?.dispatched === true && e.details?.usageUnknown === true && typeof e.details?.partialText === 'string' && e.details.partialText.includes('半句'))
  assert.equal(client.status().state, 'unknown'); assert.equal(client.status().lastErrorCode, 'MODEL_STREAM_UNKNOWN'); await sleep(140); assert.equal(countMarker('RESP_DROP'), 1)

  // HTTP 400 推理选项不支持：可操作错误说明清除推理/改模型，不静默关闭推理，不重试。
  const beforeReasoning = calls.length
  await assert.rejects(() => send('RESP_HTTP_REASONING 推理不支持'), (e: any) => e.code === 'MODEL_REASONING_UNSUPPORTED' && /清除推理强度/.test(e.message) && /未自动重试/.test(e.message) && /未静默关闭推理/.test(e.message) && !e.message.includes(KEY))
  assert.equal(calls.length, beforeReasoning + 1); assert.equal(client.status().state, 'failed'); assert.equal(client.status().lastErrorCode, 'MODEL_REASONING_UNSUPPORTED'); await sleep(80); assert.equal(calls.length, beforeReasoning + 1)

  // 兼容端点仍走 Chat Completions：推理+工具被服务拒绝时给出可操作冲突错误，不自动降级/重发/关闭推理。
  const compat = new StandaloneModelClient({ dataDir: dirCompat, env: { STORYOS_R45_MODEL_BASE_URL: 'http://127.0.0.1:' + port + '/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-compat-model', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100' } })
  compat.configure({ reasoningEffort: 'high' }); assert.equal(compat.status().toolsProtocol, 'chat-completions'); assert.equal(compat.status().apiProtocol, 'auto')
  const beforeCompat = calls.length
  await assert.rejects(() => compat.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: 'CHAT_CONFLICT 兼容冲突' }] }], tools: [TOOL], maxTokens: 8000 }), (e: any) => e.code === 'MODEL_TOOL_REASONING_CONFLICT' && /清除推理强度/.test(e.message) && /未自动重试/.test(e.message) && /未静默关闭推理/.test(e.message) && !e.message.includes(KEY))
  assert.equal(calls.length, beforeCompat + 1, '真实失败后只派发一次，不自动切协议重发')
  const conflictCall = calls.at(-1)!
  assert.equal(conflictCall.url, '/v1/chat/completions'); assert.equal(conflictCall.body.reasoning_effort, 'high'); assert.equal(conflictCall.body.tools[0].function.name, 'storyos_find_text'); assert.equal(conflictCall.body.max_tokens, 100); assert.equal('max_completion_tokens' in conflictCall.body, false)
  assert.equal(compat.status().state, 'tool_unsupported'); assert.equal(compat.status().lastErrorCode, 'MODEL_TOOL_REASONING_CONFLICT'); assert.equal(compat.status().verification?.tools, 'unsupported'); await sleep(80); assert.equal(calls.length, beforeCompat + 1)
})

test('R46-C4 OpenAI 官方自动协议：探活仍 Chat 基础请求；推理+工具走 Responses 且不先发失败付费请求；无推理/无工具仍 Chat 并保留 reasoning_effort；真实失败不自动重发', async t => {
  const dir = freshDir(); const calls: any[] = []
  const originalFetch = globalThis.fetch
  const stub = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    const body = JSON.parse(String(init?.body || '{}')); calls.push({ url, headers: init?.headers || {}, body })
    if (url === 'https://api.openai.com/v1/responses') {
      if (JSON.stringify(body.input || '').includes('OFFICIAL_FAIL')) return new Response(JSON.stringify({ error: { message: 'synthetic official upstream failure' } }), { status: 400, headers: JSON_HEADERS })
      if (body.stream === false) return new Response(JSON.stringify(responsesJson('OK')), { status: 200, headers: RESPONSE_JSON_HEADERS })
      return new Response(sse({ type: 'response.output_text.delta', delta: '官方 Responses 路径完成' }) + sse({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '官方 Responses 路径完成' }] }], usage: { input_tokens: 6, output_tokens: 3, total_tokens: 9 } } }), { status: 200, headers: SSE_HEADERS })
    }
    if (url.endsWith('/chat/completions')) {
      if (body.stream) return new Response(sse({ choices: [{ delta: { content: '普通对话' }, finish_reason: null }] }) + sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }) + 'data: [DONE]\n\n', { status: 200, headers: SSE_HEADERS })
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }), { status: 200, headers: JSON_HEADERS })
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected synthetic route ' + url } }), { status: 500, headers: JSON_HEADERS })
  }
  globalThis.fetch = stub as typeof fetch
  t.after(async () => { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }) })
  const official = new StandaloneModelClient({ dataDir: dir, env: { STORYOS_R45_MODEL_BASE_URL: 'https://api.openai.com/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-official-model', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100' } })
  official.configure({ reasoningEffort: 'high' })
  // 官方自动统一 Responses：基础探活是无工具/无推理的 Responses 基础请求，只标基础已验证。
  const probe = await official.probeModel()
  assert.equal(probe.ok, true); assert.equal(probe.protocol, 'responses'); assert.equal(probe.basicOnly, true); assert.equal(probe.toolsVerified, false)
  assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://api.openai.com/v1/responses'); assert.equal(calls[0].body.stream, false); assert.equal(calls[0].body.max_output_tokens, 100); assert.equal('max_completion_tokens' in calls[0].body, false); assert.equal('max_tokens' in calls[0].body, false); assert.equal('tools' in calls[0].body, false); assert.equal('reasoning' in calls[0].body, false); assert.equal(calls[0].headers.Authorization, 'Bearer ' + KEY)
  // 带工具直接走 Responses，只发这一次，不先向 Chat Completions 发必然 400 的付费请求，也不自动重发。
  const comp = await official.complete({ system: '合成系统', messages: [{ role: 'user', content: [{ type: 'text', text: 'OFFICIAL_TOOLS 查一下' }] }], tools: [TOOL], maxTokens: 8000 })
  assert.equal(comp.text, '官方 Responses 路径完成'); assert.equal(comp.finishKind, 'stop'); assert.deepEqual(comp.usage, { inputTokens: 6, outputTokens: 3, totalTokens: 9 })
  assert.equal(calls.length, 2); assert.equal(calls.filter(c => c.url.includes('/responses')).length, 2); assert.equal(calls.filter(c => c.body.tools && c.url.endsWith('/chat/completions')).length, 0)
  let call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses'); assert.equal(call.body.stream, true); assert.equal(call.body.store, false); assert.deepEqual(call.body.reasoning, { effort: 'high' }); assert.equal(call.body.max_output_tokens, 100)
  assert.equal(call.body.tools[0].type, 'function'); assert.equal(call.body.tools[0].name, 'storyos_find_text'); assert.equal('messages' in call.body, false); assert.equal('reasoning_effort' in call.body, false); assert.equal('max_tokens' in call.body, false); assert.equal('max_completion_tokens' in call.body, false)
  assert.equal(call.headers.Authorization, 'Bearer ' + KEY); assert.equal(JSON.stringify(clientSafe(official)).includes(KEY), false)

  // 官方端点 + 推理但无工具：同一自动协议仍 Responses 并保留 reasoning，不在首句换协议或全局关闭推理。
  const chatReasoning = await official.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: 'OFFICIAL_CHAT 普通问' }] }], maxTokens: 8000 })
  assert.equal(chatReasoning.text, '官方 Responses 路径完成'); call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses'); assert.deepEqual(call.body.reasoning, { effort: 'high' }); assert.equal('tools' in call.body, false); assert.equal(call.body.max_output_tokens, 100); assert.equal('max_completion_tokens' in call.body, false)

  // 官方端点 + 工具但未选推理（空值）：自动也走 Responses，不为凑条件发送 reasoning 或关闭推理。
  const dirNoReason = freshDir(); t.after(() => rmSync(dirNoReason, { recursive: true, force: true }))
  const officialNoReason = new StandaloneModelClient({ dataDir: dirNoReason, env: { STORYOS_R45_MODEL_BASE_URL: 'https://api.openai.com/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-official-model-2', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100' } })
  assert.equal(officialNoReason.status().toolsProtocol, 'responses')
  const chatTools = await officialNoReason.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: 'OFFICIAL_TOOLS_NO_REASON' }] }], tools: [TOOL], maxTokens: 40 })
  assert.equal(chatTools.text, '官方 Responses 路径完成'); call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses'); assert.equal('reasoning' in call.body, false); assert.equal(call.body.tools[0].type, 'function'); assert.equal(call.body.tools[0].name, 'storyos_find_text'); assert.equal(call.body.max_output_tokens, 40); assert.equal('max_tokens' in call.body, false)

  // 真实 Responses 请求失败后：只一次派发，不自动重试，也不降级重发到 Chat Completions。
  const beforeFail = calls.length
  await assert.rejects(() => official.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: 'OFFICIAL_FAIL 真实失败' }] }], tools: [TOOL] }), (e: any) => e.code === 'MODEL_HTTP_400' && /Responses API/.test(e.message) && /未自动重试/.test(e.message) && !e.message.includes(KEY))
  assert.equal(calls.length, beforeFail + 1); assert.equal(calls.at(-1)!.url, 'https://api.openai.com/v1/responses'); await sleep(80); assert.equal(calls.length, beforeFail + 1)
  assert.equal(official.status().state, 'failed'); assert.equal(official.status().lastErrorCode, 'MODEL_HTTP_400'); assert.equal(JSON.stringify(clientSafe(official)).includes(KEY), false)
})

function clientSafe(c: StandaloneModelClient): any { const st: any = c.status(); return { status: st, probeLike: { model: st.model, provider: st.provider, baseUrl: st.baseUrl, verification: st.verification } } }

test('R46-C5 单次上限覆盖 Chat/Responses/复核/probe 的一致语义：配置 100 时 40/8000 -> 40/100；未配置保持旧行为；probe 受用户上限约束；审计与请求一致', async t => {
  const dir = freshDir(); const originalFetch = globalThis.fetch; const calls: any[] = []
  const stub = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    const body = JSON.parse(String(init?.body || '{}')); calls.push({ url, headers: init?.headers || {}, body })
    if (url.endsWith('/responses')) return new Response(JSON.stringify(responsesJson('官方响应')), { status: 200, headers: RESPONSE_JSON_HEADERS })
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"decision":"allow","action":"write","reason":"合成复核"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }), { status: 200, headers: JSON_HEADERS })
  }
  globalThis.fetch = stub as typeof fetch
  t.after(async () => { globalThis.fetch = originalFetch; rmSync(dir, { recursive: true, force: true }) })
  const compatCapped = new StandaloneModelClient({ dataDir: join(dir, 'capped'), env: { STORYOS_R45_MODEL_BASE_URL: 'https://compat.example.invalid/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-compatible', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100' } })
  const sendCompat = (maxTokens?: number) => compatCapped.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: '合成上限' }] }], ...(maxTokens !== undefined ? { maxTokens } : {}) })
  await sendCompat(40); assert.equal(calls.at(-1)!.url, 'https://compat.example.invalid/v1/chat/completions'); assert.equal(calls.at(-1)!.body.max_tokens, 40); assert.equal('max_completion_tokens' in calls.at(-1)!.body, false)
  await sendCompat(8000); assert.equal(calls.at(-1)!.body.max_tokens, 100); assert.equal('max_completion_tokens' in calls.at(-1)!.body, false)
  await sendCompat(); assert.equal(calls.at(-1)!.body.max_tokens, 100)
  let call: any
  const probe = await compatCapped.probeModel(); assert.equal(probe.ok, true); call = calls.at(-1)!
  assert.equal(call.body.stream, false); assert.equal(call.body.max_tokens, 100); assert.equal('max_completion_tokens' in call.body, false)
  assert.equal(compatCapped.status().maxOutputTokens, 100)

  // 未配置上限：沿用旧行为，显式值原样发送；未显式且无配置时不发送上限字段。
  const compatUncapped = new StandaloneModelClient({ dataDir: join(dir, 'uncapped'), env: { STORYOS_R45_MODEL_BASE_URL: 'https://compat.example.invalid/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-compatible', STORYOS_R45_MODEL_API_KEY: KEY } })
  assert.equal(compatUncapped.status().maxOutputTokens, null)
  await compatUncapped.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: '显式8000' }] }], maxTokens: 8000 }); call = calls.at(-1)!
  assert.equal(call.body.max_tokens, 8000); assert.equal('max_completion_tokens' in call.body, false)
  await compatUncapped.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: '无显式无配置' }] }] }); call = calls.at(-1)!
  assert.equal('max_tokens' in call.body, false); assert.equal('max_completion_tokens' in call.body, false)

  // OpenAI 官方端点同样受配置上限截断（字段仍是 max_completion_tokens），probe 受用户上限约束。
  const officialCapped = new StandaloneModelClient({ dataDir: join(dir, 'official'), env: { STORYOS_R45_MODEL_BASE_URL: 'https://api.openai.com/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-official', STORYOS_R45_MODEL_API_KEY: KEY, STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS: '100' } })
  await officialCapped.complete({ messages: [{ role: 'user', content: [{ type: 'text', text: '官方显式8000' }] }], maxTokens: 8000 }); call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses'); assert.equal(call.body.max_output_tokens, 100); assert.equal('max_tokens' in call.body, false); assert.equal('max_completion_tokens' in call.body, false)
  const officialProbe = await officialCapped.probeModel(); assert.equal(officialProbe.ok, true); call = calls.at(-1)!
  assert.equal(call.url, 'https://api.openai.com/v1/responses'); assert.equal(call.body.stream, false); assert.equal(call.body.max_output_tokens, 100); assert.equal('max_tokens' in call.body, false); assert.equal('max_completion_tokens' in call.body, false)
  assert.equal(JSON.stringify({ calls: calls.map(c => c.url), probe: officialProbe }).includes(KEY), false)
})
