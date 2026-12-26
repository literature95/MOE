// 专家（主 tab「专家」）：选中专家即呈现该专家的思维关系图谱
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import { fetchExperts, forgeExpert, learnExpertFolder, type ExpertInfo } from '../api-experts'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import ExpertMindGraph from '../components/ExpertMindGraph'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  visible: boolean
}

const BTN =
  'px-2.5 py-1.5 rounded-lg text-xs transition-colors disabled:opacity-50 cursor-pointer'

export default function ExpertLibraryPage({ config, visible }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [selectedId, setSelectedId] = useState<string>('')
  const [busy, setBusy] = useState<string | null>(null)
  const [forgeError, setForgeError] = useState('')
  const [showForge, setShowForge] = useState(false)
  const [forgeName, setForgeName] = useState('')
  const [showLearn, setShowLearn] = useState(false)
  const [learnExpertId, setLearnExpertId] = useState('')
  const [learnFolderPath, setLearnFolderPath] = useState('')
  const [learnUseLLM, setLearnUseLLM] = useState(true)
  const [learnError, setLearnError] = useState('')
  const [learnDone, setLearnDone] = useState('')
  const [graphNonce, setGraphNonce] = useState(0)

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
    setForgeError('')
    try {
      const name = forgeName.trim()
      if (!name) {
        setForgeError('请填写角色名')
        return
      }
      const { expert } = await forgeExpert({
        name,
        llm: llm && llm.provider && llm.model ? llm : undefined,
      })
      setForgeName('')
      setShowForge(false)
      setSelectedId(expert.id)
      await refresh()
    } catch (e) {
      setForgeError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleLearn = async () => {
    setBusy('learn')
    setLearnError('')
    setLearnDone('')
    try {
      const expertId = learnExpertId || selectedId
      if (!expertId) throw new Error('请先选择一位专家')
      const folder = learnFolderPath.trim()
      if (!folder) throw new Error('请填写或选择 skill 文件夹路径')
      const r = await learnExpertFolder({
        expertId,
        folder,
        llm: llm && llm.provider && llm.model ? llm : undefined,
        useLLM: learnUseLLM,
      })
      const res = r.result
      if (!res) throw new Error('未返回内化结果')
      setLearnDone(
        `已内化「${res.folderName}」：教材 ${res.files} 篇（新增 ${res.added} / 复用 ${res.reused}），${res.chars} 字` +
          (res.notes
            ? `，生成 ${res.notes} 篇学习笔记草稿（待人审）`
            : learnUseLLM && llm?.provider && llm?.model
              ? '，模型未返回学习笔记（教材已写入，可稍后重试）'
              : '')
      )
      setSelectedId(expertId)
      setGraphNonce((n) => n + 1)
    } catch (e) {
      setLearnError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const pickFolder = (files: FileList | null) => {
    const first = files?.[0] as (File & { path?: string }) | undefined
    if (!first?.path) return
    const full = first.path.replace(/\\/g, '/')
    const rel = (first.webkitRelativePath || '').split('/')
    const root = full.slice(0, Math.max(0, full.length - rel.join('/').length)).replace(/\/+$/, '')
    if (root) setLearnFolderPath(root)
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
          <div className="flex items-center gap-1.5">
            <button
              className={BTN}
              style={{ background: 'var(--bg)', border: '1px solid var(--border)', color: 'var(--text)' }}
              onClick={() => {
                setLearnError('')
                setLearnDone('')
                setLearnExpertId(selectedId)
                setShowLearn(true)
              }}
              disabled={busy !== null || experts.length === 0}
              title="给选中专家喂一个本地 skill 文件夹，内化学习为教材"
            >
              内化学习
            </button>
            <button
              className={BTN}
              style={{ background: 'var(--accent)', color: '#fff' }}
              onClick={() => { setForgeError(''); setShowForge(true) }}
              disabled={busy !== null}
            >
              + 构建
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {experts.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>
              还没有专家。点「+ 构建」按角色创建；创建后可用「内化学习」给专家喂 skill 文件夹。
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

      <div className="flex-1 min-w-0 h-full overflow-hidden">
        {selected ? <ExpertMindGraph key={`${selected.id}-${graphNonce}`} expertId={selected.id} /> : null}
      </div>

      {showForge && (
        <div
          className="fixed inset-0 z-50 grid place-items-center"
          style={{ background: 'rgba(0, 0, 0, 0.35)' }}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setShowForge(false) }}
        >
          <div
            className="w-[360px] max-w-[90vw] p-5 rounded-xl border shadow-2xl space-y-3"
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold">构建专家</div>
              <button
                className="w-6 h-6 grid place-items-center rounded text-base cursor-pointer"
                style={{ color: 'var(--text-tertiary)' }}
                onClick={() => setShowForge(false)}
              >
                ×
              </button>
            </div>
            <input
              autoFocus
              value={forgeName}
              onChange={(e) => setForgeName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setShowForge(false)
                else if (e.key === 'Enter' && busy === null) void handleForge()
              }}
              placeholder="角色名，如：悬疑小说家"
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            />
            {forgeError && (
              <div className="text-[11px]" style={{ color: 'var(--danger, #ef4444)' }}>
                {forgeError}
              </div>
            )}
            <button
              className={BTN + ' w-full'}
              style={{ background: 'var(--accent)', color: '#fff' }}
              onClick={() => void handleForge()}
              disabled={busy !== null}
            >
              {busy === 'forge' ? '构建中…' : '构建'}
            </button>
          </div>
        </div>
      )}

      {showLearn && (
        <div
          className="fixed inset-0 z-50 grid place-items-center"
          style={{ background: 'rgba(0, 0, 0, 0.35)' }}
          onMouseDown={(e) => { if (e.target === e.currentTarget) setShowLearn(false) }}
        >
          <div
            className="w-[440px] max-w-[92vw] p-5 rounded-xl border shadow-2xl space-y-3"
            style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold">内化学习技能文件夹</div>
              <button
                className="w-6 h-6 grid place-items-center rounded text-base cursor-pointer"
                style={{ color: 'var(--text-tertiary)' }}
                onClick={() => setShowLearn(false)}
              >
                ×
              </button>
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              把本地 skill 文件夹交给专家：教材原文写入该专家的教材层（sources/），不改写 MoE.md 底层地基。
            </div>
            <select
              value={learnExpertId}
              onChange={(e) => setLearnExpertId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg text-xs border outline-none"
              style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              {experts.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </select>
            <div className="flex gap-1.5">
              <input
                autoFocus
                value={learnFolderPath}
                onChange={(e) => setLearnFolderPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setShowLearn(false)
                  else if (e.key === 'Enter' && busy === null) void handleLearn()
                }}
                placeholder="skill 文件夹路径，如 C:\...\chinese-novelist-skill-master"
                className="flex-1 min-w-0 px-3 py-2 rounded-lg text-xs border outline-none"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
              />
              <label
                className={BTN + ' shrink-0'}
                style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', color: 'var(--text)' }}
              >
                浏览…
                <input
                  type="file"
                  multiple
                  // @ts-expect-error Electron 支持 webkitdirectory 选择整个文件夹
                  webkitdirectory=""
                  directory=""
                  className="hidden"
                  onChange={(e) => pickFolder(e.target.files)}
                />
              </label>
            </div>
            <label className="flex items-center gap-2 text-[11px] cursor-pointer" style={{ color: 'var(--text-secondary)' }}>
              <input
                type="checkbox"
                checked={learnUseLLM}
                onChange={(e) => setLearnUseLLM(e.target.checked)}
                className="w-3 h-3 accent-[var(--accent)]"
              />
              用当前模型生成学习笔记草稿（记忆层，待人审）
            </label>
            {learnError && (
              <div className="text-[11px]" style={{ color: 'var(--danger, #ef4444)' }}>{learnError}</div>
            )}
            {learnDone && (
              <div className="text-[11px]" style={{ color: 'var(--status-success, #16a34a)' }}>{learnDone}</div>
            )}
            <button
              className={BTN + ' w-full'}
              style={{ background: 'var(--accent)', color: '#fff' }}
              onClick={() => void handleLearn()}
              disabled={busy !== null}
            >
              {busy === 'learn' ? '内化中…' : '开始内化学习'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
