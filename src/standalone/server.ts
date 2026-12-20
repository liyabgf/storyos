import http from 'node:http'
import { createHmac, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createStoryOSServices } from '../host/runtime.ts'
import { StandaloneModelClient } from './model-client.ts'

export const STORYOS_STANDALONE_VERSION = '0.49.0-local.1'
const LOCK_FILE = '.runtime-instance.json'
const SESSION_COOKIE = 'storyos_session'
const here = dirname(fileURLToPath(import.meta.url))
const assetDir = process.env.STORYOS_ASSET_DIR ? resolve(process.env.STORYOS_ASSET_DIR) : (existsSync(join(here, 'app.js')) ? here : resolve(here, '../../dist'))

export interface InstanceMeta { pid: number; port: number | null; instanceId: string; launchToken: string; dataDir: string; version: string; state: 'starting' | 'ready'; startedAt: string }

export function defaultStandaloneDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const r49 = (env.STORYOS_R49_DATA_DIR || '').trim()
  if (r49) return resolve(r49)
  const explicit = (env.STORYOS_R45_DATA_DIR || '').trim()
  if (explicit) return resolve(explicit)
  // R49：日常入口默认使用持久、可重开的本机作品目录；与旧 R48 试用目录/旧插件库分开，不会覆盖旧数据。
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'StoryOS R49')
  if (process.platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'StoryOS R49')
  return join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'storyos-r49')
}

function parseArgs(argv: string[]) {
  const out: any = { port: 0, open: true }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--no-open') out.open = false
    else if (a === '--data-dir' || a === '--port' || a === '--ready-file') { const v = argv[++i]; if (v === undefined) throw new Error(a + ' 缺少参数值'); out[a === '--data-dir' ? 'dataDir' : a === '--port' ? 'port' : 'readyFile'] = a === '--port' ? Number(v) : v }
    else if (a.startsWith('--data-dir=')) out.dataDir = a.slice('--data-dir='.length)
    else if (a.startsWith('--port=')) out.port = Number(a.slice('--port='.length))
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error('未知参数：' + a)
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('端口无效')
  return out
}

function usage(): string {
  return ['StoryOS R49 独立创作环境', '用法：storyos-server [--data-dir <数据目录>] [--port 0] [--no-open]', '不指定 --data-dir 时使用持久日用目录：', '  ' + defaultStandaloneDataDir(), '同一数据目录再次打开会复用正在运行的实例；需要全新空库时请另建隔离目录。'].join('\n')
}

function pidAlive(pid: number): boolean { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' } }
function lockPath(dataDir: string) { return join(dataDir, LOCK_FILE) }
function readMeta(dataDir: string): InstanceMeta | null { try { const m = JSON.parse(readFileSync(lockPath(dataDir), 'utf8')); return m && typeof m === 'object' ? m : null } catch { return null } }
function validMeta(m: any): m is InstanceMeta { return !!m && typeof m.pid === 'number' && typeof m.instanceId === 'string' && typeof m.launchToken === 'string' && /^[0-9a-f]{64}$/.test(m.launchToken) && (m.port === null || (Number.isInteger(m.port) && m.port > 0 && m.port <= 65535)) }
function writeMetaAtomic(dataDir: string, meta: InstanceMeta) { const dest = lockPath(dataDir), tmp = dest + '.' + process.pid + '.tmp'; writeFileSync(tmp, JSON.stringify(meta), { mode: 0o600 }); try { chmodSync(tmp, 0o600) } catch {} renameSync(tmp, dest) }
function sessionValue(launchToken: string): string { return createHmac('sha256', launchToken).update('storyos-r45-loopback-session').digest('hex') }
function parseCookie(header: string | undefined): Record<string, string> { const out: Record<string, string> = {}; if (!header) return out; for (const part of header.split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim() } return out }
function sameSecret(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }

function openUrl(url: string): void {
  let cmd = 'xdg-open', args = [url]
  if (process.platform === 'darwin') { cmd = '/usr/bin/open'; args = [url] }
  else if (process.platform === 'win32') { cmd = 'cmd'; args = ['/c', 'start', '', url] }
  try { const child = spawn(cmd, args, { detached: true, stdio: 'ignore' }); child.on('error', () => {}); child.unref() } catch {}
}

async function existingInstance(dataDir: string): Promise<{ meta: InstanceMeta | null; aliveButUnavailable: boolean }> {
  const deadline = Date.now() + 3500
  let last: InstanceMeta | null = null
  while (Date.now() < deadline) {
    const raw = readMeta(dataDir)
    if (!raw) return { meta: null, aliveButUnavailable: false }
    last = raw
    if (validMeta(raw) && pidAlive(raw.pid) && raw.port) {
      try {
        const res = await fetch('http://127.0.0.1:' + raw.port + '/storyos/api/health', { headers: { Cookie: SESSION_COOKIE + '=' + sessionValue(raw.launchToken) }, signal: AbortSignal.timeout(700) })
        const json: any = await res.json().catch(() => null)
        if (res.ok && json?.ok === true && json.data?.instanceId === raw.instanceId && json.data?.pid === raw.pid) return { meta: raw, aliveButUnavailable: false }
      } catch {}
      await new Promise(r => setTimeout(r, 100)); continue
    }
    if (!pidAlive(raw.pid)) return { meta: null, aliveButUnavailable: false }
    await new Promise(r => setTimeout(r, 100))
  }
  return { meta: null, aliveButUnavailable: !!last && pidAlive(last.pid) }
}

async function main() {
  let args: any
  try { args = parseArgs(process.argv.slice(2)) } catch (e: any) { console.error('[StoryOS] ' + e.message); process.exitCode = 2; return }
  if (args.help) { console.log(usage()); return }
  const dataDir = resolve(args.dataDir || defaultStandaloneDataDir())
  try { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); if (!statSync(dataDir).isDirectory()) throw new Error('数据位置不是目录') } catch (e: any) { console.error('[StoryOS] 无法创建或打开数据目录：' + String(e?.message || e)); process.exitCode = 1; return }
  const lock = lockPath(dataDir)
  let meta: InstanceMeta | null = null
  for (let attempt = 0; attempt < 4 && !meta; attempt++) {
    const existing = await existingInstance(dataDir)
    if (existing.meta) {
      const url = 'http://127.0.0.1:' + existing.meta.port + '/#' + existing.meta.launchToken
      console.log('[StoryOS] 已有同一作品实例在运行，打开现有实例 pid=' + existing.meta.pid + ' port=' + existing.meta.port)
      if (args.open) openUrl(url)
      return
    }
    if (existing.aliveButUnavailable) { console.error('[StoryOS] 检测到仍有 StoryOS 实例进程占用此数据目录但暂未响应；为保护作品，本次不启动第二个写入进程。稍后重试，或在确认该进程已退出后删除数据目录中的实例锁文件。'); process.exitCode = 3; return }
    if (existsSync(lock)) { try { const stale = readMeta(dataDir); if (stale && !pidAlive(stale.pid)) unlinkSync(lock); else if (!stale) unlinkSync(lock); else continue } catch {} }
    const candidate: InstanceMeta = { pid: process.pid, port: null, instanceId: randomUUID(), launchToken: randomBytes(32).toString('hex'), dataDir, version: STORYOS_STANDALONE_VERSION, state: 'starting', startedAt: new Date().toISOString() }
    try { writeFileSync(lock, JSON.stringify(candidate), { mode: 0o600, flag: 'wx' }); meta = candidate } catch (e: any) { if (e?.code !== 'EEXIST') throw e; await new Promise(r => setTimeout(r, 80)) }
  }
  if (!meta) { console.error('[StoryOS] 无法取得当前数据目录的唯一实例锁，请稍后重试。'); process.exitCode = 3; return }
  let runtime: ReturnType<typeof createStoryOSServices> | null = null
  let server: http.Server | null = null
  let stopping = false
  let activeApi = 0
  let requestShutdown: () => void = () => {}
  const removeOwnLock = () => { try { const cur = readMeta(dataDir); if (cur?.instanceId === meta!.instanceId) unlinkSync(lock) } catch {} }
  try {
    let appJs: string | null = null
    try { appJs = readFileSync(join(assetDir, 'app.js'), 'utf8') } catch { throw new Error('缺少独立界面资源 app.js；请使用 npm run build 生成的完整应用包') }
    const indexHtml = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StoryOS</title></head><body><noscript>StoryOS 需要启用 JavaScript 才能显示书桌。</noscript><div id="storyos-app"></div><script src="/storyos-assets/app.js" defer></script></body></html>\n'
    const baseHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cross-Origin-Opener-Policy': 'same-origin' }
    let port = 0
    const expectedOrigin = () => 'http://127.0.0.1:' + port
    const reject = (res: http.ServerResponse, status: number, code: string, message: string) => { if (res.headersSent) return; res.writeHead(status, { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: { code, message } })) }
    const readSmallJson = async (req: http.IncomingMessage, max = 4096): Promise<any> => { const chunks: Buffer[] = []; let size = 0; for await (const c of req) { const b = Buffer.isBuffer(c) ? c : Buffer.from(c); size += b.length; if (size > max) throw Object.assign(new Error('请求体过大'), { status: 413 }); chunks.push(b) } if (!size) return {}; try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }) } }
    const trustedSource = (req: http.IncomingMessage): boolean => {
      const origin = req.headers.origin
      if (origin && origin !== expectedOrigin()) return false
      const site = req.headers['sec-fetch-site']
      if (site && site !== 'same-origin' && site !== 'none') return false
      return true
    }
    const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      for (const [k, v] of Object.entries(baseHeaders)) res.setHeader(k, v as string)
      if (stopping) return reject(res, 503, 'STOPPING', 'StoryOS 正在保存并退出')
      const host = req.headers.host
      if (host !== '127.0.0.1:' + port) return reject(res, 403, 'FORBIDDEN_HOST', '只接受本机 StoryOS 地址')
      let url: URL; try { url = new URL(req.url || '/', expectedOrigin()) } catch { return reject(res, 400, 'BAD_REQUEST', '请求地址无效') }
      const method = req.method || 'GET'; const path = url.pathname
      if (method !== 'GET' && method !== 'HEAD' && !trustedSource(req)) return reject(res, 403, 'FORBIDDEN_ORIGIN', '不接受来自其他页面或来源的请求')
      if ((method === 'GET' || method === 'HEAD') && (path === '/' || path === '/index.html')) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"); res.statusCode = 200; res.end(method === 'HEAD' ? undefined : indexHtml); return }
      if ((method === 'GET' || method === 'HEAD') && path === '/storyos-assets/app.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache'); res.statusCode = 200; res.end(method === 'HEAD' ? undefined : appJs); return }
      if (method === 'GET' && path === '/favicon.ico') { res.statusCode = 204; res.end(); return }
      if (method === 'POST' && path === '/storyos/auth/session') { if (!trustedSource(req)) return reject(res, 403, 'FORBIDDEN_ORIGIN', '不接受来自其他页面或来源的请求'); try { const body = await readSmallJson(req); if (typeof body?.token === 'string' && sameSecret(body.token, meta!.launchToken)) { res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + sessionValue(meta!.launchToken) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400'); res.statusCode = 200; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ ok: true, data: { authenticated: true, version: STORYOS_STANDALONE_VERSION } })); return } } catch (e: any) { return reject(res, e?.status || 400, 'BAD_REQUEST', String(e?.message || '请求无效')) } return reject(res, 401, 'INVALID_LAUNCH_TOKEN', '启动凭据无效或已过期，请从 StoryOS 应用重新打开') }
      if (path === '/storyos/api' || path.startsWith('/storyos/api/')) {
        if (!trustedSource(req)) return reject(res, 403, 'FORBIDDEN_ORIGIN', '不接受来自其他页面或来源的请求')
        const cookie = parseCookie(req.headers.cookie)[SESSION_COOKIE] || ''
        if (!cookie || !sameSecret(cookie, sessionValue(meta!.launchToken))) return reject(res, 401, 'UNAUTHENTICATED', '本机会话已失效，请从 StoryOS 应用重新打开')
        if (stopping) return reject(res, 503, 'STOPPING', 'StoryOS 正在保存并退出')
        if (method === 'POST' && path === '/storyos/api/app/shutdown') { res.statusCode = 200; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ ok: true, data: { stopping: true, saved: true } })); setImmediate(() => requestShutdown()); return }
        activeApi++; let counted = true; const release = () => { if (counted) { counted = false; activeApi = Math.max(0, activeApi - 1) } }; res.once('finish', release); res.once('close', release)
        await runtime!.api.handle(req, res); return
      }
      return reject(res, 404, 'NOT_FOUND', '页面不存在')
    }
    server = http.createServer((req, res) => { void handler(req, res).catch((e: any) => { try { if (!res.headersSent) reject(res, 500, 'INTERNAL', String(e?.message || e).slice(0, 500)); else res.destroy() } catch {} }) })
    await new Promise<void>((resolveListen, rejectListen) => { server!.once('error', rejectListen); server!.listen({ host: '127.0.0.1', port: args.port, exclusive: true }, () => { server!.off('error', rejectListen); resolveListen() }) })
    const addr = server.address(); if (!addr || typeof addr === 'string') throw new Error('未能取得本机监听端口'); port = addr.port
    // 先确保独立端口确由本进程独占监听，再打开作品库；被别的程序占用时不会创建半套数据或接错实例。
    const model = new StandaloneModelClient({ dataDir })
    runtime = createStoryOSServices({ dataDir, version: STORYOS_STANDALONE_VERSION, llm: model, config: { instanceId: meta.instanceId, pid: process.pid, standalone: true, dataDir, r45Standalone: true, r45Compute: true } })
    meta = { ...meta, port, state: 'ready' }; writeMetaAtomic(dataDir, meta)
    const launchUrl = expectedOrigin() + '/#' + meta.launchToken
    const readyInfo = { event: 'storyos-standalone-ready', instanceId: meta.instanceId, pid: process.pid, port, version: STORYOS_STANDALONE_VERSION, dataDir, url: expectedOrigin() }
    if (args.readyFile) { try { writeFileSync(resolve(args.readyFile), JSON.stringify(readyInfo, null, 2), { mode: 0o600 }) } catch {} }
    console.log('[StoryOS] 独立版已就绪 ' + expectedOrigin() + ' pid=' + process.pid + ' 数据目录=' + dataDir)
    console.log(JSON.stringify(readyInfo))
    if (args.open) openUrl(launchUrl)
    const shutdown = (reason: string) => {
      if (stopping) return; stopping = true; try { console.log('[StoryOS] 正在保存断点并退出（' + reason + '）') } catch {}
      const finalize = () => { try { runtime?.cleanup() } catch {}; try { server?.close() } catch {}; try { server?.closeAllConnections?.() } catch {}; removeOwnLock(); setTimeout(() => process.exit(0), 30) }
      // 不打断已经到达的本地保存、草稿或断点请求；先拒绝新调用，再在有限时间内等在途请求落库后清理。
      if (activeApi > 0) { const startedDrain = Date.now(); const timer = setInterval(() => { if (activeApi === 0 || Date.now() - startedDrain >= 2000) { clearInterval(timer); finalize() } }, 15) } else finalize()
    }
    requestShutdown = () => shutdown('作者明确退出')
    process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT')); process.on('SIGHUP', () => shutdown('SIGHUP'))
    process.on('exit', () => { try { runtime?.cleanup() } catch {}; removeOwnLock() })
  } catch (e: any) {
    try { runtime?.cleanup() } catch {}
    try { server?.close() } catch {}
    removeOwnLock()
    console.error('[StoryOS] 无法启动独立版：' + String(e?.message || e).slice(0, 700))
    process.exitCode = 1
  }
}

void main()
