import { useEffect, useState } from 'react'
import { fetchMcpStatus, type McpStatusInfo } from '../../api'

// MCP 服务器管理：展示 .moe/mcp.json 配置的服务器连接状态与动态注册工具
export function McpTab() {
  const [status, setStatus] = useState<McpStatusInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    fetchMcpStatus()
      .then((s) => {
        if (alive) setStatus(s)
      })
      .catch((e: Error) => {
        if (alive) setError(e.message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  if (loading) {
    return <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>加载中…</div>
  }

  if (error) {
    return <div className="text-xs" style={{ color: 'var(--text-danger)' }}>获取失败: {error}</div>
  }

  return (
    <div className="space-y-3">
      <div>
        <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>
          配置文件
        </div>
        <div className="text-xs px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--border)' }}>
          {status?.config_path ? (
            <span className="font-mono">{status.config_path}</span>
          ) : (
            <span style={{ color: 'var(--text-tertiary)' }}>
              未找到配置文件（.moe/mcp.json 或 ~/.moe-agent/mcp.json）
            </span>
          )}
        </div>
        <div className="text-[10px] mt-1.5 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
          格式: {"{ \"servers\": { \"name\": { \"command\": \"npx\", \"args\": [\"-y\", \"@modelcontextprotocol/server-filesystem\", \".\"] } } }"}
          <br />
          启动后按 mcp__服务器名__工具名 动态注册，调用一律请求确认；子代理不可见
        </div>
      </div>

      <div>
        <div className="text-xs font-medium mb-1.5" style={{ color: 'var(--text-tertiary)' }}>
          已连接服务器（{status?.servers.length ?? 0}）
        </div>
        {!status?.servers.length ? (
          <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
            暂无已连接服务器
          </div>
        ) : (
          status.servers.map((s) => (
            <div
              key={s.name}
              className="px-3 py-2.5 rounded-xl border mb-1.5"
              style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium" style={{ color: s.connected ? 'var(--text)' : 'var(--text-tertiary)' }}>
                  {s.connected ? '●' : '○'} {s.name}
                </span>
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-full"
                  style={{
                    background: s.connected ? 'var(--accent)' : 'var(--bg-secondary)',
                    color: s.connected ? '#fff' : 'var(--text-tertiary)',
                  }}
                >
                  {s.connected ? '已连接' : '已断开'}
                </span>
              </div>
              <div className="text-[10px] mt-1 opacity-70 font-mono break-all">
                {s.tools.length ? s.tools.join('\n') : '（无工具）'}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
