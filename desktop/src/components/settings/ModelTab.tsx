import { useEffect, useState } from 'react'
import {
  fetchModelList,
  fetchProviders,
  fetchUsage,
  testConnection,
  type ProviderInfo,
  type UsageInfo,
} from '../../api'
import { type AppConfig, getActiveModel } from '../../store'
import { upsertModelGroup } from '../../utils/modelConfig'
import { formatModelName } from '../../utils/modelName'

export interface ModelTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

export function ModelTab({ config, setConfig }: ModelTabProps) {
  const [providers, setProviders] = useState<Record<string, ProviderInfo>>({})
  const [usage, setUsage] = useState<UsageInfo>({})
  const [testResult, setTestResult] = useState<string>('')
  const [testing, setTesting] = useState(false)
  const [selectedProvider, setSelectedProvider] = useState('')
  const [editBaseUrl, setEditBaseUrl] = useState('')
  const [editApiKey, setEditApiKey] = useState('')
  const [editModel, setEditModel] = useState('')
  const [formTestResult, setFormTestResult] = useState<string>('')
  const [formTesting, setFormTesting] = useState(false)
  const [activeCategory, setActiveCategory] = useState<string>('official')

  useEffect(() => {
    fetchProviders()
      .then(setProviders)
      .catch(() => {})
    fetchUsage()
      .then(setUsage)
      .catch(() => {})
  }, [])

  const categoryOrder = ['official', 'cn_official', 'aggregator', 'third_party', 'local']
  const categoryLabels: Record<string, string> = {
    official: '官方 API',
    cn_official: '国内官方',
    aggregator: '聚合平台',
    third_party: '第三方',
    local: '本地部署',
  }

  const pickProvider = (key: string, info: ProviderInfo) => {
    setSelectedProvider(key)
    setEditBaseUrl(info.base_url || '')
    setEditModel(info.default_model || 'gpt-4o')
    setEditApiKey('')
    setFormTestResult('')
  }

  const testAndAddModel = async () => {
    if (!editApiKey || !selectedProvider) return
    setFormTesting(true)
    setFormTestResult('')
    try {
      // 先获取提供商全部模型，再选一个模型做连通性测试
      const listRes = await fetchModelList({
        provider: selectedProvider,
        base_url: editBaseUrl,
        api_key: editApiKey,
      })
      if (!listRes.ok || !listRes.models || listRes.models.length === 0) {
        setFormTestResult(`❌ ${listRes.error || '未获取到模型列表'}`)
        setFormTesting(false)
        return
      }
      const modelIds = listRes.models.map((m) => m.id)
      const defaultModel = providers[selectedProvider]?.default_model
      const preferred =
        editModel && modelIds.includes(editModel)
          ? editModel
          : defaultModel && modelIds.includes(defaultModel)
            ? defaultModel
            : modelIds[0]
      const res = await testConnection({
        provider: selectedProvider,
        base_url: editBaseUrl,
        api_key: editApiKey,
        model: preferred,
      })
      if (res.error) {
        setFormTestResult(`❌ ${res.error}`)
        setFormTesting(false)
        return
      }
      const { models, id } = upsertModelGroup(config.models, {
        tempId: `model-${selectedProvider}-${preferred}`,
        provider: selectedProvider,
        label: providers[selectedProvider]?.name || selectedProvider,
        baseUrl: editBaseUrl,
        apiKey: editApiKey,
        model: preferred,
        models: modelIds,
        capabilities: providers[selectedProvider]?.capabilities || [],
        category: providers[selectedProvider]?.category || '',
      })
      setConfig({
        activeModelId: id,
        models,
      })
      setFormTesting(false)
      setSelectedProvider('')
      setEditBaseUrl('')
      setEditApiKey('')
      setEditModel('')
      setFormTestResult('')
    } catch (e: unknown) {
      setFormTestResult(`❌ 网络错误: ${e instanceof Error ? e.message : String(e)}`)
      setFormTesting(false)
    }
  }

  const removeModel = (id: string) => {
    const remaining = config.models.filter((m) => m.id !== id)
    const patch: Partial<AppConfig> = { models: remaining }
    // 删的是当前选中模型：回退到剩余第一个
    if (config.activeModelId === id) {
      patch.activeModelId = remaining[0]?.id ?? ''
    }
    setConfig(patch)
  }

  const activeModel = getActiveModel(config)

  const testModel = async () => {
    if (!activeModel) return
    setTesting(true)
    setTestResult('')
    const res = await testConnection({
      provider: activeModel.provider,
      base_url: activeModel.baseUrl,
      api_key: activeModel.apiKey,
      model: activeModel.model,
    })
    setTestResult(res.error ? `❌ ${res.error}` : `✅ ok (${res.latency_ms}ms)`)
    setTesting(false)
  }

  const modelUsage = usage.by_model?.[activeModel?.model ?? ''] || 0
  const totalTokens = usage.total_tokens || 0
  const totalRequests = usage.total_requests || 0

  return (
    <div className="space-y-3">
      {/* Provider 分组网格 - 标签切换 */}
      <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>
        选择提供商
      </div>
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
      {(() => {
        const list = Object.entries(providers).filter(([, v]) => v.category === activeCategory)
        if (list.length === 0) return null
        return (
          <div className="grid grid-cols-2 gap-1">
            {list.map(([key, info]) => {
              const active = selectedProvider === key
              return (
                <button
                  key={key}
                  onClick={() => pickProvider(key, info)}
                  className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs text-left transition-all ${
                    active ? 'text-white' : 'hover:opacity-80'
                  }`}
                  style={{
                    background: active ? 'var(--accent)' : 'var(--card-bg)',
                    border: active ? 'none' : '1px solid var(--border)',
                    color: active ? '#fff' : 'var(--text)',
                  }}
                >
                  <span>{info.icon || '🤖'}</span>
                  <span className="truncate">{info.name || key}</span>
                  {info.capabilities?.includes('vision') && (
                    <span className="ml-auto text-[10px] opacity-70">🖼</span>
                  )}
                </button>
              )
            })}
          </div>
        )
      })()}

      {/* 配置表单 */}
      {selectedProvider && (
        <div
          className="p-3 rounded-xl border space-y-2"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
            {providers[selectedProvider]?.name || selectedProvider}
          </div>
          <input
            value={editBaseUrl}
            onChange={(e) => setEditBaseUrl(e.target.value)}
            placeholder="Base URL"
            className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />
          <input
            value={editApiKey}
            onChange={(e) => setEditApiKey(e.target.value)}
            type="password"
            placeholder="API Key"
            className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />
          <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
            点击「测试并添加」会自动获取该提供商的全部模型并一次性加入（同一密钥共用一条配置，之后可直接切换模型名）
          </div>
          <div className="flex gap-2">
            <button
              onClick={testAndAddModel}
              disabled={formTesting || !editApiKey}
              className="flex-1 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              {formTesting ? '获取并测试中...' : '测试并添加'}
            </button>
            <button
              onClick={() => {
                setSelectedProvider('')
                setEditApiKey('')
                setEditModel('')
                setFormTestResult('')
              }}
              className="py-1.5 px-3 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              取消
            </button>
          </div>
          {formTestResult && <div className="text-xs mt-1">{formTestResult}</div>}
        </div>
      )}

      {/* 统一模型列表：本机部署 + API 添加 */}
      <div className="text-xs font-medium mt-2" style={{ color: 'var(--text-tertiary)' }}>
        模型列表（本机部署 + API）
      </div>
      {config.models.length === 0 ? (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          暂无模型：可在「本机部署」一键部署，或在上方选择提供商填写 API Key 添加。
        </div>
      ) : (
        <div className="space-y-1">
          {config.models.map((m) => {
            const active = config.activeModelId === m.id
            const hasKey = !!m.apiKey
            return (
              <div
                key={m.id}
                className={`px-3 py-2 rounded-xl text-sm flex items-center justify-between transition-all ${active ? '' : 'opacity-70'}`}
                style={{
                  background: active ? 'var(--accent)' : 'var(--card-bg)',
                  color: active ? '#fff' : 'var(--text)',
                  border: active ? 'none' : '1px solid var(--border)',
                }}
              >
                <button
                  className="flex-1 text-left"
                  onClick={() => {
                    if (!hasKey) {
                      setSelectedProvider(m.provider)
                      setEditBaseUrl(m.baseUrl)
                      setEditModel(m.model)
                      setEditApiKey('')
                      setFormTestResult('')
                    } else {
                      setConfig({ activeModelId: m.id })
                    }
                  }}
                >
                  <div className="text-xs font-medium truncate">
                    {formatModelName(m.model)}
                    {m.category === 'local' && (
                      <span
                        className="ml-1.5 text-[10px] px-1 rounded align-middle"
                        style={{
                          background: active ? '#ffffff33' : 'var(--bg-secondary)',
                          color: active ? '#fff' : 'var(--text-tertiary)',
                        }}
                      >
                        本机
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] opacity-70">
                    {m.label}
                    {m.models && m.models.length > 0 ? ` · ${m.models.length} 个模型` : ''}
                  </div>
                  {!hasKey && (
                    <span
                      className="text-[10px] mt-0.5 inline-block px-1 rounded"
                      style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                    >
                      未配置
                    </span>
                  )}
                </button>
                <button
                  onClick={() => removeModel(m.id)}
                  className="text-xs opacity-60 hover:opacity-100 ml-2 shrink-0"
                >
                  ✕
                </button>
              </div>
            )
          })}
        </div>
      )}

      {/* 测试按钮 */}
      <div className="flex items-center gap-2">
        <button
          onClick={testModel}
          disabled={testing || !activeModel?.apiKey}
          className="px-3 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
          style={{ background: 'var(--accent)' }}
        >
          {testing ? '测试中...' : '测试连接'}
        </button>
        {testResult && <span className="text-xs">{testResult}</span>}
      </div>

      {/* 用量统计 */}
      <div
        className="p-2 rounded-lg text-xs space-y-0.5"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
      >
        <div>会话总量: {totalRequests} 次</div>
        <div>总 Token: {totalTokens.toLocaleString()}</div>
        {activeModel?.model && <div>当前模型用量: {modelUsage.toLocaleString()} tokens</div>}
      </div>
    </div>
  )
}
