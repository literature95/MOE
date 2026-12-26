import { useState } from 'react'
import { Check, Copy, Plus } from 'lucide-react'
import { type AppConfig } from '../../store'
import { upsertModelGroup } from '../../utils/modelConfig'

interface Props {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
  /** runtime=仅本地运行时预设；guide=仅量化与 Embedding 选型 */
  section?: 'runtime' | 'guide'
}

interface RuntimePreset {
  key: string
  name: string
  tag: string
  desc: string
  provider: string
  baseUrl: string
  model: string
  command: string
  note: string
}

// 本地运行时预设：一键写入对话模型配置，命令可直接复制。
// 自定义 provider key 走后端 openai_chat 兼容回退，label 保留可读名称。
const RUNTIMES: RuntimePreset[] = [
  {
    key: 'ollama',
    name: 'Ollama',
    tag: '最省事 · 推荐',
    desc: '本机部署默认运行时；自动管理 GPU 与模型，4GB 显存推荐 qwen3.5:4b-q4_K_M。',
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3.5:4b-q4_K_M',
    command: 'ollama pull qwen3.5:4b-q4_K_M && ollama serve',
    note: '也可在「本机部署」一键完成探测、拉取与切换；自带 /v1 兼容端点。',
  },
  {
    key: 'llamacpp',
    name: 'llama.cpp',
    tag: '最轻量',
    desc: 'GGUF 生态，CPU 也能跑；显存紧张时优先 Q4_K_M 量化。',
    provider: 'llama-cpp',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'local-model',
    command:
      'llama-server -m model-q4_k_m.gguf --host 127.0.0.1 --port 8080 -c 8192 -ngl 99',
    note: '模型名写任意标识即可；端点必须是 127.0.0.1。',
  },
  {
    key: 'vllm',
    name: 'vLLM',
    tag: '高吞吐',
    desc: '生产级推理，多卡并行与连续批处理，适合高并发或长上下文。',
    provider: 'vllm',
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    command:
      'vllm serve Qwen/Qwen2.5-7B-Instruct --host 127.0.0.1 --port 8000',
    note: '默认即为 OpenAI 兼容端点，可直接填 /v1。',
  },
  {
    key: 'lmstudio',
    name: 'LM Studio',
    tag: '桌面 GUI',
    desc: '图形界面加载模型并一键 Serve，适合不想记命令行的人。',
    provider: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    command: '在 LM Studio 中加载模型 → Developer → Start Server',
    note: '端口可在 LM Studio 设置里修改，默认 1234。',
  },
]

const OCR_QUANTS = [
  { file: 'model-q4_k_m.gguf', size: '~517 MB', note: '推荐 · 速度与精度平衡' },
  { file: 'model-q8_0.gguf', size: '~795 MB', note: '精度余量更大，显存充足可选' },
  { file: 'mmproj-f16.gguf', size: '~198 MB', note: '必需 · 视觉投影层，不加载无法识图' },
]

const OCR_COMMAND =
  'llama-server -m model-q4_k_m.gguf --mmproj mmproj-f16.gguf \\\n  --host 127.0.0.1 --port 8080 -c 8192 -ngl 99 \\\n  --image-min-tokens 1024'

const EMBED_COMMAND =
  'llama-server -m bge-m3-Q4_K_M.gguf --embedding --host 127.0.0.1 --port 8081 -c 8192'

// 图片先由 VLM 转成文字描述，再交给 BGE-M3 编码；mmproj 是视觉投影层，必需。
const VLM_COMMAND =
  'llama-server -m Qwen2.5-VL-3B-Instruct-Q4_K_M.gguf \\\n  --mmproj mmproj-Qwen2.5-VL-3B-Instruct-f16.gguf \\\n  --host 127.0.0.1 --port 8082 -c 8192 -ngl 99'

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function CodeBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        // Electron file:// 或旧版内核下 clipboard 可能不可用，回退到 execCommand
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        if (!ok) throw new Error('copy failed')
      }
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <div
      className="mt-1.5 flex items-start gap-2 px-2 py-1.5 rounded-lg font-mono text-[10px] break-all"
      style={{ background: 'var(--bg)', border: '1px solid var(--border)' }}
    >
      <code className="flex-1 whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
        {text}
      </code>
      <button
        onClick={() => void copy()}
        className="shrink-0 p-0.5 rounded hover:opacity-70"
        title="复制"
        style={{ color: 'var(--text-tertiary)' }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </div>
  )
}

export function ModelGuide({ config, setConfig, section = 'runtime' }: Props) {
  const [message, setMessage] = useState('')

  const addRuntime = (r: RuntimePreset) => {
    try {
      const { models, id } = upsertModelGroup(config.models, {
        tempId: `model-${r.key}-${Date.now()}`,
        provider: r.provider,
        label: r.name,
        baseUrl: r.baseUrl,
        apiKey: 'local',
        model: r.model,
        models: [r.model],
        capabilities: ['tool_calling'],
        category: 'local',
      })
      setConfig({ models, activeModelId: id })
      setMessage(`已加入模型列表并设为当前使用：${r.name}（${r.model}）`)
    } catch (e) {
      setMessage('添加失败：' + errMsg(e))
    }
  }

  const cardStyle = {
    background: 'var(--card-bg)',
    border: '1px solid var(--border)',
  }

  return (
    <div className="space-y-4">
      {section === 'runtime' && (
      <div>
        <div className="text-xs font-medium">本地运行时</div>
        <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
          模型端点统一走 OpenAI 兼容 /v1。选一个预设「加入模型列表」，即可在模型列表里选用。
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2 mt-2">
          {RUNTIMES.map((r) => (
            <div key={r.key} className="p-3 rounded-xl space-y-1.5" style={cardStyle}>
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium">{r.name}</span>
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
                >
                  {r.tag}
                </span>
                <button
                  onClick={() => addRuntime(r)}
                  className="ml-auto flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] text-white"
                  style={{ background: 'var(--accent)' }}
                >
                  <Plus size={11} /> 加入模型列表
                </button>
              </div>
              <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                {r.desc}
              </div>
              <CodeBlock text={r.command} />
              <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                端点：<code className="font-mono">{r.baseUrl}</code> · {r.note}
              </div>
            </div>
          ))}
        </div>
        {message && (
          <div className="text-[10px] mt-2" style={{ color: 'var(--text-tertiary)' }}>
            {message}
          </div>
        )}
      </div>
      )}

      {section === 'guide' && (
      <>
      <div className="pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">llama.cpp 部署 Xiaomi-OCR-0：选哪个量化</div>
        <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
          这是多模态模型，必须同时加载文本权重和视觉投影层（mmproj），缺一不可。
        </div>
        <div className="mt-2 rounded-xl overflow-hidden" style={cardStyle}>
          {OCR_QUANTS.map((q) => (
            <div
              key={q.file}
              className="flex items-center gap-2 px-3 py-2 text-[11px]"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <code className="font-mono flex-1">{q.file}</code>
              <span style={{ color: 'var(--text-tertiary)' }}>{q.size}</span>
              <span className="w-56" style={{ color: 'var(--text-tertiary)' }}>
                {q.note}
              </span>
            </div>
          ))}
        </div>
        <div className="text-[11px] mt-2 font-medium">启动命令（推荐 Q4_K_M）</div>
        <CodeBlock text={OCR_COMMAND} />
        <div className="text-[10px] mt-1.5 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          服务起来后，到「OCR」分区把后端选为 SGLang / vLLM（OpenAI 兼容 /v1），
          端点填 <code className="font-mono">http://127.0.0.1:8080/v1</code>，模型名填 GGUF 文件名即可。
          显存充足、追求识别精度可把 q4_k_m 换成 q8_0。
        </div>
      </div>

      <div className="pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">图片也要能搜到：三模型分工</div>
        <div className="text-[10px] mt-1 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          写小说带插图时，光有 BGE-M3 不够——它只吃文本，看不懂图片。正确链路是：
          图片先由视觉语言模型转成文字描述，再和正文一起交给 BGE-M3 编码入索引。
        </div>
        <div className="mt-2 grid grid-cols-1 lg:grid-cols-3 gap-2">
          {[
            {
              name: 'Xiaomi-OCR-0',
              role: '提取图片里的文字',
              detail: '文档、表格、公式、扫描件；只拿字面内容，不理解画面含义。',
            },
            {
              name: 'Qwen2.5-VL-3B',
              role: '理解画面并生成描述',
              detail: '场景、人物、物件、氛围、构图；把插图转成可检索的中文描述。',
            },
            {
              name: 'BGE-M3',
              role: '把文字编码成向量',
              detail: '正文 + 图片描述统一入索引，dense + sparse 混合检索。',
            },
          ].map((m, i) => (
            <div key={m.name} className="p-3 rounded-xl space-y-1" style={cardStyle}>
              <div className="flex items-center gap-2">
                <span
                  className="w-4 h-4 rounded-full text-[10px] flex items-center justify-center shrink-0"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                >
                  {i + 1}
                </span>
                <span className="text-xs font-medium">{m.name}</span>
              </div>
              <div className="text-[11px]">{m.role}</div>
              <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                {m.detail}
              </div>
            </div>
          ))}
        </div>
        <div className="text-[10px] mt-2 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          流程：插图 → Qwen2.5-VL-3B 生成描述（必要时叠加 Xiaomi-OCR-0 提取图中文字）→ 描述与正文一起送 BGE-M3 → 写向量索引。
          这样检索「雨夜里的红灯笼街道」这类画面记忆时，纯文字的记忆库也能命中对应插图。
        </div>
      </div>

      <div className="pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">视觉描述：Qwen2.5-VL-3B-Instruct（Q4_K_M）</div>
        <div className="text-[10px] mt-1 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          3B 视觉语言模型，Q4_K_M 约 2.1GB，CPU / 8GB 显存都能跑。和 OCR 模型一样必须带 mmproj
          视觉投影层，否则只能当纯文本模型用。它提供 OpenAI 兼容 /v1，可同时送文字和图片。
        </div>
        <CodeBlock text={VLM_COMMAND} />
        <div className="mt-2 p-3 rounded-xl text-[11px] space-y-1" style={cardStyle}>
          <div className="font-medium">给小说素材用的提示词</div>
          <code className="block text-[10px]" style={{ color: 'var(--text-secondary)' }}>
            用中文详细描述这张图片：场景、时间、天气、人物外貌与动作、主要物件、色彩与氛围。
            输出 3–5 句话，作为小说素材库的检索描述；不要解释你在做什么。
          </code>
        </div>
        <div className="text-[10px] mt-1.5" style={{ color: 'var(--text-tertiary)' }}>
          端点 <code className="font-mono">http://127.0.0.1:8082/v1</code>，模型名填 GGUF 文件名。
          也可以直接把这张图作为多模态消息发给对话模型，让它当场描述。
        </div>
      </div>

      <div className="pt-3 border-t" style={{ borderColor: 'var(--border)' }}>
        <div className="text-xs font-medium">Embedding 模型：BGE-M3（仅文本）</div>
        <div className="text-[10px] mt-1 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          你写的 <code className="font-mono">bgm-m4</code> 应该是 <code className="font-mono">BAAI/bge-m3</code>（目前没有 bgm-m4 这个主流模型）。
          它是北京智源出的多语言嵌入模型，适合中文和跨语言检索：单模型同时支持 dense、
          sparse（词法）和 multi-vector 三种检索，最长 8192 token，dense 向量 1024 维，
          覆盖 100+ 语言。<strong>注意它只接受文本输入</strong>，图片必须先经上面的 VLM 转成描述。
        </div>
        <div className="mt-2 p-3 rounded-xl space-y-1 text-[11px]" style={cardStyle}>
          <div className="font-medium">推荐配置</div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1" style={{ color: 'var(--text-tertiary)' }}>
            <span>模型：BAAI/bge-m3</span>
            <span>向量维度：1024（dense）</span>
            <span>最大长度：8192 token</span>
            <span>检索方式：dense + sparse 混合</span>
          </div>
          <div className="text-[10px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
            Ollama 一行拉取：<code className="font-mono">ollama pull bge-m3</code>
          </div>
          <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
            llama.cpp 独立 embedding 端点（与 OCR 8080、VLM 8082 错开）：
          </div>
          <CodeBlock text={EMBED_COMMAND} />
        </div>
        <div className="text-[10px] mt-1.5 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          MoE 当前还没有向量检索模块，这里先把选型和启动方式备好；接入需要先加检索索引与写入链路，
          可以作为下一步来做。
        </div>
      </div>
      </>
      )}
    </div>
  )
}
