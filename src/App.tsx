import { useEffect, useState } from 'react'
import { useStore, flushRemoteSave, type AppConfig, type ModelEntry } from './store'
import {
  checkHealth,
  fetchSkills,
  fetchProviders,
  fetchSessions,
  fetchExperts,
  compileExpert,
  type Skill,
  type ProviderInfo,
  type SessionInfo,
  type ExpertInfo,
} from './api'

import { loadRoles, bootstrapRoles, type Role } from './roles'
import ChatPage from './pages/ChatPage'

export default function App() {
  const { dark, backendReady, setBackendReady, config, setConfig, bootstrapped, bootstrapConfig } =
    useStore()
  // 启动向导只在首次（未完成引导且没有任何模型）自动弹出；
  // 已完成引导或已有模型配置时直接进入主界面，不再每次启动都挡住用户。
  const [setupDismissed, setSetupDismissed] = useState(false)
  const bootReady = backendReady && bootstrapped
  const showSetup =
    bootReady && !config.setupCompleted && config.models.length === 0 && !setupDismissed

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      while (!cancelled) {
        const ok = await checkHealth()
        if (ok) {
          setBackendReady(true)
          return
        }
        // 快速轮询（250ms）：后端通常几十到几百毫秒内就绪，避免首屏空等 1 秒
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    poll()
    return () => {
      cancelled = true
    }
  }, [setBackendReady])

  // 后端就绪后从磁盘拉取持久化配置（origin 无关）
  useEffect(() => {
    if (backendReady && !bootstrapped) {
      bootstrapConfig()
      // 启动时同步后端角色到 localStorage，避免「只选内置角色从不打开设置」时自定义角色不迁移后端
      bootstrapRoles().catch(() => {})
    }
  }, [backendReady, bootstrapped, bootstrapConfig])

  // 页面隐藏/关闭时强制 flush 防抖队列里的待写，避免 setConfig 后 600ms 内关页面丢写
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushRemoteSave()
    }
    const onPageHide = () => flushRemoteSave()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  return (
    <div className="h-full w-full flex flex-col" style={{ background: 'var(--bg)' }}>
      <div className="flex-1 min-h-0 overflow-hidden">
        {bootReady ? (
          <ChatPage />
        ) : (
          <div className="h-full w-full flex items-center justify-center">
            <div className="text-center space-y-3">
              <div
                className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin mx-auto"
                style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
              />
              <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
                后端连接中...
              </div>
            </div>
          </div>
        )}
      </div>
      {showSetup && (
        <FirstTimeSetup
          config={config}
          setConfig={setConfig}
          onDone={() => {
            setConfig({ setupCompleted: true })
            setSetupDismissed(true)
          }}
        />
      )}
    </div>
  )
}

interface FirstTimeSetupProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  onDone: () => void
}

function FirstTimeSetup({ config, setConfig, onDone }: FirstTimeSetupProps) {
  const [step, setStep] = useState(0)
  const [skills, setSkills] = useState<Skill[]>([])
  const [allRoles, setAllRoles] = useState<Role[]>([])
  const [providers, setProviders] = useState<Record<string, ProviderInfo>>({})
  const [newProvider, setNewProvider] = useState('openai')
  const [newBaseUrl, setNewBaseUrl] = useState('https://api.openai.com/v1')
  const [newApiKey, setNewApiKey] = useState('')
  const [newModel, setNewModel] = useState('gpt-4o')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [experts, setExperts] = useState<ExpertInfo[]>([])
  const [expertBusy, setExpertBusy] = useState<string | null>(null)
  const [activeCategory, setActiveCategory] = useState<string>('official')
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null)

  useEffect(() => {
    setAllRoles(loadRoles())
    fetchProviders()
      .then(setProviders)
      .catch(() => {})
    fetchSkills()
      .then(setSkills)
      .catch(() => {})
    fetchExperts()
      .then(setExperts)
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (config.memoryMode !== 'off') {
      fetchSessions()
        .then(setSessions)
        .catch(() => {})
    }
  }, [config.memoryMode])

  const selectModel = (m: ModelEntry) => {
    setNewProvider(m.provider)
    setNewBaseUrl(m.baseUrl)
    setNewModel(m.model)
    setNewApiKey(m.apiKey)
  }

  const addModel = () => {
    if (!newModel || !newApiKey) return
    const existing = config.models.find((m) => m.id === `setup-${newProvider}-${newModel}`)
    const entry = {
      id: existing ? existing.id : `setup-${newProvider}-${newModel}`,
      provider: newProvider,
      label: newBaseUrl.replace('https://', '').split('.')[0] || '自定义',
      baseUrl: newBaseUrl,
      apiKey: newApiKey,
      model: newModel,
    }
    const updated = existing
      ? config.models.map((m) => (m.id === entry.id ? entry : m))
      : [...config.models, entry]
    setConfig({
      activeModelId: entry.id,
      models: updated,
    })
    setStep(1)
    setNewModel('')
    setNewBaseUrl('')
    setNewApiKey('')
  }

  const pickProvider = (key: string, info: ProviderInfo) => {
    setNewProvider(key)
    setNewBaseUrl(info.base_url || '')
    setNewModel(info.default_model || 'gpt-4o')
  }

  // 首启向导第 4 步：单一专家选择。点击技能即（确定性、瞬时）内化并设为当前专家。
  const chooseExpert = async (skillName: string) => {
    if (expertBusy) return
    const existing = experts.find((e) => e.sourceSkill === skillName)
    if (existing) {
      setConfig({ expertId: existing.id, activeSkills: [] })
      return
    }
    setExpertBusy(skillName)
    try {
      const expert = await compileExpert(skillName, { useLLM: false })
      setExperts((prev) => [...prev.filter((e) => e.id !== expert.id), expert])
      setConfig({ expertId: expert.id, activeSkills: [] })
    } catch (e) {
      console.warn('[setup] 内化专家失败:', e)
    } finally {
      setExpertBusy(null)
    }
  }

  const categoryLabels: Record<string, string> = {
    official: '官方 API',
    cn_official: '国内官方',
    aggregator: '聚合平台',
    third_party: '第三方',
    local: '本地部署',
  }

  const categoryOrder = ['official', 'cn_official', 'aggregator', 'third_party', 'local']

  const steps = ['模型', '角色', '记忆', '技能']

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" />
      <div
        className="relative w-[380px] h-[500px] mx-4 rounded-2xl border shadow-xl p-6 overflow-y-auto flex flex-col"
        style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
      >
        <h1 className="text-lg font-semibold mb-1">MOE Agent</h1>
        <p className="text-xs mb-4" style={{ color: 'var(--text-tertiary)' }}>
          {['选择一个模型开始', '选择角色设定', '配置记忆方式', '选择或内化一位专家'][step]}
        </p>

        {/* 步骤指示器 */}
        <div className="flex gap-1.5 mb-4 justify-center">
          {steps.map((label, i) => (
            <div
              key={i}
              className={`flex items-center gap-1 px-3 py-1 rounded-full text-xs transition-all ${
                step === i ? 'text-white' : 'opacity-40'
              }`}
              style={{
                background: step === i ? 'var(--accent)' : 'var(--bg-secondary)',
                color: step === i ? '#fff' : 'var(--text)',
              }}
            >
              {i + 1}. {label}
            </div>
          ))}
        </div>

        {/* 内容区域 - 可滚动 */}
        <div className="flex-1 overflow-y-auto">
          {/* Step 0: 模型 */}
          {step === 0 && (
            <div className="space-y-3">
              {config.models.length > 0 && (
                <div>
                  <div
                    className="text-xs font-medium mb-2"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    已有模型
                  </div>
                  <div className="space-y-1.5">
                    {config.models.map((m) => {
                      const isSelected = selectedModelId === m.id
                      return (
                        <button
                          key={m.id}
                          onClick={() => {
                            selectModel(m)
                            setSelectedModelId(m.id)
                          }}
                          className={`w-full text-left px-3 py-2.5 rounded-xl border text-sm transition-all hover:-translate-y-0.5 hover:shadow-md ${
                            !m.apiKey ? 'opacity-50' : ''
                          }`}
                          style={{
                            background: isSelected ? 'var(--accent)' : 'var(--card-bg)',
                            borderColor: isSelected ? 'var(--accent)' : 'var(--border)',
                            color: isSelected ? '#fff' : undefined,
                          }}
                        >
                          <div className="font-medium">{m.model}</div>
                          <div
                            className={`text-xs mt-0.5 ${isSelected ? 'opacity-80' : 'opacity-60'}`}
                          >
                            {m.label}
                          </div>
                          <div
                            className={`text-xs mt-1 ${m.apiKey ? 'text-green-500' : ''}`}
                            style={{
                              color: m.apiKey ? (isSelected ? '#fff' : '') : 'var(--text-tertiary)',
                            }}
                          >
                            {m.apiKey ? '✓ 已配置 Key' : '需补充 API Key'}
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
              {Object.keys(providers).length > 0 && (
                <>
                  {/* 分类标签 */}
                  <div className="flex gap-1 mb-2">
                    {categoryOrder.map((cat) => {
                      const list = Object.entries(providers).filter(([, v]) => v.category === cat)
                      if (list.length === 0) return null
                      const isActive = activeCategory === cat
                      return (
                        <button
                          key={cat}
                          onClick={() => setActiveCategory(cat)}
                          className={`flex-1 min-0 px-1 py-1 rounded-lg text-[10px] transition-all truncate ${
                            isActive ? 'text-white' : ''
                          }`}
                          style={{
                            background: isActive ? 'var(--accent)' : 'var(--card-bg)',
                            color: isActive ? '#fff' : 'var(--text-tertiary)',
                            border: isActive ? 'none' : '1px solid var(--border)',
                          }}
                        >
                          {categoryLabels[cat] || cat}
                        </button>
                      )
                    })}
                  </div>
                  {/* 当前分类的模型列表 */}
                  {(() => {
                    const list = Object.entries(providers).filter(
                      ([, v]) => v.category === activeCategory
                    )
                    if (list.length === 0) return null
                    return (
                      <div className="grid grid-cols-2 gap-1.5">
                        {list.map(([key, info]) => {
                          const active = newProvider === key
                          return (
                            <button
                              key={key}
                              onClick={() => pickProvider(key, info)}
                              className={`flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-left transition-all ${
                                active ? 'text-white' : 'hover:opacity-80'
                              }`}
                              style={{
                                background: active ? 'var(--accent)' : 'var(--card-bg)',
                                border: active ? 'none' : '1px solid var(--border)',
                                color: active ? '#fff' : 'var(--text)',
                              }}
                            >
                              <span style={{ fontSize: 16 }}>{info.icon || '🤖'}</span>
                              <span className="truncate">{info.name || key}</span>
                            </button>
                          )
                        })}
                      </div>
                    )
                  })()}
                </>
              )}
              <div
                className="p-3 rounded-xl border space-y-2"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                  {newProvider && providers[newProvider]
                    ? providers[newProvider].name || newProvider
                    : '自定义'}
                </div>
                <input
                  value={newBaseUrl}
                  onChange={(e) => setNewBaseUrl(e.target.value)}
                  placeholder="Base URL"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    borderColor: 'var(--border)',
                  }}
                />
                <input
                  value={newApiKey}
                  onChange={(e) => setNewApiKey(e.target.value)}
                  type="password"
                  placeholder="API Key"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    borderColor: 'var(--border)',
                  }}
                />
                <input
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  placeholder="模型名 (如 gpt-4o)"
                  className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{
                    background: 'var(--bg)',
                    color: 'var(--text)',
                    borderColor: 'var(--border)',
                  }}
                />
                <button
                  onClick={addModel}
                  disabled={!newModel || !newApiKey}
                  className="w-full py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
                  style={{ background: 'var(--accent)' }}
                >
                  添加并继续
                </button>
              </div>
            </div>
          )}

          {/* Step 1: 角色 */}
          {step === 1 && (
            <div className="space-y-3">
              <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                选择角色
              </div>
              <div className="space-y-1.5">
                {allRoles.map((r) => {
                  const active = config.roleId === r.id || config.systemPrompt === r.prompt
                  return (
                    <button
                      key={r.id}
                      onClick={() => {
                        setConfig({
                          roleId: r.id,
                          systemPrompt: r.prompt,
                          activeSkills: r.skills || [],
                        })
                      }}
                      className={`w-full text-left px-3 py-2.5 rounded-xl text-sm transition-all ${
                        active ? '' : 'opacity-60 hover:opacity-100'
                      }`}
                      style={{
                        background: active ? 'var(--accent)' : 'var(--card-bg)',
                        color: active ? '#fff' : 'var(--text)',
                        border: active ? 'none' : '1px solid var(--border)',
                      }}
                    >
                      <div className="font-medium">
                        {r.avatar || '🤖'} {r.name}
                      </div>
                      <div className="text-xs mt-0.5 opacity-70 truncate">{r.prompt}</div>
                    </button>
                  )
                })}
              </div>
              <div className="text-xs font-medium mt-2" style={{ color: 'var(--text-tertiary)' }}>
                自定义提示词
              </div>
              <textarea
                value={config.roleId ? '' : config.systemPrompt}
                onChange={(e) => {
                  setConfig({ roleId: null, systemPrompt: e.target.value })
                }}
                placeholder="输入自定义系统提示词..."
                rows={3}
                className="w-full px-2.5 py-2 rounded-xl border text-xs resize-none"
                style={{
                  background: 'var(--bg)',
                  color: 'var(--text)',
                  borderColor: 'var(--border)',
                }}
              />
            </div>
          )}

          {/* Step 2: 记忆 */}
          {step === 2 && (
            <div className="space-y-3">
              <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                选择记忆
              </div>
              <div className="flex gap-2">
                {(['off', 'basic', 'summary'] as const).map((mode) => (
                  <button
                    key={mode}
                    onClick={() => setConfig({ memoryMode: mode })}
                    className={`flex-1 py-2 rounded-xl text-xs font-medium transition-all ${
                      config.memoryMode === mode ? 'text-white' : 'opacity-60'
                    }`}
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
              {config.memoryMode !== 'off' && sessions.length > 0 && (
                <div>
                  <div
                    className="text-xs font-medium mb-1"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    历史会话
                  </div>
                  <div className="space-y-1 max-h-32 overflow-y-auto">
                    {sessions.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => setConfig({ sessionId: s.id })}
                        className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-all ${config.sessionId === s.id ? 'text-white' : 'opacity-70 hover:opacity-100'}`}
                        style={{
                          background:
                            config.sessionId === s.id ? 'var(--accent)' : 'var(--card-bg)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div className="flex items-center justify-between">
                          <span className="truncate">{s.id.slice(0, 12)}...</span>
                          <span className="text-[10px] opacity-60">
                            {s.size ? `${Math.round(s.size / 1024)}KB` : ''}
                          </span>
                        </div>
                        <div className="text-[10px] opacity-60">{s.updated_at}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div
                className="text-xs p-2 rounded-lg"
                style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
              >
                {config.memoryMode === 'off' && '每次对话独立，不保留上下文。'}
                {config.memoryMode === 'basic' && '文件容量 1MB，超出后自动丢弃最早的消息。'}
                {config.memoryMode === 'summary' && '文件容量 1MB，超出后自动总结压缩。'}
              </div>
            </div>
          )}

          {/* Step 3: 专家（单选；技能作为训练数据，点击即内化） */}
          {step === 3 && (
            <div className="space-y-3">
              <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
                选择专家（单选，点击即内化技能）
              </div>
              {skills.length === 0 ? (
                <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
                  暂无能力
                </div>
              ) : (
                skills.map((s) => {
                  const expert = experts.find((e) => e.sourceSkill === s.name)
                  const active = !!expert && config.expertId === expert.id
                  return (
                    <button
                      key={s.name}
                      onClick={() => chooseExpert(s.name)}
                      disabled={expertBusy !== null}
                      className={`w-full text-left px-3 py-2.5 rounded-xl text-sm mb-1 transition-all ${active ? '' : 'opacity-60 hover:opacity-100'}`}
                      style={{
                        background: active ? 'var(--accent)' : 'var(--card-bg)',
                        color: active ? '#fff' : 'var(--text)',
                        border: active ? 'none' : '1px solid var(--border)',
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <span>{active ? '●' : '○'}</span>
                        <span className="font-medium">{s.name}</span>
                        {expert && (
                          <span className="text-[10px] opacity-70">
                            v{expert.version} · {expert.prompt.length} 字
                          </span>
                        )}
                        {expertBusy === s.name && (
                          <span className="text-[10px] opacity-70">内化中…</span>
                        )}
                      </div>
                      <div className="text-xs mt-0.5 ml-5 opacity-80">{s.description}</div>
                    </button>
                  )
                })
              )}
              <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                专家会直接内化技能内容（不再每次调用技能）；后续可在「设置 → 专家」里用对话持续进化。
              </div>
            </div>
          )}
        </div>

        {/* 导航按钮 */}
        <div
          className="flex items-center justify-between mt-4 pt-3 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          {step > 0 ? (
            <button
              onClick={() => setStep((s) => s - 1)}
              className="w-[88px] h-[32px] rounded-lg text-xs transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5 hover:scale-105"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              ← 上一步
            </button>
          ) : (
            <div className="w-[88px]" />
          )}
          {step < 3 ? (
            <button
              onClick={() => setStep((s) => s + 1)}
              className="w-[88px] h-[32px] rounded-lg text-xs text-white transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5 hover:scale-105"
              style={{ background: 'var(--accent)' }}
            >
              下一步 →
            </button>
          ) : (
            <button
              onClick={onDone}
              className="w-[88px] h-[32px] rounded-lg text-xs text-white transition-all duration-200 hover:shadow-lg hover:-translate-y-0.5 hover:scale-105"
              style={{ background: 'var(--accent)' }}
            >
              开始使用
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
