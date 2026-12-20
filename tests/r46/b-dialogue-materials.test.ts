import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { DialogueMaterialsService, renderFrozenContext } from '../../src/host/dialogue-materials.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const enc = (s: string) => Buffer.from(s, 'utf8')

function millionText(): { text: string; offsets: { start: number; middle: number; end: number } } {
  const a = 'EVIDENCE_START_ALPHA', b = 'EVIDENCE_MIDDLE_BETA', c = 'EVIDENCE_END_GAMMA'
  const start = 1000, middle = 500000, end = 998000
  const chars = new Array(1000000).fill('风'); const put = (off: number, token: string) => { for (let i = 0; i < token.length; i++) chars[off + i] = token[i] }
  // 在证据之间插入段落换行，仍保持 1,000,000 个 UTF-16 码元；再写入三段证据（不被换行覆盖）。
  for (let pos = 2000; pos < 990000; pos += 2000) chars[pos] = '\n'
  put(start, a); put(middle, b); put(end, c)
  const text = chars.join(''); assert.equal(text.length, 1000000)
  return { text, offsets: { start, middle, end } }
}

test('R46-B 百万字附件：开头/中段/末尾证据可定位回原段，本机分块检索与有限冻结上下文，不整书塞入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r46-materials-')); try {
    const store = new StoryStore({ dataDir: dir }); const dm = new DialogueMaterialsService(store)
    const conv = 'conv_synth'; store.run('INSERT INTO conversations(id,work_id,title,summary,created_at,updated_at,archived) VALUES(?,?,?,?,?,?,0)', conv, null, '合成讨论', '', new Date().toISOString(), new Date().toISOString())
    const { text, offsets } = millionText(); const added = dm.addAttachment({ conversationId: conv, filename: '长篇参考-合成.txt', bytes: enc(text), mime: 'text/plain' }); assert.equal(added.ok, true, JSON.stringify(added)); const a = added.attachment; assert.equal(a.status, 'ready'); assert.equal(a.charCount, 1000000); assert.equal(a.name, '长篇参考-合成.txt'); assert.ok(a.chunkCount > 500, '应分块建立本机索引'); assert.equal(JSON.stringify(a).includes(dir), false, '不回传本地路径')
    for (const [token, expected] of [['EVIDENCE_START_ALPHA', offsets.start], ['EVIDENCE_MIDDLE_BETA', offsets.middle], ['EVIDENCE_END_GAMMA', offsets.end]] as const) {
      const res = dm.search({ conversationId: conv, workId: null, attachmentIds: [a.attachmentId], query: token, limit: 4 }); assert.equal(res.count, 1, token + ' 应命中一处'); const hit = res.hits[0]!; assert.equal(hit.firstMatch.start, expected); assert.equal(text.slice(hit.firstMatch.start, hit.firstMatch.end), token); assert.equal(text.slice(hit.excerpt.start, hit.excerpt.end), hit.excerpt.text, '命中摘录可按偏移逐字回原文'); assert.ok(hit.chunkStart <= expected && hit.chunkEnd > expected)
      const range = dm.readRange(a.attachmentId, { start: expected - 8, end: expected + token.length + 8, conversationId: conv, workId: null }); assert.equal(range.text, text.slice(expected - 8, expected + token.length + 8)); assert.equal(range.nextStart, expected + token.length + 8)
    }
    const frozen = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [a.attachmentId], query: 'EVIDENCE_END_GAMMA', supportsImage: false }); assert.equal(frozen.materials.length, 1); const m = frozen.materials[0]!; assert.equal(m.kind, 'text'); assert.equal(m.text?.excerpt?.text.length, 500); assert.equal(m.text?.hits.length, 1); assert.equal(m.text?.hits[0]?.firstMatch.start, offsets.end); assert.ok(frozen.totals.textCharsIncluded < 8000, '只携带有限摘录与命中，不把百万字整书塞进每轮'); const rendered = renderFrozenContext(frozen); assert.ok(rendered.includes('EVIDENCE_END_GAMMA')); assert.ok(rendered.includes('本机已按段落分块索引')); assert.equal(rendered.length < 12000, true)
    // 未显式选入或已移除的附件不进入冻结上下文，也不泄露其名称/内容。
    const omitted = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [], query: 'EVIDENCE_END_GAMMA' }); assert.equal(omitted.materials.length, 0); assert.equal(omitted.omissions.notFound, 0)
    const removed = dm.removeAttachment(a.attachmentId); assert.equal(removed.removed, true); const gone = dm.freezeContext({ conversationId: conv, workId: null, attachmentIds: [a.attachmentId], query: 'EVIDENCE_END_GAMMA' }); assert.equal(gone.materials.length, 0); assert.equal(renderFrozenContext(gone).includes('EVIDENCE_END_GAMMA'), false); assert.equal(renderFrozenContext(gone).includes('长篇参考-合成'), false); assert.equal(gone.omissions.removed, 1); assert.ok(gone.totals.omitted >= 1)
    store.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('R46-B 附件读取校验与图像能力：伪PNG失败可替换，真PNG保留；模型未声明图像时不发送像素，声明后才携带 data URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-r46-attachments-')); try {
    const store = new StoryStore({ dataDir: dir }); const dm = new DialogueMaterialsService(store); const now = new Date().toISOString()
    store.run('INSERT INTO conversations(id,work_id,title,summary,created_at,updated_at,archived) VALUES(?,?,?,?,?,?,0)', 'c3', null, '图与文件', '', now, now)
    const bad = dm.addAttachment({ conversationId: 'c3', filename: '假截图.png', bytes: enc('这是伪装成 PNG 的文字，不是图像'), mime: 'image/png' }); assert.equal(bad.ok, false); assert.equal(bad.attachment.status, 'failed'); assert.ok(bad.error?.message.includes('PNG')); assert.equal(JSON.stringify(bad.attachment).includes(dir), false)
    const fixed = dm.replaceAttachment(bad.attachment.attachmentId, { filename: '真实截图.png', bytes: PNG, mime: 'image/png' }); assert.equal(fixed.ok, true, JSON.stringify(fixed)); assert.equal(fixed.attachment.status, 'ready'); assert.equal(fixed.attachment.kind, 'image'); assert.equal(fixed.attachment.width, 1); assert.equal(fixed.attachment.height, 1); const afterReplace = dm.listAttachments('c3'); assert.equal(afterReplace.length, 1); assert.equal(afterReplace[0]!.attachmentId, bad.attachment.attachmentId); assert.equal(afterReplace[0]!.status, 'ready', '同一附件原地换成可读材料')
    const tx = dm.addAttachment({ conversationId: 'c3', filename: '人物小传.md', bytes: enc('# 房东\r\n她认识寄信人。\r\n'), mime: 'text/markdown' }); assert.equal(tx.ok, true); assert.equal(tx.attachment.kind, 'markdown'); assert.equal(tx.attachment.charCount, '# 房东\n她认识寄信人。\n'.length); assert.equal(tx.attachment.scope, 'temp')
    const noVision = dm.freezeContext({ conversationId: 'c3', workId: null, attachmentIds: [fixed.attachment.attachmentId, tx.attachment.attachmentId], query: '寄信人', supportsImage: false }); const img0 = noVision.materials.find((x: any) => x.kind === 'image')!; assert.equal(img0.image?.status, 'unavailable'); assert.equal(img0.image?.dataUrl, undefined); assert.equal(img0.readState, 'unavailable_no_image_support'); assert.equal(JSON.stringify(noVision).includes('data:image/png;base64'), false); const body = renderFrozenContext(noVision); assert.ok(body.includes('未明确支持图像输入')); assert.ok(body.includes('她认识寄信人'), '文本附件可读并给出本机命中/摘录')
    const vision = dm.freezeContext({ conversationId: 'c3', workId: null, attachmentIds: [fixed.attachment.attachmentId], query: '', supportsImage: true }); const img1 = vision.materials.find((x: any) => x.kind === 'image')!; assert.equal(img1.image?.status, 'included'); assert.ok(img1.image?.dataUrl?.startsWith('data:image/png;base64,')); assert.equal(img1.readState, 'included_as_data_url')
    // 留作本书资料需要显式 workId 与标定；临时材料不能冒充书内资料。
    const w = store.run("INSERT INTO works(id,title,description,created_at,updated_at,version,main_branch_id,import_format,import_encoding,import_bom,import_newline,settings_json) VALUES('w1','合成书','',?,?,1,'main','txt','utf-8',0,'\n','{}')", now, now)
    const book = dm.chooseScope(tx.attachment.attachmentId, 'book_material', { workId: 'w1' }); assert.equal(book.scope, 'book_material'); assert.equal(book.scopeWorkId, 'w1'); assert.equal(dm.chooseScope(tx.attachment.attachmentId, 'temp', { workId: 'w1' }).scope, 'temp')
    store.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
