import React from 'react'
import { api, uid } from '../api.ts'
import { useState, useEffect, useRef } from '../ui.tsx'
import { Icon, Dialog, caretBox, chapterChars, fmtNum } from './common.tsx'

function Para({ app, chapter, p, index, count }: any) {
  const d = app.drafts[p.id]; const value = d ? d.text : p.text
  const ref = useRef<any>(null); const composing = useRef(false)
  const resize = () => { const ta = ref.current; if (!ta) return; try { ta.style.height = 'auto'; const h = ta.scrollHeight; ta.style.height = Math.max(h, parseFloat(window.getComputedStyle(ta).lineHeight) || 36) + 'px' } catch {} }
  useEffect(() => { resize() }, [value])
  useEffect(() => { const h = () => resize(); window.addEventListener('resize', h); return () => window.removeEventListener('resize', h) }, [])
  const fr = app.focusRequest
  useEffect(() => {
    if (!fr || fr.paragraphId !== p.id) return
    const ta = ref.current; if (!ta) return
    const t = setTimeout(() => { try { ta.focus({ preventScroll: true }); const off = Math.max(0, Math.min(ta.value.length, fr.offset ?? ta.value.length)); ta.setSelectionRange(off, off); ta.scrollIntoView({ block: 'center', behavior: 'auto' }); resize() } catch {} }, 40)
    return () => clearTimeout(t)
  }, [fr?.tick])
  const reportSel = () => {
    const ta = ref.current; if (!ta) return
    const s = ta.selectionStart, e = ta.selectionEnd
    if (typeof s === 'number' && typeof e === 'number' && s !== e) {
      const box = caretBox(ta, s, e)
      app.setEditorSelection({ paragraphId: p.id, start: s, end: e, text: ta.value.slice(s, e), paragraphVersion: p.version, chapterId: chapter.id, box })
    } else if (app.editorSelection && app.editorSelection.paragraphId === p.id) app.setEditorSelection(null)
  }
  const cls = 'r49-para' + (index === 0 && value === '' ? ' r49-first-empty' : '')
  return <textarea ref={ref} className={cls} data-paragraph-id={p.id} data-chapter-id={chapter.id} data-testid={'para-' + p.id} aria-label={'第 ' + (index + 1) + ' 段正文'} rows={1} value={value} spellCheck={false} placeholder={index === 0 ? '从这里开始写……' : ''}
    onChange={(e: any) => { app.editParagraph(p.id, e.target.value, composing.current); resize() }}
    onCompositionStart={() => { composing.current = true }}
    onCompositionEnd={(e: any) => { composing.current = false; app.editParagraph(p.id, e.currentTarget.value, false); resize() }}
    onFocus={(e: any) => { app.focusParagraph(p.id, e.target.selectionStart || 0); resize() }}
    onBlur={() => { if (!composing.current) void app.saveParagraphNow(p.id, 'blur'); if (app.editorSelection && app.editorSelection.paragraphId === p.id) app.setEditorSelection(null) }}
    onMouseUp={reportSel} onKeyUp={reportSel} onSelect={reportSel} />
}

export function Workspace({ app }: any) {
  const { snapshot, workId, drafts, activeChapterId } = app
  const chapters = snapshot?.chapters || []
  const chapter = chapters.find((c: any) => c.id === activeChapterId) || chapters[0]
  const [titleText, setTitleText] = useState(chapter?.title || '')
  const titleRef = useRef(titleText); titleRef.current = titleText
  const titleTimer = useRef<any>(null); const titleComposing = useRef(false); const lastSavedTitle = useRef(chapter?.title || '')
  const [manage, setManage] = useState(false); const [renameOpen, setRenameOpen] = useState(false); const [titleDraft, setTitleDraft] = useState(snapshot?.work?.title || ''); const [descOpen, setDescOpen] = useState(false); const [descDraft, setDescDraft] = useState(snapshot?.work?.description || ''); const [newTitle, setNewTitle] = useState(''); const [busy, setBusy] = useState('')
  useEffect(() => { setTitleText(chapter?.title || ''); lastSavedTitle.current = chapter?.title || ''; titleRef.current = chapter?.title || ''; if (titleTimer.current) { clearTimeout(titleTimer.current); titleTimer.current = null } }, [chapter?.id])
  useEffect(() => { if (chapter && chapter.title !== lastSavedTitle.current && document.activeElement?.getAttribute?.('data-chapter-title') !== chapter.id) { setTitleText(chapter.title); lastSavedTitle.current = chapter.title } }, [chapter?.title])
  const saveChapterTitle = async () => { const v = titleRef.current.trim(); if (!v || !chapter || v === lastSavedTitle.current) { if (!v) { setTitleText(lastSavedTitle.current); titleRef.current = lastSavedTitle.current } return } try { const r = await api('/works/' + workId + '/chapters/' + chapter.id, { method: 'PATCH', body: { title: v, opId: uid('op_ui') } }); lastSavedTitle.current = v; if (r?.opId) app.pushOp(r.opId, undefined, '重命名章节'); await app.refreshSnapshot(workId, { silent: true }) } catch (e: any) { app.toast('章节标题未保存：' + e.message, 'error') } }
  const onTitleChange = (v: string) => { setTitleText(v); titleRef.current = v; if (titleTimer.current) clearTimeout(titleTimer.current); if (titleComposing.current) return; titleTimer.current = setTimeout(() => { void saveChapterTitle() }, 800) }
  const activeEl = typeof document !== 'undefined' ? document.querySelector('.r49-chapter.active') : null
  useEffect(() => { try { const el = document.querySelector('.r49-chapter.active'); if (el && app.navMode !== 'hidden') el.scrollIntoView({ block: 'nearest' }) } catch {} }, [activeChapterId, app.navMode])
  useEffect(() => { if (!app.scrollResetTick) return; try { const el = document.getElementById('r49-scroll'); if (el) el.scrollTop = 0 } catch {} }, [app.scrollResetTick])
  if (!snapshot || !chapter) return null
  const work = snapshot.work
  const pc = snapshot.stats?.paragraphs || 0, total = snapshot.stats?.characters || 0
  const dirtyCount = Object.keys(drafts || {}).length; const emptyBook = total === 0 && chapters.every((c: any) => (c.paragraphs || []).every((p: any) => !(drafts?.[p.id]?.text ?? p.text)))
  const groups: any[] = []
  for (const c of chapters) { const vol = c.volume || ''; const last = groups[groups.length - 1]; if (last && last.volume === vol) last.items.push(c); else groups.push({ volume: vol, items: [c] }) }
  const curIdx = chapters.findIndex((c: any) => c.id === chapter.id)
  const doCreateChapter = async () => { if (busy) return; setBusy('ch'); try { await app.flushAll(); const r = await api('/works/' + workId + '/chapters', { method: 'POST', body: { title: newTitle.trim() || '新章节', afterChapterId: chapter.id, opId: uid('op_ui') } }); if (r?.opId) app.pushOp(r.opId, undefined, '新增章节'); setNewTitle(''); setManage(false); await app.refreshSnapshot(workId, { silent: true }); await app.selectChapter(r.chapterId); app.focusFirstParagraph() } catch (e: any) { app.toast('新建章节失败：' + e.message, 'error') } finally { setBusy('') } }
  const doRenameWork = async () => { const v = titleDraft.trim(); if (!v) { app.toast('书名不能为空', 'error'); return } try { const r = await api('/works/' + workId, { method: 'PATCH', body: { title: v, opId: uid('op_ui') } }); if (r?.opId) app.pushOp(r.opId, undefined, '改书名'); setRenameOpen(false); await app.refreshSnapshot(workId, { silent: true }); await app.refreshWorks() ; app.toast('书名已更新') } catch (e: any) { app.toast('改名失败：' + e.message, 'error') } }
  const doSaveDesc = async () => { try { await api('/works/' + workId, { method: 'PATCH', body: { description: descDraft } }); setDescOpen(false); await app.refreshSnapshot(workId, { silent: true }); app.toast('简介已更新') } catch (e: any) { app.toast('简介未保存：' + e.message, 'error') } }
  const doAddParagraph = async () => { try { await app.flushAll(); const r = await api('/works/' + workId + '/chapters/' + chapter.id + '/paragraphs', { method: 'POST', body: { opId: uid('op_ui'), afterParagraphId: chapter.paragraphs[chapter.paragraphs.length - 1]?.id } }); if (r?.opId) app.pushOp(r.opId, undefined, '新增段落'); await app.refreshSnapshot(workId, { silent: true }); app.requestFocus(r.paragraphId, 0) } catch (e: any) { app.toast('添加段落失败：' + e.message, 'error') } }
  const renameChapter = async (cid: string, title: string) => { try { const r = await api('/works/' + workId + '/chapters/' + cid, { method: 'PATCH', body: { title, opId: uid('op_ui') } }); if (r?.opId) app.pushOp(r.opId); await app.refreshSnapshot(workId, { silent: true }) } catch (e: any) { app.toast('重命名失败：' + e.message, 'error') } }
  const moveChapter = async (cid: string, toIndex: number) => { try { await app.flushAll(); const r = await api('/works/' + workId + '/chapters/' + cid + '/move', { method: 'POST', body: { toIndex, opId: uid('op_ui') } }); if (r?.opId) app.pushOp(r.opId); await app.refreshSnapshot(workId, { silent: true }) } catch (e: any) { app.toast('移动章节失败：' + e.message, 'error') } }
  const deleteChapter = async (cid: string) => { if (chapters.length <= 1) { app.toast('至少保留一章', 'error'); return } try { await app.flushAll(); await api('/works/' + workId + '/chapters/' + cid, { method: 'DELETE' }); await app.refreshSnapshot(workId, { silent: true }); if (cid === chapter.id) await app.selectChapter(app.snapshotRef.current.chapters[0].id); app.toast('章节已删除') } catch (e: any) { app.toast('删除章节失败：' + e.message, 'error') } }
  const doExport = () => app.openDialog('export')
  return (<>
    <nav className={'r49-nav' + (app.navOverlayOpen ? ' r49-navopen' : '')} aria-label="作品目录" data-testid="nav">
      <div className="r49-volume"><img className="r49-cover" src={app.icon} alt="" draggable={false} /><div style={{ minWidth: 0 }}><div className="r49-volname" title={work.title}>{work.title}</div><div className="r49-small">{chapters.length} 章 · {fmtNum(total)} 字</div></div></div>
      {work.description ? <p className="r49-small" style={{ margin: '-12px 6px 14px', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>{work.description}</p> : null}
      <div className="r49-row" style={{ gap: 4, margin: '0 3px 14px' }}><button type="button" className="r49-small" onClick={() => { setTitleDraft(work.title); setRenameOpen(true) }}><Icon n="pen" size={14} />改名</button><button type="button" className="r49-small" onClick={() => { setDescDraft(work.description || ''); setDescOpen(true) }}><Icon n="pen" size={14} />简介</button></div>
      <button type="button" className="r49-newchat r49-raise" onClick={app.newConversation} aria-label="新对话" data-testid="new-conversation"><Icon n="plus" size={16} />新对话</button>
      <div className="r49-navlabel"><strong>目录</strong><button type="button" aria-label="管理目录" title="新建、重命名、排序章节" data-testid="manage-chapters" onClick={() => setManage(true)}><Icon n="more" /></button><button type="button" aria-label="新增一章" title="新增一章" onClick={() => { setNewTitle(''); setManage(true) }}><Icon n="plus" /></button></div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {groups.map((g: any, gi: number) => (<React.Fragment key={gi}>
          {chapters.some((c: any) => c.volume) ? <div className="r49-group"><Icon n="chev" size={14} />{g.volume || '未分卷'}</div> : null}
          {g.items.map((c: any) => { const i = chapters.indexOf(c); return (<button type="button" key={c.id} className={'r49-chapter' + (c.id === chapter.id ? ' active' : '')} data-act={'ch-' + i} aria-current={c.id === chapter.id ? 'true' : undefined} onClick={() => app.selectChapter(c.id)}><span className="r49-num">{String(i + 1).padStart(2, '0')}</span><span className="r49-ct">{c.title || '未命名章节'}</span>{c.id === chapter.id ? <Icon n="pen" size={14} /> : null}</button>) })}
        </React.Fragment>))}
      </div>
      <div className="r49-navbottom">
        <button type="button" onClick={() => app.openDialog('history')}><Icon n="history" size={15} />修改记录</button>
        <button type="button" onClick={() => app.openDialog('model')}><Icon n="spark" size={15} />模型设置</button>
        <button type="button" onClick={() => app.openDialog('help')}><Icon n="book" size={15} />帮助与自检</button>
      </div>
    </nav>
    <main className="r49-stage" data-view="desk" aria-label="书稿">
      <div className="r49-stage-head">
        <button type="button" className="r49-ib" aria-label="显示或隐藏目录" title="目录" onClick={app.toggleNav}><Icon n="side" /></button>
        {app.fromWorld ? <button type="button" className="r49-soft" onClick={app.backToWorld}><Icon n="back" size={15} />回到关系</button> : null}
        <span className="r49-headlabel">{chapter.volume ? chapter.volume + '　' : ''}{chapter.title}</span>
        <div className="r49-grow" />
        {app.newBatchId ? <button type="button" className="r49-soft" onClick={() => app.openCompare(app.newBatchId)} data-testid="open-new-batch"><Icon n="stack" size={15} />新的两版 · 打开比较</button> : null}
        <button type="button" className="r49-raise" onClick={() => app.openCompare(app.compareBatchId || null)} aria-label="两版试写" data-testid="open-compare"><Icon n="stack" size={15} />两版试写{app.batchCount ? ' · ' + app.batchCount : ''}</button>
        <button type="button" className="r49-ib" aria-label="撤销上一操作" title={app.undoLabel || '撤销上一操作'} disabled={!app.undoCount || app.busy === 'undo'} onClick={app.undoLast} data-testid="undo"><Icon n="undo" /></button>
        <button type="button" className="r49-line" aria-label="调整字号" title={'正文字号 ' + app.fontSize + 'px'} onClick={() => app.openDialog('font')}><span style={{ fontSize: 15, fontWeight: 600 }}>Aa</span></button>
      </div>
      <div className="r49-scroll" id="r49-scroll" data-testid="manuscript-scroll">
        <div className="r49-manuscript">
          {emptyBook ? (<div className="r49-emptybook" data-testid="empty-book-welcome">
            <div className="r49-eyebrow">StoryOS · 欢迎</div><h2>《{work.title}》还是空白</h2>
            <p>书桌已经铺好纸。可以直接写第一句，也可以导入已有书稿，或先和助手聊聊想法。<br />不配置模型也能读写、搜索和导出。</p>
            <div className="r49-row"><button type="button" className="r49-primary" onClick={() => { const pid = chapter.paragraphs[0]?.id; if (pid) app.requestFocus(pid, 0) }}><Icon n="pen" size={15} />直接写</button><button type="button" className="r49-line" onClick={() => app.openImportFile()}><Icon n="upload" size={15} />导入书稿</button><button type="button" className="r49-soft" onClick={app.openChatForTalk}><Icon n="chat" size={15} />先聊聊</button></div>
            <p className="r49-small" style={{ marginTop: 14 }}>已有作品时，会接着上次离开的章、段与光标。</p>
          </div>) : null}
          <div className="r49-folio">第 {curIdx + 1} 章</div>
          <input className="r49-h1input" data-chapter-title={chapter.id} aria-label="章节标题" value={titleText} placeholder="章节标题" spellCheck={false}
            onChange={(e: any) => onTitleChange(e.target.value)}
            onCompositionStart={() => { titleComposing.current = true }} onCompositionEnd={(e: any) => { titleComposing.current = false; onTitleChange(e.currentTarget.value) }}
            onBlur={() => { if (titleTimer.current) { clearTimeout(titleTimer.current); titleTimer.current = null } void saveChapterTitle() }}
            onKeyDown={(e: any) => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing && e.keyCode !== 229) { e.preventDefault(); e.currentTarget.blur() } }} />
          <div className="r49-page" data-testid="manuscript">
            {(chapter.paragraphs || []).map((p: any, i: number) => <Para key={p.id} app={app} chapter={chapter} p={p} index={i} count={chapter.paragraphs.length} />)}
            {!(chapter.paragraphs || []).length ? <p className="r49-para-empty">这一章还没有段落。</p> : null}
          </div>
          <button type="button" className="r49-addpara" onClick={() => void doAddParagraph()} data-testid="add-paragraph"><Icon n="plus" size={14} />在后面加一段</button>
        </div>
      </div>
      <div className="r49-foot" data-testid="save-foot">
        <span aria-live="polite" data-testid="save-status">{app.saveError ? (<><i className="r49-dot error" />保存失败：{app.saveError}<button type="button" onClick={() => app.retryAllSaves()} data-testid="save-retry">重试</button></>) : app.savingCount > 0 ? (<><i className="r49-dot saving" />保存中…</>) : dirtyCount > 0 ? (<><i className="r49-dot dirty" />正在输入…</>) : (<><i className="r49-dot" />已保存</>)}</span>
        <div className="r49-grow" />
        <span id="count" data-testid="char-count">本章 {fmtNum(chapterChars(chapter, drafts))} 字 · 全书 {fmtNum(total)} 字</span>
        <button type="button" onClick={() => app.openDialog('history')}><Icon n="history" size={14} />修改记录</button>
        <button type="button" onClick={() => app.openDialog('export')}><Icon n="file" size={14} />导出 / 备份</button>
      </div>
    </main>
    {manage ? <Dialog title="管理目录" onClose={() => setManage(false)} wide>
      <div className="r49-small" style={{ marginBottom: 10 }}>新建、重命名、上移下移或删除章节。章节顺序不影响原有段落文字。</div>
      <div className="r49-row" style={{ marginBottom: 14 }}><input aria-label="新章节标题" placeholder="新章节标题" value={newTitle} onChange={(e: any) => setNewTitle(e.target.value)} style={{ flex: '1 1 200px', margin: 0 }} /><button type="button" className="r49-primary" disabled={busy === 'ch'} onClick={() => void doCreateChapter()}><Icon n="plus" size={15} />在当前章后新建</button></div>
      {(chapters || []).map((c: any, i: number) => (<div key={c.id} className="r49-row" style={{ padding: '6px 0', borderTop: '1px solid #edf1f6', flexWrap: 'nowrap' }}>
        <span className="r49-num r49-small" style={{ width: 24 }}>{String(i + 1).padStart(2, '0')}</span>
        <input aria-label={'第 ' + (i + 1) + ' 章标题'} defaultValue={c.title} style={{ flex: 1, margin: 0 }} onBlur={(e: any) => { const v = e.target.value.trim(); if (v && v !== c.title) void renameChapter(c.id, v) }} />
        <button type="button" className="r49-ib" aria-label={'上移 ' + c.title} disabled={i === 0} onClick={() => void moveChapter(c.id, i - 1)}><Icon n="up" size={15} /></button>
        <button type="button" className="r49-ib" aria-label={'下移 ' + c.title} disabled={i === chapters.length - 1} onClick={() => void moveChapter(c.id, i + 1)} style={{ transform: 'rotate(180deg)' }}><Icon n="up" size={15} /></button>
        <button type="button" className="r49-ib" aria-label={'删除 ' + c.title} disabled={chapters.length <= 1} onClick={() => void deleteChapter(c.id)}><Icon n="trash" size={15} /></button>
      </div>))}
    </Dialog> : null}
    {renameOpen ? <Dialog title="修改书名" onClose={() => setRenameOpen(false)} footer={<><button type="button" className="r49-line" onClick={() => setRenameOpen(false)}>取消</button><button type="button" className="r49-primary" onClick={() => void doRenameWork()}>保存书名</button></>}><input aria-label="书名" autoFocus value={titleDraft} onChange={(e: any) => setTitleDraft(e.target.value)} onKeyDown={(e: any) => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) void doRenameWork() }} /></Dialog> : null}
    {descOpen ? <Dialog title="作品简介" onClose={() => setDescOpen(false)} footer={<><button type="button" className="r49-line" onClick={() => setDescOpen(false)}>取消</button><button type="button" className="r49-primary" onClick={() => void doSaveDesc()}>保存简介</button></>}><textarea aria-label="作品简介" rows={4} value={descDraft} onChange={(e: any) => setDescDraft(e.target.value)} placeholder="这本书的一句话或一段简介，可空。" /></Dialog> : null}
  </>)
}
