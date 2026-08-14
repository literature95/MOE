import { useEffect, useState } from 'react'
import { type AppConfig } from '../../store'

export interface PermissionTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

const MODES = ['default', 'auto', 'bypass', 'plan'] as const
const LABELS: Record<(typeof MODES)[number], { name: string; desc: string }> = {
  default: { name: '询问', desc: '每条命令/工具调用都弹窗确认' },
  auto: { name: '自动', desc: '低风险操作由分类器自动放行' },
  bypass: { name: '放行', desc: '全部操作直接执行，不弹窗' },
  plan: { name: '计划', desc: '只读工具可执行，其余逐条询问' },
}

// T2.3：规则列表（三桶 × 来源分层，展示 ruleContent 与来源徽标）
interface PermissionRule {
  tool: string
  pattern: string
  decision: 'allow' | 'ask' | 'deny'
  count: number
  lastUsed: string | null
  ruleContent?: string
  source?: 'manual' | 'auto-deny'
}

const DECISION_STYLE: Record<string, string> = {
  allow: '#22c55e',
  deny: 'var(--danger)',
  ask: '#f59e0b',
}

export function PermissionTab({ config, setConfig }: PermissionTabProps) {
  const [rules, setRules] = useState<PermissionRule[]>([])

  useEffect(() => {
    fetch('/api/permissions')
      .then((r) => r.json())
      .then((d) => setRules(Array.isArray(d.rules) ? d.rules : []))
      .catch(() => {})
  }, [])

  return (
    <div className="space-y-3">
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          权限模式
        </div>
        <div className="flex gap-2">
          {MODES.map((mode) => (
            <button
              key={mode}
              onClick={() => setConfig({ permissionMode: mode })}
              className={`flex-1 py-2 rounded-xl text-xs font-medium transition-all ${config.permissionMode === mode ? 'text-white' : 'opacity-60'}`}
              style={{
                background: config.permissionMode === mode ? 'var(--accent)' : 'var(--card-bg)',
                color: config.permissionMode === mode ? '#fff' : 'var(--text)',
                border: config.permissionMode === mode ? 'none' : '1px solid var(--border)',
              }}
            >
              {LABELS[mode].name}
            </button>
          ))}
        </div>
      </div>
      <div
        className="text-xs p-2 rounded-lg"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
      >
        {LABELS[config.permissionMode].desc}
      </div>
      {/* T2.3 规则列表：deny 桶优先，来源徽标区分手动/自动 */}
      {rules.length > 0 && (
        <div>
          <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
            持久化规则（{rules.length}）
          </div>
          <div className="space-y-1 max-h-48 overflow-y-auto">
            {rules.map((r, i) => (
              <div
                key={i}
                className="px-2.5 py-1.5 rounded-lg text-xs"
                style={{ background: 'var(--card-bg)', border: '1px solid var(--border)', color: 'var(--text)' }}
              >
                <div className="flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: DECISION_STYLE[r.decision] }} />
                  <span className="font-mono">{r.tool}</span>
                  <span className="opacity-60 truncate">{r.pattern}</span>
                  <span
                    className="ml-auto text-[9px] px-1.5 py-0.5 rounded shrink-0"
                    style={{
                      background: r.source === 'auto-deny' ? 'var(--bg-secondary)' : 'transparent',
                      border: '1px solid var(--border)',
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    {r.source === 'auto-deny' ? '自动' : '手动'}
                  </span>
                </div>
                {r.ruleContent && (
                  <div className="text-[10px] opacity-60 mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                    {r.ruleContent}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
            连续拒绝 3 次同一操作将自动生成 deny 规则，不再反复弹窗。
          </div>
        </div>
      )}
      <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
        工具执行前按此模式裁决：询问/放行/拒绝。计划模式配合 /plan 指令使用，退出计划时须先批准计划。
      </div>
    </div>
  )
}
