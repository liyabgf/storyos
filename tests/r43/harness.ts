import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { FakeLlm, waitUntil, candidateFake } from '../helpers/fake-llm.ts'

export interface ReviewRequest {
  action: string
  envelope: any
  authorText: string
  recentContext?: Array<{ role: string; content: string }>
  reason?: string
  runId?: string
}
export type ReviewPolicy = (req: ReviewRequest) => any

/** Offline semantic-review stand-in. The main model transcript stays scripted; only the independent review channel is policy-driven. */
export class ReviewingFakeLlm extends FakeLlm {
  reviews: ReviewRequest[] = []
  constructor(public queue: any[], public policy: ReviewPolicy) { super((input: any, idx: number) => { const v = this.queue.shift(); return typeof v === 'function' ? v(input, idx) : (v ?? '结束。') }) }
  async reviewIntent(req: ReviewRequest) {
    this.reviews.push(req)
    const raw = this.policy(req)
    return typeof raw === 'string' ? { decision: 'deny', action: req.action, reason: raw } : raw
  }
}

export function makeHarness(opts: { policy?: ReviewPolicy; queue?: any[]; withAgent?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r431-test-'))
  const store = new StoryStore({ dataDir: dir })
  const works = new WorkService(store)
  const world = new WorldService(works)
  const library = new LibraryService(works)
  const svc = { works, world, library }
  const queue = opts.queue || []
  const policy: ReviewPolicy = opts.policy || (() => ({ decision: 'allow', action: 'any', reason: 'test policy allows' }))
  const llm = new ReviewingFakeLlm(queue, policy)
  const explore = new ExploreService(svc, candidateFake() as any, {})
  const agent = new AgentService(svc, llm as any, explore, { maxChatToolRounds: 4 })
  return { dir, store, works, world, library, svc, llm, explore, agent, queue, close: () => { try { explore.cancelAll() } catch {}; try { store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) } }
}

export function scriptedTool(name: string, args: any, id = 'test_call') {
  return { toolCalls: [{ name: 'storyos_' + name, arguments: JSON.stringify(args), id }] }
}

export async function send(agent: AgentService, input: any, queue: any[]) {
  const previous = (agent as any).llm.queue as any[]
  // Queue is consumed by the reviewing fake; arrange the next main-model calls at its front.
  previous.unshift(...queue)
  const sent = agent.sendChat(input)
  await waitUntil(() => !['running', 'queued'].includes(agent.getRun(sent.runId).status), 12000)
  return { ...sent, run: agent.getRun(sent.runId) }
}

export function firstPara(works: WorkService, workId: string) { return works.getSnapshot(workId).chapters[0].paragraphs[0] }
