import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCandidateOutput } from '../../src/host/explore-service.ts'
const plan=(ids:string[])=>({targets:ids.map((paragraphId,i)=>({paragraphId,chapterId:'c',version:2,text:'原文'+i,orderIndex:i+1})),anchorChapterId:'c',anchorAfterParagraphId:ids.at(-1)!,rewrite:true,scope:'paragraph'})
test('V19真实回归：唯一目标 ID 被模型抄错一位时归一并保留原文，不拒绝可用候选',()=>{
  const actual='p_1c244e33effc4c9d81ca', typo='p_1c244e33effc4c9d41ca'
  assert.equal(typo.length,actual.length);assert.equal([...typo].filter((c,i)=>c!==actual[i]).length,1)
  const raw=JSON.stringify({paragraphs:[{targetId:typo,text:'真实候选正文。'}],note:'合成复现'})
  const parsed=normalizeCandidateOutput(raw,plan([actual]))
  assert.equal(parsed.text,'真实候选正文。');assert.deepEqual(parsed.paragraphs,[{targetId:actual,text:'真实候选正文。'}]);assert.equal(parsed.raw,raw)
})
test('V19保护边界：差两位、长度不同、外部目标绝不猜改；多目标不得只写一个',()=>{
  const a='p_1c244e33effc4c9d81ca'
  for(const wrong of ['p_1c244e33effc4c9d41cb','p_1c244e33effc4c9d81c','p_x','ent_other']) assert.throws(()=>normalizeCandidateOutput(JSON.stringify({paragraphs:[{targetId:wrong,text:'越界。'}]}),plan([a])),/不在本任务范围|CANDIDATE_OUT_OF_SCOPE/)
  assert.throws(()=>normalizeCandidateOutput(JSON.stringify({paragraphs:[{targetId:'p_other000000000000001',text:'越界。'}]}),plan([a,'p_other000000000000002'])),/不在本任务范围|CANDIDATE_OUT_OF_SCOPE/)
  assert.throws(()=>normalizeCandidateOutput(JSON.stringify({paragraphs:[{targetId:'p_1c244e33effc4c9d81cb',text:'越界。'}]}),plan([a,'p_1c244e33effc4c9d81cb'])),/重复写入|遗漏了指定改写范围/)
  assert.throws(()=>normalizeCandidateOutput(JSON.stringify({paragraphs:[{targetId:'p_1c244e33effc4c9d81ca',text:'x'},{targetId:'p_1c244e33effc4c9d81cb',text:'y'}]}),plan([a])),/不在本任务范围|重复写入/)
})