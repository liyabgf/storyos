import React from 'react'
import { createPortal } from 'react-dom'
import { useRef, useEffect } from '../ui.tsx'

export const PATHS: Record<string, string> = {
  book: 'M12 6Q6 3 2 5v14q5-2 10 1 5-3 10-1V5q-4-2-10 1v14',
  world: 'M10 11 6 6m8 5 4-5m-5 8 4 4M8 14l-3 4M8 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M22 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0M7 19a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M15 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  files: 'M3 5v15M7 5v15M11 5v15M15 6l3-1 4 14-3 1z',
  file: 'M4 3h10l6 6v12H4zM14 3v6h6M8 13h8m-8 4h5',
  chev: 'M6 9l6 6 6-6',
  chat: 'M21 11c0 5-4 9-9 9a12 12 0 0 1-4-.8l-5 1.6 1.5-5A9 9 0 1 1 21 11ZM8 11h.2m3.8 0h.2m3.8 0h.2',
  undo: 'M9 5 3 11l6 6M3 11h11a6 6 0 0 1 6 7',
  redo: 'M15 5l6 6-6 6M21 11H10a6 6 0 0 0-6 7',
  more: 'M5 12h.2M12 12h.2M19 12h.2',
  side: 'M2 4h20v16H2ZM9 4v16',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M5 12h14M12 5v14',
  up: 'M12 20V4M5 11l7-7 7 7',
  back: 'M20 12H4m7-7-7 7 7 7',
  focus: 'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5',
  expand: 'M14 4h6v6m0-6-7 7m-3 9H4v-6m0 6 7-7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  stack: 'M3 5h7v14H3zm11 0h7v14h-7z',
  clip: 'M21 11 11 21A6 6 0 0 1 3 13L14 2a4 4 0 0 1 6 6L9 19a2 2 0 0 1-3-3L16 6',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  cliptext: 'M4 5h6v7H6l-2 6m10-13h6v7h-4l-2 6',
  pen: 'M4 16 16 4l4 4L8 20l-5 1zM14 6l4 4',
  check: 'M4 12l5 5L20 6',
  minus: 'M4 12h16',
  spark: 'M11 3Q11 12 2 12Q11 12 11 21Q11 12 20 12Q11 12 11 3ZM20 2v5m-2.5-2.5h5',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  history: 'M3 11a9 9 0 1 1 2 7M3 4v7h6m3-4v5l3 2',
  right: 'M9 6l6 6-6 6',
  folder: 'M2 5h8l2 3h10v12H2z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14m10 17-5-5',
  trash: 'M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v6m4-6v6',
  refresh: 'M4 12a8 8 0 0 1 14-5m2-3v6h-6M20 12a8 8 0 0 1-14 5m-2 3v-6h6',
  download: 'M12 4v12m-5-5 5 5 5-5M4 20h16',
  upload: 'M12 20V8m-5 5 5-5 5 5M4 4h16',
  alert: 'M12 3 2 21h20zM12 10v5m0 3h.2',
  key: 'M15 7a4 4 0 1 1 3 6l-2 2-2-2-6 6-3-3 8-8'
}
export function Icon({ n, size, style, cls }: any) {
  return <svg className={'r49-i' + (cls ? ' ' + cls : '')} aria-hidden="true" viewBox="0 0 24 24" style={size ? { width: size, height: size } : undefined}><path strokeWidth={n === 'more' ? 3 : 1.7} d={PATHS[n] || PATHS.book} /></svg>
}

export function Dialog({ title, onClose, children, footer, wide, testid, label }: any) {
  const ref = useRef<any>(null); const prev = useRef<any>(null)
  useEffect(() => {
    prev.current = document.activeElement
    const root = ref.current
    const focusables = () => root ? Array.from(root.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')).filter((el: any) => el.offsetParent !== null) as any[] : []
    const first = focusables()[0]; if (first) { try { first.focus() } catch {} } else if (root) { try { root.focus() } catch {} }
    const h = (e: any) => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onClose && onClose(); return }
      if (e.key !== 'Tab') return
      const nodes = focusables(); if (!nodes.length) { e.preventDefault(); return }
      const active = document.activeElement; const last = nodes[nodes.length - 1]
      if (e.shiftKey) { if (active === nodes[0] || !nodes.includes(active)) { e.preventDefault(); last.focus() } }
      else if (active === last || !nodes.includes(active)) { e.preventDefault(); nodes[0].focus() }
    }
    window.addEventListener('keydown', h, true)
    return () => { window.removeEventListener('keydown', h, true); try { const p = prev.current; if (p && typeof p.focus === 'function' && document.contains(p)) p.focus() } catch {} }
  }, [])
  return createPortal(<div className="r49-modal-back" onMouseDown={(e: any) => { if (e.target === e.currentTarget) onClose && onClose() }}><div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label || title} className={'r49-modal' + (wide ? ' r49-wide' : '')} data-testid={testid}><div className="r49-modal-head"><h2>{title}</h2><button type="button" className="r49-ib" aria-label="关闭" onClick={onClose}><Icon n="close" /></button></div><div className="r49-modal-body">{children}</div>{footer ? <div className="r49-modal-foot">{footer}</div> : null}</div></div>, document.body)
}

export function LegacyPortal({ children }: any) {
  if (typeof document === 'undefined') return null
  return createPortal(<div className="storyos-root so-legacy">{children}</div>, document.body)
}
export function LegacySheet({ title, onClose, children, testid }: any) {
  if (typeof document === 'undefined') return null
  return createPortal(<div className="r49-legacy-sheet" data-testid={testid} onMouseDown={(e: any) => { if (e.target === e.currentTarget) onClose && onClose() }}><div role="dialog" aria-modal="true" aria-label={title}><div className="r49-legacy-close"><button type="button" className="so-btn" onClick={onClose} aria-label="关闭">关闭 ✕</button></div><div className="storyos-root so-legacy">{children}</div></div></div>, document.body)
}

export function Spinner() { return <span className="r49-spinner" aria-hidden="true" /> }

/** 选区小工具：textarea 内选区 → 视口坐标盒（用于就地浮条定位）。 */
export function caretBox(ta: any, start: number, end: number): { x: number, y: number, bottom: number } | null {
  try {
    const cs = window.getComputedStyle(ta); const mirror = document.createElement('div');
    const props = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'boxSizing', 'textAlign', 'textTransform', 'textIndent', 'whiteSpace', 'overflowWrap', 'wordBreak']
    for (const p of props) mirror.style[p as any] = cs[p as any]
    mirror.style.position = 'fixed'; mirror.style.left = '0'; mirror.style.top = '0'; mirror.style.visibility = 'hidden'; mirror.style.pointerEvents = 'none'; mirror.style.width = ta.offsetWidth + 'px'; mirror.style.height = 'auto'; mirror.style.overflow = 'hidden'; mirror.style.whiteSpace = 'pre-wrap'
    mirror.textContent = ta.value.slice(0, start); const mark = document.createElement('span'); mark.textContent = ta.value.slice(start, end) || ' '; mirror.appendChild(mark); document.body.appendChild(mirror)
    const mr = mirror.getBoundingClientRect(); const br = mark.getBoundingClientRect(); const tr = ta.getBoundingClientRect();
    const top = tr.top + parseFloat(cs.borderTopWidth || '0') + (br.top - mr.top) - ta.scrollTop
    const left = tr.left + parseFloat(cs.borderLeftWidth || '0') + (br.left - mr.left)
    document.body.removeChild(mirror)
    return { x: left, y: top, bottom: top + br.height }
  } catch { return null }
}

/** R49 复核：选段带入绑定到“当时实际接收方 + 代次”。缺失字段一律视为未确认，不允许带入/发送。 */
export function bindingOfHealth(health: any) {
  const dr = health && health.deliveryReceiver; const genRaw = health && health.receiverGeneration; const gen = genRaw === null || genRaw === undefined || genRaw === '' ? null : Number(genRaw)
  return { receiverId: dr && typeof dr.id === 'string' && dr.id ? dr.id : null, receiverConfirmed: !!(dr && dr.confirmed === true), receiverGeneration: Number.isFinite(gen as number) ? Number(gen) : null }
}
export function bindingReady(b: any): boolean { return !!(b && typeof b.receiverId === 'string' && b.receiverId && b.receiverConfirmed === true && b.receiverGeneration !== null && b.receiverGeneration !== undefined && Number.isFinite(Number(b.receiverGeneration))) }
export function bindingMatches(b: any, cur: any): boolean { return bindingReady(b) && bindingReady(cur) && b.receiverId === cur.receiverId && b.receiverConfirmed === true && cur.receiverConfirmed === true && Number(b.receiverGeneration) === Number(cur.receiverGeneration) }
/** 只有当前接收方、当前代次产生且已完成（或流式已完成）的助手回复才允许带入。旧 meta 若缺代次但接收方与确认状态一致，仍交给服务端权威校验兜底。 */
export function msgCarryAllowed(meta: any, cur: any): boolean {
  if (!bindingReady(cur) || !meta || typeof meta !== 'object') return false
  if (!meta.receiverId || meta.receiverId !== cur.receiverId) return false
  if (meta.receiverConfirmed !== true) return false
  if (meta.receiverGeneration === null || meta.receiverGeneration === undefined) return true
  return Number(meta.receiverGeneration) === Number(cur.receiverGeneration)
}
export function carriedKey(c: any) { return String(c?.messageId || '') + ':' + String(c?.start ?? '') + ':' + String(c?.end ?? '') }
export function chapterChars(c: any, drafts: any): number { let n = 0; for (const p of c?.paragraphs || []) { const t = drafts?.[p.id]?.text ?? p.text ?? ''; n += Array.from(String(t).replace(/\s/g, '')).length } return n }
export function fmtNum(n: number): string { return Number(n || 0).toLocaleString('zh-CN') }
export function fmtSize(n: number): string { if (!Number.isFinite(n)) return ''; if (n < 1024) return n + ' B'; if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; return (n / 1024 / 1024).toFixed(1) + ' MB' }
export const RUN_LABEL: Record<string, string> = { queued: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已停止', cancelled_by_user: '已停止', unknown: '状态未知', interrupted: '已中断' }
export const CAND_LABEL: Record<string, string> = { queued: '排队中', running: '写作中', done: '已完成', adopted: '已采用', partially_adopted: '部分采用', failed: '失败', cancelled: '已停止', cancelled_by_user: '已停止', unknown: '状态未知', truncated: '输出被截断', unsupported: '模型不支持工具', incomplete: '未完成', discarded: '已弃用' }
export const ATT_LABEL: Record<string, string> = { reading: '读取中', ready: '就绪', failed: '读取失败', removed: '已移除', paused: '已暂停', off: '不发送', pending: '等待读取' }
export function candClass(status: string): string { if (['done', 'adopted', 'partially_adopted'].includes(status)) return 'ok'; if (['failed', 'truncated', 'unsupported', 'unknown', 'incomplete'].includes(status)) return 'err'; if (['cancelled', 'cancelled_by_user', 'discarded'].includes(status)) return 'warn'; return '' }
export function runClass(status: string): string { if (status === 'done') return 'ok'; if (['failed'].includes(status)) return 'err'; if (['cancelled', 'cancelled_by_user', 'unknown', 'interrupted'].includes(status)) return 'warn'; return '' }
