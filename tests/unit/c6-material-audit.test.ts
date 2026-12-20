import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { buildMaterialAudit } from '../../src/host/material-audit.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

test('C6 取材审计：合成短样本覆盖远因、偶然意象、刻意呼应、换文风；只读权限/后续补读/误用漏用可核查且不冒充语义裁判', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-c6-audit-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  let behavior: 'good' | 'bad' = 'good'; const stageN: Record<string, number> = {}
  const llm = new FakeLlm((input: any) => {
    const p = String(input.purpose || ''); stageN[p] = (stageN[p] || 0) + 1
    // R47 默认自主写稿：好样本先实际取远因原文与当前材料，再回读一次材料，最后只成稿；坏样本不查任何来源直接写。
    if (p === 'storyos_candidate_agent') {
      if (behavior === 'bad') return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: BAD_TEXT }], note: 'C6脚本坏样本' }), usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 } }
      if (stageN[p] === 1) return { toolCalls: [{ id: 'g_far', name: 'storyos_read_paragraph', arguments: JSON.stringify({ paragraphId: pFar }) }, { id: 'g_mat', name: 'storyos_read_material', arguments: JSON.stringify({ materialId: matId }) }], usage: { inputTokens: 21, outputTokens: 9, totalTokens: 30 } }
      if (stageN[p] === 2) return { toolCalls: [{ id: 'd_mat', name: 'storyos_read_material', arguments: JSON.stringify({ materialId: matId }) }], usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 } }
      return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: GOOD_TEXT }], keepReason: '保留远因旧信、铜风铃偶然声与灯下雨声的刻意呼应；删去冗词换冷峻短句。', note: 'C6自主最终样本' }), usage: { inputTokens: 18, outputTokens: 9, totalTokens: 27 } }
    }
    return { text: 'unexpected ' + p }
  })
  const explore = new ExploreService({ works, world, library }, llm as any, { maxToolCallsPerCandidate: 12, maxModelCallsPerCandidate: 12 })
  const GOOD_TEXT = '灯下旧站台雨声很冷。旧信里写，灯塔钥匙藏在蓝色风铃下。她抬头，生锈的铜风铃挂在屋檐下，无风也轻轻响了一声。雨声冷硬，像铁片敲在空碗里。'
  const BAD_TEXT = '密室钟楼的银钥匙在雨夜沉入枯井。旧版：铜风铃的故事写着温暖的团圆。她笑了笑，雨停了。'
  let pFar = '', pSecret = '', pTarget = '', matId = '', privateClaimId = '', publicClaimId = ''
  try {
    const w = works.createWork({ title: 'C6合成·远因风铃与冷雨' }); const workId = w.workId; const ch1 = w.chapterId; pFar = w.paragraphId
    works.saveParagraph(workId, pFar, '父亲在旧信里写，灯塔钥匙藏在蓝色风铃下。') // 远因：第一章，后续多个段落/章节后不在近期上下文
    works.addParagraph(workId, ch1, { text: '旁白：她把旧信折回信封。' }); pSecret = works.addParagraph(workId, ch1, { text: '密室钟楼的银钥匙在雨夜沉入枯井。' }).paragraphId
    const ch2 = works.createChapter(workId, { title: '第二章 冷雨站台' }).chapterId; works.addParagraph(workId, ch2, { text: '冷风从门缝进来。' }); works.addParagraph(workId, ch2, { text: '檐水落在石阶。' }); works.addParagraph(workId, ch2, { text: '她没有回头。' }); pTarget = works.addParagraph(workId, ch2, { text: '灯下旧站台雨声很冷，她把伞递了过来。' }).paragraphId
    const m0 = library.addMaterial({ workId, title: '偶然意象·铜风铃手记', kind: 'note', body: '旧版：铜风铃的故事写着温暖的团圆。' }).material; matId = m0.id; const m1 = library.updateMaterial(matId, { body: '偶然意象：生锈的铜风铃挂在屋檐下，无风也轻轻响了一声。' }); assert.ok(m1.version >= 2 || library.getMaterial(matId).version === 2)
    const pref = library.rememberPreference(workId, { kind: 'style_note', content: '旧文风：温暖明亮，句子舒展。' }); library.updatePreference(pref.preferenceId, { content: '切换文风：冷峻、短促，像铁片敲在空碗上，少用形容词。' })
    const me = world.createEntity(workId, { kind: 'character', name: '她在冷雨灯下', summary: '公开可见摘要' }); const pub = world.createClaim(workId, { channel: 'fact', content: '公开事实：灯塔钥匙只在下雨时可用。' }); publicClaimId = pub.claimId || pub.id; const priv = world.createClaim(workId, { holderId: me.entityId, channel: 'knows', content: 'PRIVATE_C6_SECRET_只有她知道信是谁寄的。' }); privateClaimId = priv.claimId || priv.id
    assert.ok(publicClaimId && privateClaimId)
    const runOne = async (kind: 'good' | 'bad') => { behavior = kind; for (const k of Object.keys(stageN)) delete stageN[k]; const { batch }: any = explore.createBatch({ workId, scope: 'direction', versions: 1, instruction: '只新增一个冷峻短句的候选段：用远因旧信推动灯塔钥匙，自然带出偶然铜风铃，与开头灯下雨声形成刻意呼应。' }); const b: any = await explore.waitForBatch(batch.id, 10000); assert.equal(b.status, 'done'); const c: any = explore.candidateView(b.candidates[0].id); assert.equal(c.status, 'done'); return { batch: b, c, audit: c.materialAudit || buildMaterialAudit(store, workId, c.id) } }
    const good = await runOne('good'); const ga = good.audit
    // 预览是真实发送前落库的首轮请求；近文/公开事实/生效新偏好 included，远因/私密/旧偏好不在。
    const pvKeys = ga.preview.sources.map((s: any) => s.key); assert.ok(pvKeys.includes('paragraph:' + pTarget), '目标章近期原文直接送达'); assert.ok(!pvKeys.includes('paragraph:' + pFar), '远因不在默认近期上下文，必须靠工具补取'); assert.ok(!pvKeys.includes('paragraph:' + pSecret)); const mpreview = ga.preview.sources.find((s: any) => s.key === 'material:' + matId); assert.ok(mpreview); assert.equal(mpreview.version, 2); assert.equal(mpreview.access, 'listed_only'); assert.equal(mpreview.full, false); assert.equal(mpreview.textPreview, ''); assert.ok(!JSON.stringify(ga.preview).includes('PRIVATE_C6_SECRET')); assert.ok(!JSON.stringify(ga.preview).includes('旧文风')); const prefPv = ga.preview.sources.find((s: any) => s.kind === 'preference'); assert.ok(prefPv && prefPv.text.includes('冷峻、短促')); assert.ok(ga.preview.sources.some((s: any) => s.key === 'claim:' + publicClaimId)); assert.ok(!ga.preview.sources.some((s: any) => s.key === 'claim:' + privateClaimId)); assert.ok(ga.preview.toolNames.includes('storyos_read_material'))
    // 实际取材：两次材料读取（gather 后 draft 补读），版本2；远因由工具补取原文且版本准确。
    assert.equal(ga.actual.permissions.allCallsReadOnly, true); assert.equal(ga.actual.permissions.privateClaimsSent, false); assert.deepEqual(ga.actual.permissions.disallowedCalls, []); assert.equal(ga.actual.errors.length, 0); assert.deepEqual(ga.actual.calls.map((c: any) => c.name), ['storyos_read_paragraph', 'storyos_read_material', 'storyos_read_material']); assert.ok(ga.actual.calls.every((c: any) => c.ok && c.readOnly)); assert.equal(ga.actual.calls[0].sourceKeys[0], 'paragraph:' + pFar); assert.equal(ga.actual.calls[0].stage, 'candidate_agent'); assert.equal(ga.actual.calls[2].stage, 'candidate_agent', '所有真实补读均归属本版自主跑，不再虚标不存在的旧阶段')
    const farUse = ga.actual.deliveries.find((d: any) => d.key === 'paragraph:' + pFar); assert.ok(farUse); assert.equal(farUse.providedByPrompt, false); assert.equal(farUse.version, works.getSnapshot(workId).chapters[0].paragraphs[0].version); assert.equal(farUse.digest.length, 64); assert.equal(farUse.full, true); assert.ok(farUse.longestLexicalOverlap >= 12, '远因意象实际进入成稿可词面验证'); const matUse = ga.actual.deliveries.find((d: any) => d.key === 'material:' + matId); assert.ok(matUse); assert.equal(matUse.full, true); assert.deepEqual(matUse.versions, [2]); assert.equal(matUse.reads.length, 2); assert.ok(matUse.longestLexicalOverlap >= 14); const rr = ga.rereads.find((r: any) => r.key === 'material:' + matId); assert.ok(rr && rr.readCount === 2 && rr.providedByPrompt === true); assert.deepEqual(rr.calls.map((x: any) => x.name), ['storyos_read_material', 'storyos_read_material'])
    assert.ok(ga.actual.deliveries.find((d: any) => d.key === 'paragraph:' + pTarget).longestLexicalOverlap >= 6, '刻意呼应的近期灯下雨声实际复用'); assert.ok(ga.actual.deliveries.find((d: any) => d.kind === 'preference').longestLexicalOverlap >= 6, '换冷硬文风的生效偏好有词面信号'); assert.equal(ga.misuse.length, 0, '好样本无误用信号：' + JSON.stringify(ga.misuse)); assert.ok(!ga.omission.some((o: any) => o.key === 'material:' + matId), '实际读过材料不应列漏取'); assert.ok(ga.comparison.counts.lexicalObserved >= 4); assert.equal(ga.comparison.method, 'deterministic_evidence_signals_only'); assert.match(ga.comparison.caveat, /不能由词面自动判定/)
    const bad = await runOne('bad'); const ba = bad.audit; assert.ok(ba.misuse.some((m: any) => m.type === 'uses_unread_or_different_material_version' && m.sourceKey === 'material:' + matId && m.sourceVersion === 1), '当前资料已v2但成稿逐字出现未读v1旧文，应报版本混用信号'); assert.equal(ba.actual.calls.length, 0); assert.equal(ba.actual.permissions.allCallsReadOnly, true); assert.ok(ba.misuse.some((m: any) => m.type === 'verbatim_phrase_from_undelivered_source' && m.sourceKey === 'paragraph:' + pSecret && m.sourceVersion === 1), '未送交且未读的远处原句逐字出现在坏样本，应报误用信号'); assert.ok(ba.omission.some((o: any) => o.key === 'material:' + matId && /从未调用 read_material/.test(o.reason)), '仅列标题却从未读的材料应列漏取候选'); assert.ok(ba.omission.some((o: any) => o.key === 'paragraph:' + pTarget), '已送近期原文无词面呼应列漏用候选'); assert.ok(!ba.misuse.some((m: any) => m.sourceKey === 'paragraph:' + pTarget), '已送近期原文不算未送交复用'); assert.ok(ba.comparison.counts.lexicalObserved === 0)
    // 事后作者更新资料不反写成历史：再次审计同一候选，仍以其实际读取版本2为来源。
    const v3 = library.updateMaterial(matId, { body: '第三版：铜风铃不再出现，只剩海声。' }); assert.ok(v3.version >= 3); const again = buildMaterialAudit(store, workId, good.c.id); assert.deepEqual(again.actual.deliveries.find((d: any) => d.key === 'material:' + matId).versions, [2]); assert.equal(again.misuse.length, 0)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})