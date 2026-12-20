import React from 'react'
import { api } from './api.ts'
import { useState, useEffect, Modal, Field, Pill, Spinner } from './ui.tsx'

function cleanAddress(value: string) { return value.trim().replace(/\/+$/, '') }
function localAddress(value: string) {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname) }
  catch { return false }
}

export function ModelSettings({ onClose, onChanged }: any) {
  const [status, setStatus] = useState<any>(null)
  const [serviceName, setServiceName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [key, setKey] = useState('')
  const [model, setModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [maxOutputTokens, setMaxOutputTokens] = useState('')
  const [protocol, setProtocol] = useState('auto')
  const [supportsImage, setSupportsImage] = useState(false)
  const [busy, setBusy] = useState('init')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [models, setModels] = useState<string[]>([])
  const address = cleanAddress(baseUrl)
  const sameAddress = address === (status?.baseUrl || '')
  const keySaved = sameAddress && status?.keyConfigured
  const local = localAddress(address)
  const canList = !!address && (local || keySaved || !!key.trim())
  const ready = canList && !!model.trim()
  const changed = !!key.trim() || !sameAddress || model.trim() !== (status?.model || '') ||
    serviceName.trim() !== (status?.provider || '') ||
    reasoningEffort.trim() !== (status?.reasoningEffort || '') ||
    maxOutputTokens.trim() !== String(status?.maxOutputTokens || '') ||
    protocol !== (status?.apiProtocol || 'auto') || supportsImage !== (status?.supportsImage === true)

  function apply(s: any) {
    setStatus(s)
    setBaseUrl(s.baseUrl || '')
    setServiceName(s.provider || '')
    setModel(s.model || '')
    setReasoningEffort(s.reasoningEffort || '')
    setMaxOutputTokens(String(s.maxOutputTokens || ''))
    setProtocol(s.apiProtocol || 'auto')
    setSupportsImage(s.supportsImage === true)
  }
  async function run(action: string, fn: () => Promise<void>) {
    if (busy && action !== 'init') return
    setBusy(action)
    setMessage('')
    setError('')
    try { await fn() }
    catch (e: any) {
      setMessage('')
      setError(e.message || '操作未完成，请重试。')
      // Keep unsaved fields when a request fails.
      try { setStatus(await api('/model/status')) } catch {}
    } finally { setBusy(''); await onChanged?.() }
  }
  useEffect(() => { void run('init', async () => apply(await api('/model/status'))) }, [])
  const fields = () => {
    if (!address) throw new Error('请先填写服务地址。')
    const limit = Number(maxOutputTokens)
    if (maxOutputTokens.trim() && (!Number.isInteger(limit) || limit <= 0 || limit > 131072)) {
      throw new Error('最大输出请填 1 到 131072 之间的整数，或留空。')
    }
    return { baseUrl: address, serviceName: serviceName.trim(), model: model.trim(),
      reasoningEffort: reasoningEffort.trim(), maxOutputTokens: limit, protocol, supportsImage }
  }
  async function persist() {
    const body = fields()
    if (key && !key.trim()) throw new Error('密钥为空，请重新粘贴或清空输入框。')
    const s = key.trim()
      ? await api('/model/key/input', { method: 'POST', body: { ...body, apiKey: key.trim() } })
      : await api('/model/config', { method: 'POST', body })
    setKey('')
    apply(s)
    return s
  }
  const save = () => run('save', async () => {
    const lostKey = !sameAddress && status?.keyConfigured
    if (lostKey && !window.confirm('切换服务会移除旧地址的 API Key。要保存新地址吗？')) return
    const s = await persist()
    if (!s.model) { setMessage('已保存。可以读取模型列表或手动填写模型 ID。'); return }
    setMessage((lostKey ? '旧 API Key 没有跟到新地址。' : '') +
      (s.configured ? '已保存，当前模型为 ' + s.model + '。' : '已保存服务和模型，请再填写 API Key。'))
  })
  const loadModels = () => run('models', async () => {
    setModels([])
    if (!sameAddress && status?.keyConfigured && !window.confirm('更换地址将移除旧地址的本机密钥，继续吗？')) return
    if (!sameAddress || key.trim()) await persist()
    let r: any
    try { r = await api('/model/models', { method: 'POST', body: {} }) }
    catch (e: any) { throw new Error('地址已保存，读取列表失败。可手动填写模型 ID。' + e.message) }
    setModels(r.models || [])
    setStatus(r.status)
    setMessage(r.message)
  })
  const probe = () => {
    const cap = Math.min(512, Number(maxOutputTokens) || 512)
    if (!window.confirm('保存并测试 ' + model.trim() + '（' + address + '）？将发一次请求，输出上限 ' + cap + ' tokens，可能计费。')) return
    void run('probe', async () => {
      if (changed) {
        if (!sameAddress && status?.keyConfigured && !window.confirm('切换服务会移除旧 API Key，继续吗？')) return
        await persist()
      }
      let r: any
      try { r = await api('/model/test', { method: 'POST', body: {} }) }
      catch (e: any) { throw new Error('设置已保存，测试未通过。' + e.message) }
      setStatus(r.status)
      setMessage(r.message)
    })
  }
  const remove = (all: boolean) => {
    if (!window.confirm(all ? '移除独立模型配置和本机 API Key？作品会保留。' : '移除本机保存的 API Key？')) return
    void run('remove', async () => {
      apply(await api(all ? '/model/clear' : '/model/key/remove', { method: 'POST', body: {} }))
      setModels([])
      setKey('')
      setMessage(all ? '已移除配置。' : '已移除 API Key。')
    })
  }
  const toolState = status?.verification?.tools
  const toolsBlocked = status?.configured && (status?.lastErrorCode === 'MODEL_TOOL_UNSUPPORTED' || status?.lastErrorCode === 'MODEL_TOOL_REASONING_CONFLICT' || toolState === 'unsupported')
  const state = !status?.baseUrl ? '未配置' : !status.configured ?
    (status.keyConfigured || localAddress(status.baseUrl) ? '待选择模型' : '待填写 API Key') :
    toolsBlocked ? '已配置 · 当前工具会话不可用' : status.lastErrorCode ? '连接异常' : toolState === 'passed' ? '已配置 · 工具往返已验' : status.lastCheckedAt ? '已配置 · 工具尚未验证' : '已配置（尚未实际调用）'
  const verificationNote = !status?.configured ? '' :
    toolState === 'passed' ? '基础生成与真实工具往返均已验证；之后是否可用仍以每次服务的实际回执为准。' :
    toolState === 'pending' ? '已收到工具调用请求，但还没有收到工具回传后的后续答复；当前不能算工具会话已验证。' :
    toolsBlocked ? '基础文字探活不能证明当前工具会话可用。服务拒绝了本次协议/推理/工具组合；请按错误提示明确切换协议或模型后重新测试，程序不会静默关闭推理或静默重发。' :
    toolState === 'failed' ? '上次真实工具流程失败，当前不能确认工具会话可用；普通文字对话以基础测试为准。' :
    status.verification?.basic === 'passed' ? '基础文字生成已收到回复；尚未完成真实工具调用→回传→后续答，所以建书后的带工具会话仍可能失败。' :
    '尚未验证。保存设置只保存，不调用模型；基础测试也只检查普通文字，不证明工具可用。'
  return <Modal title="模型设置" onClose={onClose} footer={<>
    <div style={{ flex: '1 1 260px', overflowWrap: 'anywhere' }} className="so-tiny">
      {error ? <div role="alert" style={{color:'var(--so-error)'}}>{error}</div> :
        <div role="status" data-testid="model-settings-message">{message || (changed ? '请保存后使用新的模型设置。' : '保存设置不会调用模型。')}</div>}
    </div>
    <button className="so-btn" onClick={onClose}>关闭</button>
    <button className="so-btn primary" disabled={!!busy || !address} onClick={save}>保存服务与模型设置</button>
  </>}>
    {busy === 'init' ? <Spinner /> : <>
      <div className="so-row" data-testid="model-status">
        <Pill tone={status?.configured && !status.lastErrorCode && toolState === 'passed' ? 'green' : toolsBlocked || status?.lastErrorCode ? 'red' : 'warn'}>{state}</Pill>
        <span className="so-tiny" style={{overflowWrap:'anywhere'}}>{status?.baseUrl ? [status.provider, status.model].filter(Boolean).join(' · ') : '先连接服务，再选模型。'}</span>
      </div>
      {status?.configured ? <div className="so-verify-row" data-testid="model-verification" aria-live="polite">
        <Pill tone={status.verification?.basic === 'passed' ? 'green' : status.verification?.basic === 'failed' ? 'red' : 'warn'}>基础生成：{status.verification?.basic === 'passed' ? '已收到回复' : status.verification?.basic === 'failed' ? '未通过' : '尚未测试'}</Pill>
        <Pill tone={status.verification?.tools === 'passed' ? 'green' : status.verification?.tools === 'unsupported' ? 'red' : status.verification?.tools === 'pending' ? 'blue' : 'warn'}>工具往返：{status.verification?.tools === 'passed' ? '已验证（调用→回传→后续答）' : status.verification?.tools === 'pending' ? '已请求工具，待回传后续答' : status.verification?.tools === 'unsupported' ? '当前组合不支持' : status.verification?.tools === 'failed' ? '失败' : '尚未验证'}</Pill>
        <span className="so-tiny" data-testid="model-verification-note">{verificationNote}</span>
      </div> : null}
      <fieldset className="so-model-fields" disabled={!!busy}>
        <Field label="1　服务地址（OpenAI 兼容）">
          <input aria-label="独立模型服务地址" className="so-input" placeholder="https://api.example.com/v1" value={baseUrl} spellCheck={false} onChange={e=>{
            if (cleanAddress(e.target.value) !== address) { setKey(''); setModels([]); setMessage(''); setError('') }
            setBaseUrl(e.target.value)
          }} />
        </Field>
        <div className="so-tiny">填写服务商提供的完整基础地址，包含所需的 /v1 等路径。远端使用 HTTPS。</div>
        <div className="so-row">
          <strong>2　API Key</strong>
          {keySaved && <button className="so-btn small ghost" data-testid="model-key-remove" onClick={()=>remove(false)}>移除密钥</button>}
        </div>
        <input type="password" aria-label="API Key" data-testid="model-key-input" className="so-input" value={key}
          placeholder={keySaved ? '已配置，留空保留原密钥' : '粘贴服务商提供的 API Key'} disabled={!address || !!busy}
          autoComplete="off" spellCheck={false} autoCapitalize="none" onChange={e=>{setKey(e.target.value);setMessage('');setError('')}} />
        <div className="so-tiny" data-testid="model-key-status">{key.trim() ? '新密钥待保存' : keySaved ? (status.keyStorage === 'environment-compat' ? '本机环境提供' : '已在本机加密保存') : sameAddress && status?.keyNotice === 'legacy' ? '旧版钥匙串密钥不再读取，请在此重新粘贴一次。' : sameAddress && status?.keyNotice === 'unavailable' ? '无法解密，请重新粘贴一次。' : local ? '本机服务可免填' : '尚未填写'}</div>
        <div className="so-tiny" data-testid="model-key-notice">保存在本机，绑定当前地址。读取列表时会先保存新密钥。</div>
        {!sameAddress && status?.keyConfigured && <div className="so-tiny">保存新地址会替换旧服务。旧密钥不会发送到新地址。</div>}
        <div className="so-row">
          <strong>3　选择模型</strong>
          <button className="so-btn" data-testid="model-models-button" disabled={!canList || !!busy} onClick={loadModels}>{busy === 'models' ? '读取中…' : '连接测试并读取模型列表'}</button>
        </div>
        {models.length > 0 && <select aria-label="服务返回的模型列表" className="so-select" value={models.includes(model) ? model : ''} onChange={e=>{setModel(e.target.value);setMessage('已选中模型，点击保存即可使用。')}}>
          <option value="" disabled>请选择模型</option>
          {models.map(m=><option key={m} value={m}>{m}</option>)}
        </select>}
        <Field label="模型 ID（也可手动填写）">
          <input className="so-input" aria-label="独立模型 ID" value={model} onChange={e=>{setModel(e.target.value);setMessage('');setError('')}} placeholder="可先留空，从上方列表选择" spellCheck={false}/>
        </Field>
        <details><summary>高级设置</summary>
          <Field label="服务显示名"><input className="so-input" aria-label="独立模型服务名" value={serviceName} onChange={e=>setServiceName(e.target.value)}/></Field>
          <Field label="推理力度（可选）"><input className="so-input" aria-label="独立模型推理力度" value={reasoningEffort} onChange={e=>setReasoningEffort(e.target.value)}/></Field>
          <Field label="单次最大输出 tokens（可选）"><input className="so-input" aria-label="独立模型最大输出" value={maxOutputTokens} onChange={e=>setMaxOutputTokens(e.target.value)} inputMode="numeric"/></Field>
          <div className="so-tiny">这是所有调用的硬上限：例如设置 100 后，对话、候选、审阅即使内部请求 8000，也最多发送 100。</div>
          <Field label="接口协议（服务声明）"><select className="so-input" aria-label="模型接口协议" value={protocol} onChange={e=>setProtocol(e.target.value)}><option value="auto">自动：OpenAI 官方端点统一走 Responses（工具与推理原生兼容）；其他兼容端点保持 Chat Completions</option><option value="chat-completions">仅 Chat Completions（兼容端点；按服务要求设置推理与工具）</option><option value="responses">Responses API（服务明确支持时）</option></select></Field>
          <label className="so-row" style={{ gap: 8, alignItems: 'flex-start', fontSize: 13 }}><input type="checkbox" aria-label="独立模型支持图像输入" checked={supportsImage} onChange={e=>setSupportsImage(e.target.checked)} /><span><strong>该模型支持图像输入</strong><br /><span className="so-tiny">只按你确认的服务能力勾选；未确认时截图会保留在附件里，但不会冒充已发送给模型。</span></span></label>
        </details>
        <div className="so-row">
          <button className="so-btn small" data-testid="model-probe-button" disabled={!ready || !!busy} onClick={probe}>保存并测试所选模型（可能计费）</button>
          {status?.baseUrl && <button className="so-btn small ghost danger" data-testid="model-clear" onClick={()=>remove(true)}>移除服务配置</button>}
        </div>
      </fieldset>
    </>}
  </Modal>
}
