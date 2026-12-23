// 按需构建专家工具（expert_forge）：
// 任务执行中「需要什么专家就构建什么专家」——凭角色名 + 职责描述现场内化一位专家，
// 并自动加入当前任务的协作专家列表（expertIds），让下轮起立刻以该专家的准则推进。
// 也支持 list（查看已有专家）与 attach（把已有专家加入当前任务）。
import type { ToolDef } from './workspace'
import { listExperts, getExpert } from '../experts/manager'
import { forgeExpert } from '../experts/forge'
import { getCurrentMissionId } from '../missions/context'
import { loadMission, updateMission, normalizeExpertIds, appendEvent } from '../missions/store'
import { resolveLLMFromConfig } from '../missions/llm'

function requireMissionId(): string {
  const id = getCurrentMissionId()
  if (!id) throw new Error('该工具只能在任务（mission）运行中使用')
  return id
}

export const expertForgeTool: ToolDef = {
  name: 'expert_forge',
  description:
    '按需构建专家：当当前任务需要某种专门能力而现有专家不足时，用本工具现场内化一位新专家。' +
    'action=forge（默认）：给 name（角色名）+ role（职责与能力描述）即可生成并加入当前任务协作列表；' +
    'action=list：列出所有可用专家；action=attach：把已有 expert_id 加入当前任务协作列表。' +
    '构建出的专家具有持久化的内化手册，可作为本任务或后续任务的协作专家。',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['forge', 'list', 'attach'], description: '默认 forge' },
      name: { type: 'string', description: '新专家的角色名（forge 必填）' },
      role: { type: 'string', description: '这位专家的职责与能力描述（forge 必填）' },
      constraints: { type: 'string', description: '补充约束或输出规范（可选）' },
      expert_id: { type: 'string', description: '已有专家 id（attach 必填）' },
    },
  },
  category: 'mission',
  async invoke(args) {
    const action = String(args.action || 'forge').trim()
    const mid = getCurrentMissionId()
    if (action === 'list') {
      const all = listExperts()
      return all.length
        ? all.map((e) => `- ${e.name} (${e.id}) v${e.version}：${e.description || e.prompt.slice(0, 80)}`).join('\n')
        : '暂无已内化专家，可用 action=forge 现场构建。'
    }
    if (action === 'attach') {
      const id = requireMissionId()
      const expertId = String(args.expert_id || '').trim()
      if (!expertId || !getExpert(expertId)) return `Error: 未找到专家 ${expertId || '(空)'}`
      const m = loadMission(id)
      if (!m) return 'Error: 未找到当前任务'
      const ids = normalizeExpertIds([...(m.expertIds || [])], expertId)
      updateMission(id, { expertIds: ids })
      appendEvent(id, { type: 'status', status: m.status, reason: `attach expert ${expertId}` })
      return `已将专家 ${expertId} 加入当前任务协作列表（共 ${ids.length} 位）。`
    }
    // forge
    const name = String(args.name || '').trim()
    const role = String(args.role || '').trim()
    if (!name || !role) return 'Error: forge 需要 name（角色名）与 role（职责与能力描述）'
    const llm = resolveLLMFromConfig()
    const expert = await forgeExpert({
      name,
      role,
      constraints: args.constraints ? String(args.constraints) : undefined,
      llm: llm
        ? {
            provider: llm.provider,
            base_url: llm.base_url,
            api_key: llm.api_key,
            model: llm.model,
            temperature: 0.2,
          }
        : undefined,
    })
    if (mid) {
      const m = loadMission(mid)
      if (m) {
        const ids = normalizeExpertIds([...(m.expertIds || [])], expert.id)
        updateMission(mid, { expertIds: ids })
        appendEvent(mid, {
          type: 'status',
          status: m.status,
          reason: `forge expert ${expert.name} (${expert.id}) v${expert.version}`,
        })
        return (
          `已按需构建专家「${expert.name}」(${expert.id}) v${expert.version}，手册 ${expert.prompt.length} 字，` +
          `并加入当前任务协作列表（共 ${ids.length} 位）：${ids.join('、')}。下轮起将以该专家准则推进。`
        )
      }
    }
    return `已按需构建专家「${expert.name}」(${expert.id}) v${expert.version}，手册 ${expert.prompt.length} 字（当前不在任务上下文中，未自动挂载）。`
  },
}

export const EXPERT_TOOLS: ToolDef[] = [expertForgeTool]
