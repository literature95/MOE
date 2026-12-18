import { useEffect, useRef, type Dispatch, type SetStateAction, type RefObject } from 'react'
import { Check, Folder, Send, Globe, Square } from 'lucide-react'
import { MemoryRing } from './MemoryRing'
import { type AppConfig, getActiveModel } from '../../store'
import { formatModelName } from '../../utils/modelName'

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
  const permissionLabels: Record<AppConfig['permissionMode'], string> = {
    default: '逐条询问',
    auto: '自动放行',
    bypass: '全部放行',
    plan: '计划模式',
  }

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
              placeholder="输入消息，Enter 发送，Shift+Enter 换行"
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
              onClick={onOpenEnvironment}
              className="shrink-0 w-8 h-8 rounded-xl transition-all hover:opacity-70 flex items-center justify-center"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
              title="打开工作区文件"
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
            onClick={onOpenEnvironment}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5 max-w-[200px]"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            title={config.folderWorkspace || '选择工作空间'}
          >
            <Folder size={14} />
            <span className="truncate">
              {(() => {
                const ws = config.folderWorkspace || ''
                if (!ws) return '选择工作空间'
                // 文件路径: 取最后一段作为名称
                const parts = ws.split(/[\\/]/)
                return parts[parts.length - 1] || ws
              })()}
            </span>
          </button>
          <button
            onClick={onOpenSettings}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            title="点击打开权限设置"
          >
            <span>🔒</span>
            <span>{permissionLabels[config.permissionMode] || '逐条询问'}</span>
          </button>
        </div>

        {/* 模型选择 - 靠右 */}
        <div ref={modelPickerRef} className="relative shrink-0">
          <button
            onClick={() => setShowModelPicker(!showModelPicker)}
            className="px-2.5 py-1.5 rounded-xl text-xs font-medium transition-all flex items-center gap-1"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
          >
            <span className="max-w-[120px] truncate">
              {getActiveModel(config)
                ? formatModelName(getActiveModel(config)!.model)
                : '未选择'}
            </span>
            <span style={{ color: 'var(--text-tertiary)', fontSize: '8px' }}>▼</span>
          </button>
          {showModelPicker && (
            <div
              className="absolute bottom-full right-0 mb-2 w-64 rounded-2xl border shadow-xl overflow-hidden max-h-80 overflow-y-auto"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', zIndex: 50 }}
              onClick={(e) => e.stopPropagation()}
            >
              {config.models.length === 0 ? (
                <div className="px-3 py-2.5 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                  暂无模型
                </div>
              ) : (
                (() => {
                  const groups: Array<{
                    key: string
                    label: string
                    items: AppConfig['models']
                  }> = []
                  for (const m of config.models) {
                    const label = (m.label || m.provider || 'models').toLowerCase()
                    const groupKey = `${m.provider || m.label || ''}|${label}`
                    let group = groups.find((g) => g.key === groupKey)
                    if (!group) {
                      group = { key: groupKey, label, items: [] }
                      groups.push(group)
                    }
                    group.items.push(m)
                  }
                  return groups.map((g) => (
                    <div key={g.key}>
                      <div
                        className="px-3 pt-2 pb-1 text-[11px]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {g.label}
                      </div>
                      {g.items.map((m) => {
                        const isActive = config.activeModelId === m.id
                        return (
                          <button
                            key={m.id}
                            title={m.model}
                            onClick={() => {
                              setConfig({ activeModelId: m.id })
                              setShowModelPicker(false)
                            }}
                            className="w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-[var(--bg-secondary)]"
                            style={{ color: 'var(--text)' }}
                          >
                            <span
                              className={`flex-1 min-w-0 truncate ${isActive ? 'font-medium' : ''}`}
                            >
                              {formatModelName(m.model)}
                            </span>
                            {isActive && (
                              <Check size={14} className="shrink-0" style={{ color: 'var(--text)' }} />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  ))
                })()
              )}
              <div className="border-t" style={{ borderColor: 'var(--border)' }}>
                <button
                  onClick={() => {
                    setShowModelPicker(false)
                    onOpenSettings?.()
                  }}
                  className="w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors hover:bg-[var(--bg-secondary)]"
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
