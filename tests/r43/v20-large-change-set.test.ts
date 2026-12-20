import test from 'node:test'
import assert from 'node:assert/strict'
import { makeR43Harness } from './r43-harness.ts'
import { compactChangeGroupsForPrompt } from '../../src/domain/r431-story-change.ts'
import { buildReadTools } from '../../src/host/read-tools.ts'
import { LibraryService } from '../../src/domain/library-service.ts'

test('V20 大书净变化仅压缩模型输入：有界、标明明细省略、保留真实更新优先并限制长值', () => {
  const groups:any[]=[]
  for(let i=0;i<300;i++) groups.push({table:i%2?'paragraphs':'relations',id:'id_'+i,label:'项'+i,fields:[{field:'text',fieldLabel:'正文',before:null,after:'初'.repeat(1200)}],firstSeq:i,lastSeq:i})
  const updated={table:'entities',id:'key',label:'关键调整',fields:[{field:'text',fieldLabel:'正文',before:'旧'.repeat(500),after:'新'.repeat(500)}],firstSeq:10000,lastSeq:10000}
  groups.push(updated)
  const raw=JSON.stringify(groups).length; const compact:any=compactChangeGroupsForPrompt(groups,12000)
  assert.ok(raw>200000); assert.equal(compact.bounded,true); assert.equal(compact.totalGroups,301); assert.ok(compact.includedGroups>0&&compact.includedGroups<301); assert.equal(compact.includedGroups+compact.omittedGroups,301); assert.ok(JSON.stringify(compact).length<=12000); assert.equal(compact.groups[0].id,'key','作者真实更新优先保留'); assert.ok(String(compact.groups[0].fields[0].before).length<=160); assert.match(compact.notice,/不得声称已读|不可把省略当作没有变化/); assert.ok(compact.byTable.some((x:any)=>x.table==='entities'&&x.groups===1))
  const small=[{table:'entities',id:'x',label:'x',fields:[{field:'name',before:'a',after:'b'}]}]; assert.deepEqual(compactChangeGroupsForPrompt(small),small,'小样本不改变原提示材料')
})

test('V20 真实调用路径遇到超大历史差异时提示有界且仍按逐字原文核验影响、不写正式状态', async () => {
  const h=makeR43Harness({config:{combinedPromptMaxChars:12000}}); try {
    const w=h.works.createWork({title:'大书压缩回归（合成）'}); const wid=w.workId
    for(let i=0;i<18;i++){ const ch=h.works.createChapter(wid,{title:'章'+i}).chapterId; h.works.addParagraph(wid,ch,{text:'潮'.repeat(800)+'末句实证'+i+'。'}) }
    const body=h.works.getSnapshot(wid).chapters.at(-1).paragraphs[0]
    const ent=h.world.createEntity(wid,{kind:'event',name:'亮灯',data:{day:'周五'}}).entityId; h.world.updateEntity(wid,ent,{data:{day:'周四'}})
    const full=h.r43.changes.netChanges(wid,{sinceSeq:0}); const rawGroupChars=JSON.stringify(full.groups).length; assert.ok(rawGroupChars>12000, "测试须真实超过所配置的输入上限")
    let promptSeen=''; h.queue.push((input:any)=>{ promptSeen=JSON.stringify(input.messages); return JSON.stringify({summary:'只认有据变化',impacts:[{title:'有据一项',claim:'灯改到周四，对末段的判断仍需查证。',kind:'doubt',basis:[{paragraphId:body.id,quote:'末句实证'+17+'。'}],alternatives:['保留原稿'],confidence:'possible',opportunity:false}],uncertainties:[],noMaterialImpact:false}) })
    const res=await h.r43.changes.inferCombinedChanges(wid,{sinceSeq:0,question:'这两类材料合看，哪些解释仍可成立？'})
    assert.equal(res.status,'done'); assert.equal(res.impacts.length,1); assert.equal(res.impacts[0].basis[0].paragraphId,body.id); assert.ok(res.net.groups.bounded); assert.equal(res.net.groups.totalGroups,full.groups.length); assert.ok(promptSeen.length<50000,'不再把>5万差异原样送入模型'); assert.match(promptSeen,/原始净变化超出单次模型输入上限/); assert.ok(h.r43.changes.getAnalysis(res.analysisId).base.groups.length===full.groups.length,'完整净变化仍保留本地审计')
    assert.equal(h.store.one('SELECT COUNT(*) n FROM operations WHERE work_id=?',wid).n,full.toSeq+0,'联合推演默认零正式写入（操作数只等于作者准备动作）')
  } finally { h.close() }
})
test('V20 密集图的因果只读回查不把数百条普通关联全灌入上下文：保留总数和截断提示、真正因果链仍返回', async () => {
  const h=makeR43Harness(); try {
    const w=h.works.createWork({title:'密集图回查界限（合成）'}); const wid=w.workId; h.works.saveParagraph(wid,w.paragraphId,'密集关系仍需逐条来源。')
    const a=h.world.createEntity(wid,{kind:'character',name:'甲'}).entityId; const b=h.world.createEntity(wid,{kind:'character',name:'乙'}).entityId
    for(let i=0;i<70;i++) h.world.createRelation(wid,{fromId:a,toId:b,type:'潮线往来'+i,semantic:'association',directed:true})
    const tool=buildReadTools({works:h.works,world:h.world,library:new LibraryService(h.works)} as any,wid,{role:'lead'}).find((t:any)=>t.name==='storyos_trace_causal_chain')!
    const res:any=await tool.handler({effectName:'甲'}); assert.equal(res.found,true); assert.equal(res.trace.activeAssociationsTotal,70); assert.equal(res.trace.activeAssociations.length,32); assert.equal(res.trace.omittedAssociations,38); assert.equal(res.trace.truncated,true); assert.match(res.trace.truncationNote,/不表示无关系/); assert.ok(JSON.stringify(res).length<30000,'结构化预览有界，保留可核对总数额外信息')
  } finally { h.close() }
})
test('V20 联合推演最后预算用于收束：前三轮工具调查后末轮关闭工具、实际交付可核验JSON且总调用不超上限', async () => {
  const h=makeR43Harness(); try {
    const w=h.works.createWork({title:'末轮收束回归（合成）'}); h.works.saveParagraph(w.workId,w.paragraphId,'门还在，风从缝里进来。')
    const seen:any[]=[]; for(let i=0;i<3;i++) h.queue.push((input:any)=>{seen.push({tools:input.tools?.length||0,system:input.system}); return {toolCalls:[{id:'q'+i,name:'storyos_find_text',arguments:JSON.stringify({query:'门'})}]}})
    h.queue.push((input:any)=>{seen.push({tools:input.tools?.length||0,system:input.system,lastMessage:JSON.stringify(input.messages.at(-1)?.content||'')}); return JSON.stringify({summary:'只确认原文',impacts:[{title:'门仍关着',claim:'原文明确写门还在，风从缝里进来，不能据此推断门已打开。',kind:'doubt',basis:[{paragraphId:w.paragraphId,quote:'门还在，风从缝里进来。'}],alternatives:['保留原稿'],confidence:'possible',opportunity:false}],uncertainties:[],noMaterialImpact:false})})
    const res=await h.r43.changes.inferCombinedChanges(w.workId,{sinceSeq:0,question:'只据实际原文说明门的可核实状态，不改正文。'}); assert.equal(h.llm.calls[0].input.maxTokens,8000,'联合推演结构化输出预算足够容纳较长有据JSON'); assert.equal(res.status,'done'); assert.equal(res.modelCalls,4); assert.equal(seen.length,4); assert.equal(seen[3].tools,0,'最后一轮只用于收束，不再开放工具'); assert.match(seen[3].system,/【最后一轮 · 工具已关闭】/); assert.match(seen[3].lastMessage,/不再请求工具/); assert.equal(res.impacts.length,1); assert.equal(res.impacts[0].basis[0].paragraphId,w.paragraphId); assert.equal(h.llm.calls.length,4,'未追加隐藏调用')
  } finally { h.close() }
})