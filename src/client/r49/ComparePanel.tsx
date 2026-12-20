import React from 'react'
import { api, uid, splitSentencesUi } from '../api.ts'
import { useState, useEffect, useRef, useMemo } from '../ui.tsx'
import { Icon, Dialog, Spinner, CAND_LABEL, candClass } from './common.tsx'

function clip(s: any, n = 260) { const t = typeof s === 'string' ? s : JSON.stringify(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t }
function paraList(c: any) {
  const p = c?.finalJson && Array.isArray(c.finalJson.paragraphs) ? c.finalJson.paragraphs : null
  if (p && p.length) return p.map((x: any) => ({ targetId: x.targetId || null, text: String(x.text ?? x.content ?? '') }))
  const t = String(c?.finalText ?? c?.draft ?? c?.finalJson?.text ?? '')
  return t ? [{ targetId: null, text: t }] : []
}
function findParaLabel(snapshot: any, pid: string) { if (!pid) return ''; for (const c of snapshot?.chapters || []) { const i = (c.paragraphs || []).findIndex((p: any) => p.id === pid); if (i >= 0) return '第 ' + (snapshot.chapters.indexOf(c) + 1) + ' 章《' + c.title + '》第 ' + (i + 1) + ' 段' } return '目标段（可能在另一处）' }

export function ComparePanel({ app }: any) {
  const { workId, snapshot, batches } = app
  const [batchId, setBatchId] = useState<string | null>(app.compareBatchId || null)
  const [batch, setBatch] = useState<any>(null); const [err, setErr] = useState(''); const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(''); const [actionErr, setActionErr] = useState<Record<string, string>>({})
  const [picked, setPicked] = useState<any>(null); const [pv, setPv] = useState<any>(null); const [pvBusy, setPvBusy] = useState(false); const [pvErr, setPvErr] = useState(''); const [choice, setChoice] = useState<any>(null); const [pvNote, setPvNote] = useState('')
  const [wholeAsk, setWholeAsk] = useState<any>(null)
  const [trace, setTrace] = useState<Record<string, any>>({}); const [traceBusy, setTraceBusy] = useState<Record<string, boolean>>({}); const [traceErr, setTraceErr] = useState<Record<string, string>>({}); const [openTrace, setOpenTrace] = useState<Record<string, boolean>>({})
  const [shown, setShown] = useState<string>(''); const pollRef = useRef<any>(null)
  // Unsaved edits follow the same durable queue as chat, scoped to this candidate and its base.
  const editKey = (c:any) => 'r49:edit:' + workId + ':' + c.id
  const pendingEdit = (c:any) => {
    const raw = app.getDraft(editKey(c))
    if (!raw) return null
    try { return JSON.parse(raw) } catch { return null }
  }
  const [draftBusy, setDraftBusy] = useState(''); const [draftMsg, setDraftMsg] = useState<Record<string, string>>({}); const [draftErr, setDraftErr] = useState<Record<string, string>>({})
  useEffect(() => { if (app.compareBatchId && app.compareBatchId !== batchId) setBatchId(app.compareBatchId) }, [app.compareBatchId])
  useEffect(() => { if (batchId && !app.batches.some((b: any) => b.id === batchId)) { setBatchId(null); } }, [batches])
  const effectiveId = batchId || (batches && batches[0]?.id) || null
  const load = async (bid: string) => { if (!bid) { setBatch(null); return } try { const r = await api('/batches/' + encodeURIComponent(bid)); setBatch(r.batch || null); setErr('') } catch (e: any) { setErr('读取试写批次失败：' + (e.message || e)) } }
  useEffect(() => { if (!effectiveId) { setBatch(null); return } setLoading(true); setPicked(null); setActionErr({}); setTrace({}); setOpenTrace({}); void load(effectiveId).finally(() => setLoading(false)) }, [effectiveId, workId])
  const live = batch && batch.id === effectiveId ? batch : null
  const pendingCands = (live?.candidates || []).some((c: any) => ['queued', 'running'].includes(c.status))
  useEffect(() => { if (!effectiveId || !live) return; if (!pendingCands) return; const t = setInterval(() => { void load(effectiveId); void app.refreshBatches(workId, true) }, 1400); return () => clearInterval(t) }, [effectiveId, pendingCands])
  useEffect(() => { if (!live) return; if (!shown || !(live.candidates || []).some((c: any) => c.id === shown)) { const firstDone = (live.candidates || []).find((c: any) => c.status === 'done') || (live.candidates || [])[0]; if (firstDone) setShown(firstDone.id) } }, [live])

  const reloadAll = async () => { if (effectiveId) await load(effectiveId); await app.refreshBatches(workId, true); await app.refreshSnapshot(workId, { silent: true }) }
  const retry = async (c: any) => { setBusy('retry-' + c.id); setActionErr((p: any) => ({ ...p, [c.id]: '' })); try { await api('/candidates/' + c.id + '/retry', { method: 'POST', body: { opId: uid('retry') } }); app.toast('只重试这一版；其他版本不会重发'); await load(effectiveId); await app.refreshBatches(workId, true) } catch (e: any) { setActionErr((p: any) => ({ ...p, [c.id]: '重试失败：' + e.message })) } finally { setBusy('') } }
  const cancelCand = async (c: any) => { setBusy('cancel-' + c.id); try { await api('/candidates/' + c.id + '/cancel', { method: 'POST', body: { reason: '作者停止这一版' } }); app.toast('已请求停止这一版，迟到结果不会写入'); await load(effectiveId) } catch (e: any) { setActionErr((p: any) => ({ ...p, [c.id]: '停止失败：' + e.message })) } finally { setBusy('') } }
  const discardCand = async (c: any) => { setBusy('discard-' + c.id); setActionErr((p: any) => ({ ...p, [c.id]: '' })); try { const r = await api('/candidates/' + c.id + '/discard', { method: 'POST', body: { workId, opId: uid('discard') } }); if (r?.opId) app.pushOp(r.opId, undefined, '弃用候选'); app.toast('已弃用第 ' + c.idx + ' 版；其他版本和正式正文不变，可在书稿顶部撤销'); await load(effectiveId); await app.refreshBatches(workId, true) } catch (e: any) { setActionErr((p: any) => ({ ...p, [c.id]: '弃用失败：' + e.message })) } finally { setBusy('') } }
  const cancelBatch = async () => { if (!live) return; setBusy('cancel-batch'); try { await api('/batches/' + live.id + '/cancel', { method: 'POST', body: { reason: '作者取消本批试写' } }); app.toast('已取消本批尚在进行的版本；已完成的稿保留'); await load(live.id) } catch (e: any) { setActionErr((p: any) => ({ ...p, batch: '取消批次失败：' + e.message })) } finally { setBusy('') } }

  // R49：未完成版保留完整可读草稿；作者可亲手续末句/续写并保存为草稿版本，再只接着这一版重写。后端未实现时如实报 404，不伪装保存成功。
  const versionCount = (nc: any) => Array.isArray(nc?.draftVersions) ? nc.draftVersions.length : (nc?.draftVersions && Array.isArray(nc.draftVersions.versions) ? nc.draftVersions.versions.length : (typeof nc?.draftVersions === 'number' ? nc.draftVersions : (nc?.draftVersion ?? null)))
  const saveDraft = async (c: any, thenRetry: boolean) => {
    const originalEdit = app.getDraft(editKey(c))
    const pending = pendingEdit(c)
    const text = pending?.text ?? c.readableDraft ?? c.draft ?? c.finalText ?? ''
    if (thenRetry && !text.trim()) return retry(c)
    if (!text.trim()) { setDraftErr((p: any) => ({ ...p, [c.id]: '这一版还没有可保存的草稿文字；先写下你想保留的末句或续写。' })); return }
    setDraftBusy(c.id); setDraftErr((p: any) => ({ ...p, [c.id]: '' })); setDraftMsg((p: any) => ({ ...p, [c.id]: '' }))
    let ok = false
    try {
      const body: any = { text }; if (pending?.base || c.draftHash) body.expectedDraftHash = pending?.base || c.draftHash
      const res = await api('/candidates/' + c.id + '/draft', { method: 'POST', body })
      let nc = res?.candidate || res
      try { const detail = await api('/candidates/' + c.id); if (detail && detail.id) nc = { ...(nc || {}), ...detail } } catch {}
      if (nc && typeof nc === 'object' && (nc.draft !== undefined || nc.draftHash !== undefined || nc.draftVersions !== undefined)) {
        setBatch((prev: any) => prev ? { ...prev, candidates: (prev.candidates || []).map((x: any) => x.id === c.id ? { ...x, ...nc } : x) } : prev)
      }
      if (originalEdit) await app.clearDraftAfterSend(editKey(c),originalEdit)
      const vc = versionCount(nc && typeof nc === 'object' ? nc : c)
      setDraftMsg((p: any) => ({ ...p, [c.id]: '已保存你的续句到这一版草稿' + (vc !== null && vc !== undefined ? ' · 草稿版本 ' + vc : '') + '（正式正文未改）' }))
      ok = true
    } catch (e: any) {
      setDraftErr((p: any) => ({ ...p, [c.id]: e.status === 404 ? '当前后端尚未支持保存候选续写（404）：续句没有保存，也没有重发。' : '保存续句失败：' + (e.message || e) }))
    } finally { setDraftBusy('') }
    if (!ok) return
    if (thenRetry) {
      setDraftBusy(c.id + ':retry')
      try { await api('/candidates/' + c.id + '/retry', { method: 'POST', body: { opId: uid('retry') } }); app.toast('已保存你的续句，并只接着这一版重写；其他版本不重跑'); await load(effectiveId); await app.refreshBatches(workId, true) } catch (e: any) { setDraftErr((p: any) => ({ ...p, [c.id]: '已保存续句，但接着写失败：' + (e.message || e) })) } finally { setDraftBusy('') }
    } else { void app.refreshBatches(workId, true) }
  }

  const chooseSentence = async (c: any, s: any) => {
    setPicked({ candidateId: c.id, idx: c.idx, start: s.start, end: s.end, text: s.text }); setChoice(null); setPv(null); setPvErr(''); setPvNote(''); setPvBusy(true)
    try { const data = await api('/candidates/' + c.id + '/sentence-preview', { method: 'POST', body: { workId, candidateSpan: { start: s.start, end: s.end } } }); setPv(data) } catch (e: any) { setPv(null); setPvErr('预览落点失败：' + (e.message || e)) } finally { setPvBusy(false) }
  }
  const reChoose = async (opt: any) => { if (!picked) return; setChoice(opt); setPvBusy(true); setPvErr(''); try { const body: any = { workId, candidateSpan: { start: picked.start, end: picked.end } }; if (opt.targetSentenceIndex !== undefined) body.targetSentenceIndex = opt.targetSentenceIndex; else body.targetSpan = opt.targetSpan; const data = await api('/candidates/' + picked.candidateId + '/sentence-preview', { method: 'POST', body }); setPv(data) } catch (e: any) { setPv(null); setPvErr('预览落点失败：' + (e.message || e)) } finally { setPvBusy(false) } }
  const adoptSentence = async () => { if (!picked || !pv || pv.status !== 'unique' || pvBusy) return; setPvBusy(true); setPvErr(''); try { const body: any = { mode: 'sentence', workId, opId: uid('op_ui'), candidateSpan: { start: picked.start, end: picked.end } }; if (choice) { if (choice.targetSentenceIndex !== undefined) body.targetSentenceIndex = choice.targetSentenceIndex; else body.targetSpan = choice.targetSpan } const res = await api('/candidates/' + pv.candidateId + '/adopt', { method: 'POST', body }); if (res?.opId) app.pushOp(res.opId, undefined, '采用候选句'); const conflicts = res?.conflicts?.length || 0; app.toast(conflicts ? '已采用这句，另有 ' + conflicts + ' 处冲突保留；可在书稿顶部撤销' : '已采用这句 · 可在书稿顶部撤销'); const targetPid = res?.adopted?.[0]?.paragraphId || pv.targetParagraphId; setPicked(null); setPv(null); await app.refreshSnapshot(workId, { silent: true }); await app.refreshBatches(workId, true); app.setViewAndUndoLabel?.(); if (targetPid) { app.jumpToParagraphInDesk(targetPid) } else app.setView('desk') } catch (e: any) { setPvErr('采用未完成：' + (e.message || e)) } finally { setPvBusy(false) } }
  const adoptWhole = async () => { const c = wholeAsk; if (!c) return; setBusy('whole-' + c.id); try { const res = await api('/candidates/' + c.id + '/adopt', { method: 'POST', body: { mode: 'full', workId, opId: uid('op_ui') } }); if (res?.opId) app.pushOp(res.opId, undefined, '采用整版候选'); const n = res?.adopted?.length || 0, k = res?.conflicts?.length || 0; app.toast(k ? '整版部分采用：' + n + ' 处写入，' + k + ' 处冲突保留；可在书稿顶部撤销' : '已采用第 ' + c.idx + ' 版整版（' + n + ' 处写入）· 可在书稿顶部撤销'); setWholeAsk(null); const targetPid = res?.adopted?.[0]?.paragraphId; await app.refreshSnapshot(workId, { silent: true }); await app.refreshBatches(workId, true); if (targetPid) app.jumpToParagraphInDesk(targetPid); else app.setView('desk') } catch (e: any) { setActionErr((p: any) => ({ ...p, [c.id]: '整版采用失败：' + (e.message || e) })); setWholeAsk(null); app.toast('整版采用失败：' + e.message, 'error') } finally { setBusy('') } }

  const loadTrace = async (c: any) => { if (trace[c.id] || traceBusy[c.id]) return; setTraceBusy((p: any) => ({ ...p, [c.id]: true })); setTraceErr((p: any) => ({ ...p, [c.id]: '' })); try { const d = await api('/candidates/' + c.id + '?trace=1'); setTrace((p: any) => ({ ...p, [c.id]: d })) } catch (e: any) { setTraceErr((p: any) => ({ ...p, [c.id]: '读取调用记录失败：' + (e.message || e) })) } finally { setTraceBusy((p: any) => ({ ...p, [c.id]: false })) } }
  const toggleTrace = (c: any) => { const next = !openTrace[c.id]; setOpenTrace((p: any) => ({ ...p, [c.id]: next })); if (next) void loadTrace(c) }

  const draftEditable = (st: string) => ['done', 'adopted', 'partially_adopted', 'incomplete', 'failed', 'cancelled', 'cancelled_by_user', 'unknown', 'truncated', 'unsupported', 'interrupted'].includes(st)
  const draftEditorBody = (c: any, ready: boolean) => (<div data-testid={'draft-continue-' + c.idx}>
    <div className='r49-small' style={{ marginBottom: 4 }}>{ready ? '可以直接在这里手改这一版草稿或续写末句；保存后只改这一版的草稿，不改正式正文，也不自动重写。想接着写再点“接着这一版写”（只重跑这一版）。' : '这一版尚未完成：以下是已收到的完整草稿（' + Array.from(String(c.readableDraft ?? c.draft ?? c.finalText ?? '')).length + ' 字）。你可以直接在这里接写末句或续写，保存后只接着这一版重写，也可以原样只重试。'}</div>
    <textarea className='r49-draft-editor' aria-label={'第 ' + c.idx + ' 版草稿，可直接续写'} rows={Math.min(18, Math.max(5, Math.ceil(Array.from(String(pendingEdit(c)?.text ?? c.readableDraft ?? c.draft ?? c.finalText ?? '')).length / 34)))} spellCheck={false} value={pendingEdit(c)?.text ?? c.readableDraft ?? c.draft ?? c.finalText ?? ''} placeholder='这一版还没有输出文字；可以写下想让它接着展开的末句或开头，再点“保存我的续句”。' onChange={(e: any) => { app.setDraft(editKey(c),JSON.stringify({base:pendingEdit(c)?.base || c.draftHash,text:e.target.value})); setDraftMsg((p: any) => ({ ...p, [c.id]: '' })) }} />
    {c.authorEdited || c.workingDraft || (c.draftVersions && (Array.isArray(c.draftVersions) ? c.draftVersions.length : true)) ? <p className='r49-small' style={{ marginTop: 4 }}>{c.authorEdited ? '包含作者亲手改稿/续写' : ''}{c.workingDraft ? ' · 有等待续写的作者草稿' : ''} · 草稿版本 {versionCount(c) !== null && versionCount(c) !== undefined ? versionCount(c) : '已保存'}{c.draftHash ? ' · 校验 ' + String(c.draftHash).slice(0, 10) : ''}</p> : null}
    <div className='r49-row' style={{ marginTop: 8 }}>
      <button type='button' className='r49-line' disabled={!!draftBusy} onClick={() => void saveDraft(c, false)} data-testid={'save-draft-' + c.idx}><Icon n='check' size={15} />{draftBusy === c.id ? '保存中…' : '保存我的续句'}</button>
      <button type='button' className='r49-raise' disabled={!!draftBusy} onClick={() => void saveDraft(c, true)} data-testid={'continue-draft-' + c.idx}><Icon n='pen' size={15} />{draftBusy === c.id + ':retry' ? '正在接着写…' : '接着这一版写'}</button>
    </div>
    <p className='r49-small' style={{ marginTop: 4 }}>再次编辑前建议先保存，避免覆盖你在别处的改动；同一版不会因保存而调用模型。{pendingEdit(c) ? '有手改，尚未提交为新版本' : '与草稿一致'}{pendingEdit(c) && <button type="button" onClick={()=>{if(window.confirm('放弃这次手改并返回上次保存的版本？')) app.setDraft(editKey(c),'')}}>放弃手改</button>}</p>
    {draftMsg[c.id] ? <p className='r49-small' role='status' data-testid={'draft-msg-' + c.idx}>{draftMsg[c.id]}</p> : null}
    {draftErr[c.id] ? <p className='r49-draft-err' role='alert' data-testid={'draft-err-' + c.idx} style={{ marginTop: 8 }}>{draftErr[c.id]}</p> : null}
  </div>)
  const previewNodes = useMemo(() => { if (!pv || pv.status !== 'unique' || !pv.placement) return null; const t = String(pv.currentText || ''); const pl = pv.placement; const before = t.slice(0, pl.start), after = t.slice(pl.end); return <>{before}{!pl.inserted ? <del className="r49-del">{t.slice(pl.start, pl.end)}</del> : null}<ins className="r49-ins">{pv.candidateText}</ins>{after}</> }, [pv])

  const batchesArr = batches || []
  if (!workId) return null
  return (<main className='r49-stage' data-view='compare' aria-label='两版试写比较'>
    <div className='r49-maphead' data-testid='compare-head'>
      <button type='button' className='r49-line' onClick={() => app.setView('desk')}><Icon n='back' size={15} />回到书稿</button>
      <strong>两版试写比较</strong>
      {batchesArr.length > 1 ? (<label className='r49-small' style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>批次 <select aria-label='选择批次' value={effectiveId || ''} onChange={(e: any) => { setBatchId(e.target.value); app.setCompareBatchId(e.target.value) }} style={{ maxWidth: 250 }}>{batchesArr.map((b: any) => <option key={b.id} value={b.id}>{String(b.createdAt || '').slice(5, 16).replace('T', ' ')} · {(b.instruction || '').slice(0, 22)}{b.instruction && b.instruction.length > 22 ? '…' : ''} · {b.candidates?.length || 0} 版</option>)}</select></label>) : null}
      <span className='r49-grow' />
      {live ? <span className={'r49-draft-state ' + (['done'].includes(live.status) ? 'ok' : ['failed', 'error'].includes(live.status) ? 'err' : pendingCands ? '' : 'warn')}>{live.status === 'done' ? '批次已完成' : live.status === 'cancelled' ? '批次已取消' : live.status === 'partial' ? '部分版本完成' : live.status === 'failed' ? '批次失败' : live.status === 'error' ? '批次出错' : pendingCands ? '正在写作…' : live.status}</span> : null}
      <button type='button' className='r49-line' onClick={() => void reloadAll()}><Icon n='refresh' size={15} />刷新</button>
      {live && pendingCands ? <button type='button' className='r49-line' onClick={() => void cancelBatch()} disabled={busy === 'cancel-batch'}><Icon n='minus' size={14} />取消本批</button> : null}
      <button type='button' className='r49-line' onClick={() => { app.setChatOpen(true); app.bumpChatFocus() }}><Icon n='chat' size={15} />去对话里说想法</button>
    </div>
    <div className='r49-scroll' data-testid='compare-scroll'>
      <div className='r49-compare'>
        {err ? <div className='r49-chat-error' role='alert'>{err}<button type='button' className='r49-line' onClick={() => void reloadAll()}>重试</button></div> : null}
        {!effectiveId || (!live && !loading) ? (<div className='r49-emptybox' data-testid='compare-empty'><h2>还没有可以并读的试写</h2><p>在对话里请助手对某一段“按这个想法写两版，先别揭底”，模型发起候选后，这里会出现真实的版本、落点预览和采用回执。整版采用或只取一句都会先给你看改动，可撤销。</p><div className='r49-row' style={{ justifyContent: 'center', marginTop: 12 }}><button type='button' className='r49-primary' onClick={() => { app.setChatOpen(true); app.bumpChatFocus() }}><Icon n='chat' size={15} />去对话里发起</button><button type='button' className='r49-line' onClick={() => void reloadAll()}><Icon n='refresh' size={15} />刷新批次</button></div></div>) : null}
        {loading && !live ? <div className='r49-welcome'><Spinner />正在读取试写批次…</div> : null}
        {live ? (<>
          {live.instruction ? <p className='r49-small' style={{ margin: '0 0 10px', maxWidth: 980 }}>本次委托：{live.instruction}　·　发起于 {String(live.createdAt || '').slice(0, 16).replace('T', ' ')}</p> : null}
          {live.target?.targets?.length ? <p className='r49-small' style={{ margin: '0 0 12px' }}>目标：{(live.target.targets || []).map((t: any) => findParaLabel(snapshot, t.paragraphId)).filter(Boolean).join('；')}　·　这里只显示各版的实际文字；未完成的版本不会被当作成稿，也没有固定审核结论。</p> : null}
          {actionErr.batch ? <div className='r49-chat-error' role='alert'>{actionErr.batch}</div> : null}
          {(live.candidates || []).length > 1 ? (<div className='r49-seg r49-compare-mobtabs' role='tablist' aria-label='选择版本' style={{ display: 'none', marginBottom: 12, width: 'fit-content' }}>{(live.candidates || []).map((c: any) => <button type='button' role='tab' key={c.id} aria-selected={shown === c.id} className={shown === c.id ? 'on' : ''} onClick={() => setShown(c.id)}>第 {c.idx} 版</button>)}</div>) : null}
          <div className={'r49-comparegrid' + ((live.candidates || []).length >= 3 ? ' three' : '')}>
            {(live.candidates || []).map((c: any) => {
              const st = c.status; const cls = candClass(st); const label = CAND_LABEL[st] || st; const ready = ['done', 'adopted', 'partially_adopted'].includes(st)
              const paras = paraList(c); const single = paras.length === 1 && (live.target?.targets?.length === 1 || c.finalJson?.paragraphs?.length === 1 || paras[0].targetId)
              const sents = single ? splitSentencesUi(paras[0].text) : []
              const dir = c.direction || (Array.isArray(live.meta?.versionDirections) ? live.meta.versionDirections[c.idx - 1] : null)
              const showed = !shown || shown === c.id; const tr = trace[c.id]
              const errText = c.error || ''; const canRetry = ['failed', 'cancelled', 'cancelled_by_user', 'unknown', 'truncated', 'unsupported', 'incomplete'].includes(st); const canCancel = ['queued', 'running'].includes(st)
              return (<article key={c.id} className='r49-draft' data-shown={showed ? '1' : '0'} data-candidate-id={c.id} data-status={st} data-testid={'candidate-' + c.idx}>
                <div className='r49-draft-head'><span className='r49-eyebrow'>第 {c.idx} 版</span><span className={'r49-draft-state ' + cls}>{label}{['queued', 'running'].includes(st) ? '…' : ''}</span>{['queued', 'running'].includes(st) ? <Spinner /> : null}</div>
                {dir ? <h2>{dir}</h2> : null}
                {c.staleAgainstAuthorEdit ? <p className='r49-draft-warn'>你在候选生成后手改过目标段：采用时会按当前正式原文重新核对落点、保留无关改动；旧候选的分析与用量不再代表现在。</p> : null}
                {errText ? <p className='r49-draft-err' role='alert'>{errText}</p> : null}
                {c.delivery && c.delivery.note ? <p className='r49-small' style={{ margin: '4px 0 8px' }}>{c.delivery.note}</p> : null}
                {st === 'discarded' ? <p className='r49-draft-err'>这一版已被你弃用，不再提供可采用文字。其他版本不受影响。</p> : null}
                {st === 'unknown' ? <p className='r49-draft-warn'>状态未知：上次执行中断，已收到的部分保留在此；不会自动重发。可只重试这一版。</p> : null}
                {st !== 'discarded' && draftEditable(st) && !ready ? draftEditorBody(c, ready) : null}
                {ready && st !== 'discarded' ? (<details className='r49-details' style={{ marginTop: 10 }} data-testid={'draft-edit-details-' + c.idx}><summary>亲手续写 / 手改这一版草稿…</summary><div style={{ marginTop: 8 }}>{draftEditorBody(c, ready)}</div></details>) : null}
                {paras.length && st !== 'discarded' && ready ? (paras.length > 1 || !single ? (<div className='r49-prose'>{paras.map((p: any, i: number) => <div key={i} style={{ marginBottom: 12 }}>{paras.length > 1 ? <div className='r49-small' style={{ fontFamily: 'inherit' }}>{p.targetId ? findParaLabel(snapshot, p.targetId) : '新增段落'}</div> : null}{p.text}</div>)}</div>) : (<div className='r49-prose r49-outtext' data-testid={'outtext-' + c.idx}>{sents.length ? sents.map((s: any, i: number) => (<React.Fragment key={i}><button type='button' className={'r49-sent' + (picked && picked.candidateId === c.id && picked.start === s.start && picked.end === s.end ? ' picked' : '')} onClick={() => void chooseSentence(c, s)} title='点这一句，预览放回原文的落点'>{s.text}</button>{' '}</React.Fragment>)) : paras[0].text}</div>)) : null}
                {ready && single ? <p className='r49-small' style={{ marginTop: 10 }}>点一句可先看它落回原文的增删范围；预览或取消都不改稿。</p> : null}
                {ready && !single ? <p className='r49-small' style={{ marginTop: 10 }}>这一版包含多个落点或新增段落，可按整版采用；采用前会显示将写入的正文。</p> : null}
                {actionErr[c.id] ? <p className='r49-draft-err' role='alert' style={{ marginTop: 10 }}>{actionErr[c.id]}</p> : null}
                <div className='r49-row'>
                  {ready ? <button type='button' className='r49-primary' disabled={busy === 'whole-' + c.id} onClick={() => setWholeAsk(c)} data-testid={'adopt-whole-' + c.idx}><Icon n='check' size={15} />采用整版…</button> : null}
                  {canRetry && ready ? <button type='button' className='r49-line' disabled={busy === 'retry-' + c.id} onClick={() => void retry(c)} data-testid={'retry-' + c.idx}><Icon n='refresh' size={15} />{busy === 'retry-' + c.id ? '正在重试…' : '只重试这一版'}</button> : null}
                  {canCancel ? <button type='button' className='r49-line' disabled={busy === 'cancel-' + c.id} onClick={() => void cancelCand(c)}><Icon n='minus' size={14} />停止这一版</button> : null}
                  {st !== 'discarded' ? <button type='button' className='r49-line' disabled={busy === 'discard-' + c.id} onClick={() => void discardCand(c)}><Icon n='trash' size={14} />弃用这一版</button> : null}
                  <button type='button' className='r49-raise' onClick={() => toggleTrace(c)} aria-expanded={!!openTrace[c.id]}><Icon n='history' size={15} />{openTrace[c.id] ? '收起调用记录' : '来源、回执与用量'}</button>
                </div>
                {openTrace[c.id] ? (<div className='r49-details' style={{ padding: '10px 12px' }} data-testid={'trace-' + c.idx}>
                  {traceBusy[c.id] ? <p className='r49-muted'><Spinner />正在读取真实调用与用量…</p> : traceErr[c.id] ? <div className='r49-chat-error' role='alert'>{traceErr[c.id]}<button type='button' className='r49-line' onClick={() => { setTrace((p: any) => ({ ...p, [c.id]: null })); void loadTrace(c) }}>重试</button></div> : tr ? (<div>
                    <div className='r49-small'>用量回执：{tr.usage ? clip(tr.usage, 240) : '未返回（未知）'} · 费用：{tr.usage && (tr.usage.cost ?? tr.usage.totalCost ?? tr.usage.estimatedCost) !== undefined ? String(tr.usage.cost ?? tr.usage.totalCost ?? tr.usage.estimatedCost) : '未知（未返回计费）'}</div>
                    <div className='r49-small' style={{ marginTop: 4 }}>尝试次数：{Array.isArray(tr.attempts) ? tr.attempts.length : '未返回'} · 工具调用：{Array.isArray(tr.toolCalls) ? tr.toolCalls.length : '未返回'} 次</div>
                    <div className='r49-small' style={{ marginTop: 4 }}>以上来自实际保存的候选调用记录；只陈述实际回执，不作通用核实保证。</div>
                    {(tr.draftVersions || []).length ? <div className='r49-small' style={{ marginTop: 4 }}>草稿版本：{(tr.draftVersions || []).map((v: any, i: number) => (i ? '；' : '') + (v.kind || v.source || '版本') + '（' + (v.charCount ?? '?') + ' 字' + (v.engine ? ' · ' + v.engine : '') + '）').join('')}</div> : null}
                    {(tr.runs || []).map((r: any) => <div key={r.id} className={'r49-tool' + (r.status === 'failed' ? ' err' : '')}><strong>运行 {r.id}</strong> · {r.status}{r.attempt ? ' · 第 ' + r.attempt + ' 次尝试' : ''}{r.error ? ' · ' + clip(r.error, 180) : ''}<br /><span className='r49-small'>用量：</span>{r.tokens ? clip(r.tokens, 200) : '未知'}</div>)}
                    {(tr.toolCalls || []).map((tc: any) => <div key={tc.id} className={'r49-tool' + (tc.isError ? ' err' : '')}><strong>{tc.name}</strong>{tc.isError ? ' · 失败' : ''}{tc.readOnly ? ' · 只读' : ''}<br /><span className='r49-small'>参数：</span>{clip(tc.args, 200)}<br /><span className='r49-small'>实际回执：</span>{clip(tc.result, 320)}</div>)}
                    {(tr.llmCalls || []).slice(-6).map((l: any) => <div key={l.id} className={'r49-tool' + (l.error ? ' err' : '')}><strong>{l.provider || ''} {l.model || ''}</strong> · {l.purpose || 'call'} · {l.status}{l.latencyMs != null ? ' · ' + l.latencyMs + 'ms' : ''}{l.error ? ' · ' + clip(l.error, 160) : ''}<br /><span className='r49-small'>用量：</span>{l.usage && Object.keys(l.usage).length ? clip(l.usage, 180) : '未知'}{l.responseText ? <><br /><span className='r49-small'>返回文字：</span>{clip(l.responseText, 260)}</> : null}</div>)}
                    {!(tr.runs || []).length && !(tr.toolCalls || []).length && !(tr.llmCalls || []).length ? <p className='r49-muted'>后端没有返回这一版的调用明细。</p> : null}
                  </div>) : null}
                </div>) : null}
              </article>)
            })}
          </div>
        </>) : null}
      </div>
    </div>
    {picked ? (<Dialog title={'第 ' + picked.idx + ' 版选句 · 预览落点'} onClose={() => { if (!pvBusy) { setPicked(null); setPv(null); setPvErr(''); setChoice(null) } }} wide footer={<><button type='button' className='r49-line' onClick={() => { if (!pvBusy) { setPicked(null); setPv(null); setPvErr(''); setChoice(null) } }}>取消，不改稿</button>{pv && pv.status === 'unique' ? <button type='button' className='r49-primary' disabled={pvBusy} onClick={() => void adoptSentence()} data-testid='confirm-adopt'><Icon n='check' size={15} />{pvBusy ? '采用中…' : (pv.placement?.inserted ? '确认插入这句' : '确认采用这句')}</button> : null}</>}>
      <div className='r49-small'>选中的候选原句：</div><q className='r49-previewbox' style={{ display: 'block', margin: '6px 0 12px' }}>{picked.text}</q>
      {pvErr ? <div className='r49-chat-error' role='alert'>{pvErr}<button type='button' className='r49-line' onClick={() => void chooseSentence({ id: picked.candidateId, idx: picked.idx }, { start: picked.start, end: picked.end })}>重新预览</button></div> : null}
      {pvBusy && !pv ? <p className='r49-muted'><Spinner />正在只读核对原稿落点，不会写入…</p> : null}
      {pv ? (pv.status === 'unique' ? (<div data-testid='sentence-preview' data-placement-status='unique'>
        <div className='r49-row'><span className='r49-draft-state ok'>{pv.placement?.inserted ? '明确插入点' : '明确替换目标'}</span><span className='r49-small'>目标：{findParaLabel(snapshot, pv.targetParagraphId)} · 正式稿 v{pv.currentVersion}</span>{pvBusy ? <Spinner /> : null}</div>
        {pv.targetEdited ? <p className='r49-draft-warn' style={{ marginTop: 8 }}>你已手改过这段原文：下面是按当前正式原文重新核对后的落点，无关改动会保留。</p> : null}
        <div className='r49-small' style={{ marginTop: 10 }}>放回原文后的样子（绿色为新增，划线为移除）：</div>
        <div className='r49-previewbox' data-testid='sentence-preview-text'>{previewNodes}</div>
        {Array.isArray(pv.options) && pv.options.length ? (<details className='r49-details' open={!!choice}><summary>改放到别的位置（{pv.options.length} 个可选落点）</summary><div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>{pv.options.map((o: any) => <button type='button' key={o.id} className={choice === o ? 'r49-soft' : 'r49-line'} style={{ fontSize: 12, padding: '4px 8px', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => void reChoose(o)}>{o.id === choice?.id ? '● ' : ''}{o.label}</button>)}</div></details>) : null}
        <p className='r49-small' style={{ marginTop: 8 }}>确认后只改这一处，是一次正式写入，可在书稿顶部“撤销上一操作”取回原文。取消或预览不会改动正文。</p>
      </div>) : (<div data-testid='sentence-preview' data-placement-status={pv.status}>
        <div className='r49-draft-warn' role='status'><strong>{pv.status === 'ambiguous' ? '落点不唯一，尚未写入' : pv.status === 'locked' ? '目标段落已锁定，尚未写入' : '原文已变化，尚未写入'}</strong><br />{pv.reason || '无法确定这句话在原文中的唯一落点。'}</div>
        <p className='r49-small'>可以回到候选里换一句，或明确改放的位置：</p>
        {Array.isArray(pv.options) && pv.options.length ? (<div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>{pv.options.filter((o: any) => o.kind === 'replace').map((o: any) => <button type='button' key={o.id} className={choice === o ? 'r49-soft' : 'r49-line'} style={{ fontSize: 12, padding: '4px 8px', whiteSpace: 'normal', textAlign: 'left' }} onClick={() => void reChoose(o)}>{o.label}</button>)}</div>) : null}
      </div>)) : null}
      {pvNote ? <p className='r49-small'>{pvNote}</p> : null}
    </Dialog>) : null}
    {wholeAsk ? (<Dialog title={'采用第 ' + wholeAsk.idx + ' 版整版？'} onClose={() => setWholeAsk(null)} footer={<><button type='button' className='r49-line' onClick={() => setWholeAsk(null)}>取消，不改稿</button><button type='button' className='r49-primary' disabled={busy === 'whole-' + wholeAsk.id} onClick={() => void adoptWhole()}><Icon n='check' size={15} />{busy === 'whole-' + wholeAsk.id ? '采用中…' : '确认采用整版'}</button></>}>
      <p>将把第 {wholeAsk.idx} 版写入其目标位置；若你手改过原文或目标被锁定，服务端会按当前原文重新核对并保留冲突，不会静默覆盖。</p>
      {batch?.target?.targets?.length ? <p className='r49-small' style={{ marginTop: 6 }}>目标：{(batch.target.targets || []).map((t: any) => findParaLabel(snapshot, t.paragraphId)).join('；')}</p> : null}
      <div className='r49-previewbox' style={{ maxHeight: '34vh' }}>{paraList(wholeAsk).map((p: any, i: number) => <div key={i} style={{ marginBottom: 10 }}><ins className='r49-ins'>{p.text}</ins></div>)}</div>
      <p className='r49-small'>确认后是一次正式写入，可在书稿顶部“撤销上一操作”取回原文。取消不改稿。</p>
    </Dialog>) : null}
  </main>)
}
