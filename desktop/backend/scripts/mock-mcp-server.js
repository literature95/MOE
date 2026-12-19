// 测试用 mock MCP server:JSON-RPC 2.0 over stdio(newline-delimited)
// 提供 echo 工具 + 1 个 resource,供 verify-tools/test 端到端验证
process.stdin.setEncoding('utf8')
let buf = ''
let nextId = 1

function respond(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    handle(line)
  }
})

function handle(line) {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = req
  if (method === 'initialize') {
    respond({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false }, resources: {} },
        serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      },
    })
    return
  }
  if (method === 'notifications/initialized') return
  if (id === undefined || id === null) return
  switch (method) {
    case 'tools/list':
      respond({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'echo 文本返回',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string', description: '要回显的文本' } },
                required: ['text'],
              },
            },
            {
              name: 'add',
              description: '两个数相加',
              inputSchema: {
                type: 'object',
                properties: {
                  a: { type: 'number' },
                  b: { type: 'number' },
                },
                required: ['a', 'b'],
              },
            },
          ],
        },
      })
      break
    case 'tools/call':
      if (params.name === 'echo') {
        respond({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `echo:${String((params.arguments && params.arguments.text) ?? '')}` }], isError: false },
        })
      } else if (params.name === 'add') {
        const a = Number((params.arguments && params.arguments.a) ?? 0)
        const b = Number((params.arguments && params.arguments.b) ?? 0)
        respond({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `sum:${a + b}` }], isError: false } })
      } else {
        respond({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown tool ${params.name}` } })
      }
      break
    case 'resources/list':
      respond({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [{ uri: 'memory://greeting', name: 'greeting', description: '问候语' }],
        },
      })
      break
    case 'resources/read':
      if (params.uri === 'memory://greeting') {
        respond({
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri: 'memory://greeting', mimeType: 'text/plain', text: 'hello from mock mcp' }] },
        })
      } else {
        respond({ jsonrpc: '2.0', id, error: { code: -32002, message: `no resource ${params.uri}` } })
      }
      break
    default:
      respond({ jsonrpc: '2.0', id, error: { code: -32601, message: `method ${method} not found` } })
  }
}
