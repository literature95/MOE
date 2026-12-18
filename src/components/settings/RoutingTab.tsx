import { useEffect, useMemo, useState } from 'react'
import {
  fetchRouting,
  saveRouting,
  resetRoutingHealth,
  restoreClientTakeover,
  type RoutingConfig,
  type RoutingSnapshot,
  type RoutingTarget,
} from '../../api'
import { type AppConfig } from '../../store'

export interface RoutingTabProps {
  config: AppConfig
}

function cloneConfig(cfg: RoutingConfig): RoutingConfig {
  return JSON.parse(JSON.stringify(cfg)) as RoutingConfig
}

// 本地模型路由（参考 CC Switch）：统一模型列表（聚合）、按优先级故障转移、熔断器。
export function RoutingTab({ config }: RoutingTabProps) {
  const [snapshot, setSnapshot] = useState<RoutingSnapshot | null>(null)
  const [draft, setDraft] = useState<RoutingConfig | null>(null)
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)

  const load = async (syncDraft: boolean) => {
    try {
      const s = await fetchRouting()
      setSnapshot(s)
      if (syncDraft) setDraft(cloneConfig(s.config))
    } catch (e) {
      setMessage('读取路由配置失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  useEffect(() => {
    void load(true)
  }, [])

  const modelOptions = useMemo(() => {
    const out: Array<{ value: string; label: string }> = []
    for (const entry of config.models) {
      const models =
        Array.isArray(entry.models) && entry.models.length
          ? entry.models
          : [entry.model].filter(Boolean)
      for (const m of Array.from(new Set(models))) {
        out.push({
          value: JSON.stringify({ entryId: entry.id, model: m }),
          label: `${entry.label || entry.provider} · ${m}`,
        })
      }
    }
    return out
  }, [config.models])

  const targetLabel = (t: RoutingTarget): string => {
    const hit = modelOptions.find((o) => {
      try {
        const v = JSON.parse(o.value) as { entryId: string; model: string }
        return v.entryId === t.entryId && v.model === t.model
      } catch {
        return false
      }
    })
    return hit?.label || t.label || `${t.entryId} · ${t.model}`
  }

  const healthOf = (t: RoutingTarget) =>
    snapshot?.health.find((h) => h.key === `${t.entryId}::${t.model}`)

  const updateDraft = (patch: Partial<RoutingConfig>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d))
  }

  const updateRoute = (index: number, patch: Partial<RoutingConfig['routes'][number]>) => {
    setDraft((d) =>
      d ? { ...d, routes: d.routes.map((r, i) => (i === index ? { ...r, ...patch } : r)) } : d
    )
  }

  const addRoute = () => {
    setDraft((d) =>
      d
        ? {
            ...d,
            routes: [
              ...d.routes,
              {
                id: `route-${d.routes.length + 1}`,
                failover: true,
                retries: 0,
                timeoutMs: 60000,
                targets: [],
              },
            ],
          }
        : d
    )
  }

  const removeRoute = (index: number) => {
    setDraft((d) => (d ? { ...d, routes: d.routes.filter((_, i) => i !== index) } : d))
  }

  const addTarget = (routeIndex: number, rawValue: string) => {
    if (!rawValue) return
    let target: RoutingTarget
    try {
      const v = JSON.parse(rawValue) as { entryId?: string; model?: string }
      if (!v.entryId || !v.model) return
      target = { entryId: v.entryId, model: v.model }
    } catch {
      return
    }
    setDraft((d) =>
      d
        ? {
            ...d,
            routes: d.routes.map((r, i) =>
              i === routeIndex ? { ...r, targets: [...r.targets, target] } : r
            ),
          }
        : d
    )
  }

  const moveTarget = (routeIndex: number, targetIndex: number, delta: number) => {
    setDraft((d) => {
      if (!d) return d
      const route = d.routes[routeIndex]
      if (!route) return d
      const next = targetIndex + delta
      if (next < 0 || next >= route.targets.length) return d
      const targets = [...route.targets]
      const [item] = targets.splice(targetIndex, 1)
      targets.splice(next, 0, item)
      return {
        ...d,
        routes: d.routes.map((r, i) => (i === routeIndex ? { ...r, targets } : r)),
      }
    })
  }

  const removeTarget = (routeIndex: number, targetIndex: number) => {
    setDraft((d) =>
      d
        ? {
            ...d,
            routes: d.routes.map((r, i) =>
              i === routeIndex
                ? { ...r, targets: r.targets.filter((_, j) => j !== targetIndex) }
                : r
            ),
          }
        : d
    )
  }

  const save = async () => {
    if (!draft) return
    setSaving(true)
    setMessage('')
    try {
      const s = await saveRouting(draft)
      setSnapshot(s)
      setDraft(cloneConfig(s.config))
      setMessage(
        s.status.running ? `已保存，本地网关运行在 ${s.status.baseUrl}` : '已保存（网关未启动）'
      )
    } catch (e) {
      setMessage('保存失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setSaving(false)
    }
  }

  const resetHealth = async () => {
    try {
      const s = await resetRoutingHealth()
      setSnapshot(s)
      setMessage('已重置熔断器/事件记录')
    } catch (e) {
      setMessage('重置失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  const restoreTakeover = async () => {
    try {
      const s = await restoreClientTakeover(true)
      setSnapshot(s)
      setDraft(cloneConfig(s.config))
      setMessage('已恢复 Claude Code 原始配置并关闭接管')
    } catch (e) {
      setMessage('恢复失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }

  const copyText = async (text: string, label: string) => {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(text)
      setMessage(`已复制 ${label}`)
    } catch {
      setMessage(`复制失败，请手动选择「${label}」文本`)
    }
  }

  if (!draft) {
    return (
      <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
        {message || '读取路由配置中…'}
      </div>
    )
  }

  const status = snapshot?.status
  const catalog = snapshot?.models || []
  const origin = status?.baseUrl
    ? status.baseUrl.replace(/\/v1$/, '')
    : `http://127.0.0.1:${draft.port}`
  const stats = snapshot?.stats
  const takeoverState = snapshot?.takeover?.claudeCode

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <div className="font-medium" style={{ color: 'var(--text)' }}>
          本地模型路由
        </div>
        <div className="flex items-center gap-1.5">
          <span
            className="px-1.5 py-0.5 rounded-full text-[10px]"
            style={{
              background: status?.running ? 'rgba(34,197,94,0.16)' : 'var(--bg-secondary)',
              color: status?.running ? '#16a34a' : 'var(--text-tertiary)',
            }}
          >
            {status?.running ? '运行中' : '未运行'}
          </span>
          <button
            onClick={() => void load(false)}
            className="px-1.5 py-0.5 rounded-lg"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
          >
            刷新
          </button>
        </div>
      </div>

      <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
        OpenAI Base URL：<code>{origin}/v1</code>
        <br />
        Anthropic Base URL：<code>{origin}</code>
        <br />
        API Key 任意填写；模型名用下方「聚合模型」或路由名（仅本机访问）。
      </div>
      {status?.error && (
        <div
          className="p-2 rounded-lg"
          style={{ background: 'rgba(239,68,68,0.12)', color: '#dc2626' }}
        >
          网关错误：{status.error}
        </div>
      )}

      <div
        className="p-2.5 rounded-xl space-y-2"
        style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
      >
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => updateDraft({ enabled: e.target.checked })}
          />
          <span>启用本地路由网关（127.0.0.1）</span>
        </label>
        <div className="flex items-center gap-2">
          <span style={{ color: 'var(--text-secondary)' }}>端口</span>
          <input
            type="number"
            value={draft.port}
            min={1024}
            max={65535}
            onChange={(e) => updateDraft({ port: Number(e.target.value) || 8721 })}
            className="w-24 px-2 py-1 rounded-lg border"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={draft.aggregate}
              onChange={(e) => updateDraft({ aggregate: e.target.checked })}
            />
            <span>聚合已配置模型到 /v1/models</span>
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span style={{ color: 'var(--text-secondary)' }}>熔断：</span>
          <label title="连续失败多少次触发熔断">
            失败
            <input
              type="number"
              min={1}
              max={20}
              value={draft.circuit.failureThreshold}
              onChange={(e) =>
                updateDraft({
                  circuit: { ...draft.circuit, failureThreshold: Number(e.target.value) || 1 },
                })
              }
              className="w-12 mx-1 px-1 py-0.5 rounded border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            />
            次
          </label>
          <label title="熔断后多少秒允许试探恢复">
            恢复等待
            <input
              type="number"
              min={1}
              max={3600}
              value={Math.round(draft.circuit.resetTimeoutMs / 1000)}
              onChange={(e) =>
                updateDraft({
                  circuit: {
                    ...draft.circuit,
                    resetTimeoutMs: (Number(e.target.value) || 1) * 1000,
                  },
                })
              }
              className="w-14 mx-1 px-1 py-0.5 rounded border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            />
            秒
          </label>
          <label title="半开状态下连续成功多少次恢复">
            成功
            <input
              type="number"
              min={1}
              max={10}
              value={draft.circuit.successThreshold}
              onChange={(e) =>
                updateDraft({
                  circuit: { ...draft.circuit, successThreshold: Number(e.target.value) || 1 },
                })
              }
              className="w-12 mx-1 px-1 py-0.5 rounded border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            />
            次
          </label>
        </div>
        <label className="flex items-center gap-2 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={draft.clients?.claudeCode === true}
            onChange={(e) =>
              updateDraft({
                clients: {
                  ...(draft.clients || { claudeCode: false }),
                  claudeCode: e.target.checked,
                },
              })
            }
          />
          <span>接管 Claude Code 配置（~/.claude/settings.json）</span>
        </label>
        <div className="text-[10px] leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          开启后写入 ANTHROPIC_BASE_URL 与
          ANTHROPIC_AUTH_TOKEN=PROXY_MANAGED；关闭网关、关闭接管或退出 MOE 时恢复原始配置。
          {takeoverState?.active ? ` 当前接管中：${takeoverState.settingsPath}` : ''}
        </div>
      </div>

      {message && (
        <div
          className="p-2 rounded-lg text-[11px] break-words"
          style={{ background: 'var(--bg-secondary)' }}
        >
          {message}
        </div>
      )}

      <div className="flex flex-wrap gap-1.5">
        <button
          onClick={() =>
            void copyText(
              `ANTHROPIC_BASE_URL=${origin}\nANTHROPIC_AUTH_TOKEN=PROXY_MANAGED`,
              'Claude Code 环境变量'
            )
          }
          className="px-2 py-1 rounded-lg text-[10px]"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          复制 Claude Code 环境变量
        </button>
        <button
          onClick={() =>
            void copyText(
              `OPENAI_BASE_URL=${origin}/v1\nOPENAI_API_KEY=PROXY_MANAGED`,
              'OpenAI 环境变量'
            )
          }
          className="px-2 py-1 rounded-lg text-[10px]"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          复制 OpenAI 环境变量
        </button>
      </div>

      <div className="flex items-center justify-between">
        <span className="font-medium" style={{ color: 'var(--text)' }}>
          故障转移路由
        </span>
        <button
          onClick={addRoute}
          className="px-2 py-1 rounded-lg"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
        >
          + 添加路由
        </button>
      </div>

      {draft.routes.length === 0 && (
        <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
          还没有路由。添加一个路由并加入多个模型目标，请求会按顺序尝试、失败自动切换。
        </div>
      )}

      {draft.routes.map((route, ri) => (
        <div
          key={ri}
          className="p-2.5 rounded-xl space-y-2"
          style={{ background: 'var(--card-bg)', border: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-1.5">
            <input
              value={route.id}
              onChange={(e) => updateRoute(ri, { id: e.target.value })}
              placeholder="对外模型名（如 smart）"
              className="flex-1 min-w-0 px-2 py-1 rounded-lg border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            />
            <button
              onClick={() => removeRoute(ri)}
              title="删除路由"
              className="px-2 py-1 rounded-lg"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
            >
              ✕
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={route.failover}
                onChange={(e) => updateRoute(ri, { failover: e.target.checked })}
              />
              <span>故障转移</span>
            </label>
            <label title="队列全部失败后额外重跑轮数">
              重跑
              <input
                type="number"
                min={0}
                max={5}
                value={route.retries}
                onChange={(e) => updateRoute(ri, { retries: Number(e.target.value) || 0 })}
                className="w-12 mx-1 px-1 py-0.5 rounded border"
                style={{
                  background: 'var(--bg)',
                  color: 'var(--text)',
                  borderColor: 'var(--border)',
                }}
              />
              轮
            </label>
            <label title="单次上游请求首个事件的最长等待">
              超时
              <input
                type="number"
                min={1}
                max={300}
                value={Math.round(route.timeoutMs / 1000)}
                onChange={(e) =>
                  updateRoute(ri, { timeoutMs: (Number(e.target.value) || 1) * 1000 })
                }
                className="w-14 mx-1 px-1 py-0.5 rounded border"
                style={{
                  background: 'var(--bg)',
                  color: 'var(--text)',
                  borderColor: 'var(--border)',
                }}
              />
              秒
            </label>
          </div>

          <div className="space-y-1">
            {route.targets.map((t, ti) => {
              const h = healthOf(t)
              const label =
                h?.state === 'open'
                  ? `熔断${h.lastError ? `（${h.lastError.slice(0, 30)}）` : ''}`
                  : h?.state === 'half_open'
                    ? '半开试探'
                    : (h?.failures || 0) > 0
                      ? `降级（失败 ${h?.failures}）`
                      : '正常'
              const color =
                h?.state === 'open'
                  ? '#dc2626'
                  : h?.state === 'half_open' || (h?.failures || 0) > 0
                    ? '#d97706'
                    : '#16a34a'
              return (
                <div
                  key={ti}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg"
                  style={{ background: 'var(--bg-secondary)' }}
                >
                  <span
                    className="w-4 shrink-0 text-[10px]"
                    style={{ color: 'var(--text-tertiary)' }}
                  >
                    P{ti + 1}
                  </span>
                  <span className="flex-1 min-w-0 truncate" title={targetLabel(t)}>
                    {targetLabel(t)}
                  </span>
                  <span className="shrink-0 text-[10px]" style={{ color }}>
                    {label}
                  </span>
                  <button
                    onClick={() => moveTarget(ri, ti, -1)}
                    disabled={ti === 0}
                    title="上移"
                    className="px-1 disabled:opacity-30"
                  >
                    ↑
                  </button>
                  <button
                    onClick={() => moveTarget(ri, ti, 1)}
                    disabled={ti === route.targets.length - 1}
                    title="下移"
                    className="px-1 disabled:opacity-30"
                  >
                    ↓
                  </button>
                  <button onClick={() => removeTarget(ri, ti)} title="移除" className="px-1">
                    ✕
                  </button>
                </div>
              )
            })}
            <select
              defaultValue=""
              onChange={(e) => {
                const v = e.target.value
                e.target.value = ''
                addTarget(ri, v)
              }}
              className="w-full px-2 py-1 rounded-lg border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            >
              <option value="">+ 添加目标（从已配置模型选择）</option>
              {modelOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {modelOptions.length === 0 && (
              <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                请先在「模型」页配置至少一个模型
              </div>
            )}
          </div>
        </div>
      ))}

      <div className="flex items-center gap-2">
        <button
          onClick={() => void save()}
          disabled={saving}
          className="px-3 py-1.5 rounded-lg text-white disabled:opacity-50"
          style={{ background: 'var(--accent)' }}
        >
          {saving ? '保存中…' : '保存并应用'}
        </button>
        <button
          onClick={() => void resetHealth()}
          className="px-3 py-1.5 rounded-lg"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          重置熔断状态
        </button>
        <button
          onClick={() => void restoreTakeover()}
          className="px-3 py-1.5 rounded-lg"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
        >
          恢复 Claude Code 配置
        </button>
      </div>

      {stats && (
        <div
          className="p-2 rounded-lg text-[10px] space-y-0.5"
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-tertiary)' }}
        >
          <div className="font-medium" style={{ color: 'var(--text)' }}>
            网关请求统计（本次运行）
          </div>
          <div>
            请求 {stats.totalRequests} · 成功 {stats.succeeded} · 失败 {stats.failed} · Token{' '}
            {stats.totalTokens.toLocaleString()}
          </div>
        </div>
      )}

      <div>
        <div className="mb-1 font-medium" style={{ color: 'var(--text)' }}>
          聚合模型（{catalog.length}）
        </div>
        <div className="space-y-1 max-h-40 overflow-y-auto">
          {catalog.length === 0 && (
            <div className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
              暂无（启用「聚合已配置模型」并保存后生成）
            </div>
          )}
          {catalog.map((m) => (
            <div
              key={m.id}
              className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg"
              style={{ background: 'var(--bg-secondary)' }}
            >
              <code className="truncate" title={m.id}>
                {m.id}
              </code>
              <span className="shrink-0 text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                {m.source === 'route' ? '路由' : m.provider}
              </span>
            </div>
          ))}
        </div>
      </div>

      {(snapshot?.requests?.length || 0) > 0 && (
        <div>
          <div className="mb-1 font-medium" style={{ color: 'var(--text)' }}>
            最近请求日志
          </div>
          <div className="space-y-1 max-h-48 overflow-y-auto">
            {[...(snapshot?.requests || [])]
              .slice(-10)
              .reverse()
              .map((req, i) => (
                <div
                  key={i}
                  className="px-2 py-1 rounded-lg text-[10px] break-words"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  <span style={{ color: req.status === 'ok' ? '#16a34a' : '#dc2626' }}>
                    {new Date(req.at).toLocaleTimeString()} {req.status === 'ok' ? 'OK' : 'ERR'}{' '}
                    {req.protocol}
                    {req.stream ? '/stream' : ''}
                  </span>{' '}
                  {req.model}
                  {req.target ? ` → ${req.target}` : ''} · {req.latencyMs}ms
                  {req.attempts > 1 ? ` · ${req.attempts} 次尝试` : ''}
                  {typeof req.promptTokens === 'number' || typeof req.completionTokens === 'number'
                    ? ` · ${(req.promptTokens || 0) + (req.completionTokens || 0)} tokens`
                    : ''}
                  {req.error ? ` · ${req.error}` : ''}
                </div>
              ))}
          </div>
        </div>
      )}

      {(snapshot?.events?.length || 0) > 0 && (
        <div>
          <div className="mb-1 font-medium" style={{ color: 'var(--text)' }}>
            最近路由事件
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto">
            {[...(snapshot?.events || [])]
              .slice(-10)
              .reverse()
              .map((ev, i) => (
                <div
                  key={i}
                  className="px-2 py-1 rounded-lg text-[10px] break-words"
                  style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
                >
                  <span
                    style={{ color: ev.action === 'error' ? '#dc2626' : 'var(--text-tertiary)' }}
                  >
                    {new Date(ev.at).toLocaleTimeString()} [{ev.action}] {ev.model}
                    {ev.target ? ` → ${ev.target}` : ''}
                  </span>
                  {ev.error ? ` · ${ev.error}` : ''}
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  )
}
