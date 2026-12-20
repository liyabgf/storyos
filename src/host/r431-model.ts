import { newId, nowIso, safeJson } from '../domain/text.ts'
import { LlmClient, LlmCallError } from './llm-client.ts'
import { asToolSchema } from './read-tools.ts'
import { currentReceiverBinding, sameReceiverBinding, DELEGATION_RECEIVER_CHANGED_MESSAGE, type DeliveryBinding } from './receiver-identity.ts'

export interface RoleTool { name: string; description: string; parameters: Record<string, any>; readOnly?: boolean; handler: (args: any) => any | Promise<any> }
export interface RoleCallInput { workId: string; conversationId?: string | null; role: string; purpose: string; system: string; messages?: any[]; prompt?: string; tools?: RoleTool[]; maxRounds?: number; maxTokens?: number; parentRunId?: string | null; signal?: AbortSignal; batchId?: string | null; candidateId?: string | null; deliveryBinding?: DeliveryBinding }

/** 用于 R43.1 的专业只读角色（章后阅读、联合推演等）的真实宿主调用：逐次落库、可审计、独立费用。 */
export class RoleCaller {
  /** 可选归属与预算检查：托付生成的候选自动阅读仍从同一 maxModelCalls 额度扣用，不形成免费旁路。 */
  budgetGuard?: (input: RoleCallInput) => void
  constructor(readonly store: any, readonly llm: any, readonly config: any = {}, readonly dm?: any) {}
  private route() { try { return this.llm.resolveRoute() } catch { return { provider: null, model: null } } }
  async call(input: RoleCallInput & { tools?: any[] }): Promise<any> {
    // R49 本轮：多轮角色调用（联合推演/章后阅读等）沿用发起时的实际接收方与授权代次，每次实际调用前核对；切换后停在本地。
    const expected = input.deliveryBinding || currentReceiverBinding(this.llm, this.dm)
    if (!sameReceiverBinding(expected, currentReceiverBinding(this.llm, this.dm))) throw new LlmCallError('DELEGATION_RECEIVER_CHANGED', DELEGATION_RECEIVER_CHANGED_MESSAGE)
    this.budgetGuard?.(input)
    const route = this.route(); const runId = newId('run'); const callId = newId('call'); const started = Date.now(); const now = nowIso()
    const fullPurpose = input.purpose.startsWith('storyos_') ? input.purpose : 'storyos_' + input.purpose
    const messages = input.messages || (input.prompt ? [LlmClient.userMessage(String(input.prompt))] : [])
    const request = { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort ?? null, system: input.system, messages, tools: input.tools ?? [] }
    this.store.run('INSERT INTO runs(id,conversation_id,work_id,purpose,status,phase,provider,model,role,parent_run_id,created_at,started_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', runId, input.conversationId ?? null, input.workId, input.purpose, 'running', input.tools?.length ? 'tools' : 'reading', route.provider ?? null, route.model ?? null, input.role, input.parentRunId ?? null, now, now)
    const seq = (this.store.one('SELECT COALESCE(MAX(seq),0) AS n FROM llm_calls WHERE run_id=?', runId) as any).n + 1
    this.store.run('INSERT INTO llm_calls(id,run_id,conversation_id,work_id,batch_id,candidate_id,role,purpose,seq,provider,model,request_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', callId, runId, input.conversationId ?? null, input.workId, input.batchId ?? null, input.candidateId ?? null, input.role, fullPurpose, seq, route.provider ?? null, route.model ?? null, JSON.stringify(request), 'running', now)
    try {
      const comp = await this.llm.complete({ route, system: input.system, messages, tools: input.tools && input.tools.length ? input.tools : undefined, signal: input.signal, purpose: fullPurpose, sessionId: runId, ...(input.maxTokens ? { maxTokens: input.maxTokens } : {}) })
      this.store.run('UPDATE llm_calls SET response_text=?, tool_calls_json=?, usage_json=?, status=?, latency_ms=?, finished_at=? WHERE id=?', String(comp.text || ''), JSON.stringify(comp.toolCalls || []), JSON.stringify(comp.usage || {}), 'done', Date.now() - started, nowIso(), callId)
      this.finishRun(runId, 'done', comp.usage)
      return { ...comp, callId, runId, request, provider: route.provider, model: route.model }
    } catch (e: any) {
      this.store.run('UPDATE llm_calls SET status=?, error=?, latency_ms=?, finished_at=? WHERE id=?', input.signal?.aborted ? 'cancelled' : 'error', String(e?.message || e).slice(0, 800), Date.now() - started, nowIso(), callId)
      this.store.run("UPDATE runs SET status=?, error=?, finished_at=? WHERE id=?", input.signal?.aborted ? 'cancelled' : 'failed', String(e?.message || e).slice(0, 800), nowIso(), runId)
      throw e
    }
  }

  /** 可自主调用只读领域工具的受控多轮。工具结果/参数逐次落库，最终响应才用于结构化解析。 */
  async withTools(input: RoleCallInput): Promise<any> {
    const tools = input.tools || []; const schemas = tools.map(t => asToolSchema(t as any)); const messages: any[] = input.messages ? [...input.messages] : [LlmClient.userMessage(String(input.prompt || ''))]
    const trace: any[] = []; let totalUsage: any = {}; let runId = ''; let calls = 0
    const deliveryBinding = input.deliveryBinding || currentReceiverBinding(this.llm, this.dm)
    const add = (u: any) => { for (const k of Object.keys(u || {})) if (typeof u[k] === 'number') totalUsage[k] = (totalUsage[k] || 0) + u[k] }
    const maxRounds = Math.max(1, Number(input.maxRounds) || 5)
    for (let round = 0; round < maxRounds; round++) {
      // 最后一轮预算保留给最终交付：不再开放工具，明确要求基于已回查结果收束；不增加隐藏调用或轮数。
      const lastRound = round === maxRounds - 1
      const finalNotice = '\n\n【最后一轮 · 工具已关闭】这是最后一次模型调用，只读工具查询已收束。禁止再请求工具或输出任何工具调用、XML、函数标签或额外说明；立即基于此前对话已真实返回的原文和工具结果交付最终回答。若任务要求 JSON，现在只输出一个合法 JSON 对象，不能再使用工具或输出伪工具调用；证据不足就如实写入 uncertainties 或空 impacts，绝不能编造原文、关系或 ID。'
      const finalMessages = lastRound ? [...messages, LlmClient.userMessage('工具调用配额已经结束。现在只输出最终结果/合法 JSON 本身，不再请求工具；没有核实到的信息直接说明或列入 uncertainties。')] : [...messages]
      const comp = await this.call({ ...input, deliveryBinding, messages: finalMessages, tools: lastRound ? [] : schemas, ...(lastRound ? { system: String(input.system || '') + finalNotice } : {}) })
      runId = comp.runId; add(comp.usage); calls++
      messages.push(LlmClient.assistantMessage({ provider: comp.provider || 'unknown', model: comp.model || 'unknown' }, comp.text || '', comp.toolCalls || []))
      if (!comp.toolCalls?.length) { this.finishRun(runId, 'done', comp.usage); return { ...comp, text: comp.text || '', toolTrace: trace, messages, usage: totalUsage, runId, provider: comp.provider, model: comp.model, calls } }
      if (round === maxRounds - 1) { this.finishRun(runId, 'partial', comp.usage, '工具轮次上限'); return { ...comp, text: comp.text || '', toolTrace: trace, messages, usage: totalUsage, runId, provider: comp.provider, model: comp.model, exhausted: true, calls } }
      for (const tc of comp.toolCalls) {
        const tool = tools.find(t => t.name === tc.name); let result: any; let isError = false
        try { if (!tool) throw new Error('当前角色未提供该只读工具：' + tc.name); const args = tc.arguments ? JSON.parse(tc.arguments) : {}; result = await tool.handler(args) } catch (e: any) { isError = true; result = { ok: false, error: String(e?.message || e) } }
        const tcid = newId('tc'); const text = typeof result === 'string' ? result : JSON.stringify(result)
        this.store.run('INSERT INTO tool_calls(id,run_id,llm_call_id,conversation_id,work_id,seq,name,args_json,result_json,is_error,read_only,created_at,finished_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', tcid, runId, comp.callId, input.conversationId ?? null, input.workId, (this.store.one('SELECT COALESCE(MAX(seq),0) AS n FROM tool_calls WHERE run_id=?', runId) as any).n + 1, tc.name, tc.arguments || '{}', text.slice(0, 200000), isError ? 1 : 0, 1, nowIso(), nowIso())
        trace.push({ name: tc.name, args: safeJson(tc.arguments, {}), isError, resultPreview: text.slice(0, 600) })
        messages.push(LlmClient.toolResultMessage(tc.id, text.slice(0, 30000), isError))
      }
      // 每轮只读工具调用各自收束其审计 run，记录本轮用量；调用方另记累计总用量，不把总数重复写进最后一轮。
      this.finishRun(comp.runId, 'done', comp.usage)
    }
    return { text: '', usage: totalUsage, toolTrace: trace, runId, messages, exhausted: true, calls }
  }
  private finishRun(runId: string, status: string, tokens: any, error?: string) { this.store.run("UPDATE runs SET status=?, phase='done', finished_at=?, tokens_json=?, error=? WHERE id=?", status, nowIso(), JSON.stringify(tokens || {}), error || null, runId) }
}
