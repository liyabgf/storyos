import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createStoryOSServices } from './runtime.ts'

export const name = 'storyos'
export const inject = ['webServer', 'llm']

export interface StoryOSPluginConfig {
  dataDir?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  maxDraftVersions?: number
  maxConcurrentCandidates?: number
  /** 旧固定阶段兼容诊断用；常规候选默认由模型自主执行，不使用阶段轮次表。 */
  maxToolRoundsPerPhase?: number
  maxModelCallsPerCandidate?: number
  /** 单个候选整次自主工作的只读/私有工作台工具调用总保护，不规定各创作步骤的轮次。 */
  maxToolCallsPerCandidate?: number
  /** 交付未通过核对时，同版可自动整理的次数（默认1）；不改其他版本，不重新生成整批。 */
  maxDeliveryRepairs?: number
  maxChatToolRounds?: number
  maxHistoryMessages?: number
  maxCandidateInContext?: number
  candidateCallTimeoutMs?: number
  reviewTimeoutMs?: number
  autoSync?: boolean
}

export function resolveDataDir(config: StoryOSPluginConfig = {}, env: NodeJS.ProcessEnv = process.env): string {
  const chosen = (config.dataDir || '').trim() || (env.STORYOS_DATA_DIR || '').trim()
  if (chosen) return resolve(chosen)
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'StoryOS')
  if (process.platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'StoryOS')
  return join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'storyos')
}

/** 旧 R44 DSH 插件的薄适配层：只把共享运行时的 handler 注册为具名 HTTP 路由，并在宿主卸载时清理。独立版入口不经过本文件。 */
export function apply(ctx: any, config: StoryOSPluginConfig = {}): void {
  const dataDir = resolveDataDir(config)
  const runtime = createStoryOSServices({ dataDir, config, host: ctx })
  const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: '/storyos/api', handler: runtime.handler })
  const cleanup = () => {
    if (runtime.disposed) return
    try { disposeRoute() } catch {}
    runtime.cleanup()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
  else ctx.on?.('dispose', cleanup)
  try { ctx.logger?.info?.('[StoryOS] ready: format=' + runtime.store.schemaVersion + ' dataDir=' + dataDir) } catch {}
}

export default { name, inject, apply }
