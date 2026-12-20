import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { StoryR431Service } from '../../src/domain/r431.ts'
import { AgentService } from '../../src/host/agent-service.ts'
import { FakeLlm, candidateFake } from '../helpers/fake-llm.ts'
import { ReviewingFakeLlm, type ReviewPolicy } from './harness.ts'

export function makeR43Harness(opts: { queue?: any[]; mainQueue?: any[]; policy?: ReviewPolicy; postRead?: boolean; exploreLlm?: any; config?: any } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r431-domain-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const svc = { works, world, library }
  const queue = opts.queue || []
  const llm = new FakeLlm((input: any) => { const v = queue.shift(); return typeof v === 'function' ? v(input) : (v ?? { text: '默认回复。' }) })
  const exploreLlm = opts.exploreLlm || candidateFake()
  // R47：独立产品已退出旧四阶段。回归默认走与交付应用相同的自主候选执行器；旧阶段 purpose 仅作为历史记录夹具存在。
  const exploreConfig = { ...(opts.config || {}) }
  const explore = new ExploreService(svc as any, exploreLlm as any, exploreConfig)
  const r43 = new StoryR431Service(svc, explore, llm, { postReadEnabled: opts.postRead === true, ...(opts.config || {}) })
  const mainLlm = new ReviewingFakeLlm(opts.mainQueue || [], opts.policy || (({ action }: any) => ({ decision: 'allow', action: action === 'any' ? undefined : action, reason: '测试允许' }) as any))
  const agent = new AgentService(svc as any, mainLlm as any, explore, { maxChatToolRounds: 6, ...(opts.config || {}) }); agent.r43 = r43
  return { dir, store, works, world, library, svc, llm, mainLlm, explore, r43, agent, queue, close: () => { try { explore.cancelAll() } catch {}; try { store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) } }
}
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000) { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (await predicate()) return; await new Promise(r => setTimeout(r, 15)) } throw new Error('WAIT_TIMEOUT') }
