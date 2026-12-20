import React from 'react'
import { api } from './api.ts'
import { useState, useEffect, Pill } from './ui.tsx'

/** 作者选择带走什么：离线资产包导出/导入、独立方法修订。不默认带全书正文或别书私有内容。 */
export function Assets(props:any) {
  const { workId, toast, refreshWorks } = props
  const [methods, setMethods] = useState<any[]>([])
  const [materials, setMaterials] = useState<any[]>([])
  const [dims, setDims] = useState<any[]>([])
  const [pickM, setPickM] = useState<any>({})
  const [pickT, setPickT] = useState<any>({})
  const [includeDim, setIncludeDim] = useState(false)
  const [includeDimRefs, setIncludeDimRefs] = useState(false)
  const [edit, setEdit] = useState<any>({})
  const [busy, setBusy] = useState('')
  const [preview, setPreview] = useState('')
  const [imported, setImported] = useState<any>(null)

  const load = async () => {
    try {
      const [me, ma, di] = await Promise.all([api('/works/' + workId + '/methods/effective'), api('/works/' + workId + '/materials'), api('/works/' + workId + '/dimensions?includeInactive=1')])
      const ms = me.methods || []
      setMethods(ms)
      setMaterials(ma.materials || [])
      setDims(di.dimensions || [])
      // 默认全部不选：作者每带走一份内容，都必须来自本次明确勾选；不把空清单回退成全书或全部资料。
      setPickM((old:any) => { const next = { ...old }; for (const m of ms) if (next[m.id] === undefined) next[m.id] = false; return next })
      setPickT((old:any) => { const next = { ...old }; for (const m of (ma.materials || [])) if (next[m.id] === undefined) next[m.id] = false; return next })
      setEdit((old:any) => { const next = { ...old }; for (const m of ms) if (!next[m.id]) next[m.id] = { title: m.title, purpose: m.purpose || '', steps: (m.steps || []).join('\n') }; return next })
    } catch (e:any) { toast && toast(e.message, 'error') }
  }
  useEffect(() => { void load() }, [workId])

  const toggle = (setter:any, id:string) => setter((old:any) => ({ ...old, [id]: !old[id] }))
  const setField = (id:string, k:string, v:string) => setEdit((old:any) => ({ ...old, [id]: { ...(old[id] || {}), [k]: v } }))

  const saveMethod = async (m:any) => {
    try {
      setBusy('save-' + m.id)
      const e = edit[m.id] || {}
      const res = await api('/methods/' + m.id + '/update', { method: 'POST', body: { workId, purpose: e.purpose, steps: String(e.steps || '').split('\n').map((x:string) => x.trim()).filter(Boolean) } })
      toast && toast(res?.editedCopy ? '借来的方法只读；已把这次修订另存为本书的独立副本，原件未改，原借用引用已撤回' : '已保存这份方法的独立修订；不会改写其他书的原件或副本')
      await load()
    } catch (e:any) { toast && toast(e.message, 'error') } finally { setBusy('') }
  }

  const exportBundle = async () => {
    try {
      setBusy('export')
      const methodIds = methods.filter((m:any) => !m.borrowed && pickM[m.id]).map((m:any) => m.id)
      const materialIds = materials.filter((m:any) => pickT[m.id]).map((m:any) => m.id)
      const dimensionIds = includeDim ? dims.filter((d:any) => d.status === 'active').map((d:any) => d.id) : []
      const includeDimensions = includeDim && dimensionIds.length > 0
      if (!methodIds.length && !materialIds.length && !includeDimensions) { setPreview(''); toast && toast('没有勾选任何方法、资料或生效维度（空选 = 0 项），未生成文件', 'info'); return }
      const r = await api('/works/' + workId + '/assets/export', { method: 'POST', body: { includeText: false, includeDecisions: false, includeDimensions, includeDimensionReferences: includeDimensions && includeDimRefs, includeMethods: methodIds.length > 0, includeMaterials: materialIds.length > 0, methodIds, materialIds, dimensionIds } })
      const bundle = r.bundle || r
      setPreview(JSON.stringify({ scope: bundle.scope, methods: bundle.payload?.methods?.map((m:any) => m.title), materials: bundle.payload?.materials?.map((m:any) => m.title), dimensions: bundle.payload?.dimensions?.map((d:any) => d.name), missing: bundle.payload?.missing || bundle.missing || [] }, null, 2))
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'storyos-资产包.json'; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
      toast && toast('已导出所选资产包；未选资料、正文和未选维度都不包含')
    } catch (e:any) { toast && toast(e.message, 'error') } finally { setBusy('') }
  }

  const importFile = async (ev:any) => {
    const file = ev.target.files && ev.target.files[0]
    if (!file) return
    try {
      setBusy('import')
      const bundle = JSON.parse(await file.text())
      const r = await api('/assets/import', { method: 'POST', body: { bundle } })
      setImported(r)
      await refreshWorks && refreshWorks()
      toast && toast('资产包校验通过，已导入为新作品；原书未被改动')
      await load()
    } catch (e:any) { toast && toast('导入失败：' + e.message, 'error') } finally { setBusy(''); try { ev.target.value = '' } catch {} }
  }

  const activeDims = dims.filter((d:any) => d.status === 'active')
  const selectedMethods = methods.filter((m:any) => !m.borrowed && pickM[m.id]).map((m:any) => m.title)
  const selectedMaterials = materials.filter((m:any) => pickT[m.id]).map((m:any) => m.title)
  const selectedDimensions = includeDim ? activeDims.map((d:any) => d.name) : []
  const planned = { methods: selectedMethods, materials: selectedMaterials, dimensions: selectedDimensions, includeText: false, includeDecisions: false, includeDimensionReferences: includeDim && selectedDimensions.length > 0 && includeDimRefs, empty: !selectedMethods.length && !selectedMaterials.length && !selectedDimensions.length }

  return (<section data-testid="assets-panel" style={{ padding: 18, overflow: 'auto' }}>
    <h2>带走与继承</h2>
    <div className="so-tiny">默认全部不选，不带正文、章节名、简介、人物、偏好或授权。只导出本次明确勾选的抽象方法和资料；独立维度由你单独勾选。空选等于 0 项。导入会新建一个独立作品，不改原书。借来的方法只读；修订会另存为本书副本，不改来源书。</div>

    <h3>本书方法</h3>
    {!methods.length ? <div className="so-tiny">当前书没有可带走的方法。可先在对话里明确要求保存可重用方法，或导入已有资产包。</div> : methods.map((m:any) => (<div key={m.id} data-asset-method={m.id} style={{ padding: 10, margin: '8px 0', border: '1px solid var(--so-line)', borderRadius: 10 }}>
      <label><input type="checkbox" aria-label={'带走方法-'+m.title} checked={!m.borrowed && !!pickM[m.id]} disabled={!!m.borrowed} onChange={() => toggle(setPickM, m.id)} /> <strong>{m.title}</strong></label> <Pill tone={m.borrowed ? 'warn' : 'green'}>{m.borrowed ? '借用的方法 · 只读，不转带' : '本书所有'}</Pill>
      <div><input className="so-input" aria-label={'方法用途-'+m.id} value={edit[m.id]?.purpose || ''} onChange={(e:any) => setField(m.id, 'purpose', e.target.value)} /></div>
      <div className="so-tiny">步骤（每行一步；仅作者修订本书所有/借入方法的书面步骤，写入独立版本）：</div>
      <textarea className="so-input" aria-label={'方法步骤-'+m.id} rows={3} value={edit[m.id]?.steps || ''} onChange={(e:any) => setField(m.id, 'steps', e.target.value)} />
      <button className="so-btn small" disabled={!!busy} onClick={() => { void saveMethod(m) }}>{m.borrowed ? '修订并另存为本书副本' : '保存方法修订'}</button>
    </div>))}

    <h3>本书资料</h3>
    {materials.map((m:any) => (<label key={m.id} style={{ display: 'block', margin: '5px 0' }}><input type="checkbox" aria-label={'带走资料-'+m.title} checked={!!pickT[m.id]} onChange={() => toggle(setPickT, m.id)} /> {m.title} <span className="so-tiny">（{(m.body || '').slice(0, 32)}）</span></label>))}
    <label style={{ display: 'block', marginTop: 10 }}><input type="checkbox" aria-label="带走已生效自定义维度" checked={includeDim} onChange={(e:any) => setIncludeDim(e.target.checked)} /> 带走已生效的本书自定义维度（草案/已撤回不导出）</label>
    {includeDim && <label style={{ display: 'block', marginTop: 6 }}><input type="checkbox" aria-label="随维度携带立场人物引用" checked={includeDimRefs} onChange={(e:any) => setIncludeDimRefs(e.target.checked)} /> 同时携带立场涉及的人物引用（只带姓名/种类，不带摘要、资料、关系或正文；不选则只带维度定义并明确警告哪些立场未随行）</label>}
    <div className="so-tiny" data-testid="assets-selection-preview" style={{ marginTop: 10 }}>本次勾选预览：<code>{JSON.stringify(planned)}</code></div><div className="so-row" style={{ marginTop: 12 }}><button className="so-btn" data-testid="export-assets" disabled={!!busy || planned.empty} onClick={() => { void exportBundle() }}>导出所选资产包</button><label className="so-btn ghost" style={{ cursor: 'pointer' }}>导入资产包为新作品<input style={{ display: 'none' }} aria-label="选择资产包文件" type="file" accept=".json,application/json" onChange={importFile} /></label></div>
    {preview && <pre data-testid="assets-export-preview" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{preview}</pre>}
    {imported && <div data-testid="assets-import-result" style={{ marginTop: 10 }}><strong>导入成功：</strong>{imported.title || '新作品'} <span className="so-tiny">作品 {imported.workId}；方法 {imported.counts?.methods ?? 0}，资料 {imported.counts?.materials ?? 0}，维度 {imported.counts?.dimensions ?? 0}，正文段落 {imported.counts?.paragraphs ?? 0}，人物 {imported.counts?.entities ?? 0}，立场 {imported.counts?.dimensionPositions ?? 0}{!!(imported.missing||[]).length && <span style={{ color: 'var(--so-error)' }}>；{imported.missing.length} 条未随行：{imported.missing.map((m:any) => m.reason).join('；')}</span>}</span></div>}
  </section>)
}
