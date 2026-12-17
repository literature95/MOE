import { useEffect, useState } from 'react'
import { useStore, flushRemoteSave } from './store'
import { checkHealth } from './api'
import { bootstrapRoles } from './roles'
import ChatPage from './pages/ChatPage'
import SetupWizard from './components/setup/SetupWizard'

export default function App() {
  const { dark, backendReady, setBackendReady, config, setConfig, bootstrapped, bootstrapConfig } =
    useStore()
  // 每次启动都弹首向导，用户点「完成」后关闭（恢复重构前行为）
  const [showSetup, setShowSetup] = useState(true)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      while (!cancelled) {
        const ok = await checkHealth()
        if (ok) {
          setBackendReady(true)
          return
        }
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    poll()
    return () => {
      cancelled = true
    }
  }, [setBackendReady])

  // 后端就绪后从磁盘拉取持久化配置（origin 无关）
  useEffect(() => {
    if (backendReady && !bootstrapped) {
      bootstrapConfig()
      // 启动时同步后端角色到 localStorage，避免「只选内置角色从不打开设置」时自定义角色不迁移后端
      bootstrapRoles().catch(() => {})
    }
  }, [backendReady, bootstrapped, bootstrapConfig])

  // 页面隐藏/关闭时强制 flush 防抖队列里的待写，避免 setConfig 后 600ms 内关页面丢写
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushRemoteSave()
    }
    const onPageHide = () => flushRemoteSave()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  return (
    <div className="h-full w-full flex flex-col" style={{ background: 'var(--bg)' }}>
      <div className="flex-1 min-h-0 overflow-hidden">
        <ChatPage />
      </div>
      {showSetup && (
        <SetupWizard config={config} setConfig={setConfig} onDone={() => setShowSetup(false)} />
      )}
      {!showSetup && !backendReady && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: 'var(--bg)' }}
        >
          <div className="text-center space-y-3">
            <div
              className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin mx-auto"
              style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
            />
            <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
              后端连接中...
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
