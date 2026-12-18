// T1.4 上下文可视化面板（对齐 CC contextAnalysis）：按 block 类型统计 token
// 数据源：store 内当前会话 messages（含流式期间采集的 tools[]）+ 历史会话透传字段
import { useMemo } from 'react'
import { useStore } from '../../store'
import { analyzeContext } from '../../utils/contextAnalysis'
import { type AppConfig } from '../../store'

// 占比条配色（对齐 MemoryRing/MemoryTab 惯例：90% 红 / 70% 橙 / accent）
function barColor(pct: number): string {
  if (pct >= 90) return 'var(--danger)'
  if (pct >= 70) return '#f59e0b'
  return 'var(--accent)'
}

function fmtTokens(n: number): string {
  if (!n) return '0'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function BlockCell({ label, value, pct }: { label: string; value: number; pct: number }) {
  return (
    <div
      className="rounded-xl p-2.5"
      style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
    >
      <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
        {label}
      </div>
      <div className="text-sm font-medium mt-0.5" style={{ color: 'var(--text)' }}>
        {fmtTokens(value)} tok
      </div>
      <div className="h-1 rounded-full mt-1.5" style={{ background: 'var(--bg-tertiary)' }}>
        <div
          className="h-full rounded-full transition-all"
          style={{ width: `${Math.min(pct, 100)}%`, background: barColor(pct) }}
        />
      </div>
    </div>
  )
}

export interface ContextTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

export function ContextTab({ config, setConfig }: ContextTabProps) {
  const messages = useStore((s) => s.messages)
  const analysis = useMemo(() => analyzeContext(messages), [messages])
  const windowTokens = config.contextWindow ?? 128_000
  const contextMode = config.contextMode || 'auto'
  const totalPct = Math.round((analysis.totalTokens / windowTokens) * 1000) / 10
  const block = analysis.block
  const blockTotal = Math.max(1, analysis.totalTokens)

  return (
    <div className="space-y-3">
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          上下文构成（估算，chars/4）
        </div>
        <div
          className="p-3 rounded-xl"
          style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-baseline justify-between">
            <span className="text-lg font-semibold" style={{ color: 'var(--text)' }}>
              {fmtTokens(analysis.totalTokens)} tok
            </span>
            <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
              窗口 {fmtTokens(windowTokens)} · 已用 {totalPct}%
            </span>
          </div>
          <div className="h-2 rounded-full mt-2" style={{ background: 'var(--bg-tertiary)' }}>
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${Math.min(totalPct, 100)}%`, background: barColor(totalPct) }}
            />
          </div>
          {totalPct >= 70 && (
            <div
              className="text-[10px] mt-1.5"
              style={{ color: totalPct >= 90 ? 'var(--danger)' : '#f59e0b' }}
            >
              上下文接近上限：即将触发自动压缩或 413 重试
            </div>
          )}
        </div>
      </div>

      <div
        className="p-3 rounded-xl space-y-2"
        style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
      >
        <div className="text-xs font-medium" style={{ color: 'var(--text)' }}>
          上下文管理方式
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => setConfig({ contextMode: 'auto' })}
            className="flex-1 px-2 py-1.5 rounded-lg text-xs"
            style={{
              background: contextMode === 'auto' ? 'var(--accent)' : 'var(--bg-secondary)',
              color: contextMode === 'auto' ? '#fff' : 'var(--text-secondary)',
            }}
          >
            自动压缩（默认）
          </button>
          <button
            onClick={() => setConfig({ contextMode: 'model' })}
            className="flex-1 px-2 py-1.5 rounded-lg text-xs"
            style={{
              background: contextMode === 'model' ? 'var(--accent)' : 'var(--bg-secondary)',
              color: contextMode === 'model' ? '#fff' : 'var(--text-secondary)',
            }}
          >
            模型自管（实验）
          </button>
        </div>
        <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          {contextMode === 'model'
            ? '关闭阈值自动压缩（仅 413 超限时兜底一次）；向模型提供 context_view / context_edit 工具，并把 [context-meter] 上下文/Token/费用/耗时追加到每轮工具结果末尾。'
            : '保持现有阈值微压缩/自动压缩；每轮工具结果末尾会追加模型可见的 [context-meter] 用量计量。'}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <BlockCell label="用户输入" value={block.user} pct={(block.user / blockTotal) * 100} />
        <BlockCell
          label="助手回复"
          value={block.assistant}
          pct={(block.assistant / blockTotal) * 100}
        />
        <BlockCell
          label="工具调用参数"
          value={block.toolCalls}
          pct={(block.toolCalls / blockTotal) * 100}
        />
        <BlockCell
          label="工具结果"
          value={block.toolResults}
          pct={(block.toolResults / blockTotal) * 100}
        />
      </div>

      {analysis.tools.length > 0 && (
        <div>
          <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
            工具明细（{analysis.tools.length} 种）
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {analysis.tools.map((t) => (
              <div
                key={t.name}
                className="flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs"
                style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
              >
                <span className="truncate" style={{ color: 'var(--text)' }}>
                  {t.name}
                  <span className="ml-1.5 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    ×{t.count}
                  </span>
                </span>
                <span
                  className="shrink-0 text-[10px]"
                  style={{ color: t.errors ? 'var(--danger)' : 'var(--text-tertiary)' }}
                >
                  {fmtTokens(t.argTokens)} 参 + {fmtTokens(t.resultTokens)} 果
                  {t.errors > 0 ? ` · ${t.errors} 失败` : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {analysis.repeatReads.length > 0 && (
        <div>
          <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--danger)' }}>
            重复读文件（{analysis.repeatReads.length} 处，建议用 grep/偏移续读）
          </div>
          <div className="space-y-1 max-h-32 overflow-y-auto">
            {analysis.repeatReads.map((r) => (
              <div
                key={r.path}
                className="flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs"
                style={{ background: 'var(--card-bg)', border: '1px solid var(--danger)' }}
              >
                <span className="truncate" style={{ color: 'var(--text)' }}>
                  {r.path}
                  <span className="ml-1.5 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                    ×{r.count}
                  </span>
                </span>
                <span className="shrink-0 text-[10px]" style={{ color: 'var(--danger)' }}>
                  {fmtTokens(r.tokens)} tok
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div
        className="text-[10px] p-2 rounded-lg"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
      >
        当前会话维度：流式期间的实时数据（tools）与历史透传（tool_calls/tool 消息）。正常完成的会话
        reload 后工具痕迹以存档为准。
      </div>
    </div>
  )
}
