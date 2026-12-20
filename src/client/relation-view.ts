/** Pure presentation semantics for relationship direction. Domain still owns persistence/validation. */
export type RelationKind = 'causal' | 'association' | 'undirected'
export type RelationLike = { fromId?: string; toId?: string; directed?: boolean | number; semantic?: string | null; type?: string; label?: string; data?: Record<string, any> }
export function relationKind(r: RelationLike): RelationKind {
  if (r.directed === false || r.directed === 0) return 'undirected'
  return r.semantic === 'causal' ? 'causal' : 'association'
}
export function relationKindLabel(kind: RelationKind): string {
  return kind === 'causal' ? '明确因果' : kind === 'association' ? '有向普通关联' : '无向关系'
}
export function relationShortLabel(kind: RelationKind): string {
  return kind === 'causal' ? '因果' : kind === 'association' ? '关联' : '无向'
}
export function relationDisplayName(r: RelationLike): string {
  return String(r.label || r.type || '关系')
}
export function relationGlyph(kind: RelationKind, fromName: string, toName: string): string {
  return kind === 'causal' ? fromName + ' → ' + toName + '（原因 → 结果）' : kind === 'association' ? fromName + ' → ' + toName + '（有向关联）' : fromName + ' ↔ ' + toName + '（无向，不作因果）'
}
export function relationVisual(r: RelationLike): { kind: RelationKind; stroke: string; width: number; dash: string | undefined; arrow: boolean; marker: string } {
  const kind = relationKind(r)
  if (kind === 'causal') return { kind, stroke: 'var(--so-blue)', width: 2.4, dash: undefined, arrow: true, marker: 'filled-triangle' }
  if (kind === 'association') return { kind, stroke: 'var(--so-secondary)', width: 1.5, dash: undefined, arrow: true, marker: 'open-chevron' }
  return { kind, stroke: 'var(--so-tertiary)', width: 1.5, dash: '5 4', arrow: false, marker: 'none' }
}
/** Arrowhead sits on the directed segment, behind the target node, always pointing from→to. */
export function arrowGeometry(from:{x:number;y:number},to:{x:number;y:number},kind?:RelationKind): { tip:{x:number;y:number}; base:{x:number;y:number}; wings:[{x:number;y:number},{x:number;y:number}]; points:string } | null {
  const dx=to.x-from.x,dy=to.y-from.y,len=Math.hypot(dx,dy);if(len<1)return null
  const ux=dx/len,uy=dy/len,px=-uy,py=ux
  const frac=kind==='causal'?0.68:0.66, size=kind==='causal'?13:10, tip={x:from.x+dx*frac,y:from.y+dy*frac}
  const back=kind==='causal'?size:size*0.55,w=kind==='causal'?size*0.48:size*0.9
  const base={x:tip.x-ux*back,y:tip.y-uy*back}, wings=[{x:tip.x-ux*back+px*w,y:tip.y-uy*back+py*w},{x:tip.x-ux*back-px*w,y:tip.y-uy*back-py*w}] as [{x:number;y:number},{x:number;y:number}]
  return {tip,base,wings,points:[tip,...wings].map(p=>p.x.toFixed(1)+','+p.y.toFixed(1)).join(' ')}
}
