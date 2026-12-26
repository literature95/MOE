import { useState } from 'react'
import { getActiveModel, type AppConfig } from '../store'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import { ModelTab } from '../components/settings/ModelTab'
import { OcrTab } from '../components/settings/OcrTab'
import { ModelGuide } from '../components/models/ModelGuide'
import { LocalDeploy } from '../components/models/LocalDeploy'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  visible: boolean
}

type Section = 'deploy' | 'chat' | 'runtime' | 'ocr' | 'guide'

const SECTIONS: Array<{ key: Section; label: string; hint: string }> = [
  { key: 'chat', label: '模型列表', hint: '本机 + API 统一列表' },
  { key: 'deploy', label: '本机部署', hint: '硬件探测 / 一键部署' },
  { key: 'runtime', label: '本地运行时', hint: 'Ollama / llama.cpp' },
  { key: 'ocr', label: 'OCR 识别', hint: 'Xiaomi-OCR-0' },
  { key: 'guide', label: '选型指南', hint: '量化 / Embedding' },
]

export default function ModelPage({ config, setConfig, visible }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [section, setSection] = useState<Section>('chat')
  const active = getActiveModel(config)

  return (
    <div
      className="flex-1 flex overflow-hidden min-h-0"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div
          className="px-3 py-3 border-b shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="text-sm font-medium">模型中心</div>
          <div className="text-[10px] mt-1 truncate" style={{ color: 'var(--text-tertiary)' }}>
            {active ? `当前使用：${active.label} · ${active.model}` : '尚未配置模型'}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {SECTIONS.map((s) => {
            const on = section === s.key
            return (
              <button
                key={s.key}
                onClick={() => setSection(s.key)}
                className="w-full text-left px-2.5 py-2 rounded-lg transition-all"
                style={{
                  background: on ? 'var(--accent)' : 'transparent',
                  color: on ? '#fff' : 'var(--text)',
                }}
              >
                <div className="text-xs font-medium">{s.label}</div>
                <div
                  className="text-[10px] mt-0.5 truncate"
                  style={{ color: on ? '#ffffffaa' : 'var(--text-tertiary)' }}
                >
                  {s.hint}
                </div>
              </button>
            )
          })}
        </div>
        <div
          className="px-3 py-2 text-[10px] border-t leading-relaxed"
          style={{ borderColor: 'var(--border)', color: 'var(--text-tertiary)' }}
        >
          本地模型建议只在 127.0.0.1 监听，避免把推理端点暴露到局域网。
        </div>
      </aside>

      <div className="flex-1 overflow-y-auto min-w-0">
        <div className="max-w-3xl mx-auto p-6">
          <div className="mb-4">
            <div className="text-base font-semibold">
              {SECTIONS.find((s) => s.key === section)?.label}
            </div>
            <div className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
              {
                {
                  deploy: '探测本机 GPU / 内存，按硬件推荐模型并一键完成本地部署；部署完成后自动加入模型列表。',
                  chat: '本机部署的模型与 API 添加的模型都在这一份列表里，点选哪个就使用哪个。',
                  runtime: '一键写入本地运行时配置，或复制启动命令自行部署。',
                  ocr: 'Xiaomi-OCR-0 本地识别：图片只在本地处理，不上传云端。',
                  guide: '量化文件怎么选、Embedding 模型怎么挑，集中在这里查阅。',
                }[section]
              }
            </div>
          </div>
          {section === 'deploy' && <LocalDeploy config={config} setConfig={setConfig} />}
          {section === 'chat' && <ModelTab config={config} setConfig={setConfig} />}
          {section === 'runtime' && (
            <ModelGuide config={config} setConfig={setConfig} section="runtime" />
          )}
          {section === 'ocr' && <OcrTab />}
          {section === 'guide' && (
            <ModelGuide config={config} setConfig={setConfig} section="guide" />
          )}
        </div>
      </div>
    </div>
  )
}
