// Harness 组件注册表（思路借鉴 harness2：模型权重固定，改「上下文构造 + 工具接口 + 记忆 + 子 Agent」）。
// 目标：让 4B 小模型少做自由发挥 —— 按任务类型选一组窄而准的提示片段、工具子集、确定性检查器与记忆策略。
import type { Mission } from '../missions/types'

export type HarnessKind = 'writing' | 'research' | 'code' | 'general'

export type HarnessComponentKind = 'prompt' | 'tools' | 'checks' | 'memory'

/** 记忆层：任务层（本次任务自己的记忆）恒开；专家层与项目层按策略额外注入 */
export type HarnessMemoryLayer = 'task' | 'expert' | 'project'

export interface HarnessComponent {
  id: string
  kind: HarnessComponentKind
  title: string
  /** 提示片段（kind=prompt） */
  body?: string
  /** 工具白名单（kind=tools）：任务协调类工具始终保留 */
  tools?: string[]
  /** 确定性检查器 id（kind=checks） */
  checks?: string[]
  /** 记忆检索策略（kind=memory）：在任务层之外还要注入哪些层 */
  memory?: HarnessMemoryLayer[]
}

export interface HarnessProfile {
  id: string
  kind: HarnessKind
  name: string
  /** 目标文本匹配规则 */
  match: RegExp[]
  priority: number
  components: HarnessComponent[]
}

/** 任务协调类工具：任何 profile 都必须保留，否则任务无法自组织 */
export const HARNESS_CORE_TOOLS = [
  'mission_update',
  'mission_report',
  'mission_ask',
  'mission_answer',
  'mission_gate',
  'mission_spawn',
  'remember',
  'memories',
  'forget',
  'resource_request',
  'read_file',
  'write_file',
  'edit_file',
  'glob',
  'grep',
]

const FILE_TOOLS = ['read_file', 'write_file', 'edit_file', 'glob', 'grep']

export const HARNESS_PROFILES: HarnessProfile[] = [
  {
    id: 'writing',
    kind: 'writing',
    name: '长篇创作',
    match: [/小说|长篇|写作|章节|连载|大纲|世界观|人物设定|续写|故事/],
    priority: 30,
    components: [
      {
        id: 'writing.prompt',
        kind: 'prompt',
        title: '长篇创作节奏',
        body: [
          '## 创作节奏（长篇）',
          '- 这是日积月累的活：一次只推进一小步（一个场景、一段大纲、一章草稿），写完立刻落盘到工作区，不要试图一次写完整个目标。',
          '- 每轮结束前更新真相文件：把本章确立的人物状态、伏笔、时间线写进工作区的真相文件，下一轮以它为准，不要凭记忆续写。',
          '- 正文只写正文：不要在正文里插入解释、总结或「以下是章节内容」这类包装语。',
          '- 章节完成后自检：字数达标、人物称谓一致、上一章的钩子有交代、章末留悬念。',
        ].join('\n'),
      },
      {
        id: 'writing.tools',
        kind: 'tools',
        title: '创作工具子集',
        tools: [...FILE_TOOLS, 'bash', 'web_search', 'web_fetch', 'ocr_image'],
      },
      {
        id: 'writing.checks',
        kind: 'checks',
        title: '创作确定性检查',
        checks: ['output_exists', 'word_count', 'truth_file_present'],
      },
      {
        id: 'writing.memory',
        kind: 'memory',
        title: '创作记忆策略',
        memory: ['expert', 'project'],
      },
    ],
  },
  {
    id: 'research',
    kind: 'research',
    name: '调研核实',
    match: [/调研|研究|核实|查证|报告|竞品|市场|文献|综述|情报|搜索/],
    priority: 25,
    components: [
      {
        id: 'research.prompt',
        kind: 'prompt',
        title: '调研取证规范',
        body: [
          '## 调研规范',
          '- 先列提纲与关键问题，再分头取证；每个结论都要能指到来源（URL 或工作区文件路径）。',
          '- 区分「已核实事实 / 来源说法 / 你的推断」，三者不要混写。',
          '- 来源冲突时并列呈现并说明取舍依据，不要只留一个说法。',
          '- 查不到就写「未查到」，不要用记忆里的旧数据冒充现查结果。',
        ].join('\n'),
      },
      {
        id: 'research.tools',
        kind: 'tools',
        title: '调研工具子集',
        tools: [...FILE_TOOLS, 'web_search', 'web_fetch', 'browser_click', 'browser_exec', 'browser_input', 'bash'],
      },
      {
        id: 'research.checks',
        kind: 'checks',
        title: '调研确定性检查',
        checks: ['output_exists', 'citation_present'],
      },
      {
        id: 'research.memory',
        kind: 'memory',
        title: '调研记忆策略',
        memory: ['expert', 'project'],
      },
    ],
  },
  {
    id: 'code',
    kind: 'code',
    name: '工程实现',
    match: [/代码|编程|重构|修 bug|修复|实现|部署|构建|接口|数据库|前端|测试/],
    priority: 20,
    components: [
      {
        id: 'code.prompt',
        kind: 'prompt',
        title: '工程实现规范',
        body: [
          '## 实现规范',
          '- 先读现有代码与配置，再动手；改动最小且与项目现有风格一致。',
          '- 交付前必须跑通验证命令（测试 / 构建 / 类型检查），把命令与退出码写进报告。',
          '- 改动落在文件里，不只写在回复里；给出绝对路径。',
          '- 不确定的 API 用法先查仓库里已有的用法或官方文档，不要凭印象编。',
        ].join('\n'),
      },
      {
        id: 'code.tools',
        kind: 'tools',
        title: '工程工具子集',
        tools: [...FILE_TOOLS, 'bash', 'grep', 'glob', 'git_status', 'git_diff', 'git_log', 'web_fetch'],
      },
      {
        id: 'code.checks',
        kind: 'checks',
        title: '工程确定性检查',
        checks: ['output_exists'],
      },
      {
        id: 'code.memory',
        kind: 'memory',
        title: '工程记忆策略',
        // 工程实现最需要知道「这个项目自己是什么规矩」，其次才是通用专家知识
        memory: ['project', 'expert'],
      },
    ],
  },
  {
    id: 'general',
    kind: 'general',
    name: '通用',
    match: [],
    priority: 0,
    components: [
      {
        id: 'general.prompt',
        kind: 'prompt',
        title: '通用节奏',
        body: '## 通用节奏\n- 一次只推进一个小步骤，做完落盘；每轮用三句话说明做了什么、验证了什么、下一步做什么。',
      },
      {
        id: 'general.memory',
        kind: 'memory',
        title: '通用记忆策略',
        memory: ['expert', 'project'],
      },
    ],
  },
]

export function selectHarnessProfile(objective: string, extra = ''): HarnessProfile {
  const text = `${objective || ''} ${extra || ''}`
  let best: HarnessProfile = HARNESS_PROFILES[HARNESS_PROFILES.length - 1]
  for (const p of HARNESS_PROFILES) {
    if (!p.match.length) continue
    if (p.match.some((re) => re.test(text)) && p.priority >= best.priority) best = p
  }
  return best
}

export function harnessProfileById(id: string): HarnessProfile {
  return HARNESS_PROFILES.find((p) => p.id === id) || HARNESS_PROFILES[HARNESS_PROFILES.length - 1]
}

/** 校验并归一化 profile id（非法值按未指定处理 → 自动选型） */
export function normalizeHarnessProfileId(id?: unknown): string | undefined {
  const s = String(id ?? '').trim()
  if (!s) return undefined
  return HARNESS_PROFILES.some((p) => p.id === s) ? s : undefined
}

/** 任务实际使用的 profile：优先取任务上显式指定的，否则按目标自动选型 */
export function resolveMissionHarness(mission: Pick<Mission, 'objective' | 'title' | 'subgoals'>): HarnessProfile {
  const explicit = (mission as unknown as { harnessProfile?: string }).harnessProfile
  if (explicit) return harnessProfileById(explicit)
  return selectHarnessProfile(mission.objective || '', mission.title || '')
}

/** 组装提示片段 */
export function harnessPromptBlock(profile: HarnessProfile): string {
  const bodies = profile.components.filter((c) => c.kind === 'prompt' && c.body).map((c) => c.body as string)
  return bodies.join('\n\n')
}

/** 工具白名单：null 表示不收窄 */
export function harnessToolAllowlist(profile: HarnessProfile): Set<string> | null {
  const comp = profile.components.find((c) => c.kind === 'tools')
  if (!comp?.tools?.length) return null
  return new Set([...HARNESS_CORE_TOOLS, ...comp.tools])
}

/** 确定性检查器 id 列表 */
export function harnessCheckIds(profile: HarnessProfile): string[] {
  return profile.components.flatMap((c) => (c.kind === 'checks' ? c.checks || [] : []))
}

/** 记忆检索策略：在任务层之外还要注入哪些层（任务层恒开） */
export function harnessMemoryLayers(profile: HarnessProfile): HarnessMemoryLayer[] {
  const comp = profile.components.find((c) => c.kind === 'memory')
  return comp?.memory || []
}

/** 该 profile 是否注入某一记忆层 */
export function harnessHasMemoryLayer(profile: HarnessProfile, layer: HarnessMemoryLayer): boolean {
  return harnessMemoryLayers(profile).includes(layer)
}

/** profile 概览（前端 / API 用） */
export function harnessProfileSummaries(): {
  id: string
  kind: HarnessKind
  name: string
  priority: number
  tools: string[] | null
  checks: string[]
  memory: HarnessMemoryLayer[]
}[] {
  return HARNESS_PROFILES.map((p) => {
    const allow = harnessToolAllowlist(p)
    return {
      id: p.id,
      kind: p.kind,
      name: p.name,
      priority: p.priority,
      tools: allow ? [...allow] : null,
      checks: harnessCheckIds(p),
      memory: harnessMemoryLayers(p),
    }
  })
}
