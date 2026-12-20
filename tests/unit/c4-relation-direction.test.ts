import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {relationKind,relationKindLabel,relationShortLabel,relationGlyph,relationVisual,arrowGeometry} from '../../src/client/relation-view.ts'
import {StoryStore} from '../../src/domain/store.ts'
import {WorkService} from '../../src/domain/work-service.ts'
import {WorldService} from '../../src/domain/world-service.ts'

test('C4 关系呈现三态：有向因果/有向普通关联/无向均可见区分，无向不冒充因果',()=>{
 const causal={directed:true,semantic:'causal',type:'迫使',label:'被迫变卖'},assoc={directed:true,semantic:'association',type:'联系',label:'常去'},undir={directed:false,semantic:'causal',type:'相似',label:'像旧人'},legacy={directed:1,type:'旧识'}
 assert.equal(relationKind(causal),'causal');assert.equal(relationKind(assoc),'association');assert.equal(relationKind(undir),'undirected');assert.equal(relationKind(legacy),'association','旧边语义不明按普通关联')
 const vc=relationVisual(causal),va=relationVisual(assoc),vu=relationVisual(undir);assert.equal(vc.arrow,true);assert.equal(vc.marker,'filled-triangle');assert.equal(vc.dash,undefined);assert.equal(va.arrow,true);assert.equal(va.marker,'open-chevron');assert.equal(va.dash,undefined);assert.equal(vu.arrow,false);assert.equal(vu.marker,'none');assert.ok(vu.dash&&vu.dash.length>0,'无向虚线');assert.notEqual(vc.stroke,va.stroke);assert.ok(vc.width>va.width)
 assert.ok(relationGlyph('causal','周叔','林禾').includes('原因 → 结果'));assert.ok(relationGlyph('association','林禾','照相馆').includes('有向关联'));assert.ok(relationGlyph('undirected','甲','乙').includes('无向')&&relationGlyph('undirected','甲','乙').includes('不作因果'))
 assert.equal(relationKindLabel('undirected'),'无向关系');assert.equal(relationShortLabel('causal'),'因果')
 const a={x:100,y:100},b={x:300,y:100};const g=arrowGeometry(a,b,'causal'),rev=arrowGeometry(b,a,'association');assert.ok(g&&rev);assert.ok(g.tip.x>100&&g.tip.x<300);assert.equal(g.tip.y,100);assert.ok(g.wings.some(p=>p.y<100)&&g.wings.some(p=>p.y>100),'实心三角在轴线两侧');assert.ok(rev.tip.x<300&&rev.tip.x>100,'交换端点后箭头反向位于新线段上');assert.equal(g.wings[0].x,g.wings[1].x);assert.equal(arrowGeometry(a,a,'causal'),null);assert.notEqual(g.points,rev.points)
})

test('C4 关系可自由改端点/交换方向、有向因果条件、无向普通关联；每次修改可撤销复读',()=>{
 const dir=mkdtempSync(join(tmpdir(),'storyos-c4-rel-'));const store=new StoryStore({dataDir:dir});try{const works=new WorkService(store),world=new WorldService(works);const w=works.createWork({title:'C4 关系方向编辑合成'});const linhe=world.createEntity(w.workId,{kind:'character',name:'林禾'}).entityId;const place=world.createEntity(w.workId,{kind:'location',name:'退潮照相馆'}).entityId;const zhou=world.createEntity(w.workId,{kind:'character',name:'周叔'}).entityId
  // 从地点一侧选中也可把人物作为起点：保存由表单传 from/to，不依赖点击顺序。
  const created=world.createRelation(w.workId,{fromId:linhe,toId:place,type:'联系',label:'常去',directed:true,semantic:'association'});const rid=created.relationId;assert.equal(world.listRelations(w.workId)[0].fromId,linhe)
  const edit1=world.updateRelation(w.workId,rid,{fromId:place,toId:linhe,type:'常去',label:'她常去的地点',directed:true,semantic:'association'});assert.ok(edit1.opId);let r=world.listRelations(w.workId)[0];assert.equal(r.fromId,place);assert.equal(r.toId,linhe);assert.equal(r.directed,1);assert.equal(r.semantic,'association');assert.equal(r.label,'她常去的地点')
  works.undoOperation(edit1.opId,{id:'undo_swap_c4'});r=world.listRelations(w.workId)[0];assert.equal(r.fromId,linhe);assert.equal(r.toId,place);assert.equal(r.label,'常去')
  // 修改为明确因果及条件/后果，有向关系在 UI 箭头方向为周叔→林禾。
  const edit2=world.updateRelation(w.workId,rid,{fromId:zhou,toId:linhe,type:'迫使',label:'被迫变卖',directed:true,semantic:'causal',data:{conditions:'周叔欠下修钟债务',consequences:'第三幕林禾接手',cost:'失去照相馆'}});r=world.listRelations(w.workId)[0];assert.equal(r.fromId,zhou);assert.equal(r.toId,linhe);assert.equal(r.semantic,'causal');assert.equal(r.directed,1);assert.equal(r.data.conditions,'周叔欠下修钟债务');assert.equal(r.data.consequences,'第三幕林禾接手');assert.equal(relationKind(r),'causal')
  works.undoOperation(edit2.opId,{id:'undo_causal_c4'});r=world.listRelations(w.workId)[0];assert.equal(r.semantic,'association');assert.equal(r.fromId,linhe);assert.equal(r.type,'联系');assert.equal(r.label,'常去');assert.equal(r.data.conditions,undefined);assert.equal(r.directed,1)
  // 无向关系存0；即使旧数据带causal也按无向显示且不进入有向因果视觉。
  const edit3=world.updateRelation(w.workId,rid,{directed:false,semantic:'association',label:'互相常去'});r=world.listRelations(w.workId)[0];assert.equal(r.directed,0);assert.equal(relationKind(r),'undirected');assert.equal(relationVisual(r).arrow,false);works.undoOperation(edit3.opId,{id:'undo_undirected_c4'});assert.equal(world.listRelations(w.workId)[0].directed,1)
  // 删除亦可由同一操作栈撤销恢复，不只是内存界面隐藏。
  const del=world.deleteRelation(w.workId,rid);assert.equal(world.listRelations(w.workId).length,0);works.undoOperation(del.opId,{id:'undo_delete_c4'});assert.equal(world.listRelations(w.workId).length,1);assert.equal(world.listRelations(w.workId)[0].id,rid)
 }finally{store.close();rmSync(dir,{recursive:true,force:true})}})
