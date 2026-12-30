// html世界的对话浮窗：按世界分开保存（会话 id = world-<世界 id>），
// 把当前世界的标题 / 大小 / 源路径 / 结构档案拼进系统提示，走 /api/chat 流式链路。
import { useCallback, useEffect, useRef, useState } from 'react'
import { chatStream, fetchMessages, respondPermission } from '../api'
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

/** 对话浮窗的上下文：告诉模型现在打开的是哪个世界、它的结构档案是什么 */
function worldContextPrompt(world: HtmlWorld | null, structure: WorldStructure | null): string {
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
    lines.push('这个世界还没有学习过结构（工具栏的「结构」按钮可以学）。')
  }
  lines.push(
    '回答围绕这个世界：解释它的结构/玩法，或给出具体的修改、扩展、仿制方案。优先直接回答，不要调用工具；需要代码就给可粘贴的片段。用中文，简洁、具体。'
  )
  return lines.join('\n')
}

export default function WorldDialog({
  worldId,
  world,
  structure,
  config,
  onClose,
  offsetRight = 16,
}: {
  worldId: string
  world: HtmlWorld | null
  structure: WorldStructure | null
  config: AppConfig
  onClose: () => void
  /** 右侧让出的宽度（结构面板打开时挪开，避免被挡住） */
  offsetRight?: number
}) {
  const [msgs, setMsgs] = useState<DialogMsg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const sessionId = `world-${worldId}`

  // 切换世界时载入该世界的对话历史，并中止上一段还在跑的流
  useEffect(() => {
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

  const send = useCallback(async () => {
    const text = input.trim()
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
            system_prompt: [config.systemPrompt, worldContextPrompt(world, structure)]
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
  }, [busy, config, input, sessionId, structure, world, worldId])

  return (
    <div
      className="absolute z-30 flex flex-col rounded-xl border overflow-hidden"
      style={{
        right: offsetRight,
        bottom: 16,
        width: 360,
        height: 460,
        maxHeight: 'calc(100% - 32px)',
        borderColor: 'var(--border)',
        background: 'var(--bg)',
        boxShadow: '0 12px 32px rgba(0,0,0,.28)',
      }}
    >
      <div
        className="flex items-center gap-2 px-3 py-2 border-b shrink-0"
        style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <div className="text-xs font-medium shrink-0">对话</div>
        <div className="text-[10px] truncate flex-1" style={{ color: 'var(--text-tertiary)' }}>
          {world?.title || ''}
        </div>
        <button
          onClick={onClose}
          title="收起对话"
          className="text-[11px] px-1 rounded"
          style={{ color: 'var(--text-tertiary)' }}
        >
          收起
        </button>
      </div>
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-2 space-y-2">
        {msgs.length === 0 && !busy && (
          <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            问点什么：这个世界是怎么搭的？怎么改它？怎么做一个同类型的？对话按世界分开保存。
          </div>
        )}
        {msgs.map((m, i) => {
          const last = i === msgs.length - 1
          // 失败/中止后留下空的助手占位：不渲染成空气泡
          if (m.role === 'assistant' && !m.content && !(busy && last)) return null
          return (
            <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <div
                className="max-w-[85%] rounded-lg px-2.5 py-1.5 text-[12px] leading-relaxed whitespace-pre-wrap break-words"
                style={
                  m.role === 'user'
                    ? { background: 'var(--accent)', color: '#fff' }
                    : { background: 'var(--bg-tertiary)', color: 'var(--text)' }
                }
              >
                {m.content || (m.role === 'assistant' && busy && last ? '…' : '')}
              </div>
            </div>
          )
        })}
      </div>
      {err && (
        <div className="px-3 pb-1 text-[11px] break-words" style={{ color: 'var(--danger)' }}>
          {err}
        </div>
      )}
      <div className="border-t p-2 flex items-end gap-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void send()
            }
          }}
          rows={2}
          placeholder="问这个世界…（Enter 发送，Shift+Enter 换行）"
          className="flex-1 resize-none rounded-lg px-2 py-1.5 text-[12px] outline-none"
          style={{
            background: 'var(--bg-secondary)',
            color: 'var(--text)',
            border: '1px solid var(--border)',
          }}
        />
        {busy ? (
          <button
            onClick={stop}
            className="px-2.5 py-1.5 rounded-lg text-xs shrink-0"
            style={{ background: 'var(--bg-tertiary)', color: 'var(--text)' }}
          >
            停止
          </button>
        ) : (
          <button
            onClick={() => void send()}
            disabled={!input.trim()}
            className="px-2.5 py-1.5 rounded-lg text-xs shrink-0"
            style={{ background: 'var(--accent)', color: '#fff', opacity: input.trim() ? 1 : 0.5 }}
          >
            发送
          </button>
        )}
      </div>
    </div>
  )
}
