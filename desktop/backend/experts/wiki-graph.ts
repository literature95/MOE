// 专家 LLM-Wiki 纯计算：slug、wiki/index.md 目录树文本与 wiki/_graph.json 图谱构建（不含 IO）
import crypto from 'crypto'

export interface WikiGraphItem {
  path: string // vault 相对路径，如 notes/lessons.md 或 wiki/concepts/xxx.md
  title: string
  body: string
  group: string // 展示分组：'notes/'、'wiki/concepts/'、'wiki/entities/'、'wiki/comparisons/'
  pending?: boolean
}

export interface ExpertGraphData {
  updatedAt: string
  nodes: Array<{ id: string; label: string; group: string }>
  edges: Array<{ source: string; target: string; type: 'link' }>
}

/** 可读文件名 slug：保留中文等可读字符，仅剔除文件系统非法字符；全为符号时才回退短哈希 */
export function slugifyWiki(title: string, slug?: string): string {
  const raw = String(slug || title || '').trim()
  const cleaned = raw
    .replace(/[\\/:*?"<>|#^[\]]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 48)
  if (cleaned && /[一-龥A-Za-z0-9]/.test(cleaned)) return cleaned
  return `p-${crypto.createHash('sha1').update(raw || String(Date.now())).digest('hex').slice(0, 8)}`
}

function firstLine(body: string): string {
  const l = String(body || '')
    .split('\n')
    .map((s) => s.replace(/^#+\s*/, '').trim())
    .find((s) => s.length > 0)
  return l ? l.slice(0, 60) : ''
}

export function renderWikiIndexMarkdown(
  expertName: string,
  id: string,
  items: WikiGraphItem[]
): string {
  const lines: string[] = [
    `# ${expertName || id} · 知识底座索引`,
    '',
    '> 流向：sources/（只读原始证据）→ notes/（AI 起草、人工修订的协作层）→ wiki/（编译知识）· 核心规则见 CLAUDE.md',
    '',
  ]
  const groups = ['notes/', 'wiki/concepts/', 'wiki/entities/', 'wiki/comparisons/']
  for (const g of groups) {
    const list = items.filter((x) => x.group === g)
    lines.push(`## ${g}（${list.length}）`, '')
    if (!list.length) lines.push('- （暂无）')
    for (const item of list) {
      const summary = firstLine(item.body)
      lines.push(
        `- [[${item.title}]]（\`${item.path}\`）${item.pending ? ' · 待确认' : ''}${summary ? ` — ${summary}` : ''}`
      )
    }
    lines.push('')
  }
  return lines.join('\n')
}

export function buildWikiGraphData(
  expertName: string,
  id: string,
  prompt: string,
  docs: WikiGraphItem[]
): ExpertGraphData {
  const nodes: ExpertGraphData['nodes'] = [
    { id: 'CLAUDE.md', label: expertName || id, group: 'schema/' },
    ...docs.map((d) => ({ id: d.path, label: d.title, group: d.group })),
  ]
  const byKey = new Map<string, string>()
  for (const d of docs) {
    byKey.set(d.title.toLowerCase(), d.path)
    const base = (d.path.split('/').pop() || '').replace(/\.md$/, '')
    byKey.set(base.toLowerCase(), d.path)
    byKey.set(d.path.toLowerCase(), d.path)
  }
  const edges: ExpertGraphData['edges'] = []
  const seen = new Set<string>()
  const pushEdge = (source: string, target: string) => {
    if (!source || !target || source === target) return
    const key = `${source}->${target}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ source, target, type: 'link' })
  }
  for (const d of docs) {
    const text = `${d.title}\n${d.body}`
    for (const m of text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const t = byKey.get(m[1].trim().toLowerCase())
      if (t) pushEdge(d.path, t)
    }
    for (const other of docs) {
      if (other.path === d.path) continue
      if (other.title.length >= 2 && text.includes(other.title)) pushEdge(d.path, other.path)
    }
  }
  for (const d of docs) {
    if (d.group === 'wiki/concepts/' && d.title.length >= 2 && prompt.includes(d.title)) {
      pushEdge('CLAUDE.md', d.path)
    }
  }
  return { updatedAt: new Date().toISOString(), nodes, edges }
}
