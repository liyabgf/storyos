export interface ModelRoute { provider: string; model: string; reasoningEffort?: string }
export interface LlmToolCall { id: string; name: string; arguments: string }
export interface LlmCompletion {
  text: string; reasoning: string; toolCalls: LlmToolCall[]; finishKind: string; finishReason?: any; usage: any; blocks: any[]; status: 'done'; usageUnknown?: boolean
}
export class LlmCallError extends Error {
  code: string; details?: any
  constructor(code: string, message: string, details?: any) { super(message); this.code = code; this.details = details }
}

/** 将宿主 ctx.llm.stream 的真实调用包装成可审计的一问一答/工具循环原语；不保存或输出任何密钥。 */
export class LlmClient {
  constructor(private readonly ctx: any, private readonly config: any = {}) {}
  resolveRoute(override: Partial<ModelRoute> = {}): ModelRoute {
    let selection: any = null
    try { selection = this.ctx.get?.('agentDefaultModel')?.currentSelection?.() ?? this.ctx.agentDefaultModel?.currentSelection?.() } catch { selection = null }
    const provider = override.provider || this.config.provider || selection?.provider
    const model = override.model || this.config.model || selection?.model
    if (!provider || !model) throw new LlmCallError('NO_MODEL', '没有可用的模型路由：请检查 DSH 模型配置')
    const reasoningEffort = override.reasoningEffort || this.config.reasoningEffort || selection?.reasoningEffort
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  }
  private runtime(): any { try { return this.ctx.get?.('llm') ?? this.ctx.llm } catch { return null } }
  hasRuntime(): boolean { return typeof this.runtime()?.stream === 'function' }
  /** 供界面核对当前真实接入状态；不返回任何密钥或请求头。 */
  status(): { state: string; provider?: string; model?: string } { return this.hasRuntime() ? { state: 'host' } : { state: 'unconfigured' } }
  static userMessage(text: string): any { return { id: 'u_' + Math.random().toString(36).slice(2), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } }
  static assistantMessage(route: ModelRoute, text: string, toolCalls: LlmToolCall[] = []): any {
    const content: any[] = []
    if (text) content.push({ type: 'text', text })
    for (const tc of toolCalls) content.push({ type: 'tool-call', id: tc.id, name: tc.name, arguments: tc.arguments })
    return { id: 'a_' + Math.random().toString(36).slice(2), role: 'assistant', content, source: { kind: 'model', provider: route.provider, model: route.model } }
  }
  static toolResultMessage(callId: string, text: string, isError = false): any {
    return { id: 't_' + Math.random().toString(36).slice(2), role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }], source: { kind: 'tool', callId } }
  }
  static systemMessage(text: string): any { return { id: 's_' + Math.random().toString(36).slice(2), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } }

  async complete(input: { onText?: (text:string)=>void; route?: Partial<ModelRoute>; system?: string; messages: any[]; tools?: any[]; signal?: AbortSignal; maxTokens?: number; temperature?: number; purpose?: string; sessionId?: string }): Promise<LlmCompletion> {
    const route = this.resolveRoute(input.route)
    if (!this.hasRuntime()) throw new LlmCallError('NO_LLM_RUNTIME', '当前宿主没有提供模型服务')
    const options: any = { provider: route.provider, model: route.model, messages: input.messages, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}), ...(input.signal ? { signal: input.signal } : {}) }
    if (input.system) options.system = input.system
    if (input.tools && input.tools.length) options.tools = input.tools
    if (input.maxTokens) options.maxTokens = input.maxTokens
    if (input.temperature !== undefined) options.temperature = input.temperature
    if (input.purpose) options.purpose = input.purpose
    if (input.sessionId) options.sessionId = input.sessionId
    const blocks: any[] = []; let usage: any = {}; let finish: any = null
    try {
      const runtime = this.runtime()
      if (!runtime) throw new LlmCallError('NO_LLM_RUNTIME', '当前宿主没有提供模型服务')
      for await (const chunk of runtime.stream(options) as AsyncIterable<any>) {
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'block-end' && chunk.block) blocks.push(chunk.block)
        else if (chunk.type === 'usage') usage = chunk.usage ?? {}
        else if (chunk.type === 'finish') finish = chunk
      }
    } catch (e: any) {
      if (input.signal?.aborted) throw new LlmCallError('ABORTED', '模型调用已取消')
      // R49：流异常若已带到中断前收到的残稿/底层细节，原样保留给上层落盘；不能只抛一条摘要丢掉已到文字。
      const code = ['LLM_STREAM_UNKNOWN', 'MODEL_STREAM_UNKNOWN', 'MODEL_OUTPUT_TRUNCATED'].includes(String(e?.code || '')) ? String(e.code) : 'LLM_STREAM_ERROR'
      const details = e?.details && typeof e.details === 'object' ? e.details : undefined
      throw new LlmCallError(code, String(e?.message || e).slice(0, 800), details)
    }
    const kind = finish?.reason?.kind || (finish ? 'stop' : 'error')
    if (kind === 'error') throw new LlmCallError('LLM_ERROR', String(finish?.reason?.failure?.message || '模型返回错误').slice(0, 800), { failure: finish?.reason?.failure })
    if (kind === 'aborted') throw new LlmCallError('ABORTED', '模型调用被中止', { failure: finish?.reason?.failure })
    let text = '', reasoning = ''
    const toolCalls: LlmToolCall[] = []
    for (const b of blocks) {
      if (b.type === 'text') text += b.text
      else if (b.type === 'reasoning') reasoning += b.text
      else if (b.type === 'tool-call') toolCalls.push({ id: String(b.id), name: String(b.name), arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}) })
    }
    // 宿主流可能之后继续复用/更新同一个usage对象；把本次结束快照留作不可变账本，供逐次落库与调用方汇总一致。
    return { text, reasoning, toolCalls, finishKind: kind, finishReason: finish?.reason, usage: { ...(usage || {}) }, blocks, status: 'done' }
  }


}

/** 从模型自由文本中稳健提取 JSON（允许围栏包裹）；失败返回 null，不把失败输出冒充结构化结果。 */
export function extractJson<T = any>(text: string): T | null {
  if (!text) return null
  const trimmed = text.trim()
  const candidates: string[] = []
  const fence = /\x60{3}(?:json|JSON)?\s*([\s\S]*?)\x60{3}/g
  let m: RegExpExecArray | null
  while ((m = fence.exec(trimmed))) candidates.push(m[1]!.trim())
  candidates.push(trimmed)
  const first = trimmed.indexOf('{'), last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1))
  const arrFirst = trimmed.indexOf('['), arrLast = trimmed.lastIndexOf(']')
  if (arrFirst >= 0 && arrLast > arrFirst) candidates.push(trimmed.slice(arrFirst, arrLast + 1))
  for (const c of candidates) { try { return JSON.parse(c) as T } catch { /* 试下一个候选 */ } }
  return null
}

/** 简单异步并发闸门：超限时排队而非丢弃。 */
export class ConcurrencyGate {
  private active = 0; private queue: (() => void)[] = []
  constructor(readonly limit: number) { this.limit = Math.max(1, Math.floor(limit || 1)) }
  get running() { return this.active }
  get waiting() { return this.queue.length }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>(resolve => this.queue.push(resolve))
    this.active++
    try { return await fn() } finally { this.active--; const next = this.queue.shift(); if (next) next() }
  }
}
export function sleep(ms: number) { return new Promise<void>(resolve => setTimeout(resolve, ms)) }
