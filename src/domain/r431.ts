import { PresenceService, MandateService } from './r431-presence-mandates.ts'
import { StoryChangeService } from './r431-story-change.ts'
import { OpenWorldService } from './r431-open-world.ts'
import { LearningService } from './r431-learning.ts'
import { AssetBundleService } from './r431-assets.ts'
import { TrialService } from './r44-trials.ts'

/** R43.1 产品服务组合：共享同一作品存储/事务与宿主模型流，作为插件唯一业务入口的领域扩展。 */
export class StoryR431Service {
  readonly presence: PresenceService
  readonly mandates: MandateService
  readonly changes: StoryChangeService
  readonly openWorld: OpenWorldService
  readonly learning: LearningService
  readonly assets: AssetBundleService
  readonly trials: TrialService
  constructor(readonly svc: any, readonly explore: any, readonly llm: any, readonly config: any = {}) {
    this.presence = new PresenceService(svc.works.store, svc.works)
    this.mandates = new MandateService(svc.works.store, svc.works, svc.world, explore)
    this.changes = new StoryChangeService(svc, llm, config)
    this.openWorld = new OpenWorldService(svc)
    this.learning = new LearningService(svc, llm, config)
    this.trials = new TrialService(svc, this.changes)
    // 候选可按需读取作者明确指定的当前临时版本净变化；不自动把任何试改送进正式写作。
    try { if (typeof explore?.setTrialContextProvider === 'function') explore.setTrialContextProvider((workId: string, trialId: string) => this.trials.contextForTask(workId, trialId)) } catch {}
    this.assets = new AssetBundleService({ ...svc, openWorld: this.openWorld, learning: this.learning })
    if (explore) {
      explore.knowledgeToolsEnabled = true
      const guard = (input: any) => this.mandates.assertModelCallAllowed(input?.batchId, input?.purpose, input?.candidateId ?? null)
      explore.beforeModelCall = guard; this.changes.caller.budgetGuard = guard
    }
  }
  reconcileAfterRestart() { const afterExplore = this.explore?.reconcileInterrupted?.() || null; return { explore: afterExplore, mandates: this.mandates.reconcileAfterRestart() } }
}
