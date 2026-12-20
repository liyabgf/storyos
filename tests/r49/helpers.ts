import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStoryOSServices } from '../../src/host/runtime.ts'
import { resolveDeliveryReceiver, type DeliveryReceiver } from '../../src/host/receiver-identity.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

export const RECEIVER_A = 'rcpt_r49_synthetic_A'
export const RECEIVER_B = 'rcpt_r49_synthetic_B'
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export class R49Llm extends FakeLlm {
  receiver: DeliveryReceiver = { id: RECEIVER_A, confirmed: true, basis: 'r49-synthetic-receiver-a' }
  receiverLog: { receiverId: string | null; receiverConfirmed: boolean; request: any; purpose: string }[] = []
  chatQueue: any[] = []
  candidateTexts: string[] = []
  reviewText = JSON.stringify({ opinions: [] })
  changeText = ''
  defaultReview = JSON.stringify({ opinions: [{ stance: 'support', quotedSentence: '独有标记候选正文', reason: '合成审读意见', risk: '', alternative: '', suggestion: '' }] })
  constructor(handler?: any) { super(handler || ((input: any, _idx: number, self: any) => self.routeFake(input))) }
  deliveryReceiverIdentity(): DeliveryReceiver { return this.receiver }
  status() { return { state: 'configured', configured: true, provider: this.route.provider, model: this.route.model, maxOutputTokens: 4096, toolsVerified: 'passed' } }
  setReceiver(id: string | null, confirmed = true) { this.receiver = confirmed && id ? { id, confirmed: true, basis: 'r49-synthetic-switch' } : { id: null, confirmed: false, basis: 'r49-synthetic-unconfirmed' } }
  async complete(input: any): Promise<any> {
    const snapshot = { purpose: String(input.purpose || ''), system: String(input.system || ''), messages: JSON.parse(JSON.stringify(input.messages || [])), tools: JSON.parse(JSON.stringify(input.tools || [])), maxTokens: input.maxTokens ?? null, route: input.route ? { provider: input.route.provider ?? null, model: input.route.model ?? null } : null }
    this.receiverLog.push({ receiverId: this.receiver.id, receiverConfirmed: this.receiver.confirmed, request: snapshot, purpose: snapshot.purpose })
    return super.complete(input)
  }
  routeFake(input: any): any {
    const purpose = String(input.purpose || '')
    if (purpose === 'storyos_chat') return this.chatQueue.shift() ?? { text: '受控普通回复。' }
    if (purpose === 'storyos_chat_tool_round') return this.chatQueue.shift() ?? { text: '受控工具后的普通回复。' }
    if (purpose === 'storyos_candidate_agent') {
      const text = this.candidateTexts.shift() ?? '候选默认正文。'
      return JSON.stringify({ paragraphs: [{ targetId: null, text }], note: '合成候选', keepReason: '' })
    }
    if (purpose === 'storyos_candidate_verification') return JSON.stringify({ verdict: 'pass', summary: '合成核查通过', quote: '。', issues: [], evidence: { required: false, requirements: [] } })
    if (purpose === 'storyos_review') return this.reviewText || this.defaultReview
    if (purpose.includes('candidate_changes') || purpose.includes('change-reader') || purpose.includes('formal_changes') || purpose.includes('chapter_read')) return this.changeText || JSON.stringify({ summary: '合成章后阅读未设置', changes: [] })
    if (purpose.startsWith('storyos_chat') || purpose === 'storyos_chat') return this.chatQueue.shift() ?? { text: '受控普通回复。' }
    return { text: '受控回复。' }
  }
}
export function blob(entry: any): string { return JSON.stringify(entry.request) }
export function toolNames(entry: any): string[] { return (entry.request.tools || []).map((t: any) => String(t?.name || t?.function?.name || '')) }
export function chatRequests(llm: R49Llm) { return llm.receiverLog.filter(x => x.purpose === 'storyos_chat' || x.purpose === 'storyos_chat_tool_round') }
export function fresh(prefix = 'storyos-r49-test-'): string { return mkdtempSync(join(tmpdir(), prefix)) }
export function scrub(dir: string) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
export async function waitFor(pred: () => boolean | Promise<boolean>, timeout = 8000, label = 'condition'): Promise<void> { const end = Date.now() + timeout; while (Date.now() < end) { if (await pred()) return; await sleep(15) } throw new Error('WAIT_TIMEOUT ' + label) }
export async function waitRun(agent: any, runId: string, timeout = 10000): Promise<any> { let last: any = null; await waitFor(() => { last = agent.getRun(runId); return !!last && !['queued', 'running'].includes(last.status) }, timeout, 'run ' + runId); return last }
export function makeRuntime(dir: string, llm: any, config: any = {}, version = 'r49-boundary-test'): any { return createStoryOSServices({ dataDir: dir, llm, version, config: { r45Standalone: true, autoSync: false, deliveryVerification: false, ...config } }) }
export function makeWorkConv(rt: any, title = '合成 R49 边界作品'): { wid: string; conv: string; paragraphId: string } { const w = rt.works.createWork({ title }); const conv = rt.agent.createConversation({ workId: w.workId, title: 'R49 边界测试会话' }).id; return { wid: w.workId, conv, paragraphId: w.paragraphId } }
export async function addText(rt: any, conv: string, wid: string | null, filename: string, text: string): Promise<any> { const r = rt.dialogueMaterials.addAttachment({ conversationId: conv, workId: wid, filename, bytes: Buffer.from(text, 'utf8'), mime: 'text/plain' }); if (!r.ok) throw new Error('addAttachment failed ' + JSON.stringify(r)); return r.attachment }
export async function sendChat(rt: any, body: any, timeout = 12000): Promise<{ sent: any; run: any }> { const sent = rt.agent.sendChat(body); const run = await waitRun(rt.agent, sent.runId, timeout); return { sent, run } }
export function toolCalls(run: any, name?: string): any[] { return (run.toolCalls || []).filter((t: any) => !name || t.name === name) }
export function lastChatRequest(llm: R49Llm): any { const list = chatRequests(llm); return list[list.length - 1] }
export function assertAbsent(text: string, forbidden: string[], label: string) { for (const token of forbidden) { if (token && text.includes(token)) throw new Error(label + ' 不应出现受限内容：' + token) } }
export function assertPresent(text: string, required: string[], label: string) { for (const token of required) { if (token && !text.includes(token)) throw new Error(label + ' 应包含：' + token) } }
export { resolveDeliveryReceiver }
