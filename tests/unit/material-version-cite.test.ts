import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { LibraryService } from '../../src/domain/library-service.ts'
test('T17 明确查看的历史资料版本被引用时写入该旧版正文并记录旧版，不静默替换为现行版；无版本仍取现行',()=>{
 const dir=mkdtempSync(join(tmpdir(),'storyos-mvcite-'));const store=new StoryStore({dataDir:dir});try{const works=new WorkService(store),library=new LibraryService(works);const w=works.createWork({title:'历史资料引用合成'});const m=library.addMaterial({workId:w.workId,title:'盐路旧记',kind:'note',body:'旧版：盐从北边来。\n旧版第二行。'}).material;const up=library.updateMaterial(m.id,{title:'盐路新记',body:'新版：盐从南边来。\n新版第二行。'});assert.equal(up.version,2)
 const old=library.citeIntoParagraph(w.workId,m.id,{chapterId:w.chapterId,mode:'full',version:1});assert.equal(old.materialVersion,1);let paras=works.getSnapshot(w.workId).chapters.flatMap((c:any)=>c.paragraphs);let p=paras.find((x:any)=>x.id===old.paragraphId);assert.equal(p.text,'旧版：盐从北边来。\n旧版第二行。');assert.equal(p.origin,'material_reference');let us=library.listUsages(w.workId);let u=us.find((x:any)=>x.id===old.usageId);assert.equal(u.materialVersion,1);assert.equal(u.versionTitle,'盐路旧记');assert.equal(u.versionBody,'旧版：盐从北边来。\n旧版第二行。');assert.ok(u.location.note.includes('历史版本 v1'))
 const oldEx=library.citeIntoParagraph(w.workId,m.id,{chapterId:w.chapterId,mode:'excerpt',version:1});assert.equal(oldEx.materialVersion,1);p=works.getSnapshot(w.workId).chapters.flatMap((c:any)=>c.paragraphs).find((x:any)=>x.id===oldEx.paragraphId);assert.equal(p.text,'旧版：盐从北边来。\n旧版第二行。'.slice(0,120))
 const cur=library.citeIntoParagraph(w.workId,m.id,{chapterId:w.chapterId,mode:'excerpt'});assert.equal(cur.materialVersion,2);p=works.getSnapshot(w.workId).chapters.flatMap((c:any)=>c.paragraphs).find((x:any)=>x.id===cur.paragraphId);assert.ok(p.text.startsWith('新版：盐从南边来。'))
 const countBefore=works.getSnapshot(w.workId).chapters.flatMap((c:any)=>c.paragraphs).length;assert.throws(()=>library.citeIntoParagraph(w.workId,m.id,{chapterId:w.chapterId,mode:'full',version:99}),(e:any)=>e.code==='VERSION_NOT_FOUND');assert.equal(works.getSnapshot(w.workId).chapters.flatMap((c:any)=>c.paragraphs).length,countBefore)
 }finally{try{store.close()}catch{};rmSync(dir,{recursive:true,force:true})}
})
