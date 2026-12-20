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
import { AgentService } from '../../src/host/agent-service.ts'
import { AssistantExtras } from '../../src/host/assistant-extras.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

test('B5/D1 真实模型暴露的反事实取材修复：命题起点原文实际进入提示，只分类后续候选，不把起点或虚构引文入结果', async () => {
  const seen: any[] = []; let p2 = ''; let anchorId = ''; const llm = new FakeLlm((input: any) => { seen.push(input); if (input.purpose === 'storyos_counterfactual') return JSON.stringify({ summary: '只有后段回应了被点名这个前提。', dependent: [{ paragraphId: p2, quote: 'LATER_MARKER_她回了头', reason: '若没被叫名不会回头' }, { paragraphId: '@@P1@@', quote: 'ANCHOR_MARKER_她叫了我的名字', reason: '起点本身不能当后文依赖' }], mentioned: [{ paragraphId: p2, quote: '不存在的句子', reason: '伪造引文必须滤掉' }], unrelated: [{ paragraphId: anchorId, reason: '起点本身' }, { paragraphId: p2, reason: '可由后文分类保留' }], risks: ['只有两句，证据有限'] }); return '{}' })
  const dir = mkdtempSync(join(tmpdir(), 'storyos-cf-')); const store = new StoryStore({ dataDir: dir }); try {
    const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works); const explore = new ExploreService({ works, world, library }, llm as any, {}); const agent = new AgentService({ works, world, library }, llm as any, explore, {}); const extras = new AssistantExtras({ works, world, library }, llm as any, explore, agent, {})
    const w = works.createWork({ title: '反事实取材合成' }); anchorId = w.paragraphId; works.saveParagraph(w.workId, w.paragraphId, 'ANCHOR_MARKER_她叫了我的名字。'); p2 = works.addParagraph(w.workId, w.chapterId, { text: 'LATER_MARKER_她回了头。' }).paragraphId; const before = JSON.stringify(works.getSnapshot(w.workId).chapters)
    const out: any = await extras.counterfactual({ workId: w.workId, hypothesis: '如果她当初没叫我的名字', anchorParagraphId: w.paragraphId }); const call = seen.find(x => x.purpose === 'storyos_counterfactual'); assert.ok(call); const prompt = JSON.stringify(call.messages)
    assert.ok(prompt.includes('ANCHOR_MARKER_她叫了我的名字'), '起点原文必须进入模型提示，不能只给内部 ID'); assert.ok(prompt.includes('LATER_MARKER_她回了头')); assert.ok(prompt.includes('起点改变的起点') || prompt.includes('假设改变的起点段落')); assert.ok(prompt.includes('它本身不是后文分类项'))
    assert.equal(out.dependent.length, 1); assert.equal(out.dependent[0].paragraphId, p2); assert.equal(out.dependent[0].quote, 'LATER_MARKER_她回了头'); assert.ok(out.dependent.every((x: any) => x.paragraphId !== w.paragraphId), '起点本身不能伪装成后文依赖'); assert.equal(out.mentioned.length, 0, '非逐字引文过滤'); assert.ok(out.unrelated.every((x: any) => x.paragraphId !== w.paragraphId)); assert.equal(out.candidateOnly, true); assert.equal(JSON.stringify(works.getSnapshot(w.workId).chapters), before)
    // 起点是全书最后一段：仍把起点原文给模型，但明确没有后文候选，不调用虚构来源。
    seen.length = 0; const last: any = await extras.counterfactual({ workId: w.workId, hypothesis: '如果她没回头', anchorParagraphId: p2 }); const promptLast = JSON.stringify(seen.find(x => x.purpose === 'storyos_counterfactual')?.messages); assert.ok(promptLast.includes('LATER_MARKER_她回了头')); assert.ok(promptLast.includes('没有后文候选段落')); assert.equal(last.dependent.length, 0)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
