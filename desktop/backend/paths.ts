// 项目路径解析：统一处理「源码目录」与「编译产物目录」的层级差异
// 背景：Scheme B 后编译产物从 backend/ 移到 dist/backend/，
// 直接用 path.join(__dirname, '..', 'skills') 会解析到 dist/skills（不存在）。
// 改为向上查找 package.json 定位项目根，与编译输出深度解耦。
import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * 从 dir 向上查找最近包含 package.json 的目录，作为项目根。
 * 找不到返回 dir 本身（降级，不抛错）。
 */
function findProjectRoot(start: string): string {
  let cur = start
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return start
}

let cachedRoot: string | null = null

/**
 * 项目根目录（含 package.json）。结果缓存，避免重复磁盘查找。
 */
export function getProjectRoot(): string {
  if (cachedRoot) return cachedRoot
  cachedRoot = findProjectRoot(__dirname)
  return cachedRoot
}

/**
 * 项目根下的 skills/ 目录绝对路径。
 * router.ts 的 /api/skills 与 chat.ts 的技能加载共用此函数，
 * 保证两端读取同一目录，避免 Scheme B 重构后的路径漂移。
 */
export function getSkillsDir(): string {
  // 打包态：主进程 spawn daemon 时传入 MOE_RESOURCES_PATH，指向 extraResources 的 resources/
  const packagedResources = process.env.MOE_RESOURCES_PATH
  if (packagedResources) return path.join(packagedResources, 'skills')
  return path.join(getProjectRoot(), 'skills')
}

/**
 * 用户技能目录（可写）：skill_manage / skill_install 创建或安装的技能放这里，
 * 与内置 skills/ 目录合并加载（同名时用户目录覆盖内置），升级/重装应用不丢失。
 * MOE_USER_SKILLS_DIR 可覆盖（测试隔离）。
 */
export function getUserSkillsDir(): string {
  return process.env.MOE_USER_SKILLS_DIR || path.join(os.homedir(), '.moe-agent', 'skills')
}
