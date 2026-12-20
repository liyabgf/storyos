import { StoryStore } from '../domain/store.ts'
import { WorkService } from '../domain/work-service.ts'
import { WorldService } from '../domain/world-service.ts'
import { LibraryService } from '../domain/library-service.ts'
import { LlmClient } from './llm-client.ts'
import { ExploreService } from './explore-service.ts'
import { AgentService } from './agent-service.ts'
import { StoryAPI } from './api.ts'
import { AssistantExtras } from './assistant-extras.ts'
import { ProposalService } from '../domain/proposal-service.ts'
import { StoryR431Service } from '../domain/r431.ts'
import { SandboxComputeService } from '../standalone/compute.ts'
import { DialogueMaterialsService } from './dialogue-materials.ts'
import { resolveDeliveryReceiver } from './receiver-identity.ts'
import { GraphViewService } from './graph-views.ts'

export interface StoryOSServicesOptions {
  dataDir: string
  config?: any
  /** 已构建的模型接入层；独立服务会传入，旧插件沿用宿主 ctx。 */
  llm?: any
  /** 仅旧插件传入；独立服务不持有宿主对象。 */
  host?: any
  version?: string
  compute?: any
}

/**
 * 服务构造与 HTTP 注册彻底分开：旧插件只负责注册返回的 handler，独立应用在自管回环服务中使用同一份作品、世界、资料与智能体实现。
 * 这里不读取宿主设置、不注册全局路由，也不打开任何旧默认数据目录。
 */
export function createStoryOSServices(options: StoryOSServicesOptions) {
  const { dataDir, config = {}, host = null } = options
  const store = new StoryStore({ dataDir })
  const works = new WorkService(store)
  const world = new WorldService(works)
  const library = new LibraryService(works)
  const graphViews = new GraphViewService(store, works, world)
  const svc = { works, world, library, graphViews }
  const llm = options.llm ?? new LlmClient(host, config)
  const explore = new ExploreService(svc, llm, config)
  const dialogueMaterials = new DialogueMaterialsService(store, config.dialogueMaterials || {})
  // R48：附件授权绑定的实际接收方只能来自当前运行中的模型客户端，不接受网页/旧历史自报。
  dialogueMaterials.receiverResolver = () => resolveDeliveryReceiver(llm)
  // 启动时即核对：重启后配置里的服务地址或凭据若已变化（例如环境兼容配置），未消费的待发授权先暂停，换回也不自动恢复。
  try { dialogueMaterials.reconcileRecipient(dialogueMaterials.receiverResolver()) } catch {}
  ;(svc as any).dialogueMaterials = dialogueMaterials
  ;(explore as any).dialogueMaterials = dialogueMaterials
  const effectiveConfig = { ...config, ...(options.version ? { appVersion: options.version } : {}) }
  const agent = new AgentService(svc, llm, explore, effectiveConfig)
  ;(agent as any).dialogueMaterials = dialogueMaterials
  const extras = new AssistantExtras(svc, llm, explore, agent, config)
  agent.extras = extras
  const r43 = new StoryR431Service(svc, explore, llm, config)
  agent.r43 = r43
  const bootInfo: any = agent.reconcileInterrupted()
  try { bootInfo.mandates = r43.mandates.reconcileAfterRestart() } catch {}
  // 启动时不静默清掉待同步：作者重开就看到原文已保存、索引待同步，可手动重试或在下一次写入后处理。
  try { bootInfo.pendingSyncPending = (store.one("SELECT COUNT(*) AS n FROM pending_sync WHERE status IN ('pending','failed')") as any)?.n || 0 } catch {}
  const autoSync = config.autoSync !== false && process.env.STORYOS_AUTO_SYNC !== '0'
  const compute = options.compute ?? (config.r45Compute === true ? new SandboxComputeService({ store, works }) : null)
  ;(agent as any).compute = compute
  const proposals = new ProposalService(works, world)
  const api = new StoryAPI({ works, world, library, graphViews, explore, agent, llm, proposals, compute, config: { ...effectiveConfig, autoSync }, version: options.version || '0.1.0', bootInfo, r43, dialogueMaterials } as any)
  api.setExtras(extras)
  extras.attach(api)
  let disposed = false
  const cleanup = () => {
    if (disposed) return; disposed = true
    try { extras.dispose() } catch {}
    try { for (const rid of agent.cancelAllRuns()) { void rid } } catch {}
    try { for (const cid of explore.cancelAll()) { void cid } } catch {}
    try { store.close() } catch {}
  }
  const handler = (req: any, res: any) => {
    void api.handle(req, res).catch((e: any) => {
      try {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: String(e?.message || e).slice(0, 500) } }))
        } else res.destroy()
      } catch {}
    })
  }
  return { store, svc, works, world, library, graphViews, llm, explore, agent, extras, r43, proposals, compute, dialogueMaterials, api, bootInfo, handler, cleanup, get disposed() { return disposed } }
}
