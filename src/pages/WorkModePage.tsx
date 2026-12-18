import { useCallback, useEffect, useRef, useState } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import {
  ensureWorkInputDoc,
  fetchFileContent,
  fetchFileTree,
  isLegacyWorkInputTemplate,
  saveFileContent,
  saveWorkFile,
  toWorkspaceRelPath,
  workStream,
} from '../api'
import { useResizablePanel } from '../hooks/useResizablePanel'
import FilePickerModal from '../components/work/FilePickerModal'
import HistoryDrawer from '../components/work/HistoryDrawer'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  visible: boolean
}

interface Tab {
  path: string
  content: string
  dirty: boolean
  saving: boolean
}

type RunStatus = 'idle' | 'running' | 'queued' | 'error'
type InputStatus = 'idle' | 'saving' | 'saved' | 'error'

const INPUT_DEBOUNCE_MS = 5000
const TAB_SAVE_DEBOUNCE_MS = 800

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function dirnameOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  if (idx <= 0) return p
  if (idx === 2 && p[1] === ':') return p.slice(0, 3)
  return p.slice(0, idx)
}

function basenameOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return idx >= 0 ? p.slice(idx + 1) : p
}

/** 工作模式：左侧输入文档（停顿 5 秒自动保存并触发 AI），右侧编辑文档多标签页面（自动保存 + 历史版本） */
export default function WorkModePage({ config, setConfig, visible }: Props) {
  const ws = config.workspace || ''
  const inputPath = config.workInputPath || ''

  const [inputContent, setInputContent] = useState('')
  const [inputStatus, setInputStatus] = useState<InputStatus>('idle')
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activePath, setActivePath] = useState('')
  const [runStatus, setRunStatus] = useState<RunStatus>('idle')
  const [runMessage, setRunMessage] = useState('')
  const [runError, setRunError] = useState('')
  const [picker, setPicker] = useState<'' | 'input' | 'open'>('')
  const [historyPath, setHistoryPath] = useState('')
  const [wsError, setWsError] = useState('')

  const inputContentRef = useRef('')
  const inputPathRef = useRef('')
  const wsRef = useRef('')
  const configRef = useRef(config)
  const tabsRef = useRef<Tab[]>([])
  const inputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tabTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const runningRef = useRef(false)
  const pendingRerunRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)

  inputContentRef.current = inputContent
  inputPathRef.current = inputPath
  wsRef.current = ws
  configRef.current = config
  tabsRef.current = tabs

  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: 380,
    minWidth: 180,
    side: 'left',
  })

  // 切换输入文档时加载内容
  useEffect(() => {
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
    }
    if (!ws || !inputPath) {
      setInputContent('')
      setInputStatus('idle')
      return
    }
    let cancelled = false
    setRunError('')
    setInputStatus('idle')
    fetchFileContent(ws, inputPath)
      .then((text) => {
        if (cancelled) return
        if (isLegacyWorkInputTemplate(text)) {
          void saveWorkFile(ws, inputPath, '').catch((e: unknown) => {
            console.warn('[work] clear legacy input.md failed:', e)
          })
          text = ''
        }
        setInputContent(text)
        inputContentRef.current = text
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setInputStatus('error')
          setRunError(`读取输入文档失败：${errMsg(e)}`)
        }
      })
    return () => {
      cancelled = true
    }
  }, [ws, inputPath])

  // 校验当前工作区目录是否存在（目录被删除/改名时给出明确提示与重选入口）
  useEffect(() => {
    if (!ws) {
      setWsError('')
      return
    }
    let cancelled = false
    fetchFileTree(ws)
      .then(() => {
        if (!cancelled) setWsError('')
      })
      .catch((e: unknown) => {
        if (!cancelled) setWsError(errMsg(e))
      })
    return () => {
      cancelled = true
    }
  }, [ws])

  // 卸载清理定时器与进行中的流
  useEffect(() => {
    const timers = tabTimersRef.current
    return () => {
      if (inputTimerRef.current) clearTimeout(inputTimerRef.current)
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
      abortRef.current?.abort()
    }
  }, [])

  // 从磁盘加载/刷新某个输出文档到标签页
  const loadTab = useCallback(async (path: string, activate: boolean, wsOverride?: string) => {
    const w = wsOverride || wsRef.current
    if (!w) return
    try {
      const content = await fetchFileContent(w, path)
      const timer = tabTimersRef.current.get(path)
      if (timer) {
        clearTimeout(timer)
        tabTimersRef.current.delete(path)
      }
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path)
        if (idx >= 0) {
          return prev.map((t, i) => (i === idx ? { ...t, content, dirty: false, saving: false } : t))
        }
        return [...prev, { path, content, dirty: false, saving: false }]
      })
      if (activate) setActivePath(path)
    } catch (e: unknown) {
      setRunError(`读取 ${path} 失败：${errMsg(e)}`)
    }
  }, [])

  const doSaveTab = useCallback(async (path: string, content: string) => {
    const w = wsRef.current
    if (!w) return
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, saving: true } : t)))
    try {
      await saveWorkFile(w, path, content)
      setTabs((prev) =>
        prev.map((t) => {
          if (t.path !== path) return t
          return t.content === content
            ? { ...t, dirty: false, saving: false }
            : { ...t, saving: false }
        })
      )
    } catch (e: unknown) {
      setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, saving: false } : t)))
      setRunError(`保存 ${path} 失败：${errMsg(e)}`)
    }
  }, [])

  const startRun = useCallback(async () => {
    const w = wsRef.current
    const ip = inputPathRef.current
    if (!w || !ip) return
    const cfg = configRef.current
    const activeModel = getActiveModel(cfg)
    runningRef.current = true
    setRunStatus('running')
    setRunError('')
    setRunMessage('AI 正在分析输入文档…')
    const controller = new AbortController()
    abortRef.current = controller
    let hadError = false
    try {
      for await (const evt of workStream(
        {
          work: true,
          ws_path: w,
          input_path: ip,
          config: {
            provider: activeModel?.provider ?? '',
            base_url: activeModel?.baseUrl ?? '',
            api_key: activeModel?.apiKey ?? '',
            model: activeModel?.model ?? '',
            temperature: cfg.temperature,
          },
        },
        controller.signal
      )) {
        if (evt.type === 'status') {
          setRunMessage(evt.message)
        } else if (evt.type === 'tool_start') {
          const target = String(evt.args?.path || '')
          if (evt.name === 'write_file' || evt.name === 'edit_file') {
            setRunMessage(`AI 正在${evt.name === 'write_file' ? '写入' : '编辑'} ${target}`)
          } else {
            setRunMessage(`AI 正在读取/检索 ${target || evt.name}`)
          }
        } else if (evt.type === 'file_changed') {
          await loadTab(evt.path, true)
        } else if (evt.type === 'done') {
          setRunStatus('idle')
          setRunMessage(
            evt.changed.length
              ? `已完成，修改了：${evt.changed.map((c) => c.path).join('、')}`
              : evt.summary || '已完成（未修改任何文档）'
          )
        } else if (evt.type === 'error') {
          hadError = true
          setRunStatus('error')
          setRunError(evt.message)
        }
      }
    } catch (e: unknown) {
      hadError = true
      setRunStatus('error')
      setRunError(errMsg(e))
    } finally {
      runningRef.current = false
      abortRef.current = null
      if (pendingRerunRef.current) {
        pendingRerunRef.current = false
        if (!hadError) void startRun()
      }
    }
  }, [loadTab])

  const triggerRun = useCallback(() => {
    if (!wsRef.current || !inputPathRef.current) return
    if (runningRef.current) {
      pendingRerunRef.current = true
      setRunStatus('queued')
      setRunMessage('已排队：当前 AI 运行结束后会用最新输入文档重跑')
      return
    }
    void startRun()
  }, [startRun])

  const saveInputAndRun = useCallback(async () => {
    const w = wsRef.current
    const ip = inputPathRef.current
    if (!w || !ip) return
    setInputStatus('saving')
    try {
      await saveFileContent(w, ip, inputContentRef.current)
      setInputStatus('saved')
      setRunError('')
      triggerRun()
    } catch (e: unknown) {
      setInputStatus('error')
      setRunError(`保存输入文档失败：${errMsg(e)}`)
    }
  }, [triggerRun])

  const handleInputChange = (value: string) => {
    setInputContent(value)
    inputContentRef.current = value
    setInputStatus('idle')
    if (inputTimerRef.current) clearTimeout(inputTimerRef.current)
    inputTimerRef.current = setTimeout(() => {
      inputTimerRef.current = null
      void saveInputAndRun()
    }, INPUT_DEBOUNCE_MS)
  }

  const handleRunNow = () => {
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
    }
    if (!inputPath) return
    void saveInputAndRun()
  }

  const handleTabChange = (path: string, value: string) => {
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: value, dirty: true } : t)))
    const timers = tabTimersRef.current
    const old = timers.get(path)
    if (old) clearTimeout(old)
    timers.set(
      path,
      setTimeout(() => {
        timers.delete(path)
        void doSaveTab(path, value)
      }, TAB_SAVE_DEBOUNCE_MS)
    )
  }

  const handleTabSaveNow = (path: string) => {
    const tab = tabsRef.current.find((t) => t.path === path)
    if (!tab) return
    const timer = tabTimersRef.current.get(path)
    if (timer) {
      clearTimeout(timer)
      tabTimersRef.current.delete(path)
    }
    void doSaveTab(path, tab.content)
  }

  const closeTab = (path: string) => {
    const timer = tabTimersRef.current.get(path)
    if (timer) {
      clearTimeout(timer)
      tabTimersRef.current.delete(path)
    }
    const remaining = tabsRef.current.filter((t) => t.path !== path)
    setTabs(remaining)
    if (activePath === path) {
      setActivePath(remaining.length ? remaining[remaining.length - 1].path : '')
    }
  }

  const handlePick = async (rel: string) => {
    const mode = picker
    setPicker('')
    if (!ws) return
    if (mode === 'input') {
      setConfig({ workInputPath: rel })
      return
    }
    if (mode === 'open') {
      await loadTab(rel, true)
    }
  }

  /** 切换工作区到 dir：清空右侧标签（旧相对路径失效），并按规则确保 input.md 存在 */
  const switchWorkspaceTo = useCallback(async (dir: string): Promise<string> => {
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
    }
    for (const t of tabTimersRef.current.values()) clearTimeout(t)
    tabTimersRef.current.clear()
    setTabs([])
    setActivePath('')
    setRunError('')
    setRunMessage('')
    setRunStatus('idle')
    const r = await ensureWorkInputDoc(dir).catch(() => ({ ok: false, inputPath: '', created: false }))
    setConfig({
      workspace: dir,
      folderWorkspace: dir,
      workInputPath: r.ok ? r.inputPath : '',
    })
    return r.ok ? r.inputPath : ''
  }, [setConfig])

  /** 工作模式内直接选择工作区文件夹（系统文件夹选择器） */
  const chooseWorkspaceFolder = async () => {
    const openDir = window.electronAPI?.openDir
    if (!openDir) return
    const dir = await openDir()
    if (!dir) return
    await switchWorkspaceTo(dir)
  }

  /** 选择输入文档：Electron 下走系统文件选择器，选定文件不在当前工作区时以文件所在目录作为工作区 */
  const chooseInputDoc = async () => {
    const openFile = window.electronAPI?.openFile
    if (!openFile) {
      setPicker('input')
      return
    }
    const abs = await openFile()
    if (!abs) return
    const cur = wsRef.current
    if (cur) {
      try {
        const r = await toWorkspaceRelPath(cur, abs)
        if (r.ok && r.path) {
          setConfig({ workInputPath: r.path })
          return
        }
      } catch (_e) {
        /* 回退到切换工作区 */
      }
    }
    const dir = dirnameOf(abs)
    const base = basenameOf(abs)
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
    }
    for (const t of tabTimersRef.current.values()) clearTimeout(t)
    tabTimersRef.current.clear()
    setTabs([])
    setActivePath('')
    setRunError('')
    setRunMessage('')
    setRunStatus('idle')
    await ensureWorkInputDoc(dir).catch(() => null)
    setConfig({ workspace: dir, folderWorkspace: dir, workInputPath: base })
  }

  /** 打开编辑文档：Electron 下走系统文件选择器，选定文件不在当前工作区时以文件所在目录作为工作区 */
  const chooseOpenFile = async () => {
    const openFile = window.electronAPI?.openFile
    if (!openFile) {
      setPicker('open')
      return
    }
    const abs = await openFile()
    if (!abs) return
    const cur = wsRef.current
    if (cur) {
      try {
        const r = await toWorkspaceRelPath(cur, abs)
        if (r.ok && r.path) {
          await loadTab(r.path, true)
          return
        }
      } catch (_e) {
        /* 回退到切换工作区 */
      }
    }
    const dir = dirnameOf(abs)
    const base = basenameOf(abs)
    await switchWorkspaceTo(dir)
    await loadTab(base, true, dir)
  }

  const handleRestored = (content: string) => {
    const path = historyPath
    if (!path) return
    const timer = tabTimersRef.current.get(path)
    if (timer) {
      clearTimeout(timer)
      tabTimersRef.current.delete(path)
    }
    setTabs((prev) =>
      prev.map((t) => (t.path === path ? { ...t, content, dirty: false, saving: false } : t))
    )
  }

  const activeTab = tabs.find((t) => t.path === activePath)
  const inputFileName = inputPath.split('/').pop() || inputPath

  return (
    <div className="flex-1 flex overflow-hidden" style={{ display: visible ? 'flex' : 'none' }}>
      {!ws ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 px-4 text-center">
          <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
            尚未选择工作区（项目目录）
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void chooseWorkspaceFolder()}
              className="px-3 py-1.5 rounded-lg text-xs text-white"
              style={{ background: 'var(--accent)' }}
            >
              选择工作区文件夹
            </button>
            <button
              onClick={() => void chooseInputDoc()}
              className="px-3 py-1.5 rounded-lg text-xs"
              style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
            >
              从系统选择输入文档
            </button>
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            选择工作区文件夹会自动创建并绑定 input.md；从系统选择输入文档时以其所在目录作为工作区
          </div>
        </div>
      ) : wsError ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 px-4 text-center">
          <div className="text-sm" style={{ color: 'var(--danger)' }}>
            工作区目录不存在或无法访问
          </div>
          <div className="text-xs font-mono break-all" style={{ color: 'var(--text-tertiary)' }}>
            {ws}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void chooseWorkspaceFolder()}
              className="px-3 py-1.5 rounded-lg text-xs text-white"
              style={{ background: 'var(--accent)' }}
            >
              重新选择工作区文件夹
            </button>
            <button
              onClick={() => void chooseInputDoc()}
              className="px-3 py-1.5 rounded-lg text-xs"
              style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
            >
              从系统选择输入文档
            </button>
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
            {wsError}
          </div>
        </div>
      ) : (
        <>
          {/* 左侧：输入文档 */}
          <aside
            className="shrink-0 border-r relative flex flex-col overflow-hidden"
            style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg)' }}
          >
            <div
              className="absolute right-0 top-0 bottom-0 z-30 cursor-col-resize group"
              style={{ width: '6px' }}
              onMouseDown={onLeftResizeStart}
              title="拖动调节宽度"
            >
              <div
                className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-0.5 h-8 rounded-full transition-all group-hover:h-12 group-hover:w-1"
                style={{ background: 'var(--text-tertiary)', opacity: 0.3 }}
              />
            </div>
            <header
              className="px-3 py-2 border-b shrink-0 flex flex-col gap-1.5"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  输入文档
                </span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => void chooseInputDoc()}
                    className="px-2 py-1 rounded text-xs transition-opacity hover:opacity-70"
                    style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                  >
                    {inputPath ? '更换' : '选择'}
                  </button>
                  <button
                    onClick={handleRunNow}
                    disabled={!inputPath || runStatus === 'running'}
                    className="px-2 py-1 rounded text-xs text-white transition-opacity hover:opacity-80"
                    style={{
                      background: 'var(--accent)',
                      opacity: !inputPath || runStatus === 'running' ? 0.5 : 1,
                    }}
                  >
                    立即运行
                  </button>
                </div>
              </div>
              {inputPath && (
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-xs font-mono truncate"
                    style={{ color: 'var(--text-tertiary)' }}
                    title={inputPath}
                  >
                    {inputFileName}
                  </span>
                  <span className="text-[10px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                    {inputStatus === 'saving'
                      ? '保存中…'
                      : inputStatus === 'saved'
                        ? '已保存'
                        : inputStatus === 'error'
                          ? '保存失败'
                          : '停顿 5 秒自动保存并触发 AI'}
                  </span>
                </div>
              )}
            </header>
            {!inputPath ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-3 px-4 text-center">
                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                  选择一份项目输入文档（其中写明编辑要求）
                </div>
                <button
                  onClick={() => void chooseInputDoc()}
                  className="px-3 py-1.5 rounded-lg text-xs text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  选择输入文档
                </button>
              </div>
            ) : (
              <textarea
                value={inputContent}
                onChange={(e) => handleInputChange(e.target.value)}
                spellCheck={false}
                className="flex-1 w-full min-h-0 p-3 text-sm font-mono resize-none outline-none select-text"
                style={{ background: 'var(--bg)', color: 'var(--text)' }}
              />
            )}
          </aside>

          {/* 右侧：编辑文档页面 */}
          <section className="flex-1 flex flex-col min-w-0 overflow-hidden" style={{ background: 'var(--bg)' }}>
            <div
              className="flex items-center gap-1 border-b shrink-0 px-2"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
            >
              <div className="flex-1 flex items-center overflow-x-auto">
                {tabs.map((tab) => (
                  <div
                    key={tab.path}
                    onClick={() => setActivePath(tab.path)}
                    className="flex items-center gap-1.5 px-3 py-2 text-xs cursor-pointer border-r shrink-0 max-w-[180px]"
                    style={{
                      borderColor: 'var(--border)',
                      background: tab.path === activePath ? 'var(--bg)' : 'transparent',
                      color: tab.path === activePath ? 'var(--text)' : 'var(--text-tertiary)',
                    }}
                    title={tab.path}
                  >
                    <span className="truncate">{tab.path.split('/').pop()}</span>
                    {tab.dirty && (
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: 'var(--accent)' }}
                        title="未保存"
                      />
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        closeTab(tab.path)
                      }}
                      className="p-0.5 rounded hover:opacity-60 shrink-0"
                      style={{ color: 'var(--text-tertiary)' }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <button
                onClick={() => void chooseOpenFile()}
                className="px-2.5 py-1 rounded text-xs shrink-0 transition-opacity hover:opacity-70"
                style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
              >
                + 打开文件
              </button>
            </div>

            {(runStatus !== 'idle' || runMessage || runError) && (
              <div
                className="px-3 py-1.5 border-b shrink-0 flex items-center gap-2 text-xs"
                style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
              >
                {(runStatus === 'running' || runStatus === 'queued') && (
                  <span
                    className="inline-block w-3 h-3 border-2 border-t-transparent rounded-full animate-spin shrink-0"
                    style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
                  />
                )}
                <span
                  className="truncate"
                  style={{
                    color: runError ? 'var(--danger)' : 'var(--text-secondary)',
                  }}
                  title={runError || runMessage}
                >
                  {runError || runMessage}
                </span>
              </div>
            )}

            {activeTab ? (
              <>
                <div
                  className="px-3 py-1.5 border-b shrink-0 flex items-center justify-between gap-2"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span
                    className="text-xs font-mono truncate"
                    style={{ color: 'var(--text-tertiary)' }}
                    title={activeTab.path}
                  >
                    {activeTab.path}
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                      {activeTab.saving
                        ? '保存中…'
                        : activeTab.dirty
                          ? '编辑中…'
                          : '已自动保存'}
                    </span>
                    <button
                      onClick={() => handleTabSaveNow(activeTab.path)}
                      className="px-2 py-1 rounded text-xs transition-opacity hover:opacity-70"
                      style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                    >
                      保存
                    </button>
                    <button
                      onClick={() => setHistoryPath(activeTab.path)}
                      className="px-2 py-1 rounded text-xs transition-opacity hover:opacity-70"
                      style={{ background: 'var(--card-bg)', color: 'var(--text-secondary)' }}
                    >
                      历史版本
                    </button>
                  </div>
                </div>
                <textarea
                  value={activeTab.content}
                  onChange={(e) => handleTabChange(activeTab.path, e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                      e.preventDefault()
                      handleTabSaveNow(activeTab.path)
                    }
                  }}
                  spellCheck={false}
                  className="flex-1 w-full min-h-0 p-4 text-sm font-mono resize-none outline-none select-text"
                  style={{ background: 'var(--bg)', color: 'var(--text)' }}
                />
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 px-4 text-center">
                <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                  编辑文档页面
                </div>
                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                  AI 修改或新建的文档会自动出现在顶部标签页；也可以点「打开文件」手动打开工作区文档编辑
                </div>
              </div>
            )}
          </section>
        </>
      )}

      {picker && ws && (
        <FilePickerModal
          wsPath={ws}
          title={picker === 'input' ? '选择输入文档' : '打开编辑文档'}
          onSelect={(rel) => void handlePick(rel)}
          onClose={() => setPicker('')}
        />
      )}
      {historyPath && ws && (
        <HistoryDrawer
          wsPath={ws}
          filePath={historyPath}
          onClose={() => setHistoryPath('')}
          onRestored={handleRestored}
        />
      )}
    </div>
  )
}
