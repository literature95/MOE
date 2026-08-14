import { useState } from 'react'
import { ModelTab } from './ModelTab'
import { RoleTab } from './RoleTab'
import { MemoryTab } from './MemoryTab'
import { SkillTab } from './SkillTab'
import { McpTab } from './McpTab'
import { PermissionTab } from './PermissionTab'
import { ContextTab } from './ContextTab'
import { type AppConfig } from '../../store'
import { type Skill } from '../../api'

export interface SettingsPanelProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  skills: Skill[]
  onClose: () => void
}

export function SettingsPanel({ config, setConfig, skills, onClose }: SettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<'model' | 'role' | 'memory' | 'skill' | 'mcp' | 'permission' | 'context'>(
    'model'
  )

  return (
    <div
      className="shrink-0 w-[300px] border-l overflow-y-auto transition-theme"
      style={{
        background: 'var(--bg)',
        borderColor: 'var(--border)',
      }}
    >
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
          {(['model', 'role', 'memory', 'permission', 'skill', 'mcp', 'context'] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${activeTab === tab ? 'text-white shadow-sm' : 'opacity-60'}`}
              style={{
                background: activeTab === tab ? 'var(--accent)' : 'transparent',
                color: activeTab === tab ? '#fff' : 'var(--text)',
              }}
            >
              {{ model: '模型', role: '角色', memory: '记忆', permission: '权限', skill: '技能', mcp: 'MCP', context: '上下文' }[tab]}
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
      </div>
    </div>
  )
}
