import { renderFrozenContext, type DialogueFrozenContext, type DialogueReadbackBinding, type DialogueMaterialPin } from './dialogue-materials.ts'

/**
 * R47：作者发送瞬间冻结的当前对象只有这一份记录。主对话、独立写稿端和回读工具都从这里取自己获准的部分，
 * 不再各自判断附件是数组还是对象、或重新拼一份会截断的材料列表。
 */
export interface AuthorReferences {
  selection?: { paragraphId: string; start: number; end: number; text: string; paragraphVersion: number; chapterId?: string; chapterTitle?: string; textHash?: string }
  current?: { paragraphId: string; chapterId?: string; chapterTitle?: string; version: number; text: string }
  crossWorkSelections?: Array<{ workTitle?: string; chapterTitle?: string; paragraphId?: string; start?: number; end?: number; text: string; paragraphVersion?: number; textHash?: string }>
  dialogueMaterials?: DialogueFrozenContext
  entityReferences?: any[]
  relationReferences?: any[]
  compare?: any
  /** R49：作者本轮明确带入的此前助手文字。仅这段逐字可交给当前接收方；不延长附件、不默认续用。 */
  carriedExcerpts?: Array<{ sourceMessageId: string; text: string; start: number; end: number; sha256: string; receiver: { id: string | null; confirmed: boolean; basis: string }; sourceReceiver?: { id: string | null; confirmed?: boolean; generation?: number | null } }>
  /** R49：作者对本轮委托的补充说明；与作者原话分开呈现，不替代、不改写原话或已冻结目标。 */
  authorNote?: string
  /** R49：作者发送时正在查看的画布视图（仅当次冻结的呈现上下文）。 */
  worldView?: any
}

export function collectAuthorReferences(context: any): AuthorReferences {
  const src = context || {}; const out: AuthorReferences = {}
  if (src.selection && typeof src.selection.text === 'string') out.selection = { ...src.selection }
  if (src.current && typeof src.current.text === 'string') out.current = { ...src.current }
  if (Array.isArray(src.crossWorkSelections) && src.crossWorkSelections.length) out.crossWorkSelections = src.crossWorkSelections.map((x: any) => ({ ...x }))
  // R46 曾把这里误判成数组，导致冻结后的附件对象从未交给写稿方；R47 明确按冻结上下文对象原样转交。
  if (src.dialogueMaterials && typeof src.dialogueMaterials === 'object' && Array.isArray(src.dialogueMaterials.materials)) out.dialogueMaterials = src.dialogueMaterials
  if (Array.isArray(src.entityReferences) && src.entityReferences.length) out.entityReferences = src.entityReferences.map((x: any) => ({ ...x }))
  if (Array.isArray(src.relationReferences) && src.relationReferences.length) out.relationReferences = src.relationReferences.map((x: any) => ({ ...x }))
  if (src.compare && typeof src.compare === 'object') out.compare = src.compare
  if (Array.isArray(src.carriedExcerpts) && src.carriedExcerpts.length) out.carriedExcerpts = src.carriedExcerpts.map((x: any) => ({ ...x, receiver: x?.receiver ? { ...x.receiver } : { id: null, confirmed: false, basis: 'unconfirmed' }, ...(x?.sourceReceiver && typeof x.sourceReceiver === 'object' ? { sourceReceiver: { ...x.sourceReceiver } } : {}) }))
  if (typeof src.authorNote === 'string' && src.authorNote.trim()) out.authorNote = src.authorNote
  if (src.worldView && typeof src.worldView === 'object') out.worldView = JSON.parse(JSON.stringify(src.worldView))
  return out
}

export function materialBindingFromReferences(refs: AuthorReferences | null | undefined): (DialogueReadbackBinding & { pins?: DialogueMaterialPin[] }) | null {
  const binding = refs?.dialogueMaterials?.readback?.binding
  return binding && Array.isArray(binding.attachmentIds) && binding.attachmentIds.length ? binding : null
}

export function readableTextMaterialIds(refs: AuthorReferences | null | undefined): string[] {
  return (refs?.dialogueMaterials?.readback?.binding?.pins || []).filter((p: any) => p.kind === 'text' || p.kind === 'markdown').map((p: any) => p.attachmentId)
}

/** 逐字保留作者本轮获准的文字与版本线索，不把整份上下文 JSON 截断到固定字符数。 */
export function renderAuthorReferencesForWriter(refs: AuthorReferences | null | undefined): string {
  if (!refs || typeof refs !== 'object') return ''
  const lines: string[] = []
  if (refs.selection) { const s = refs.selection; lines.push('【作者本轮选区｜逐字】段落 ' + s.paragraphId + ' v' + s.paragraphVersion + '，偏移 ' + s.start + '–' + s.end + '：\n「' + s.text + '」') }
  if (refs.current) { const c = refs.current; lines.push('【作者本轮所在段落｜逐字】段落 ' + c.paragraphId + '（' + (c.chapterTitle || '') + '）v' + c.version + '：\n' + c.text) }
  if (refs.crossWorkSelections?.length) {
    lines.push('【作者本轮明确授权的跨稿只读选段｜仅当次有效，不写入、不继承】')
    for (let i = 0; i < refs.crossWorkSelections.length; i++) { const s = refs.crossWorkSelections[i]!; lines.push('授权片段 ' + (i + 1) + '（《' + (s.workTitle || '') + '》' + (s.chapterTitle || '') + (s.paragraphId ? '，段落 ' + s.paragraphId : '') + '）：\n「' + s.text + '」') }
    lines.push('边界：只能把以上片段用于本次创作参照；不可读取来源作品其他内容，不写入任何作品。')
  }
  if (refs.dialogueMaterials) lines.push(renderFrozenContext(refs.dialogueMaterials))
  if (refs.entityReferences?.length) {
    lines.push('【作者本轮明确引用的人物/对象｜发送时冻结，仅用于理解本轮要求，不是写入或永久设定授权；逐项原样保留】')
    for (const e of refs.entityReferences) lines.push('- ' + JSON.stringify(e))
  }
  if (refs.relationReferences?.length) {
    lines.push('【作者本轮明确引用的关系｜发送时冻结；区分正式关系、因果方向与人物所知；逐项原样保留】')
    for (const r of refs.relationReferences) lines.push('- ' + JSON.stringify(r))
  }
  if (refs.compare) lines.push('【作者本轮在界面对照的现场｜只读线索，不是写作结果或新授权】' + JSON.stringify(refs.compare))
  if (refs.authorNote) lines.push('【作者补充说明｜不替代原话、不改写已选目标】\n' + refs.authorNote)
  if (refs.carriedExcerpts?.length) {
    lines.push('【作者本轮明确带入的此前助手文字｜仅此选段，不代表旧回复其余内容获准或附件授权延长】逐字：')
    for (const c of refs.carriedExcerpts) lines.push('「' + c.text + '」')
  }
  if (refs.worldView) lines.push('【作者本轮正在查看的画布视图｜仅当次呈现上下文，不是写入授权】' + JSON.stringify(refs.worldView))
  return lines.join('\n')
}
