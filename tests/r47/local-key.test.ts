import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync, existsSync, writeFileSync, mkdirSync, statSync, copyFileSync, renameSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StandaloneModelClient } from '../../src/standalone/model-client.ts'
const freshDir=(p='storyos-key-test-')=>mkdtempSync(join(tmpdir(),p)); const removeDir=(d: string)=>{try{rmSync(d,{recursive:true,force:true})}catch{}}
import { spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
const key = 'synthetic-local-test-47-key'
test('本机密钥绑定地址和数据目录；无系统助手，跨目录和篡改不能复用，异常保存不丢失原数据', t => {
  const dir=freshDir('keys-test-')
  t.after(()=>removeDir(dir))
  const env={HOME:dir,LOCALAPPDATA:dir}
  const a=join(dir,'a'), b=join(dir,'b')
  mkdirSync(a); mkdirSync(b)
  const config=join(a,'model-config.json')
  const cfg={baseUrl:'https://example.invalid/v1', model:'fake'}
  const make=(dataDir=a)=>new StandaloneModelClient({env,dataDir})
  writeFileSync(config,JSON.stringify({...cfg,keyBinding:'a'.repeat(64)}))
  let c=make()
  assert.equal(c.status().keyNotice,'legacy')
  assert.equal(c.status().model,'fake')
  assert.equal(c.status().configured,false)
  assert.ok(!existsSync(join(dir,'.local')))
  assert.throws(()=>c.saveLocalKey({...cfg,apiKey:' '}))
  const st=c.saveLocalKey({...cfg,apiKey:key})
  assert.equal(st.keyStorage,'local-encrypted')
  assert.equal(JSON.stringify(st).includes(key),false)
  c.configure({...cfg,model:'fake-b'})
  assert.equal(make().status().configured,true)
  const saved=readFileSync(config,'utf8')
  assert.ok(!saved.includes(key))
  assert.equal(JSON.parse(saved).keyBinding,undefined)
  if(process.platform!=='win32')assert.equal(statSync(config).mode&0o777,0o600)
  copyFileSync(config,join(b,'model-config.json'))
  assert.equal(make(b).status().keyConfigured,false)
  writeFileSync(config,JSON.stringify({...JSON.parse(saved),baseUrl:'https://other.invalid/v1'}))
  assert.equal(make().status().keyConfigured,false)
  writeFileSync(config,JSON.stringify({...JSON.parse(saved),sealedKey:{...JSON.parse(saved).sealedKey,tag:'AAAA'}}))
  c=make();assert.equal(c.status().keyNotice,'unavailable')
  assert.equal(c.status().keyConfigured,false)
  c.configure({...cfg,model:'changed'})
  assert.ok(JSON.parse(readFileSync(config,'utf8')).sealedKey)
  writeFileSync(config,saved);c=make()
  renameSync(config,config+'.copy');mkdirSync(config)
  assert.throws(()=>c.saveLocalKey({...cfg,apiKey:'replacement'}))
  assert.equal(c.status().model,'fake-b')
  assert.equal(c.status().keyConfigured,true)
})
