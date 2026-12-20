import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createStoryOSServices } from '../../src/host/runtime.ts'
import { resolveDeliveryReceiver, canonicalServiceAddress, type DeliveryReceiver } from '../../src/host/receiver-identity.ts'
import { StandaloneModelClient } from '../../src/standalone/model-client.ts'
import { FakeLlm } from '../helpers/fake-llm.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const RECEIVER_A = 'rcpt_boundary_synthetic_A'
const RECEIVER_B = 'rcpt_boundary_synthetic_B'
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

class BoundaryLlm extends FakeLlm {
  receiver: DeliveryReceiver = { id: RECEIVER_A, confirmed: true, basis: 'synthetic-receiver-a' }
  receiverLog: { receiverId: string | null; receiverConfirmed: boolean; request: any }[] = []
  constructor(handler: any) { super(handler) }
  deliveryReceiverIdentity(): DeliveryReceiver { return this.receiver }
  setReceiver(id: string | null, confirmed = true) { this.receiver = confirmed && id ? { id, confirmed: true, basis: 'synthetic-switch' } : { id: null, confirmed: false, basis: 'synthetic-unconfirmed' } }
  async complete(input: any): Promise<any> {
    const snapshot = {
      purpose: String(input.purpose || ''),
      system: String(input.system || ''),
      messages: JSON.parse(JSON.stringify(input.messages || [])),
      tools: JSON.parse(JSON.stringify(input.tools || [])),
      route: input.route ? { provider: input.route.provider ?? null, model: input.route.model ?? null } : null,
    }
    this.receiverLog.push({ receiverId: this.receiver.id, receiverConfirmed: this.receiver.confirmed, request: snapshot })
    return super.complete(input)
  }
  requestsTo(id: string | null) { return this.receiverLog.filter(x => x.receiverId === id) }
}

function blob(entry: any): string { return JSON.stringify(entry.request) }
function toolNames(entry: any): string[] { return (entry.request.tools || []).map((t: any) => String(t?.name || t?.function?.name || '')) }
function assertAbsent(text: string, forbidden: string[], label: string) { for (const token of forbidden) assert.ok(!text.includes(token), label + ' 不应出现未授权内容：' + token) }
function assertPresent(text: string, required: string[], label: string) { for (const token of required) assert.ok(text.includes(token), label + ' 应保留/包含：' + token) }

async function waitFor(pred: () => boolean, timeout = 8000, label = 'condition'): Promise<void> { const end = Date.now() + timeout; while (Date.now() < end) { if (pred()) return; await sleep(15) } throw new Error('WAIT_TIMEOUT ' + label) }
async function waitRun(agent: any, runId: string, timeout = 8000): Promise<any> { let last: any = null; await waitFor(() => { last = agent.getRun(runId); return !!last && !['queued', 'running'].includes(last.status) }, timeout, 'run ' + runId); return last }
async function sendChat(rt: any, body: any): Promise<{ sent: any; run: any }> { const sent = rt.agent.sendChat(body); const run = await waitRun(rt.agent, sent.runId); return { sent, run } }

function makeRuntime(dir: string, llm: any, config: any = {}): any {
  return createStoryOSServices({ dataDir: dir, llm, version: 'r48-boundary-test', config: { r45Standalone: true, postReadEnabled: false, autoSync: false, deliveryVerification: false, ...config } })
}
function fresh(prefix: string): string { return mkdtempSync(join(tmpdir(), prefix)) }
function scrub(dir: string) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
function makeWorkConv(rt: any, title = '合成 R48 接收方边界'): { wid: string; conv: string } {
  const w = rt.works.createWork({ title }); const conv = rt.agent.createConversation({ workId: w.workId, title: '边界测试会话' }).id; return { wid: w.workId, conv }
}
async function addText(rt: any, conv: string, wid: string | null, filename: string, text: string): Promise<any> {
  const r = rt.dialogueMaterials.addAttachment({ conversationId: conv, workId: wid, filename, bytes: Buffer.from(text, 'utf8'), mime: 'text/plain' })
  assert.equal(r.ok, true, JSON.stringify(r)); return r.attachment
}

// ── 旧库 schema 夹具：只模拟旧版真实列形态，不读取或运行任何旧包/作者库 ──
const OLD_TABLES = ['dialogue_attachment_version_chunks', 'dialogue_attachment_versions', 'dialogue_attachment_choices', 'dialogue_attachment_chunks', 'dialogue_attachments', 'dialogue_delivery_schema']
function oldDialogueSchema(variant: 'pre-r47' | 'r47'): string {
  const deliveryCols = variant === 'r47' ? ",\n  delivery_mode TEXT NOT NULL DEFAULT 'once',\n  delivery_mode_at TEXT" : ''
  return `
CREATE TABLE dialogue_attachments (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, work_id TEXT, filename TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0, sha256 TEXT, status TEXT NOT NULL DEFAULT 'ready', failure_code TEXT, failure_message TEXT,
  scope TEXT NOT NULL DEFAULT 'temp', scope_work_id TEXT, scope_chosen_at TEXT, material_id TEXT, ignored_at TEXT, removed_at TEXT${deliveryCols},
  version INTEGER NOT NULL DEFAULT 1, char_count INTEGER NOT NULL DEFAULT 0, paragraph_count INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0,
  width INTEGER, height INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE dialogue_attachment_chunks (attachment_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL, paragraph_start INTEGER NOT NULL, paragraph_end INTEGER NOT NULL, text TEXT NOT NULL, text_hash TEXT NOT NULL, PRIMARY KEY (attachment_id, chunk_index));
CREATE TABLE dialogue_attachment_choices (id TEXT PRIMARY KEY, attachment_id TEXT NOT NULL, conversation_id TEXT NOT NULL, work_id TEXT, scope TEXT NOT NULL, material_id TEXT, note TEXT NOT NULL DEFAULT '', chosen_at TEXT NOT NULL);
CREATE TABLE dialogue_attachment_versions (attachment_id TEXT NOT NULL, version INTEGER NOT NULL, conversation_id TEXT NOT NULL, work_id TEXT, filename TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, sha256 TEXT, status TEXT NOT NULL DEFAULT 'ready', char_count INTEGER NOT NULL DEFAULT 0, paragraph_count INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0, width INTEGER, height INTEGER, scope TEXT NOT NULL DEFAULT 'temp', scope_work_id TEXT, created_at TEXT NOT NULL, access_revoked_at TEXT, revoke_reason TEXT, PRIMARY KEY (attachment_id, version));
CREATE TABLE dialogue_attachment_version_chunks (attachment_id TEXT NOT NULL, version INTEGER NOT NULL, chunk_index INTEGER NOT NULL, char_start INTEGER NOT NULL, char_end INTEGER NOT NULL, paragraph_start INTEGER NOT NULL, paragraph_end INTEGER NOT NULL, text TEXT NOT NULL, text_hash TEXT NOT NULL, PRIMARY KEY (attachment_id, version, chunk_index));
`
}
interface OldFixture { id: string; filename: string; text: string; deliveryMode?: string; deliveryModeAt?: string | null; ignoredAt?: string | null; removed?: boolean }
function seedLegacyDb(dir: string, variant: 'pre-r47' | 'r47', fixtures: OldFixture[]): { wid: string; conv: string } {
  const seedLlm = new BoundaryLlm(() => '种子模型不调用')
  const rt = makeRuntime(dir, seedLlm)
  const { wid, conv } = makeWorkConv(rt, '合成旧库升级')
  const stored = fixtures.map(f => { const s = rt.store.putObject(Buffer.from(f.text, 'utf8')); return { ...f, sha256: s.sha256, size: s.size } })
  rt.cleanup()
  const db = new DatabaseSync(join(dir, 'storyos.sqlite3'))
  try {
    for (const table of OLD_TABLES) db.exec('DROP TABLE IF EXISTS ' + table)
    db.exec(oldDialogueSchema(variant))
    const now = '2026-12-19T15:42:00.000Z'
    const insertPre = db.prepare('INSERT INTO dialogue_attachments(id,conversation_id,work_id,filename,kind,mime,size,sha256,status,failure_code,failure_message,scope,scope_work_id,scope_chosen_at,material_id,ignored_at,removed_at,version,char_count,paragraph_count,chunk_count,width,height,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    const insertR47 = variant === 'r47' ? db.prepare('INSERT INTO dialogue_attachments(id,conversation_id,work_id,filename,kind,mime,size,sha256,status,failure_code,failure_message,scope,scope_work_id,scope_chosen_at,material_id,ignored_at,removed_at,delivery_mode,delivery_mode_at,version,char_count,paragraph_count,chunk_count,width,height,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)') : null
    const insertChunk = db.prepare('INSERT INTO dialogue_attachment_chunks(attachment_id,chunk_index,char_start,char_end,paragraph_start,paragraph_end,text,text_hash) VALUES(?,?,?,?,?,?,?,?)')
    for (const f of stored) {
      const status = f.removed ? 'removed' : 'ready'
      const chunkCount = f.removed ? 0 : 1
      const common = [f.id, conv, wid, f.filename, 'text', 'text/plain; charset=utf-8', f.size, f.sha256, status, null, null, 'temp', null, null, null, f.ignoredAt ?? null, f.removed ? now : null]
      if (variant === 'r47') insertR47!.run(...common, f.deliveryMode ?? 'once', f.deliveryModeAt ?? null, 1, f.text.length, 1, chunkCount, null, null, now, now)
      else insertPre.run(...common, 1, f.text.length, 1, chunkCount, null, null, now, now)
      if (!f.removed) insertChunk.run(f.id, 0, 0, f.text.length, 0, 0, f.text, sha(f.text))
    }
  } finally { db.close() }
  return { wid, conv }
}

test('R48 升级路径一：23:01 无发送列旧库直升级默认关闭、旧文件历史保留、重新选择后生效且重复重开不重置', async () => {
  const dir = fresh('storyos-r48-upgrade-direct-')
  const llm = new BoundaryLlm(() => ({ text: '受控普通回复。' }))
  try {
    const { wid, conv } = seedLegacyDb(dir, 'pre-r47', [
      { id: 'att_old_a', filename: '旧甲-UPGRADE_A_NAME.txt', text: 'UPGRADE_A_BODY_48 甲材料正文。' },
      { id: 'att_old_b', filename: '旧乙-UPGRADE_B_NAME.txt', text: 'UPGRADE_B_BODY_48 乙材料正文。' },
    ])
    let rt = makeRuntime(dir, llm)
    try {
      const dm = rt.dialogueMaterials
      const a = dm.getAttachment('att_old_a'); const b = dm.getAttachment('att_old_b')
      assert.equal(a.deliveryMode, 'off', '23:01 无可靠选择记录默认关闭'); assert.equal(b.deliveryMode, 'off')
      assert.equal(a.deliveryOrigin, 'legacy_unconfirmed'); assert.equal(a.deliveryBoundReceiver, null)
      assert.equal(dm.readRange('att_old_a', { workId: wid, conversationId: conv }).text, 'UPGRADE_A_BODY_48 甲材料正文。', '旧文件仍可在本机读取')
      const first = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: ['att_old_a', 'att_old_b'], text: '旧界面遗留 ID 不应发送：作者手写 UPGRADE_KEEP_1。' })
      assert.equal(first.run.status, 'done', first.run.error)
      const req1 = llm.receiverLog.at(-1)!
      assertAbsent(blob(req1), ['UPGRADE_A_BODY_48', 'UPGRADE_B_BODY_48', '旧甲-UPGRADE_A_NAME.txt', '旧乙-UPGRADE_B_NAME.txt', 'att_old_a', 'att_old_b'], '23:01 直升首条请求')
      assert.ok(!toolNames(req1).includes('storyos_dialogue_materials_search') && !toolNames(req1).includes('storyos_dialogue_materials_read'))
      assertPresent(blob(req1), ['UPGRADE_KEEP_1'], '作者手写文字')
      const stored1 = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', first.sent.userMessageId).context_json)
      assert.equal(stored1.dialogueMaterials.materials.length, 0)
      assert.equal(dm.setDeliveryMode('att_old_a', 'once').deliveryMode, 'once')
      const a2 = dm.getAttachment('att_old_a'); assert.equal(a2.deliveryBoundReceiver, RECEIVER_A); assert.equal(a2.deliveryOrigin, 'author_choice')
      const second = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: ['att_old_a'], text: '作者重新只选甲。' })
      assert.equal(second.run.status, 'done', second.run.error)
      const req2 = llm.receiverLog.at(-1)!; assertPresent(blob(req2), ['UPGRADE_A_BODY_48', '旧甲-UPGRADE_A_NAME.txt'], '重新选择甲后的请求')
      assertAbsent(blob(req2), ['UPGRADE_B_BODY_48', '旧乙-UPGRADE_B_NAME.txt'], '重新选择甲后的请求')
      assert.equal(dm.getAttachment('att_old_a').deliveryMode, 'off', '单次发送消耗'); assert.equal(dm.getAttachment('att_old_b').deliveryMode, 'off')
      assert.equal(dm.setDeliveryMode('att_old_b', 'always').deliveryMode, 'always')
    } finally { try { rt.cleanup() } catch {} }
    // 重复重开：不重置 R48 中已明确选择的有效 always，也不恢复旧默认
    for (let reopen = 0; reopen < 2; reopen++) {
      rt = makeRuntime(dir, new BoundaryLlm(() => ({ text: '重开后的普通回复。' })))
      try {
        const dm = rt.dialogueMaterials; const b = dm.getAttachment('att_old_b'); const a = dm.getAttachment('att_old_a')
        assert.equal(b.deliveryMode, 'always', '第 ' + (reopen + 1) + ' 次重开仍保持作者明确有效选择'); assert.equal(b.deliveryOrigin, 'author_choice'); assert.equal(b.deliveryBoundReceiver, RECEIVER_A)
        assert.equal(a.deliveryMode, 'off', '旧默认关闭不会被重开恢复')
        assert.equal(dm.readRange('att_old_b', { workId: wid, conversationId: conv }).text, 'UPGRADE_B_BODY_48 乙材料正文。')
        if (reopen === 1) { const sent = await sendChat(rt, { workId: wid, conversationId: conv, text: '重开后持续选择仍发乙。' }); assert.equal(sent.run.status, 'done', sent.run.error) }
      } finally { try { rt.cleanup() } catch {} }
    }
  } finally { scrub(dir) }
})

test('R48 升级路径二：23:01 经 23:42 迁移但未发送再升 R48，旧默认 once 一律暂停不自动发送；路径三：已使用 23:42 库的显式选择暂停、off 保持、撤销/移除保持且重开不恢复', async () => {
  // 路径二：23:42 迁移后已有 delivery_mode='once'/NULL 时间戳，但未发送
  const dir2 = fresh('storyos-r48-upgrade-via-r47-')
  try {
    const { wid, conv } = seedLegacyDb(dir2, 'r47', [
      { id: 'att_m_a', filename: '迁移甲-MIG_A_NAME.txt', text: 'MIG_A_BODY_48 迁移甲正文。', deliveryMode: 'once', deliveryModeAt: null },
      { id: 'att_m_b', filename: '迁移乙-MIG_B_NAME.txt', text: 'MIG_B_BODY_48 迁移乙正文。', deliveryMode: 'once', deliveryModeAt: null },
    ])
    const llm = new BoundaryLlm(() => ({ text: '迁移后普通回复。' }))
    let rt = makeRuntime(dir2, llm)
    try {
      const dm = rt.dialogueMaterials
      for (const id of ['att_m_a', 'att_m_b']) { const a = dm.getAttachment(id); assert.equal(a.deliveryMode, 'off', id + ' 迁移默认不发送'); assert.equal(a.deliveryOrigin, 'upgrade_paused'); assert.equal(a.deliveryPausedFrom, 'once'); assert.equal(a.deliveryPausedReason, 'legacy_recipient_unconfirmed'); assert.equal(a.deliveryBoundReceiver, null) }
      const sent = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: ['att_m_a', 'att_m_b'], text: '路径二首条普通消息。' })
      assert.equal(sent.run.status, 'done', sent.run.error)
      assertAbsent(blob(llm.receiverLog.at(-1)!), ['MIG_A_BODY_48', 'MIG_B_BODY_48', '迁移甲-MIG_A_NAME.txt', '迁移乙-MIG_B_NAME.txt', 'att_m_a', 'att_m_b'], '23:42 迁移后未发送的旧库')
      assert.ok(!toolNames(llm.receiverLog.at(-1)!).includes('storyos_dialogue_materials_read'))
      assert.equal(dm.readRange('att_m_a', { workId: wid, conversationId: conv }).text, 'MIG_A_BODY_48 迁移甲正文。')
      assert.equal(dm.setDeliveryMode('att_m_b', 'off').deliveryMode, 'off')
    } finally { try { rt.cleanup() } catch {} }
    rt = makeRuntime(dir2, new BoundaryLlm(() => ({ text: '重开普通回复。' })))
    try { assert.equal(rt.dialogueMaterials.getAttachment('att_m_b').deliveryMode, 'off'); assert.equal(rt.dialogueMaterials.getAttachment('att_m_b').deliveryOrigin, 'author_off') } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir2) }

  // 路径三：已实际使用 23:42；显式 always/once 有可靠选择时间但无接收方绑定 -> 暂停；显式 off 保持；ignored/removed 保持且不自动恢复
  const dir3 = fresh('storyos-r48-upgrade-used-r47-')
  try {
    const { wid, conv } = seedLegacyDb(dir3, 'r47', [
      { id: 'att_u_always', filename: '旧持续-USE_ALWAYS_NAME.txt', text: 'USE_ALWAYS_BODY_48 旧持续正文。', deliveryMode: 'always', deliveryModeAt: '2026-12-19T15:20:00.000Z' },
      { id: 'att_u_once', filename: '旧单次-USE_ONCE_NAME.txt', text: 'USE_ONCE_BODY_48 旧单次正文。', deliveryMode: 'once', deliveryModeAt: '2026-12-19T15:21:00.000Z' },
      { id: 'att_u_off', filename: '旧关闭-USE_OFF_NAME.txt', text: 'USE_OFF_BODY_48 旧关闭正文。', deliveryMode: 'off', deliveryModeAt: '2026-12-19T15:22:00.000Z' },
      { id: 'att_u_ignored', filename: '旧撤销-USE_IGNORED_NAME.txt', text: 'USE_IGNORED_BODY_48 旧撤销正文。', deliveryMode: 'always', deliveryModeAt: '2026-12-19T15:23:00.000Z', ignoredAt: '2026-12-19T15:24:00.000Z' },
      { id: 'att_u_removed', filename: '旧移除-USE_REMOVED_NAME.txt', text: 'USE_REMOVED_BODY_48 旧移除正文。', deliveryMode: 'once', deliveryModeAt: '2026-12-19T15:25:00.000Z', removed: true },
    ])
    const llm = new BoundaryLlm(() => ({ text: '已用旧库升级后普通回复。' }))
    let rt = makeRuntime(dir3, llm)
    try {
      const dm = rt.dialogueMaterials
      const al = dm.getAttachment('att_u_always'); assert.equal(al.deliveryMode, 'off'); assert.equal(al.deliveryPausedFrom, 'always'); assert.equal(al.deliveryPausedReason, 'legacy_recipient_unconfirmed'); assert.equal(al.deliveryOrigin, 'upgrade_paused')
      const once = dm.getAttachment('att_u_once'); assert.equal(once.deliveryMode, 'off'); assert.equal(once.deliveryPausedFrom, 'once')
      const off = dm.getAttachment('att_u_off'); assert.equal(off.deliveryMode, 'off'); assert.equal(off.deliveryOrigin, 'legacy_author_off'); assert.equal(off.deliveryPausedFrom, null)
      const ign = dm.getAttachment('att_u_ignored'); assert.equal(ign.ignored, true); assert.equal(ign.deliveryMode, 'off'); assert.equal(ign.deliveryPausedFrom, 'always'); assert.equal(ign.deliveryPausedReason, 'revoked_before_r48')
      const rem = dm.getAttachment('att_u_removed'); assert.equal(rem.status, 'removed'); assert.equal(rem.deliveryMode, 'off'); assert.equal(rem.deliveryPausedReason, 'revoked_before_r48')
      const sent = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: ['att_u_always', 'att_u_once', 'att_u_off', 'att_u_ignored', 'att_u_removed'], text: '旧库已使用后首条消息。' })
      assert.equal(sent.run.status, 'done', sent.run.error)
      assertAbsent(blob(llm.receiverLog.at(-1)!), ['USE_ALWAYS_BODY_48', 'USE_ONCE_BODY_48', 'USE_OFF_BODY_48', 'USE_IGNORED_BODY_48', 'USE_REMOVED_BODY_48', '旧持续-USE_ALWAYS_NAME.txt', '旧单次-USE_ONCE_NAME.txt', '旧关闭-USE_OFF_NAME.txt', '旧撤销-USE_IGNORED_NAME.txt', '旧移除-USE_REMOVED_NAME.txt'], '已使用 23:42 升级后的首条请求')
      assert.ok(!toolNames(llm.receiverLog.at(-1)!).includes('storyos_dialogue_materials_search'))
      assert.equal(dm.readRange('att_u_always', { workId: wid, conversationId: conv }).text, 'USE_ALWAYS_BODY_48 旧持续正文。')
      assert.throws(() => dm.setDeliveryMode('att_u_ignored', 'always'), (e: any) => e.code === 'ATTACHMENT_ACCESS_REVOKED')
      assert.throws(() => dm.setDeliveryMode('att_u_removed', 'always'), (e: any) => e.code === 'ATTACHMENT_REMOVED')
      assert.equal(dm.setDeliveryMode('att_u_off', 'always').deliveryMode, 'always', '作者可在新版本重新明确选择旧的 off 附件')
      const c = dm.setDeliveryMode('att_u_always', 'once'); assert.equal(c.deliveryMode, 'once'); assert.equal(c.deliveryOrigin, 'author_choice'); assert.equal(c.deliveryBoundReceiver, RECEIVER_A)
    } finally { try { rt.cleanup() } catch {} }
    // 重开后：新版本明确选择保持；未重新选择的旧 once/always 仍暂停；ignored/removed 仍关闭
    rt = makeRuntime(dir3, new BoundaryLlm(() => ({ text: '再次重开。' })))
    try {
      const dm = rt.dialogueMaterials; assert.equal(dm.getAttachment('att_u_off').deliveryMode, 'always'); assert.equal(dm.getAttachment('att_u_always').deliveryMode, 'once'); assert.equal(dm.getAttachment('att_u_once').deliveryMode, 'off'); assert.equal(dm.getAttachment('att_u_once').deliveryOrigin, 'upgrade_paused'); assert.equal(dm.getAttachment('att_u_ignored').ignored, true); assert.equal(dm.getAttachment('att_u_removed').status, 'removed')
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir3) }
})

test('R48 两接收方发送边界：新上传默认 once 绑定当前接收方，切乙暂停并只发当前授权；旧助手材料派生回复/摘要不随行；重新只选甲后乙仅收甲；追问与换回不自动恢复', async () => {
  const dir = fresh('storyos-r48-two-receivers-')
  const chatScript: any[] = []
  const llm = new BoundaryLlm(async (input: any) => {
    const purpose = String(input.purpose || '')
    if (purpose === 'storyos_chat' || purpose === 'storyos_chat_tool_round') { const next = chatScript.shift(); return next === undefined ? { text: '受控普通回复。' } : next }
    return { text: '受控回复。' }
  })
  try {
    const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv } = makeWorkConv(rt)
      const dm = rt.dialogueMaterials
      const attA = await addText(rt, conv, wid, '甲密卷-FILE_A48.txt', 'ALPHA_HEAD_EXCERPT_48 开头摘录。\nALPHA_SENTINEL_V1 是甲材料中段正文。\nALPHA_TAIL_48 结尾。')
      const attB = await addText(rt, conv, wid, '乙密卷-FILE_B48.txt', 'BETA_HEAD_EXCERPT_48 开头摘录。\nBETA_SENTINEL_B48 是乙材料中段正文。')
      const attC = await addText(rt, conv, wid, '丙禁选-FILE_C48.txt', 'GAMMA_HEAD_EXCERPT_48 GAMMA_SENTINEL_C48 丙材料正文。')
      for (const a of [attA, attB]) { assert.equal(a.deliveryMode, 'once', '新上传默认仅下一条'); assert.equal(a.deliveryOrigin, 'new_default_bound'); assert.equal(a.deliveryBoundReceiver, RECEIVER_A); assert.equal(a.deliveryBoundGeneration, dm.receiverGeneration()) }
      const cOff = dm.setDeliveryMode(attC.attachmentId, 'off'); assert.equal(cOff.deliveryMode, 'off'); assert.equal(cOff.deliveryOrigin, 'author_off'); assert.equal(cOff.deliveryBoundReceiver, null)

      // 第一轮（无书/有书均可）：甲上选择 A+B；当条委托内冻结版本多轮回读；单次授权发送成功后消耗
      chatScript.push({ text: '', toolCalls: [{ id: 'call_read_a_once', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attA.attachmentId }) }] })
      chatScript.push({ text: '甲回复复述：ALPHA_SENTINEL_V1' })
      const s1 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attA.attachmentId, attB.attachmentId], text: '作者手写第一句：AUTHOR_TYPED_FIRST_48，请读本轮明确选中的两份。' })
      assert.equal(s1.run.status, 'done', s1.run.error)
      const aCalls = llm.requestsTo(RECEIVER_A); assert.equal(aCalls.length, 2, '同一委托两轮都只发给甲')
      const [aReq1, aReq2] = aCalls
      assertPresent(blob(aReq1), ['AUTHOR_TYPED_FIRST_48', 'ALPHA_SENTINEL_V1', 'ALPHA_HEAD_EXCERPT_48', '甲密卷-FILE_A48.txt', 'BETA_SENTINEL_B48', 'BETA_HEAD_EXCERPT_48', '乙密卷-FILE_B48.txt', attA.attachmentId, attB.attachmentId], '甲第一轮实际请求')
      assertAbsent(blob(aReq1), ['GAMMA_SENTINEL_C48', '丙禁选-FILE_C48.txt', attC.attachmentId], '甲第一轮实际请求')
      assert.ok(toolNames(aReq1).includes('storyos_dialogue_materials_read') && toolNames(aReq1).includes('storyos_dialogue_materials_search'), '甲第一轮提供冻结回读工具')
      assertPresent(blob(aReq2), ['ALPHA_SENTINEL_V1'], '甲第二轮工具回传后的请求'); assert.equal(aReq2.request.purpose, 'storyos_chat_tool_round')
      assertPresent(String(s1.run.message?.content || ''), ['ALPHA_SENTINEL_V1'], '甲最终回复')
      assert.equal(dm.getAttachment(attA.attachmentId).deliveryMode, 'off', 'once 已消耗'); assert.equal(dm.getAttachment(attA.attachmentId).deliveryOrigin, 'consumed'); assert.equal(dm.getAttachment(attB.attachmentId).deliveryMode, 'off')
      assert.equal(dm.getAttachment(attC.attachmentId).deliveryMode, 'off')

      // 明确持续选择 A；生成本地摘要（摘要必然引用旧材料标记，保留在本机但不得随新服务请求送出）
      const always = dm.setDeliveryMode(attA.attachmentId, 'always'); assert.equal(always.deliveryMode, 'always'); assert.equal(always.deliveryOrigin, 'author_choice'); assert.equal(always.deliveryBoundReceiver, RECEIVER_A)
      const comp = rt.agent.compressConversation(conv, { maxMessages: 20 }); assertPresent(String(comp.summary || ''), ['ALPHA_SENTINEL_V1'], '本地摘要保留旧材料复述')
      chatScript.push({ text: '甲持续回复 ALPHA_SENTINEL_V1' })
      const s2 = await sendChat(rt, { workId: wid, conversationId: conv, text: '作者手写第二句：AUTHOR_TYPED_ALWAYS_48，继续。' })
      assert.equal(s2.run.status, 'done', s2.run.error)
      const aAlwaysReq = llm.receiverLog.at(-1)!; assert.equal(aAlwaysReq.receiverId, RECEIVER_A)
      assertPresent(blob(aAlwaysReq), ['AUTHOR_TYPED_ALWAYS_48', 'ALPHA_SENTINEL_V1', '甲密卷-FILE_A48.txt', attA.attachmentId], '甲持续选择请求')
      assert.ok(toolNames(aAlwaysReq).includes('storyos_dialogue_materials_read'))

      // 仅显示名/模型变化：同一实际接收方，绝不暂停或丢失选择
      llm.route = { provider: '仅显示名变化的甲', model: 'synthetic-display-model-2', reasoningEffort: 'low' }
      const genBeforeRename = dm.receiverGeneration()
      chatScript.push({ text: '改名后甲持续回复。' })
      const s3 = await sendChat(rt, { workId: wid, conversationId: conv, text: '作者手写第三句：AUTHOR_TYPED_RENAME_48。' })
      assert.equal(s3.run.status, 'done', s3.run.error)
      assert.equal(dm.receiverGeneration(), genBeforeRename, '仅显示名/模型不变不递增接收方代次')
      assert.equal(dm.getAttachment(attA.attachmentId).deliveryMode, 'always'); assert.equal(dm.getAttachment(attA.attachmentId).deliveryBoundReceiver, RECEIVER_A)
      assertPresent(blob(llm.receiverLog.at(-1)!), ['ALPHA_SENTINEL_V1', '甲密卷-FILE_A48.txt', 'AUTHOR_TYPED_RENAME_48'], '仅改显示名/模型后仍由甲收到原选择')

      // 实际切换到乙：待发/持续授权立即暂停；客户端即使还递旧 ID 也不得发往乙
      llm.setReceiver(RECEIVER_B)
      const switched = dm.reconcileRecipient(resolveDeliveryReceiver(llm))
      assert.equal(switched.receiverChanged, true); assert.ok(switched.ids.includes(attA.attachmentId), '切乙暂停甲持续授权')
      const paused = dm.getAttachment(attA.attachmentId); assert.equal(paused.deliveryMode, 'off'); assert.equal(paused.deliveryOrigin, 'recipient_paused'); assert.equal(paused.deliveryPausedFrom, 'always'); assert.equal(paused.deliveryPausedReason, 'receiver_changed')
      const bBefore = llm.requestsTo(RECEIVER_B).length; assert.equal(bBefore, 0)
      chatScript.push({ text: '乙服务普通回复。' })
      const s4 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attA.attachmentId, attB.attachmentId, attC.attachmentId], text: '作者手写第四句：AUTHOR_TYPED_TO_B_48，换服务只想聊近况。' })
      assert.equal(s4.run.status, 'done', s4.run.error)
      const bReq1 = llm.requestsTo(RECEIVER_B).at(-1)!; assert.equal(llm.requestsTo(RECEIVER_B).length, 1); assert.equal(bReq1.receiverId, RECEIVER_B)
      assertPresent(blob(bReq1), ['AUTHOR_TYPED_TO_B_48'], '乙新消息保留作者亲手文字')
      assertAbsent(String(bReq1.request.system || ''), ['【本会话本地摘要', 'ALPHA_SENTINEL_V1'], '切乙后系统提示不带旧材料摘要')
      assertAbsent(blob(bReq1), ['ALPHA_SENTINEL_V1', 'ALPHA_HEAD_EXCERPT_48', 'ALPHA_TAIL_48', '甲密卷-FILE_A48.txt', 'BETA_SENTINEL_B48', 'BETA_HEAD_EXCERPT_48', '乙密卷-FILE_B48.txt', 'GAMMA_SENTINEL_C48', '丙禁选-FILE_C48.txt', attA.attachmentId, attB.attachmentId, attC.attachmentId], '切乙后的实际请求')
      assertAbsent(toolNames(bReq1).join('|'), ['storyos_dialogue_materials_search', 'storyos_dialogue_materials_read'], '切乙后工具列表')
      const bUserCtx = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', s4.sent.userMessageId).context_json); assert.equal(bUserCtx.dialogueMaterials.materials.length, 0); assert.equal(bUserCtx.dialogueMaterials.readback.binding.attachmentIds.length, 0)

      // 在乙上明确只重新选择 A：乙仅收到 A，不再收到旧 B/C 或旧助手复述
      const rebind = dm.setDeliveryMode(attA.attachmentId, 'once'); assert.equal(rebind.deliveryMode, 'once'); assert.equal(rebind.deliveryOrigin, 'author_choice'); assert.equal(rebind.deliveryBoundReceiver, RECEIVER_B)
      chatScript.push({ text: '乙按重新选择的甲材料回复：ALPHA_SENTINEL_V1' })
      const s5 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attA.attachmentId, attB.attachmentId, attC.attachmentId], text: '作者手写第五句：AUTHOR_TYPED_RESELECT_A_48，只在乙上重新选择甲。' })
      assert.equal(s5.run.status, 'done', s5.run.error)
      const bReq2 = llm.requestsTo(RECEIVER_B).at(-1)!
      assertPresent(blob(bReq2), ['AUTHOR_TYPED_RESELECT_A_48', 'ALPHA_SENTINEL_V1', '甲密卷-FILE_A48.txt', attA.attachmentId], '乙重新选择甲后的请求')
      assertAbsent(blob(bReq2), ['BETA_SENTINEL_B48', 'BETA_HEAD_EXCERPT_48', '乙密卷-FILE_B48.txt', 'GAMMA_SENTINEL_C48', '丙禁选-FILE_C48.txt', attB.attachmentId, attC.attachmentId], '乙重新选择甲后的请求')
      assert.ok(toolNames(bReq2).includes('storyos_dialogue_materials_read') && toolNames(bReq2).includes('storyos_dialogue_materials_search'))
      const ctx5 = JSON.parse(rt.store.one('SELECT context_json FROM messages WHERE id=?', s5.sent.userMessageId).context_json); assert.deepEqual(ctx5.dialogueMaterials.readback.binding.attachmentIds, [attA.attachmentId]); assert.equal(dm.getAttachment(attA.attachmentId).deliveryMode, 'off')

      // 乙继续追问（无附件）：旧助手材料派生回复不自动续用；作者文字仍保留
      chatScript.push({ text: '乙追问回复。' })
      const s6 = await sendChat(rt, { workId: wid, conversationId: conv, text: '作者手写第六句：AUTHOR_TYPED_FOLLOWUP_B_48，只是追问，不再带材料。' })
      assert.equal(s6.run.status, 'done', s6.run.error)
      const bReq3 = llm.requestsTo(RECEIVER_B).at(-1)!; assertPresent(blob(bReq3), ['AUTHOR_TYPED_FOLLOWUP_B_48'], '乙追问保留作者文字')
      assertAbsent(blob(bReq3), ['ALPHA_SENTINEL_V1', '甲密卷-FILE_A48.txt', 'BETA_SENTINEL_B48', '乙密卷-FILE_B48.txt', 'GAMMA_SENTINEL_C48', '丙禁选-FILE_C48.txt', attA.attachmentId, attB.attachmentId, attC.attachmentId], '乙追问不续用')
      assertAbsent(toolNames(bReq3).join('|'), ['storyos_dialogue_materials_search', 'storyos_dialogue_materials_read'], '乙追问工具列表')

      // 换回甲：不恢复已暂停或在乙上消耗的选择；历史/摘要只留本机，不随行
      llm.setReceiver(RECEIVER_A)
      const back = dm.reconcileRecipient(resolveDeliveryReceiver(llm)); assert.equal(back.receiverChanged, true)
      assert.equal(dm.getAttachment(attA.attachmentId).deliveryMode, 'off', '换回甲不自动恢复甲旧暂停/乙消耗的选择')
      chatScript.push({ text: '回到甲普通回复。' })
      const s7 = await sendChat(rt, { workId: wid, conversationId: conv, text: '作者手写第七句：AUTHOR_TYPED_BACK_A_48，回到甲也先不谈材料。' })
      assert.equal(s7.run.status, 'done', s7.run.error)
      const aBackReq = llm.requestsTo(RECEIVER_A).at(-1)!; assertPresent(blob(aBackReq), ['AUTHOR_TYPED_BACK_A_48'], '回到甲保留作者文字')
      assertAbsent(blob(aBackReq), ['ALPHA_SENTINEL_V1', 'ALPHA_HEAD_EXCERPT_48', '甲密卷-FILE_A48.txt', 'BETA_SENTINEL_B48', '乙密卷-FILE_B48.txt', 'GAMMA_SENTINEL_C48', '丙禁选-FILE_C48.txt', attA.attachmentId, attB.attachmentId, attC.attachmentId], '回到甲后的请求')
      assertAbsent(toolNames(aBackReq).join('|'), ['storyos_dialogue_materials_search', 'storyos_dialogue_materials_read'], '回到甲后工具列表')
      assert.equal(dm.getAttachment(attA.attachmentId).deliveryMode, 'off'); assert.equal(dm.getAttachment(attB.attachmentId).deliveryMode, 'off'); assert.equal(dm.getAttachment(attC.attachmentId).deliveryMode, 'off')
      // 本机历史、摘要与原件均未删
      const thread = rt.agent.thread(conv); const localHistory = thread.messages.map((m: any) => String(m.content || '')).join('\n'); assertPresent(localHistory, ['ALPHA_SENTINEL_V1', '乙按重新选择的甲材料回复：ALPHA_SENTINEL_V1'], '本地历史原文仍可回看')
      assertPresent(String(rt.store.one('SELECT summary FROM conversations WHERE id=?', conv).summary || ''), ['ALPHA_SENTINEL_V1'], '本地摘要未删')
      assert.equal(dm.readOriginalContent(attA.attachmentId).bytes.toString('utf8'), 'ALPHA_HEAD_EXCERPT_48 开头摘录。\nALPHA_SENTINEL_V1 是甲材料中段正文。\nALPHA_TAIL_48 结尾。')
      assert.equal(dm.readOriginalContent(attC.attachmentId).bytes.toString('utf8'), 'GAMMA_HEAD_EXCERPT_48 GAMMA_SENTINEL_C48 丙材料正文。')
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir) }
})

test('R48 发送中切换：首轮返回后实际接收方变为乙，旧材料任务立即停止，后续轮与回读工具不发给乙；换出再换回甲也因代次失效停止', async () => {
  // 子场景 1：切到乙
  {
    const dir = fresh('storyos-r48-inflight-switch-')
    try {
      let llm: any = null; let attId = ''; let first = true
      llm = new BoundaryLlm(async (input: any) => {
        if (String(input.purpose) === 'storyos_chat' && first) { first = false; llm.setReceiver(RECEIVER_B); return { text: '', toolCalls: [{ id: 'inflight_read_1', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] } }
        return { text: '不应再调用。' }
      })
      const rt = makeRuntime(dir, llm)
      try {
        const { wid, conv } = makeWorkConv(rt); const dm = rt.dialogueMaterials
        const att = await addText(rt, conv, wid, '发送中切换-INFLIGHT_NAME.txt', 'INFLIGHT_SWITCH_SECRET_48 正文。'); attId = att.attachmentId
        const sent = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attId], text: '作者手写：发送中切换时读材料。' })
        assert.notEqual(sent.run.status, 'done'); assert.match(String(sent.run.error || ''), /接收方|转投|恢复/)
        assert.equal(llm.requestsTo(RECEIVER_B).length, 0, '乙实际收到 0 个请求')
        assert.equal(llm.requestsTo(RECEIVER_A).length, 1, '只发生已发往甲的首轮')
        assert.ok(blob(llm.receiverLog[0]).includes('INFLIGHT_SWITCH_SECRET_48'))
        const tools = rt.store.all('SELECT name FROM tool_calls WHERE run_id=?', sent.sent.runId); assert.equal(tools.filter((t: any) => /dialogue_materials/.test(t.name)).length, 0, '切换后不执行/记录旧材料工具回读')
        assert.equal(dm.getAttachment(attId).deliveryMode, 'off', 'once 已消耗，不转投也不自动重发')
      } finally { try { rt.cleanup() } catch {} }
    } finally { scrub(dir) }
  }
  // 子场景 2：甲→乙→甲（均实际同步代次），旧任务也不因接收方又像甲而复活
  {
    const dir = fresh('storyos-r48-inflight-away-back-')
    try {
      let llm: any = null; let rt: any = null; let attId = ''
      llm = new BoundaryLlm(async (input: any) => {
        if (String(input.purpose) === 'storyos_chat') {
          llm.setReceiver(RECEIVER_B); rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
          llm.setReceiver(RECEIVER_A); rt.dialogueMaterials.reconcileRecipient(resolveDeliveryReceiver(llm))
          return { text: '', toolCalls: [{ id: 'inflight_read_2', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] }
        }
        return { text: '不应再调用。' }
      })
      rt = makeRuntime(dir, llm)
      try {
        const { wid, conv } = makeWorkConv(rt); const dm = rt.dialogueMaterials
        const att = await addText(rt, conv, wid, '换出换回-INFLIGHT_AB.txt', 'INFLIGHT_ABA_SECRET_48 正文。'); attId = att.attachmentId
        const parsed = dm.reconcileRecipient({ id: RECEIVER_A, confirmed: true, basis: 'synthetic-receiver-a' }); void parsed
        const sent = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attId], text: '作者手写：发送中换出再换回。' })
        assert.notEqual(sent.run.status, 'done'); assert.match(String(sent.run.error || ''), /接收方|转投|恢复/)
        assert.equal(llm.receiverLog.length, 1, '换出再换回后旧任务不再发任何后续模型请求'); assert.equal(llm.receiverLog[0].receiverId, RECEIVER_A)
        assert.equal(rt.store.all('SELECT name FROM tool_calls WHERE run_id=?', sent.sent.runId).length, 0)
      } finally { try { rt.cleanup() } catch {} }
    } finally { scrub(dir) }
  }
})

test('R48 发送中撤销与重启：撤销后停止下一轮与工具回读，重开保持撤销不可恢复且不随新消息，新上传仍按当前接收方绑定', async () => {
  const dir = fresh('storyos-r48-revoke-restart-')
  try {
    let llm: any = null; let dmRef: any = null; let attId = ''; let first = true
    llm = new BoundaryLlm(async (input: any) => {
      if (String(input.purpose) === 'storyos_chat' && first) { first = false; dmRef.revokeAttachment(attId, 'author_revoked'); return { text: '', toolCalls: [{ id: 'revoked_read_next', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] } }
      return { text: '撤销后新普通回复。' }
    })
    let rt = makeRuntime(dir, llm); dmRef = rt.dialogueMaterials
    try {
      const { wid, conv } = makeWorkConv(rt)
      const att = await addText(rt, conv, wid, '撤销材料-REVOKE_NAME.txt', 'REVOKE_BODY_SECRET_48 撤销前正文。'); attId = att.attachmentId
      dmRef.setDeliveryMode(attId, 'always')
      const sent = await sendChat(rt, { workId: wid, conversationId: conv, text: '作者手写：发送中作者撤销访问。' })
      assert.notEqual(sent.run.status, 'done'); assert.match(String(sent.run.error || ''), /撤销|停止|不再/)
      assert.equal(llm.receiverLog.length, 1, '撤销后不再发下一轮模型请求')
      assert.equal(rt.store.all('SELECT name FROM tool_calls WHERE run_id=? AND name LIKE ?', sent.sent.runId, 'storyos_dialogue_materials%').length, 0, '撤销后不执行旧材料回读工具')
      assert.equal(dmRef.getAttachment(attId).ignored, true)
      assert.equal(rt.store.getObject(att.sha256).toString('utf8'), 'REVOKE_BODY_SECRET_48 撤销前正文。', '作者本机原件保留')
    } finally { try { rt.cleanup() } catch {} }
    // 重开同一数据目录：撤销保持，旧材料不可恢复/不随新消息；新上传仍默认 once 并绑定当前接收方
    const llm2 = new BoundaryLlm(() => ({ text: '重开后的回复。' }))
    rt = makeRuntime(dir, llm2)
    try {
      const dm = rt.dialogueMaterials; const { wid, conv } = { wid: rt.works.listWorks()[0].id, conv: rt.store.one('SELECT id FROM conversations ORDER BY created_at LIMIT 1').id }
      const old = dm.getAttachment(attId); assert.equal(old.ignored, true, '重开仍保持撤销'); assert.equal(old.ignoredAt !== null, true); assert.equal(dm.deliveryIdsForMessage(conv, wid, [attId], resolveDeliveryReceiver(llm2)).length, 0)
      assert.throws(() => dm.setDeliveryMode(attId, 'always'), (e: any) => e.code === 'ATTACHMENT_ACCESS_REVOKED')
      const rec = resolveDeliveryReceiver(llm2); assert.deepEqual(dm.deliveryIdsForMessage(conv, wid, [attId], rec), [])
      const frozen = dm.freezeContext({ conversationId: conv, workId: wid, attachmentIds: [attId], receiver: rec, route: { ...llm2.resolveRoute(), receiverId: rec.id, receiverConfirmed: rec.confirmed } }); assert.equal(frozen.materials.length, 0); assert.ok(frozen.omissions.ignored >= 1)
      const sent2 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attId], text: '作者手写：重开后旧界面仍递撤销 ID，只普通聊天。' }); assert.equal(sent2.run.status, 'done', sent2.run.error)
      assertAbsent(blob(llm2.receiverLog.at(-1)!), ['REVOKE_BODY_SECRET_48', '撤销材料-REVOKE_NAME.txt', attId], '撤销并重开后的实际请求')
      assertAbsent(toolNames(llm2.receiverLog.at(-1)!).join('|'), ['storyos_dialogue_materials_search', 'storyos_dialogue_materials_read'], '撤销重开工具列表')
      const freshAtt = await addText(rt, conv, wid, '重开新上传-NEW_AFTER_REVOKE.txt', 'NEW_AFTER_REVOKE_BODY_48 新正文。'); assert.equal(freshAtt.deliveryMode, 'once'); assert.equal(freshAtt.deliveryOrigin, 'new_default_bound'); assert.equal(freshAtt.deliveryBoundReceiver, rec.id); assert.equal(freshAtt.deliveryBoundGeneration, dm.receiverGeneration())
      const sent3 = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [freshAtt.attachmentId], text: '作者手写：撤销重开后只发新上传材料。' }); assert.equal(sent3.run.status, 'done', sent3.run.error)
      const newReq = llm2.receiverLog.at(-1)!; assertPresent(blob(newReq), ['NEW_AFTER_REVOKE_BODY_48', '重开新上传-NEW_AFTER_REVOKE.txt'], '重开后新上传请求'); assertAbsent(blob(newReq), ['REVOKE_BODY_SECRET_48', '撤销材料-REVOKE_NAME.txt', attId], '重开后新上传请求')
      assert.equal(dm.getAttachment(freshAtt.attachmentId).deliveryMode, 'off'); assert.equal(dm.getAttachment(attId).ignored, true)
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir) }
})

test('R48 旧候选在发送中切乙：旧任务暂停、乙零请求、重试在乙或换回甲都被拒绝；旧稿与原件保留', async () => {
  const dir = fresh('storyos-r48-candidate-switch-')
  try {
    let attId = ''; let calls = 0; let release!: () => void; const gate = new Promise<void>(r => { release = r })
    const llm = new BoundaryLlm(async (input: any) => {
      if (String(input.purpose) === 'storyos_candidate_agent') {
        calls++
        if (calls === 1) { await gate; return { text: '', toolCalls: [{ id: 'cand_inflight_read', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] } }
      }
      return { text: '候选不应继续向任何服务发送。' }
    })
    const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv } = makeWorkConv(rt); const dm = rt.dialogueMaterials
      const att = await addText(rt, conv, wid, '候选发送中- CAND_SWITCH_NAME.txt', 'CANDIDATE_INFLIGHT_SECRET_48 候选材料正文。'); attId = att.attachmentId
      const before = dm.setDeliveryMode(attId, 'once'); assert.equal(before.deliveryMode, 'once'); assert.equal(before.deliveryBoundReceiver, RECEIVER_A)
      const rec = resolveDeliveryReceiver(llm); const ids = dm.deliveryIdsForMessage(conv, wid, [attId], rec); assert.deepEqual(ids, [attId])
      const frozen = dm.freezeContext({ conversationId: conv, workId: wid, messageId: 'msg_cand_switch', attachmentIds: ids, query: '藏舟', receiver: rec, route: { ...llm.resolveRoute(), receiverId: rec.id, receiverConfirmed: rec.confirmed, receiverBasis: rec.basis } }); assert.equal(frozen.materials.length, 1)
      dm.consumeDeliveryModes([attId])
      const created = rt.explore.createBatch({ workId: wid, conversationId: conv, scope: 'direction', versions: 1, instruction: '只根据本轮选中的材料写一版。', extraMeta: { authorOriginal: '请先实际读本轮选中的材料再写一版。', authorReferences: { dialogueMaterials: frozen } } })
      const batchId = created.batch.id; const candId = created.batch.candidates[0].id
      await waitFor(() => calls === 1 && llm.receiverLog.length === 1, 5000, 'candidate first call')
      const firstReq = llm.receiverLog[0]; assert.equal(firstReq.receiverId, RECEIVER_A); assert.equal(firstReq.request.purpose, 'storyos_candidate_agent')
      assertPresent(blob(firstReq), ['CANDIDATE_INFLIGHT_SECRET_48', '候选发送中- CAND_SWITCH_NAME.txt', attId], '候选首轮甲实际请求')
      llm.setReceiver(RECEIVER_B); dm.reconcileRecipient(resolveDeliveryReceiver(llm))
      release()
      await waitFor(() => { const c = rt.store.one('SELECT status FROM candidates WHERE id=?', candId); return !!c && !['queued', 'running'].includes(c.status) }, 6000, 'candidate stopped')
      const cand = rt.store.one('SELECT status,error_code,error,attempt FROM candidates WHERE id=?', candId)
      assert.equal(cand.status, 'failed'); assert.equal(cand.error_code, 'MATERIAL_RECIPIENT_CHANGED'); assert.match(String(cand.error || ''), /接收方|旧材料|试写|暂停/)
      const bm = JSON.parse(rt.store.one('SELECT meta_json FROM batches WHERE id=?', batchId).meta_json); assert.equal(bm.materialAuthorizationPaused?.reason, 'receiver_changed')
      assert.equal(llm.requestsTo(RECEIVER_B).length, 0, '乙没有被任何候选轮/工具回传后的后续轮请求')
      assert.equal(llm.receiverLog.filter(x => x.request.purpose === 'storyos_candidate_agent').length, 1, '仅首轮已在切换前发往甲')
      const rowAfterSwitch = dm.getAttachment(attId); assert.equal(rowAfterSwitch.deliveryMode, 'off'); assert.equal(rowAfterSwitch.deliveryOrigin, 'consumed'); assert.equal(rowAfterSwitch.deliveryPausedFrom, null)
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED' || e.code === 'MATERIAL_RECIPIENT_CHANGED', '乙上重试旧候选被拒绝')
      llm.setReceiver(RECEIVER_A); dm.reconcileRecipient(resolveDeliveryReceiver(llm))
      assert.throws(() => rt.explore.retryCandidate(candId), (e: any) => e.code === 'MATERIAL_AUTHORIZATION_PAUSED', '换回甲后也不能自动恢复已暂停的旧候选')
      assert.equal(llm.receiverLog.length, 1, '重试/换回均没有新增模型请求')
      assert.equal(dm.getAttachment(attId).deliveryMode, 'off', '换回甲不恢复旧选择')
      const candRow = rt.store.one('SELECT draft,final_text FROM candidates WHERE id=?', candId); assert.ok(candRow, '旧候选记录仍在本机')
      assert.equal(dm.readOriginalContent(attId).bytes.toString('utf8'), 'CANDIDATE_INFLIGHT_SECRET_48 候选材料正文。')
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir) }
})

test('R48 旧候选重试与同名替换：重试仍读发送时冻结 v1、不换读新版；新消息才读当前 v2', async () => {
  const dir = fresh('storyos-r48-candidate-retry-pin-')
  try {
    let attId = ''; let firstCandidate = false; let retryAgentCalls = 0
    const llm = new BoundaryLlm(async (input: any) => {
      const p = String(input.purpose || '')
      if (p === 'storyos_candidate_agent') {
        if (!firstCandidate) { firstCandidate = true; return { error: { code: 'LLM_ERROR', message: '合成首轮失败' } } }
        retryAgentCalls++
        if (retryAgentCalls === 1) return { text: '', toolCalls: [{ id: 'retry_pin_read_v1', name: 'storyos_dialogue_materials_read', arguments: JSON.stringify({ attachmentId: attId }) }] }
        return { text: JSON.stringify({ paragraphs: [{ targetId: null, text: '重试成稿只基于发送时冻结的旧版。' }], note: '', keepReason: '' }) }
      }
      if (p === 'storyos_chat' || p === 'storyos_chat_tool_round') return { text: '同名替换后的新消息普通回复。' }
      return { text: '受控回复。' }
    })
    const rt = makeRuntime(dir, llm)
    try {
      const { wid, conv } = makeWorkConv(rt); const dm = rt.dialogueMaterials
      const att = await addText(rt, conv, wid, '同名替换材料.txt', 'PIN_V1_ONLY 第一版冻结藏舟原文。'); attId = att.attachmentId
      const mode = dm.setDeliveryMode(attId, 'once'); assert.equal(mode.deliveryBoundReceiver, RECEIVER_A)
      const rec = resolveDeliveryReceiver(llm); const ids = dm.deliveryIdsForMessage(conv, wid, [attId], rec); const frozen = dm.freezeContext({ conversationId: conv, workId: wid, messageId: 'msg_cand_pin', attachmentIds: ids, query: '藏舟', receiver: rec, route: { ...llm.resolveRoute(), receiverId: rec.id, receiverConfirmed: rec.confirmed, receiverBasis: rec.basis } }); assert.equal(frozen.materials[0].version, 1)
      const created = rt.explore.createBatch({ workId: wid, conversationId: conv, scope: 'direction', versions: 1, instruction: '只根据冻结的旧版写一段。', extraMeta: { authorOriginal: '请只根据发送时选中的材料写一版。', authorReferences: { dialogueMaterials: frozen } } })
      const candId = created.batch.candidates[0].id
      await waitFor(() => { const c = rt.store.one('SELECT status FROM candidates WHERE id=?', candId); return !!c && c.status === 'failed' }, 5000, 'first candidate failure')
      const replaced = dm.replaceAttachment(attId, { filename: '同名替换材料.txt', bytes: Buffer.from('PIN_V2_ONLY 第二版同名替换新版原文。', 'utf8'), mime: 'text/plain' }); assert.equal(replaced.ok, true); assert.equal(replaced.attachment.version, 2)
      const beforeRetryLog = llm.receiverLog.length
      rt.explore.retryCandidate(candId)
      await waitFor(() => { const c = rt.store.one('SELECT status,attempt FROM candidates WHERE id=?', candId); return !!c && c.attempt === 2 && !['queued', 'running'].includes(c.status) }, 6000, 'candidate retry done')
      const after = rt.store.one('SELECT status,error_code,final_text FROM candidates WHERE id=?', candId); assert.equal(after.status, 'done', JSON.stringify(after)); assert.equal(after.error_code, null)
      const retryReqs = llm.receiverLog.slice(beforeRetryLog); assert.equal(retryReqs.length, 2, '重试：首轮+工具结果后的成稿轮')
      for (const req of retryReqs) { assert.equal(req.receiverId, RECEIVER_A); assertAbsent(blob(req), ['PIN_V2_ONLY', '第二版同名替换新版原文'], '旧候选重试实际请求'); assertPresent(blob(req), ['PIN_V1_ONLY'], '旧候选重试仍含冻结 v1') }
      assert.ok(toolNames(retryReqs[0]).includes('storyos_dialogue_materials_read'), '重试仍提供冻结版本回读')
      const toolRows = rt.store.all("SELECT name,is_error,result_json FROM tool_calls WHERE candidate_id=? AND name='storyos_dialogue_materials_read' ORDER BY created_at, seq", candId)
      assert.ok(toolRows.length >= 1, '重试实际回读工具被调用'); assert.equal(toolRows.at(-1).is_error, 0); assertPresent(String(toolRows.at(-1).result_json), ['PIN_V1_ONLY', '第一版冻结藏舟原文'], '旧任务工具回读结果'); assertAbsent(String(toolRows.at(-1).result_json), ['PIN_V2_ONLY', '第二版同名替换新版原文'], '旧任务工具回读结果')
      const newSent = await sendChat(rt, { workId: wid, conversationId: conv, attachmentIds: [attId], text: '同名替换后的新消息请读当前新版。' })
      assert.equal(newSent.run.status, 'done', newSent.run.error)
      const newReq = llm.receiverLog.at(-1)!; assert.equal(newReq.receiverId, RECEIVER_A); assertPresent(blob(newReq), ['PIN_V2_ONLY', '同名替换材料.txt', attId], '同名替换后新消息实际请求'); assertAbsent(blob(newReq), ['PIN_V1_ONLY', '第一版冻结藏舟原文'], '同名替换后新消息实际请求')
      assert.equal(dm.getAttachment(attId).deliveryMode, 'off'); assert.equal(dm.readOriginalContent(attId).bytes.toString('utf8'), 'PIN_V2_ONLY 第二版同名替换新版原文。')
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir) }
})

test('R48 真实模型客户端与配置 API：仅改显示名/模型/同钥重存不暂停；实际地址、凭据变化、清除或无法确认即暂停待发授权且换回不恢复', async () => {
  const dir = fresh('storyos-r48-real-model-receiver-')
  try {
    const modelData = join(dir, 'model-data'); mkdirSync(modelData, { recursive: true })
    const appData = join(dir, 'app-data')
    const fakeHome = join(dir, 'fake-home'); mkdirSync(fakeHome, { recursive: true })
    const env: any = { ...process.env, HOME: fakeHome, LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'), XDG_DATA_HOME: join(fakeHome, '.local', 'share') }
    for (const k of Object.keys(env)) if (k.startsWith('STORYOS_R45_MODEL_')) delete env[k]
    Object.assign(env, { STORYOS_R45_MODEL_BASE_URL: 'http://127.0.0.1:49101/v1', STORYOS_R45_MODEL_MODEL: 'synthetic-model-1', STORYOS_R45_MODEL_SERVICE: '合成服务甲' })
    const model = new StandaloneModelClient({ dataDir: modelData, env })
    const firstIdentity = model.deliveryReceiverIdentity(); assert.equal(firstIdentity.confirmed, true); assert.equal(firstIdentity.credential, 'none'); assert.ok(firstIdentity.id)
    const rt = makeRuntime(appData, model)
    try {
      const callApi = async (method: string, routePath: string, body: any = {}) => { const m = rt.api.match(method, '/storyos/api' + routePath); assert.ok(m, 'missing route ' + method + ' ' + routePath); return await m!.handler({ params: m!.params, query: new URLSearchParams(), body, req: null, res: null }) }
      const { wid, conv } = makeWorkConv(rt); const dm = rt.dialogueMaterials
      const originalBase = 'http://127.0.0.1:49101/v1'; const otherBase = 'http://127.0.0.1:49102/v1'
      // 等价地址规范化：显式 chat/completions 后缀与根、主机大小写/默认端口不改变接收方地址
      assert.equal(canonicalServiceAddress('http://127.0.0.1:49101/v1/chat/completions'), originalBase)
      assert.equal(canonicalServiceAddress('HTTP://127.0.0.1:49101/v1/'), originalBase)

      const att1 = await addText(rt, conv, wid, '真实模型-甲凭据绑定.txt', 'REAL_MODEL_ATT1_BODY_48。'); assert.equal(att1.deliveryMode, 'once'); assert.equal(att1.deliveryOrigin, 'new_default_bound'); assert.equal(att1.deliveryBoundReceiver, firstIdentity.id)
      assert.equal(dm.setDeliveryMode(att1.attachmentId, 'always').deliveryBoundReceiver, firstIdentity.id)
      const gen0 = dm.receiverGeneration()
      // 只改显示名与模型：接收方身份不变，不暂停
      const renamed = await callApi('POST', '/model/config', { baseUrl: originalBase, model: 'synthetic-model-2', serviceName: '只改显示名', protocol: 'auto', reasoningEffort: '' })
      assert.equal(renamed.provider, '只改显示名'); assert.equal(renamed.model, 'synthetic-model-2'); assert.equal(renamed.receiver.id, firstIdentity.id, '仅改显示名/模型接收方编号不变')
      assert.equal(dm.receiverGeneration(), gen0, '不因显示名/模型递增代次'); let cur = dm.getAttachment(att1.attachmentId); assert.equal(cur.deliveryMode, 'always'); assert.equal(cur.deliveryOrigin, 'author_choice'); assert.equal(cur.deliveryBoundReceiver, firstIdentity.id)
      // 实际地址改变：暂停并递增代次
      const moved = await callApi('POST', '/model/config', { baseUrl: otherBase, model: 'synthetic-model-3', serviceName: '合成服务乙', protocol: 'auto', reasoningEffort: '' })
      assert.notEqual(moved.receiver.id, firstIdentity.id); assert.equal(dm.receiverGeneration(), gen0 + 1)
      cur = dm.getAttachment(att1.attachmentId); assert.equal(cur.deliveryMode, 'off'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedFrom, 'always'); assert.equal(cur.deliveryPausedReason, 'receiver_changed')
      // 换回原地址（无凭据指纹缺失不改变：原先是 loopback 无 Key）：代次继续递增，已暂停授权不恢复
      const back = await callApi('POST', '/model/config', { baseUrl: originalBase, model: 'synthetic-model-1', serviceName: '合成服务甲', protocol: 'auto', reasoningEffort: '' })
      assert.equal(back.receiver.id, firstIdentity.id, '换回地址接收方编号恢复相同'); assert.equal(dm.receiverGeneration(), gen0 + 2, '换回仍递增代次')
      cur = dm.getAttachment(att1.attachmentId); assert.equal(cur.deliveryMode, 'off', '换回甲不自动恢复'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedFrom, 'always')
      assert.deepEqual(dm.deliveryIdsForMessage(conv, wid, [att1.attachmentId], resolveDeliveryReceiver(model)), [], '换回后旧授权不进入待发')
      assert.equal(dm.listAttachments(conv, { workId: wid }).find((x: any) => x.attachmentId === att1.attachmentId).deliveryMode, 'off', '页面/API 看到暂停关闭')

      // 保存本机凭据后首次绑定、同 Key 重存不变、换 Key 暂停
      const att2 = await addText(rt, conv, wid, '真实模型-换钥暂停.txt', 'REAL_MODEL_ATT2_BODY_48。'); assert.equal(att2.deliveryMode, 'once'); assert.equal(att2.deliveryBoundReceiver, firstIdentity.id); assert.equal(dm.setDeliveryMode(att2.attachmentId, 'always').deliveryBoundReceiver, firstIdentity.id)
      const alpha = 'storyos-synthetic-placeholder-48-alpha'
      const keyed = await callApi('POST', '/model/key/input', { baseUrl: originalBase, model: 'synthetic-model-1', serviceName: '合成服务甲', apiKey: alpha })
      const alphaId = keyed.receiver.id; assert.notEqual(alphaId, firstIdentity.id, '同地址有无凭据归属不同'); assert.equal(keyed.receiver.credential, 'api-key'); assert.equal(model.status().keyStorage, 'local-encrypted')
      cur = dm.getAttachment(att2.attachmentId); assert.equal(cur.deliveryMode, 'off'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedReason, 'receiver_changed')
      const att3 = await addText(rt, conv, wid, '真实模型-同钥重存.txt', 'REAL_MODEL_ATT3_BODY_48。'); assert.equal(att3.deliveryMode, 'once'); assert.equal(att3.deliveryBoundReceiver, alphaId); assert.equal(dm.setDeliveryMode(att3.attachmentId, 'always').deliveryBoundReceiver, alphaId)
      const genAlpha = dm.receiverGeneration()
      const sameKey = await callApi('POST', '/model/key/input', { baseUrl: originalBase, model: 'synthetic-model-1', serviceName: '合成服务甲', apiKey: alpha })
      assert.equal(sameKey.receiver.id, alphaId, '同 Key 重新加密保存仍为同一凭据指纹/接收方'); assert.equal(dm.receiverGeneration(), genAlpha, '同钥重存不递增代次'); cur = dm.getAttachment(att3.attachmentId); assert.equal(cur.deliveryMode, 'always'); assert.equal(cur.deliveryOrigin, 'author_choice'); assert.equal(cur.deliveryBoundReceiver, alphaId)
      const beta = 'storyos-synthetic-placeholder-48-beta'
      const changedKey = await callApi('POST', '/model/key/input', { baseUrl: originalBase, model: 'synthetic-model-1', serviceName: '合成服务甲', apiKey: beta })
      const betaId = changedKey.receiver.id; assert.notEqual(betaId, alphaId, '换凭据归属改变接收方'); assert.equal(dm.receiverGeneration(), genAlpha + 1)
      cur = dm.getAttachment(att3.attachmentId); assert.equal(cur.deliveryMode, 'off'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedFrom, 'always'); assert.equal(cur.deliveryPausedReason, 'receiver_changed')
      // 移除凭据回 loopback 无 Key：仍不回当前暂停授权
      const removed = await callApi('POST', '/model/key/remove', {})
      assert.equal(removed.receiver.id, firstIdentity.id); assert.equal(removed.receiver.credential, 'none'); assert.equal(dm.receiverGeneration(), genAlpha + 2)
      assert.equal(dm.getAttachment(att3.attachmentId).deliveryMode, 'off'); assert.equal(dm.getAttachment(att2.attachmentId).deliveryMode, 'off')
      assert.equal(dm.deliveryIdsForMessage(conv, wid, [att2.attachmentId, att3.attachmentId], resolveDeliveryReceiver(model)).length, 0)

      // 清除配置 -> 无法确认接收方：暂停待发；此时新上传也不得默认发送；重新配置回原地址不恢复旧授权
      const att4 = await addText(rt, conv, wid, '真实模型-清除暂停.txt', 'REAL_MODEL_ATT4_BODY_48。'); assert.equal(att4.deliveryMode, 'once'); assert.equal(dm.setDeliveryMode(att4.attachmentId, 'always').deliveryBoundReceiver, firstIdentity.id)
      const genBeforeClear = dm.receiverGeneration()
      const cleared = await callApi('POST', '/model/clear', {})
      assert.equal(cleared.receiver.confirmed, false); assert.equal(cleared.receiver.id, null); assert.equal(model.deliveryReceiverIdentity().confirmed, false)
      assert.equal(dm.receiverGeneration(), genBeforeClear + 1, '无法确认也递增代次')
      cur = dm.getAttachment(att4.attachmentId); assert.equal(cur.deliveryMode, 'off'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedFrom, 'always'); assert.equal(cur.deliveryPausedReason, 'receiver_unconfirmed')
      const att5 = await addText(rt, conv, wid, '真实模型-无接收方新上传.txt', 'REAL_MODEL_ATT5_BODY_48。'); assert.equal(att5.deliveryMode, 'off', '接收方无法确认时新上传也不默认发送'); assert.equal(att5.deliveryOrigin, 'new_default_unconfirmed'); assert.equal(att5.deliveryPausedFrom, 'once'); assert.equal(att5.deliveryPausedReason, 'receiver_unconfirmed'); assert.equal(att5.deliveryBoundReceiver, null)
      const reconfigured = await callApi('POST', '/model/config', { baseUrl: originalBase, model: 'synthetic-model-1', serviceName: '合成服务甲', protocol: 'auto', reasoningEffort: '' })
      assert.equal(reconfigured.receiver.id, firstIdentity.id); assert.equal(dm.receiverGeneration(), genBeforeClear + 2, '重新配置回甲仍递增代次')
      cur = dm.getAttachment(att4.attachmentId); assert.equal(cur.deliveryMode, 'off'); assert.equal(cur.deliveryOrigin, 'recipient_paused'); assert.equal(cur.deliveryPausedFrom, 'always')
      assert.equal(dm.getAttachment(att5.attachmentId).deliveryMode, 'off', '清除期间新上传也不因重新配置而恢复'); assert.equal(dm.getAttachment(att5.attachmentId).deliveryOrigin, 'new_default_unconfirmed')
      const att6 = await addText(rt, conv, wid, '真实模型-重新配置后的新上传.txt', 'REAL_MODEL_ATT6_BODY_48。'); assert.equal(att6.deliveryMode, 'once'); assert.equal(att6.deliveryOrigin, 'new_default_bound'); assert.equal(att6.deliveryBoundReceiver, firstIdentity.id); assert.equal(att6.deliveryBoundGeneration, dm.receiverGeneration(), '新上传绑定当前代次')
    } finally { try { rt.cleanup() } catch {} }
  } finally { scrub(dir) }
})
