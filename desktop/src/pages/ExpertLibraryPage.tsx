// 专家（主 tab「专家」）：以 llm-wiki 协作层为知识底座、ERM 为索引演化引擎、Quipu 写时门控为治理边界。
// 页面只保留三个 tab：知识底座 / 索引演化 / 门控治理。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import {
  fetchExperts,
  forgeExpert,
  deleteExpertApi,
  type ExpertInfo,
} from '../api-experts'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import ExpertKnowledgeTab from '../components/ExpertKnowledgeTab'
import ExpertGovernanceTab from '../components/ExpertGovernanceTab'
import ExpertIndexTab from '../components/ExpertIndexTab'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  visible: boolean
}

type ExpertTab = 'knowledge' | 'index' | 'governance'

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer'

const TABS: Array<{ id: ExpertTab; label: string }> = [
  { id: 'knowledge', label: '知识底座' },
  { id: 'index', label: '索引演化' },
  { id: 'governance', label: '门控治理' },
]

export default function ExpertLibraryPage({ config, setConfig, visible }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [selectedId, setSelectedId] = useState<string>('')
  const [tab, setTab] = useState<ExpertTab>('knowledge')
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [showForge, setShowForge] = useState(false)
  const [forgeName, setForgeName] = useState('')
  const [forgeRole, setForgeRole] = useState('')

  const activeModel = getActiveModel(config)
  const llm = activeModel
    ? {
        provider: activeModel.provider,
        base_url: activeModel.baseUrl,
        api_key: activeModel.apiKey,
        model: activeModel.model,
      }
    : undefined

  const refresh = useCallback(async () => {
    const ex = await fetchExperts().catch(() => [] as ExpertInfo[])
    setExperts(ex)
    setSelectedId((prev) => (ex.some((e) => e.id === prev) ? prev : ex[0]?.id || ''))
  }, [])

  useEffect(() => {
    if (visible) void refresh()
  }, [visible, refresh])

  const selected = useMemo(
    () => experts.find((e) => e.id === selectedId) || null,
    [experts, selectedId]
  )

  const handleForge = async () => {
    setBusy('forge')
    setMessage('')
    try {
      const name = forgeName.trim()
      const role = forgeRole.trim()
      if (!name || !role) {
        setMessage('请填写角色名与职责描述')
        return
      }
      const { expert } = await forgeExpert({
        name,
        role,
        llm: llm && llm.provider && llm.model ? llm : undefined,
      })
      setForgeName('')
      setForgeRole('')
      setShowForge(false)
      setSelectedId(expert.id)
      setTab('knowledge')
      setMessage(`已按角色构建专家「${expert.name}」（${expert.prompt.length} 字）。`)
      await refresh()
    } catch (e) {
      setMessage('操作失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(null)
    }
  }

  const handleSaved = (expert: ExpertInfo, msg: string) => {
    setMessage(msg)
    setSelectedId(expert.id)
    void refresh()
  }

  const handleDeleted = async () => {
    if (!selected) return
    await deleteExpertApi(selected.id)
    if (config.expertId === selected.id) setConfig({ expertId: '' })
    setMessage(`已删除专家「${selected.name}」。`)
    await refresh()
  }

  return (
    <div
      className="flex-1 flex overflow-hidden min-h-0"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div
          className="px-3 py-3 border-b shrink-0 flex items-center justify-between"
          style={{ borderColor: 'var(--border)' }}
        >
          <div>
            <div className="text-sm font-medium">专家</div>
            <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
              {experts.length} 位
            </div>
          </div>
          <button
            className={BTN}
            style={{ background: 'var(--accent)', color: '#fff' }}
            onClick={() => setShowForge((v) => !v)}
            disabled={busy !== null}
          >
            + 构建
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {showForge && (
            <div
              className="p-2.5 rounded-xl border space-y-2"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--accent)' }}
            >
              <div className="text-xs font-medium">按角色现场构建专家</div>
              <input
                value={forgeName}
                onChange={(e) => setForgeName(e.target.value)}
                placeholder="角色名，如：悬疑小说家"
                className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <textarea
                value={forgeRole}
                onChange={(e) => setForgeRole(e.target.value)}
                rows={3}
                placeholder="这位专家负责什么、具备什么能力、按什么风格做事…"
                className="w-full px-2 py-1.5 rounded-lg text-xs border outline-none resize-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <button
                className={BTN + ' w-full'}
                style={{ background: 'var(--accent)', color: '#fff' }}
                onClick={() => void handleForge()}
                disabled={busy !== null}
              >
                {busy === 'forge' ? '构建中…' : '构建专家'}
              </button>
            </div>
          )}

          {experts.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>
              还没有专家。点「+ 构建」按角色创建；也可在设置 → 技能里把技能内化为专家。
            </div>
          ) : (
            experts.map((e) => {
              const on = e.id === selectedId
              return (
                <button
                  key={e.id}
                  title={e.name}
                  onClick={() => setSelectedId(e.id)}
                  className="w-full text-left px-2.5 py-2 rounded-lg transition-all text-xs font-medium truncate"
                  style={{
                    background: on ? 'var(--accent)' : 'transparent',
                    color: on ? '#fff' : 'var(--text)',
                  }}
                >
                  {e.name}
                </button>
              )
            })
          )}
        </div>
      </aside>

      <div className="flex-1 overflow-y-auto min-w-0">
        {selected ? (
          <div className="max-w-5xl mx-auto p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-base font-semibold">{selected.name}</div>
                {selected.description ? (
                  <div
                    className="text-xs mt-1 leading-relaxed"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {selected.description}
                  </div>
                ) : (
                  <div className="text-xs mt-1" style={{ color: 'var(--text-tertiary)' }}>
                    {selected.sourceSkill
                      ? `从技能「${selected.sourceSkill}」蒸馏`
                      : selected.promptNote || '按需构建'}
                  </div>
                )}
              </div>
              <div className="shrink-0 flex items-center gap-2">
                <span
                  className="text-[11px] px-2 py-0.5 rounded-full"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                >
                  v{selected.version}
                </span>
                {selected.reviewLock && (
                  <span
                    className="text-[11px] px-2.5 py-1 rounded-full"
                    style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                  >
                    审核锁
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1 border-b" style={{ borderColor: 'var(--border)' }}>
              {TABS.map((t) => {
                const on = tab === t.id
                return (
                  <button
                    key={t.id}
                    onClick={() => setTab(t.id)}
                    className="px-3 py-2 text-xs transition-colors cursor-pointer"
                    style={{
                      color: on ? 'var(--accent)' : 'var(--text-secondary)',
                      borderBottom: on ? '2px solid var(--accent)' : '2px solid transparent',
                      marginBottom: '-1px',
                    }}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>

            {message && (
              <div
                className="text-xs p-2.5 rounded-lg whitespace-pre-wrap"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
              >
                {message}
              </div>
            )}

            {tab === 'knowledge' && (
              <ExpertKnowledgeTab
                expert={selected}
                llm={llm}
                onSaved={handleSaved}
                setMessage={setMessage}
              />
            )}
            {tab === 'index' && (
              <ExpertIndexTab
                expertId={selected.id}
                updatedAt={selected.updatedAt}
                setMessage={setMessage}
              />
            )}
            {tab === 'governance' && (
              <ExpertGovernanceTab
                expert={selected}
                onSaved={handleSaved}
                setMessage={setMessage}
                onDeleted={handleDeleted}
              />
            )}
          </div>
        ) : (
          <div
            className="h-full flex items-center justify-center text-sm"
            style={{ color: 'var(--text-tertiary)' }}
          >
            点「+ 构建」按角色现场创建一位专家。
          </div>
        )}
      </div>
    </div>
  )
}
