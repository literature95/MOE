import { useEffect, useState } from 'react'

export function WebPreview({ url }: { url: string }) {
  const [blocked, setBlocked] = useState(false)
  const [, setLoaded] = useState(false)

  useEffect(() => {
    // 每次 url 变化重置状态，并启动超时探测：
    // 被 X-Frame-Options / CSP 拦截的站点通常不会触发 onLoad，用超时判定为“无法预览”
    setBlocked(false)
    setLoaded(false)
    const timer = window.setTimeout(() => {
      setLoaded((done) => {
        if (!done) setBlocked(true)
        return done
      })
    }, 4000)
    return () => window.clearTimeout(timer)
  }, [url])

  const openExternal = () => {
    const ea = window.electronAPI
    if (ea?.openExternal) ea.openExternal(url)
    else window.open(url, '_blank', 'noopener,noreferrer')
  }

  if (blocked) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 px-3 text-center">
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          该网站禁止在预览窗口中嵌入
        </div>
        <button
          onClick={openExternal}
          className="px-3 py-1.5 rounded-lg text-[11px] text-white"
          style={{ background: 'var(--accent)' }}
        >
          在新标签打开
        </button>
      </div>
    )
  }

  return (
    <iframe
      src={url}
      title="workspace-web-preview"
      className="w-full h-full border-0"
      referrerPolicy="no-referrer"
      onLoad={() => setLoaded(true)}
      onError={() => setBlocked(true)}
    />
  )
}
