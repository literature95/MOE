// html世界的右侧浮动对话小窗口：按世界分开保存（会话 id = world-<世界 id>），
// 把当前世界的标题 / 大小 / 源路径 / 结构档案拼进系统提示，走 /api/chat 流式链路。
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ArrowRight,
  ArrowUp,
  Bookmark,
  Box,
  ChevronDown,
  Hand,
  Layers,
  Link2,
  Minus,
  Plus,
  Sparkles,
  Wand2,
} from 'lucide-react'
import { chatStream, fetchMessages, respondPermission } from '../api'
import SiriOrbCanvas from './SiriOrbCanvas'
import { getActiveModel, type AppConfig } from '../store'
import type { HtmlWorld, WorldStructure } from '../api-worlds'

interface DialogMsg {
  role: 'user' | 'assistant'
  content: string
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

/** 把底层网络错误翻成人话，其余原样返回 */
function niceChatError(raw: string): string {
  const s = raw || '请求失败'
  if (/fetch failed|ECONNREFUSED|Failed to fetch|network error/i.test(s)) {
    return `连不上模型服务：${s}（到「模型」页检查地址，或确认本地模型已启动）`
  }
  return s
}

/** 对话侧栏的上下文：告诉模型现在打开的是哪个世界、它的结构档案是什么 */
function worldContextPrompt(world: HtmlWorld | null, structure: WorldStructure | null, mode: string): string {
  if (!world) return ''
  const lines: string[] = [
    '你现在在 MoE 的「html世界」页里，用户正打开一个单文件 HTML 世界。',
    `当前世界：《${world.title}》（id ${world.id}，${fmtBytes(world.bytes)}${world.source ? `，源文件 ${world.source}` : ''}）。`,
  ]
  if (structure) {
    lines.push(`已学结构档案：${structure.summary}。`)
    if (structure.sceneObjects.length) lines.push(`场景对象：${structure.sceneObjects.join('、')}。`)
    if (structure.shaders.length) lines.push(`着色器线索：${structure.shaders.join('、')}。`)
    if (structure.groundPlanes.length) {
      lines.push(
        `地面平面：${structure.groundPlanes.map((g) => `${g.width}×${g.height} @ (${g.x},${g.y},${g.z})`).join('；')}。`
      )
    }
  } else {
    lines.push('这个世界还没有学习过结构（可在工具栏点「结构」学习）。')
  }
  lines.push(
    mode === '结构优先'
      ? '优先依据上面的结构档案回答，围绕场景对象、物理与时间轴给出可落地的修改方案，不要泛泛而谈。'
      : '回答围绕这个世界：解释它的结构/玩法，或给出具体的修改、扩展、仿制方案。优先直接回答，不要调用工具；需要代码就给可粘贴的片段。'
  )
  lines.push('用中文，简洁、具体。')
  return lines.join('\n')
}

const SUGGESTIONS = [
  { icon: Box, text: '帮我分析这个世界的 3D 结构与场景对象' },
  { icon: Sparkles, text: '给小镇加一条河和一座石桥' },
  { icon: Wand2, text: '做一个同类型的单文件 HTML 世界' },
  { icon: Layers, text: '把 3D 元素库扩充成中世纪建筑包' },
]
const CHIPS = ['结构解析', '场景扩展', '代码修改']
const CHIP_PROMPTS: Record<string, string> = {
  结构解析: '解析这个世界的结构：用了哪些引擎、场景对象分层、物理与时间轴怎么衔接？',
  场景扩展: '在不破坏现有底座的前提下，给这个世界扩展一组新场景元素，给出具体方案。',
  代码修改: '指向具体文件与位置，给出可以直接粘贴的修改代码。',
}
const FLOAT_SIZE_KEY = 'moe_world_dialog_float_size'
const DOCK_WIDTH_KEY = 'moe_world_dialog_dock_width'

function readFloatSize(): { w: number; h: number } {
  try {
    const raw = JSON.parse(localStorage.getItem(FLOAT_SIZE_KEY) || '{}')
    const w = Number(raw.w), h = Number(raw.h)
    if (w >= 320 && h >= 380) return { w, h }
  } catch (_e) { /* 用默认尺寸 */ }
  return { w: 480, h: 640 }
}
function readDockWidth(): number {
  try {
    const w = Number(localStorage.getItem(DOCK_WIDTH_KEY))
    if (w >= 300) return w
  } catch (_e) { /* 用默认宽度 */ }
  return 440
}

export default function WorldDialog({
  worldId,
  world,
  structure,
  config,
  onClose,
  offsetRight = 20,
  docked = false,
  onToggleDock,
  onToggleStructure,
  structureOpen = false,
}: {
  worldId: string
  world: HtmlWorld | null
  structure: WorldStructure | null
  config: AppConfig
  onClose: () => void
  /** 距离页面右侧的距离（浮窗模式下结构面板打开时左移让位） */
  offsetRight?: number
  /** 停靠右侧（占列全高）⇄ 浮动小窗 */
  docked?: boolean
  onToggleDock?: () => void
  onToggleStructure?: () => void
  structureOpen?: boolean
}) {
  const [msgs, setMsgs] = useState<DialogMsg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [seq, setSeq] = useState(0)
  const [mode, setMode] = useState('自动')
  const [menuOpen, setMenuOpen] = useState(false)
  const [linked, setLinked] = useState(true)
  const [floatSize, setFloatSize] = useState(readFloatSize)
  const [dockWidth, setDockWidth] = useState(readDockWidth)
  const [resizing, setResizing] = useState<'left' | 'corner' | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const sessionId = `world-${worldId}${seq ? `-${seq}` : ''}`

  // 切换世界时载入该世界的对话历史，并中止上一段还在跑的流
  useEffect(() => {
    setSeq(0)
    setMsgs([])
    setErr('')
    setBusy(false)
    let alive = true
    fetchMessages(`world-${worldId}`)
      .then((list) => {
        if (!alive) return
        const rows: DialogMsg[] = []
        for (const m of list) {
          if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()) {
            rows.push({ role: m.role, content: m.content })
          }
        }
        setMsgs(rows)
      })
      .catch(() => {
        /* 读不到历史就当新对话 */
      })
    return () => {
      alive = false
      abortRef.current?.abort()
    }
  }, [worldId])

  // 自动滚到底
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [msgs, busy])

  const stop = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  const newChat = useCallback(() => {
    abortRef.current?.abort()
    setSeq((n) => n + 1)
    setMsgs([])
    setErr('')
    setBusy(false)
    setMenuOpen(false)
  }, [])

  const send = useCallback(
    async (override?: string) => {
      const text = (override ?? input).trim()
      if (!text || busy || !worldId) return
      const activeModel = getActiveModel(config)
      if (!activeModel || !activeModel.model) {
        setErr('还没有配置模型：先到「模型」页添加一个可用模型。')
        return
      }
      setErr('')
      setInput('')
      setBusy(true)
      setMsgs((prev) => [...prev, { role: 'user', content: text }, { role: 'assistant', content: '' }])
      const controller = new AbortController()
      abortRef.current = controller
      try {
        const stream = chatStream(
          {
            message: text,
            session_id: sessionId,
            config: {
              provider: activeModel.provider || '',
              base_url: activeModel.baseUrl || '',
              api_key: activeModel.apiKey || '',
              model: activeModel.model,
              temperature: config.temperature ?? 0.7,
              workspace: '',
              active_skills: [],
              expert_id: '',
              system_prompt: [
                config.systemPrompt,
                linked ? worldContextPrompt(world, structure, mode) : '',
              ]
                .filter(Boolean)
                .join('\n\n'),
              memory_mode: 'off',
              contextWindow: config.contextWindow,
              context_mode: 'auto',
              // 只读：对话只聊世界，不让它改文件；确实要写/执行的工具一律自动拒绝
              permission_mode: 'plan',
              resume: false,
            },
          },
          controller.signal
        )
        for await (const evt of stream) {
          if (evt.type === 'token') {
            const piece = evt.content
            setMsgs((prev) => {
              const next = prev.slice()
              const last = next[next.length - 1]
              if (last && last.role === 'assistant') {
                next[next.length - 1] = { ...last, content: last.content + piece }
              }
              return next
            })
          } else if (evt.type === 'permission_request') {
            void respondPermission(evt.request_id, false, false)
          } else if (evt.type === 'error') {
            setErr(niceChatError(evt.message || ''))
          }
        }
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setErr(niceChatError(String((e as Error).message || e)))
      } finally {
        if (abortRef.current === controller) abortRef.current = null
        setBusy(false)
      }
    },
    [busy, config, input, linked, mode, sessionId, structure, world, worldId]
  )

  const insertRef = (token: string) => {
    setInput((prev) => (prev ? `${prev} ${token}` : token))
    inputRef.current?.focus()
  }

  // 拖拽调节：停靠态改宽度；浮窗态左边缘改宽度、右下角同时改宽高
  const startResize = (kind: 'left' | 'corner') => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const el = e.currentTarget
    // 指针拖进世界 iframe 时仍能收到 move：捕获到手柄元素
    try { el.setPointerCapture(e.pointerId) } catch (_err) { /* 忽略 */ }
    const container = el.closest('aside')?.parentElement
    const maxContainerW = container ? container.clientWidth : window.innerWidth
    const maxContainerH = container ? container.clientHeight : window.innerHeight
    const sx = e.clientX
    const sy = e.clientY
    const startW = docked ? dockWidth : floatSize.w
    const startH = floatSize.h
    const prevSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    setResizing(kind)
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - sx
      const dy = ev.clientY - sy
      if (docked) {
        const maxW = Math.max(300, Math.min(680, maxContainerW - 300))
        const w = Math.max(300, Math.min(maxW, startW - dx))
        setDockWidth(w)
        try { localStorage.setItem(DOCK_WIDTH_KEY, String(Math.round(w))) } catch (_err) { /* 忽略 */ }
      } else {
        const maxW = Math.max(320, Math.min(760, maxContainerW - offsetRight - 60))
        const maxH = Math.max(380, Math.min(maxContainerH - 48, 760))
        const w = Math.max(
          320,
          Math.min(maxW, startW + (kind === 'corner' ? dx : -dx))
        )
        const h = kind === 'corner' ? Math.max(380, Math.min(maxH, startH + dy)) : floatSize.h
        setFloatSize({ w, h })
        try { localStorage.setItem(FLOAT_SIZE_KEY, JSON.stringify({ w: Math.round(w), h: Math.round(h) })) } catch (_err) { /* 忽略 */ }
      }
    }
    const onUp = () => {
      try { el.releasePointerCapture(e.pointerId) } catch (_err) { /* 忽略 */ }
      setResizing(null)
      document.body.style.userSelect = prevSelect
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const iconBtn = 'w-7 h-7 rounded-lg flex items-center justify-center transition-colors'
  // 参考图两种状态：激活按钮为中性灰底 + 亮白图标，未激活为灰白描边
  const iconStyle = (on = false) => ({
    color: on ? '#f2f2f5' : '#8d8d96',
    background: on ? 'rgba(255,255,255,.14)' : 'transparent',
  })

  return (
    <aside
      className={docked
        ? 'relative z-30 flex flex-col shrink-0 border overflow-hidden'
        : 'absolute z-30 flex flex-col border overflow-hidden'}
      style={{
        ...(docked
          ? { width: dockWidth, height: '100%', margin: 0, borderRadius: '20px 0 0 20px' }
          : {
              right: offsetRight,
              bottom: 24,
              width: floatSize.w,
              height: floatSize.h,
              maxHeight: 'calc(100% - 48px)',
              borderRadius: 24,
            }),
        borderColor: 'rgba(255,255,255,.09)',
        background: '#141416',
        backgroundImage: 'radial-gradient(rgba(255,255,255,.055) 1px, transparent 1px)',
        backgroundSize: '18px 18px',
        boxShadow: '0 18px 48px rgba(0,0,0,.45)',
      }}
    >
      {/* 顶栏：新对话 + 工具图标 */}
      <div
        className="flex items-center gap-1 px-4 pt-3.5 pb-2.5 shrink-0 relative"
        style={{ borderBottom: '1px solid rgba(255,255,255,.06)' }}
      >
        <button
          onClick={() => setMenuOpen((v) => !v)}
          className="flex items-center gap-1 text-[13px] font-medium mr-auto px-1 py-1 rounded-md"
          style={{ color: '#eaeaee' }}
        >
          新对话
          <ChevronDown size={13} style={{ color: '#8d8d96' }} />
        </button>
        {menuOpen && (
          <div
            className="absolute left-4 top-11 z-40 rounded-xl p-1 min-w-[150px]"
            style={{ background: '#202024', border: '1px solid rgba(255,255,255,.1)' }}
          >
            <button
              onClick={newChat}
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] hover:bg-white/5"
              style={{ color: '#eaeaee' }}
            >
              清空当前对话
            </button>
            <button
              onClick={() => {
                onToggleStructure?.()
                setMenuOpen(false)
              }}
              className="w-full text-left px-2.5 py-1.5 rounded-lg text-[11px] hover:bg-white/5"
              style={{ color: '#eaeaee' }}
            >
              {structureOpen ? '收起结构档案' : '查看结构档案'}
            </button>
          </div>
        )}
        <button
          onClick={() => setLinked((v) => !v)}
          title={linked ? '已引用当前世界结构（点击取消）' : '引用当前世界结构（点击开启）'}
          className={iconBtn}
          style={iconStyle(linked)}
        >
          <Link2 size={15} />
        </button>
        <button
          onClick={() => onToggleDock?.()}
          title={docked ? '切换为浮窗' : '停靠到右侧'}
          className={iconBtn}
          style={iconStyle(docked)}
        >
          <svg width="15" height="15" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6">
            <rect x="2.5" y="3" width="13" height="12" rx="3" />
          </svg>
        </button>
        <button onClick={onClose} title="收起对话窗口" className={iconBtn} style={iconStyle()}>
          <Minus size={15} />
        </button>
      </div>

      {/* 消息区 / 欢迎态 */}
      <div ref={scrollRef} className="orb-scroll flex-1 overflow-y-auto px-4 py-3">
        {msgs.length === 0 && !busy && (
          <div className="flex flex-col items-center justify-center min-h-full py-3">
            <div style={{ marginBottom: 18, filter: 'drop-shadow(0 0 22px rgba(91,124,250,.4))' }}>
              <SiriOrbCanvas size={84} />
            </div>
            <div className="text-[17px] font-semibold tracking-tight mb-4" style={{ color: '#9b9ba4' }}>
              让 <span style={{ color: '#fff' }}>创作Agent</span> 辅助你的无限创意
            </div>
            <div className="w-full space-y-1">
              {SUGGESTIONS.map(({ icon: Icon, text }) => (
                <button
                  key={text}
                  onClick={() => void send(text)}
                  className="w-full flex items-center gap-2.5 px-2 py-2 rounded-lg text-left text-[13px] transition-colors hover:bg-white/5"
                  style={{ color: '#c4c4cc' }}
                >
                  <Icon size={16} style={{ color: '#8d8d96' }} />
                  <span className="flex-1 truncate">{text}</span>
                  <ArrowRight size={14} style={{ color: '#6e6e78' }} />
                </button>
              ))}
            </div>
            <div className="w-full flex items-center gap-2 mt-6">
              {CHIPS.map((c) => (
                <button
                  key={c}
                  onClick={() => {
                    setInput(CHIP_PROMPTS[c] || c)
                    inputRef.current?.focus()
                  }}
                  className="flex-1 px-2 py-1.5 rounded-lg text-[12px] border transition-colors hover:border-white/25"
                  style={{ background: 'rgba(255,255,255,.04)', borderColor: 'rgba(255,255,255,.1)', color: '#d4d4dc' }}
                >
                  {c}
                </button>
              ))}
            </div>
            <div className="mt-3 text-[10px]" style={{ color: '#6e6e78' }}>
              {world?.title || '当前世界'} · 对话按世界分开保存
            </div>
          </div>
        )}
        {msgs.length > 0 && (
          <div className="space-y-3">
            {msgs.map((m, i) => {
              const last = i === msgs.length - 1
              // 失败/中止后留下空的助手占位：不渲染成空气泡
              if (m.role === 'assistant' && !m.content && !(busy && last)) return null
              return (
                <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className="max-w-[88%] rounded-xl px-3 py-2 text-[12px] leading-relaxed whitespace-pre-wrap break-words"
                    style={
                      m.role === 'user'
                        ? { background: '#3b3b42', color: '#f4f4f6' }
                        : { background: 'rgba(255,255,255,.04)', color: '#e2e2e8', border: '1px solid rgba(255,255,255,.06)' }
                    }
                  >
                    {m.content || (m.role === 'assistant' && busy && last ? '…' : '')}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {err && (
        <div className="px-4 pb-1 text-[11px] break-words" style={{ color: 'var(--danger)' }}>
          {err}
        </div>
      )}

      {/* 底部输入区 */}
      <div className="px-3 pb-3 pt-1 shrink-0">
        <div
          className="rounded-xl border overflow-hidden"
          style={{ borderColor: 'rgba(255,255,255,.1)', background: 'rgba(255,255,255,.025)' }}
        >
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            rows={3}
            placeholder="问这个世界，或者 @ 引用结构 / 元素…"
            className="orb-scroll w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-[12px] outline-none"
            style={{ color: '#e8e8ee' }}
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            <button
              onClick={() => insertRef(structure ? `@${world?.title || '世界'}结构档案` : '@世界结构')}
              title="引用当前世界结构"
              className={iconBtn}
              style={iconStyle()}
            >
              <Plus size={15} />
            </button>
            <button onClick={() => insertRef('@场景对象')} title="引用场景对象" className={iconBtn} style={iconStyle()}>
              <Box size={15} />
            </button>
            <button onClick={() => insertRef('@3D元素库')} title="引用 3D 元素库" className={iconBtn} style={iconStyle()}>
              <Bookmark size={14} />
            </button>
            <button
              onClick={busy ? stop : () => inputRef.current?.focus()}
              title={busy ? '停止生成' : '聚焦输入'}
              className={iconBtn}
              style={iconStyle()}
            >
              <Hand size={14} />
            </button>
            <button
              onClick={() => setMode((m) => (m === '自动' ? '结构优先' : '自动'))}
              title="切换回答侧重"
              className="ml-auto flex items-center gap-0.5 text-[11px] px-1.5 py-1 rounded-md"
              style={{ color: '#9b9ba4' }}
            >
              {mode}
              <ChevronDown size={12} />
            </button>
            {busy ? (
              <button
                onClick={stop}
                title="停止"
                className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
                style={{ background: '#3b3b42', color: '#eaeaee' }}
              >
                <Minus size={15} />
              </button>
            ) : (
              <button
                onClick={() => void send()}
                disabled={!input.trim()}
                data-send="1"
                title="发送"
                aria-label="发送"
                className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-opacity"
                style={{ background: '#eaeaee', color: '#141416', opacity: input.trim() ? 1 : 0.35 }}
              >
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 拖拽调尺寸手柄 */}
      <div
        className={`orb-resize-left${resizing === 'left' ? ' on' : ''}`}
        onPointerDown={startResize('left')}
        title={docked ? '拖拽调节侧边栏宽度' : '拖拽调节宽度'}
      />
      {!docked && (
        <div
          className={`orb-resize-corner${resizing === 'corner' ? ' on' : ''}`}
          onPointerDown={startResize('corner')}
          title="拖拽调节弹窗大小"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="#b8c0cc" strokeWidth="1.2">
            <path d="M11 4L4 11M11 8L8 11" />
          </svg>
        </div>
      )}
    </aside>
  )
}
