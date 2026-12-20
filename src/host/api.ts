import type { IncomingMessage, ServerResponse } from 'node:http'
import { WorkService, StoryError, camelRow } from '../domain/work-service.ts'
import type { WorldService } from '../domain/world-service.ts'
import type { LibraryService } from '../domain/library-service.ts'
import { StorageError, FORMAT_VERSION } from '../domain/store.ts'
import { TextError, safeJson } from '../domain/text.ts'
import { ProposalService } from '../domain/proposal-service.ts'
import type { ExploreService } from './explore-service.ts'
import type { AgentService } from './agent-service.ts'
import type { LlmClient } from './llm-client.ts'
import { inspectBackup, restoreBackupStagedReviewed } from '../domain/backup.ts'
import { resolveDeliveryReceiver } from './receiver-identity.ts'
import { GraphViewService } from './graph-views.ts'

type Handler = (input: { params: Record<string, string>; query: URLSearchParams; body: any; req: IncomingMessage; res: ServerResponse }) => any

export class StoryAPI {
  private routes: { method: string; parts: string[]; handler: Handler }[] = []
  private extras: any = null
  constructor(private readonly d: { works: WorkService; world: WorldService; library: LibraryService; explore: ExploreService; agent: AgentService; llm: LlmClient; config: any; version: string; bootInfo: any; proposals?: ProposalService; r43?: any; compute?: any }) {
    this.define()
  }
  setExtras(extras: any): void { this.extras = extras; try { this.d.agent.extras = extras } catch {}; if (extras?.define) extras.define(this) }
  private add(method: string, pattern: string, handler: Handler): void { this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler }) }
  private get(p: string, h: Handler) { this.add('GET', p, h) }
  private post(p: string, h: Handler) { this.add('POST', p, h) }
  private patch(p: string, h: Handler) { this.add('PATCH', p, h) }
  private del(p: string, h: Handler) { this.add('DELETE', p, h) }

  private define(): void {
    const { works, world, library, explore, agent, llm, config } = this.d
    const syncMaterialReceiver = () => { try { const dm: any = (this.d as any).dialogueMaterials; if (dm && typeof dm.reconcileRecipient === 'function') dm.reconcileRecipient(resolveDeliveryReceiver(llm)) } catch {} }
    const proposals = this.d.proposals || new ProposalService(works, world)
    const W = '/works/:id'
    this.get('/health', () => { let route: any = null; try { route = llm.resolveRoute() } catch { route = null }; try { syncMaterialReceiver() } catch {}; const dmHealth: any = (this.d as any).dialogueMaterials; const rec = resolveDeliveryReceiver(llm); const recGeneration = dmHealth && typeof dmHealth.receiverGeneration === 'function' ? Math.max(1, Number(dmHealth.receiverGeneration()) || 1) : 1; return { ok: true, name: 'StoryOS', version: this.d.version, formatVersion: FORMAT_VERSION, standalone: config.standalone === true, instanceId: config.instanceId || null, pid: typeof config.pid === 'number' ? config.pid : null, dataDir: config.dataDir || null, modelRuntime: llm.hasRuntime(), modelStatus: typeof llm.status === 'function' ? llm.status() : { state: llm.hasRuntime() ? 'unknown' : 'unconfigured' }, route: route ? { provider: route.provider, model: route.model } : null, deliveryReceiver: { id: rec.id, confirmed: rec.confirmed === true && !!rec.id, basis: rec.basis }, receiverGeneration: recGeneration, bootInfo: this.d.bootInfo, capabilities: { carriedExcerpts: true, authorNote: true, environmentTool: 'storyos_read_environment', graphViews: true, independentVerification: false, autoPostRead: false } } })
    this.get('/works', () => ({ works: works.listWorks() }))
    this.get('/model/status', () => typeof (llm as any).status === 'function' ? (llm as any).status() : { state: llm.hasRuntime() ? 'configured' : 'unconfigured', configured: llm.hasRuntime(), legacyHost: true })
    const modelFail = (e: any, fallback: string): never => { const code = String(e?.code || fallback); const message = String(e?.message || '模型设置操作失败').replace(/Bearer\s+[^\s]+/gi, 'Bearer [已隐去凭据]'); throw new StoryError(code, message, code === 'MODEL_OFFLINE' || code === 'MODEL_KEYCHAIN_UNAVAILABLE' || code === 'CREDENTIAL_HELPER_UNAVAILABLE' ? 503 : code === 'MODEL_KEY_INPUT_CANCELLED' ? 409 : 400) }
    // 普通用户入口只接收非秘密设置；任何 apiKey/clearKey 字段即使被网页误传也明确剥离，不会写入配置。
    this.post('/model/config', ({ body }) => { if (typeof (llm as any).configure !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '只有独立 StoryOS 应用可在此配置独立模型服务', 400); try { const b = body || {}; const out = (llm as any).configure({ serviceName: b.serviceName, baseUrl: b.baseUrl, model: b.model, reasoningEffort: b.reasoningEffort, maxOutputTokens: b.maxOutputTokens, protocol: b.protocol, supportsImage: b.supportsImage }); syncMaterialReceiver(); return out } catch (e: any) { return modelFail(e, 'MODEL_CONFIG_INVALID') } })
    this.post('/model/key/input', ({ body }) => {
      if (typeof (llm as any).saveLocalKey !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '当前应用不支持本机密钥保存', 400)
      try { const out = (llm as any).saveLocalKey(body || {}); syncMaterialReceiver(); return out }
      catch (e: any) { return modelFail(e, 'MODEL_KEY_SAVE_FAILED') }
    })
    this.post('/model/key/remove', () => { if (typeof (llm as any).removeApiKey !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '只有独立 StoryOS 应用可移除本机凭据', 400); try { const out = (llm as any).removeApiKey(); syncMaterialReceiver(); return out } catch (e: any) { return modelFail(e, 'MODEL_KEY_REMOVE_FAILED') } })
    this.post('/model/models', async () => { if (typeof (llm as any).listModels !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '只有独立 StoryOS 应用可测试独立模型服务', 400); try { return await (llm as any).listModels() } catch (e: any) { return modelFail(e, 'MODEL_CONNECTION_TEST_FAILED') } })
    this.post('/model/test', async () => { if (typeof (llm as any).probeModel !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '只有独立 StoryOS 应用可测试所选模型', 400); try { return await (llm as any).probeModel() } catch (e: any) { return modelFail(e, 'MODEL_PROBE_FAILED') } })
    this.post('/model/clear', () => { if (typeof (llm as any).clear !== 'function') throw new StoryError('MODEL_CONFIG_UNSUPPORTED', '只有独立 StoryOS 应用可清除独立模型配置', 400); try { const out = (llm as any).clear(); syncMaterialReceiver(); return out } catch (e: any) { return modelFail(e, 'MODEL_CLEAR_FAILED') } })
    const compute = this.d.compute
    if (compute) {
      this.get('/compute/status', () => compute.status())
      this.post('/compute/run', async ({ body }) => await compute.run(body || {}))
      this.post('/compute/stop/:rid', ({ params }) => compute.stop(params.rid!))
      this.post('/compute/save', ({ body }) => { try { return compute.save(body || {}) } catch (e: any) { const msg = String(e?.message || e); const code = msg.includes(':') ? msg.split(':')[0] : 'COMPUTE_SAVE_FAILED'; throw new StoryError(code, msg.replace(/^[A-Z_]+:\s*/, ''), 409) } })
      this.get('/compute/tools', ({ query }) => ({ tools: compute.listTools(String(query.get('workId') || '')) }))
      this.post('/compute/tools/:tid/run', async ({ params, body }) => { try { return await compute.runSavedTool(String(body?.workId || ''), params.tid!, { input: body?.input, timeoutMs: body?.timeoutMs, memoryMb: body?.memoryMb, runId: body?.runId }) } catch (e: any) { const msg = String(e?.message || e); const code = msg.includes(':') ? msg.split(':')[0] : 'COMPUTE_REUSE_FAILED'; throw new StoryError(code, msg.replace(/^[A-Z_]+:\s*/, ''), 409) } })
      this.get('/compute/results', ({ query }) => ({ results: compute.listResults(String(query.get('workId') || '')) }))
    }
    // F：独立入口的整库备份验证与安全恢复（只读检查备份源；恢复到尚不存在的新目录，原件与其他库不覆盖）。
    this.post('/library/backup/inspect', ({ body }) => { try { return inspectBackup(String(body?.backupDir || '')) } catch (e: any) { throw new StoryError(e?.code || 'BACKUP_INSPECT_FAILED', String(e?.message || e), 409) } })
    this.post('/library/restore', ({ body }) => { try { return restoreBackupStagedReviewed(String(body?.backupDir || ''), String(body?.targetDir || ''), { ...(body?.compareWithCurrent === true && config.standalone ? { liveDataDir: config.dataDir } : {}) }) } catch (e: any) { throw new StoryError(e?.code || 'BACKUP_RESTORE_FAILED', String(e?.message || e), 409) } })
    this.get('/editor/state', () => works.getEditorState())
    this.post('/editor/state', ({ body }) => works.setEditorState(body || {}))
    this.post('/works', ({ body }) => works.createWork({ title: body.title, description: body.description, opId: body.opId }))
    this.get(W, ({ params }) => works.getSnapshot(params.id!))
    this.patch(W, ({ params, body }) => {
      let last: any = null
      if (body.title !== undefined) last = works.renameWork(params.id!, String(body.title), { opId: body.opId })
      if (body.description !== undefined) last = works.setWorkDescription(params.id!, String(body.description))
      if (!last) throw new StoryError('BAD_REQUEST', '没有可更新的字段', 400)
      return last
    })
    this.del(W, ({ params }) => works.deleteWork(params.id!))
    this.post(W + '/cursor', ({ params, body }) => { works.saveCursor(params.id!, body); return { saved: true } })
    this.get(W + '/search', ({ params, query }) => works.search(params.id!, query.get('q') ?? '', { limit: Number(query.get('limit')) || 50 }))
    this.post(W + '/replace/preview', ({ params, body }) => works.previewReplace(params.id!, String(body.query ?? ''), String(body.replacement ?? ''), { chapterId: body.chapterId || undefined, onlyParagraphIds: Array.isArray(body.paragraphIds) ? body.paragraphIds.map(String) : undefined }))
    this.post(W + '/replace', ({ params, body }) => works.replaceAllText(params.id!, String(body.query ?? ''), String(body.replacement ?? ''), { expectedVersions: body.expectedVersions || {}, onlyParagraphIds: Array.isArray(body.paragraphIds) ? body.paragraphIds.map(String) : undefined, chapterId: body.chapterId || undefined, opId: body.opId, actor: body.actor, summary: body.summary }))
    this.post(W + '/pending-sync', ({ params, body }) => works.processPendingSync(params.id!, body.pendingId || undefined))
    this.get(W + '/revisions', ({ params }) => ({ revisions: works.listRevisions(params.id!) }))
    this.post(W + '/restore', ({ params, body }) => works.restoreRevision(params.id!, String(body.revisionId || ''), { opId: body.opId }))
    this.post(W + '/three-way', ({ body }) => works.threeWay(String(body.base ?? ''), String(body.current ?? ''), String(body.candidate ?? '')))
    this.get(W + '/export', ({ params, query }) => {
      const fmt = query.get('format') || 'original'
      if (fmt === 'json') return works.exportOpenFormat(params.id!)
      const out = works.exportWork(params.id!, { format: fmt as any })
      return { filename: out.filename, format: out.format, encoding: out.encoding, manifest: out.manifest, base64: Buffer.from(out.bytes).toString('base64'), bytes: out.bytes.length }
    })
    this.post(W + '/backup', ({ params, body }) => works.backupTo(String(body.targetDir || '')))
    this.get(W + '/audits', ({ params, query }) => ({ runs: agent.listRunAudits(params.id!, Number(query.get('limit')) || 30) }))
    // 导入
    this.post('/import/preview', ({ body }) => { if (typeof body.base64 !== 'string') throw new StoryError('BAD_REQUEST', '缺少文件内容 base64', 400); return works.previewImport(Buffer.from(body.base64, 'base64'), String(body.filename || '导入.txt'), body.format) })
    this.post('/import/commit', ({ body }) => { if (typeof body.base64 !== 'string') throw new StoryError('BAD_REQUEST', '缺少文件内容 base64', 400); return works.importWork({ filename: String(body.filename || '导入.txt'), bytes: Buffer.from(body.base64, 'base64'), format: body.format, title: body.title, chapters: body.chapters, opId: body.opId }) })
    // 章节与段落
    this.post(W + '/chapters', ({ params, body }) => works.createChapter(params.id!, body))
    this.patch(W + '/chapters/:cid', ({ params, body }) => {
      let r: any = null
      if (body.title !== undefined) r = works.renameChapter(params.id!, params.cid!, String(body.title), { opId: body.opId })
      if (body.volume !== undefined || body.locked !== undefined) r = { ...(r || {}), ...works.updateChapter(params.id!, params.cid!, { volume: body.volume, locked: body.locked }, { opId: body.opId }) }
      return r
    })
    this.del(W + '/chapters/:cid', ({ params }) => works.deleteChapter(params.id!, params.cid!))
    this.post(W + '/chapters/:cid/move', ({ params, body }) => works.moveChapter(params.id!, params.cid!, Number(body.toIndex), { opId: body.opId }))
    this.post(W + '/chapters/:cid/split', ({ params, body }) => works.splitChapter(params.id!, params.cid!, Number(body.paragraphIndex), body.newTitle, { opId: body.opId }))
    this.post(W + '/chapters/:cid/merge', ({ params, body }) => works.mergeChapters(params.id!, params.cid!, String(body.targetChapterId || ''), { opId: body.opId }))
    this.post(W + '/chapters/:cid/paragraphs', ({ params, body }) => works.addParagraph(params.id!, params.cid!, body))
    this.patch(W + '/paragraphs/:pid', ({ params, body }) => { const saved = works.saveParagraph(params.id!, params.pid!, String(body.text ?? ''), { expectedVersion: body.expectedVersion, cursorOffset: body.cursorOffset, opId: body.opId }); let authorPresence: any = null; if (r43 && saved?.opId) { try { authorPresence = r43.mandates.noteAuthorSaved(params.id!, params.pid!, saved, '作者在正常界面亲手改稿'); saved.authorPresence = authorPresence } catch {} /* R47：普通保存只做本地事实更新与依据失效，不再自动发起模型重核；需要时由作者显式请求合并复读。 */ } try { if (typeof saved?.text === 'string') works.deleteEditorDraftIfText(params.id!, params.pid!, saved.text) } catch {} return saved })
    this.get(W + '/drafts', ({ params }) => ({ drafts: works.listEditorDrafts(params.id!) }))
    this.post(W + '/drafts/:pid', ({ params, body }) => works.saveEditorDraft(params.id!, params.pid!, body || {}))
    this.del(W + '/drafts/:pid', ({ params }) => { works.deleteEditorDraft(params.id!, params.pid!); return { deleted: true } })
    this.del(W + '/paragraphs/:pid', ({ params }) => works.deleteParagraph(params.id!, params.pid!))
    this.post(W + '/paragraphs/:pid/lock', ({ params, body }) => works.setParagraphLock(params.id!, params.pid!, body.locked !== false))
    this.post(W + '/operations/:opId/undo', ({ params, body }) => works.undoOperation(params.opId!, { id: body.opId }))
    this.post(W + '/operations/:opId/redo', ({ params, body }) => works.redoOperation(params.opId!, { id: body.opId }))
    this.post(W + '/groups/:groupId/undo', ({ params, body }) => works.undoGroup(params.id!, params.groupId!, { id: body.opId, actor: body.actor, source: body.source }))
    // 世界
    const graphViews = new GraphViewService(works.store, works, world)
    this.get(W + '/graph', ({ params, query }) => { const g = world.getGraph(params.id!, query.get('view') || 'overview'); return { ...g, layoutViews: graphViews.list(params.id!, { view: g.view, limit: 8 }) } })
    this.post(W + '/entities', ({ params, body }) => world.createEntity(params.id!, body))
    this.patch(W + '/entities/:eid', ({ params, body }) => world.updateEntity(params.id!, params.eid!, body))
    this.post(W + '/entities/:eid/rename', ({ params, body }) => world.renameEntity(params.id!, params.eid!, String(body.name || ''), { opId: body.opId }))
    this.del(W + '/entities/:eid', ({ params }) => world.deleteEntity(params.id!, params.eid!))
    this.get(W + '/relations', ({ params }) => ({ relations: world.listRelations(params.id!) }))
    this.post(W + '/relations', ({ params, body }) => world.createRelation(params.id!, body))
    this.patch(W + '/relations/:rid', ({ params, body }) => world.updateRelation(params.id!, params.rid!, body))
    this.del(W + '/relations/:rid', ({ params }) => world.deleteRelation(params.id!, params.rid!))
    this.post(W + '/relations/reorder', ({ params, body }) => world.reorderRelations(params.id!, body.orderedIds || []))
    this.post(W + '/graph/position', ({ params, body }) => { world.setGraphPosition(params.id!, String(body.view || 'overview'), String(body.entityId), Number(body.x), Number(body.y)); return { saved: true } })
    this.get(W + '/graph/views', ({ params, query }) => ({ views: graphViews.list(params.id!, { view: query.get('view') || undefined, status: query.get('status') || undefined, limit: Number(query.get('limit')) || 20 }) }))
    this.post(W + '/graph/views/:vid/apply', ({ params, body }) => graphViews.apply(params.id!, params.vid!, { positions: Array.isArray(body?.positions) ? body.positions : undefined }))
    this.post(W + '/graph/views/:vid/cancel', ({ params }) => graphViews.cancel(params.id!, params.vid!))
    this.post(W + '/graph/views/undo', ({ params, body }) => graphViews.undo(params.id!, { view: body?.view ? String(body.view) : undefined }))
    this.post(W + '/graph/restore', ({ params, body }) => graphViews.restoreInitial(params.id!, body?.view ? String(body.view) : undefined))
    this.post(W + '/outline', ({ params, body }) => world.addOutlineNode(params.id!, body))
    this.patch(W + '/outline/:nid', ({ params, body }) => world.updateOutlineNode(params.id!, params.nid!, body))
    this.post(W + '/outline/:nid/move', ({ params, body }) => world.moveOutlineNode(params.id!, params.nid!, Number(body.toIndex), { opId: body.opId }))
    this.post(W + '/outline/:nid/split', ({ params, body }) => world.splitOutlineNode(params.id!, params.nid!, String(body.newTitle || '新节点'), body.content, { opId: body.opId }))
    this.post(W + '/outline/:nid/merge', ({ params, body }) => world.mergeOutlineNodes(params.id!, params.nid!, String(body.targetId || ''), { opId: body.opId }))
    this.post(W + '/outline/:nid/instantiate', ({ params }) => world.instantiateOutlineNode(params.id!, params.nid!))
    this.get(W + '/outline/deviations', ({ params }) => ({ deviations: world.outlineDeviations(params.id!) }))
    this.get(W + '/claims', ({ params, query }) => ({ claims: world.listClaims(params.id!, { channel: query.get('channel') || undefined, holderId: query.get('holderId') || undefined, entityId: query.get('entityId') || undefined, includeInactive: query.get('includeInactive') === '1', upToNarrativePos: query.get('upTo') ? Number(query.get('upTo')) : undefined }) }))
    this.post(W + '/claims', ({ params, body }) => world.createClaim(params.id!, body))
    this.post(W + '/claims/utterance', ({ params, body }) => world.recordUtterance(params.id!, body))
    this.post(W + '/claims/cognition', ({ params, body }) => world.recordCognition(params.id!, body))
    this.post(W + '/claims/:cid/retract', ({ params, body }) => world.retractClaim(params.id!, params.cid!, body.reason))
    this.post(W + '/claims/:cid/evidence', ({ params, body }) => world.addEvidence(params.id!, params.cid!, body))
    this.post(W + '/evidence/:eid/remove', ({ params, body }) => world.removeEvidence(params.id!, params.eid!, body.reason))
    this.get(W + '/characters/:eid/profile', ({ params, query }) => world.characterProfile(params.id!, params.eid!, query.get('asOf') ? Number(query.get('asOf')) : undefined))
    this.get(W + '/knowledge/:holderId', ({ params, query }) => ({ items: world.knowledgeAsOf(params.id!, params.holderId!, query.get('asOf') ? Number(query.get('asOf')) : undefined) }))
    this.get(W + '/impact', ({ params, query }) => world.impactOf(params.id!, String(query.get('entityId') || '')))
    this.get(W + '/ambiguities', ({ params }) => ({ ambiguities: world.listAmbiguities(params.id!) }))
    this.post(W + '/ambiguities', ({ params, body }) => world.raiseAmbiguityOnce(params.id!, String(body.key || ''), String(body.message || '')))
    this.post(W + '/ambiguities/:aid/postpone', ({ params }) => world.postponeAmbiguity(params.aid!))
    this.post(W + '/ambiguities/:aid/resolve', ({ params, body }) => world.resolveAmbiguity(params.aid!, String(body.resolution || '')))
    // 资料与偏好
    this.get(W + '/materials', ({ params, query }) => ({ materials: library.listMaterials({ workId: params.id!, query: query.get('query') || undefined, kind: query.get('kind') || undefined, includeArchived: query.get('includeArchived') === '1' }) }))
    this.get('/materials/:mid', ({ params, query }) => library.getMaterial(params.mid!, query.get('version') ? Number(query.get('version')) : undefined))
    this.post('/materials', ({ body }) => library.addMaterial(body))
    this.patch('/materials/:mid', ({ params, body }) => library.updateMaterial(params.mid!, body))
    this.post('/materials/:mid/visibility', ({ params, body }) => library.setMaterialVisibility(params.mid!, String(body.visibility || ''), body.workId, { opId: body.opId }))
    this.post('/materials/:mid/archive', ({ params, body }) => library.archiveMaterial(params.mid!, body.archived !== false))
    this.post('/materials/:mid/read', ({ params, body }) => library.readMaterialForWork(String(body.workId || ''), params.mid!, body.version))
    this.post('/materials/:mid/cite', ({ params, body }) => {
      const workId = String(body.workId || '')
      if (body.chapterId) return library.citeIntoParagraph(workId, params.mid!, { chapterId: String(body.chapterId), afterParagraphId: body.afterParagraphId, mode: body.mode, version: body.version ? Number(body.version) : undefined, opId: typeof body.opId === 'string' ? body.opId : undefined, groupId: typeof body.groupId === 'string' ? body.groupId : undefined })
      return library.recordUsage(workId, params.mid!, { quote: body.quote, paragraphId: body.paragraphId, note: body.note, version: body.version, opId: body.opId })
    })
    this.get(W + '/usages', ({ params }) => ({ usages: library.listUsages(params.id!) }))
    this.get(W + '/favorites', ({ params }) => ({ favorites: library.listFavorites(params.id!) }))
    this.post(W + '/favorites', ({ params, body }) => library.addFavorite(params.id!, body))
    this.del(W + '/favorites/:fid', ({ params }) => library.removeFavorite(params.id!, params.fid!))
    this.get(W + '/preferences', ({ params, query }) => ({ preferences: library.listPreferences(params.id!, { includeInactive: query.get('includeInactive') === '1' }) }))
    this.post(W + '/preferences', ({ params, body }) => { const scope = body.scope === 'global' ? 'global' : body.scope === 'chapter' ? 'chapter' : body.scope === 'scene' ? 'scene' : 'work'; return library.rememberPreference(scope === 'global' ? null : params.id!, { kind: body.kind, content: String(body.content || ''), beforeText: body.beforeText, afterText: body.afterText, scope, chapterId: body.chapterId, paragraphId: body.paragraphId, priority: body.priority, expiresAt: body.expiresAt, overridesId: body.overridesId, reason: body.reason, opId: body.opId }) })
    this.get(W + '/preferences/effective', ({ params, query }) => ({ preferences: library.effectivePreferences(params.id!, { chapterId: query.get('chapterId') || null, paragraphId: query.get('paragraphId') || null }) }))
    this.patch('/preferences/:pid', ({ params, body }) => library.updatePreference(params.pid!, body, { opId: body.opId, expectedWorkId: typeof body.workId === 'string' && body.workId ? body.workId : null }))
    this.post('/preferences/:pid/forget', ({ params, body }) => library.forgetPreference(params.pid!, { opId: body?.opId, expectedWorkId: typeof body?.workId === 'string' && body.workId ? body.workId : null }))
    this.post('/preferences/:pid/restoration-decision', ({ params, body }) => library.resolveRestoredPreference(params.pid!, body?.decision, { opId: body?.opId, expectedWorkId: typeof body?.workId === 'string' && body.workId ? body.workId : null }))
    this.get(W + '/observations', ({ params, query }) => ({ observations: library.listObservations(params.id!, { includeDecided: query.get('includeDecided') === '1' }) }))
    this.post(W + '/observations', ({ params, body }) => library.createObservation(params.id!, { kind: body.kind, content: String(body.content || ''), beforeText: body.beforeText, afterText: body.afterText, evidence: body.evidence || [], counterexamples: body.counterexamples || [], source: body.source }))
    this.post('/observations/:oid/decide', ({ params, body }) => library.decideObservation(params.oid!, String(body.decision || '') as any, { opId: body.opId, anchorParagraphId: body.anchorParagraphId, messageId: body.messageId, note: body.note }))
    // 试写批次、候选、采用
    this.post(W + '/batches', ({ params, body }) => explore.createBatch({ ...body, workId: params.id! }))
    this.get(W + '/batches', ({ params, query }) => ({ batches: explore.listBatches(params.id!, Number(query.get('limit')) || 12) }))
    this.get('/batches/:bid', ({ params }) => ({ batch: explore.batchView(params.bid!) }))
    this.get('/candidates/:cid', ({ params, query }) => explore.candidateView(params.cid!, { includeTrace: query.get('trace') === '1' }))
    this.get('/candidates/:cid/material-audit', ({ params }) => explore.materialAudit(params.cid!))
    this.post('/batches/:bid/cancel', ({ params, body }) => explore.cancelBatch(params.bid!, body.reason))
    this.post('/candidates/:cid/cancel', ({ params, body }) => explore.cancelCandidate(params.cid!, body.reason))
    this.post('/candidates/:cid/discard', ({ params, body }) => explore.discardCandidate(params.cid!, { opId: body?.opId, workId: typeof body?.workId === 'string' ? body.workId : undefined }))
    this.post('/candidates/:cid/retry', ({ params, body }) => explore.retryCandidate(params.cid!, { opId: body.opId }))
    // R49：作者亲手续写/修改某一版的工作草稿（不调用模型、不采用、不改正式正文）；保留完整版本与过期保护。
    this.post('/candidates/:cid/draft', ({ params, body }) => explore.saveAuthorDraft(params.cid!, { text: typeof body?.text === 'string' ? body.text : '', expectedDraftHash: body?.expectedDraftHash, expectedDraft: body?.expectedDraft, authorNote: body?.authorNote }))
    this.get('/candidates/:cid/draft-versions', ({ params, query }) => explore.candidateDraftVersion(params.cid!, query.get('versionId') || undefined))
    this.post('/candidates/:cid/sentence-preview', ({ params, body }) => explore.previewCandidateSentence(params.cid!, body || {}))
    this.post('/candidates/:cid/adopt', ({ params, body }) => explore.adoptCandidate(params.cid!, body))
    // 结构方案：讨论态与正式世界分离，面板与 Agent 共用同一服务
    this.get(W + '/proposals', ({ params, query }) => ({ proposals: proposals.list(params.id!, { conversationId: query.has('conversationId') ? (query.get('conversationId') || null) : undefined, includeWithdrawn: query.get('includeWithdrawn') === '1', limit: Number(query.get('limit')) || 20 }) }))
    this.post(W + '/proposals', ({ params, body }) => proposals.propose(params.id!, { title: body.title, note: body.note, conversationId: body.conversationId ?? null, originMessageId: body.originMessageId ?? null, items: body.items || [] }))
    this.get('/proposals/:pid', ({ params }) => proposals.get(params.pid!))
    this.post('/proposals/:pid/amend', ({ params, body }) => proposals.amend(params.pid!, { expectedVersion: body.expectedVersion, changes: body.changes, add: body.add, removeItemIds: body.removeItemIds, note: body.note, title: body.title, originMessageId: body.originMessageId }))
    this.post('/proposals/:pid/withdraw', ({ params, body }) => proposals.withdraw(params.pid!, { itemIds: body.itemIds, reason: body.reason, expectedVersion: body.expectedVersion }))
    this.post('/proposals/:pid/apply', ({ params, body }) => proposals.apply(params.pid!, { itemIds: body.itemIds, expectedVersion: body.expectedVersion, opId: body.opId, groupId: body.groupId, actor: body.actor || 'author', messageId: body.messageId }))
    // 对话
    this.get('/chat/conversations', ({ query }) => ({ conversations: agent.listConversations(query.has('workId') ? { workId: query.get('workId') || null } : {}) }))
    this.get('/chat/thread', ({ query }) => agent.thread(query.get('conversationId'), query.has('workId') ? { workId: query.get('workId') || null } : {}))
    this.post('/chat/conversations', ({ body }) => agent.createConversation({ title: body.title || '', workId: body.workId ?? null }))
    this.post('/chat/conversations/:cid/promote', ({ params, body }) => agent.promoteConversation(params.cid!, body || {}))
    this.get('/chat/drafts', () => ({ drafts: agent.listChatDrafts() }))
    this.post('/chat/drafts', ({ body }) => agent.saveChatDraft(body?.key, body?.value, body?.expectedAt))
    // R46：对话附件（临时/本书资料）、长文本分块检索与显式移除，只在当前会话、当前作品和显式选区内生效。
    const dm: any = (this.d as any).dialogueMaterials
    if (dm) {
      const convFor = (cid: string, workId: any) => { const c: any = works.store.one('SELECT * FROM conversations WHERE id=?', cid); if (!c) throw new StoryError('CONVERSATION_NOT_FOUND', '对话不存在', 404); const w = typeof workId === 'string' && workId ? workId : null; if (w) works.requireWork(w); if ((c.work_id ?? null) !== w) throw new StoryError('CONVERSATION_SCOPE_MISMATCH', '附件只能交给它所属的当前对话，不能带入其他作品或另一段讨论', 409); return c }
      const bytesFrom = (b64: any) => { const raw = String(b64 || '').replace(/^data:[^;]+;base64,/, ''); if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) return Buffer.alloc(0); return Buffer.from(raw.replace(/\s+/g, ''), 'base64') }
      this.get('/chat/conversations/:cid/attachments', ({ params, query }) => { const workId = query.get('workId') || null; convFor(params.cid!, workId); syncMaterialReceiver(); return { attachments: dm.listAttachments(params.cid!, { workId }) } })
      this.post('/chat/conversations/:cid/attachments', ({ params, body }) => { const workId = body?.workId ? String(body.workId) : null; convFor(params.cid!, workId); return dm.addAttachment({ conversationId: params.cid!, workId, filename: String(body?.filename || ''), bytes: bytesFrom(body?.base64), mime: body?.mime ? String(body.mime) : null, scope: body?.scope === 'book_material' ? 'book_material' : 'temp' }) })
      this.post('/dialogue-attachments/:aid/replace', ({ params, body }) => { const workId = body?.workId ? String(body.workId) : null; const old: any = dm.getAttachment(params.aid!); convFor(old.conversationId, workId); return dm.replaceAttachment(params.aid!, { filename: String(body?.filename || old.filename), bytes: bytesFrom(body?.base64), mime: body?.mime ? String(body.mime) : null }) })
      this.del('/dialogue-attachments/:aid', ({ params, query }) => { const old: any = dm.getAttachment(params.aid!); convFor(old.conversationId, query.get('workId') || null); return dm.removeAttachment(params.aid!) })
      this.post('/dialogue-attachments/:aid/revoke', ({ params, body }) => { const old: any = dm.getAttachment(params.aid!); convFor(old.conversationId, body?.workId || null); return { attachment: dm.revokeAttachment(params.aid!, 'author_revoked') } })
      this.post('/dialogue-attachments/:aid/delivery-mode', ({ params, body }) => { const old: any = dm.getAttachment(params.aid!); convFor(old.conversationId, body?.workId || null); return { attachment: dm.setDeliveryMode(params.aid!, body?.mode) } })
      this.post('/dialogue-attachments/:aid/scope', ({ params, body }) => {
        const a: any = dm.getAttachment(params.aid!); const scope = body?.scope === 'book_material' ? 'book_material' : 'temp'; const workId = body?.workId ? String(body.workId) : null; convFor(a.conversationId, workId)
        if (scope === 'temp') return { attachment: dm.chooseScope(a.attachmentId, 'temp', { workId }), materialId: null }
        if (!workId) throw new StoryError('WORK_REQUIRED', '先打开一部作品，才能把这份参考留作本书资料', 409)
        if (a.status !== 'ready') throw new StoryError('ATTACHMENT_NOT_READY', '这份附件未能成功读取，未保存为资料；可先替换或移除', 409)
        let materialId: string = a.materialId || ''
        if (!materialId) {
          const cleanName = String(a.name || a.filename || '对话附件').replace(/\.[^.]+$/, '') || '对话附件'
          if (a.kind === 'text' || a.kind === 'markdown') { const orig: any = dm.readTextForImport(a.attachmentId); const added: any = library.addMaterial({ workId, title: cleanName, kind: a.kind === 'markdown' ? 'md' : 'text', body: orig.text, visibility: 'work', origin: 'author', data: { importedFromDialogueAttachment: a.attachmentId, originalName: a.filename, sha256: a.sha256, mime: a.mime } }); materialId = added.material?.id }
          else { const added: any = library.addMaterial({ workId, title: cleanName, kind: 'note', body: '对话中留下的图片资料：' + a.filename + '（' + String(a.width || '?') + '×' + String(a.height || '?') + ' PNG）。原图保留在原对话附件中。', visibility: 'work', origin: 'author', data: { importedFromDialogueAttachment: a.attachmentId, originalName: a.filename, mime: a.mime, sha256: a.sha256, width: a.width, height: a.height, note: 'image-attachment' } }); materialId = added.material?.id }
          if (!materialId) throw new StoryError('MATERIAL_SAVE_FAILED', '未能把附件保存为本书资料；原件仍保留在对话附件中', 500)
        }
        return { attachment: dm.chooseScope(a.attachmentId, 'book_material', { workId, materialId }), materialId }
      })
      this.get('/dialogue-attachments/:aid/original', ({ params, query }) => { const a: any = dm.getAttachment(params.aid!); convFor(a.conversationId, query.get('workId') || null); const orig: any = dm.readOriginalContent(a.attachmentId); return { attachment: a, mime: orig.mime, base64: Buffer.from(orig.bytes).toString('base64'), dataUrl: a.kind === 'image' ? 'data:' + orig.mime + ';base64,' + Buffer.from(orig.bytes).toString('base64') : null } })
      this.get('/dialogue-attachments/:aid/range', ({ params, query }) => { const a: any = dm.getAttachment(params.aid!); const workId = query.get('workId') || null; convFor(a.conversationId, workId); return dm.readRange(a.attachmentId, { ...(query.has('start') ? { start: Number(query.get('start')) } : {}), ...(query.has('end') ? { end: Number(query.get('end')) } : {}), ...(query.has('maxChars') ? { maxChars: Number(query.get('maxChars')) } : {}), conversationId: a.conversationId, workId }) })
    }
    // HTTP 是独立客户端/旧插件的统一入口：临时版本必须来自发送时的显式选中项（没有就是 null），不隐式取最近修改的一版。
    this.post('/chat/send', ({ body }) => agent.sendChat({ ...(body || {}), selectedTrialId: body?.selectedTrialId ?? null }))
    this.post('/chat/conversations/:cid/compress', ({ params, body }) => agent.compressConversation(params.cid!, body || {}))
    this.get('/chat/runs/:rid', ({ params }) => agent.getRun(params.rid!))
    this.post('/chat/runs/:rid/cancel', ({ params, body }) => agent.cancelRun(params.rid!, body.reason))
    // R49 复核整改 B：作者确认的可执行建议（模型提出的正式改动/计费动作先待确认，确认后只执行一次）。
    this.get(W + '/author-actions', ({ params, query }) => ({ actions: agent.listAuthorActions(params.id!, query.get('status') || 'pending') }))
    this.post('/author-actions/:aid/confirm', async ({ params }) => await agent.confirmAuthorAction(params.aid!))
    this.post('/author-actions/:aid/reject', ({ params }) => agent.rejectAuthorAction(params.aid!))
    this.get('/llm-calls/:cid', ({ params }) => agent.getLlmCallAudit(params.cid!))
    // R43.1：现场、持续托付、章后/联合变化、开放维度、真实修订经验、方法迁移与资产包（同一存储和服务）。
    const r43 = this.d.r43
    if (r43) {
      this.get('/chat/conversations/:cid/presence', ({ params }) => ({ presence: r43.presence.getPresence(params.cid!) }))
      this.post('/presence/:cid', ({ params, body }) => r43.presence.setPresence(params.cid!, body || {}))
      this.post('/works/:id/presence-operation', ({ params, body }) => r43.presence.noteOperation(params.id!, body?.conversationId || null, String(body?.opId || '')))
      this.del('/presence/:cid', ({ params }) => r43.presence.clearPresence(params.cid!, '作者清除'))
      this.get('/presence/:cid/for-model', ({ params, query }) => ({ presence: r43.presence.presenceForModel(params.cid, query.get('workId')) }))
      this.post('/works/:id/mandates', ({ params, body }) => r43.mandates.create(params.id!, body || {}))
      this.get('/works/:id/mandates', ({ params }) => ({ mandates: r43.mandates.list(params.id!) }))
      this.get('/mandates/:mid', ({ params }) => r43.mandates.get(params.mid!))
      this.post('/mandates/:mid/batches', ({ params, body }) => r43.mandates.createDelegatedBatch(params.mid!, body || {}))
      this.post('/mandates/:mid/takeover', ({ params, body }) => r43.mandates.authorTakeover(params.mid!, body || {}))
      this.post('/mandates/:mid/return', ({ params, body }) => r43.mandates.returnToModel(params.mid!, String(body?.note || '作者交还')))
      this.post('/mandates/:mid/continue', ({ params, body }) => r43.mandates.continueAfterHandback(params.mid!, body || {}))
      this.post('/mandates/:mid/local-reread', ({ params, body }) => r43.mandates.localRereadAfterAuthorEdit(params.mid!, body || {}))
      this.post('/mandates/:mid/pause', ({ params, body }) => r43.mandates.pause(params.mid!, String(body?.reason || '作者暂停')))
      this.post('/mandates/:mid/resume', ({ params }) => r43.mandates.resume(params.mid!))
      this.post('/mandates/:mid/cancel', ({ params, body }) => r43.mandates.cancel(params.mid!, String(body?.reason || '作者取消')))
      this.post('/works/:id/changes/net', ({ params, body }) => r43.changes.netChanges(params.id!, body || {}))
      this.post('/works/:id/changes/infer', ({ params, body }) => r43.changes.inferCombinedChanges(params.id!, body || {}))
      this.post('/works/:id/changes/recheck', ({ params, body }) => r43.changes.recheckAffectedParagraph(params.id!, { paragraphId: body?.paragraphId ? String(body.paragraphId) : undefined, opId: body?.opId ? String(body.opId) : undefined }))
      this.get('/works/:id/analyses', ({ params, query }) => ({ analyses: r43.changes.listAnalyses(params.id!, { kind: query.get('kind') || undefined, limit: Number(query.get('limit')) || 30 }) }))
      this.get('/analyses/:aid', ({ params }) => r43.changes.getAnalysis(params.aid!))
      this.post('/candidates/:cid/changes', ({ params, body }) => r43.changes.analyzeCandidate(params.cid!, { force: body?.force === true }))
      this.get('/candidates/:cid/changes', ({ params }) => { const c = r43.changes.store.one('SELECT work_id FROM candidates WHERE id=?', params.cid!); return { analyses: c ? r43.changes.listAnalyses(c.work_id, { limit: 12 }).filter((a: any) => a.candidateId === params.cid) : [] } })
      this.post('/works/:id/insights/read', ({ params, body }) => r43.changes.exploreReading(params.id!, body || {}))
      this.get('/works/:id/insights', ({ params, query }) => ({ insights: r43.changes.listInsights(params.id!, { kind: query.get('kind') || undefined, status: query.get('status') || undefined }) }))
      this.get('/insights/:iid', ({ params }) => r43.changes.getInsight(params.iid!))
      this.post('/insights/:iid/decision', ({ params, body }) => r43.changes.decideInsight(params.iid!, String(body?.status || '')))
      this.get('/works/:id/dimensions', ({ params, query }) => ({ dimensions: r43.openWorld.listDimensions(params.id!, { includeInactive: query.get('includeInactive') === '1' }) }))
      this.post('/works/:id/dimensions', ({ params, body }) => r43.openWorld.proposeDimension(params.id!, body || {}))
      this.post('/dimensions/:did/confirm', ({ params, body }) => r43.openWorld.confirmDimension(params.did!, { ...(body || {}), authorConfirmed: body?.authorConfirmed === true }))
      this.post('/dimensions/:did/rename', ({ params, body }) => r43.openWorld.renameDimension(params.did!, String(body?.name || ''), { authorConfirmed: body?.authorConfirmed === true }))
      this.post('/dimensions/:did/withdraw', ({ params, body }) => r43.openWorld.withdrawDimension(params.did!, body?.reason))
      this.post('/dimensions/:did/positions', ({ params, body }) => r43.openWorld.addPosition(params.did!, body || {}))
      this.post('/dimensions/:did/recheck', ({ params }) => r43.openWorld.recheckDimensionSources(params.did!))
      this.post('/dimension-positions/:pid/withdraw', ({ params, body }) => r43.openWorld.withdrawPosition(params.pid!, body?.reason))
      this.get('/works/:id/edits', ({ params, query }) => ({ edits: r43.learning.collectAuthorEdits(params.id!, Number(query.get('limit')) || 24) }))
      this.post('/works/:id/observations/discover', ({ params, body }) => r43.learning.discoverEditObservations(params.id!, body || {}))
      this.post('/works/:id/characters/:eid/reread', ({ params }) => r43.learning.rereadCharacter(params.id!, params.eid!))
      this.get('/reread/:rid', ({ params }) => r43.learning.getReread(params.rid!))
      this.get('/reread/:rid/compare', ({ params }) => r43.learning.compareReread(params.rid!))
      this.post('/materials/:mid/shares', ({ params, body }) => r43.learning.createMaterialShare({ materialId: params.mid!, targetWorkId: String(body?.targetWorkId || ''), mode: body?.mode, ttlMs: body?.ttlMs, createdByMessageId: body?.messageId }))
      this.get('/works/:id/material-shares', ({ params }) => ({ shares: r43.learning.listMaterialShares(params.id!) }))
      this.post('/shares/:sid/revoke', ({ params }) => r43.learning.revokeMaterialShare(params.sid!))
      this.post('/shares/:sid/copies', ({ params, body }) => r43.learning.copySharedMaterial(params.sid!, String(body?.targetWorkId || '')))
      this.get('/methods', ({ query }) => ({ methods: r43.learning.listMethods(query.has('workId') ? query.get('workId') : null) }))
      this.get('/methods/:mid', ({ params }) => r43.learning.getMethod(params.mid!))
      this.post('/works/:id/methods', ({ params, body }) => r43.learning.saveMethod(params.id!, body || {}))
      this.post('/methods/:mid/update', ({ params, body }) => r43.learning.updateMethod(params.mid!, body || {}, { workId: body?.workId ? String(body.workId) : undefined }))
      this.post('/methods/:mid/grant', ({ params, body }) => r43.learning.grantMethod(params.mid!, String(body?.targetWorkId || ''), body?.mode === 'copy' ? 'copy' : 'borrow'))
      this.post('/method-licenses/:lid/revoke', ({ params }) => r43.learning.revokeMethodLicense(params.lid!))
      this.get('/works/:id/methods/effective', ({ params }) => ({ methods: r43.learning.effectiveMethods(params.id!), prompt: r43.learning.renderMethodsForPrompt(params.id!) }))
      this.post('/works/:id/assets/export', ({ params, body }) => r43.assets.exportBundle(params.id!, body || {}))
      this.post('/assets/import', ({ body }) => r43.assets.importBundle(body?.bundle || body))
      // R44：临时版本只写本地试验记录；默认读取、正式正文、世界、检索与导出不读取这些假设。
      if (r43.trials) {
        this.get('/works/:id/claims', ({ params, query }) => ({ claims: world.listClaims(params.id!, { includeInactive: query.get('includeInactive') === '1' }) }))
        this.get('/works/:id/trials', ({ params, query }) => ({ trials: r43.trials.list(params.id!, { includeClosed: query.get('includeClosed') !== '0' }) }))
        this.post('/works/:id/trials', ({ params, body }) => r43.trials.create(params.id!, body || {}))
        this.get('/trials/:tid', ({ params }) => r43.trials.get(params.tid!))
        this.get('/trials/:tid/net', ({ params }) => r43.trials.computeNet(params.tid!))
        this.get('/trials/:tid/adjacency', ({ params }) => r43.trials.adjacency(params.tid!))
        this.post('/trials/:tid/changes', ({ params, body }) => r43.trials.addChange(params.tid!, body || {}))
        this.post('/trials/:tid/changes/:cid/status', ({ params, body }) => r43.trials.setChangeStatus(params.tid!, params.cid!, String(body?.status || 'selected')))
        this.post('/trials/:tid/changes/:cid/exclude', ({ params }) => r43.trials.excludeChange(params.tid!, params.cid!))
        this.post('/trials/:tid/changes/:cid/reselect', ({ params }) => r43.trials.reselectChange(params.tid!, params.cid!))
        this.post('/trials/:tid/undo', ({ params }) => r43.trials.undoLastChange(params.tid!))
        this.post('/trials/:tid/infer', async ({ params, body }) => r43.trials.infer(params.tid!, body || {}))
        this.post('/trials/:tid/shelve', ({ params, body }) => r43.trials.shelve(params.tid!, body?.reason === undefined ? undefined : (body.reason === null ? null : String(body.reason))))
        this.post('/trials/:tid/reopen', ({ params }) => r43.trials.reopen(params.tid!))
        this.post('/trials/:tid/abandon', ({ params, body }) => r43.trials.abandon(params.tid!, body?.reason === undefined ? undefined : (body.reason === null ? null : String(body.reason))))
        // R44-E：取舍归档、理由未知与当时依据，可跨重启找回；不改当前稿。
        this.get('/works/:id/archive', ({ params, query }) => r43.trials.recallDecisions(params.id!, query.get('query') || ''))
        this.post('/works/:id/archive/candidates/:cid', ({ params, body }) => r43.trials.recordCandidateDecision(params.id!, params.cid!, { reason: body?.reason === undefined ? null : body.reason, title: body?.title ? String(body.title) : undefined }))
        this.get('/archive/:did', ({ params }) => r43.trials.inspectDecision(params.did!))
        this.post('/archive/:did/reopen', ({ params }) => r43.trials.reopenDecision(params.did!))
        this.post('/archive/:did/resolve', ({ params, body }) => r43.trials.resolveDecision(params.did!, String(body?.status || 'kept'), String(body?.note || '')))
      }
    }
    // 扩展：审稿、试读、角色对话、推演
    if (this.extras?.define) this.extras.define(this)
  }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    const prefix = '/storyos/api'
    if (!pathname.startsWith(prefix)) return null
    const rest = pathname.slice(prefix.length).split('/').filter(Boolean)
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== rest.length) continue
      const params: Record<string, string> = {}; let ok = true
      for (let i = 0; i < r.parts.length; i++) {
        const p = r.parts[i]!, v = rest[i]!
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(v)
        else if (p !== v) { ok = false; break }
      }
      if (ok) return { handler: r.handler, params }
    }
    return null
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now()
    let status = 200
    const send = (code: number, obj: any) => {
      if (res.headersSent) return
      const body = JSON.stringify(obj, (_k, v) => typeof v === 'bigint' ? Number(v) : v)
      res.statusCode = code
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.end(body)
    }
    try {
      const url = new URL(req.url || '/', 'http://localhost')
      const m = this.match(req.method || 'GET', url.pathname)
      if (!m) { status = 404; send(404, { ok: false, error: { code: 'API_NOT_FOUND', message: '接口不存在' } }); return }
      let body: any = {}
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks: Buffer[] = []; let size = 0; const limit = 200 * 1024 * 1024
        for await (const chunk of req) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += b.length; if (size > limit) { status = 413; send(413, { ok: false, error: { code: 'BODY_TOO_LARGE', message: '请求内容过大' } }); req.resume(); return } chunks.push(b) }
        const raw = Buffer.concat(chunks).toString('utf8')
        if (raw.trim()) { try { body = JSON.parse(raw) } catch { throw new StoryError('BAD_JSON', '请求体不是合法 JSON', 400) } }
        if (body === null || typeof body !== 'object') body = {}
      }
      const value = await m.handler({ params: m.params, query: url.searchParams, body, req, res })
      if (res.headersSent) return
      // 运营性派生同步：正式写入已提交后才处理索引等待同步项；可由测试配置关闭以注入中断窗口。
      let syncStats: any = null
      if (req.method !== 'GET' && req.method !== 'HEAD' && this.d.config.autoSync !== false) { try { syncStats = this.d.works.processPendingSync() } catch { syncStats = null } }
      send(200, { ok: true, data: value, elapsedMs: Date.now() - started, ...(syncStats && (syncStats.processed || syncStats.failed) ? { sync: syncStats } : {}) })
    } catch (e: any) {
      let statusCode = 500, code = 'INTERNAL', message = '内部错误', details: any = undefined
      if (e instanceof StoryError) { statusCode = e.status; code = e.code; message = e.message; details = e.details; if ((e as any).result) details = (e as any).result }
      else if (e instanceof TextError) { statusCode = e.code === 'UNSUPPORTED_ENCODING' ? 415 : 400; code = e.code; message = e.message }
      else if (e instanceof StorageError) { statusCode = e.code === 'DISK_WRITE_FAILED' ? 507 : 500; code = e.code; message = e.message }
      else if (e?.code === 'LOCKED' || e?.code === 'STALE' || e?.code === 'ADOPT_CONFLICT') { statusCode = 409; code = e.code; message = e.message; details = e.details }
      else { message = String(e?.message || e).slice(0, 500) }
      status = statusCode
      send(statusCode, { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } })
    }
  }
}
