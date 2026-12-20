import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoryStore } from '../../src/domain/store.ts'
import { WorkService } from '../../src/domain/work-service.ts'
import { LibraryService, preferenceInstruction, renderPreferencesPrompt } from '../../src/domain/library-service.ts'

test('C1 禁用/偏爱规则附反例正例与改前改后时共用渲染保留全部语义，三入口同一字符串', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storyos-c1-prefs-')); const s = new StoryStore({ dataDir: dir }); const lib = new LibraryService(new WorkService(s))
  try {
    const w = new WorkService(s).createWork({ title: 'C1 同词三入口合成' }); const shared = { beforeText: '她非常害怕，腿都软了。', afterText: '她攥紧伞柄，指节发白。' }
    const ban = lib.rememberPreference(w.workId, { kind: 'ban_expression', content: '禁用“非常害怕”这类直说恐惧的写法', ...shared }); const prefer = lib.rememberPreference(w.workId, { kind: 'prefer_expression', content: '偏爱短促克制的动作与触觉表现紧张，不直说“非常害怕”', ...shared })
    const prefs = lib.effectivePreferences(w.workId); assert.equal(prefs.length, 2); const rendered = renderPreferencesPrompt(prefs)
    assert.match(rendered, /禁用表达：「禁用“非常害怕”这类直说恐惧的写法」/); assert.match(rendered, /偏爱表达：「偏爱短促克制的动作与触觉表现紧张，不直说“非常害怕”」/)
    const marker = '改前「她非常害怕，腿都软了。」→改后「她攥紧伞柄，指节发白。」'; assert.equal(rendered.split(marker).length - 1, 2, '两条规则都要带到反例/正例与改前/改后，不能吞掉')
    assert.equal(rendered.split('反例不仿写，正例只作方向参考，不必照抄').length - 1, 2); assert.ok(!preferenceInstruction({ kind: 'ban_expression', content: '禁用直说' }).includes('改前「'))
    assert.ok(ban.preferenceId && prefer.preferenceId)
    // 三种括号/字段命名风格必须同义：camel(有效读取)与snake(原始持久化)不能一个丢例子。
    for (const p of prefs) assert.equal(preferenceInstruction({ kind: p.kind, content: p.content, before_text: p.beforeText, after_text: p.afterText }), preferenceInstruction(p))
    // 反例只能放在改前/反例位置，不得误变正向范例。
    assert.ok(rendered.indexOf('改前「她非常害怕，腿都软了。」') < rendered.indexOf('改后「她攥紧伞柄，指节发白。」'))
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }) }
})
