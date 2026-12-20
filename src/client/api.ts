export class ApiError extends Error {
  code: string; status: number; details: any
  constructor(message: string, code = 'ERROR', status = 0, details?: any) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; this.details = details }
}
export async function api<T = any>(path: string, opts: { method?: string; body?: any; signal?: AbortSignal } = {}): Promise<T> {
  let res: Response
  try { res = await fetch('/storyos/api' + path, { method: opts.method || 'GET', credentials: 'same-origin', headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, signal: opts.signal }) }
  catch (e: any) { if (e?.name === 'AbortError') throw e; throw new ApiError('无法连接本地 StoryOS 服务，请确认 StoryOS 仍在运行', 'NETWORK', 0) }
  let json: any = null
  try { json = await res.json() } catch { /* 非 JSON */ }
  if (!res.ok || !json || json.ok !== true) { const err = json?.error; throw new ApiError(err?.message || ('请求失败（HTTP ' + res.status + '）'), err?.code || 'HTTP_' + res.status, res.status, err?.details) }
  return json.data as T
}
export function uid(prefix = 'ui'): string { try { return prefix + '_' + crypto.randomUUID().replace(/-/g, '') } catch { return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10) } }
export function fmtTime(iso?: string | null): string { if (!iso) return ''; const d = new Date(iso); if (Number.isNaN(d.getTime())) return ''; const now = new Date(); const sameDay = d.toDateString() === now.toDateString(); const pad = (n: number) => String(n).padStart(2, '0'); return (sameDay ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + pad(d.getHours()) + ':' + pad(d.getMinutes()) }
export function fmtDuration(ms?: number | null): string { if (ms === null || ms === undefined) return '未知'; if (ms < 1000) return ms + ' 毫秒'; if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒'; return Math.floor(ms / 60000) + ' 分 ' + Math.round((ms % 60000) / 1000) + ' 秒' }
export function splitSentencesUi(text: string): { start: number; end: number; text: string }[] {
  const spans: { start: number; end: number; text: string }[] = []
  // 与域层 splitSentences 保持同一套句界与 UTF-16 偏移，候选按钮和服务端实际定位才指向同一句。
  const closers = new Set(Array.from('”’」』）)】》"\'…')); const stops = new Set(Array.from('。！？!?；;'))
  let start = 0, i = 0
  while (i < text.length) { const ch = String.fromCodePoint(text.codePointAt(i)!); i += ch.length; if (stops.has(ch)) { if ((ch === '…' || ch === '!') && i < text.length && text[i] === ch) continue; while (i < text.length) { const c = text[i]!; if (stops.has(c) || closers.has(c)) { i++ } else break } const raw = text.slice(start, i); const lead = raw.length - raw.trimStart().length; const trimmed = raw.trim(); if (trimmed) spans.push({ start: start + lead, end: start + lead + trimmed.length, text: trimmed }); start = i } }
  const raw = text.slice(start); const lead = raw.length - raw.trimStart().length; const trimmed = raw.trim(); if (trimmed) spans.push({ start: start + lead, end: start + lead + trimmed.length, text: trimmed })
  return spans
}

export async function downloadExport(workId: string, format: string): Promise<{ filename: string }> {
  const d = await api('/works/' + workId + '/export?format=' + encodeURIComponent(format))
  if (format === 'json') { const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }); triggerDownload(blob, 'storyos-open-export-' + workId + '.json'); return { filename: 'storyos-open-export-' + workId + '.json' } }
  const bin = Uint8Array.from(atob(d.base64), c => c.charCodeAt(0)); const blob = new Blob([bin], { type: 'application/octet-stream' }); triggerDownload(blob, d.filename); return { filename: d.filename }
}
export function triggerDownload(blob: Blob, filename: string): void { const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; a.style.display = 'none'; document.body.appendChild(a); a.click(); setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url) } catch {} }, 1500) }
export function base64FromBuffer(buf: ArrayBuffer): string { const bytes = new Uint8Array(buf); let binary = ''; const chunk = 0x8000; for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk)); return btoa(binary) }
export function storageGet<T = any>(key: string, fallback: T): T { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) as T : fallback } catch { return fallback } }
export function storageSet(key: string, value: any): void { try { localStorage.setItem(key, JSON.stringify(value)) } catch {} }
export function storageRemove(key: string): void { try { localStorage.removeItem(key) } catch {} }
