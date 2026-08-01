import { useState } from 'react'
import { ModelTab } from './ModelTab'
import { RoleTab } from './RoleTab'
import { MemoryTab } from './MemoryTab'
import { SkillTab } from './SkillTab'
import { type AppConfig } from '../../store'
import { type Skill } from '../../api'

export interface SettingsPanelProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  skills: Skill[]
  onClose: () => void
}

export function SettingsPanel({ config, setConfig, skills, onClose }: SettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<'model' | 'role' | 'memory' | 'skill'>('model')

  return (
    <div className="fixed inset-0 z-50" onClick={onClose}>
      <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" />
      <div
        className="absolute right-0 top-0 bottom-0 w-[300px] border-l shadow-xl transition-theme overflow-y-auto"
        style={{
          background: 'var(--bg)',
          borderColor: 'var(--border)',
          animation: 'slideInRight 0.2s ease-out',
        }}
        onClick={(e) => e.stopPropagation()}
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
            {(['model', 'role', 'memory', 'skill'] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${activeTab === tab ? 'text-white shadow-sm' : 'opacity-60'}`}
                style={{
                  background: activeTab === tab ? 'var(--accent)' : 'transparent',
                  color: activeTab === tab ? '#fff' : 'var(--text)',
                }}
              >
                {{ model: '模型', role: '角色', memory: '记忆', skill: '技能' }[tab]}
              </button>
            ))}
          </div>

          {activeTab === 'model' && <ModelTab config={config} setConfig={setConfig} />}
          {activeTab === 'role' && <RoleTab config={config} setConfig={setConfig} />}
          {activeTab === 'memory' && <MemoryTab config={config} setConfig={setConfig} />}
          {activeTab === 'skill' && (
            <SkillTab config={config} setConfig={setConfig} skills={skills} />
          )}
        </div>
      </div>
    </div>
  )
}
