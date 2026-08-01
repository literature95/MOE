const BASE = 'http://127.0.0.1:8720'
const RETRY_MAX = 2

async function fetchWithRetry(input: RequestInfo, init?: RequestInit, retries = RETRY_MAX): Promise<Response> {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(input, init)
      if (res.ok) return res
      if (i < retries && res.status >= 500) {
        console.warn(`[api] ${input} failed (${res.status}), retry ${i + 1}/${retries}`)
        await new Promise(r => setTimeout(r, 1000 * (i + 1)))
        continue
      }
      return res
    } catch (e: any) {
      if (e?.name === 'AbortError') throw e
      if (i < retries) {
        console.warn(`[api] ${input} network error, retry ${i + 1}/${retries}:`, e)
        await new Promise(r => setTimeout(r, 1000 * (i + 1)))
        continue
      }
      throw e
    }
  }
  throw new Error('unreachable')
}

export async function checkHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE}/api/health`)
    return res.ok
  } catch {
    console.warn('[api] checkHealth failed')
    return false
  }
}

export async function testConnection(config: {
  provider: string; base_url: string; api_key: string; model: string
}): Promise<{ ok: boolean; latency_ms?: number; error?: string }> {
  const res = await fetchWithRetry(`${BASE}/api/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  })
  return res.json()
}

export async function fetchSkills(): Promise<any[]> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/skills`)
    const data = await res.json()
    return data.skills || []
  } catch (e) {
    console.warn('[api] fetchSkills failed:', e)
    return []
  }
}

export async function fetchFileTree(wsPath: string): Promise<any> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/tree?ws_path=${encodeURIComponent(wsPath)}`)
    const data = await res.json()
    return data.tree || []
  } catch (e) {
    console.warn('[api] fetchFileTree failed:', e)
    return []
  }
}

export async function fetchSubTree(wsPath: string, dirPath: string): Promise<any> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/subtree?ws_path=${encodeURIComponent(wsPath)}&dir_path=${encodeURIComponent(dirPath)}`)
    const data = await res.json()
    return data.tree || []
  } catch (e) {
    console.warn('[api] fetchSubTree failed:', e)
    return []
  }
}

export async function searchWorkspace(wsPath: string, query: string, limit = 50): Promise<any[]> {
  if (!wsPath || !query.trim()) return []
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/search?ws_path=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`)
    const data = await res.json()
    return data.results || []
  } catch (e) {
    console.warn('[api] searchWorkspace failed:', e)
    return []
  }
}

export async function searchWorkspaceContent(wsPath: string, query: string, limit = 50): Promise<any[]> {
  if (!wsPath || !query.trim()) return []
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/search-content?ws_path=${encodeURIComponent(wsPath)}&q=${encodeURIComponent(query)}&limit=${limit}`)
    const data = await res.json()
    return data.results || []
  } catch (e) {
    console.warn('[api] searchWorkspaceContent failed:', e)
    return []
  }
}

export async function fetchFileContent(wsPath: string, filePath: string): Promise<string> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/read?ws_path=${encodeURIComponent(wsPath)}&file_path=${encodeURIComponent(filePath)}`)
    const data = await res.json()
    return data.content || ''
  } catch (e) {
    console.warn('[api] fetchFileContent failed:', e)
    return ''
  }
}

export async function saveFileContent(wsPath: string, filePath: string, content: string): Promise<boolean> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/workspace/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ws_path: wsPath, file_path: filePath, content }),
    })
    const data = await res.json()
    return data.ok || false
  } catch (e) {
    console.warn('[api] saveFileContent failed:', e)
    return false
  }
}

export async function fetchProviders(): Promise<Record<string, any>> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/models/providers`)
    const data = await res.json()
    return data.providers || {}
  } catch (e) {
    console.warn('[api] fetchProviders failed:', e)
    return {}
  }
}

export async function fetchUsage(): Promise<Record<string, any>> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/models/usage`)
    return res.json()
  } catch (e) {
    console.warn('[api] fetchUsage failed:', e)
    return {}
  }
}

export async function fetchMessages(sessionId: string): Promise<any[]> {
  if (!sessionId) return []
  try {
    const res = await fetchWithRetry(`${BASE}/api/messages?session_id=${encodeURIComponent(sessionId)}`)
    const data = await res.json()
    return data.messages || []
  } catch (e) {
    console.warn('[api] fetchMessages failed:', e)
    return []
  }
}

export async function fetchSessions(): Promise<any[]> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/sessions`)
    const data = await res.json()
    return data.sessions || []
  } catch (e) {
    console.warn('[api] fetchSessions failed:', e)
    return []
  }
}

export async function fetchMemoryUsage(sessionId: string): Promise<{ used_bytes: number; capacity_bytes: number; percent: number }> {
  if (!sessionId) return { used_bytes: 0, capacity_bytes: 1048576, percent: 0 }
  try {
    const res = await fetchWithRetry(`${BASE}/api/memory/usage?session_id=${encodeURIComponent(sessionId)}`)
    return res.json()
  } catch (e) {
    console.warn('[api] fetchMemoryUsage failed:', e)
    return { used_bytes: 0, capacity_bytes: 1048576, percent: 0 }
  }
}

export async function webFetchContent(url: string): Promise<{ title: string; content: string; error: string }> {
  try {
    const res = await fetchWithRetry(`${BASE}/api/web/fetch?url=${encodeURIComponent(url)}`)
    return res.json()
  } catch (e) {
    console.warn('[api] webFetchContent failed:', e)
    return { title: '', content: '', error: String(e) }
  }
}

export async function* chatStream(body: {
  message: string; session_id: string; config: Record<string, any>
}, signal?: AbortSignal): AsyncGenerator<any> {
  const res = await fetchWithRetry(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`)

  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      if (line.startsWith('data: ')) {
        try {
          yield JSON.parse(line.slice(6))
        } catch {
          console.warn('[api] malformed SSE line:', line.slice(0, 100))
        }
      }
    }
  }
}