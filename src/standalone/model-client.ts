import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { LocalKeyStore, type SealedKey } from './local-key-store.ts'
import { LlmCallError, LlmClient, extractJson, type LlmCompletion, type LlmToolCall, type ModelRoute } from '../host/llm-client.ts'
import { canonicalServiceAddress, publicReceiver, receiverIdFor, unconfirmedReceiver, type DeliveryReceiver } from '../host/receiver-identity.ts'

export type ModelState = 'unconfigured' | 'configured' | 'offline' | 'unauthorized' | 'tool_unsupported' | 'failed' | 'unknown'
/** chat-completions 保留所有既有兼容端点；responses 是 OpenAI 官方（或显式声明支持的服务）的 Responses API。 */
export type ApiProtocol = 'chat-completions' | 'responses'
export type ProtocolSetting = 'auto' | ApiProtocol
export type BasicVerification = 'untested' | 'passed' | 'failed'
export type ToolVerification = 'untested' | 'pending' | 'passed' | 'failed' | 'unsupported'
export interface ModelVerification { basic: BasicVerification; tools: ToolVerification; basicAt: string | null; toolsAt: string | null; note: string }
export interface ModelConfig { serviceName: string; baseUrl: string; model: string; apiKey?: string; sealedKey?: SealedKey; legacyKey?: boolean; reasoningEffort?: string; maxOutputTokens?: number; protocol?: ProtocolSetting; supportsImage?: boolean }
export interface PublicModelStatus { state: ModelState; configured: boolean; provider: string | null; model: string | null; baseUrl: string | null; keyConfigured: boolean; keyStorage: 'local-encrypted' | 'environment-compat' | null; keyNotice: 'legacy' | 'unavailable' | null; reasoningEffort?: string | null; maxOutputTokens?: number | null; apiProtocol?: ProtocolSetting; supportsImage?: boolean; toolsProtocol?: ApiProtocol | null; verification?: ModelVerification; receiver?: { id: string | null; confirmed: boolean; basis: string; credential?: string }; lastErrorCode: string | null; lastMessage: string | null; lastCheckedAt: string | null }

const CONFIG_FILE = 'model-config.json'
function isLoopback(baseUrl: string): boolean { try { const u = new URL(baseUrl); return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname) } catch { return false } }
function validBaseUrl(raw: any): string { const s = String(raw || '').trim().replace(/\/+$/, ''); let u: URL; try { u = new URL(s) } catch { throw new LlmCallError('MODEL_CONFIG_INVALID', '模型服务地址不是合法 URL') }; if (u.username || u.password) throw new LlmCallError('MODEL_CONFIG_INVALID', '模型服务地址不能内嵌账号或密钥；请单独填写凭据') ; if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname))) throw new LlmCallError('MODEL_CONFIG_INVALID', '远端模型服务必须使用 HTTPS；明文 HTTP 只接受本机回环受控端点'); if (u.search || u.hash) throw new LlmCallError('MODEL_CONFIG_INVALID', '模型服务地址不能带查询串或片段'); return s }
function isOfficialOpenAI(baseUrl: string): boolean { try { return new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '') === 'api.openai.com' } catch { return false } }
/** OpenAI 官方端点更新为 max_completion_tokens；其他 OpenAI 兼容端点保持 max_tokens，避免破坏既有兼容性。 */
export function outputTokenLimitField(baseUrl: string): 'max_tokens' | 'max_completion_tokens' {
  return isOfficialOpenAI(baseUrl) ? 'max_completion_tokens' : 'max_tokens'
}
/**
 * 选择本次请求的线协议。默认 auto 在 OpenAI 官方端点统一使用 Responses API：官方原生支持函数工具，
 * 不应等到请求恰好带工具且作者显式选过推理力度才切换；否则推理栏留空的普通带书会话会在 Chat Completions 被拒。
 * 不按模型名写例外，不静默关闭推理；其他兼容端点保持 Chat Completions，也可由作者显式声明协议。
 * 服务若显式声明 protocol（模型配置、配置文件的 protocol 字段或 STORYOS_R45_MODEL_API_PROTOCOL），按其声明执行。
 */
export function selectWireProtocol(baseUrl: string, options: { protocol?: ProtocolSetting; hasTools: boolean; reasoningEffort?: string }): ApiProtocol {
  if (options.protocol === 'responses' || options.protocol === 'chat-completions') return options.protocol
  if (isOfficialOpenAI(baseUrl)) return 'responses'
  return 'chat-completions'
}
/** 单次输出上限唯一的计算入口：配置上限存在时截断显式请求；未配置上限时沿用显式请求；都未给则不发送该字段。 */
export function effectiveMaxOutputTokens(configuredCap: number | undefined, requested: number | undefined): number | undefined {
  const cap = typeof configuredCap === 'number' && Number.isFinite(configuredCap) && configuredCap > 0 ? Math.floor(configuredCap) : undefined
  const req = typeof requested === 'number' && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : undefined
  if (req !== undefined && cap !== undefined) return Math.min(req, cap)
  return req !== undefined ? req : cap
}
function numberOrUndefined(v: any): number | undefined { return typeof v === 'number' && Number.isFinite(v) ? v : undefined }
function normalizeUsage(u: any): any { if (!u || typeof u !== 'object') return {}; const input = numberOrUndefined(u.prompt_tokens ?? u.input_tokens ?? u.inputTokens); const output = numberOrUndefined(u.completion_tokens ?? u.output_tokens ?? u.outputTokens); const totalGiven = numberOrUndefined(u.total_tokens ?? u.totalTokens); const out: any = {}; if (input !== undefined) out.inputTokens = input; if (output !== undefined) out.outputTokens = output; if (totalGiven !== undefined) out.totalTokens = totalGiven; else if (input !== undefined && output !== undefined) out.totalTokens = input + output; const cacheRead = numberOrUndefined(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cacheReadTokens); if (cacheRead !== undefined) out.cacheReadTokens = cacheRead; const reasoning = numberOrUndefined(u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? u.reasoningTokens); if (reasoning !== undefined) out.reasoningTokens = reasoning; return out }
function mapFinish(reason: any): string { const r = String(reason || ''); if (r === 'tool_calls' || r === 'function_call') return 'tool-calls'; if (r === 'length' || r === 'max_tokens') return 'length'; if (r === 'content_filter') return 'content-filter'; if (r === 'stop' || r === 'end_turn') return 'stop'; return r || 'stop' }
function blocksText(content: any): string { if (typeof content === 'string') return content; if (!Array.isArray(content)) return content == null ? '' : String(content); return content.map((b: any) => typeof b === 'string' ? b : b?.type === 'text' ? String(b.text || '') : '').join('') }

/** 将 StoryOS 内部消息转换为标准 OpenAI-compatible Chat Completions 消息。仅在独立进程内使用，不接触宿主 ctx 或宿主登录材料。 */
export function toOpenAIMessages(system: string | undefined, messages: any[]): any[] {
  // R46：只有内部显式标记为 image 的受控块才会转换为 image_url；普通文本消息保持纯字符串，完全兼容旧协议。
  const out: any[] = []; if (system) out.push({ role: 'system', content: system })
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = m?.role; if (role === 'system') { const t = blocksText(m.content); if (t) out.push({ role: 'system', content: t }); continue }
    if (role === 'user') { const images = Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === 'image' && typeof b.dataUrl === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(b.dataUrl)) : []; if (images.length) { const parts: any[] = []; const text = blocksText(m.content); if (text) parts.push({ type: 'text', text }); for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } }); out.push({ role: 'user', content: parts }) } else out.push({ role: 'user', content: blocksText(m.content) }); continue }
    if (role === 'assistant') { const calls = (Array.isArray(m.content) ? m.content : []).filter((b: any) => b?.type === 'tool-call').map((b: any) => ({ id: String(b.id || ''), type: 'function', function: { name: String(b.name || ''), arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}) } })); const text = blocksText(m.content); out.push({ role: 'assistant', content: text || (calls.length ? null : ''), ...(calls.length ? { tool_calls: calls } : {}) }); continue }
    if (role === 'tool') { out.push({ role: 'tool', tool_call_id: String(m.toolCallId || m.tool_call_id || ''), content: blocksText(m.content) }); continue }
  }
  return out
}

/** 将 StoryOS 内部消息转换为 Responses API 的无状态 input 项。工具历史转为 function_call / function_call_output，call_id 与内部工具回执一一对应。 */
export function toResponsesInput(messages: any[]): any[] {
  const out: any[] = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = m?.role
    if (role === 'system') { const t = blocksText(m.content); if (t) out.push({ role: 'system', content: t }); continue }
    if (role === 'user') { const images = Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === 'image' && typeof b.dataUrl === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(b.dataUrl)) : []; if (images.length) { const parts: any[] = []; const text = blocksText(m.content); if (text) parts.push({ type: 'input_text', text }); for (const img of images) parts.push({ type: 'input_image', image_url: img.dataUrl }); out.push({ role: 'user', content: parts }) } else out.push({ role: 'user', content: blocksText(m.content) }); continue }
    if (role === 'assistant') {
      const content = Array.isArray(m.content) ? m.content : []
      const calls = content.filter((b: any) => b?.type === 'tool-call')
      const text = blocksText(m.content)
      if (text || calls.length === 0) out.push({ role: 'assistant', content: text })
      for (const b of calls) out.push({ type: 'function_call', call_id: String(b.id || ''), name: String(b.name || ''), arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}) })
      continue
    }
    if (role === 'tool') { out.push({ type: 'function_call_output', call_id: String(m.toolCallId || m.tool_call_id || ''), output: blocksText(m.content) }); continue }
  }
  return out
}

/** Responses API 的函数工具是扁平结构：{ type:'function', name, description, parameters }。 */
export function toResponsesTools(tools: any[]): any[] {
  return (Array.isArray(tools) ? tools : []).map((t: any) => {
    const fn = t?.function && typeof t.function === 'object' ? t.function : (t || {})
    return { type: 'function', name: String(fn.name || ''), description: String(fn.description || ''), parameters: fn.parameters || { type: 'object', properties: {} } }
  })
}

export interface ResponsesRequestInput { model: string; system?: string; messages: any[]; tools?: any[]; maxOutputTokens?: number; temperature?: number; reasoningEffort?: string; stream?: boolean }
/** 纯请求转换：把内部消息、工具、推理强度与单次输出上限转换为 OpenAI Responses API 请求体。 */
export function toResponsesRequest(input: ResponsesRequestInput): any {
  const body: any = { model: input.model, ...(input.system ? { instructions: input.system } : {}), input: toResponsesInput(input.messages) }
  body.stream = input.stream !== false
  if (Array.isArray(input.tools) && input.tools.length) { body.tools = toResponsesTools(input.tools); body.tool_choice = 'auto' }
  if (input.maxOutputTokens) body.max_output_tokens = input.maxOutputTokens
  if (input.temperature !== undefined) body.temperature = input.temperature
  if (String(input.reasoningEffort || '').trim()) body.reasoning = { effort: String(input.reasoningEffort).trim() }
  // 每次都由本机重发完整上下文，不依赖服务端保存响应；也避免把作品对话留在服务端。
  body.store = false
  return body
}

export type ResponsesTerminal = 'completed' | 'incomplete' | 'failed' | 'cancelled' | null
export interface ResponsesStreamOutcome { text: string; reasoning: string; toolCalls: LlmToolCall[]; finishKind: string | null; terminal: ResponsesTerminal; usage: any; response: any; error: any; sawDone: boolean }
/**
 * Responses API 流式事件归并器（独立于网络，可直接单测）。支持文字增量、函数参数增量拼接、
 * output_item.done 的最终参数、completed/incomplete/failed/cancelled 终态，以及非流式完整响应。
 */
export class ResponsesStreamAccumulator {
  text = ''
  reasoning = ''
  sawDone = false
  terminal: ResponsesTerminal = null
  response: any = null
  eventError: any = null
  private usageRaw: any = {}
  private calls = new Map<string, { id: string; name: string; arguments: string }>()
  private order: string[] = []
  private ensureCall(key: string): { id: string; name: string; arguments: string } {
    let k = key || ('call_' + this.order.length)
    let cur = this.calls.get(k)
    if (!cur) { cur = { id: 'call_' + this.order.length, name: '', arguments: '' }; this.calls.set(k, cur); this.order.push(k) }
    return cur
  }
  private upsertCall(item: any): void {
    const key = String(item?.id || item?.call_id || ('call_' + this.order.length))
    const isNew = !this.calls.has(key)
    const cur = this.ensureCall(key)
    if (item?.call_id && (isNew || /^call_\d+$/.test(cur.id))) cur.id = String(item.call_id)
    else if (item?.id && (isNew || /^call_\d+$/.test(cur.id))) cur.id = String(item.id)
    if (typeof item?.name === 'string' && item.name) cur.name = item.name
    if (typeof item?.arguments === 'string' && item.arguments.length >= cur.arguments.length) cur.arguments = item.arguments
  }
  private toolCalls(): LlmToolCall[] {
    return this.order.map((k, i) => { const c = this.calls.get(k)!; return { id: c.id || ('call_' + i), name: c.name, arguments: c.arguments } })
  }
  /** 非流式响应或终态事件的 response 对象。 */
  adoptResponse(resp: any, eventTerminal?: ResponsesTerminal): void {
    this.response = resp
    if (!resp || typeof resp !== 'object') { if (eventTerminal) this.terminal = eventTerminal; return }
    if (resp.usage) this.usageRaw = resp.usage
    if (resp.error) this.eventError = resp.error
    const status = String(resp.status || '')
    if (status === 'failed' || eventTerminal === 'failed') this.terminal = 'failed'
    else if (status === 'incomplete' || eventTerminal === 'incomplete') this.terminal = 'incomplete'
    else if (status === 'cancelled' || eventTerminal === 'cancelled') this.terminal = 'cancelled'
    else this.terminal = 'completed'
  }
  applyEvent(obj: any): void {
    if (!obj || typeof obj !== 'object') return
    const type = String(obj.type || '')
    if (type === 'response.output_text.delta') { if (typeof obj.delta === 'string') this.text += obj.delta; return }
    if (type === 'response.output_text.done') { if (!this.text && typeof obj.text === 'string') this.text = obj.text; return }
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') { if (typeof obj.delta === 'string') this.reasoning += obj.delta; return }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') { const item = obj.item; if (item?.type === 'function_call') this.upsertCall(item); return }
    if (type === 'response.function_call_arguments.delta') { const key = String(obj.item_id || obj.call_id || ''); const cur = this.ensureCall(key); if (typeof obj.delta === 'string') cur.arguments += obj.delta; return }
    if (type === 'response.function_call_arguments.done') { const key = String(obj.item_id || obj.call_id || ''); const cur = this.ensureCall(key); if (typeof obj.arguments === 'string' && obj.arguments.length >= cur.arguments.length) cur.arguments = obj.arguments; return }
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed' || type === 'response.cancelled') {
      const evTerminal: ResponsesTerminal = type === 'response.completed' ? 'completed' : type === 'response.incomplete' ? 'incomplete' : type === 'response.failed' ? 'failed' : 'cancelled'
      if (obj.response && typeof obj.response === 'object') this.adoptResponse(obj.response, evTerminal)
      else { this.terminal = evTerminal; if (obj.error) this.eventError = obj.error; if (obj.usage) this.usageRaw = obj.usage }
      return
    }
    if (type === 'error') {
      const e = obj.error && typeof obj.error === 'object' ? obj.error : obj
      this.eventError = { ...(typeof e === 'object' ? e : {}), message: e?.message ?? obj.message ?? '模型服务返回错误', code: e?.code ?? obj.code, type: e?.type ?? obj.type }
      return
    }
    if (obj.error && typeof obj.error === 'object' && !this.eventError) this.eventError = obj.error
  }
  finalize(): ResponsesStreamOutcome {
    const resp = this.response
    const rawOutput = Array.isArray(resp?.output) ? resp.output : null
    let text = this.text
    let reasoning = this.reasoning
    let calls = this.toolCalls()
    if (rawOutput) {
      let finalText = '', hasMessage = false
      const finalCalls: LlmToolCall[] = []
      for (const item of rawOutput) {
        if (!item || typeof item !== 'object') continue
        if (item.type === 'message') {
          hasMessage = true
          if (Array.isArray(item.content)) for (const part of item.content) if (typeof part?.text === 'string' && (part.type === 'output_text' || part.type === undefined)) finalText += part.text
        } else if (item.type === 'function_call') {
          finalCalls.push({ id: String(item.call_id || item.id || ('call_' + finalCalls.length)), name: String(item.name || ''), arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) })
        } else if (item.type === 'reasoning' && !reasoning) {
          if (Array.isArray(item.summary)) for (const s of item.summary) if (typeof s?.text === 'string') reasoning += s.text
        }
      }
      if (hasMessage) text = finalText
      if (finalCalls.length) calls = finalCalls
    }
    const usage = normalizeUsage(resp?.usage ?? this.usageRaw ?? {})
    const status = String(resp?.status || '')
    let finishKind: string | null = null
    if (this.terminal === 'completed' || this.terminal === 'incomplete') {
      if (this.terminal === 'incomplete' || status === 'incomplete') {
        const reason = String(resp?.incomplete_details?.reason || '')
        finishKind = reason === 'max_output_tokens' ? 'length' : reason === 'content_filter' ? 'content-filter' : 'incomplete'
      } else finishKind = calls.length ? 'tool-calls' : 'stop'
    }
    return { text, reasoning, toolCalls: calls, finishKind, terminal: this.terminal, usage, response: resp, error: this.eventError, sawDone: this.sawDone }
  }
}

export class StandaloneModelClient {
  private config: ModelConfig | null = null
  private lastState: ModelState = 'unconfigured'; private lastErrorCode: string | null = null; private lastMessage: string | null = null; private lastCheckedAt: string | null = null
  private basicVerified: BasicVerification = 'untested'; private toolsVerified: ToolVerification = 'untested'; private basicVerifiedAt: string | null = null; private toolsVerifiedAt: string | null = null
  private readonly path: string
  private readonly localKeys: LocalKeyStore
  private keySource: 'local' | 'env' | null = null
  constructor(options: { dataDir: string; env?: NodeJS.ProcessEnv }) {
    this.path = join(options.dataDir, CONFIG_FILE)
    const env = options.env || process.env
    this.localKeys = new LocalKeyStore(options.dataDir, env)
    this.load(env)
  }
  private cleanError(message: any): string { let text = String(message || '').slice(0, 800); const key = this.config?.apiKey; if (key) text = text.split(key).join('[已隐去凭据]'); return text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [已隐去凭据]') }
  private assign(raw: any): ModelConfig | null { if (!raw || typeof raw !== 'object') return null; const baseUrl = raw.baseUrl ? validBaseUrl(raw.baseUrl) : ''; const model = String(raw.model || '').trim().slice(0, 200); const serviceName = String(raw.serviceName || '').trim().slice(0, 80) || (baseUrl ? new URL(baseUrl).hostname : ''); const maxOutputTokens = Number.isInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0 ? Math.min(131072, raw.maxOutputTokens) : undefined; const protocol: ProtocolSetting | undefined = raw.protocol === 'auto' || raw.protocol === 'chat-completions' || raw.protocol === 'responses' ? raw.protocol : undefined; if (!baseUrl) return null; return { serviceName, baseUrl, model, ...(raw.reasoningEffort ? { reasoningEffort: String(raw.reasoningEffort).slice(0, 40) } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(protocol ? { protocol } : {}), ...(raw.supportsImage === true ? { supportsImage: true } : {}) } }
  private load(env: NodeJS.ProcessEnv): void {
    if (existsSync(this.path)) {
      try {
        const raw = JSON.parse(readFileSync(this.path, 'utf8'))
        this.config = this.assign(raw)
        if (this.config && raw.sealedKey) {
          this.config.sealedKey = raw.sealedKey
          this.config.apiKey = this.localKeys.open(raw.sealedKey, this.config.baseUrl)
          this.keySource = 'local'
        } else if (this.config && (raw.keyBinding || raw.legacyKey)) {
          this.config.legacyKey = true
        }
      } catch { /* Keep unreadable ciphertext intact until the user replaces or removes it. */ }
    }
    const envBase = String(env.STORYOS_R45_MODEL_BASE_URL || '').trim(), envModel = String(env.STORYOS_R45_MODEL_MODEL || '').trim()
    if (envBase && envModel) { try { const assigned = this.assign({ baseUrl: envBase, model: envModel, serviceName: env.STORYOS_R45_MODEL_SERVICE || '', maxOutputTokens: Number(env.STORYOS_R45_MODEL_MAX_OUTPUT_TOKENS) || undefined, protocol: env.STORYOS_R45_MODEL_API_PROTOCOL || undefined, supportsImage: env.STORYOS_R45_MODEL_SUPPORTS_IMAGE === '1' || String(env.STORYOS_R45_MODEL_SUPPORTS_IMAGE || '').toLowerCase() === 'true' ? true : undefined }); if (!assigned) { this.config = null; this.lastState = 'unconfigured' } else { const envKey = String(env.STORYOS_R45_MODEL_API_KEY || '').trim(); if (envKey) { assigned.apiKey = envKey; this.keySource = 'env' } else this.keySource = null; this.config = assigned } } catch (e: any) { this.config = null; this.lastState = 'failed'; this.lastMessage = e?.message || '独立模型环境配置无效' } }
    if (this.config && this.lastState !== 'failed') this.lastState = 'configured'
  }
  private save(): void {
    const tmp = this.path + '.' + randomUUID() + '.tmp'
    const { apiKey: _secret, ...disk } = this.config || {} as ModelConfig
    try {
      writeFileSync(tmp, JSON.stringify(disk), { mode: 0o600, flag: 'wx' })
      if (process.platform !== 'win32') chmodSync(tmp, 0o600)
      renameSync(tmp, this.path)
    } finally { try { rmSync(tmp, {force:true}) } catch {} }
  }
  private fields(input: any): ModelConfig {
    const prev = this.config
    const baseUrl = validBaseUrl(input.baseUrl ?? prev?.baseUrl)
    const same = prev?.baseUrl === baseUrl
    const next = this.assign({
      baseUrl,
      model: input.model ?? (same ? prev?.model : ''),
      serviceName: input.serviceName ?? (same ? prev?.serviceName : ''),
      reasoningEffort: input.reasoningEffort ?? (same ? prev?.reasoningEffort : ''),
      maxOutputTokens: input.maxOutputTokens === undefined ? prev?.maxOutputTokens : Number(input.maxOutputTokens),
      protocol: input.protocol ?? (same ? prev?.protocol : undefined),
      supportsImage: input.supportsImage === undefined ? (same ? prev?.supportsImage : undefined) : input.supportsImage === true
    })!
    if (same && prev) {
      next.apiKey = prev.apiKey
      next.sealedKey = prev.sealedKey
      next.legacyKey = prev.legacyKey
    }
    return next
  }

  private persist(next: ModelConfig, source: 'local' | 'env' | null): PublicModelStatus {
    const prev = this.config, oldSource = this.keySource
    this.config = next
    this.keySource = source
    try { this.save() } catch {
      this.config = prev
      this.keySource = oldSource
      throw new LlmCallError('MODEL_CONFIG_SAVE_FAILED', '无法保存服务配置，请检查本机数据目录是否可写。')
    }
    this.lastState = 'configured'
    this.lastErrorCode = null
    this.lastMessage = null
    this.lastCheckedAt = null
    this.resetVerification()
    return this.status()
  }
  private resetVerification(): void { this.basicVerified = 'untested'; this.toolsVerified = 'untested'; this.basicVerifiedAt = null; this.toolsVerifiedAt = null }
  private verification(): ModelVerification {
    const toolNote = this.toolsVerified === 'passed' ? '已在真实请求中完成工具调用、回传工具结果并收到后续回答。'
      : this.toolsVerified === 'pending' ? '已收到工具调用请求，尚未完成工具结果回传后的后续回答。'
      : this.toolsVerified === 'unsupported' ? '当前服务、模型或协议组合未通过工具往返；请查看最后错误并按提示调整设置。'
      : this.toolsVerified === 'failed' ? '带工具的请求或工具回传后的请求失败，尚未完成真实工具往返。'
      : '尚未完成真实工具往返；基础探活只证明基本生成可用，不能证明工具调用可用。'
    const basicNote = this.basicVerified === 'passed' ? '基础生成已通过真实响应验证（probe 只发无工具的极小基础请求）。'
      : this.basicVerified === 'failed' ? '最近一次基础生成测试失败；请查看最后错误。'
      : '尚未测试基本生成。'
    return { basic: this.basicVerified, tools: this.toolsVerified, basicAt: this.basicVerifiedAt, toolsAt: this.toolsVerifiedAt, note: basicNote + toolNote }
  }

  configure(input: any = {}): PublicModelStatus {
    const next = this.fields(input)
    return this.persist(next, this.config?.baseUrl === next.baseUrl ? this.keySource : null)
  }
  saveLocalKey(input: any): PublicModelStatus {
    if (!input?.baseUrl) throw new LlmCallError('MODEL_CONFIG_REQUIRED', '请先填入服务地址。')
    const next = this.fields(input)
    const key = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
    if (!/^[\x21-\x7e]{1,8192}$/.test(key)) throw new LlmCallError('MODEL_KEY_INVALID', '请粘贴完整的 API Key，不要包含空格或换行。')
    try { next.sealedKey = this.localKeys.seal(key, next.baseUrl) }
    catch { throw new LlmCallError('MODEL_KEY_SAVE_FAILED', '无法加密保存，请检查当前用户目录的写入权限。') }
    delete next.legacyKey
    next.apiKey = key
    return this.persist(next, 'local')
  }
  removeApiKey(): PublicModelStatus {
    if (!this.config) return this.status()
    const {apiKey, sealedKey, legacyKey, ...rest} = this.config
    return this.persist(rest, null)
  }
  clear(): PublicModelStatus {
    const previous = this.config
    this.config = null
    try { this.save() } catch {
      this.config = previous
      throw new LlmCallError('MODEL_CONFIG_SAVE_FAILED', '未能移除设置，请检查数据目录。')
    }
    this.keySource = null
    this.lastState = 'unconfigured'
    this.lastErrorCode = this.lastMessage = this.lastCheckedAt = null
    this.resetVerification()
    return this.status()
  }
  configured(): boolean { return !!this.config && !!this.config.baseUrl && !!this.config.model && (!!this.config.apiKey || isLoopback(this.config.baseUrl)) }
  hasRuntime(): boolean { return this.configured() }
  /**
   * R48：供附件待发授权绑定的实际接收方身份。服务地址取规范化后的真实端点；凭据归属取实际使用中的 API Key 指纹。
   * 服务显示名、模型 ID、推理力度和协议均不参与；无法解密旧密钥或未配置时如实返回未确认。
   */
  deliveryReceiverIdentity(): DeliveryReceiver { const c = this.config; if (!c || !this.configured()) return unconfirmedReceiver('model-unconfigured'); if (!c.apiKey && (c.sealedKey || c.legacyKey)) return unconfirmedReceiver('credential-ownership-unavailable'); let address: string; try { address = canonicalServiceAddress(c.baseUrl) } catch { return unconfirmedReceiver('invalid-service-address') }; const keyFp = c.apiKey ? createHash('sha256').update('storyos-credential-v1\0' + c.apiKey).digest('hex') : null; return { id: receiverIdFor(address, keyFp), confirmed: true, basis: 'canonical-service-address-and-credential-ownership', address, credential: c.apiKey ? 'api-key' : 'none' } }
  status(): PublicModelStatus { const c = this.config; const ready = this.configured(); const storage = c?.apiKey ? (this.keySource === 'local' ? 'local-encrypted' : this.keySource === 'env' ? 'environment-compat' : null) : null; return { state: !c || !ready ? 'unconfigured' : (this.lastState === 'unconfigured' ? 'configured' : this.lastState), configured: ready, provider: c?.serviceName || null, model: c?.model || null, baseUrl: c?.baseUrl || null, keyConfigured: !!c?.apiKey, keyStorage: storage, keyNotice: c?.legacyKey ? 'legacy' : c?.sealedKey && !c.apiKey ? 'unavailable' : null, reasoningEffort: c?.reasoningEffort || null, maxOutputTokens: c?.maxOutputTokens || null, apiProtocol: c?.protocol || 'auto', supportsImage: c?.supportsImage === true, toolsProtocol: c ? selectWireProtocol(c.baseUrl, { protocol: c.protocol, hasTools: true, reasoningEffort: c.reasoningEffort }) : null, verification: this.verification(), receiver: publicReceiver(this.deliveryReceiverIdentity()), lastErrorCode: this.lastErrorCode, lastMessage: this.lastMessage, lastCheckedAt: this.lastCheckedAt } }
  resolveRoute(override: Partial<ModelRoute> = {}): ModelRoute { if (!this.configured()) throw new LlmCallError('NO_MODEL', '尚未配置可用的独立模型服务；可在 StoryOS 的模型设置中填写服务地址、模型 ID 并在本机加密保存 API Key，离线写作不受影响'); const c = this.config!; return { provider: String(override.provider || c.serviceName), model: String(override.model || c.model), ...(override.reasoningEffort || c.reasoningEffort ? { reasoningEffort: override.reasoningEffort || c.reasoningEffort } : {}) } }
  private fail(code: string, state: ModelState, message: string, details?: any): LlmCallError { this.lastState = state; this.lastErrorCode = code; this.lastMessage = this.cleanError(message); this.lastCheckedAt = new Date().toISOString(); return new LlmCallError(code, this.lastMessage, details) }
  private providerError(status: number, bodyText: string, ctx: { protocol?: ApiProtocol; hasTools?: boolean; reasoningEffort?: string } = {}, fallbackCode = 'MODEL_HTTP_' + status): LlmCallError {
    let msg = bodyText.slice(0, 1000), code = ''
    try { const j = JSON.parse(bodyText); msg = String(j?.error?.message || j?.message || msg); code = String(j?.error?.code || j?.error?.type || j?.code || '') } catch {}
    return this.classifyFailure(status, msg, code, ctx, fallbackCode)
  }
  private classifyFailure(status: number, msg: string, code: string, ctx: { protocol?: ApiProtocol; hasTools?: boolean; reasoningEffort?: string }, fallbackCode: string): LlmCallError {
    const lower = (msg + ' ' + code).toLowerCase()
    const reasoningMention = /reason|effort|thinking/.test(lower)
    const toolMention = /tool|function.?call|tools/.test(lower)
    const protocolLabel = ctx.protocol === 'responses' ? 'Responses API' : 'Chat Completions'
    const viaEvent = fallbackCode === 'MODEL_RESPONSE_FAILED'
    const sourceLabel = viaEvent ? 'Responses 错误事件' : 'HTTP ' + status
    if (status === 401 || status === 403) return this.fail('MODEL_UNAUTHORIZED', 'unauthorized', '模型服务拒绝认证或无权限（' + sourceLabel + '）：' + msg)
    if ((status === 400 || status === 404 || status === 422) && toolMention) {
      if (reasoningMention || ctx.reasoningEffort) return this.fail('MODEL_TOOL_REASONING_CONFLICT', 'tool_unsupported', '当前服务在 ' + protocolLabel + ' 下拒绝本次工具请求（' + sourceLabel + '）：' + msg + '。这不一定表示模型没有工具能力：可清除推理强度，或先在模型设置把接口协议改为“自动/Responses API”；仅在服务明确支持时使用 Chat Completions 并按对方要求设置推理选项。本次未自动重试、未自动改用其他协议、未静默关闭推理，也未把这次失败算作成稿。')
      return this.fail('MODEL_TOOL_UNSUPPORTED', 'tool_unsupported', '当前模型或服务在 ' + protocolLabel + ' 下不支持所需的工具调用：' + msg + '。可查看模型设置中的协议与验证状态；未自动重试或改路。')
    }
    if ((status === 400 || status === 404 || status === 422) && reasoningMention) return this.fail('MODEL_REASONING_UNSUPPORTED', 'failed', '当前模型或服务不接受所选推理选项（' + sourceLabel + '）：' + msg + '。请清除推理强度或改选支持该选项的模型；未自动重试，也未静默关闭推理。')
    if (status === 429) return this.fail('MODEL_RATE_LIMITED', 'failed', '模型服务限流或额度不足（HTTP 429）：' + msg)
    if (viaEvent) return this.fail(fallbackCode, 'failed', '模型响应失败事件：' + msg + (code ? '（' + code + '）' : ''))
    const protocolNote = ctx.protocol === 'responses' ? '（请求协议：Responses API；未自动重试）' : ''
    return this.fail(fallbackCode, 'failed', '模型服务返回 HTTP ' + status + '：' + msg + protocolNote)
  }
  private responseFailure(raw: any, ctx: { protocol?: ApiProtocol; hasTools?: boolean; reasoningEffort?: string }): LlmCallError {
    const e = raw && typeof raw === 'object' ? (raw.error && typeof raw.error === 'object' ? raw.error : raw) : { message: String(raw || '') }
    const msg = String(e?.message || e?.error?.message || '模型流返回失败事件').slice(0, 800)
    const code = String(e?.code || e?.error?.code || e?.type || 'response_failed')
    const lower = (msg + ' ' + code).toLowerCase()
    if (/invalid_api_key|authentication|unauthorized|permission/.test(lower)) return this.fail('MODEL_UNAUTHORIZED', 'unauthorized', '模型服务拒绝认证或无权限（Responses 错误事件）：' + msg)
    if (/rate.?limit|insufficient_quota|quota/.test(lower)) return this.fail('MODEL_RATE_LIMITED', 'failed', '模型服务限流或额度不足：' + msg)
    return this.classifyFailure(400, msg, code, ctx, 'MODEL_RESPONSE_FAILED')
  }
  private outputLimitBody(baseUrl: string, maxTokens: number | undefined): Record<string, number> { return maxTokens ? { [outputTokenLimitField(baseUrl)]: maxTokens } : {} }
  private maxTokensFor(input: any): number | undefined { const requested = Number(input.maxTokens) > 0 ? Number(input.maxTokens) : undefined; return effectiveMaxOutputTokens(this.config?.maxOutputTokens, requested) }
  private reasoningFor(input: any): string | undefined { const v = input.route?.reasoningEffort || this.config?.reasoningEffort; return String(v || '').trim() || undefined }
  private requestBody(input: any, stream: boolean): any { const c = this.config!; const tools = Array.isArray(input.tools) && input.tools.length ? input.tools.map((t: any) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } })) : undefined; const maxTokens = this.maxTokensFor(input); const reasoningEffort = this.reasoningFor(input); return { model: c.model, messages: toOpenAIMessages(input.system, input.messages), stream, ...(stream ? { stream_options: { include_usage: true } } : {}), ...(tools ? { tools, tool_choice: 'auto' } : {}), ...this.outputLimitBody(c.baseUrl, maxTokens), ...(input.temperature !== undefined ? { temperature: input.temperature } : {}), ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}) } }
  private responsesRequestBody(input: any, stream: boolean): any { return toResponsesRequest({ model: this.config!.model, system: input.system, messages: input.messages, tools: input.tools, maxOutputTokens: this.maxTokensFor(input), temperature: input.temperature, reasoningEffort: this.reasoningFor(input), stream }) }
  private headers(input: any): Record<string, string> { const c = this.config!; return { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'StoryOS-R45/0.45 standalone-local', ...(input.sessionId ? { 'X-StoryOS-Session': String(input.sessionId).slice(0, 160) } : {}), ...(c.apiKey ? { Authorization: 'Bearer ' + c.apiKey } : {}) } }
  private endpoint(): string { const base = this.config!.baseUrl; return /\/chat\/completions$/.test(base) ? base : base + '/chat/completions' }
  private responsesEndpoint(): string { return this.modelRoot() + '/responses' }
  private success(finishKind: string, text: string, reasoning: string, calls: LlmToolCall[], usage: any): LlmCompletion { this.lastState = 'configured'; this.lastErrorCode = null; this.lastMessage = null; this.lastCheckedAt = new Date().toISOString(); return { text, reasoning, toolCalls: calls, finishKind, usage, blocks: [], status: 'done', ...(Object.keys(usage || {}).length ? {} : { usageUnknown: true }) } }
  private noteCompleteSuccess(hasTools: boolean, hadToolResults: boolean, comp: LlmCompletion): void {
    const now = new Date().toISOString()
    this.basicVerified = 'passed'; this.basicVerifiedAt = now
    if (!hasTools) return
    if (hadToolResults) { this.toolsVerified = 'passed'; this.toolsVerifiedAt = now }
    else if (comp.toolCalls && comp.toolCalls.length && this.toolsVerified !== 'passed') { this.toolsVerified = 'pending'; this.toolsVerifiedAt = now }
  }
  private noteCompleteFailure(err: LlmCallError, toolFlow: boolean): void {
    if (!toolFlow) return
    const now = new Date().toISOString()
    if (err.code === 'MODEL_TOOL_UNSUPPORTED' || err.code === 'MODEL_TOOL_REASONING_CONFLICT') { this.toolsVerified = 'unsupported'; this.toolsVerifiedAt = now; return }
    if (['ABORTED', 'MODEL_OFFLINE', 'MODEL_UNAUTHORIZED', 'MODEL_RATE_LIMITED', 'NO_MODEL', 'MODEL_STREAM_UNKNOWN', 'MODEL_REASONING_UNSUPPORTED'].includes(err.code)) return
    this.toolsVerified = 'failed'; this.toolsVerifiedAt = now
  }
  private modelRoot(): string { let base = String(this.config?.baseUrl || '').replace(/\/+$/, ''); if (/\/chat\/completions$/.test(base)) base = base.replace(/\/chat\/completions$/, ''); return base }
  private authHeaders(accept: string): Record<string, string> { const c = this.config!; return { Accept: accept, 'User-Agent': 'StoryOS-R45/0.45 standalone-local', ...(c.apiKey ? { Authorization: 'Bearer ' + c.apiKey } : {}) } }
  private markChecked(message: string): void { this.lastState = 'configured'; this.lastErrorCode = null; this.lastMessage = this.cleanError(message); this.lastCheckedAt = new Date().toISOString() }
  /** 显式连接测试：GET /models，不发起生成；服务未实现时可读回“可达但不支持列表”，不伪装成功。 */
  async listModels(signal?: AbortSignal): Promise<any> {
    if (!this.config?.baseUrl || (!this.config.apiKey && !isLoopback(this.config.baseUrl))) {
      throw new LlmCallError('NO_MODEL', '请先填写服务地址并保存 API Key，本机服务可免填。')
    }
    let res: Response; try { res = await fetch(this.modelRoot() + '/models', { method: 'GET', headers: this.authHeaders('application/json'), signal: signal ?? AbortSignal.timeout(15000) }) } catch (e: any) { if (signal?.aborted) throw new LlmCallError('ABORTED', '连接测试已取消'); throw this.fail('MODEL_OFFLINE', 'offline', '无法连接已配置的模型服务：' + (e?.cause?.code || e?.message || '网络不可用')) }
    if (res.status === 404 || res.status === 405) { const msg = '服务可达，但未提供 OpenAI-compatible /models 模型列表接口（HTTP ' + res.status + '）；可手动填写模型 ID，再使用「测试所选模型」。'; this.markChecked(msg); return { ok: false, supported: false, models: [], message: msg, status: this.status() } }
    if (!res.ok) { const body = await res.text().catch(() => ''); throw this.providerError(res.status, body) }
    let data: any; try { data = await res.json() } catch { throw this.fail('MODEL_MODELS_BAD_RESPONSE', 'failed', '模型列表返回 HTTP 200 但不是合法 JSON；未发起生成调用') }
    const raw = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : null
    if (!raw) throw this.fail('MODEL_MODELS_BAD_RESPONSE', 'failed', '模型列表响应不符合 OpenAI-compatible 格式（缺少 data 数组）；未发起生成调用')
    const models = [...new Set(raw.map((m: any) => String(typeof m === 'string' ? m : (typeof m?.id === 'string' ? m.id : typeof m?.name === 'string' ? m.name : '')).trim()).filter((id: string) => id && id.length <= 200))].slice(0, 500)
    const msg = models.length ? '连接成功；读取到 ' + models.length + ' 个可用模型。列表来自该服务的 /models 接口。' : '连接成功，但服务返回的模型列表为空；请手动填写实际模型 ID 后测试所选模型。'
    this.markChecked(msg); return { ok: true, supported: true, models, message: msg, status: this.status() }
  }
  private markBasicFailed(): void { this.basicVerified = 'failed'; this.basicVerifiedAt = new Date().toISOString() }
  /** 只验证基础生成，不重试，不超过作者设定的单次上限。 */
  async probeModel(signal?: AbortSignal): Promise<any> {
    if (!this.configured()) throw new LlmCallError('NO_MODEL', '请先保存服务地址、模型 ID 与所需 API Key')
    const c = this.config!, started = Date.now(); let res: Response
    const protocol = selectWireProtocol(c.baseUrl, { protocol: c.protocol, hasTools: false, reasoningEffort: c.reasoningEffort })
    const cap = Math.min(512, c.maxOutputTokens || 512)
    const body = protocol === 'responses'
      ? toResponsesRequest({ model: c.model, messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with just OK.' }] }], maxOutputTokens: cap, stream: false })
      : { model: c.model, messages: [{ role: 'user', content: 'Reply with just OK.' }], ...this.outputLimitBody(c.baseUrl, cap), stream: false }
    try { res = await fetch(protocol === 'responses' ? this.responsesEndpoint() : this.endpoint(), { method: 'POST', headers: { ...this.authHeaders('application/json'), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }) } catch (e: any) { if (signal?.aborted || e?.name === 'AbortError') throw new LlmCallError('ABORTED', '模型测试已取消'); this.markBasicFailed(); throw this.fail('MODEL_OFFLINE', 'offline', '无法连接已配置的模型服务：' + (e?.cause?.code || e?.message || '网络不可用')) }
    if (!res.ok) { const raw = await res.text().catch(() => ''); this.markBasicFailed(); throw this.providerError(res.status, raw, { protocol, hasTools: false, reasoningEffort: c.reasoningEffort }) }
    let data: any; try { data = await res.json() } catch { this.markBasicFailed(); throw this.fail('MODEL_BAD_RESPONSE', 'failed', '模型测试返回 HTTP 200 但不是合法 JSON；未能确认模型响应') }
    if (protocol === 'responses') {
      if (data?.error) { this.markBasicFailed(); throw this.responseFailure(data.error, { protocol, hasTools: false, reasoningEffort: c.reasoningEffort }) }
      if (!data || typeof data !== 'object' || data.status === 'failed' || !Array.isArray(data.output)) { this.markBasicFailed(); throw this.fail('MODEL_BAD_RESPONSE', 'failed', '模型测试返回 HTTP 200 但没有 Responses output；未能确认所选模型可用') }
    } else if (!Array.isArray(data?.choices) || data.choices.length === 0) { this.markBasicFailed(); throw this.fail('MODEL_BAD_RESPONSE', 'failed', '模型测试返回 HTTP 200 但没有 choices；未能确认所选模型可用') }
    const answer = protocol === 'responses'
      ? data.output.flatMap((item: any) => item?.content || []).find((part: any) => part?.type === 'output_text' && typeof part.text === 'string' && part.text.trim())?.text
      : data.choices[0]?.message?.content
    if ((protocol === 'responses' && data.status !== 'completed') || (data.choices?.[0]?.finish_reason && data.choices[0].finish_reason !== 'stop') || typeof answer !== 'string' || !answer.trim()) {
      this.markBasicFailed()
      throw this.fail('MODEL_PROBE_INCOMPLETE', 'failed', '服务已响应，但未生成完整文字。当前测试上限 ' + cap + ' tokens，已保留设置。')
    }
    const usage = normalizeUsage(data.usage); const latencyMs = Date.now() - started
    this.basicVerified = 'passed'; this.basicVerifiedAt = new Date().toISOString()
    const priorToolsUnsupported = this.toolsVerified === 'unsupported'
    const msg = '所选模型连接成功（基础生成；HTTP 200，' + latencyMs + 'ms，' + (protocol === 'responses' ? 'Responses API' : 'Chat Completions') + '）。基础生成探活上限 ' + cap + ' tokens。已收到文字，不代表工具可用' + (priorToolsUnsupported ? '；此前真实工具往返已失败，当前工具组合仍不可用' : '') + '。'
    this.markChecked(msg)
    if (priorToolsUnsupported) { this.lastState = 'tool_unsupported'; this.lastErrorCode = 'MODEL_TOOL_UNSUPPORTED' }
    return { ok: true, model: c.model, latencyMs, usage, usageKnown: Object.keys(usage).length > 0, protocol, basicOnly: true, toolsVerified: this.toolsVerified === 'passed', verification: this.verification(), message: msg, status: this.status() }
  }
  async complete(input: { onText?: (text:string)=>void; route?: Partial<ModelRoute>; system?: string; messages: any[]; tools?: any[]; signal?: AbortSignal; maxTokens?: number; temperature?: number; purpose?: string; sessionId?: string }): Promise<LlmCompletion> {
    this.resolveRoute(input.route || {})
    const c = this.config!
    const hasTools = Array.isArray(input.tools) && input.tools.length > 0
    const reasoningEffort = this.reasoningFor(input)
    const protocol = selectWireProtocol(c.baseUrl, { protocol: c.protocol, hasTools, reasoningEffort })
    const hadToolResults = Array.isArray(input.messages) && input.messages.some((m: any) => m?.role === 'tool')
    try {
      const comp = protocol === 'responses'
        ? await this.completeResponses(input, { hasTools, reasoningEffort })
        : await this.completeChat(input, { hasTools, reasoningEffort })
      this.noteCompleteSuccess(hasTools, hadToolResults, comp)
      if (!hasTools && !hadToolResults && this.toolsVerified === 'unsupported') { this.lastState = 'tool_unsupported'; this.lastErrorCode = 'MODEL_TOOL_UNSUPPORTED'; this.lastMessage = '普通文字生成成功，但此前真实工具往返已失败：带工具的书稿会话在当前设置下仍不可用，请按模型设置调整协议/服务。' }
      return comp
    } catch (e: any) {
      const err: LlmCallError = e instanceof LlmCallError ? e : this.fail('MODEL_FAILED', 'failed', '模型调用失败：' + (e?.message || e))
      this.noteCompleteFailure(err, hasTools || hadToolResults)
      throw err
    }
  }
  /** 既有 Chat Completions 兼容路径（SSE 任意分片、工具参数拼接、取消/断流/截断分类均保持原行为）。 */
  private async completeChat(input: any, ctx: { hasTools: boolean; reasoningEffort?: string }): Promise<LlmCompletion> {
    const wire: ApiProtocol = 'chat-completions'; const wireCtx = { protocol: wire, hasTools: ctx.hasTools, reasoningEffort: ctx.reasoningEffort }
    let res: Response; let phase: 'connect' | 'stream' = 'connect'; const startedAt = new Date().toISOString(); let observedText = ''
    try { res = await fetch(this.endpoint(), { method: 'POST', headers: this.headers(input), body: JSON.stringify(this.requestBody(input, true)), signal: input.signal }) } catch (e: any) { if (input.signal?.aborted || e?.name === 'AbortError') throw new LlmCallError('ABORTED', '模型调用已取消'); throw this.fail('MODEL_OFFLINE', 'offline', '无法连接已配置的模型服务：' + (e?.cause?.code || e?.message || '网络不可用')) }
    if (!res.ok) { const body = await res.text().catch(() => ''); throw this.providerError(res.status, body, wireCtx) }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase()
    try {
      phase = 'stream'
      if (ctype.includes('application/json')) {
        const data: any = await res.json(); if (data?.error) throw this.responseFailure(data.error, wireCtx); const choice = data?.choices?.[0]; if (!choice) throw this.fail('MODEL_BAD_RESPONSE', 'unknown', '模型返回 HTTP 200 但没有可选回复；状态未知，未自动重试'); const m = choice.message || {}; const calls: LlmToolCall[] = Array.isArray(m.tool_calls) ? m.tool_calls.map((tc: any, i: number) => ({ id: String(tc.id || ('call_' + i)), name: String(tc.function?.name || tc.name || ''), arguments: typeof (tc.function?.arguments ?? tc.arguments) === 'string' ? (tc.function?.arguments ?? tc.arguments) : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}) })) : []; return this.success(mapFinish(choice.finish_reason), typeof m.content === 'string' ? m.content : blocksText(m.content), String(m.reasoning_content || m.reasoning || ''), calls, normalizeUsage(data.usage))
      }
      if (!res.body) throw this.fail('MODEL_BAD_RESPONSE', 'unknown', '模型响应没有可读取的流；状态未知，未自动重试'); const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = '', text = '', reasoning = '', finishReason: string | null = null, sawDone = false, usage: any = {}; const calls = new Map<number, { id: string; name: string; arguments: string }>()
      const processEvent = (block: string) => { const dataLines: string[] = []; for (const line of block.split('\n')) { if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart()) } if (!dataLines.length) return; const data = dataLines.join('\n').trim(); if (!data) return; if (data === '[DONE]') { sawDone = true; return } let obj: any; try { obj = JSON.parse(data) } catch { throw this.fail('MODEL_BAD_STREAM', 'unknown', '模型流包含无法解析的数据块；已派发但结果未知，未自动重试') } if (obj?.error) throw this.providerError(Number(obj.error.status) || 500, JSON.stringify(obj), wireCtx); if (obj?.usage) usage = obj.usage; const choice = Array.isArray(obj?.choices) ? obj.choices[0] : null; if (!choice) return; const delta = choice.delta || choice.message || {}; if (typeof delta.content === 'string') text += delta.content; else if (Array.isArray(delta.content)) text += blocksText(delta.content); if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content; else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning; if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) { const idx = Number.isInteger(tc.index) ? tc.index : calls.size; const cur = calls.get(idx) || { id: '', name: '', arguments: '' }; if (tc.id) cur.id = String(tc.id); const fn = tc.function || {}; if (typeof fn.name === 'string') cur.name += fn.name; const arg = fn.arguments; if (typeof arg === 'string') cur.arguments += arg; else if (arg && typeof arg === 'object') cur.arguments += JSON.stringify(arg); calls.set(idx, cur) } if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = String(choice.finish_reason); if (observedText !== text) input.onText?.(text); observedText = text }
      while (true) { const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); buffer = buffer.replace(/\r\n/g, '\n'); let cut: number; while ((cut = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2); processEvent(block) } }
      buffer += decoder.decode(); buffer = buffer.replace(/\r\n/g, '\n'); if (buffer.trim()) processEvent(buffer)
      if (!finishReason) throw this.fail('MODEL_STREAM_UNKNOWN', 'unknown', '模型流在收到完整结束标记前中断；请求已派发，可能已产生费用，状态未知。已保留已收到的文字作为未完成记录，不会自动重试', { dispatched: true, usageUnknown: true, partialText: text, partialTextChars: text.length, sawDone, startedAt })
      observedText = text; const toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, tc]) => ({ id: tc.id || ('call_' + i), name: tc.name, arguments: tc.arguments })); return this.success(mapFinish(finishReason), text, reasoning, toolCalls, normalizeUsage(usage))
    } catch (e: any) {
      if (e instanceof LlmCallError) throw e; if (input.signal?.aborted || e?.name === 'AbortError') throw new LlmCallError('ABORTED', '模型调用已取消', { partialText: observedText, partialTextChars: observedText.length, cancelled: true }); if (phase === 'stream') throw this.fail('MODEL_STREAM_UNKNOWN', 'unknown', '模型流读取中断，请求已派发但结果未知，未自动重试：' + (e?.message || e), { dispatched: true, usageUnknown: true, partialText: observedText, startedAt }); throw this.fail('MODEL_FAILED', 'failed', '模型调用失败：' + (e?.message || e))
    }
  }
  /** OpenAI 官方 Responses API 路径：保留推理选项，以原生函数工具完成请求、回传与后续答；同样不自动重试。 */
  private async completeResponses(input: any, ctx: { hasTools: boolean; reasoningEffort?: string }): Promise<LlmCompletion> {
    const wire: ApiProtocol = 'responses'; const wireCtx = { protocol: wire, hasTools: ctx.hasTools, reasoningEffort: ctx.reasoningEffort }
    const startedAt = new Date().toISOString(); let observedText = ''; let res: Response
    try { res = await fetch(this.responsesEndpoint(), { method: 'POST', headers: this.headers(input), body: JSON.stringify(this.responsesRequestBody(input, true)), signal: input.signal }) } catch (e: any) { if (input.signal?.aborted || e?.name === 'AbortError') throw new LlmCallError('ABORTED', '模型调用已取消'); throw this.fail('MODEL_OFFLINE', 'offline', '无法连接已配置的模型服务：' + (e?.cause?.code || e?.message || '网络不可用')) }
    if (!res.ok) { const body = await res.text().catch(() => ''); throw this.providerError(res.status, body, wireCtx) }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase()
    try {
      const acc = new ResponsesStreamAccumulator()
      if (ctype.includes('application/json')) {
        const data: any = await res.json()
        if (data?.error) throw this.responseFailure(data.error, wireCtx)
        if (!data || typeof data !== 'object' || (!Array.isArray(data.output) && data.status === undefined)) throw this.fail('MODEL_BAD_RESPONSE', 'unknown', 'Responses 协议返回 HTTP 200 但没有 output/status；状态未知，未自动重试')
        acc.adoptResponse(data)
      } else {
        if (!res.body) throw this.fail('MODEL_BAD_RESPONSE', 'unknown', '模型响应没有可读取的流；状态未知，未自动重试')
        const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = ''
        const processBlock = (block: string) => {
          const dataLines: string[] = []
          for (const line of block.split('\n')) if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
          if (!dataLines.length) return
          const data = dataLines.join('\n').trim(); if (!data) return
          if (data === '[DONE]') { acc.sawDone = true; return }
          let obj: any; try { obj = JSON.parse(data) } catch { throw this.fail('MODEL_BAD_STREAM', 'unknown', '模型流包含无法解析的数据块；已派发但结果未知，未自动重试') }
          acc.applyEvent(obj); if (observedText !== acc.text) input.onText?.(acc.text); observedText = acc.text
        }
        while (true) { const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); buffer = buffer.replace(/\r\n/g, '\n'); let cut: number; while ((cut = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2); processBlock(block) } }
        buffer += decoder.decode(); buffer = buffer.replace(/\r\n/g, '\n'); if (buffer.trim()) processBlock(buffer)
      }
      const outcome = acc.finalize()
      if (outcome.terminal === 'failed' || outcome.terminal === 'cancelled') throw this.responseFailure(outcome.error || { message: 'Responses 协议返回失败状态' }, wireCtx)
      if (!outcome.terminal) {
        if (outcome.error) throw this.responseFailure(outcome.error, wireCtx)
        throw this.fail('MODEL_STREAM_UNKNOWN', 'unknown', '模型流在收到完整结束事件前中断；请求已派发，可能已产生费用，状态未知。已保留已收到的文字作为未完成记录，不会自动重试', { dispatched: true, usageUnknown: true, partialText: outcome.text, partialTextChars: outcome.text.length, sawDone: outcome.sawDone, startedAt })
      }
      observedText = outcome.text
      return this.success(outcome.finishKind || 'stop', outcome.text, outcome.reasoning, outcome.toolCalls, outcome.usage)
    } catch (e: any) {
      if (e instanceof LlmCallError) throw e
      if (input.signal?.aborted || e?.name === 'AbortError') throw new LlmCallError('ABORTED', '模型调用已取消', { partialText: observedText, partialTextChars: observedText.length, cancelled: true })
      throw this.fail('MODEL_STREAM_UNKNOWN', 'unknown', '模型流读取中断，请求已派发但结果未知，未自动重试：' + (e?.message || e), { dispatched: true, usageUnknown: true, partialText: observedText, startedAt })
    }
  }

}
