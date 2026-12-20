import brandIcon from '../../icon.svg'
import ReactBase from 'react'
const React: any = ReactBase
export const useState: <T = any>(init?: T | (() => T)) => [T, (value: any) => void] = (...args: any[]) => React.useState(...args)
export const useEffect: (fn: any, deps?: any) => any = (fn: any, deps?: any) => React.useEffect(fn, deps)
export const useRef: <T = any>(init?: T) => { current: T } = (...args: any[]) => React.useRef(...args)
export const useMemo: <T = any>(fn: () => T, deps?: any) => T = (fn: any, deps?: any) => React.useMemo(fn, deps)
export const useCallback = (fn: any, deps?: any) => React.useCallback(fn, deps)

export function Spinner() { return <span className="so-spinner" aria-hidden="true" /> }
export function BookGlyph({ size = 24 }: any) {
  return <img src={brandIcon} width={size} height={size} alt="" draggable={false} />
}

export function Modal({ title, onClose, children, footer, wide }: any) {
  const dialogRef = useRef<any>(null)
  useEffect(() => {
    const previous = typeof document !== 'undefined' ? document.activeElement as any : null
    const root = dialogRef.current
    const focusables = () => root ? Array.from(root.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),a[href],[tabindex]:not([tabindex="-1"])')).filter((el: any) => el.offsetParent !== null) as any[] : []
    const first = focusables()[0]; if (first) { try { first.focus() } catch {} } else if (root) root.focus()
    const h = (e: any) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose && onClose(); return }
      if (e.key !== 'Tab') return
      const nodes = focusables(); if (!nodes.length) { e.preventDefault(); if (root) root.focus(); return }
      const active = document.activeElement; const firstNode = nodes[0], lastNode = nodes[nodes.length - 1]
      if (e.shiftKey) { if (active === firstNode || active === root || !nodes.includes(active)) { e.preventDefault(); lastNode.focus() } }
      else if (active === lastNode || !nodes.includes(active)) { e.preventDefault(); firstNode.focus() }
    }
    window.addEventListener('keydown', h, true)
    return () => { window.removeEventListener('keydown', h, true); try { if (previous && typeof previous.focus === 'function' && document.contains(previous)) previous.focus() } catch {} }
  }, [onClose])
  return (<div className="so-modal-backdrop" onMouseDown={(e: any) => { if (e.target === e.currentTarget) onClose && onClose() }}><div ref={dialogRef} tabIndex={-1} className={'so-modal' + (wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-label={title}><div className="so-modal-head"><span style={{ flex: '1 1 auto' }}>{title}</span><button className="so-btn ghost small" onClick={onClose} aria-label="关闭">✕</button></div><div className="so-modal-body">{children}</div>{footer ? <div className="so-modal-foot">{footer}</div> : null}</div></div>)
}

export function Pill({ tone, children, title }: any) { return <span className={'so-pill ' + (tone || '')} title={title}>{children}</span> }
export function Empty({ children }: any) { return <div className="so-muted" style={{ padding: '14px 4px', fontSize: 13 }}>{children}</div> }
export function Field({ label, children }: any) { return <label className="so-label"><span>{label}</span>{children}</label> }
