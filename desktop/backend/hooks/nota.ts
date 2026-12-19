// Nota 生命周期事件钩子注册表：生命周期节点 = 挂载点，三语义执行器。
// 语义对齐 dsh 的 emit/serial/waterfall：
//   emit      → 通知（并行 fire-and-forget，失败隔离）
//   serial    → 决策链（按注册序顺序执行，任一 deny → deny）
//   waterfall → 可改写（值链传递：后一个 hook 看到前一个返回的 content）
// 注册模式对齐 postSamplingHooks.ts（模块级单例注册表）。
import type { NotaEvent, NotaHook, NotaHookContext } from '../types'

const _registry = new Map<NotaEvent, NotaHook[]>()

function registerNotaHook(event: NotaEvent, hook: NotaHook): void {
  if (typeof hook !== 'function') return
  const list = _registry.get(event) || []
  if (!list.includes(hook)) {
    list.push(hook)
    _registry.set(event, list)
  }
}

function getNotaHooks(event: NotaEvent): NotaHook[] {
  return _registry.get(event) || []
}

function clearNotaHooks(event?: NotaEvent): void {
  if (event) _registry.delete(event)
  else _registry.clear()
}

// serial：顺序决策链，任一 deny → deny（错误隔离：hook 抛错按 allow 处理）
async function runNotaSerial(
  event: NotaEvent,
  ctx: NotaHookContext,
  signal?: AbortSignal
): Promise<'allow' | 'deny'> {
  const hooks = getNotaHooks(event)
  if (!hooks.length) return 'allow'
  for (const hook of hooks) {
    try {
      const r = await hook({ ...ctx, event }, signal)
      if (r && r.decision === 'deny') return 'deny'
    } catch (e) {
      console.warn(`[nota] ${event} hook failed:`, (e as Error).message)
    }
  }
  return 'allow'
}

// waterfall：值链传递（初始值 → 每个 hook 可返回 content 替换），错误隔离
async function runNotaWaterfall(
  event: NotaEvent,
  initial: string,
  ctx: NotaHookContext,
  signal?: AbortSignal
): Promise<string> {
  let value = initial
  const hooks = getNotaHooks(event)
  if (!hooks.length) return value
  for (const hook of hooks) {
    try {
      const r = await hook({ ...ctx, event, value }, signal)
      if (r && typeof r.content === 'string') value = r.content
    } catch (e) {
      console.warn(`[nota] ${event} hook failed:`, (e as Error).message)
    }
  }
  return value
}

// emit：并行通知，全量失败不抛出（每个 hook 独立 try/catch + allSettled）
async function runNotaEmit(event: NotaEvent, ctx: NotaHookContext, signal?: AbortSignal): Promise<void> {
  const hooks = getNotaHooks(event)
  if (!hooks.length) return
  await Promise.allSettled(
    hooks.map(async (hook) => {
      try {
        await hook({ ...ctx, event }, signal)
      } catch (e) {
        console.warn(`[nota] ${event} hook failed:`, (e as Error).message)
      }
    })
  )
}

export { registerNotaHook, getNotaHooks, clearNotaHooks, runNotaSerial, runNotaWaterfall, runNotaEmit }