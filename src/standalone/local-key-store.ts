import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, lstatSync, writeFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export type SealedKey = { v: 1; iv: string; tag: string; data: string }

// Separate from the portable workspace. Protects a copied config, not a compromised user account.
export class LocalKeyStore {
  private file: string
  private scope: string
  constructor(dataDir: string, env: NodeJS.ProcessEnv) {
    const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
    const base = process.platform === 'win32' ? (env.LOCALAPPDATA || join(home, 'AppData', 'Local')) : join(home, '.local', 'share')
    const dir = join(base, 'StoryOS', 'keys')
    this.file = join(dir, 'local-v1')
    let scope = resolve(dataDir)
    try { scope = realpathSync(scope) } catch { /* A fresh directory may not exist yet. */ }
    this.scope = createHash('sha256').update(scope).digest('hex')
  }
  private master(create: boolean): Buffer {
    if (create) {
      const dir = dirname(this.file)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!lstatSync(dir).isDirectory()) throw Error('保护目录不可用')
      if (process.platform !== 'win32') chmodSync(dir, 0o700)
      try { writeFileSync(this.file, randomBytes(32), { mode: 0o600, flag: 'wx' }) }
      catch (e: any) { if (e.code !== 'EEXIST') throw e }
    }
    const st = lstatSync(this.file)
    if (!st.isFile() || st.size !== 32 || (process.platform !== 'win32' && (st.mode & 0o077))) throw Error('本机保护文件不可用')
    return readFileSync(this.file)
  }
  private aad(url: string) { return Buffer.from(JSON.stringify(['StoryOS', 1, this.scope, url])) }
  seal(key: string, url: string): SealedKey {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.master(true), iv)
    cipher.setAAD(this.aad(url))
    const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
    return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
  }
  open(blob: SealedKey, url: string): string {
    const iv = Buffer.from(blob.iv, 'base64'), tag = Buffer.from(blob.tag, 'base64')
    if (blob.v !== 1 || iv.length !== 12 || tag.length !== 16) throw Error('无法解密')
    const cipher = createDecipheriv('aes-256-gcm', this.master(false), iv)
    cipher.setAAD(this.aad(url))
    cipher.setAuthTag(tag)
    return Buffer.concat([cipher.update(Buffer.from(blob.data, 'base64')), cipher.final()]).toString('utf8')
  }
}

