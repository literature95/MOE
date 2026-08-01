import { useEffect, useState } from 'react'
import {
  fetchProviders,
  fetchUsage,
  testConnection,
  type ProviderInfo,
  type UsageInfo,
} from '../../api'
import { type AppConfig } from '../../store'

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
    if (!editModel || !editApiKey || !selectedProvider) return
    setFormTesting(true)
    setFormTestResult('')
    try {
      const res = await testConnection({
        provider: selectedProvider,
        base_url: editBaseUrl,
        api_key: editApiKey,
        model: editModel,
      })
      if (res.error) {
        setFormTestResult(`❌ ${res.error}`)
        setFormTesting(false)
        return
      }
      setFormTestResult(`✅ ok (${res.latency_ms}ms)`)
      const id = `model-${selectedProvider}-${editModel}`
      const entry = {
        id,
        provider: selectedProvider,
        label: providers[selectedProvider]?.name || selectedProvider,
        baseUrl: editBaseUrl,
        apiKey: editApiKey,
        model: editModel,
        capabilities: providers[selectedProvider]?.capabilities || [],
        category: providers[selectedProvider]?.category || '',
      }
      const exists = config.models.find((m) => m.id === id)
      const updated = exists
        ? config.models.map((m) => (m.id === id ? entry : m))
        : [...config.models, entry]
      setConfig({
        provider: selectedProvider,
        baseUrl: editBaseUrl,
        apiKey: editApiKey,
        model: editModel,
        models: updated,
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
    if (
      config.models.find(
        (m) => m.id === id && m.model === config.model && m.provider === config.provider
      )
    ) {
      const next = remaining[0]
      if (next) {
        patch.provider = next.provider
        patch.baseUrl = next.baseUrl
        patch.apiKey = next.apiKey
        patch.model = next.model
      }
    }
    setConfig(patch)
  }

  const testModel = async () => {
    setTesting(true)
    setTestResult('')
    const res = await testConnection({
      provider: config.provider,
      base_url: config.baseUrl,
      api_key: config.apiKey,
      model: config.model,
    })
    setTestResult(res.error ? `❌ ${res.error}` : `✅ ok (${res.latency_ms}ms)`)
    setTesting(false)
  }

  const modelUsage = usage.by_model?.[config.model] || 0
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
          <input
            value={editModel}
            onChange={(e) => setEditModel(e.target.value)}
            placeholder="模型名"
            className="w-full px-2.5 py-1.5 rounded-lg border text-xs"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />
          <div className="flex gap-2">
            <button
              onClick={testAndAddModel}
              disabled={formTesting || !editApiKey || !editModel}
              className="flex-1 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              {formTesting ? '测试中...' : '测试并添加'}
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

      {/* 已添加模型列表 */}
      <div className="text-xs font-medium mt-2" style={{ color: 'var(--text-tertiary)' }}>
        已添加的模型
      </div>
      {config.models.length === 0 ? (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          暂无已配置的模型，选择上方提供商后填写 API Key 添加
        </div>
      ) : (
        <div className="space-y-1">
          {config.models.map((m) => {
            const active = config.model === m.model && config.provider === m.provider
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
                      setConfig({
                        provider: m.provider,
                        baseUrl: m.baseUrl,
                        apiKey: m.apiKey,
                        model: m.model,
                      })
                    }
                  }}
                >
                  <div className="text-xs font-medium truncate">{m.model}</div>
                  <div className="text-[10px] opacity-70">{m.label}</div>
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
          disabled={testing || !config.apiKey}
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
        {config.model && <div>当前模型用量: {modelUsage.toLocaleString()} tokens</div>}
      </div>
    </div>
  )
}
