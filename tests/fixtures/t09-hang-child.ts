import { writeFileSync } from 'node:fs'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
import { ExploreService } from '../../src/host/explore-service.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'
const dir = process.argv[2], ready = process.argv[3]; if (!dir || !ready) throw new Error('missing paths')
const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
const llm = new FakeLlm((input: any) => { const p = String(input.purpose || ''); if (p === 'storyos_candidate_agent') return { hang: true }; return '' })
const explore = new ExploreService({ works, world, library }, llm as any, { maxConcurrentCandidates: 1, candidateCallTimeoutMs: 180000 })
const w = works.createWork({ title: 'T09 真进程中断合成' }); const base = '原稿仍在这里。'; works.saveParagraph(w.workId, w.paragraphId, base)
const { batch } = explore.createBatch({ workId: w.workId, scope: 'paragraph', targetParagraphId: w.paragraphId, versions: 1, instruction: '只生成候选，不写正文' })
const timer = setInterval(() => { const c = store.one('SELECT id,status,phase FROM candidates WHERE batch_id=?', batch.id); if (c?.status === 'running') { clearInterval(timer); writeFileSync(ready, JSON.stringify({ workId: w.workId, batchId: batch.id, candidateId: c.id, phase: c.phase, base })) } }, 10)