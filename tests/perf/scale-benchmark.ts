import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, cpus, totalmem, platform, arch, release } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { WorldService } from '../../src/domain/world-service.ts'

const CH=100, PARAS_PER=10, PEOPLE=300, RELS=2000
const dir=mkdtempSync(join(tmpdir(),'storyos-scale-'))
const peak=()=>process.memoryUsage().rss
let peakRss=peak(); const sample=()=>{ const r=peak(); if(r>peakRss) peakRss=r }
const pct=(arr:number[],p:number)=>{ const s=arr.slice().sort((a,b)=>a-b); return s[Math.min(s.length-1,Math.max(0,Math.ceil(p*s.length)-1))] }
const stat=(arr:number[])=>({n:arr.length,minMs:+Math.min(...arr).toFixed(3),p50Ms:+pct(arr,0.5).toFixed(3),p95Ms:+pct(arr,0.95).toFixed(3),maxMs:+Math.max(...arr).toFixed(3),meanMs:+(arr.reduce((a,b)=>a+b,0)/arr.length).toFixed(3)})
const now=()=>performance.now()
let store:any=null
try {
  sample()
  const tOpen=now(); store=new StoryStore({dataDir:dir}); const works=new WorkService(store); const world=new WorldService(works); const openMs=now()-tOpen
  // 纯合成、内存生成，不读取任何真实稿件。重号章节用于检验导入容错。
  const lines:string[]=['序言标记：这是一份纯合成的规模测试稿，人物与事件均不指向现实。','']
  for(let i=1;i<=CH;i++){
    const num=i===99?50:i
    lines.push('第'+num+'章 合成章'+i, '')
    for(let j=1;j<=PARAS_PER;j++){
      lines.push('合成正文标记'+i+'-'+j+'。这是用于规模测试的段落，窗外有灯塔的光，独有词'+i+'杠'+j+'藏在雨声里。她记得旧站台的风向，也记得信纸折痕。', '')
    }
  }
  const manuscript=lines.join('\r\n'); const bytes=Buffer.from('\uFEFF'+manuscript,'utf8')
  const tImport=now(); const imported=works.importWork({filename:'合成规模稿.txt',bytes}); const importMs=now()-tImport; const workId=imported.workId; sample()
  const tIndex=now(); const idx=works.processPendingSync(workId); const indexMs=now()-tIndex; sample()
  let snap=works.getSnapshot(workId)
  const allParas=snap.chapters.flatMap((c:any)=>c.paragraphs.map((p:any)=>({...p,chapterTitle:c.title})))
  const generated=allParas.filter((p:any)=>/^合成正文标记\d+-\d+。/.test(p.text))
  const markerCount=(m:string)=>allParas.filter((p:any)=>p.text.includes(m)).length
  const uiText={chapters:snap.chapters.length,paragraphs:allParas.length,generatedBodyParagraphs:generated.length,uniqueParagraphIds:new Set(allParas.map((p:any)=>p.id)).size,hasPreambleMarker:markerCount('序言标记：')===1,first:markerCount('合成正文标记1-1。')===1&&generated[0]?.text.startsWith('合成正文标记1-1。'),last:markerCount('合成正文标记100-10。')===1&&generated[generated.length-1]?.text.startsWith('合成正文标记100-10。'),midRandom:markerCount('合成正文标记57-6。')===1,duplicateHeadingBodiesBothPreserved:markerCount('合成正文标记98-1。')===1&&markerCount('合成正文标记99-1。')===1,noDuplicateGenerated:generated.length===CH*PARAS_PER&&new Set(generated.map((p:any)=>p.text)).size===CH*PARAS_PER}
  if(!uiText.hasPreambleMarker||!uiText.first||!uiText.last||!uiText.midRandom||!uiText.duplicateHeadingBodiesBothPreserved||!uiText.noDuplicateGenerated) throw new Error('fixture integrity assertion failed '+JSON.stringify(uiText))
  // 冷重开：关闭数据库后重新打开，测冷启动、首次回读、首次搜索
  store.close(); sample(); const tReopen=now(); store=new StoryStore({dataDir:dir}); const works2=new WorkService(store); const world2=new WorldService(works2); const tSnap=now(); snap=works2.getSnapshot(workId); const coldReopenMs=tSnap-tReopen; const firstSnapshotReadMs=now()-tSnap; sample()
  const searchQueries:string[]=[]
  for(let n=0;n<20;n++){ const i=1+((n*17+7)%100), j=1+((n*3+1)%10); searchQueries.push('独有词'+i+'杠'+j+'藏') }
  const tColdSearch=now(); const coldHit=works2.search(workId,'独有词57杠6藏'); const coldSearchMs=now()-tColdSearch; sample(); if(coldHit.results.length!==1||coldHit.results[0].text.indexOf('独有词57杠6')<0) throw new Error('cold search miss '+JSON.stringify({idx,coldHit:structuredClone(coldHit),ftsRowCount:(store as any).one('SELECT COUNT(*) AS n FROM paragraph_fts').n,para57:snap.chapters.flatMap((c:any)=>c.paragraphs).find((x:any)=>x.text.includes('合成正文标记57-6。'))?.text.slice(0,90)}).slice(0,1400))
  const warmSearch:number[]=[]; const warmCounts:number[]=[]; const warmDetails:any[]=[]; for(const q of searchQueries){ const t=now(); const s=works2.search(workId,q); warmSearch.push(now()-t); warmCounts.push(s.results.length); if(s.results.length!==1) warmDetails.push({q,count:s.results.length,texts:s.results.map((x:any)=>x.text.slice(0,110))}); sample() }
  const commonSearchSamples:number[]=[]; let commonResultCount=0; for(let n=0;n<20;n++){ const t=now(); const s=works2.search(workId,'灯塔的光'); commonSearchSamples.push(now()-t); commonResultCount=s.results.length; sample() }
  if(warmCounts.some(x=>x!==1)||commonResultCount<1) throw new Error('search result counts unexpected '+JSON.stringify({warmCounts,commonResultCount,warmDetails}))
  // 世界规模：300 人、2000 有向关系
  const tWorld=now(); const people:any[]=[]; for(let i=1;i<=PEOPLE;i++){ people.push(world2.createEntity(workId,{kind:'character',name:'合成人物'+i,summary:'规模测试用人物 '+i+'，只存在于合成夹具'})) } sample()
  const tRel=now(); for(let i=0;i<RELS;i++){ const from=people[i%PEOPLE].entityId; let to=people[(i*7+13)%PEOPLE].entityId; if(to===from) to=people[(i+1)%PEOPLE].entityId; world2.createRelation(workId,{fromId:from,toId:to,type:'合成关联'+(i%17),label:'第'+i+'条',data:{conditions:'合成条件'+(i%11),cost:'合成成本'+(i%5)}}) } sample(); const relationsSetupMs=now()-tRel; const worldSetupMs=now()-tWorld
  const worldCounts={entities:world2.listEntities(workId,'character').length,relations:world2.listRelations(workId).length}
  if(worldCounts.entities!==PEOPLE||worldCounts.relations!==RELS) throw new Error('world counts unexpected '+JSON.stringify(worldCounts))
  const tGraphCold=now(); const graph0=world2.getGraph(workId,'characters'); const graphColdMs=now()-tGraphCold; sample(); if(graph0.entities.length!==PEOPLE||graph0.relations.length!==RELS) throw new Error('graph counts unexpected '+JSON.stringify({e:graph0.entities.length,r:graph0.relations.length}))
  const graphWarm:number[]=[]; for(let n=0;n<20;n++){ const t=now(); world2.getGraph(workId,'characters'); graphWarm.push(now()-t); sample() }
  // 编辑持久化延迟：20 次保存，随后索引更新并定位新词；每次编辑前后核对版本与保留旧内容
  const targetMap=new Map<string,any>(generated.map((p:any)=>[(p.text.match(/^合成正文标记\d+-\d+。/)||[''])[0],p])); const saveLat:number[]=[]; const idxLat:number[]=[]; const totalEditLat:number[]=[]; const locateLat:number[]=[]; const editChecks:any[]=[]
  for(let n=0;n<20;n++){
    const i=n+1, j=1; const old=targetMap.get(('合成正文标记'+i+'-'+j+'。')); if(!old) throw new Error('edit target missing '+i)
    const newText=old.text+'编辑追记'+n+'。'; const t=now(); const saved=works2.saveParagraph(workId,old.id,newText,{expectedVersion:old.version}); saveLat.push(now()-t); sample()
    const staleBefore=(works2.search(workId,'编辑追记'+n).results.length)
    const tIdx=now(); const ir=works2.processPendingSync(workId); idxLat.push(now()-tIdx); sample()
    const tLoc=now(); const hit=works2.search(workId,'编辑追记'+n); locateLat.push(now()-tLoc); totalEditLat.push(saveLat[saveLat.length-1]+idxLat[idxLat.length-1]); sample()
    if(saved.version!==old.version+1||staleBefore!==0||ir.synced!==1||hit.results.length!==1||hit.results[0].version!==saved.version) throw new Error('edit verification failed '+JSON.stringify({n,staleBefore,ir,hitCount:hit.results.length,version:saved.version}))
    editChecks.push({paragraph:n,versionAfter:saved.version,editPlusIndexMs:+(saveLat[saveLat.length-1]+idxLat[idxLat.length-1]).toFixed(3),locateMs:+locateLat[locateLat.length-1].toFixed(3)})
  }
  // 导出：文本/原件格式与开放 JSON；核对体积与合成标记不丢失
  const tEx=now(); const exp=works2.exportWork(workId); const exportMs=now()-tEx; sample(); const expBytes=Buffer.from(exp.bytes); const tJson=now(); const open=works2.exportOpenFormat(workId); const jsonOut=JSON.stringify(open); const exportOpenMs=now()-tJson; sample()
  if(!expBytes.toString('utf8').includes('编辑追记19。')||!jsonOut.includes('编辑追记19。')) throw new Error('export missing edited text')
  const result={case:'T23 synthetic scale benchmark',note:'本地进程内真实 StoryStore/WorkService/WorldService，同步写入与 FTS5；非 UI 渲染/非网络。纯合成夹具，临时目录自动清理。搜索/保存为服务层延迟，不等同浏览器编辑到可见呈现。' ,environment:{node:process.version,platform:platform(),arch:arch(),osRelease:release(),cpuModel:cpus()[0]?.model??'unknown',cpuCount:cpus().length,totalMemMiB:+(totalmem()/1048576).toFixed(0)},fixture:{chaptersTarget:CH,paragraphsPerChapter:PARAS_PER,generatedBodyParagraphs:CH*PARAS_PER,people:PEOPLE,relations:RELS,includesPreamble:true,duplicateChapterNumberIncluded:true,manuscriptBytes:bytes.length},integrity:uiText,timingsMs:{openFreshDb:openMs,importMs:+importMs.toFixed(3),index1001PendingMs:+indexMs.toFixed(3),coldReopenPlusSnapshot:coldReopenMs,firstSnapshotReadAfterReopen:firstSnapshotReadMs,coldFirstSearch:coldSearchMs,warmUniqueSearch:stat(warmSearch),commonPhraseSearch:stat(commonSearchSamples),graphColdAfterWorldLoad:graphColdMs,graphWarm:stat(graphWarm),saveParagraph:stat(saveLat),indexOneParagraph:stat(idxLat),savePlusIndex:stat(totalEditLat),searchAfterEdit:stat(locateLat),worldCreationTotal:worldSetupMs,relations2000Creation:relationsSetupMs,exportWorkText:exportMs,exportOpenFormatJson:exportOpenMs},indexCounts:{initialSync:idx,coldHitCount:coldHit.results.length,commonResultCount},worldCounts,memory:{peakRssMiB:+(peakRss/1048576).toFixed(1),resourceUsageMaxRss:process.resourceUsage().maxRSS,note:'peakRss 为进程采样；resourceUsage().maxRSS 原始值按 Node 文档为 KB' },export:{bytes:expBytes.length,sha256:createHash('sha256').update(expBytes).digest('hex'),openJsonChars:jsonOut.length,editedMarkerPresent:true},editChecks,targetsSuggested:{indexedSearchToFirstScreenP95Ms:1000,editToRenderP95Ms:100}}
  console.log(JSON.stringify(result,null,2))
} finally { try{store?.close()}catch{}; rmSync(dir,{recursive:true,force:true}) }
