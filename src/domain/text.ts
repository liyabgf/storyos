import { createHash, randomUUID } from 'node:crypto'
import { diffChars } from 'diff'

export function nowIso(): string { return new Date().toISOString() }
export function newId(prefix: string): string { return prefix + '_' + randomUUID().replace(/-/g, '').slice(0, 20) }
export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}
export function shortHash(text: string): string { return sha256(text).slice(0, 16) }

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
export function applyNewline(text: string, newline: string): string {
  return newline === '\r\n' ? text.replace(/\n/g, '\r\n') : text
}

export class TextError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

/** 校验 UTF-16 选区，不允许把代理对或组合序列边界切开。返回闭区间说明。 */
export function validateSpan(text: string, start: number, end: number, allowEmpty = false): { start: number; end: number } {
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw new TextError('INVALID_SPAN', '选区必须使用整数偏移')
  if (start < 0 || end > text.length || start > end) throw new TextError('INVALID_SPAN', '选区超出当前段落范围')
  if (!allowEmpty && start === end) throw new TextError('EMPTY_SPAN', '选区为空')
  if (start > 0 && start < text.length) {
    const c0 = text.charCodeAt(start - 1), c1 = text.charCodeAt(start)
    if (c0 >= 0xD800 && c0 <= 0xDBFF && c1 >= 0xDC00 && c1 <= 0xDFFF) throw new TextError('SPLIT_SURROGATE', '选区不能切开表情符号')
    if (c1 >= 0xDC00 && c1 <= 0xDFFF) throw new TextError('SPLIT_SURROGATE', '选区不能切组合字符的代理项')
  }
  if (end > 0 && end < text.length) {
    const c0 = text.charCodeAt(end - 1), c1 = text.charCodeAt(end)
    if (c0 >= 0xD800 && c0 <= 0xDBFF && c1 >= 0xDC00 && c1 <= 0xDFFF) throw new TextError('SPLIT_SURROGATE', '选区不能切开表情符号')
  }
  // 不允许从组合附加符之后开始，或把组合序列切断（选区起止落在组合字符中间时可安全扩到边界由调用方决定）
  if (start > 0 && start < text.length) {
    const cp = text.codePointAt(start - 1)!
    if (isCombining(text.charCodeAt(start - 1)) || (start - 2 >= 0 && isSurrogatePairAt(text, start - 2) && isCombining(text.charCodeAt(start)))) {
      throw new TextError('SPLIT_COMBINING', '选区不能切组合字符；请让选区对齐完整字素')
    }
    void cp
  }
  if (end > 0 && end < text.length && isCombining(text.charCodeAt(end))) {
    throw new TextError('SPLIT_COMBINING', '选区不能切组合字符；请让选区对齐完整字素')
  }
  return { start, end }
}
function isCombining(c: number): boolean {
  return (c >= 0x0300 && c <= 0x036F) || (c >= 0x1AB0 && c <= 0x1AFF) || (c >= 0x1DC0 && c <= 0x1DFF) || (c >= 0x20D0 && c <= 0x20FF) || (c >= 0xFE20 && c <= 0xFE2F) || c === 0x200D || (c >= 0xFE00 && c <= 0xFE0F)
}
function isSurrogatePairAt(text: string, i: number): boolean {
  const c = text.charCodeAt(i); return c >= 0xD800 && c <= 0xDBFF
}
/** 将偏移对齐到完整字素边界：向右跳过组合符与 ZWJ 序列。 */
export function alignForward(text: string, offset: number): number {
  let i = Math.max(0, Math.min(text.length, offset))
  if (i > 0 && i < text.length) {
    const prev = text.charCodeAt(i - 1)
    if (prev >= 0xD800 && prev <= 0xDBFF) { const next = text.charCodeAt(i); if (next >= 0xDC00 && next <= 0xDFFF) i++ }
  }
  while (i < text.length) {
    const c = text.charCodeAt(i)
    if (isCombining(c)) { i++; continue }
    if (c === 0x200D) { i += 2; continue }
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.length) {
      const n = text.charCodeAt(i + 1); if (n >= 0xDC00 && n <= 0xDFFF) { i += 2; continue }
    }
    break
  }
  return i
}

export interface SentenceSpan { start: number; end: number; text: string }
/** 中文/英文句读分词；保留引号、括号闭合符到前句。用于“最后一句”等明确的小范围采用。 */
export function splitSentences(text: string): SentenceSpan[] {
  const spans: SentenceSpan[] = []
  const closers = new Set(Array.from('”’」』）)】》"\'…'))
  const stops = new Set(Array.from('。！？!?；;'))
  let start = 0
  let i = 0
  while (i < text.length) {
    const ch = String.fromCodePoint(text.codePointAt(i)!)
    const step = ch.length
    i += step
    if (stops.has(ch)) {
      if ((ch === '…' || ch === '!') && i < text.length && text[i] === ch) continue
      // 连续标点/闭合引号归入当前句
      while (i < text.length) {
        const c = text[i]!
        if (stops.has(c) || closers.has(c)) { i++ } else break
      }
      const raw = text.slice(start, i)
      const lead = raw.length - raw.trimStart().length
      const trimmed = raw.trim()
      if (trimmed) spans.push({ start: start + lead, end: start + lead + trimmed.length, text: trimmed })
      start = i
    }
  }
  const raw = text.slice(start)
  const lead = raw.length - raw.trimStart().length
  const trimmed = raw.trim()
  if (trimmed) spans.push({ start: start + lead, end: start + lead + trimmed.length, text: trimmed })
  return spans
}

export interface Hunk { start: number; end: number; replacement: string; source: 'current' | 'candidate' }
/** 计算 base -> other 的非重叠变更区间（以 base 偏移表示）。 */
export function diffHunks(base: string, other: string): { start: number; end: number; replacement: string }[] {
  if (base === other) return []
  const parts = diffChars(base, other)
  const hunks: { start: number; end: number; replacement: string }[] = []
  let pos = 0
  let cur: { start: number; end: number; replacement: string } | null = null
  for (const p of parts) {
    if (p.added) {
      if (!cur) cur = { start: pos, end: pos, replacement: '' }
      cur.replacement += p.value
    } else if (p.removed) {
      if (!cur) cur = { start: pos, end: pos, replacement: '' }
      cur.end += p.value.length
      pos += p.value.length
    } else {
      if (cur) { hunks.push(cur); cur = null }
      pos += p.value.length
    }
  }
  if (cur) hunks.push(cur)
  return hunks
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  if (a.start === a.end && b.start === b.end) return a.start === b.start
  if (a.start === a.end) return b.start < a.start && a.start < b.end
  if (b.start === b.end) return a.start < b.start && b.start < a.end
  return Math.max(a.start, b.start) < Math.min(a.end, b.end)
}

export interface MergeResult { ok: boolean; merged: string; conflicts: { baseRange: [number, number]; current: string; candidate: string }[] }
/** 三方合并非重叠修改：base 为候选生成时底稿，current 为当前正式稿，candidate 为候选稿。重叠处只报告冲突。 */
export function threeWayMerge(base: string, current: string, candidate: string): MergeResult {
  const ours = diffHunks(base, current).map(h => ({ ...h, source: 'current' as const }))
  const theirs = diffHunks(base, candidate).map(h => ({ ...h, source: 'candidate' as const }))
  const conflicts: MergeResult['conflicts'] = []
  for (const a of ours) for (const b of theirs) if (overlaps(a, b)) {
    conflicts.push({ baseRange: [Math.min(a.start, b.start), Math.max(a.end, b.end)], current: a.replacement, candidate: b.replacement })
  }
  if (conflicts.length) return { ok: false, merged: current, conflicts }
  const all = [...ours, ...theirs].sort((x, y) => x.start - y.start || (x.end - x.start) - (y.end - y.start))
  let out = '', pos = 0
  for (const h of all) {
    if (h.start < pos) return { ok: false, merged: current, conflicts: [{ baseRange: [h.start, pos], current: '', candidate: h.replacement }] }
    out += base.slice(pos, h.start) + h.replacement
    pos = h.end
  }
  out += base.slice(pos)
  return { ok: true, merged: out, conflicts: [] }
}

export interface DiffLine { type: 'same' | 'add' | 'del'; text: string }
export function lineDiff(a: string, b: string): DiffLine[] {
  const parts = diffChars(a, b)
  // 用字符差异重组为易读的短片段列表；保留准确字符
  return parts.map(p => ({ type: p.added ? 'add' as const : p.removed ? 'del' as const : 'same' as const, text: p.value }))
}

export function countCjkWords(text: string): number {
  const cjk = text.match(/[\u3400-\u9FFF\uF900-\uFAFF]/g)?.length ?? 0
  const latin = text.replace(/[\u3400-\u9FFF\uF900-\uFAFF]/g, ' ').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g)?.length ?? 0
  return cjk + latin
}

/** 取匹配片段前后文；用于搜索定位，不改变原文。 */
export function snippet(text: string, needle: string, radius = 28): { before: string; match: string; after: string; offset: number } {
  const offset = text.indexOf(needle)
  if (offset < 0) return { before: '', match: '', after: '', offset: -1 }
  return { before: text.slice(Math.max(0, offset - radius), offset), match: needle, after: text.slice(offset + needle.length, offset + needle.length + radius), offset }
}

export interface DecodedManuscript { text: string; encoding: string; bom: boolean; newline: string }
export function decodeManuscript(buf: Uint8Array): DecodedManuscript {
  let encoding = 'utf-8', bom = false, text: string
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    encoding = 'utf-8'; bom = true
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(3))
  } else if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    encoding = 'utf-16le'; bom = true
    text = new TextDecoder('utf-16le', { fatal: true }).decode(buf.subarray(2))
  } else if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    encoding = 'utf-16be'; bom = true
    text = new TextDecoder('utf-16be', { fatal: true }).decode(buf.subarray(2))
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
      encoding = 'utf-8'
    } catch {
      try {
        text = new TextDecoder('gb18030', { fatal: true }).decode(buf)
        encoding = 'gb18030'
      } catch {
        throw new TextError('UNSUPPORTED_ENCODING', '无法识别文本编码；请转换为 UTF-8 后重试（原件未被修改）')
      }
    }
  }
  const crlf = (text.match(/\r\n/g) || []).length
  const lf = (text.match(/(?<!\r)\n/g) || []).length
  const cr = (text.match(/\r(?!\n)/g) || []).length
  const newline = crlf >= lf && crlf >= cr && crlf > 0 ? '\r\n' : cr > lf && cr > 0 ? '\r' : '\n'
  return { text: normalizeNewlines(text), encoding, bom, newline }
}

export interface ParsedChapter { title: string; preamble: boolean; paragraphs: string[]; headingRaw?: string }
export interface ParsedManuscript { format: 'txt' | 'md'; documentTitle?: string; chapters: ParsedChapter[]; stats: { chapters: number; paragraphs: number; characters: number } }
export function countCharacters(text: string | null | undefined): number { return Array.from(String(text ?? '')).length }

const CJK_NUM = '零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟'
const headingRe = new RegExp('^(第\\s*[' + CJK_NUM + '0-9０-９]+\\s*[章节回卷部篇集幕话]|序章|序言|序幕|楔子|引子|前言|尾声|后记|番外[^\\n]{0,12}|Chapter\\s+[0-9IVXLCDM]+\\b|Prologue\\b|Epilogue\\b)', 'i')
const mdHeading = /^(#{1,2})\s+(.+?)\s*#*\s*$/

export function parseManuscript(raw: string, format: 'txt' | 'md'): ParsedManuscript {
  const text = normalizeNewlines(raw)
  if (!text.replace(/^\uFEFF/, '').trim()) throw new TextError('EMPTY_FILE', '文件为空，没有可导入的书稿')
  const lines = text.split('\n')
  const chapters: ParsedChapter[] = []
  let documentTitle: string | undefined
  let current: ParsedChapter | null = null
  const pushPreamble = (paras: string[]) => {
    if (paras.length) chapters.push({ title: '序言', preamble: true, paragraphs: paras })
  }
  let pending: string[] = []
  if (format === 'md') {
    // 有 H2 章题时，开头的 H1 是书名而非空章；没有 H2 时 H1 仍可作章题。### 及更深标题保留为正文行，不丢失内容。
    const hasH2 = lines.some(line => /^##\s+/.test(line)); let seenChapter = false
    for (const line of lines) {
      const m = mdHeading.exec(line)
      const isDocTitle = !!m && m[1] === '#' && hasH2 && !seenChapter && !documentTitle && !current
      if (isDocTitle) { documentTitle = m![2]!.trim(); continue }
      if (m) {
        if (current) chapters.push(current)
        else pushPreamble(pending)
        pending = []
        current = { title: m[2]!.trim(), preamble: false, paragraphs: [], headingRaw: line }; seenChapter = true
      } else {
        const t = line.trim()
        if (current) { if (t) current.paragraphs.push(line) }
        else if (t) pending.push(line)
      }
    }
    if (current) chapters.push(current)
    else pushPreamble(pending)
  } else {
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed && trimmed.length <= 60 && headingRe.test(trimmed) && !/[。！？；，,.!?;]$/.test(trimmed)) {
        if (current) chapters.push(current)
        else pushPreamble(pending)
        pending = []
        current = { title: trimmed, preamble: false, paragraphs: [], headingRaw: trimmed }
      } else if (trimmed) {
        if (current) current.paragraphs.push(line)
        else pending.push(line)
      }
    }
    if (current) chapters.push(current)
    else pushPreamble(pending)
  }
  if (chapters.length === 0 || chapters.every(c => c.paragraphs.every(t => !String(t).trim()))) throw new TextError('EMPTY_FILE', '文件里只有书名或空白，没有可导入的正文段落')
  const paragraphs = chapters.reduce((n, c) => n + c.paragraphs.length, 0)
  return { format, documentTitle, chapters, stats: { chapters: chapters.length, paragraphs, characters: chapters.reduce((n, c) => n + c.paragraphs.reduce((m, p) => m + countCharacters(p), 0), 0) } }
}

export function renderManuscript(chapters: { title: string; preamble?: boolean | number; paragraphs: string[] }[], format: 'txt' | 'md', newline = '\n'): string {
  const sections: string[] = []
  for (const c of chapters) {
    const paras = c.paragraphs.filter(p => p.trim().length > 0).join('\n\n')
    let head = ''
    if (!c.preamble) head = format === 'md' ? '## ' + c.title : c.title
    const body = [head, paras].filter(Boolean).join('\n\n')
    if (body) sections.push(body)
  }
  return applyNewline(sections.join('\n\n') + '\n', newline)
}

/** 供分章预览：合并相邻章节；拆分某章为多章（序言标记只保留在首段）。 */
export function editPreviewChapters(chapters: ParsedChapter[], action: { type: 'rename' | 'merge' | 'split' | 'move' | 'toggle-preamble'; index: number; index2?: number; value?: string; paragraphIndex?: number }): ParsedChapter[] {
  const out = chapters.map(c => ({ ...c, paragraphs: [...c.paragraphs] }))
  const i = action.index
  if (i < 0 || i >= out.length) throw new TextError('BAD_INDEX', '分章索引无效')
  if (action.type === 'rename') { out[i]!.title = (action.value ?? '').trim() || out[i]!.title; out[i]!.preamble = false }
  else if (action.type === 'toggle-preamble') { out[i]!.preamble = !out[i]!.preamble; if (out[i]!.preamble) out[i]!.title = '序言' }
  else if (action.type === 'merge') {
    const j = action.index2 ?? i + 1; if (j < 0 || j >= out.length || j === i) throw new TextError('BAD_INDEX', '合并目标无效')
    const [a, b] = i < j ? [i, j] : [j, i]
    out[a]!.paragraphs.push(...out[b]!.paragraphs); out.splice(b, 1)
  } else if (action.type === 'split') {
    const p = action.paragraphIndex ?? Math.ceil(out[i]!.paragraphs.length / 2)
    if (p <= 0 || p >= out[i]!.paragraphs.length) throw new TextError('BAD_INDEX', '拆分位置必须位于段落之间且两侧非空')
    const rest = out[i]!.paragraphs.splice(p)
    out.splice(i + 1, 0, { title: action.value?.trim() || '新章节', preamble: false, paragraphs: rest })
  } else if (action.type === 'move') {
    const j = action.index2 ?? i + 1; if (j < 0 || j >= out.length) throw new TextError('BAD_INDEX', '移动目标无效')
    const [x] = out.splice(i, 1); out.splice(j, 0, x!)
  } else throw new TextError('BAD_ACTION', '未知预览操作')
  return out
}

export function safeJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback
  try { return JSON.parse(text) as T } catch { return fallback }
}
