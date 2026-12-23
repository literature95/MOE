import { useEffect, useRef, useState } from 'react'
import {
  fetchSessions,
  fetchMemoryUsage,
  deleteSession,
  importSession,
  renameSession,
  searchSessions,
  formatCost,
  formatTokens,
  type SessionInfo,
  type SearchHit,
} from '../../api'
import { type AppConfig } from '../../store'
import { SelfImprovingErmModal } from '../SelfImprovingErmModal'

const PAGE_SIZE = 20

export interface MemoryTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

export function MemoryTab({ config, setConfig }: MemoryTabProps) {
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [hasMore, setHasMore] = useState(false)
  // 正在重命名的会话 id（非空即处于编辑态）
  const [renamingId, setRenamingId] = useState('')
  const [renameValue, setRenameValue] = useState('')
  // 重命名输入框引用：进入编辑态时自动聚焦
  const renameInputRef = useRef<HTMLInputElement>(null)
  // capacity_bytes 来自后端（单会话 1MB / 全局 N*1MB），不再硬编码，保证与 MemoryRing 同源同步
  const [usage, setUsage] = useState({ percent: 0, used_bytes: 0, capacity_bytes: 1048576 })
  // 隐藏的文件选择 input：导入记忆时触发 click()
  const fileInputRef = useRef<HTMLInputElement>(null)
  // T1.5 全文搜索：query 状态 + 结果列表
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<SearchHit[] | null>(null)
  const [ermOpen, setErmOpen] = useState(false)

  const loadSessions = async (reset: boolean) => {
    try {
      const list = await fetchSessions(PAGE_SIZE, reset ? 0 : sessions.length)
      setSessions((prev) => (reset ? list : [...prev, ...list]))
      setHasMore(list.length === PAGE_SIZE)
    } catch {
      /* 忽略拉取失败 */
    }
  }

  useEffect(() => {
    if (config.memoryMode !== 'off') {
      loadSessions(true)
      fetchMemoryUsage(config.sessionId)
        .then(setUsage)
        .catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.memoryMode, config.sessionId])

  const loadSession = async (id: string) => {
    // 仅切换 sessionId，ChatPage 的 useEffect 会自动重载历史消息，无需整页刷新
    setConfig({ sessionId: id })
  }

  const refreshSessions = () => {
    loadSessions(true)
    fetchMemoryUsage(config.sessionId)
      .then(setUsage)
      .catch(() => {})
  }

  // 进入重命名编辑态
  const startRename = (s: SessionInfo) => {
    setRenamingId(s.id)
    setRenameValue(s.id)
    // 下一帧聚焦，等待编辑态渲染完成
    requestAnimationFrame(() => renameInputRef.current?.focus())
  }

  const submitRename = async () => {
    const id = renamingId
    const name = renameValue.trim()
    setRenamingId('')
    if (!id || !name || name === id) return
    try {
      const newId = await renameSession(id, name)
      // 重命名的是当前会话 → 同步更新 sessionId，避免指向已消失的旧文件
      if (config.sessionId === id) {
        setConfig({ sessionId: newId })
      }
      refreshSessions()
    } catch (err) {
      alert(`重命名失败: ${err instanceof Error ? err.message : String(err)}`)
      refreshSessions()
    }
  }

  // 导入记忆：点击 → 弹文件选择 → 读 JSON → POST 落盘为新会话 → 刷新列表并切到新会话
  const handleImportClick = () => {
    fileInputRef.current?.click()
  }

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      if (!Array.isArray(parsed)) {
        alert('文件格式错误：应为消息数组 JSON')
        return
      }
      const newId = await importSession(parsed)
      refreshSessions()
      // 自动切到导入的会话，立即可见
      loadSession(newId)
    } catch (err) {
      alert(`导入失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      // 重置 value，允许重复选择同一文件
      e.target.value = ''
    }
  }

  // 删除会话：阻止冒泡（不触发 loadSession），确认后调后端抹除，刷新列表
  const handleDelete = async (e: React.MouseEvent, sessionId: string) => {
    e.stopPropagation()
    if (!confirm('确定删除该会话？此操作不可撤销。')) return
    try {
      await deleteSession(sessionId)
      // 删除的是当前会话 → 清空 sessionId，避免指向已删除文件
      if (config.sessionId === sessionId) {
        setConfig({ sessionId: '' })
      }
      refreshSessions()
    } catch (err) {
      alert(`删除失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // 全文搜索：≥2 字符才请求；空输入清空结果恢复会话列表
  const runSearch = async (q: string) => {
    setSearchQuery(q)
    if (q.trim().length < 2) {
      setSearchResults(null)
      return
    }
    try {
      setSearchResults(await searchSessions(q.trim()))
    } catch {
      setSearchResults([])
    }
  }

  const capKB = Math.round(usage.capacity_bytes / 1024)

  return (
    <div className="space-y-3">
      <div
        className="p-3 rounded-xl border text-xs"
        style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="font-medium flex items-center gap-1.5" style={{ color: 'var(--text)' }}>
              <span
                className="w-2 h-2 rounded-full inline-block"
                style={{ background: '#a882ff' }}
              />
              Self-Improving 记忆关系图谱
            </div>
            <div className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
              ERM 实体关系只读审计：节点按 HOT/WARM/COLD/Pending 着色，边表达 scoped_to / derived_from / overrides / inherited 关系。
            </div>
          </div>
          <button
            onClick={() => setErmOpen(true)}
            className="shrink-0 px-2.5 py-1.5 rounded-lg font-medium"
            style={{ background: 'rgba(168,130,255,0.16)', color: 'var(--accent)' }}
          >
            ERM 关系图
          </button>
        </div>
      </div>
      {ermOpen && <SelfImprovingErmModal onClose={() => setErmOpen(false)} />}
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          选择记忆
        </div>
        <div className="flex gap-2">
          {(['off', 'basic', 'summary'] as const).map((mode) => (
            <button
              key={mode}
              onClick={() => setConfig({ memoryMode: mode })}
              className={`flex-1 py-2 rounded-xl text-xs font-medium transition-all ${config.memoryMode === mode ? 'text-white' : 'opacity-60'}`}
              style={{
                background: config.memoryMode === mode ? 'var(--accent)' : 'var(--card-bg)',
                color: config.memoryMode === mode ? '#fff' : 'var(--text)',
                border: config.memoryMode === mode ? 'none' : '1px solid var(--border)',
              }}
            >
              {{ off: '无', basic: '对话', summary: '总结' }[mode]}
            </button>
          ))}
        </div>
      </div>
      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          上下文窗口（token）
        </div>
        <input
          type="number"
          min={1024}
          step={1024}
          value={config.contextWindow ?? ''}
          placeholder="留空自动（按模型推导）"
          onChange={(e) => {
            const v = e.target.value.trim()
            const n = v === '' ? undefined : Math.max(1024, Number(v))
            setConfig({ contextWindow: n })
          }}
          className="w-full px-3 py-2 rounded-xl text-xs outline-none"
          style={{
            background: 'var(--card-bg)',
            color: 'var(--text)',
            border: '1px solid var(--border)',
          }}
        />
        <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
          长会话接近上限时自动压缩历史。留空则按当前模型自动推导。
        </div>
      </div>
      {config.memoryMode !== 'off' && (
        <>
          {usage.used_bytes > 0 && (            <div
              className="text-xs p-2 rounded-lg flex items-center gap-2"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              <span>记忆容量:</span>
              <div className="flex-1 h-2 rounded-full" style={{ background: 'var(--bg-tertiary)' }}>
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${Math.min(usage.percent, 100)}%`,
                    background:
                      usage.percent >= 90
                        ? 'var(--danger)'
                        : usage.percent >= 70
                          ? '#f59e0b'
                          : 'var(--accent)',
                  }}
                />
              </div>
              <span className="shrink-0">
                {Math.round(usage.used_bytes / 1024)}KB/{capKB}KB
              </span>
            </div>
          )}
          {sessions.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  历史会话
                </div>
                <button
                  onClick={handleImportClick}
                  className="text-xs opacity-60 hover:opacity-100 transition-all"
                  style={{ color: 'var(--text-tertiary)' }}
                  title="从 JSON 文件导入会话记忆"
                >
                  + 导入记忆
                </button>
              </div>
              {/* T1.5 全文搜索框：≥2 字符即搜索全部会话内容（含工具调用参数） */}
              <input
                value={searchQuery}
                onChange={(e) => void runSearch(e.target.value)}
                placeholder="搜索历史会话内容…"
                className="w-full px-2.5 py-1.5 rounded-lg text-xs outline-none mb-2"
                style={{
                  background: 'var(--card-bg)',
                  color: 'var(--text)',
                  border: '1px solid var(--border)',
                }}
              />
              {searchResults !== null ? (
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  {searchResults.length === 0 && (
                    <div className="text-xs px-2.5 py-2 opacity-60" style={{ color: 'var(--text-tertiary)' }}>
                      无匹配会话
                    </div>
                  )}
                  {searchResults.map((h) => (
                    <button
                      key={h.sessionId}
                      onClick={() => loadSession(h.sessionId)}
                      className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-all opacity-80 hover:opacity-100"
                      style={{
                        background: 'var(--card-bg)',
                        border: '1px solid var(--border)',
                        color: 'var(--text)',
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span className="truncate">{h.sessionId.slice(0, 12)}...</span>
                        <span className="text-[10px] opacity-60">
                          {h.turnCount} 轮 · {h.matchCount} 次 · {h.updatedAt}
                        </span>
                      </div>
                      <div className="text-[10px] leading-4 opacity-70 mt-0.5 break-all">{h.snippet}</div>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="space-y-1 max-h-40 overflow-y-auto">
                {sessions.map((s) => {
                  const active = config.sessionId === s.id
                  const renaming = renamingId === s.id
                  return (
                    <div key={s.id} className="relative group">
                      {renaming ? (
                        <input
                          ref={renameInputRef}
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void submitRename()
                            if (e.key === 'Escape') setRenamingId('')
                          }}
                          onBlur={() => void submitRename()}
                          className="w-full px-2.5 py-1.5 rounded-lg text-xs outline-none"
                          style={{
                            background: 'var(--card-bg)',
                            color: 'var(--text)',
                            border: '1px solid var(--accent)',
                          }}
                          placeholder="新名称"
                        />
                      ) : (
                        <button
                          onClick={() => loadSession(s.id)}
                          className={`w-full text-left px-2.5 py-1.5 pr-7 rounded-lg text-xs transition-all ${active ? 'text-white' : 'opacity-70 hover:opacity-100'}`}
                          style={{
                            background: active ? 'var(--accent)' : 'var(--card-bg)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <div className="flex items-center justify-between">
                            <span className="truncate">{s.id.slice(0, 12)}...</span>
                            <span className="text-[10px] opacity-60">
                              {s.usage ? `${formatTokens(s.usage.total_tokens)} tok${formatCost(s.usage.cost_usd)}` : ''}
                              {!s.usage && s.size ? `${Math.round(s.size / 1024)}KB` : ''}
                            </span>
                          </div>
                          <div className="text-[10px] opacity-60">{s.updated_at}</div>
                        </button>
                      )}
                      {/* 操作按钮组：✎ 重命名 / ✕ 删除；重命名编辑态隐藏 */}
                      {!renaming && (
                        <>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              startRename(s)
                            }}
                            className="absolute top-1.5 right-5 w-4 h-4 rounded text-xs opacity-0 group-hover:opacity-70 hover:!opacity-100 flex items-center justify-center transition-all"
                            style={{ color: active ? '#fff' : 'var(--text-tertiary)' }}
                            title="重命名会话"
                          >
                            ✎
                          </button>
                          <button
                            onClick={(e) => handleDelete(e, s.id)}
                            className="absolute top-1.5 right-1.5 w-4 h-4 rounded text-xs opacity-0 group-hover:opacity-70 hover:!opacity-100 flex items-center justify-center transition-all"
                            style={{ color: active ? '#fff' : 'var(--text-tertiary)' }}
                            title="删除会话"
                          >
                            ✕
                          </button>
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
              )}
              {hasMore && (
                <button
                  onClick={() => loadSessions(false)}
                  className="w-full mt-1 py-1.5 rounded-lg text-xs transition-all opacity-60 hover:opacity-100"
                  style={{
                    background: 'var(--card-bg)',
                    color: 'var(--text)',
                    border: '1px solid var(--border)',
                  }}
                >
                  加载更多会话
                </button>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={handleFileChange}
              />
            </div>
          )}
        </>
      )}
      <div
        className="text-xs p-2 rounded-lg"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
      >
        {config.memoryMode === 'off' && '每次对话独立，不保留上下文。'}
        {config.memoryMode === 'basic' &&
          `文件容量 1MB，超出后自动丢弃最早的消息。当前 ${Math.round(usage.used_bytes / 1024)}KB / ${capKB}KB`}
        {config.memoryMode === 'summary' && `文件容量 1MB，超出后自动总结压缩。`}
      </div>
    </div>
  )
}
