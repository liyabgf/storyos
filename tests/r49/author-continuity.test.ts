import test from 'node:test'
import assert from 'node:assert/strict'
import { fresh, scrub, makeRuntime, makeWorkConv, R49Llm, sendChat } from './helpers.ts'

function book(t:TestContext) {
  const dir=fresh(), llm=new R49Llm()
  const rt=makeRuntime(dir,llm,{r45Standalone:false})
  t.after(()=>{rt.cleanup();scrub(dir)})
  const {wid,conv}=makeWorkConv(rt)
  const draw=(name:string)=>rt.proposals.propose(wid,{conversationId:conv,title:name,items:[
    {kind:'entity',name,entityKind:'character',ref:'a'},
    {kind:'entity',name:name+'的邻居',entityKind:'character',ref:'b'},
    {kind:'relation',type:'认识',fromRef:'a',toRef:'b'}
  ]})
  const call=async(name:string,args:any)=>{
    llm.chatQueue.push({text:'',toolCalls:[{id:'call1',name,arguments:JSON.stringify(args)}]},{text:'本轮回复。'})
    const {run}=await sendChat(rt,{workId:wid,conversationId:conv,text:'画出这组关系'})
    return run
  }
  return {wid,conv,rt,llm,draw,call}
}
type TestContext = import('node:test').TestContext

test('已保存的下一句不能被上一窗口的过期回执清空',t=>{
  const {rt,conv}=book(t)
  const key='r49:chat:'+conv
  const a=rt.agent.saveChatDraft(key,'第一句',null)
  rt.agent.saveChatDraft(key,'第二句',a.updatedAt)
  assert.throws(()=>rt.agent.saveChatDraft(key,'',a.updatedAt),/另一窗口/)
  assert.equal(rt.agent.listChatDrafts()[0].value,'第二句')
})

test('暂存结构只有草图，正式采用时才出现正式节点',async t=>{
  const {rt,wid,call}=book(t)
  const out=await call('storyos_build_structure',{apply:false,items:[{kind:'entity',name:'庄夏',entityKind:'character'}]})
  assert.equal(out.pendingActions.length,0)
  assert.equal(rt.proposals.list(wid)[0].status,'open')
  assert.equal(rt.world.getGraph(wid).entities.length,0)
  assert.doesNotMatch(out.message.content,/已把作品结构写入/)
})

test('确认采用绑定卡片生成时的草图，下一轮不再收到过期等待说明',async t=>{
  const {rt,llm,wid,conv,draw,call}=book(t)
  const a=draw('甲')
  const run=await call('storyos_apply_structure',{})
  const card=run.pendingActions[0]
  assert.match(card.title,/甲/)
  const b=draw('乙')
  await rt.agent.confirmAuthorAction(card.actionId)
  assert.equal(rt.proposals.get(a.proposalId).status,'applied')
  assert.equal(rt.proposals.get(b.proposalId).status,'open')
  const turn=rt.agent.thread(conv,{workId:wid}).messages.at(-1)
  assert.equal(turn.actions[0].status,'executed')
  assert.equal(rt.agent.getRun(run.id).meta.outcome.awaitingAuthor,false)
  await sendChat(rt,{workId:wid,conversationId:conv,text:'继续讨论'})
  assert.doesNotMatch(JSON.stringify(llm.receiverLog.at(-1)?.request.messages),/〔等待你确认/)
})

test('旧确认不能把后来新增的人物写进去',async t=>{
  const {rt,wid,draw,call}=book(t)
  const p=draw('甲')
  const run=await call('storyos_apply_structure',{proposalId:p.proposalId})
  rt.proposals.amend(p.proposalId,{add:[{kind:'entity',entityKind:'character',name:'未选的角色'}]})
  await assert.rejects(rt.agent.confirmAuthorAction(run.pendingActions[0].actionId),/更新/)
  assert.equal(rt.world.getGraph(wid).entities.length,0)
})

test('分次采用后只撤销关系，再采用沿用原人物',t=>{
  const {rt,wid,draw}=book(t)
  const p=draw('甲'), ids=p.items.map((i:any)=>i.itemId)
  const accept=(itemIds:string[])=>rt.proposals.apply(p.proposalId,{itemIds})
  accept(ids.slice(0,2))
  const before=rt.world.getGraph(wid).entities.map((x:any)=>x.id)
  const op=accept([ids[2]])
  rt.works.undoOperation(op.opId)
  assert.deepEqual(rt.proposals.get(p.proposalId).items.map((i:any)=>i.status),['applied','applied','proposed'])
  accept(ids)
  assert.deepEqual(rt.world.getGraph(wid).entities.map((x:any)=>x.id),before)
  assert.equal(rt.world.getGraph(wid).relations.length,1)
})
