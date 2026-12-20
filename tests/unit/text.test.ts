import test from 'node:test'
import assert from 'node:assert/strict'
import { parseManuscript, renderManuscript, decodeManuscript, splitSentences, validateSpan, threeWayMerge, diffHunks, renderManuscript as render, editPreviewChapters } from '../../src/domain/text.ts'

test('解析含序言、重复章号、空行、异体字、表情、组合字符的 CRLF 稿并保持编码', () => {
  const text = '序言部分，作者的话。\r\n\r\n第1章 旧站台\r\n她叫了我的名字。\r\n\r\n“别回头。”\r\n第1章 再次旧站台\r\n𠮷野家与 e\u0301 以及 😀 都在。\r\n'
  const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])
  const d = decodeManuscript(buf)
  assert.equal(d.encoding, 'utf-8'); assert.equal(d.bom, true); assert.equal(d.newline, '\r\n')
  const parsed = parseManuscript(d.text, 'txt')
  assert.equal(parsed.chapters.length, 3)
  assert.equal(parsed.chapters[0].title, '序言'); assert.equal(parsed.chapters[0].preamble, true)
  assert.equal(parsed.chapters[1].title, '第1章 旧站台'); assert.equal(parsed.chapters[2].title, '第1章 再次旧站台')
  assert.deepEqual(parsed.chapters[1].paragraphs, ['她叫了我的名字。','“别回头。”'])
  assert.equal(parsed.chapters[2].paragraphs[0], '𠮷野家与 e\u0301 以及 😀 都在。')
  const again = parseManuscript(d.text, 'txt')
  const rendered = renderManuscript(again.chapters, 'txt', d.newline)
  const reparsed = parseManuscript(rendered, 'txt')
  assert.deepEqual(reparsed.chapters, again.chapters)
})

test('预览可合并、拆分和改名但不得改动原文', () => {
  const parsed = parseManuscript('# 序\n甲\n# 一\n乙\n丙\n', 'md')
  assert.equal(parsed.chapters.length, 2)
  let ch = editPreviewChapters(parsed.chapters, { type: 'split', index: 1, paragraphIndex: 1, value: '二' })
  assert.equal(ch.length, 3); assert.deepEqual(ch[2].paragraphs, ['丙'])
  ch = editPreviewChapters(ch, { type: 'merge', index: 1, index2: 2 })
  assert.deepEqual(ch[1].paragraphs, ['乙','丙'])
  ch = editPreviewChapters(ch, { type: 'rename', index: 0, value: '新版序' })
  assert.equal(ch[0].title, '新版序')
})

test('选区校验拒绝切开代理对和组合字符', () => {
  const s = 'A😀e\u0301B'
  assert.throws(() => validateSpan(s, 1, 2), /^Error|选区/)
  assert.deepEqual(validateSpan(s, 1, 3), { start: 1, end: 3 })
  assert.throws(() => validateSpan(s, 3, 4), /组合|选区/) // 切在组合符前
  assert.doesNotThrow(() => validateSpan(s, 0, 6))
  assert.throws(() => validateSpan(s, 0, 4), /组合|选区/) // 结束落在组合序列中
})

test('句末定位支持中文引号与省略号', () => {
  const s = '第一句。第二句！“真的……？”最后一句'
  const spans = splitSentences(s)
  assert.deepEqual(spans.map(x => x.text), ['第一句。','第二句！','“真的……？”','最后一句'])
  assert.equal(spans[3].start, s.indexOf('最后'))
})

test('三方合并非重叠修改，重叠给冲突', () => {
  const base = '甲乙丙丁戊'
  const r = threeWayMerge(base, '甲X丙丁戊', '甲乙丙Y戊')
  assert.equal(r.ok, true); assert.equal(r.merged, '甲X丙Y戊')
  const c = threeWayMerge(base, '甲X丙丁戊', '甲Y丙丁戊')
  assert.equal(c.ok, false); assert.ok(c.conflicts.length > 0)
  assert.deepEqual(diffHunks('abc', 'aXc'), [{ start: 1, end: 2, replacement: 'X' }])
})