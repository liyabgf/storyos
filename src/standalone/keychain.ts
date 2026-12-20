import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

export interface ModelCredentialStore { readonly backend: string; available(): boolean; statusSync(): boolean; readSync(): string | null; promptSave(target: string): Promise<{ saved: boolean; code?: string; status?: number }>; deleteSync(): boolean }

/**
 * 独立应用的 macOS 钥匙串凭据桥。真实实现由原生 AppKit 安全输入助手写入/读取 Security.framework 的登录钥匙串；
 * 密钥不进入网页、应用配置、作品数据库、日志或备份。开发/测试可通过 STORYOS_R45_CREDENTIAL_HELPER 指向受控替身做协议测试；
 * 打包后的 .app 自带 Contents/Helpers/StoryOSCredentialHelper，普通用户无需环境变量或终端。
 */
export class KeychainCredentialStore implements ModelCredentialStore {
  readonly backend = 'macos-keychain'
  readonly helperPath: string
  constructor(opts: { helperPath?: string; env?: NodeJS.ProcessEnv } = {}) {
    const env = opts.env || process.env
    this.helperPath = resolve(opts.helperPath || env.STORYOS_R45_CREDENTIAL_HELPER || resolve(dirname(process.execPath), '..', '..', 'Helpers', 'StoryOSCredentialHelper'))
  }
  available(): boolean { try { accessSync(this.helperPath, constants.X_OK); return true } catch { return false } }
  private childEnv(): NodeJS.ProcessEnv { const env = process.env; return { HOME: env.HOME || homedir(), USER: env.USER || '', LOGNAME: env.LOGNAME || env.USER || '', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' } }
  statusSync(): boolean { if (!this.available()) return false; try { const r = spawnSync(this.helperPath, ['--status'], { env: this.childEnv(), encoding: 'utf8', timeout: 4000, maxBuffer: 16384 }); if (r.status !== 0) return false; const j = JSON.parse(String(r.stdout || '')); return j?.ok === true && j.code === 'present' } catch { return false } }
  readSync(): string | null { if (!this.available()) return null; try { const r = spawnSync(this.helperPath, ['--read'], { env: this.childEnv(), encoding: 'utf8', timeout: 6000, maxBuffer: 16384 }); if (r.status !== 0) return null; const key = String(r.stdout || '').trim(); return key || null } catch { return null } }
  deleteSync(): boolean { if (!this.available()) return false; try { const r = spawnSync(this.helperPath, ['--delete'], { env: this.childEnv(), encoding: 'utf8', timeout: 6000, maxBuffer: 16384 }); if (r.status !== 0) return false; const j = JSON.parse(String(r.stdout || '')); return j?.ok === true } catch { return false } }
  promptSave(target: string): Promise<{ saved: boolean; code?: string; status?: number }> {
    if (!this.available()) return Promise.resolve({ saved: false, code: 'CREDENTIAL_HELPER_UNAVAILABLE' })
    return new Promise(resolvePromise => {
      let stdout = '', stderr = '', settled = false; const done = (v: any) => { if (settled) return; settled = true; resolvePromise(v) }
      const child = spawn(this.helperPath, ['--prompt-save', '--target', String(target || '').slice(0, 160)], { env: this.childEnv(), stdio: ['ignore', 'pipe', 'pipe'] }); const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch {} done({ saved: false, code: 'CREDENTIAL_INPUT_TIMEOUT' }) }, 10 * 60 * 1000)
      child.stdout?.on('data', d => { if (stdout.length < 16384) stdout += String(d) }); child.stderr?.on('data', d => { if (stderr.length < 4096) stderr += String(d) })
      child.once('error', () => { clearTimeout(timer); done({ saved: false, code: 'CREDENTIAL_HELPER_LAUNCH_FAILED' }) })
      child.once('close', (code, signal) => { clearTimeout(timer); try { const j = JSON.parse(stdout.trim()); done({ saved: j?.ok === true && j.code === 'saved', code: j?.code || (code === 0 ? 'saved' : 'cancelled'), status: Number(j?.status) || 0 }) } catch { done({ saved: false, code: signal ? 'CREDENTIAL_INPUT_INTERRUPTED' : 'CREDENTIAL_HELPER_FAILED', status: code ?? -1 }) } })
    })
  }
}
