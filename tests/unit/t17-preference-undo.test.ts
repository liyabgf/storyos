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

test('T17 记住本书禁用表达→进入下次取材真实上下文；撤销后另一书仍隔离且下次取材不再带入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-t17-pref-')); const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm: any = { resolveRoute: () => ({ provider: 'fake-synthetic', model: 'fake-logic-model', reasoningEffort: 'low' }) }
  const explore = new ExploreService({ works, world, library } as any, llm, { maxConcurrentCandidates: 1, candidateCallTimeoutMs: 3000 })
  try {
    const A = works.createWork({ title: 'A 现实取材书' }).workId; const B = works.createWork({ title: 'B 另一书' }).workId
    works.saveParagraph(A, works.getSnapshot(A).chapters[0].paragraphs[0].id, '雨停在旧站台上。')
    const ban = '仿佛整个世界都安静了'
    const pref = library.rememberPreference(A, { kind: 'ban_expression', content: '本书禁用表达：' + ban })
    assert.ok(pref.opId, '记住偏好必须返回可撤销操作 ID')
    const contextFor = (workId: string, instruction: string) => { const plan = explore.resolvePlan(workId, { scope: 'direction', instruction }); return (explore as any).buildCandidateSharedContext(workId, plan, { candidateIdx: 0, versions: 1, instruction }).text as string }
    assert.equal(library.activePreferences(A).some((p: any) => p.id === pref.preferenceId), true)
    assert.equal(library.activePreferences(B).some((p: any) => p.id === pref.preferenceId), false)
    const beforeA = contextFor(A, '写一版雨停后的开头片段'); assert.ok(beforeA.includes('本书禁用表达：' + ban), '记住后本书下次取材上下文应包含该明确偏好'); assert.ok(beforeA.includes('【本轮生效的写作偏好'))
    const beforeB = contextFor(B, '写一版雨停后的开头片段'); assert.ok(!beforeB.includes(ban), '另一书取材上下文不得带 A 书偏好')
    const undone = works.undoOperation(pref.opId); assert.notEqual(undone.alreadyUndone, true, '首次撤销应实际回退'); assert.equal(undone.conflicts.length, 0)
    assert.equal(library.activePreferences(A).length, 0, '撤销后本书不再有生效的该偏好')
    const afterA = contextFor(A, '写一版雨停后的开头片段'); assert.ok(!afterA.includes(ban), '撤销后下一次取材不得再带入已撤回的禁用表达'); assert.ok(!afterA.includes('【本轮生效的写作偏好'))
    const again = works.undoOperation(pref.opId); assert.equal(again.alreadyUndone, true, '重复撤销仍可解释且不改写其他内容')
    assert.equal(works.getSnapshot(A).chapters[0].paragraphs[0].text, '雨停在旧站台上。')
  } finally { try { store.close() } catch {} rmSync(dir, { recursive: true, force: true }) }
})
