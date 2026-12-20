import http from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeRuntime } from './helpers.ts'

/** R49 复核补充：受控的隔离计算运行时与恢复/API 测试共用小工具；只读真实文件与受控本机服务。 */
export const COMPUTE_NODE = resolve(import.meta.dirname, '../../.runtime/r45-node/node-v24.22.3-darwin-arm64/bin/node')

export function sha256File(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex') }

export function treeHash(dir: string): string {
  const h = createHash('sha256')
  const walk = (d: string, rel = '') => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name); const r = rel ? rel + '/' + name : name
      if (statSync(p).isDirectory()) walk(p, r)
      else h.update(r + ':').update(readFileSync(p)).update('\n')
    }
  }
  walk(dir)
  return h.digest('hex')
}

/** 仅为本用例把受控 r45 Node 运行时路径交给 SandboxComputeService；用完立即还原宿主环境，避免污染其他测试。 */
export function makeIsolatedRuntime(dir: string, llm: any, config: any = {}, version = 'r49-review-isolation') {
  const prev = process.env.STORYOS_R45_COMPUTE_NODE
  process.env.STORYOS_R45_COMPUTE_NODE = existsSync(COMPUTE_NODE) ? COMPUTE_NODE : process.execPath
  try { return makeRuntime(dir, llm, { r45Standalone: false, r45Compute: true, ...config }, version) }
  finally { if (prev === undefined) delete process.env.STORYOS_R45_COMPUTE_NODE; else process.env.STORYOS_R45_COMPUTE_NODE = prev }
}

export interface LocalApiClient {
  get(path: string): Promise<{ status: number; json: any; text: string }>
  post(path: string, body?: any): Promise<{ status: number; json: any; text: string }>
  raw(method: string, path: string, body?: any): Promise<{ status: number; json: any; text: string }>
}

/** 真实本机 HTTP 入口：使用运行时同一个 StoryAPI handler，校验路由输入、状态码与错误码，不绕过 API 层。 */
export async function withLocalApi<T>(rt: any, fn: (client: LocalApiClient) => Promise<T>): Promise<T> {
  const server = http.createServer((req, res) => { void rt.handler(req, res) })
  await new Promise<void>((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', () => resolveListen()) })
  const port = (server.address() as any).port
  const raw = async (method: string, path: string, body?: any) => {
    const res = await fetch('http://127.0.0.1:' + port + '/storyos/api' + path, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined })
    const text = await res.text(); let json: any = null; try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }
  const client: LocalApiClient = { raw, get: p => raw('GET', p), post: (p, b) => raw('POST', p, b) }
  try { return await fn(client) } finally { await new Promise<void>(r => { server.closeAllConnections?.(); server.close(() => r()) }) }
}
