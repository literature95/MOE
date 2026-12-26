const TOKEN_CASE: Record<string, string> = {
  gpt: 'GPT',
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  glm: 'GLM',
  kimi: 'Kimi',
  llama: 'Llama',
  mistral: 'Mistral',
  grok: 'Grok',
  ernie: 'ERNIE',
  doubao: 'Doubao',
  moonshot: 'Moonshot',
  minimax: 'MiniMax',
  yi: 'Yi',
  baichuan: 'Baichuan',
  hunyuan: 'Hunyuan',
  spark: 'Spark',
  ai: 'AI',
  v: 'V',
  vs: 'VS',
  vl: 'VL',
  max: 'Max',
  pro: 'Pro',
  flash: 'Flash',
  lite: 'Lite',
  mini: 'Mini',
  turbo: 'Turbo',
  chat: 'Chat',
  reasoner: 'Reasoner',
  preview: 'Preview',
  latest: 'Latest',
  instruct: 'Instruct',
  vision: 'Vision',
  thinking: 'Thinking',
  coder: 'Coder',
  code: 'Code',
}

/** 由模型 id 生成友好的显示名，如 deepseek-v4.1-flash → DeepSeek V4.1 Flash */
export function formatModelName(id: string): string {
  const raw = (id || '').trim()
  if (!raw) return ''
  let base = raw
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.includes('\\') || /\.gguf$/i.test(raw)) {
    base = raw.split(/[\\/]/).pop() || raw
  }
  base = base.replace(/\.gguf$/i, '')
  const tokens = base.split(/[-_\s]+/).filter(Boolean)
  const out: string[] = []
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    if (TOKEN_CASE[lower]) {
      out.push(TOKEN_CASE[lower])
    } else if (/^v?\d+(\.\d+)*[a-z]?$/i.test(tok)) {
      out.push(lower.startsWith('v') ? 'V' + tok.slice(1) : tok)
    } else if (/^\d{6,}$/.test(tok)) {
      out.push(tok)
    } else {
      out.push(tok.charAt(0).toUpperCase() + tok.slice(1))
    }
  }
  return out.join(' ')
}
