// T1.3 Post-sampling Hook 注册表（对齐 CC src/utils/hooks/postSamplingHooks.ts）
// 每次 LLM 采样完成后运行注册的异步回调；后台副动作（记忆提取/摘要/审计）从主循环解耦。
// 错误隔离：每个 hook 独立 try/catch + Promise.allSettled，任何 hook 失败不影响主循环与其他 hook。
// 注册模式对齐 cron.ts 的 setCronExecutor（模块级单例注册表）。
import type { PostSamplingHook, PostSamplingHookContext } from '../types'

const _hooks: PostSamplingHook[] = []

function registerPostSamplingHook(hook: PostSamplingHook): void {
  if (typeof hook !== 'function') return
  if (!_hooks.includes(hook)) _hooks.push(hook)
}

function getPostSamplingHooks(): PostSamplingHook[] {
  return _hooks
}

function clearPostSamplingHooks(): void {
  _hooks.length = 0
}

// 顺序执行全部 hook（注册序），全量失败不抛出；每个 hook 收到独立的 signal
async function runPostSamplingHooks(
  ctx: PostSamplingHookContext,
  signal?: AbortSignal
): Promise<void> {
  if (!_hooks.length) return
  await Promise.allSettled(
    _hooks.map(async (hook) => {
      try {
        await hook(ctx, signal)
      } catch (e) {
        console.warn('[postSampling] hook failed:', (e as Error).message)
      }
    })
  )
}

export { registerPostSamplingHook, getPostSamplingHooks, clearPostSamplingHooks, runPostSamplingHooks }
