// 微调环境探测：锁定「本机部署的 GGUF 模型」，检查 LoRA 加载能力、GPU、Python 训练依赖与 HF 原权重。
// 只读探测；子进程只调用固定白名单二进制与固定参数，绝不执行用户拼接的命令。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { loadConfig } from '../store/config'

export interface LocalFinetuneTarget {
  id: string
  label: string
  baseUrl: string
  model: string
  ggufPath: string | null
  ggufSizeGb: number | null
  isActive: boolean
}

export interface FinetuneCheck {
  id: string
  ok: boolean
  label: string
  detail: string
  fix?: string
}

export interface FinetuneEnvironment {
  target: LocalFinetuneTarget | null
  candidates: LocalFinetuneTarget[]
  runtime: {
    installed: boolean
    binary: string | null
    loraCapable: boolean
    endpoint: string
  }
  gpu: { name: string; totalGb: number; freeGb: number } | null
  python: {
    available: boolean
    path: string | null
    version: string | null
    torch: boolean
    cuda: boolean
    peft: boolean
    transformers: boolean
    bitsandbytes: boolean
  }
  llamafactory: { installed: boolean; path: string | null; version: string | null }
  hfBaseModel: string
  hfCache: { dir: string; models: string[] }
  novelCount: number
  checks: FinetuneCheck[]
  ready: boolean
  installCommand: string
  note: string
}

function runQuiet(cmd: string, args: string[], timeout = 4000): string | null {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf-8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (_e) {
    return null
  }
}

export function portableRoot(): string {
  if (process.env.MOE_PORTABLE_DIR && fs.existsSync(process.env.MOE_PORTABLE_DIR)) {
    return path.resolve(process.env.MOE_PORTABLE_DIR)
  }
  for (const c of ['E:\\moe-local', path.join(os.homedir(), '.moe', 'local')]) {
    if (fs.existsSync(path.join(c, 'llamacpp', 'llama-server.exe'))) return path.resolve(c)
  }
  return path.resolve('E:\\moe-local')
}

function findGguf(modelName: string, root: string): string | null {
  const file = path.basename(String(modelName || ''))
  if (!/^[A-Za-z0-9._-]+\.gguf$/i.test(file)) return null
  const candidates = [
    path.join(root, 'models', file),
    path.join(root, file),
    path.join(os.homedir(), '.moe', 'local', 'models', file),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

/** 从配置里提取本地部署模型（127.0.0.1 / localhost），当前激活模型排第一 */
export function localFinetuneTargets(): LocalFinetuneTarget[] {
  const cfg = loadConfig()
  const models = Array.isArray(cfg.models) ? (cfg.models as Record<string, unknown>[]) : []
  const activeId = String(cfg.activeModelId || '')
  const root = portableRoot()
  const out: LocalFinetuneTarget[] = []
  for (const m of models) {
    const baseUrl = String(m.baseUrl || '')
    const category = String(m.category || '')
    if (!/127\.0\.0\.1|localhost/i.test(baseUrl) && category !== 'local') continue
    const model = String(m.model || '')
    const ggufPath = findGguf(model, root)
    out.push({
      id: String(m.id || ''),
      label: String(m.label || '本地模型'),
      baseUrl,
      model,
      ggufPath,
      ggufSizeGb: ggufPath ? +(fs.statSync(ggufPath).size / (1024 ** 3)).toFixed(2) : null,
      isActive: String(m.id || '') === activeId,
    })
  }
  return out.sort((a, b) => Number(b.isActive) - Number(a.isActive))
}

export function probeGpu(): FinetuneEnvironment['gpu'] {
  const out = runQuiet('nvidia-smi', [
    '--query-gpu=name,memory.total,memory.free',
    '--format=csv,noheader,nounits',
  ])
  if (!out) return null
  const line = out.trim().split(/\r?\n/)[0]
  const parts = line.split(',').map((s) => s.trim())
  if (parts.length < 3) return null
  const total = Number(parts[1])
  const free = Number(parts[2])
  if (!Number.isFinite(total) || !Number.isFinite(free)) return null
  return {
    name: parts[0],
    totalGb: +(total / 1024).toFixed(2),
    freeGb: +(free / 1024).toFixed(2),
  }
}

const PY_PROBE = [
  'import json,sys',
  'r={"version":sys.version.split()[0]}',
  'for m in ["torch","peft","transformers","bitsandbytes"]:',
  '  try:',
  '    x=__import__(m)',
  '    r[m]=getattr(x,"__version__","yes")',
  '  except Exception:',
  '    r[m]=None',
  'try:',
  '  import torch; r["cuda"]=bool(torch.cuda.is_available())',
  'except Exception:',
  '  r["cuda"]=False',
  'print(json.dumps(r))',
].join('\n')

function probePython(): FinetuneEnvironment['python'] {
  const empty: FinetuneEnvironment['python'] = {
    available: false, path: null, version: null,
    torch: false, cuda: false, peft: false, transformers: false, bitsandbytes: false,
  }
  for (const py of ['python', 'python3']) {
    const out = runQuiet(py, ['-c', PY_PROBE], 8000)
    if (!out) continue
    const line = out.trim().split(/\r?\n/).pop() || ''
    try {
      const r = JSON.parse(line) as Record<string, unknown>
      return {
        available: true,
        path: py,
        version: String(r.version || ''),
        torch: !!r.torch,
        cuda: !!r.cuda,
        peft: !!r.peft,
        transformers: !!r.transformers,
        bitsandbytes: !!r.bitsandbytes,
      }
    } catch (_e) {
      return { ...empty, available: true, path: py }
    }
  }
  return empty
}

function probeHfCache(): FinetuneEnvironment['hfCache'] {
  const dir = path.join(os.homedir(), '.cache', 'huggingface', 'hub')
  try {
    const models = fs.readdirSync(dir)
      .filter((f) => f.startsWith('models--') && fs.statSync(path.join(dir, f)).isDirectory())
      .map((f) => f.replace(/^models--/, '').replace(/--/g, '/'))
      .sort()
    return { dir, models }
  } catch (_e) {
    return { dir, models: [] }
  }
}

/** 探测 LLaMA-Factory（pip 安装或源码目录） */
function probeLlamafactory(py: string | null): FinetuneEnvironment['llamafactory'] {
  const dir = process.env.MOE_LLAMAFACTORY_DIR
  if (dir && fs.existsSync(path.join(dir, 'src', 'llamafactory'))) {
    return { installed: true, path: path.resolve(dir), version: 'source' }
  }
  if (py) {
    const out = runQuiet(py, ['-m', 'llamafactory.cli', 'version'], 8000)
    if (out && /llama.?factory|version/i.test(out)) {
      return { installed: true, path: null, version: out.trim().split(/\r?\n/)[0].slice(0, 80) }
    }
  }
  return { installed: false, path: null, version: null }
}

/** 由本地 GGUF 文件名推导对应的 HuggingFace 原权重仓库名 */
export function inferHfBaseModel(model: string): string {
  const m = String(model || '')
  const q = /^(Qwen3(?:\.5)?-\d+B(?:-Instruct-\d+)?)/i.exec(m)
  if (q) {
    const name = q[1].replace('Instruct-', 'Instruct-')
    return `Qwen/${name}`
  }
  return 'Qwen/Qwen3.5-4B'
}

export function probeFinetuneEnvironment(novelCount: number): FinetuneEnvironment {
  const candidates = localFinetuneTargets()
  const target = candidates.find((c) => c.isActive) || candidates[0] || null
  const binary = path.join(portableRoot(), 'llamacpp', 'llama-server.exe')
  const installed = fs.existsSync(binary)
  const help = installed ? runQuiet(binary, ['--help'], 6000) : null
  const loraCapable = !!help && /--lora\b/i.test(help)
  const gpu = probeGpu()
  const python = probePython()
  const llamafactory = probeLlamafactory(python.path)
  const hfCache = probeHfCache()
  const hfBaseModel = target ? inferHfBaseModel(target.model) : 'Qwen/Qwen3.5-4B'

  const checks: FinetuneCheck[] = [
    {
      id: 'local-model',
      ok: !!target,
      label: '本地部署模型',
      detail: target ? `${target.label} · ${target.model}` : '未找到 127.0.0.1 的本地模型',
      fix: '先在「模型 → 本机部署」完成本地模型部署',
    },
    {
      id: 'gguf',
      ok: !!target?.ggufPath,
      label: 'GGUF 推理文件',
      detail: target?.ggufPath || '未定位到对应 .gguf 文件',
      fix: '检查 E:/moe-local/models 下的 GGUF 文件',
    },
    {
      id: 'lora-runtime',
      ok: loraCapable,
      label: 'llama-server LoRA 加载',
      detail: loraCapable ? '支持 --lora，训练好的适配器可直接加载' : '未检测到 --lora 支持',
      fix: '升级 llama.cpp 到支持 --lora 的版本',
    },
    {
      id: 'gpu',
      ok: !!gpu,
      label: 'NVIDIA 显卡',
      detail: gpu ? `${gpu.name} · ${gpu.totalGb}GB（可用 ${gpu.freeGb}GB）` : '未检测到 NVIDIA GPU',
      fix: '4B 模型 QLoRA 至少需要 4GB 显存',
    },
    {
      id: 'python',
      ok: python.available,
      label: 'Python 环境',
      detail: python.available ? `${python.version} (${python.path})` : '未找到 python',
      fix: '安装 Python 3.10+ 并加入 PATH',
    },
    {
      id: 'torch',
      ok: python.torch && python.cuda,
      label: 'PyTorch + CUDA',
      detail: python.torch
        ? (python.cuda ? 'PyTorch 可用，CUDA 可用' : 'PyTorch 已装但 CUDA 不可用')
        : '未安装 PyTorch',
      fix: 'pip install torch --index-url https://download.pytorch.org/whl/cu124',
    },
    {
      id: 'llamafactory',
      ok: llamafactory.installed,
      label: 'LLaMA-Factory 训练框架',
      detail: llamafactory.installed
        ? `已就绪（${llamafactory.version || llamafactory.path}）`
        : '未安装 python -m llamafactory.cli',
      fix: 'pip install llamafactory（会自动带 peft / transformers / bitsandbytes）',
    },
    {
      id: 'hf-base',
      ok: hfCache.models.some((m) => m.toLowerCase() === hfBaseModel.toLowerCase()),
      label: 'HF 原权重（训练基座）',
      detail: hfCache.models.some((m) => m.toLowerCase() === hfBaseModel.toLowerCase())
        ? `已缓存 ${hfBaseModel}`
        : `GGUF 是量化推理文件，训练需另下载 ${hfBaseModel}（约 8GB）`,
      fix: `huggingface-cli download ${hfBaseModel} --local-dir ./models/${hfBaseModel.replace('/', '--')}`,
    },
    {
      id: 'novels',
      ok: novelCount > 0,
      label: '小说语料',
      detail: novelCount > 0 ? `已导入 ${novelCount} 本` : '小说库为空，先导入 txt',
      fix: '在「小说库」导入 txt 文件（每本一个 txt）',
    },
  ]
  const ready = checks
    .filter((c) => c.id !== 'hf-base' && c.id !== 'novels')
    .every((c) => c.ok)
  const installCommand =
    'pip install torch --index-url https://download.pytorch.org/whl/cu124 && pip install llamafactory'

  return {
    target,
    candidates,
    runtime: { installed, binary: installed ? binary : null, loraCapable, endpoint: 'http://127.0.0.1:8080/v1' },
    gpu,
    python,
    llamafactory,
    hfBaseModel,
    hfCache,
    novelCount,
    checks,
    ready,
    installCommand,
    note: '当前本地模型是 Q4_K_M 量化 GGUF（用于推理）；LLaMA-Factory 用对应 HF 未量化原权重做 CPT/SFT，产出的 LoRA 适配器仍由这个本地 llama-server 通过 --lora 加载。',
  }
}
