// ChatConfig 装配：传输层（http/pipe）共用，按 body.config 构造上下文压缩器（Layer 7）。
// 挂载点已在 chat.ts 循环顶部（§12.1）与反应式 413 路径（§12.3）就绪，
// 本模块补齐「谁构造 compactor + contextWindow 从哪来」：
//   1. contextWindow 优先取显式值（config.contextWindow > 0），否则 resolveContextWindow 自动推导
//   2. provider + model 齐全时才装配压缩器（缺配置时压缩不可用，不影响主链路）
//   3. T2.6 透传 getActivePlan：压缩器装配时还没有 planState（chat.ts 内才创建），
//      用函数闭包延迟读取 config.__getActivePlanForCompactor（chat.ts 在 planState 装配后回填）
import type { ChatConfig } from './chat'
import { createCompactor, resolveContextWindow, collectFileAttachments } from './store/compaction'

export function buildChatConfig(raw: Record<string, unknown>): ChatConfig {
  const config = raw as ChatConfig
  const provider = String(config.provider || '')
  const model = String(config.model || '')
  if (!provider || !model) return config

  const contextWindow =
    typeof config.contextWindow === 'number' && config.contextWindow > 0
      ? config.contextWindow
      : resolveContextWindow(provider, model)

  const compactor = createCompactor({
    provider,
    base_url: String(config.base_url || ''),
    api_key: String(config.api_key || ''),
    model,
    temperature: config.temperature ?? 0.7,
    contextWindow,
    workspace: String(config.workspace || ''),
    collectAttachments: (summarized, ws) => collectFileAttachments(summarized, ws),
    // T2.6 透传 plan 重注入：chat.ts 装配 planState 后回填 config.__getActivePlanForCompactor
    getActivePlan: () => {
      const getter = (config as ChatConfig & { __getActivePlanForCompactor?: () => { content: string; file: string } | null })
        .__getActivePlanForCompactor
      return getter ? getter() : null
    },
    // T2.2 透传最近文件重注入：chat.ts 装配后回填 config.__getRecentFilesForCompactor
    getRecentFiles: () => {
      const getter = (config as ChatConfig & { __getRecentFilesForCompactor?: () => string[] }).__getRecentFilesForCompactor
      return getter ? getter() : []
    },
    // T2.2 透传激活技能重注入：chat.ts 装配后回填 config.__getActiveSkillsForCompactor
    getActiveSkills: () => {
      const getter = (config as ChatConfig & { __getActiveSkillsForCompactor?: () => Array<{ name: string; description: string }> }).__getActiveSkillsForCompactor
      return getter ? getter() : []
    },
    // P1-6 透传 KV cache 前缀：chat.ts 装配 messages 后回填 config.__getPrefixForCompactor
    getPrefix: (msgs, cutPoint) => {
      const getter = (config as ChatConfig & {
        __getPrefixForCompactor?: (msgs: import('./types').TurnMessage[], cutPoint: number) => import('./types').TurnMessage[]
      }).__getPrefixForCompactor
      return getter ? getter(msgs, cutPoint) : []
    },
  })
  config.maybeCompact = (ctx, signal) => compactor.maybeCompact(ctx, signal)
  config.contextWindow = contextWindow
  return config
}
