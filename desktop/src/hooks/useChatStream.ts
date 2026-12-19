// 聊天流式收发逻辑（从 ChatPage 抽出，行为不变）
// 负责：历史消息加载、崩溃恢复检测、流式发送/停止、权限响应、本次会话用量
import { useEffect, useRef, useState, useCallback } from 'react'
import { useStore, getActiveModel, type AppConfig, type AppState, type Choice } from '../store'
import {
  chatStream,
  fetchMessages,
  respondPermission,
  getResumeStatus,
  discardResume,
  type ResumeStatus,
  type SessionUsageSummary,
} from '../api'
import type { PermissionState } from '../components/chat/PermissionDialog'

interface Options {
  config: AppConfig
  actions: AppState
  onBrowserUrl: (url: string) => void
}

export function useChatStream({ config, actions, onBrowserUrl }: Options) {
  const {
    addMessage,
    setMessages,
    appendToken,
    updateLastMessage,
    appendToolStep,
    updateLastToolStep,
    finalizeRunningTools,
    setStreaming,
    setConfig,
  } = actions

  const [sessionUsage, setSessionUsage] = useState<SessionUsageSummary | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const stoppedByUserRef = useRef(false)
  // 懒生成 sessionId 时置 true，让历史加载 effect 跳过本次，避免返回 [] 清空刚发的消息
  const justGeneratedRef = useRef(false)
  // 记录已加载过历史的 sessionId，做幂等守卫，挡 StrictMode 双触发与无关重渲染
  const lastLoadedSidRef = useRef<string | null>(null)
  const [resumeInfo, setResumeInfo] = useState<ResumeStatus | null>(null)
  const [permission, setPermission] = useState<PermissionState | null>(null)
  const [rememberChoice, setRememberChoice] = useState(false)

  // 流式 token 按动画帧批处理：一帧最多一次 store 更新/重渲染，避免逐 token 抖动
  const tokenBufferRef = useRef('')
  const tokenRafRef = useRef<number | null>(null)
  const cancelTokenBuffer = useCallback(() => {
    if (tokenRafRef.current != null) {
      cancelAnimationFrame(tokenRafRef.current)
      tokenRafRef.current = null
    }
    tokenBufferRef.current = ''
  }, [])
  const flushTokenBuffer = useCallback(() => {
    if (tokenRafRef.current != null) {
      cancelAnimationFrame(tokenRafRef.current)
      tokenRafRef.current = null
    }
    const buffered = tokenBufferRef.current
    tokenBufferRef.current = ''
    if (buffered) appendToken(buffered)
  }, [appendToken])
  const queueToken = useCallback(
    (chunk: string) => {
      tokenBufferRef.current += chunk
      if (tokenRafRef.current != null) return
      tokenRafRef.current = requestAnimationFrame(() => {
        tokenRafRef.current = null
        const buffered = tokenBufferRef.current
        tokenBufferRef.current = ''
        if (buffered) appendToken(buffered)
      })
    },
    [appendToken]
  )
  useEffect(() => cancelTokenBuffer, [cancelTokenBuffer])

  // 加载历史消息：懒生成 sessionId 时跳过；同 sessionId 幂等
  useEffect(() => {
    if (justGeneratedRef.current) {
      justGeneratedRef.current = false
      lastLoadedSidRef.current = config.sessionId
      return
    }
    if (config.memoryMode === 'off') {
      lastLoadedSidRef.current = null
      return
    }
    if (!config.sessionId) return
    if (lastLoadedSidRef.current === config.sessionId) return
    lastLoadedSidRef.current = config.sessionId
    fetchMessages(config.sessionId)
      .then((msgs) => {
        setMessages(msgs)
      })
      .catch(() => {})
  }, [config.sessionId, config.memoryMode, setMessages])

  // 崩溃恢复检测
  useEffect(() => {
    if (config.memoryMode === 'off' || !config.sessionId) return
    let cancelled = false
    getResumeStatus(config.sessionId)
      .then((info) => {
        if (!cancelled) setResumeInfo(info && info.resume_available ? info : null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [config.sessionId, config.memoryMode])

  // 切换会话时清零用量展示
  useEffect(() => {
    setSessionUsage(null)
  }, [config.sessionId])

  const sendMessage = async (
    text: string,
    opts?: { resume?: boolean; extraSystemPrompt?: string }
  ) => {
    if (!text.trim() || actions.streaming) return
    const activeModel = getActiveModel(config)
    const resume = opts?.resume === true
    if (resume) setResumeInfo(null)
    let sid = config.sessionId
    if (!sid) {
      sid = crypto.randomUUID()
      justGeneratedRef.current = true
      setConfig({ sessionId: sid })
    }
    addMessage({ role: 'user', content: text })
    addMessage({ role: 'assistant', content: '' })
    setStreaming(true)
    stoppedByUserRef.current = false
    const controller = new AbortController()
    abortRef.current = controller
    const IDLE_TIMEOUT_MS = 120_000
    let timeout = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    const resetIdleTimeout = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
    }
    try {
      const stream = chatStream(
        {
          message: text,
          session_id: sid,
          config: {
            provider: activeModel?.provider ?? '',
            base_url: activeModel?.baseUrl ?? '',
            api_key: activeModel?.apiKey ?? '',
            model: activeModel?.model ?? '',
            temperature: config.temperature,
            workspace: config.workspace,
            active_skills: config.activeSkills,
            expert_id: config.expertId,
            expert_auto_evolve: config.expertAutoEvolve,
            system_prompt: [config.systemPrompt, opts?.extraSystemPrompt]
              .filter(Boolean)
              .join('\n'),
            memory_mode: config.memoryMode,
            memory_turns: config.memoryTurns,
            contextWindow: config.contextWindow,
            context_mode: config.contextMode || 'auto',
            permission_mode: config.permissionMode,
            resume,
          },
        },
        controller.signal
      )
      let fullContent = ''
      let choices: Choice[] | undefined
      for await (const event of stream) {
        resetIdleTimeout()
        if (event.type === 'retry') {
          // 后端重试：丢弃本次失败尝试已流出的文字，保留之前轮次的内容与工具结果
          cancelTokenBuffer()
          if (typeof event.keep_chars === 'number') {
            fullContent = fullContent.slice(0, event.keep_chars)
            updateLastMessage(fullContent)
          }
          console.warn(
            `[stream] retry #${event.attempt} in ${event.delay_ms}ms: ${event.reason || 'unknown error'}`
          )
        } else if (event.type === 'token') {
          fullContent += event.content
          queueToken(event.content)
        } else if (event.type === 'choices') choices = event.choices
        else if (event.type === 'tool_start') {
          appendToolStep({ name: event.name, args: event.args, status: 'running' })
          if ((event.name === 'web_fetch' || event.name === 'open_browser') && event.args?.url) {
            onBrowserUrl(String(event.args.url))
          }
        } else if (event.type === 'tool_end')
          updateLastToolStep({ result: event.result, ok: event.ok, status: 'done' })
        else if (event.type === 'session') {
          if (!sid) {
            sid = event.session_id
            setConfig({ sessionId: sid })
          }
        } else if (event.type === 'permission_request') {
          setPermission({
            requestId: event.request_id,
            name: event.name,
            args: event.args,
            reason: event.reason,
          })
          setRememberChoice(false)
        } else if (event.type === 'done') {
          setSessionUsage(event.usage ?? null)
        } else if (event.type === 'error') throw new Error(event.message)
      }
      cancelTokenBuffer()
      const stripped = fullContent.replace(/```choices\n[\s\S]*?\n```\n?/g, '').trim()
      updateLastMessage(stripped, choices)
    } catch (e: unknown) {
      // 已被"新对话/新请求"取代的旧流：不再改当前消息状态（避免旧内容写进新会话）
      if (abortRef.current !== controller) return
      flushTokenBuffer()
      finalizeRunningTools()
      const isAbort = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message))
      if (isAbort) {
        if (stoppedByUserRef.current) {
          const partial = useStore.getState().messages.at(-1)?.content || ''
          updateLastMessage(partial + (partial ? '\n\n' : '') + '_(已停止)_')
        } else {
          updateLastMessage('错误: 响应超时（长时间未收到数据），请检查模型配置或网络')
        }
      } else {
        updateLastMessage(`错误: ${e instanceof Error ? e.message : String(e)}`)
      }
    } finally {
      clearTimeout(timeout)
      cancelTokenBuffer()
      if (abortRef.current === controller) {
        abortRef.current = null
        setStreaming(false)
      }
    }
  }

  const handleStop = () => {
    stoppedByUserRef.current = true
    abortRef.current?.abort()
  }

  // 开新对话：中止当前流并丢弃缓冲，避免旧 token 写入新会话
  const abortForNewSession = useCallback(() => {
    cancelTokenBuffer()
    if (abortRef.current) {
      stoppedByUserRef.current = true
      abortRef.current.abort()
    }
  }, [cancelTokenBuffer])

  const handlePermission = async (allow: boolean) => {
    const p = permission
    if (!p) return
    setPermission(null)
    setRememberChoice(false)
    try {
      await respondPermission(p.requestId, allow, rememberChoice)
    } catch {
      // 响应失败：后端 60s 超时会按模式回退（default→deny），忽略
    }
  }

  const handleResume = () => {
    sendMessage('（恢复会话）请从上次中断的地方继续，完成未完成的工作。', { resume: true })
  }

  const handleDiscardResume = async () => {
    if (config.sessionId) await discardResume(config.sessionId)
    setResumeInfo(null)
  }

  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage
  const handleChoiceSelect = useCallback((id: string) => {
    sendMessageRef.current(`我选择 ${id}`)
  }, [])

  return {
    sessionUsage,
    permission,
    rememberChoice,
    setRememberChoice,
    resumeInfo,
    sendMessage,
    handleStop,
    abortForNewSession,
    handlePermission,
    handleResume,
    handleDiscardResume,
    handleChoiceSelect,
  }
}
