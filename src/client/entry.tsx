import brandIcon from '../../icon.svg'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { Root } from './plugin.tsx'

// R45 独立客户端入口：直接挂载 StoryOS 自己的 React 根组件，不读取宿主模块加载器或任何全局 React。
async function exchangeLaunchToken(): Promise<string | null> {
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : ''
  if (!raw) return null
  try {
    const res = await fetch('/storyos/auth/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: raw }) })
    // 启动凭据只在内存和本次 POST 里使用；无论成败都从地址栏移除，不留在历史记录、日志或导出中。
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
    if (!res.ok) return '本次启动凭据无效或已过期。请从 StoryOS 应用重新打开；已保存的作品不会被改动。'
    return null
  } catch { window.history.replaceState(null, '', window.location.pathname + window.location.search); return '无法连接 StoryOS 本地服务，请确认应用仍在运行后重新打开。' }
}
async function main() {
  const failure = await exchangeLaunchToken()
  const host = document.getElementById('storyos-app') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'storyos-app' }))
  if (failure) { const box = document.createElement('div'); box.setAttribute('role', 'alert'); box.style.cssText = 'max-width:560px;margin:80px auto;padding:24px;font:16px/1.7 system-ui;border:1px solid #d8c7a3;border-radius:12px;background:#fffaf0;color:#3c2d1a'; box.textContent = 'StoryOS 暂时未能打开：' + failure; host.appendChild(box); return }
  // 独立页面由 StoryOS 自管全视口，不继承宿主的容器高度/字体；否则弹层可能按整本稿件的页面高度居中而超出当前窗口。
  if (!document.getElementById('storyos-standalone-base')) { const base = document.createElement('style'); base.id = 'storyos-standalone-base'; base.textContent = 'html,body{height:100%;margin:0;overflow:hidden;background:#eef1f5;color:#0f1115}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}#storyos-app{height:100%;width:100%;overflow:hidden}'; document.head.appendChild(base) }
  createRoot(host).render(React.createElement(Root, { standalone: true }))
}
void main()

const tabIcon = document.createElement('link')
tabIcon.rel = 'icon'
tabIcon.type = 'image/svg+xml'
tabIcon.href = brandIcon
document.head.appendChild(tabIcon)
