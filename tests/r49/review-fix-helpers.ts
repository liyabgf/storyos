import { createServer } from 'node:http'

export async function startApi(rt: any): Promise<{ api: (method: string, path: string, body?: any) => Promise<{ status: number; json: any }>; close: () => Promise<void> }> {
  const server = createServer((req, res) => rt.handler(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port
  const base = 'http://127.0.0.1:' + port + '/storyos/api'
  return {
    api: async (method: string, path: string, body?: any) => {
      const res = await fetch(base + path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      let json: any = null; try { json = await res.json() } catch { json = null }
      return { status: res.status, json }
    },
    close: () => new Promise<void>(resolve => { try { server.closeAllConnections?.() } catch {}; try { server.close(() => resolve()) } catch { resolve() } }),
  }
}
export async function waitForCandidateCalls(llm: any, expected: number, timeout = 8000): Promise<void> {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (llm.receiverLog.filter((x: any) => x.purpose === 'storyos_candidate_agent').length >= expected) return; await new Promise(r => setTimeout(r, 15)) }
  throw new Error('WAIT_TIMEOUT candidate calls ' + expected)
}
