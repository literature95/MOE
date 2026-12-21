import { useState, useRef, useEffect } from 'react'
import { ModelTab } from './ModelTab'
import { RoleTab } from './RoleTab'
import { MemoryTab } from './MemoryTab'
import { SkillTab } from './SkillTab'
import { McpTab } from './McpTab'
import { PermissionTab } from './PermissionTab'
import { ContextTab } from './ContextTab'
import { RoutingTab } from './RoutingTab'
import { OcrTab } from './OcrTab'
import { type AppConfig } from '../../store'
import { type Skill } from '../../api'

export interface SettingsPanelProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  skills: Skill[]
  onClose: () => void
}

export function SettingsPanel({ config, setConfig, skills, onClose }: SettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<
    'model' | 'role' | 'memory' | 'skill' | 'mcp' | 'permission' | 'context' | 'routing' | 'ocr'
  >('model')

  // 可拖拽宽度：左侧拖拽手柄自由调节面板宽度（不限制最大；仅保留极小下界防止面板拖消失）
  const PANEL_MIN_WIDTH = 40
  const [panelWidth, setPanelWidth] = useState(300)
  const resizingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)

  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    resizingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = panelWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onResizeMove)
    document.addEventListener('mouseup', onResizeEnd)
  }

  const onResizeMove = (e: MouseEvent) => {
    if (!resizingRef.current) return
    // 面板在右侧，向左拖增大宽度 → (startX - clientX)
    const delta = startXRef.current - e.clientX
    const next = Math.max(PANEL_MIN_WIDTH, startWidthRef.current + delta)
    setPanelWidth(next)
  }

  const onResizeEnd = () => {
    resizingRef.current = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.removeEventListener('mousemove', onResizeMove)
    document.removeEventListener('mouseup', onResizeEnd)
  }

  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', onResizeMove)
      document.removeEventListener('mouseup', onResizeEnd)
    }
  }, [])

  return (
    <div
      className="shrink-0 border-l relative flex flex-col overflow-hidden transition-theme"
      style={{
        width: panelWidth,
        background: 'var(--bg)',
        borderColor: 'var(--border)',
      }}
    >
      {/* 左侧拖拽手柄：拖动调节面板宽度 */}
      <div
        onMouseDown={onResizeStart}
        className="absolute left-0 top-0 bottom-0 z-30 cursor-col-resize group"
        style={{ width: '6px' }}
        title="拖动调节宽度"
      >
        <div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
          style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
        />
      </div>
      <div className="flex-1 min-w-0 overflow-y-auto">
        <div className="p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">设置</h2>
            <button
              onClick={onClose}
              className="p-1 rounded hover:opacity-60"
              style={{ color: 'var(--text-tertiary)' }}
            >
              ✕
            </button>
          </div>

          <div className="flex gap-1 rounded-xl p-1" style={{ background: 'var(--bg-secondary)' }}>
            {(
              [
                'model',
                'role',
                'memory',
                'permission',
                'skill',
                'mcp',
                'context',
                'routing',
                'ocr',
              ] as const
            ).map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${activeTab === tab ? 'text-white shadow-sm' : 'opacity-60'}`}
                style={{
                  background: activeTab === tab ? 'var(--accent)' : 'transparent',
                  color: activeTab === tab ? '#fff' : 'var(--text)',
                }}
              >
                {
                  {
                    model: '模型',
                    role: '角色',
                    memory: '记忆',
                    permission: '权限',
                    skill: '专家',
                    mcp: 'MCP',
                    context: '上下文',
                    routing: '路由',
                    ocr: 'OCR',
                  }[tab]
                }
              </button>
            ))}
          </div>

          {activeTab === 'model' && <ModelTab config={config} setConfig={setConfig} />}
          {activeTab === 'role' && <RoleTab config={config} setConfig={setConfig} />}
          {activeTab === 'memory' && <MemoryTab config={config} setConfig={setConfig} />}
          {activeTab === 'permission' && <PermissionTab config={config} setConfig={setConfig} />}
          {activeTab === 'skill' && (
            <SkillTab config={config} setConfig={setConfig} skills={skills} />
          )}
          {activeTab === 'mcp' && <McpTab />}
          {activeTab === 'context' && <ContextTab config={config} setConfig={setConfig} />}
          {activeTab === 'routing' && <RoutingTab config={config} setConfig={setConfig} />}
          {activeTab === 'ocr' && <OcrTab />}
        </div>
      </div>
    </div>
  )
}
