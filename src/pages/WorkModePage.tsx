import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import {
  ensureWorkInputDoc,
  fetchFileContent,
  fetchFileTree,
  fetchWorkAsset,
  isLegacyWorkInputTemplate,
  saveFileContent,
  saveWorkAsset,
  saveWorkFile,
  toWorkspaceRelPath,
  workStream,
} from '../api'
import { useResizablePanel } from '../hooks/useResizablePanel'
import FilePickerModal from '../components/work/FilePickerModal'
import HistoryDrawer from '../components/work/HistoryDrawer'
import { EnvironmentPanel } from '../components/workspace/EnvironmentPanel'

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
  /** 图片文件预览标签页（不可编辑） */
  kind?: 'text' | 'image'
  dataUrl?: string
}

type RunStatus = 'idle' | 'running' | 'queued' | 'error'
type InputStatus = 'idle' | 'saving' | 'saved' | 'error'

const INPUT_SAVE_DEBOUNCE_MS = 600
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

const LOCAL_IMAGE_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/bmp'
const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i
const PREVIEW_IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i
const DRAG_FILE_MIME = 'application/x-moe-work-file'

/** 文件引用文本：图片用 Markdown 图片（会作为截图附带），其他文件用 @file:路径 引用 */
function fileRefMarkdown(path: string): string {
  if (IMAGE_FILE_EXT_RE.test(path)) {
    const name = basenameOf(path)
    const target = /\s/.test(path) ? `<${path}>` : path
    return `![${name}](${target})`
  }
  return `@file:${path}`
}

/** 与后端 extractInputImageRefs 一致：提取输入文档中的本地图片引用路径 */
function extractLocalImageRefs(content: string): string[] {
  const refs: string[] = []
  let m: RegExpExecArray | null
  LOCAL_IMAGE_RE.lastIndex = 0
  while ((m = LOCAL_IMAGE_RE.exec(content)) !== null) {
    const p = m[1].trim()
    if (!p || /^(https?:|data:)/i.test(p)) continue
    if (!refs.includes(p)) refs.push(p)
  }
  return refs
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

/** 工作模式：左侧输入文档（自动保存，点击「立即运行」触发 AI），右侧编辑文档多标签页面（自动保存 + 历史版本） */
export default function WorkModePage({ config, setConfig, visible }: Props) {
  const ws = config.workspace || ''
  const inputPath = config.workInputPath || ''

  const [inputContent, setInputContent] = useState('')
  const [inputStatus, setInputStatus] = useState<InputStatus>('idle')
  const [inputTabs, setInputTabs] = useState<string[]>([])
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activePath, setActivePath] = useState('')
  const [runStatus, setRunStatus] = useState<RunStatus>('idle')
  const [runMessage, setRunMessage] = useState('')
  const [runError, setRunError] = useState('')
  const [picker, setPicker] = useState<'' | 'input'>('')
  const [historyPath, setHistoryPath] = useState('')
  const [wsError, setWsError] = useState('')
  const [analysisInfo, setAnalysisInfo] = useState<{
    mode: 'full' | 'incremental'
    reason: string
  } | null>(null)
  const [runWarning, setRunWarning] = useState('')
  const [assetUploading, setAssetUploading] = useState(false)
  const [imageThumbs, setImageThumbs] = useState<Record<string, string>>({})
  const [explorerOpen, setExplorerOpen] = useState(true)
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [webviewActive, setWebviewActive] = useState(false)
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0)

  const inputContentRef = useRef('')
  const inputPathRef = useRef('')
  const wsRef = useRef('')
  const lastWsRef = useRef(ws)
  const configRef = useRef(config)
  const tabsRef = useRef<Tab[]>([])
  const inputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tabTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const runningRef = useRef(false)
  const pendingRerunRef = useRef(false)
  const abortRef = useRef<AbortController | null>(null)
  const inputAreaRef = useRef<HTMLTextAreaElement | null>(null)
  const imageFileInputRef = useRef<HTMLInputElement | null>(null)
  const imageThumbsRef = useRef<Record<string, string>>({})
  const pendingThumbsRef = useRef<Set<string>>(new Set())

  inputContentRef.current = inputContent
  inputPathRef.current = inputPath
  wsRef.current = ws
  configRef.current = config
  tabsRef.current = tabs
  imageThumbsRef.current = imageThumbs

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
    setImageThumbs({})
    imageThumbsRef.current = {}
    pendingThumbsRef.current.clear()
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

  // 工作区变化（如在资源管理器中更换文件夹）时清空旧工作区的标签页与勾选
  useEffect(() => {
    if (lastWsRef.current === ws) return
    lastWsRef.current = ws
    for (const t of tabTimersRef.current.values()) clearTimeout(t)
    tabTimersRef.current.clear()
    setTabs([])
    setActivePath('')
    setSelectedFiles(new Set())
    setInputTabs(inputPathRef.current ? [inputPathRef.current] : [])
  }, [ws])

  // 当前输入文档不在标签列表时自动加入（如首次加载、系统选择器选定）
  useEffect(() => {
    if (!inputPath) return
    setInputTabs((prev) => (prev.includes(inputPath) ? prev : [...prev, inputPath]))
  }, [ws, inputPath])

  // 输入文档中的本地图片引用（用于缩略图预览）
  const inputImageRefs = extractLocalImageRefs(inputContent)
  const inputImageRefsKey = inputImageRefs.join('|')

  useEffect(() => {
    if (!ws || !inputImageRefsKey) return
    let alive = true
    for (const ref of inputImageRefsKey.split('|')) {
      if (!ref || imageThumbsRef.current[ref] !== undefined || pendingThumbsRef.current.has(ref)) {
        continue
      }
      pendingThumbsRef.current.add(ref)
      fetchWorkAsset(ws, ref)
        .then((url) => {
          pendingThumbsRef.current.delete(ref)
          if (alive) setImageThumbs((prev) => ({ ...prev, [ref]: url }))
        })
        .catch(() => {
          pendingThumbsRef.current.delete(ref)
        })
    }
    return () => {
      alive = false
    }
  }, [ws, inputImageRefsKey])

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

  // 从磁盘加载/刷新某个输出文档到标签页（图片走预览标签页，其余按文本打开）
  const loadTab = useCallback(async (path: string, activate: boolean, wsOverride?: string) => {
    const w = wsOverride || wsRef.current
    if (!w) return
    try {
      const timer = tabTimersRef.current.get(path)
      if (timer) {
        clearTimeout(timer)
        tabTimersRef.current.delete(path)
      }
      if (PREVIEW_IMAGE_RE.test(path)) {
        const dataUrl = await fetchWorkAsset(w, path)
        setTabs((prev) => {
          const idx = prev.findIndex((t) => t.path === path)
          if (idx >= 0) {
            return prev.map((t, i) =>
              i === idx
                ? { ...t, content: '', dirty: false, saving: false, kind: 'image', dataUrl }
                : t
            )
          }
          return [
            ...prev,
            { path, content: '', dirty: false, saving: false, kind: 'image', dataUrl },
          ]
        })
        if (activate) setActivePath(path)
        return
      }
      const content = await fetchFileContent(w, path)
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path)
        if (idx >= 0) {
          return prev.map((t, i) =>
            i === idx
              ? { ...t, content, dirty: false, saving: false, kind: 'text', dataUrl: undefined }
              : t
          )
        }
        return [...prev, { path, content, dirty: false, saving: false, kind: 'text' }]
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
    setRunWarning('')
    setAnalysisInfo(null)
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
            vision: (activeModel?.capabilities || []).includes('vision'),
          },
        },
        controller.signal
      )) {
        if (evt.type === 'status') {
          setRunMessage(evt.message)
        } else if (evt.type === 'analysis_mode') {
          setAnalysisInfo({ mode: evt.mode, reason: evt.reason })
        } else if (evt.type === 'warning') {
          setRunWarning(evt.message)
        } else if (evt.type === 'tool_start') {
          const target = String(evt.args?.path || '')
          if (evt.name === 'write_file' || evt.name === 'edit_file') {
            setRunMessage(`AI 正在${evt.name === 'write_file' ? '写入' : '编辑'} ${target}`)
          } else {
            setRunMessage(`AI 正在读取/检索 ${target || evt.name}`)
          }
        } else if (evt.type === 'file_changed') {
          await loadTab(evt.path, true)
          setExplorerRefreshKey((k) => k + 1)
        } else if (evt.type === 'done') {
          setExplorerRefreshKey((k) => k + 1)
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

  const saveInput = useCallback(async (): Promise<boolean> => {
    const w = wsRef.current
    const ip = inputPathRef.current
    if (!w || !ip) return false
    setInputStatus('saving')
    try {
      await saveFileContent(w, ip, inputContentRef.current)
      setInputStatus('saved')
      setRunError((prev) => (prev.startsWith('保存输入文档失败') ? '' : prev))
      return true
    } catch (e: unknown) {
      setInputStatus('error')
      setRunError(`保存输入文档失败：${errMsg(e)}`)
      return false
    }
  }, [])

  const handleInputChange = (value: string) => {
    setInputContent(value)
    inputContentRef.current = value
    setInputStatus('idle')
    if (inputTimerRef.current) clearTimeout(inputTimerRef.current)
    inputTimerRef.current = setTimeout(() => {
      inputTimerRef.current = null
      void saveInput()
    }, INPUT_SAVE_DEBOUNCE_MS)
  }

  /** 在输入框光标处插入若干行内容（自动补换行并恢复光标，触发自动保存） */
  const insertSnippets = (snippets: string[]) => {
    if (!snippets.length) return
    if (!inputPathRef.current) {
      setRunError('请先选择输入文档')
      return
    }
    const content = inputContentRef.current
    const el = inputAreaRef.current
    const start = el ? el.selectionStart : content.length
    const end = el ? el.selectionEnd : content.length
    const before = content.slice(0, start)
    const after = content.slice(end)
    const lead = before && !before.endsWith('\n') ? '\n' : ''
    const block = snippets.join('\n')
    const trail = after && !after.startsWith('\n') ? '\n' : ''
    const next = `${before}${lead}${block}${trail}${after}`
    const cursor = (before + lead + block).length
    handleInputChange(next)
    requestAnimationFrame(() => {
      const ta = inputAreaRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(cursor, cursor)
      }
    })
  }

  /** 把资源管理器拖拽/勾选的文件路径插入输入文档作为引用 */
  const insertFileRefs = (paths: string[]) => {
    if (!paths.length) return
    insertSnippets(paths.map(fileRefMarkdown))
  }

  /** 资源管理器勾选文件后的「插入引用」动作 */
  const handleSelectedToContext = () => {
    const paths = Array.from(selectedFiles)
    if (!paths.length) return
    insertFileRefs(paths)
    setSelectedFiles(new Set())
  }

  /** 资源管理器中点击文件：在右侧标签页打开（图片显示预览，文本可编辑） */
  const handleExplorerFileSelect = (path: string) => {
    void loadTab(path, true)
  }

  /** 文件树右键重命名后：同步标签页、勾选集合、输入文档路径与历史抽屉 */
  const handleTreeFileRenamed = (oldRel: string, newRel: string) => {
    if (!newRel || newRel === oldRel) return
    const affected = (p: string) => p === oldRel || p.startsWith(`${oldRel}/`)
    const rewrite = (p: string) => {
      if (p === oldRel) return newRel
      if (p.startsWith(`${oldRel}/`)) return `${newRel}${p.slice(oldRel.length)}`
      return p
    }
    const timers = tabTimersRef.current
    const pendingSaves: Array<{ path: string; content: string }> = []
    for (const t of tabsRef.current) {
      if (!affected(t.path)) continue
      const timer = timers.get(t.path)
      if (timer) clearTimeout(timer)
      timers.delete(t.path)
      if (t.dirty && t.kind !== 'image') {
        pendingSaves.push({ path: rewrite(t.path), content: t.content })
      }
    }
    setTabs((prev) => prev.map((t) => (affected(t.path) ? { ...t, path: rewrite(t.path) } : t)))
    setActivePath((prev) => rewrite(prev))
    setInputTabs((prev) => prev.map(rewrite))
    setSelectedFiles((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const p of prev) {
        const np = rewrite(p)
        if (np !== p) changed = true
        next.add(np)
      }
      return changed ? next : prev
    })
    if (historyPath && affected(historyPath)) setHistoryPath(rewrite(historyPath))
    if (inputPathRef.current && affected(inputPathRef.current)) {
      const nextInput = rewrite(inputPathRef.current)
      inputPathRef.current = nextInput
      setConfig({ workInputPath: nextInput })
    }
    for (const s of pendingSaves) void doSaveTab(s.path, s.content)
  }

  /** 文件树右键删除后：关闭对应标签页、清理勾选并处理输入文档 */
  const handleTreeFileDeleted = (rel: string) => {
    const affected = (p: string) => p === rel || p.startsWith(`${rel}/`)
    const timers = tabTimersRef.current
    for (const p of Array.from(timers.keys())) {
      if (!affected(p)) continue
      const timer = timers.get(p)
      if (timer) clearTimeout(timer)
      timers.delete(p)
    }
    const remaining = tabsRef.current.filter((t) => !affected(t.path))
    setTabs(remaining)
    if (affected(activePath)) {
      setActivePath(remaining.length ? remaining[remaining.length - 1].path : '')
    }
    setSelectedFiles((prev) => {
      const next = new Set(Array.from(prev).filter((p) => !affected(p)))
      return next.size === prev.size ? prev : next
    })
    if (historyPath && affected(historyPath)) setHistoryPath('')
    const remainingInputs = inputTabs.filter((p) => !affected(p))
    setInputTabs(remainingInputs)
    if (inputPathRef.current && affected(inputPathRef.current)) {
      const nextInput = remainingInputs[remainingInputs.length - 1] || ''
      inputPathRef.current = nextInput
      if (inputTimerRef.current) {
        clearTimeout(inputTimerRef.current)
        inputTimerRef.current = null
      }
      setConfig({ workInputPath: nextInput })
      if (!nextInput) setRunError(`输入文档 ${rel} 已删除，请重新选择输入文档`)
    }
  }

  /** 把图片文件保存到工作区 input-assets/ 并在输入框光标处插入 Markdown 引用 */
  const insertImages = async (files: File[]) => {
    const w = wsRef.current
    if (!w || !files.length) return
    setAssetUploading(true)
    setRunError('')
    try {
      const snippets: string[] = []
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue
        if (file.size > MAX_IMAGE_BYTES) {
          setRunError(`图片 ${file.name || ''} 超过 5MB 限制，未插入`)
          continue
        }
        try {
          const dataUrl = await readFileAsDataUrl(file)
          const saved = await saveWorkAsset(w, dataUrl)
          if (!saved.ok) {
            setRunError(`保存图片失败：${saved.error}`)
            continue
          }
          snippets.push(`![${file.name || '截图'}](${saved.path})`)
          setImageThumbs((prev) => {
            const next = { ...prev, [saved.path]: dataUrl }
            imageThumbsRef.current = next
            return next
          })
        } catch (e: unknown) {
          setRunError(`插入图片失败：${errMsg(e)}`)
        }
      }
      insertSnippets(snippets)
    } finally {
      setAssetUploading(false)
    }
  }

  const handleInputPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files || []).filter((f) =>
      f.type.startsWith('image/')
    )
    if (!files.length) return
    e.preventDefault()
    void insertImages(files)
  }

  const handleInputDrop = (e: DragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.dataTransfer?.files || []).filter((f) =>
      f.type.startsWith('image/')
    )
    if (files.length) {
      e.preventDefault()
      void insertImages(files)
      return
    }
    const refPath = e.dataTransfer?.getData(DRAG_FILE_MIME) || ''
    if (refPath) {
      e.preventDefault()
      insertFileRefs([refPath])
    }
  }

  const handleInputDragOver = (e: DragEvent<HTMLTextAreaElement>) => {
    const types = Array.from(e.dataTransfer?.types || [])
    if (types.includes('Files') || types.includes(DRAG_FILE_MIME)) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }

  const handleRunNow = async () => {
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
    }
    if (!inputPath) return
    const saved = await saveInput()
    if (saved) triggerRun()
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

  const handlePick = (rel: string) => {
    const mode = picker
    setPicker('')
    if (!ws) return
    if (mode === 'input') {
      void openInputDoc(rel)
    }
  }

  /** 打开输入文档标签：加入标签列表并切换，切换前先保存当前输入文档的未落盘改动 */
  const openInputDoc = async (rel: string) => {
    const target = rel.replace(/\\/g, '/')
    setInputTabs((prev) => (prev.includes(target) ? prev : [...prev, target]))
    if (target === inputPathRef.current) return
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
      const saved = await saveInput()
      if (!saved) return
    }
    inputPathRef.current = target
    setConfig({ workInputPath: target })
  }

  /** 点击输入文档标签切换 */
  const switchInputTab = (path: string) => {
    if (path === inputPathRef.current) return
    void openInputDoc(path)
  }

  /** 关闭输入文档标签：关闭当前标签时自动切到相邻标签，全部关闭后清空输入文档 */
  const closeInputTab = async (path: string) => {
    const closingActive = path === inputPathRef.current
    if (closingActive && inputTimerRef.current) {
      clearTimeout(inputTimerRef.current)
      inputTimerRef.current = null
      const saved = await saveInput()
      if (!saved) return
    }
    const idx = inputTabs.indexOf(path)
    const remaining = inputTabs.filter((p) => p !== path)
    setInputTabs(remaining)
    if (!closingActive) return
    const next = remaining[idx] || remaining[idx - 1] || ''
    inputPathRef.current = next
    if (!next) {
      setInputContent('')
      inputContentRef.current = ''
      setInputStatus('idle')
    }
    setConfig({ workInputPath: next })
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
    setRunWarning('')
    setAnalysisInfo(null)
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
          await openInputDoc(r.path)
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
    setRunWarning('')
    setAnalysisInfo(null)
    setRunMessage('')
    setRunStatus('idle')
    await ensureWorkInputDoc(dir).catch(() => null)
    setConfig({ workspace: dir, folderWorkspace: dir, workInputPath: base })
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
  const explorerConfig =
    ws && !config.folderWorkspace ? { ...config, folderWorkspace: ws } : config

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
          {/* 最左侧：资源管理器（支持拖拽文件到输入文档引用） */}
          {explorerOpen ? (
            <EnvironmentPanel
              config={explorerConfig}
              setConfig={setConfig}
              selectedFiles={selectedFiles}
              setSelectedFiles={setSelectedFiles}
              onFileSelect={handleExplorerFileSelect}
              onSelectedToContext={handleSelectedToContext}
              webviewActive={webviewActive}
              setWebviewActive={setWebviewActive}
              onClose={() => setExplorerOpen(false)}
              appendToInput={(text) => insertSnippets([text])}
              refreshKey={explorerRefreshKey}
              selectedActionLabel="插入引用"
              onInsertRef={(p) => insertFileRefs([p])}
              insertRefLabel="插入引用"
              onOpenHistory={(p) => setHistoryPath(p)}
              onFileRenamed={handleTreeFileRenamed}
              onFileDeleted={handleTreeFileDeleted}
            />
          ) : (
            <button
              onClick={() => setExplorerOpen(true)}
              className="shrink-0 border-r flex items-center justify-center px-1 text-[11px] cursor-pointer hover:opacity-70"
              style={{
                writingMode: 'vertical-rl',
                borderColor: 'var(--border)',
                background: 'var(--bg)',
                color: 'var(--text-tertiary)',
                letterSpacing: '2px',
              }}
              title="打开资源管理器"
            >
              资源管理器
            </button>
          )}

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
              className="border-b shrink-0 flex flex-col"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
            >
              {/* 输入文档标签页（与右侧编辑文档标签页样式一致） */}
              <div className="flex items-center gap-1">
                <div className="flex-1 flex items-center overflow-x-auto">
                  {inputTabs.map((path) => (
                    <div
                      key={path}
                      onClick={() => switchInputTab(path)}
                      className="flex items-center gap-1.5 px-3 py-2 text-xs cursor-pointer border-r shrink-0 max-w-[160px]"
                      style={{
                        borderColor: 'var(--border)',
                        background: path === inputPath ? 'var(--bg)' : 'transparent',
                        color: path === inputPath ? 'var(--text)' : 'var(--text-tertiary)',
                      }}
                      title={path}
                    >
                      <span className="truncate">{path.split('/').pop() || path}</span>
                      {path === inputPath && inputStatus === 'saving' && (
                        <span
                          className="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{ background: 'var(--accent)' }}
                          title="保存中"
                        />
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          void closeInputTab(path)
                        }}
                        className="p-0.5 rounded hover:opacity-60 shrink-0"
                        style={{ color: 'var(--text-tertiary)' }}
                        title="关闭标签"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={() => void chooseInputDoc()}
                    className="px-2 py-2 text-xs shrink-0 transition-opacity hover:opacity-70"
                    style={{ color: 'var(--text-secondary)' }}
                    title="打开输入文档"
                  >
                    ＋
                  </button>
                </div>
                <button
                  onClick={handleRunNow}
                  disabled={!inputPath || runStatus === 'running'}
                  className="mr-2 px-2 py-1 rounded text-xs text-white shrink-0 transition-opacity hover:opacity-80"
                  style={{
                    background: 'var(--accent)',
                    opacity: !inputPath || runStatus === 'running' ? 0.5 : 1,
                  }}
                >
                  立即运行
                </button>
              </div>
              {/* 输入文档工具栏与保存状态 */}
              <div
                className="flex items-center justify-between gap-2 px-3 py-1.5 border-t"
                style={{ borderColor: 'var(--border)' }}
              >
                <span className="text-[10px] truncate" style={{ color: 'var(--text-tertiary)' }}>
                  {!inputPath
                    ? '未选择输入文档'
                    : inputStatus === 'saving'
                      ? '保存中…'
                      : inputStatus === 'saved'
                        ? '已保存'
                        : inputStatus === 'error'
                          ? '保存失败'
                          : '自动保存，点击「立即运行」启动 AI'}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  <input
                    ref={imageFileInputRef}
                    type="file"
                    accept={IMAGE_ACCEPT}
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const files = Array.from(e.target.files || []).filter((f) =>
                        f.type.startsWith('image/')
                      )
                      e.target.value = ''
                      if (files.length) void insertImages(files)
                    }}
                  />
                  <button
                    onClick={() => imageFileInputRef.current?.click()}
                    disabled={!inputPath || assetUploading}
                    className="px-2 py-1 rounded text-xs transition-opacity hover:opacity-70"
                    style={{
                      background: 'var(--card-bg)',
                      color: 'var(--text-secondary)',
                      opacity: !inputPath || assetUploading ? 0.5 : 1,
                    }}
                    title="插入图片（也可直接粘贴或拖拽图片到输入框）"
                  >
                    {assetUploading ? '上传中…' : '插入图片'}
                  </button>
                </div>
              </div>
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
              <>
                {(analysisInfo || runWarning) && (
                  <div
                    className="px-3 py-1.5 border-b shrink-0 flex flex-col gap-1 text-[11px]"
                    style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                  >
                    {analysisInfo && (
                      <div style={{ color: 'var(--text-secondary)' }} title={analysisInfo.reason}>
                        本次分析：
                        <span style={{ color: 'var(--accent)' }}>
                          {analysisInfo.mode === 'incremental' ? '增量（仅处理改动）' : '全量'}
                        </span>
                        （{analysisInfo.reason}）
                      </div>
                    )}
                    {runWarning && (
                      <div style={{ color: '#d97706' }} title={runWarning}>
                        {runWarning}
                      </div>
                    )}
                  </div>
                )}
                {inputImageRefs.length > 0 && (
                  <div
                    className="px-3 py-1.5 border-b shrink-0 flex items-center gap-2 overflow-x-auto"
                    style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                  >
                    {inputImageRefs.map((ref) => (
                      <div key={ref} className="shrink-0" title={ref}>
                        {imageThumbs[ref] ? (
                          <img
                            src={imageThumbs[ref]}
                            alt={basenameOf(ref)}
                            className="h-12 w-auto max-w-[160px] object-cover rounded border"
                            style={{ borderColor: 'var(--border)' }}
                          />
                        ) : (
                          <div
                            className="h-12 px-2 flex items-center rounded border text-[10px] font-mono"
                            style={{
                              borderColor: 'var(--border)',
                              color: 'var(--text-tertiary)',
                            }}
                          >
                            {basenameOf(ref)}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <textarea
                  ref={inputAreaRef}
                  value={inputContent}
                  onChange={(e) => handleInputChange(e.target.value)}
                  onPaste={handleInputPaste}
                  onDrop={handleInputDrop}
                  onDragOver={handleInputDragOver}
                  placeholder="在这里输入编辑要求；点击「立即运行」启动 AI；可从左侧资源管理器拖拽文件到此处插入引用（图片会作为截图附带）"
                  spellCheck={false}
                  className="flex-1 w-full min-h-0 p-3 text-sm font-mono resize-none outline-none select-text"
                  style={{ background: 'var(--bg)', color: 'var(--text)' }}
                />
              </>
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
              activeTab.kind === 'image' ? (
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
                    <span className="text-[10px] shrink-0" style={{ color: 'var(--text-tertiary)' }}>
                      图片预览
                    </span>
                  </div>
                  <div
                    className="flex-1 min-h-0 overflow-auto flex items-center justify-center p-4"
                    style={{ background: 'var(--bg)' }}
                  >
                    {activeTab.dataUrl ? (
                      <img
                        src={activeTab.dataUrl}
                        alt={basenameOf(activeTab.path)}
                        className="max-w-full max-h-full object-contain rounded"
                        style={{
                          border: '1px solid var(--border)',
                          background: 'var(--bg-secondary)',
                        }}
                      />
                    ) : (
                      <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                        图片加载中…
                      </div>
                    )}
                  </div>
                </>
              ) : (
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
              )
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center gap-2 px-4 text-center">
                <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                  编辑文档页面
                </div>
                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                  AI 修改或新建的文档会自动出现在顶部标签页；也可以点击左侧资源管理器中的文件打开编辑
                </div>
              </div>
            )}
          </section>
        </>
      )}

      {picker && ws && (
        <FilePickerModal
          wsPath={ws}
          title="选择输入文档"
          onSelect={(rel) => handlePick(rel)}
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
