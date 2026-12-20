import test from 'node:test'
import assert from 'node:assert/strict'
import { parseManuscript } from '../../src/domain/text.ts'

test('D3 真实浏览器发现回归：仅Markdown标题或空白标题不得变成可导入空章；有正文的H1书名/H2分章仍正常', () => {
  for (const bad of ['# 只有书名\n\n   \n', '## 第一章\n\n## 第二章\n', '# 书名\n## 空章\n']) {
    assert.throws(() => parseManuscript(bad, 'md'), (e: any) => e.code === 'EMPTY_FILE' && /没有可导入的正文/.test(e.message), JSON.stringify(bad))
  }
  for (const bad of ['', '  \n\t\n']) assert.throws(() => parseManuscript(bad, 'md'), (e: any) => e.code === 'EMPTY_FILE')
  const ok = parseManuscript('# 雨夜旧钟楼\n\n序言 OK 3:17。\n\n## 第一章 潮声\n\n第一段。\n\n第二段 note_Δ。\n\n## 第二章 归人\n\n雨停了。\n', 'md')
  assert.equal(ok.documentTitle, '雨夜旧钟楼'); assert.equal(ok.chapters.length, 3); assert.equal(ok.chapters[0].preamble, true); assert.equal(ok.chapters.reduce((n, c) => n + c.paragraphs.length, 0), 4); assert.equal(ok.stats.characters, 30)
})
