export interface FakeCall { input: any; purpose: string }
export class FakeLlm {
  calls: FakeCall[] = []
  route = { provider: 'fake-synthetic', model: 'fake-logic-model', reasoningEffort: 'low' }
  constructor(public handler: (input: any, index: number, self: FakeLlm) => any) {}
  resolveRoute() { return this.route }
  hasRuntime() { return true }
  async complete(input: any) {
    this.calls.push({ input, purpose: input.purpose })
    const out = await this.handler(input, this.calls.length - 1, this)
    if (out && out.hang) return new Promise((_, reject) => { const onAbort = () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })); if (input.signal?.aborted) onAbort(); else input.signal?.addEventListener('abort', onAbort, { once: true }) })
    if (out && out.error) throw Object.assign(new Error(out.error.message || 'fake error'), { code: out.error.code || 'LLM_ERROR' })
    const r = typeof out === 'string' ? { text: out } : (out || {})
    return { text: r.text ?? '', reasoning: '', toolCalls: r.toolCalls || [], finishKind: r.toolCalls?.length ? 'tool-calls' : 'stop', finishReason: { kind: 'stop' }, usage: r.usage || { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, blocks: [], status: 'done' }
  }
}
export function candidateFake(opts: { onCall?: (input: any, idx: number) => any; finalFor?: (idx: number, draftText: string) => any } = {}) {
  return new FakeLlm((input: any, idx: number) => {
    const custom = opts.onCall?.(input, idx); if (custom !== undefined) return custom
    const purpose = String(input.purpose || '')
    const all = (input.messages || []).map((m: any) => (m.content || []).map((b: any) => b.text || '').join('\n')).join('\n')
    const seat = /候选席位 (\d+)\/(\d+)/.exec(all); const n = seat ? Number(seat[1]) : 1
    // R47 默认路径：自主写稿直接交付整稿；整章由独立核查读取实际成稿后给出通过回执。旧阶段脚本仅保留给明确的历史记录测试。
    if (purpose === 'storyos_candidate_agent') {
      const targets = [...all.matchAll(/TARGET (p_[a-z0-9]+)（版本/g)].map(m => m[1])
      let paragraphs: any[]
      if (targets.length) paragraphs = targets.map((id) => ({ targetId: id, text: '第' + n + '版定稿第一句。第二句更凝练。' }))
      else paragraphs = [{ targetId: null, text: '第' + n + '版定稿新增第一段。' }, { targetId: null, text: '新增第二段。' }]
      return JSON.stringify({ paragraphs, note: '第' + n + '版独立输出', keepReason: '' })
    }
    if (purpose === 'storyos_candidate_verification') {
      const actual = all.includes('【待核查的实际成稿全文】') ? all.slice(all.indexOf('【待核查的实际成稿全文】')) : all
      const quote = actual.includes('。') ? '。' : (Array.from(actual.replace(/\s+/g, ''))[0] || '稿')
      return JSON.stringify({ verdict: 'pass', summary: '合成核查：本版实际成稿完整、单一，未越过作者边界；作者未要求额外实际取证。', quote, issues: [], evidence: { required: false, requirements: [] } })
    }
    if (purpose.endsWith('candidate_gather')) return '第' + n + '版构思提纲：用短句，保留站台意象，独立取舍。'
    const targets = [...all.matchAll(/TARGET (p_[a-z0-9]+)（版本/g)].map(m => m[1])
    if (purpose.endsWith('candidate_draft') || purpose.endsWith('candidate_revise')) {
      const isFinal = purpose.endsWith('candidate_revise')
      let paragraphs: any[]
      if (targets.length) paragraphs = targets.map((id, i) => ({ targetId: id, text: '第' + n + '版' + (isFinal ? '定稿' : '草稿') + '第一句。第二句' + (isFinal ? '更凝练。' : '较平实。') }))
      else paragraphs = [{ targetId: null, text: '第' + n + '版' + (isFinal ? '定稿' : '草稿') + '新增第一段。' }, { targetId: null, text: '新增第二段。' }]
      return JSON.stringify({ paragraphs, note: '第' + n + '版独立输出', keepReason: '' })
    }
    if (purpose.endsWith('candidate_reread')) return JSON.stringify({ verdict: 'revise', issues: [{ problem: '第二句可更凝练', evidence: '第二句较平实。' }], keepReason: '' })
    return '默认回复'
  })
}
export async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 8000, intervalMs = 20): Promise<void> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, intervalMs)) }
  throw new Error('WAIT_TIMEOUT')
}
