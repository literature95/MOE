import { useEffect, useRef, type Dispatch, type SetStateAction, type RefObject } from 'react'
import { Folder, Send, Globe, Square } from 'lucide-react'
import { MemoryRing } from './MemoryRing'
import { type AppConfig, getActiveModel } from '../../store'

export interface InputAreaProps {
  inputText: string
  setInputText: Dispatch<SetStateAction<string>>
  handleSend: () => void
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  streaming: boolean
  inputRef: RefObject<HTMLTextAreaElement>
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  showModelPicker: boolean
  setShowModelPicker: Dispatch<SetStateAction<boolean>>
  onOpenEnvironment: () => void
  onOpenSettings: () => void
  onStop: () => void
  webviewActive: boolean
  onToggleWebview: () => void
}

export function InputArea({
  inputText,
  setInputText,
  handleSend,
  handleKeyDown,
  streaming,
  inputRef,
  config,
  setConfig,
  showModelPicker,
  setShowModelPicker,
  onOpenEnvironment,
  onOpenSettings,
  onStop,
  webviewActive,
  onToggleWebview,
}: InputAreaProps) {
  const modelPickerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!showModelPicker) return
    const handleClickOutside = (e: MouseEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) {
        setShowModelPicker(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showModelPicker, setShowModelPicker])

  return (
    <div>
      {/* 主容器 */}
      <div
        className="rounded-2xl shadow-sm transition-all overflow-hidden"
        style={{ background: 'var(--card-bg)' }}
      >
        {/* 输入框区域和工具栏 - 有边框 */}
        <div className="rounded-2xl border" style={{ borderColor: 'var(--border)' }}>
          {/* 输入框区域 */}
          <div className="px-4 pt-3 pb-1">
            <textarea
              ref={inputRef}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={2}
              placeholder="今天帮你做些什么？ @ 引用对话文件，/ 调用技能与指令"
              className="w-full text-sm bg-transparent resize-none text-left leading-relaxed focus:outline-none focus:ring-0 focus:border-transparent"
              style={{
                color: 'var(--text)',
                minHeight: '60px',
                outline: 'none',
                boxShadow: 'none',
                border: 'none',
              }}
            />
          </div>

          {/* 工具栏 */}
          <div className="flex items-center justify-between px-3 py-2">
            {/* 添加按钮 */}
            <button
              onClick={() => {}}
              className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-70 flex items-center justify-center"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <span className="text-lg font-medium">+</span>
            </button>

            <div className="flex items-center gap-2">
              {/* 联网按钮:点击切换,激活时背景变紫蓝 rgb(99,102,241) */}
              <button
                onClick={onToggleWebview}
                className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-70 flex items-center justify-center"
                style={{
                  background: webviewActive ? 'rgb(99, 102, 241)' : 'var(--bg-secondary)',
                  color: webviewActive ? '#fff' : 'var(--text-tertiary)',
                }}
                title={webviewActive ? '联网已开启(点击关闭)' : '联网已关闭(点击开启)'}
              >
                <Globe size={16} />
              </button>

              {/* 记忆环 */}
              {config.memoryMode !== 'off' && <MemoryRing sessionId={config.sessionId} />}

              {/* 发送 / 停止按钮 */}
              {streaming ? (
                <button
                  onClick={onStop}
                  className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-80 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                  title="停止生成"
                >
                  <Square size={14} fill="#fff" />
                </button>
              ) : (
                <button
                  onClick={handleSend}
                  disabled={!inputText.trim()}
                  className="shrink-0 w-8 h-8 rounded-xl transition-all disabled:opacity-30 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                >
                  <Send size={16} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 底部工具栏 - 在主容器外 */}
      <div className="flex items-center justify-between px-3 py-2 mt-2">
        <div className="flex items-center gap-2">
          <button
            onClick={() => {
              // 在文件夹 / 网页工作空间之间切换
              const ws = config.workspace || ''
              const isWeb = ws.startsWith('http://') || ws.startsWith('https://')
              if (isWeb && config.folderWorkspace) {
                setConfig({ workspace: config.folderWorkspace })
              } else if (!isWeb && config.webWorkspace) {
                setConfig({ workspace: config.webWorkspace })
              } else {
                // 只有一个或没有,打开环境面板设置
                onOpenEnvironment()
              }
            }}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5 max-w-[200px]"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            title={config.workspace || '选择工作空间'}
          >
            {(config.workspace || '').startsWith('http') ? (
              <Globe size={14} />
            ) : (
              <Folder size={14} />
            )}
            <span className="truncate">
              {(() => {
                const ws = config.workspace || config.folderWorkspace || config.webWorkspace || ''
                if (!ws) return '选择工作空间'
                // URL: 提取域名
                if (ws.startsWith('http://') || ws.startsWith('https://')) {
                  try {
                    return new URL(ws).hostname
                  } catch {
                    return ws
                  }
                }
                // 文件路径: 取最后一段作为名称
                const parts = ws.split(/[\\/]/)
                return parts[parts.length - 1] || ws
              })()}
            </span>
          </button>
          <button
            onClick={() => {}}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
          >
            <span>🔒</span>
            <span>默认权限</span>
          </button>
        </div>

        {/* 模型选择 - 靠右 */}
        <div ref={modelPickerRef} className="relative shrink-0">
          <button
            onClick={() => setShowModelPicker(!showModelPicker)}
            className="px-2.5 py-1.5 rounded-xl text-xs font-medium transition-all flex items-center gap-1"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
          >
            <span className="max-w-[80px] truncate">
              {getActiveModel(config)?.model ?? '未选择'}
            </span>
            <span style={{ color: 'var(--text-tertiary)', fontSize: '8px' }}>▼</span>
          </button>
          {showModelPicker && (
            <div
              className="absolute bottom-full right-0 mb-2 w-64 rounded-2xl border shadow-xl overflow-hidden max-h-80 overflow-y-auto"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', zIndex: 50 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-3 py-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <span className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  选择模型
                </span>
              </div>
              {config.models.map((m) => {
                const isActive = config.activeModelId === m.id
                const categoryLabel =
                  (
                    {
                      official: '官方',
                      cn_official: '国内',
                      aggregator: '聚合',
                      third_party: '第三方',
                      local: '本地',
                    } as Record<string, string>
                  )[m.category ?? ''] || ''
                return (
                  <button
                    key={m.id}
                    onClick={() => {
                      setConfig({ activeModelId: m.id })
                      setShowModelPicker(false)
                    }}
                    className={`w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors ${
                      isActive ? '' : 'hover:bg-opacity-50'
                    }`}
                    style={{
                      background: isActive ? 'var(--accent)' : 'transparent',
                      color: isActive ? '#fff' : 'var(--text)',
                    }}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium truncate">{m.model}</span>
                        {categoryLabel && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded"
                            style={{
                              background: isActive
                                ? 'rgba(255,255,255,0.2)'
                                : 'var(--bg-secondary)',
                              color: isActive ? '#fff' : 'var(--text-tertiary)',
                            }}
                          >
                            {categoryLabel}
                          </span>
                        )}
                      </div>
                      <div
                        className={`text-[10px] mt-0.5 truncate ${isActive ? 'opacity-80' : 'opacity-60'}`}
                      >
                        {m.label || m.provider}
                      </div>
                    </div>
                    {isActive && <span className="shrink-0 text-sm">✓</span>}
                  </button>
                )
              })}
              <div className="border-t" style={{ borderColor: 'var(--border)' }}>
                <button
                  onClick={() => {
                    setShowModelPicker(false)
                    onOpenSettings?.()
                  }}
                  className="w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors hover:bg-opacity-50"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <span>⚙️</span>
                  <span>配置自定义模型</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
