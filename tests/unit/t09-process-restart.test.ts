import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
test('T09 真子进程 SIGKILL 后重开：运行中候选对账 unknown，不自动重派、不写正文，重复对账幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-t09-proc-')); const ready = join(dir, '..', 't09-ready-' + Math.random().toString(36).slice(2) + '.json'); let store: any = null
  try {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/t09-hang-child.ts', dir, ready], { cwd: process.cwd(), stdio: 'ignore' })
    const deadline = Date.now() + 12000; while (!existsSync(ready) && Date.now() < deadline) { if (child.exitCode !== null) break; await new Promise(r => setTimeout(r, 30)) }
    assert.ok(existsSync(ready), '子进程须已发起并悬挂于候选调用'); const state = JSON.parse(readFileSync(ready, 'utf8'))
    child.kill('SIGKILL'); await new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', () => resolve()) }); assert.equal(child.signalCode, 'SIGKILL')
    store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
    const before = store.one('SELECT status,phase FROM candidates WHERE id=?', state.candidateId); assert.equal(before.status, 'running')
    const beforeHead = works.getSnapshot(state.workId).headRevision.number; let calls = 0; const llm = new FakeLlm(() => { calls++; return '' })
    const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 1, candidateCallTimeoutMs: 180000 }); const rec = explore.reconcileInterrupted(); assert.equal(rec.candidates, 1); assert.equal(calls, 0)
    await new Promise(r => setTimeout(r, 150)); const c = store.one('SELECT status,error_code,phase FROM candidates WHERE id=?', state.candidateId); assert.equal(c.status, 'unknown'); assert.equal(c.error_code, 'INTERRUPTED'); assert.equal(c.phase, 'working'); assert.equal(calls, 0, '对账不得幕后重新派发')
    const snap = works.getSnapshot(state.workId); assert.equal(snap.chapters[0].paragraphs.find((p: any) => p.id === snap.chapters[0].paragraphs[0].id).text, state.base); assert.equal(snap.headRevision.number, beforeHead)
    const b = store.one('SELECT status FROM batches WHERE id=?', state.batchId); assert.equal(b.status, 'unknown'); assert.throws(() => explore.adoptCandidate(state.candidateId, { mode: 'full' }), /这一版没有可采用|CANDIDATE_NOT_READY|CANDIDATE_NOT_FOUND|unknown|未知|候选/i)
    const again = explore.reconcileInterrupted(); assert.equal(again.candidates, 0); assert.equal(calls, 0); const c2 = store.one('SELECT status,error_code FROM candidates WHERE id=?', state.candidateId); assert.equal(c2.status, 'unknown'); assert.equal(c2.error_code, 'INTERRUPTED'); assert.equal(store.integrityCheck(), 'ok')
  } finally { try { store?.close() } catch {} rmSync(dir, { recursive: true, force: true }); try { rmSync(ready, { force: true }) } catch {} }
})