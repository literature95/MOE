import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from 'react'
import { ArrowUp, Brain, Check, Folder, Globe, RotateCw, Square } from 'lucide-react'
import { MemoryRing } from './MemoryRing'
import { ProviderLogo } from './ProviderLogo'
import RichRefInput, { type RichRefInputHandle } from '../work/RichRefInput'
import { fetchModelList } from '../../api'
import { type AppConfig, getActiveModel } from '../../store'
import { upsertModelGroup } from '../../utils/modelConfig'
import { formatModelName } from '../../utils/modelName'

interface PickerModel {
  id: string
  name: string
}

interface PickerGroup {
  key: string
  provider: string
  baseUrl: string
  apiKey: string
  label: string
  header: string
  capabilities?: string[]
  category?: string
  models: PickerModel[]
}

function modelNameKey(provider: string, baseUrl: string, apiKey: string, id: string): string {
  return `${provider || ''}|${baseUrl || ''}|${apiKey || ''}|${id}`
}

/** 输入框快捷能力开关：发送时随请求带上，影响模型行为（见 useChatStream 的 systemPrompt 拼装） */
export interface QuickModes {
  deepThink: boolean
  webSearch: boolean
}

export const QUICK_MODES_DEFAULT: QuickModes = { deepThink: false, webSearch: false }

export interface InputAreaProps {
  inputText: string
  setInputText: Dispatch<SetStateAction<string>>
  handleSend: (modes?: QuickModes) => void
  streaming: boolean
  inputRef: RefObject<RichRefInputHandle>
  onInsertImages: (files: File[]) => void
  onInsertRef: (path: string) => void
  onInsertRefs?: (paths: string[]) => void
  imagePreviews?: Record<string, string>
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  showModelPicker: boolean
  setShowModelPicker: Dispatch<SetStateAction<boolean>>
  onOpenEnvironment: () => void
  onOpenSettings: () => void
  onStop: () => void
  /** 直接弹出文件夹选择框并设为工作空间（不依赖左侧资源管理器面板） */
  onPickWorkspace?: () => void
}

export function InputArea({
  inputText,
  setInputText,
  handleSend,
  streaming,
  inputRef,
  onInsertImages,
  onInsertRef,
  onInsertRefs,
  imagePreviews,
  config,
  setConfig,
  showModelPicker,
  setShowModelPicker,
  onOpenEnvironment,
  onOpenSettings,
  onStop,
  onPickWorkspace,
}: InputAreaProps) {
  const modelPickerRef = useRef<HTMLDivElement>(null)
  const pickerSeq = useRef(0)
  const [quickModes, setQuickModes] = useState<QuickModes>(QUICK_MODES_DEFAULT)
  const [pickerLoading, setPickerLoading] = useState(false)
  const [pickerGroups, setPickerGroups] = useState<PickerGroup[]>([])
  const [modelNames, setModelNames] = useState<Record<string, string>>({})
  const activeModel = getActiveModel(config)
  const activeProvider = activeModel?.provider || ''
  const activeBaseUrl = activeModel?.baseUrl || ''
  const activeApiKey = activeModel?.apiKey || ''
  const activeModelId = activeModel?.model || ''
  const activeNameKey = activeModel
    ? modelNameKey(activeProvider, activeBaseUrl, activeApiKey, activeModelId)
    : ''

  useEffect(() => {
    if (!showModelPicker) return
    const handleClickOutside = (e: MouseEvent) => {
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) {
        setShowModelPicker(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [showModelPicker, setShowModelPicker])

  // 当前选中模型：后台拉取其提供商模型列表以解析官方显示名（与下拉列表一致，避免按钮显示原始 id）
  useEffect(() => {
    if (!activeProvider || !activeModelId) return
    let cancelled = false
    fetchModelList({
      provider: activeProvider,
      base_url: activeBaseUrl,
      api_key: activeApiKey,
    })
      .then((res) => {
        if (cancelled || !res.ok || !res.models?.length) return
        const hit = res.models.find((m) => m.id === activeModelId)
        if (!hit || !hit.name) return
        const key = modelNameKey(activeProvider, activeBaseUrl, activeApiKey, activeModelId)
        setModelNames((prev) => (prev[key] === hit.name ? prev : { ...prev, [key]: hit.name }))
      })
      .catch(() => {
        // 拉取失败时使用 formatModelName 兜底
      })
    return () => {
      cancelled = true
    }
  }, [activeProvider, activeBaseUrl, activeApiKey, activeModelId])

  // 打开模型下拉时，按已配置提供商的 Base URL / API Key 拉取完整模型列表
  useEffect(() => {
    if (!showModelPicker) return
    const seq = ++pickerSeq.current
    const base = new Map<
      string,
      {
        key: string
        provider: string
        baseUrl: string
        apiKey: string
        label: string
        header: string
        capabilities?: string[]
        category?: string
        configured: string[]
      }
    >()
    for (const m of config.models) {
      const groupKey = `${m.provider || ''}|${m.baseUrl || ''}|${m.apiKey || ''}`
      let g = base.get(groupKey)
      if (!g) {
        g = {
          key: groupKey,
          provider: m.provider,
          baseUrl: m.baseUrl,
          apiKey: m.apiKey,
          label: m.label || m.provider,
          header: (m.label || m.provider || 'models').toLowerCase(),
          capabilities: m.capabilities,
          category: m.category,
          configured: [],
        }
        base.set(groupKey, g)
      }
      if (!g.configured.includes(m.model)) g.configured.push(m.model)
      for (const id of m.models || []) {
        if (!g.configured.includes(id)) g.configured.push(id)
      }
    }
    if (base.size === 0) {
      setPickerGroups([])
      setPickerLoading(false)
      return
    }
    setPickerGroups([])
    setPickerLoading(true)
    void Promise.all(
      Array.from(base.values()).map(async (g) => {
        let models: PickerModel[] = []
        try {
          const res = await fetchModelList({
            provider: g.provider,
            base_url: g.baseUrl,
            api_key: g.apiKey,
          })
          if (res.ok && res.models?.length) {
            models = res.models.map((m) => ({
              id: m.id,
              name: m.name || formatModelName(m.id),
            }))
          }
        } catch {
          // 拉取失败时退回已保存的模型条目
        }
        if (models.length === 0) {
          models = g.configured.map((id) => ({ id, name: formatModelName(id) }))
        }
        const group: PickerGroup = {
          key: g.key,
          provider: g.provider,
          baseUrl: g.baseUrl,
          apiKey: g.apiKey,
          label: g.label,
          header: g.header,
          capabilities: g.capabilities,
          category: g.category,
          models,
        }
        return group
      })
    ).then((groups) => {
      if (seq !== pickerSeq.current) return
      const names: Record<string, string> = {}
      for (const g of groups) {
        for (const m of g.models) {
          names[modelNameKey(g.provider, g.baseUrl, g.apiKey, m.id)] =
            m.name || formatModelName(m.id)
        }
      }
      setModelNames((prev) => ({ ...prev, ...names }))
      setPickerGroups(groups)
      setPickerLoading(false)
    })
  }, [showModelPicker, config.models])

  const selectPickerModel = (g: PickerGroup, modelId: string) => {
    const { models, id } = upsertModelGroup(config.models, {
      tempId: `model-${g.provider}-${modelId}`,
      provider: g.provider,
      label: g.label,
      baseUrl: g.baseUrl,
      apiKey: g.apiKey,
      model: modelId,
      models: g.models.map((m) => m.id),
      capabilities: g.capabilities,
      category: g.category,
    })
    setConfig({ activeModelId: id, models })
    setShowModelPicker(false)
  }

  return (
    <div>
      {/* 主容器 */}
      <div
        className="rounded-2xl shadow-sm transition-all overflow-hidden"
        style={{ background: 'var(--card-bg)' }}
      >
        {/* 输入框区域和工具栏 - 有边框 */}
        <div className="rounded-2xl border" style={{ borderColor: 'var(--border)' }}>
          {/* 输入框区域 */}
          <div className="px-4 pt-3 pb-1">
            <RichRefInput
              ref={inputRef}
              value={inputText}
              onChange={(v) => setInputText(v)}
              onInsertImages={onInsertImages}
              onInsertRef={onInsertRef}
              onInsertRefs={onInsertRefs}
              onEnter={() => handleSend(quickModes)}
              placeholder="给 MOE 发送消息"
              wsPath={config.workspace || ''}
              imagePreviews={imagePreviews}
              className="relative min-w-0"
              editorClassName="w-full text-sm bg-transparent resize-none text-left leading-relaxed outline-none select-text overflow-y-auto"
              editorStyle={{
                background: 'transparent',
                color: 'var(--text)',
                minHeight: '60px',
                maxHeight: '160px',
              }}
              placeholderClassName="absolute left-0 top-0 right-0 text-sm text-left pointer-events-none"
            />
          </div>

          {/* 工具栏：左侧能力开关 + 右侧发送 */}
          <div className="flex items-center justify-between px-3 py-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setQuickModes((m) => ({ ...m, deepThink: !m.deepThink }))}
                className="flex items-center gap-1 px-2 py-1 rounded-full text-xs transition-all border"
                style={{
                  background: quickModes.deepThink ? 'var(--accent)' : 'var(--bg-secondary)',
                  color: quickModes.deepThink ? '#fff' : 'var(--text-secondary)',
                  borderColor: quickModes.deepThink ? 'var(--accent)' : 'var(--border)',
                }}
                title="开启后要求模型逐步深入分析（作为额外系统指令随本次发送）"
              >
                <Brain size={13} /> 深度思考
              </button>
              <button
                type="button"
                onClick={() => setQuickModes((m) => ({ ...m, webSearch: !m.webSearch }))}
                className="flex items-center gap-1 px-2 py-1 rounded-full text-xs transition-all border"
                style={{
                  background: quickModes.webSearch ? 'var(--accent)' : 'var(--bg-secondary)',
                  color: quickModes.webSearch ? '#fff' : 'var(--text-secondary)',
                  borderColor: quickModes.webSearch ? 'var(--accent)' : 'var(--border)',
                }}
                title="开启后提示模型优先联网检索（web_search）并标注来源"
              >
                <Globe size={13} /> 智能搜索
              </button>
            </div>
            <div className="flex items-center gap-2">
              {/* 发送 / 停止按钮（参考图：圆形上箭头） */}
              {streaming ? (
                <button
                  onClick={onStop}
                  className="shrink-0 w-8 h-8 rounded-full transition-all hover:opacity-80 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                  title="停止生成"
                >
                  <Square size={13} fill="#fff" />
                </button>
              ) : (
                <button
                  onClick={() => handleSend(quickModes)}
                  disabled={!inputText.trim()}
                  className="shrink-0 w-8 h-8 rounded-full transition-all disabled:opacity-30 flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                  title="发送"
                >
                  <ArrowUp size={17} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 底部工具栏 - 在主容器外 */}
      <div className="flex items-center justify-between px-3 py-2 mt-2">
        <div className="flex items-center gap-2">
          <button
            onClick={onPickWorkspace ?? onOpenEnvironment}
            className="shrink-0 px-3 py-1.5 rounded-lg text-xs transition-all hover:opacity-70 flex items-center gap-1.5 max-w-[200px]"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            title={config.folderWorkspace || '选择工作空间'}
          >
            <Folder size={14} />
            <span className="truncate">
              {(() => {
                const ws = config.folderWorkspace || ''
                if (!ws) return '选择工作空间'
                // 文件路径: 取最后一段作为名称
                const parts = ws.split(/[\\/]/)
                return parts[parts.length - 1] || ws
              })()}
            </span>
          </button>
        </div>

        {/* 记忆环 + 模型选择 - 靠右 */}
        <div className="flex items-center gap-2 shrink-0">
          {config.memoryMode !== 'off' && <MemoryRing />}
          <div ref={modelPickerRef} className="relative shrink-0">
            <button
              onClick={() => setShowModelPicker(!showModelPicker)}
              className="px-1 py-1 rounded-lg text-xs transition-all flex items-center gap-1.5 hover:opacity-70"
              style={{ background: 'transparent', color: 'var(--text)' }}
              title="切换模型"
            >
              {activeModel && (
                <ProviderLogo provider={activeModel.provider || activeModel.label || ''} />
              )}
              <span className="max-w-[160px] truncate">
                {activeModel
                  ? modelNames[activeNameKey] || formatModelName(activeModel.model)
                  : '未选择'}
              </span>
            </button>
            {showModelPicker && (
              <div
                className="absolute bottom-full right-0 mb-2 w-64 rounded-2xl border shadow-xl overflow-hidden max-h-80 overflow-y-auto"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)', zIndex: 50 }}
                onClick={(e) => e.stopPropagation()}
              >
                {pickerLoading && pickerGroups.length === 0 ? (
                  <div
                    className="flex items-center gap-1.5 px-3 py-2.5 text-xs"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <RotateCw size={12} className="animate-spin" />
                    获取模型列表中…
                  </div>
                ) : pickerGroups.length === 0 ? (
                  <div className="px-3 py-2.5 text-xs" style={{ color: 'var(--text-tertiary)' }}>
                    暂无模型
                  </div>
                ) : (
                  pickerGroups.map((g) => (
                    <div key={g.key}>
                      <div
                        className="px-3 pt-2 pb-1 text-left text-[11px]"
                        style={{ color: 'var(--text-tertiary)' }}
                      >
                        {g.header}
                      </div>
                      {g.models.map((m) => {
                        const isActive =
                          !!activeModel &&
                          activeModel.provider === g.provider &&
                          activeModel.baseUrl === g.baseUrl &&
                          activeModel.model === m.id
                        return (
                          <button
                            key={m.id}
                            title={m.id}
                            onClick={() => selectPickerModel(g, m.id)}
                            className="w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors hover:bg-[var(--bg-secondary)]"
                            style={{ color: 'var(--text)' }}
                          >
                            <span
                              className={`flex-1 min-w-0 truncate ${isActive ? 'font-medium' : ''}`}
                            >
                              {m.name || formatModelName(m.id)}
                            </span>
                            {isActive && (
                              <Check
                                size={14}
                                className="shrink-0"
                                style={{ color: 'var(--text)' }}
                              />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  ))
                )}
                <div className="border-t" style={{ borderColor: 'var(--border)' }}>
                  <button
                    onClick={() => {
                      setShowModelPicker(false)
                      onOpenSettings?.()
                    }}
                    className="w-full text-left px-3 py-2.5 text-xs flex items-center gap-2 transition-colors hover:bg-[var(--bg-secondary)]"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    <span>⚙️</span>
                    <span>配置自定义模型</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
