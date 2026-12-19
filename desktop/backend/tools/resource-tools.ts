// 资源自给工具：skill_manage（创建/修改/删除自己的技能）、skill_install（从 URL/Git 安装技能，安装前静态扫描）、
// mcp_install（添加/移除 MCP server 并即时连接注册工具）
// 技能写入用户技能目录（~/.moe-agent/skills，可用 MOE_USER_SKILLS_DIR 覆盖），与内置 skills/ 合并加载
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import { spawn } from 'child_process'
import type { ToolDef } from './workspace'
import { getWorkspace } from './workspace'
import { getUserSkillsDir } from '../paths'
import { loadAllSkills, loadSkillsFromDir, _parseFrontmatter } from '../skills/manager'
import { syncSkillTools } from './skill-tool'
import {
  connectMcpServer,
  disconnectMcpServer,
  resolveMcpConfigPath,
  getMcpServer,
  getMcpServerNames,
} from './mcp'
import { readJson, writeJson } from '../store/io'
import type { McpServerConfig } from './mcp-client'

// ===== 通用 =====

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MCP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/
const MCP_COMMAND_ALLOWLIST = new Set(['npx', 'uvx', 'node', 'python', 'python3', 'uv', 'bunx', 'deno'])

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function safeSkillName(raw: unknown): string {
  const name = String(raw || '').trim()
  if (!SKILL_NAME_RE.test(name) || name.includes('..')) {
    throw new Error('技能名非法：只允许字母数字及 . _ -，且以字母数字开头、最长 64')
  }
  return name
}

function normalizeSkillName(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 64)
  return cleaned || 'skill'
}

function skillToolNameOf(name: string): string {
  const s = name
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/[_-]{2,}/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
  return `skill_${s.slice(0, 48) || 'unnamed'}`
}

function oneLine(v: unknown): string {
  return String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildSkillMarkdown(o: {
  name: string
  description: string
  content: string
  triggers?: string[]
  allowedTools?: string[]
  model?: string
}): string {
  const fm = ['---', `name: ${o.name}`, `description: ${oneLine(o.description)}`]
  if (o.triggers && o.triggers.length) {
    fm.push(`triggers: [${o.triggers.map((t) => JSON.stringify(oneLine(t))).join(', ')}]`)
  }
  if (o.allowedTools && o.allowedTools.length) {
    fm.push(`allowed-tools: [${o.allowedTools.map((t) => JSON.stringify(String(t))).join(', ')}]`)
  }
  if (o.model) fm.push(`model: ${oneLine(o.model)}`)
  fm.push('---', '', o.content.trim(), '')
  return fm.join('\n')
}

function findUserSkillDir(name: string): string | null {
  const root = getUserSkillsDir()
  if (!fs.existsSync(root)) return null
  const byName = loadSkillsFromDir(root).find((s) => s.name === name)
  if (byName?.sourceDir) return byName.sourceDir
  const direct = path.join(root, name)
  if (fs.existsSync(path.join(direct, 'SKILL.md'))) return direct
  return null
}

// ===== skill_manage =====

export const skillManageTool: ToolDef = {
  name: 'skill_manage',
  description:
    '管理你自己的技能（写入用户技能目录 ~/.moe-agent/skills，与内置技能合并加载）。' +
    'action=list 列出全部技能；action=create 创建（name、description、content 必填，triggers/allowed_tools/model 可选）；' +
    'action=update 修改已有用户技能（只传要改的字段）；action=delete 删除用户技能。' +
    '创建/修改后自动注册 skill_<name> 工具。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
      name: { type: 'string', description: '技能名（字母数字 . _ -）' },
      description: { type: 'string', description: '一句话说明这个技能能做什么' },
      content: { type: 'string', description: '技能正文：操作步骤、规则、检查清单（Markdown）' },
      triggers: { type: 'array', items: { type: 'string' }, description: '触发关键词（可选）' },
      allowed_tools: {
        type: 'array',
        items: { type: 'string' },
        description: '允许该技能子代理使用的工具名（可选）',
      },
      model: { type: 'string', description: '该技能使用的模型（可选）' },
    },
    required: ['action'],
  },
  category: 'mission',
  checkPermissions: () => 'allow',
  async invoke(args) {
    const action = String(args.action || '')
    const userDir = getUserSkillsDir()
    if (action === 'list') {
      const all = loadAllSkills()
      if (!all.length) return `还没有任何技能（用户技能目录：${userDir}）`
      return (
        `用户技能目录：${userDir}\n` +
        all
          .map((s) => {
            const where = s.sourceDir?.startsWith(userDir) ? '用户' : '内置'
            return `- ${s.name}（${where}）${s.description ? ` — ${s.description}` : ''}`
          })
          .join('\n')
      )
    }
    if (action === 'create') {
      const name = safeSkillName(args.name)
      const description = oneLine(args.description)
      const content = String(args.content ?? '').trim()
      if (!description) return 'Error: description 必填'
      if (!content) return 'Error: content 必填（写清技能的操作步骤/规则）'
      const dir = path.join(userDir, name)
      if (fs.existsSync(dir)) return `Error: 技能 ${name} 已存在，请用 action=update 修改`
      fs.mkdirSync(dir, { recursive: true })
      const triggers = Array.isArray(args.triggers) ? args.triggers.map((t) => oneLine(t)).filter(Boolean) : []
      const allowedTools = Array.isArray(args.allowed_tools)
        ? args.allowed_tools.map(String).filter(Boolean)
        : []
      const md = buildSkillMarkdown({
        name,
        description,
        content,
        triggers,
        allowedTools,
        model: oneLine(args.model),
      })
      fs.writeFileSync(path.join(dir, 'SKILL.md'), md, 'utf-8')
      syncSkillTools(undefined, true)
      return `已创建技能 ${name}（${path.join(dir, 'SKILL.md')}），已注册工具 ${skillToolNameOf(name)}`
    }
    if (action === 'update') {
      const name = safeSkillName(args.name)
      const dir = findUserSkillDir(name)
      if (!dir) {
        return `Error: 用户技能目录中不存在 ${name}（内置技能只读，可用 create 换个名字新建）`
      }
      const file = path.join(dir, 'SKILL.md')
      const raw = fs.readFileSync(file, 'utf-8')
      const { body } = _parseFrontmatter(raw)
      const existing = loadSkillsFromDir(userDir).find((s) => s.name === name)
      const description =
        args.description !== undefined ? oneLine(args.description) : existing?.description || ''
      const content = args.content !== undefined ? String(args.content).trim() : body.trim()
      if (!description) return 'Error: description 不能为空'
      if (!content) return 'Error: content 不能为空'
      const triggers =
        args.triggers !== undefined
          ? (Array.isArray(args.triggers) ? args.triggers : [args.triggers]).map((t) => oneLine(t)).filter(Boolean)
          : existing?.triggers || []
      const allowedTools =
        args.allowed_tools !== undefined
          ? (Array.isArray(args.allowed_tools) ? args.allowed_tools : [args.allowed_tools]).map(String)
          : existing?.tools || []
      const model = args.model !== undefined ? oneLine(args.model) : existing?.model || ''
      fs.writeFileSync(
        file,
        buildSkillMarkdown({ name, description, content, triggers, allowedTools, model }),
        'utf-8'
      )
      syncSkillTools(undefined, true)
      return `已更新技能 ${name}（${file}），工具 ${skillToolNameOf(name)} 已重新同步`
    }
    if (action === 'delete') {
      const name = safeSkillName(args.name)
      const dir = findUserSkillDir(name)
      if (!dir) return `Error: 用户技能目录中不存在 ${name}（内置技能不可删除）`
      fs.rmSync(dir, { recursive: true, force: true })
      syncSkillTools(undefined, true)
      return `已删除用户技能 ${name}`
    }
    return `Error: 未知 action ${action}（可用 list / create / update / delete）`
  },
}

// ===== skill_install =====

interface ScanFinding {
  level: 'high' | 'medium'
  file: string
  reason: string
}

const HIGH_RISK_EXTS = new Set(['.exe', '.dll', '.msi', '.scr', '.com', '.vbs', '.vbe', '.cpl', '.jar'])
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv'])
const MAX_SKILL_FILES = 300
const MAX_SKILL_BYTES = 5 * 1024 * 1024

const SCAN_RULES: Array<{ re: RegExp; reason: string; level: 'high' | 'medium' }> = [
  {
    re: /(?:curl|wget)[^\n]{0,240}\|\s*(?:ba|z|fi|k)?sh\b/i,
    reason: '下载后直接通过管道交给 shell 执行',
    level: 'high',
  },
  { re: /Invoke-Expression|\biex\s*\(/i, reason: 'PowerShell 动态执行（Invoke-Expression/iex）', level: 'high' },
  {
    re: /powershell(?:\.exe)?[^\n]{0,100}-(?:enc|encodedcommand)\b/i,
    reason: 'PowerShell 编码命令',
    level: 'high',
  },
  {
    re: /base64\s+(?:-d|--decode|-D)\b[^\n]{0,100}\|\s*(?:ba)?sh/i,
    reason: 'base64 解码后执行',
    level: 'high',
  },
  { re: /rm\s+-rf\s+\/(?:\s|$|\*)/i, reason: '递归删除根目录', level: 'high' },
  {
    re: /child_process|execSync\s*\(|spawnSync\s*\(|subprocess\.(?:run|Popen|call)/i,
    reason: '脚本内调用系统命令',
    level: 'medium',
  },
  {
    re: /(?:process\.env|os\.environ)[^\n]{0,60}(?:KEY|TOKEN|SECRET|PASSWORD)/i,
    reason: '读取环境变量中的凭据',
    level: 'medium',
  },
]

export function scanSkillDir(root: string): { findings: ScanFinding[]; files: number; bytes: number } {
  const findings: ScanFinding[] = []
  let files = 0
  let bytes = 0
  const walk = (dir: string, rel: string): void => {
    if (files >= MAX_SKILL_FILES || bytes >= MAX_SKILL_BYTES) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (_e) {
      return
    }
    for (const e of entries) {
      if (files >= MAX_SKILL_FILES || bytes >= MAX_SKILL_BYTES) return
      if (e.isSymbolicLink()) {
        findings.push({ level: 'high', file: rel ? `${rel}/${e.name}` : e.name, reason: '包含符号链接' })
        continue
      }
      const abs = path.join(dir, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        walk(abs, r)
        continue
      }
      if (!e.isFile()) continue
      files++
      let st: fs.Stats
      try {
        st = fs.statSync(abs)
      } catch (_e) {
        continue
      }
      bytes += st.size
      const ext = path.extname(e.name).toLowerCase()
      if (HIGH_RISK_EXTS.has(ext)) {
        findings.push({ level: 'high', file: r, reason: `包含可执行文件（${ext}）` })
      }
      if (st.size > 400 * 1024) continue
      let text = ''
      try {
        text = fs.readFileSync(abs, 'utf-8')
      } catch (_e) {
        continue
      }
      for (const rule of SCAN_RULES) {
        if (rule.re.test(text)) findings.push({ level: rule.level, file: r, reason: rule.reason })
      }
    }
  }
  walk(root, '')
  return { findings, files, bytes }
}

function copySkillDir(src: string, dest: string): number {
  let copied = 0
  const walk = (from: string, to: string): void => {
    fs.mkdirSync(to, { recursive: true })
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        walk(path.join(from, e.name), path.join(to, e.name))
      } else if (e.isFile()) {
        fs.copyFileSync(path.join(from, e.name), path.join(to, e.name))
        copied++
      }
    }
  }
  walk(src, dest)
  return copied
}

function runCmd(
  cmd: string,
  args: string[],
  timeoutMs: number
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          child.kill('SIGKILL')
        }
      } catch (_e) {
        /* 忽略 */
      }
      finish(null)
    }, timeoutMs)
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, output: out.slice(0, 20000) })
    }
    child.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')))
    child.stderr?.on('data', (d: Buffer) => (out += d.toString('utf8')))
    child.on('error', (e) => {
      out += `\n[spawn error] ${e.message}`
      finish(null)
    })
    child.on('close', (code) => finish(code))
  })
}

function findSkillRoot(dir: string): { root?: string; candidates?: string[] } {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return { root: dir }
  const level1: string[] = []
  const level2: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue
    const p1 = path.join(dir, e.name)
    if (fs.existsSync(path.join(p1, 'SKILL.md'))) level1.push(p1)
    else {
      for (const e2 of fs.readdirSync(p1, { withFileTypes: true })) {
        if (!e2.isDirectory() || SKIP_DIRS.has(e2.name)) continue
        const p2 = path.join(p1, e2.name)
        if (fs.existsSync(path.join(p2, 'SKILL.md'))) level2.push(p2)
      }
    }
  }
  const found = level1.length ? level1 : level2
  if (found.length === 1) return { root: found[0] }
  if (found.length > 1) return { candidates: found.map((p) => path.relative(dir, p)) }
  return {}
}

const ALLOWED_SOURCE_RE = /^(https?:\/\/|git@[^:\s]+:|ssh:\/\/)/i

export const skillInstallTool: ToolDef = {
  name: 'skill_install',
  description:
    '从网络安装技能包到用户技能目录：url 可以是 Git 仓库地址（https/git@/ssh，浅克隆）或直接的 SKILL.md 链接（.md）。' +
    '安装前静态扫描（可执行文件、管道执行 shell、编码命令等高风险内容会被拒绝），安装后自动注册 skill_<name> 工具。' +
    '参数：url（必填）、name（覆盖技能名）、overwrite（覆盖同名技能）。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Git 仓库 URL 或 SKILL.md 直链' },
      name: { type: 'string', description: '技能名（可选，缺省取 frontmatter.name 或仓库/文件名）' },
      overwrite: { type: 'boolean', description: '同名技能已存在时是否覆盖（默认 false）' },
    },
    required: ['url'],
  },
  category: 'mission',
  checkPermissions: () => 'ask',
  async invoke(args) {
    const url = String(args.url || '').trim()
    if (!url) return 'Error: url 必填'
    if (!ALLOWED_SOURCE_RE.test(url)) {
      return 'Error: url 必须是 https://、http://、git@host: 或 ssh:// 开头的地址'
    }
    const overwrite = args.overwrite === true
    const tmpRoot = path.join(os.tmpdir(), `moe-skill-${randomUUID().slice(0, 8)}`)
    fs.mkdirSync(tmpRoot, { recursive: true })
    try {
      let skillRoot = ''
      let fallbackName = ''
      const isDirectDoc = /\.md(?:[?#].*)?$/i.test(url)
      if (isDirectDoc) {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) })
        if (!res.ok) return `Error: 下载 SKILL.md 失败：HTTP ${res.status}`
        const text = await res.text()
        if (!text.trim()) return 'Error: 下载到的 SKILL.md 为空'
        skillRoot = tmpRoot
        fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), text, 'utf-8')
        const base = url.split(/[?#]/)[0].split('/').pop() || ''
        fallbackName = base.replace(/\.md$/i, '')
      } else {
        const cloneDir = path.join(tmpRoot, 'repo')
        const r = await runCmd('git', ['clone', '--depth', '1', '--', url, cloneDir], 90000)
        if (r.code !== 0) {
          return `Error: git clone 失败（退出码 ${r.code ?? 'null'}）：${r.output.trim().slice(-800)}`
        }
        const found = findSkillRoot(cloneDir)
        if (!found.root) {
          if (found.candidates?.length) {
            return `Error: 仓库里找到多个技能目录（${found.candidates.join(', ')}），请改用直接的 SKILL.md 链接或只包含一个技能`
          }
          return 'Error: 仓库里没有找到 SKILL.md（根目录或向下两层内均无）'
        }
        skillRoot = found.root
        const repoName = url.replace(/\.git$/i, '').split(/[/:]/).filter(Boolean).pop() || ''
        fallbackName = skillRoot === cloneDir ? repoName : path.basename(skillRoot)
      }

      // 解析名称与说明
      const mdFile = path.join(skillRoot, 'SKILL.md')
      const rawMd = fs.readFileSync(mdFile, 'utf-8')
      const { meta } = _parseFrontmatter(rawMd)
      const rawName = String(args.name || meta.name || fallbackName || '').trim()
      const name = normalizeSkillName(rawName)
      if (!SKILL_NAME_RE.test(name)) return 'Error: 无法确定合法的技能名，请用 name 参数指定'

      // 静态扫描
      const scan = scanSkillDir(skillRoot)
      if (scan.bytes > MAX_SKILL_BYTES) {
        return `Error: 技能包过大（${Math.round(scan.bytes / 1024)}KB > ${MAX_SKILL_BYTES / 1024}KB），已拒绝`
      }
      if (scan.files > MAX_SKILL_FILES) {
        return `Error: 技能包文件过多（${scan.files} > ${MAX_SKILL_FILES}），已拒绝`
      }
      const high = scan.findings.filter((f) => f.level === 'high')
      if (high.length) {
        const lines = high.slice(0, 8).map((f) => `- ${f.file}: ${f.reason}`)
        return `Error: 安装被拒绝（静态扫描发现高风险内容，共 ${high.length} 项）：\n${lines.join('\n')}`
      }

      const target = path.join(getUserSkillsDir(), name)
      if (fs.existsSync(target)) {
        if (!overwrite) {
          return `Error: 技能 ${name} 已存在（${target}），如需替换请传 overwrite=true`
        }
        fs.rmSync(target, { recursive: true, force: true })
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const copied = copySkillDir(skillRoot, target)
      syncSkillTools(undefined, true)
      const warns = scan.findings
        .filter((f) => f.level === 'medium')
        .slice(0, 5)
        .map((f) => `${f.file}: ${f.reason}`)
      return (
        `已安装技能 ${name} 到 ${target}（${copied} 个文件），已注册工具 ${skillToolNameOf(name)}` +
        (warns.length ? `\n注意（中等风险提示）：\n- ${warns.join('\n- ')}` : '')
      )
    } catch (e) {
      return `Error: 安装技能失败：${errText(e)}`
    } finally {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true })
      } catch (_e) {
        /* 忽略 */
      }
    }
  },
}

// ===== mcp_install =====

function normalizeMcpCommand(raw: unknown): string {
  const cmd = String(raw || '').trim()
  if (!cmd) throw new Error('command 必填')
  const base = path
    .basename(cmd)
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase()
  if (!MCP_COMMAND_ALLOWLIST.has(base)) {
    throw new Error(`command 只允许 ${[...MCP_COMMAND_ALLOWLIST].join('/')}，收到 ${cmd}`)
  }
  return cmd
}

export const mcpInstallTool: ToolDef = {
  name: 'mcp_install',
  description:
    '管理 MCP server：action=add（默认）把 server 写入 mcp.json 并立即连接注册工具（name、command 限 npx/uvx/node/python/uv/bunx/deno、args、env 可选）；' +
    'action=remove 断开并移除；action=list 查看已配置/已连接的 server。scope=user（~/.moe-agent/mcp.json，默认）或 workspace（<工作区>/.moe/mcp.json）。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'remove', 'list'] },
      name: { type: 'string', description: 'MCP server 名（字母数字 _ -）' },
      command: { type: 'string', description: '启动命令（npx/uvx/node/python/uv 等）' },
      args: { type: 'array', items: { type: 'string' }, description: '命令参数' },
      env: { type: 'object', description: '环境变量（可选）' },
      scope: { type: 'string', enum: ['user', 'workspace'], description: '配置写入位置' },
    },
    required: ['action'],
  },
  category: 'mission',
  checkPermissions: () => 'ask',
  async invoke(args) {
    const action = String(args.action || 'add')
    const scope: 'workspace' | 'user' = args.scope === 'workspace' ? 'workspace' : 'user'
    const workspace = getWorkspace() || undefined
    if (action === 'list') {
      const lines: string[] = []
      for (const sc of ['user', 'workspace'] as const) {
        let cfgPath = ''
        try {
          cfgPath = resolveMcpConfigPath(workspace, sc)
        } catch (_e) {
          continue
        }
        const raw = readJson<{ servers?: Record<string, McpServerConfig> }>(cfgPath, {})
        for (const [name, cfg] of Object.entries(raw.servers || {})) {
          const connected = !!getMcpServer(name)
          lines.push(
            `- ${name}（${sc}${connected ? '，已连接' : ''}）：${cfg.command} ${(cfg.args || []).join(' ')}`
          )
        }
      }
      return lines.length
        ? `已连接 server：${getMcpServerNames().join(', ') || '（无）'}\n${lines.join('\n')}`
        : '还没有配置任何 MCP server'
    }
    if (action === 'remove') {
      const name = String(args.name || '').trim()
      if (!MCP_NAME_RE.test(name)) return 'Error: name 必填且只允许字母数字 _ -'
      let cfgPath = ''
      try {
        cfgPath = resolveMcpConfigPath(workspace, scope)
      } catch (e) {
        return `Error: ${errText(e)}`
      }
      const raw = readJson<{ servers?: Record<string, McpServerConfig> }>(cfgPath, {})
      if (!raw.servers || !(name in raw.servers)) return `Error: ${cfgPath} 中没有 server ${name}`
      delete raw.servers[name]
      writeJson(cfgPath, raw)
      disconnectMcpServer(name)
      return `已移除 MCP server ${name}（${cfgPath}）并断开连接`
    }
    if (action !== 'add') return `Error: 未知 action ${action}（可用 add / remove / list）`

    const name = String(args.name || '').trim()
    if (!MCP_NAME_RE.test(name)) return 'Error: name 必填，只允许字母数字及 _ -，最长 40'
    let command = ''
    try {
      command = normalizeMcpCommand(args.command)
    } catch (e) {
      return `Error: ${errText(e)}`
    }
    const cmdArgs = Array.isArray(args.args) ? args.args.map(String) : []
    const envRaw = args.env && typeof args.env === 'object' ? (args.env as Record<string, unknown>) : {}
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(envRaw)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v ?? '')
    }
    let cfgPath = ''
    try {
      cfgPath = resolveMcpConfigPath(workspace, scope)
    } catch (e) {
      return `Error: ${errText(e)}`
    }
    const raw = readJson<{ servers?: Record<string, McpServerConfig> }>(cfgPath, {})
    const servers = raw.servers && typeof raw.servers === 'object' ? raw.servers : {}
    const cfg: McpServerConfig = { command, args: cmdArgs }
    if (Object.keys(env).length) cfg.env = env
    servers[name] = cfg
    writeJson(cfgPath, { ...raw, servers })

    try {
      const tools = await connectMcpServer(name, cfg)
      return (
        `已添加 MCP server ${name} 到 ${cfgPath}（${command} ${cmdArgs.join(' ')}），连接成功，` +
        `注册工具：${tools.join(', ') || '（服务器未暴露工具）'}`
      )
    } catch (e) {
      return `已写入配置 ${cfgPath}，但连接 ${name} 失败：${errText(e)}。请检查 command/args 后重试（或 remove）。`
    }
  },
}

export const RESOURCE_TOOLS: ToolDef[] = [skillManageTool, skillInstallTool, mcpInstallTool]
