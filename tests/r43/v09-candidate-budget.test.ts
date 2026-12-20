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
import { FakeLlm } from '../helpers/fake-llm.ts'
import { LlmClient } from '../../src/host/llm-client.ts'

function setup(handler: (input: any, idx: number) => any, config: any = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r431-cand-budget-'))
  const store = new StoryStore({ dataDir: dir }); const works = new WorkService(store); const world = new WorldService(works); const library = new LibraryService(works)
  const llm = new FakeLlm(handler); const explore = new ExploreService({ works, world, library }, llm as any, { ...config })
  const w = works.createWork({ title: '续写预算回归（合成）' }); works.saveParagraph(w.workId, w.paragraphId, '第一章已有收束原文。')
  const ch2 = works.createChapter(w.workId, { title: '第二章 续写' }).chapterId
  const done = () => { try { explore.cancelAll() } catch {}; try { store.close() } catch {}; rmSync(dir, { recursive: true, force: true }) }
  return { store, works, world, library, llm, explore, w, ch2, done }
}

test('V09 费用快照不被宿主后续复用usage污染：流返回后外部改usage，候选/报告仍与逐次落库一致', async () => {
  const shared:any={inputTokens:100,outputTokens:20,totalTokens:120}; let runtime:any
  const ctx={ get:(name:string)=> name==='llm'?runtime:name==='agentDefaultModel'?{currentSelection:()=>({provider:'fake',model:'fake'})}:undefined }
  runtime={ stream: async function*(){ yield {type:'usage',usage:shared}; yield {type:'block-end',block:{type:'text',text:'ok'}}; yield {type:'finish',reason:{kind:'stop'}}; setTimeout(()=>{shared.inputTokens=9999;shared.outputTokens=9999;shared.totalTokens=19998},0) } }
  const c=new LlmClient(ctx,{provider:'fake',model:'fake'}); const out=await c.complete({system:'s',messages:[]})
  await new Promise(r=>setTimeout(r,10)); assert.deepEqual(out.usage,{inputTokens:100,outputTokens:20,totalTokens:120},'返回的是本次结束时的独立快照'); assert.equal(shared.totalTokens,19998,'模拟宿主之后确实复用了底层对象，但不能回写本次回执')
})