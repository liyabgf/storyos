import { createHash } from 'node:crypto'

/**
 * R48：附件发送授权所绑定的“实际接收方”。
 *
 * 只使用真正决定请求交给谁的因素：规范化后的服务地址与实际凭据归属。
 * 显示用服务名、模型 ID、推理选项、协议与上下文预算都不参与；因此只改显示名或换模型仍是同一接收方。
 * 这里只生成不可逆摘要，不保存也不暴露 API Key 本身。调用方必须把“无法确认”当作不相等（fail-closed）。
 */
export interface DeliveryReceiver {
  id: string | null
  confirmed: boolean
  /** 可公开记录的判定依据，不含秘密。 */
  basis: string
  address?: string | null
  credential?: 'none' | 'api-key' | 'unconfirmed'
}

export function canonicalServiceAddress(raw: string): string {
  const u = new URL(String(raw || '').trim())
  const protocol = u.protocol.toLowerCase()
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  const defaultPort = (protocol === 'https:' && u.port === '443') || (protocol === 'http:' && u.port === '80')
  const port = u.port && !defaultPort ? ':' + u.port : ''
  let pathname = u.pathname.replace(/\/+$/, '')
  // 兼容端既接受服务根也接受显式 chat/completions 后缀；它们指向同一实际接口。
  pathname = pathname.replace(/\/chat\/completions$/, '').replace(/\/+$/, '')
  return protocol + '//' + host + port + pathname
}

export function receiverIdFor(address: string, credentialFingerprint: string | null): string {
  const cred = credentialFingerprint ? 'key:' + credentialFingerprint : 'none'
  return 'rcpt_' + createHash('sha256').update('storyos-recipient-v1\0' + address + '\0' + cred).digest('hex').slice(0, 32)
}

export function unconfirmedReceiver(basis = 'receiver-unconfirmed'): DeliveryReceiver {
  return { id: null, confirmed: false, basis, address: null, credential: 'unconfirmed' }
}

function normalize(raw: any): DeliveryReceiver {
  if (!raw || typeof raw !== 'object') return unconfirmedReceiver()
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null
  const confirmed = raw.confirmed === true && !!id
  return {
    id: confirmed ? id : null,
    confirmed,
    basis: String(raw.basis || (confirmed ? 'reported-identity' : 'receiver-unconfirmed')).slice(0, 160),
    ...(raw.address !== undefined ? { address: raw.address === null ? null : String(raw.address).slice(0, 500) } : {}),
    ...(raw.credential !== undefined ? { credential: ['none', 'api-key', 'unconfirmed'].includes(raw.credential) ? raw.credential : 'unconfirmed' } : {}),
  }
}

/**
 * 从当前模型接入层解析实际接收方。独立模型客户端提供精确的服务地址 + 凭据归属指纹；
 * 历史宿主或测试替身可显式实现 deliveryReceiverIdentity()/receiverIdentity()。
 * 最后才退回兼容模式：无地址的测试替身以 provider 为稳定接收方（模型 ID 不参与），有地址则仅按地址。
 */
export function resolveDeliveryReceiver(llm: any): DeliveryReceiver {
  if (!llm) return unconfirmedReceiver('no-model-client')
  try {
    if (typeof llm.deliveryReceiverIdentity === 'function') return normalize(llm.deliveryReceiverIdentity())
    if (typeof llm.receiverIdentity === 'function') return normalize(llm.receiverIdentity())
    let status: any = null
    try { status = typeof llm.status === 'function' ? llm.status() : null } catch { status = null }
    if (status?.receiver && typeof status.receiver === 'object') return normalize(status.receiver)
    if (status?.deliveryReceiver && typeof status.deliveryReceiver === 'object') return normalize(status.deliveryReceiver)
    if (typeof llm.receiverId === 'string' && llm.receiverId.trim()) return { id: llm.receiverId.trim(), confirmed: llm.receiverConfirmed !== false, basis: 'custom-receiver-id' }
    let route: any = null
    try { route = typeof llm.resolveRoute === 'function' ? llm.resolveRoute() : null } catch { route = null }
    const baseUrl = typeof status?.baseUrl === 'string' && status.baseUrl ? status.baseUrl : (typeof route?.baseUrl === 'string' && route.baseUrl ? route.baseUrl : null)
    if (baseUrl) {
      let address: string
      try { address = canonicalServiceAddress(baseUrl) } catch { return unconfirmedReceiver('invalid-service-address') }
      const credential = status?.keyConfigured ? 'api-key' : 'none'
      const id = receiverIdFor(address, status?.keyConfigured ? 'present-but-not-fingerprintable' : null)
      return { id, confirmed: true, basis: 'address-and-credential-presence-compat', address, credential }
    }
    const provider = route?.provider || status?.provider
    if (typeof provider === 'string' && provider.trim()) {
      const id = 'rcpt_compat_' + createHash('sha256').update('storyos-compat-receiver-v1\0' + provider.trim()).digest('hex').slice(0, 24)
      return { id, confirmed: true, basis: 'compat-provider-stable' }
    }
  } catch { return unconfirmedReceiver('receiver-resolution-failed') }
  return unconfirmedReceiver('receiver-unconfirmed')
}

/** 给状态接口/日志的公开安全形态。 */
export function publicReceiver(receiver: DeliveryReceiver): { id: string | null; confirmed: boolean; basis: string; credential?: string } {
  return { id: receiver.id, confirmed: receiver.confirmed, basis: receiver.basis, ...(receiver.credential ? { credential: receiver.credential } : {}) }
}

/**
 * 一次具体委托/任务发起时的实际接收方与授权代次。沿用 R48 的地址+凭据归属身份和 dialogueMaterials 的单调代次，
 * 只是把同一组事实用于每次模型调用前的核对；不是新的权限层，也不改变作者显式委托的执行范围。
 */
export interface DeliveryBinding {
  id: string | null
  confirmed: boolean
  generation: number | null
}

function finiteGeneration(raw: any): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null
}

/** 从服务端写入的 user/assistant 消息 meta 等记录中取出冻结的接收方绑定；缺失或畸形按未确认处理。 */
export function receiverBindingFromMeta(meta: any): DeliveryBinding {
  const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}
  const id = typeof m.receiverId === 'string' && m.receiverId.trim() ? m.receiverId.trim() : null
  const confirmed = m.receiverConfirmed === true && !!id
  return { id: confirmed ? id : null, confirmed, generation: finiteGeneration(m.receiverGeneration) }
}

/**
 * 当前实际接收方 + 已对账的代次。传入 dialogueMaterials 时先执行既有 reconcileRecipient，
 * 使切换（包括 A→B→A 与无法确认）先推进单调代次，再读取当前值。
 */
export function currentReceiverBinding(llm: any, dm?: any): DeliveryBinding {
  const receiver = resolveDeliveryReceiver(llm)
  if (dm && typeof dm.reconcileRecipient === 'function') { try { dm.reconcileRecipient(receiver) } catch { /* 对账失败时下面按无法确认处理 */ } }
  let generation: number | null = 1
  if (dm && typeof dm.receiverGeneration === 'function') { try { generation = finiteGeneration(dm.receiverGeneration()) } catch { generation = null } }
  const confirmed = receiver.confirmed === true && !!receiver.id
  return { id: confirmed ? receiver.id : null, confirmed, generation }
}

/** 严格相等：原绑定必须已确认且有授权代次，当前也必须确认且代次完全相同；任何缺失都不算相同。 */
export function sameReceiverBinding(expected: DeliveryBinding | null | undefined, current: DeliveryBinding | null | undefined): boolean {
  if (!expected || !current) return false
  return expected.confirmed === true && !!expected.id && finiteGeneration(expected.generation) !== null &&
    current.confirmed === true && !!current.id && finiteGeneration(current.generation) !== null &&
    expected.id === current.id && Number(expected.generation) === Number(current.generation)
}

export const DELEGATION_RECEIVER_CHANGED_MESSAGE = '本次委托发送时的接收方或授权版本已变化，或无法确认仍是原来的接收方；旧任务已停止，后续步骤不会转投新服务，换回原服务也不会自动恢复旧授权。已收到的部分内容、真实回执、本机历史与成果均保留；如需继续，请在当前服务重新委托。'
