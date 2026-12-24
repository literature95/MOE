import { useState, useEffect } from 'react'
import { MemoryTab } from './MemoryTab'
import { McpTab } from './McpTab'
import { PermissionTab } from './PermissionTab'
import { ContextTab } from './ContextTab'
import { RoutingTab } from './RoutingTab'
import { OcrTab } from './OcrTab'
import { type AppConfig } from '../../store'

export type SettingsTabKey = 'memory' | 'permission' | 'mcp' | 'context' | 'routing' | 'ocr'

const SETTINGS_TABS: Array<{ key: SettingsTabKey; label: string }> = [
  { key: 'memory', label: '记忆' },
  { key: 'permission', label: '权限' },
  { key: 'mcp', label: 'MCP' },
  { key: 'context', label: '上下文' },
  { key: 'routing', label: '路由' },
  { key: 'ocr', label: 'OCR' },
]

export interface SettingsPanelProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  /** 从顶部主 tab 直接进入某项设置时指定 */
  activeTab?: SettingsTabKey
  /** 是否显示子 tab 栏（独立入口页隐藏） */
  showTabs?: boolean
}

export function SettingsPanel({
  config,
  setConfig,
  activeTab,
  showTabs = true,
}: SettingsPanelProps) {
  const [tab, setTab] = useState<SettingsTabKey>(activeTab || 'memory')
  useEffect(() => {
    if (activeTab) setTab(activeTab)
  }, [activeTab])

  return (
    <div
      className="flex-1 min-w-0 flex flex-col overflow-hidden transition-theme"
      style={{ background: 'var(--bg)' }}
    >
      <div className="flex-1 min-w-0 overflow-y-auto">
        <div className="p-4 space-y-4">
          {showTabs && (
            <div className="flex gap-1 rounded-xl p-1" style={{ background: 'var(--bg-secondary)' }}>
              {SETTINGS_TABS.map((t) => (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${tab === t.key ? 'shadow-sm' : 'opacity-60'}`}
                  style={{
                    background: tab === t.key ? 'var(--accent)' : 'transparent',
                    color: tab === t.key ? '#fff' : 'var(--text)',
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
          )}

          {tab === 'memory' && <MemoryTab config={config} setConfig={setConfig} />}
          {tab === 'permission' && <PermissionTab config={config} setConfig={setConfig} />}
          {tab === 'mcp' && <McpTab />}
          {tab === 'context' && <ContextTab config={config} setConfig={setConfig} />}
          {tab === 'routing' && <RoutingTab config={config} setConfig={setConfig} />}
          {tab === 'ocr' && <OcrTab />}
        </div>
      </div>
    </div>
  )
}
