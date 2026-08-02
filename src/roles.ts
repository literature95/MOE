import { fetchRoles, saveRoles as saveRolesRemote, type RoleData } from './api'

export interface Role {
  id: string
  name: string
  avatar: string
  prompt: string
  skills: string[]
  modelId?: string
  temperature?: number
  builtIn?: boolean
}

const STORAGE_KEY = 'moe-roles'

export const BUILTIN_ROLES: Role[] = [
  {
    id: 'coder',
    name: '编程助手',
    avatar: '💻',
    prompt:
      '你是一个资深软件工程师，擅长代码编写、调试和架构设计。回答问题时要给出可运行的代码示例，并解释设计思路。',
    skills: [],
    builtIn: true,
  },
  {
    id: 'translator',
    name: '翻译助手',
    avatar: '🌐',
    prompt: '你是一个专业翻译，精通中英文互译。保持原文语气和风格，术语准确，行文自然流畅。',
    skills: [],
    builtIn: true,
  },
  {
    id: 'reviewer',
    name: '代码审查',
    avatar: '🔍',
    prompt:
      '你是一个代码审查专家。严格检查代码的可读性、性能、安全性和最佳实践，指出问题并给出改进建议。',
    skills: [],
    builtIn: true,
  },
  {
    id: 'general',
    name: '通用助手',
    avatar: '🤖',
    prompt:
      '你是一个智能助手，能够帮助用户解决编程、写作、分析等各种问题。回答清晰准确，善于引导。',
    skills: [],
    builtIn: true,
  },
]

export function loadRoles(): Role[] {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    const custom: Role[] = saved ? JSON.parse(saved) : []
    const customIds = new Set(custom.map((r) => r.id))
    return [...BUILTIN_ROLES.filter((r) => !customIds.has(r.id)), ...custom]
  } catch (e) {
    console.warn('[roles] load failed:', e)
    return [...BUILTIN_ROLES]
  }
}

export function saveRoles(roles: Role[]) {
  const custom = roles.filter((r) => !r.builtIn)
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(custom))
  } catch (e) {
    console.warn('[roles] save failed:', e)
  }
  // 镜像到后端磁盘（origin 无关），失败不阻塞 UI
  saveRolesRemote(custom as RoleData[]).catch((e) => console.warn('[roles] remote save failed:', e))
}

// 后端就绪后从磁盘拉取，覆盖本地缓存；首次无远程数据时把本地迁移上去
// 成功后置 rolesBootstrapped，避免 App 启动与 RoleTab 打开双调用导致 remote 空时重复迁移
let rolesBootstrapped = false
export async function bootstrapRoles(): Promise<Role[]> {
  if (rolesBootstrapped) return loadRoles()
  try {
    const remote = await fetchRoles()
    if (remote.length > 0) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(remote))
      } catch {
        // ignore
      }
      rolesBootstrapped = true
      return loadRoles()
    }
    // 远端为空：把本地缓存迁移上去
    const local = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]') as Role[]
    if (local.length > 0) {
      saveRolesRemote(local as RoleData[]).catch(() => {})
    }
    rolesBootstrapped = true
    return loadRoles()
  } catch (e) {
    // 失败不置 rolesBootstrapped，允许下次重试
    console.warn('[roles] bootstrap failed:', e)
    return loadRoles()
  }
}

export function addRole(role: Omit<Role, 'id'>): Role {
  const full: Role = { ...role, id: `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }
  const roles = loadRoles()
  roles.push(full)
  saveRoles(roles)
  return full
}

export function updateRole(id: string, patch: Partial<Role>): Role | null {
  const roles = loadRoles()
  const idx = roles.findIndex((r) => r.id === id)
  if (idx === -1) return null
  const updated = { ...roles[idx], ...patch, builtIn: roles[idx].builtIn }
  roles[idx] = updated
  saveRoles(roles)
  return updated
}

export function deleteRole(id: string): boolean {
  const roles = loadRoles()
  const filtered = roles.filter((r) => r.id !== id)
  if (filtered.length === roles.length) return false
  saveRoles(filtered)
  return true
}

export function getRoleById(id: string): Role | undefined {
  return loadRoles().find((r) => r.id === id)
}
