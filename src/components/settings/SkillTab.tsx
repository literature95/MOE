import { useState } from 'react'
import { type AppConfig } from '../../store'
import { type Skill } from '../../api'

export interface SkillTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  skills: Skill[]
}

export function SkillTab({ config, setConfig, skills }: SkillTabProps) {
  const [query, setQuery] = useState('')

  const visibleSkills = skills.filter((s) => {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return [s.name, s.description, ...(s.triggers || []), ...(s.tools || [])]
      .join(' ')
      .toLowerCase()
      .includes(q)
  })

  return (
    <div className="space-y-3">
      <div>
        <div className="flex items-center justify-between mb-2">
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
            可用能力
          </div>
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            {config.activeSkills.length} / {skills.length} 已启用
          </div>
        </div>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索技能、触发词、工具..."
          className="w-full px-2.5 py-1.5 rounded-lg border text-xs mb-2"
          style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
        />
        {visibleSkills.length === 0 ? (
          <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
            暂无匹配能力
          </div>
        ) : (
          visibleSkills.map((s) => {
            const active = config.activeSkills.includes(s.name)
            return (
              <button
                key={s.name}
                onClick={() => {
                  const updated = active
                    ? config.activeSkills.filter((n: string) => n !== s.name)
                    : [...config.activeSkills, s.name]
                  setConfig({ activeSkills: updated })
                }}
                className={`w-full text-left px-3 py-2.5 rounded-xl text-sm mb-1 transition-all ${active ? '' : 'opacity-70 hover:opacity-100'}`}
                style={{
                  background: active ? 'var(--accent)' : 'var(--card-bg)',
                  color: active ? '#fff' : 'var(--text)',
                  border: active ? 'none' : '1px solid var(--border)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span>{active ? '●' : '○'}</span>
                    <span className="font-medium">{s.name}</span>
                  </div>
                  <span
                    className="text-[10px] px-1.5 py-0.5 rounded-full"
                    style={{
                      background: active ? 'rgba(255,255,255,0.16)' : 'var(--bg-secondary)',
                    }}
                  >
                    {active ? '已启用' : '可启用'}
                  </span>
                </div>
                <div className="text-xs mt-0.5 ml-5 opacity-80">{s.description}</div>
                {s.tools && s.tools.length > 0 && (
                  <div className="flex gap-1 mt-1 ml-5 flex-wrap">
                    {s.tools.map((t: string) => (
                      <span
                        key={t}
                        className="text-[10px] px-1 rounded"
                        style={{
                          background: active ? 'rgba(255,255,255,0.14)' : 'var(--bg-secondary)',
                        }}
                      >
                        🔧 {t}
                      </span>
                    ))}
                  </div>
                )}
                {s.triggers && s.triggers.length > 0 && (
                  <div className="flex gap-1 mt-0.5 ml-5 flex-wrap">
                    {s.triggers.map((t: string) => (
                      <span
                        key={t}
                        className="text-[10px] px-1 rounded"
                        style={{
                          background: active ? 'rgba(255,255,255,0.14)' : 'var(--bg-secondary)',
                        }}
                      >
                        ⚡ {t}
                      </span>
                    ))}
                  </div>
                )}
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
