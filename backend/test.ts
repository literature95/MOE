// 阶段 1 验证脚本：测试各模块基本功能
// 用临时目录避免污染真实 ~/.moe-agent 数据
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson, sanitizeSessionId } from './store/io'
import { mergeConfig } from './store/config'
import {
  saveMessages,
  loadMessages,
  getMemoryUsage,
  listSessions,
  deleteSession,
} from './store/memory'
import {
  loadSkillsFromDir,
  matchTriggers,
  _parseSimpleYaml,
} from './skills/manager'
import { setWorkspace, executeToolCall as syncExec } from './tools/workspace'
import {
  executeToolCall as registryExec,
  getAllTools,
  registerTool,
  getReadonlyTools,
  getPlanSafeTools,
  executeToolCall,
} from './tools/registry'
import { listProviders, getProviderInfo } from './models/providers'
import { recordUsage, getUsage } from './models/usage'
import { getLLM } from './models/llm'
import { extractChoices } from './chat'
import { truncateHead, truncateTail } from './truncate'
import {
  executeToolBatch,
  validateToolArguments,
  finalizeExecutedToolCall,
} from './tools/pipeline'
import { isReadOnlyCommand } from './tools/bash'
import { TaskStore, createTaskTools } from './tools/tasks'
import { CronStore, createCronTools, cronMatches, scanDueJobs, setCronExecutor } from './tools/cron'
import { askUserTool } from './tools/ask-user'
import { agentGetStatusTool, agentCancelTool, getBgAgent } from './tools/agent-tool'
import { McpClient } from './tools/mcp-client'
import { registerExternalServer, resetMcpForTest, isMcpTool, parseMcpToolName, waitForMcpTools } from './tools/mcp'
import { TurnAgent, withRetry, retryBackoffMs, isRetryableError } from './agent'
import {
  createCompactor,
  findCutPoint,
  resolveContextWindow,
  isContextLengthError,
  collectFileAttachments,
} from './store/compaction'
import {
  PermissionManager,
  createPermissionHook,
  isDangerousCommand,
  hasPathEscape,
  patternForTool,
} from './permissions'
import {
  createPlanModeTools,
  createPlanModeState,
  defaultPlanAdapter,
  savePlanFile,
  getSessionPlanState,
  releasePlanState,
} from './tools/plan-mode'
import type { PlanModeState } from './tools/plan-mode'
import { createAgentTool, SUBAGENT_TYPES } from './tools/agent-tool'
import {
  saveActiveTurn,
  saveTurn,
  saveSummary,
  clearActiveTurn,
  getResumeStatus,
  readSessionFile,
  sessionPath,
} from './store/session'
import type { TurnMessage, PermissionMode, ToolDef } from './types'
import http from 'http'

let pass = 0
let fail = 0
function assert(cond: boolean, msg: string): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${msg}`)
  } else {
    fail++
    console.error(`  ✗ ${msg}`)
  }
}

async function main(): Promise<void> {
  console.log('=== 阶段 1：backend 核心逻辑层验证 ===\n')

  // 1. 模块加载
  console.log('[1] 模块加载')
  assert(typeof readJson === 'function', 'store/io 加载')
  assert(typeof mergeConfig === 'function', 'store/config 加载')
  assert(typeof saveMessages === 'function', 'store/memory 加载')
  assert(typeof loadSkillsFromDir === 'function', 'skills/manager 加载')
  assert(typeof executeToolCall === 'function', 'tools/workspace 加载')
  assert(typeof listProviders === 'function', 'models/providers 加载')
  assert(typeof recordUsage === 'function', 'models/usage 加载')
  assert(typeof getLLM === 'function', 'models/llm 加载')
  assert(typeof extractChoices === 'function', 'chat 加载')

  // 2. io 往返
  console.log('\n[2] store/io 原子读写往返')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-test-'))
  const tmpFile = path.join(tmpDir, 'test.json')
  writeJson(tmpFile, { name: 'test', nested: { a: 1 } })
  const readBack = readJson<{ name: string; nested: { a: number } } | null>(tmpFile, null)
  assert(readBack !== null && readBack.name === 'test' && readBack.nested.a === 1, 'writeJson + readJson 往返一致')
  assert(readJson(path.join(tmpDir, 'nope.json'), 'default') === 'default', '不存在文件返回 default')
  fs.writeFileSync(path.join(tmpDir, 'bad.json'), '{invalid json')
  assert(readJson(path.join(tmpDir, 'bad.json'), 'fallback') === 'fallback', '损坏文件返回 default')
  const tmpFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))
  assert(tmpFiles.length === 0, '无残留 .tmp 文件')

  // 3. config mergeConfig
  console.log('\n[3] store/config mergeConfig 字段级合并')
  const stored = {
    models: [{ id: 'a', provider: 'openai', model: 'gpt-4o', apiKey: 'old' }],
    workspace: '/old',
    activeSkills: ['x'],
  }
  const patch = {
    models: [{ id: 'a', apiKey: 'new' }, { id: 'b', provider: 'deepseek' }],
    workspace: '/new',
  }
  const merged = mergeConfig(stored, patch)
  assert(merged.workspace === '/new', '标量字段覆盖')
  assert(Array.isArray(merged.models) && merged.models.length === 2, 'models upsert：1 个更新 + 1 个新增 = 2 个')
  const modelA = (merged.models as Array<Record<string, unknown>>).find((m) => m.id === 'a')
  assert(modelA !== undefined && modelA.apiKey === 'new', '同 id 合并更新（apiKey）')
  assert(modelA !== undefined && modelA.provider === 'openai', '同 id 保留未覆盖字段（provider）')
  const modelB = (merged.models as Array<Record<string, unknown>>).find((m) => m.id === 'b')
  assert(modelB !== undefined && modelB.provider === 'deepseek', '新 id 追加')
  assert(Array.isArray(merged.activeSkills) && merged.activeSkills[0] === 'x', 'patch 未提及的字段保留')

  // 4. memory 往返
  console.log('\n[4] store/memory 会话存储往返')
  const testSid = 'test-' + Date.now()
  const testMsgs = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好！' },
    { role: 'user', content: '第二问' },
  ]
  saveMessages(testSid, testMsgs)
  const loaded = loadMessages(testSid)
  assert(loaded.length === 3, 'saveMessages + loadMessages 往返一致')
  assert(loaded[0].content === '你好', '消息内容正确')
  const usage2 = getMemoryUsage(testSid)
  assert(usage2.turn_count === 2, 'turn_count 统计 user 消息数 = 2')
  const sessions = listSessions()
  assert(Array.isArray(sessions), 'listSessions 返回数组')
  deleteSession(testSid)
  assert(loadMessages(testSid).length === 0, 'deleteSession 后消息清空')

  // 5. skills
  console.log('\n[5] skills/manager 技能加载')
  const rootSkills = path.join(__dirname, '..', 'skills')
  if (fs.existsSync(rootSkills)) {
    const loadedSkills = loadSkillsFromDir(rootSkills)
    console.log(`    找到 ${loadedSkills.length} 个技能: ${loadedSkills.map((s) => s.name).join(', ') || '(无)'}`)
    assert(Array.isArray(loadedSkills), 'loadSkillsFromDir 返回数组')
    if (loadedSkills.length > 0) {
      const s = loadedSkills[0]
      if (s.triggers.length > 0) {
        const matched = matchTriggers(s.triggers[0], loadedSkills)
        assert(matched.includes(s.name), 'matchTriggers 命中关键词')
      }
    }
  } else {
    console.log('    (项目无 skills/ 目录，跳过)')
  }
  const yamlResult = _parseSimpleYaml("name: test\ndescription: 测试技能\ntriggers:\n  - 关键词1\n  - 关键词2\ntools: [read, write]")
  assert(yamlResult.name === 'test', 'YAML 标量解析')
  assert(Array.isArray(yamlResult.triggers) && yamlResult.triggers.length === 2, 'YAML 块数组解析')
  assert(Array.isArray(yamlResult.tools) && yamlResult.tools.length === 2, 'YAML 内联数组解析')

  // 6. workspace
  console.log('\n[6] tools/workspace 文件工具')
  const wsDir = path.join(tmpDir, 'workspace')
  fs.mkdirSync(wsDir, { recursive: true })
  fs.writeFileSync(path.join(wsDir, 'hello.txt'), 'Hello World')
  setWorkspace(wsDir)
  const [readResult, readOk] = await registryExec({ name: 'read_file', args: { path: 'hello.txt' } })
  assert(readOk && readResult === 'Hello World', 'read_file 读取工作区文件')
  const [, writeOk] = await registryExec({
    name: 'write_file',
    args: { path: 'new.txt', content: '写入内容' },
  })
  assert(writeOk && fs.readFileSync(path.join(wsDir, 'new.txt'), 'utf-8') === '写入内容', 'write_file 写入工作区文件')
  const [listResult, listOk] = syncExec({ name: 'list_files', args: { pattern: '*' } })
  const listArr = JSON.parse(listResult)
  assert(listOk && listArr.length === 2, 'list_files 列出文件')
  const [, denyOk] = await registryExec({ name: 'read_file', args: { path: '../secret.txt' } })
  assert(!denyOk, '越界路径被拒绝')

  // 7. providers
  console.log('\n[7] models/providers 提供商配置')
  const allProviders = listProviders()
  const providerKeys = Object.keys(allProviders)
  assert(providerKeys.length === 62, `62 个提供商（实际 ${providerKeys.length}）`)
  assert(allProviders.openai && allProviders.openai.api_format === 'openai_chat', 'openai 是 openai_chat 格式')
  assert(allProviders.anthropic && allProviders.anthropic.api_format === 'anthropic', 'anthropic 是 anthropic 格式')
  assert(getProviderInfo('deepseek')!.default_model === 'deepseek-chat', 'getProviderInfo 返回正确')

  // 8. usage
  console.log('\n[8] models/usage 用量统计')
  recordUsage('gpt-4o', 'openai', 100, 40, 60)
  recordUsage('gpt-4o', 'openai', 50, 20, 30)
  const u = getUsage()
  assert(u.total_requests === 2, 'total_requests = 2')
  assert(u.total_tokens === 150, 'total_tokens = 150')
  assert(u.by_model['gpt-4o'] === 150, 'by_model 累计')
  assert(u.by_provider['openai'] === 2, 'by_provider 累计')

  // 9. chat extractChoices
  console.log('\n[9] chat extractChoices')
  const choicesText = '一些文字\n```choices\n[{"id":"1","icon":"🔐","title":"方案A","desc":"说明","time":"10min"}]\n```\n后续'
  const choices = extractChoices(choicesText)
  assert(choices !== null && choices.length === 1 && (choices[0] as { id: string }).id === '1', 'extractChoices 解析 choices 块')
  assert(extractChoices('无 choices 的文本') === null, '无 choices 返回 null')

  // 10. llm getLLM
  console.log('\n[10] models/llm getLLM 对象构造')
  const llmObj = getLLM({ provider: 'openai', api_key: 'sk-test', model: 'gpt-4o' })
  assert(typeof llmObj.astream === 'function', 'getLLM 返回有 astream 方法')
  assert(llmObj.apiFormat === 'openai_chat', 'openai → openai_chat 格式')
  const anthropicLlm = getLLM({ provider: 'anthropic', api_key: 'sk-test', model: 'claude-sonnet-4-20250514' })
  assert(anthropicLlm.apiFormat === 'anthropic', 'anthropic → anthropic 格式')

  // 11. truncate
  console.log('\n[11] truncate 工具输出截断')
  const spillDir = path.join(tmpDir, 'spill')
  process.env.MOE_SPILL_DIR = spillDir
  assert(truncateHead('hello\nworld') === 'hello\nworld', '短文本原样返回（无附注）')
  const lh = truncateHead('line0\nline1\nline2', 2, 5000)
  assert(lh.startsWith('line0\nline1\n'), 'truncateHead 保留开头')
  assert(lh.includes('[Showing lines 1-2 of 3.'), 'head 附注行范围正确')
  const lt = truncateTail('line0\nline1\nline2', 2, 5000)
  assert(lt.startsWith('line1\nline2\n'), 'truncateTail 保留结尾')
  assert(lt.includes('[Showing lines 2-3 of 3.'), 'tail 附注行范围正确')
  assert(truncateTail('a\nb\nc', 3, 5000) === 'a\nb\nc', '行数恰好在限内不截断')
  const bc = truncateHead('abcde', 100, 3)
  assert(bc.split('\n')[0] === 'abc', '字节限制生效且不返回半字符')
  const utf8 = truncateHead('你好世界\n第二行', 100, 3)
  assert(utf8.split('\n')[0] === '你' && !utf8.includes('\uFFFD'), 'UTF-8 安全：中文不切代理对')
  const spillFiles = fs.readdirSync(spillDir)
  assert(spillFiles.length >= 1, '截断时生成 spill 文件')
  const spillAll = spillFiles.map((f) => fs.readFileSync(path.join(spillDir, f), 'utf-8'))
  assert(spillAll.includes('abcde'), 'spill 文件保存全量输出')
  const spillPathInNote = (bc.match(/Full output: (.+?)\]/) || [])[1]
  assert(spillPathInNote !== undefined && fs.existsSync(spillPathInNote), '附注给出 spill 完整路径')

  // 12. pipeline
  console.log('\n[12] pipeline 三阶段管道')
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const mkTool = (
    name: string,
    invoke: ToolDef['invoke'],
    opts: { concurrent?: boolean; truncate?: 'head' | 'tail' | 'none'; parameters?: Record<string, unknown> } = {}
  ): ToolDef => ({
    name,
    description: name,
    parameters: opts.parameters || { type: 'object', properties: {}, required: [] },
    invoke,
    concurrent: opts.concurrent,
    truncate: opts.truncate,
  })
  const tools: ToolDef[] = [
    mkTool('fast', async () => 'FAST'),
    mkTool('slow', async () => {
      await delay(40)
      return 'SLOW'
    }),
    mkTool('boom', async () => {
      throw new Error('boom')
    }),
    mkTool('add', async (args) => String((args.a as number) + 1), {
      parameters: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
    }),
    mkTool('streamy', async (_a, _s, onPartial) => {
      onPartial?.('chunk1')
      onPartial?.('chunk2')
      return 'done'
    }),
    mkTool('huge', async () => Array.from({ length: 3000 }, (_, i) => `line${i}`).join('\n'), { truncate: 'head' }),
  ]
  const ctx = { messages: [] }
  const sig = () => new AbortController().signal
  const batch = (calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>, cfg: { tools: ToolDef[]; afterToolCall?: (c: { toolCall: { id: string; name: string; args: unknown }; result: string; isError: boolean }) => Promise<{ terminate?: boolean; content?: string } | undefined> }) =>
    executeToolBatch(calls.map((c) => ({ ...c, args: c.args || {} })), ctx, cfg, sig())

  let r = await batch([{ id: 'x1', name: 'nope', args: {} }], { tools })
  assert(r.results[0].isError && r.results[0].result.includes('Unknown tool: nope'), '未知工具 → immediate 错误')
  r = await batch([{ id: 'x2', name: 'add', args: {} }], { tools })
  assert(r.results[0].isError && r.results[0].result.includes('missing required argument: a'), '缺必填参数 → 校验错误')
  r = await batch([{ id: 'x3', name: 'add', args: { a: '41' } }], { tools })
  assert(!r.results[0].isError && r.results[0].result === '42', 'string→number 容错强转')
  r = await batch(
    [
      { id: 'p1', name: 'fast', args: {} },
      { id: 'p2', name: 'slow', args: {} },
      { id: 'p3', name: 'fast', args: {} },
    ],
    { tools }
  )
  assert(
    r.results[0].toolCallId === 'p1' && r.results[1].toolCallId === 'p2' && r.results[2].toolCallId === 'p3',
    '并行执行结果按原顺序回填'
  )
  assert(!r.terminate, '无 terminate 信号时不终止')
  r = await batch([{ id: 'e1', name: 'boom', args: {} }], { tools })
  assert(r.results[0].isError && r.results[0].result.includes('Error: boom'), '工具异常 → 错误文本结果（失败当数据）')
  const partials: string[] = []
  await executeToolBatch([{ id: 's1', name: 'streamy', args: {} }], ctx, { tools }, sig(), (id, chunk) => partials.push(`${id}:${chunk}`))
  assert(partials.length === 2 && partials[0] === 's1:chunk1', 'onPartial 行级流式转发')
  r = await batch([{ id: 't1', name: 'huge', args: {} }], { tools })
  assert(
    r.results[0].result.includes('[Showing lines 1-2000 of 3000.') && !r.results[0].result.includes('line2999'),
    'finalize 阶段按 truncate 模式截断'
  )
  r = await batch([{ id: 'f1', name: 'fast', args: {} }], {
    tools,
    afterToolCall: async () => ({ terminate: true }),
  })
  assert(r.terminate, '批内全部 terminate → 整批 terminate')
  r = await batch(
    [
      { id: 'f2', name: 'fast', args: {} },
      { id: 'f3', name: 'boom', args: {} },
    ],
    { tools }
  )
  assert(!r.terminate, '部分 terminate → 不终止')
  r = await batch(
    [
      { id: 'f4', name: 'fast', args: {} },
      { id: 'f5', name: 'fast', args: {} },
    ],
    {
      tools,
      afterToolCall: async () => ({ terminate: true }),
    }
  )
  assert(r.terminate, '多工具全部 terminate → terminate')
  const abortCtl = new AbortController()
  const serTool = mkTool('ser', async () => {
    await delay(60)
    return 'SER'
  })
  setTimeout(() => abortCtl.abort(), 10)
  const aborted = await executeToolBatch(
    [
      { id: 'a1', name: 'ser', args: {} },
      { id: 'a2', name: 'ser', args: {} },
    ],
    ctx,
    { tools: [serTool] },
    abortCtl.signal
  )
  assert(aborted.results[0].result === 'SER', 'abort 时正在执行的工具跑完')
  assert(aborted.results[1].isError && aborted.results[1].result === 'Operation aborted', '串行路径 abort → 后续停止执行')

  // 13. agent TurnAgent（队列 drain / continue 边界）
  console.log('\n[13] agent TurnAgent 队列与 continue')
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }) + '\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
    res.end()
  })
  await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r))
  const mockUrl = `http://127.0.0.1:${(mockServer.address() as { port: number }).port}`
  const agentOpts = (extra: Record<string, unknown> = {}) => ({
    systemPrompt: 'sys',
    provider: 'openai',
    base_url: mockUrl,
    api_key: 'mock',
    model: 'mock-model',
    temperature: 0,
    tools: [],
    ...extra,
  })

  const agent = new TurnAgent(agentOpts())
  const msgs1 = await agent.prompt('hello')
  assert(
    msgs1.length === 2 && msgs1[0].role === 'user' && msgs1[1].role === 'assistant' && msgs1[1].content === 'hi',
    'prompt 一轮：user + assistant'
  )
  agent.steer('steer-msg')
  const msgs2 = await agent.prompt('second')
  assert(msgs2.some((m) => m.content === 'steer-msg'), 'steering 消息在循环顶部注入')
  assert(agent.steeringQueue.length === 0, 'steering 队列 drain 清空')
  assert(agent.state.turnCount === 2, 'turnCount 累计')

  const agent2 = new TurnAgent(agentOpts({ steeringMode: 'one-at-a-time' }))
  agent2.steer('a')
  agent2.steer('b')
  await agent2.prompt('x')
  assert(agent2.steeringQueue.length === 1, 'one-at-a-time 模式每轮只取 1 条')

  const agent3 = new TurnAgent(agentOpts())
  await agent3.prompt('first')
  let threw = false
  try {
    await agent3.continue()
  } catch (_e) {
    threw = true
  }
  assert(threw, '最后一条是 assistant 且无 steering → continue 报错（§9.3）')
  agent3.steer('s')
  await agent3.continue()
  assert(agent3.state.turnCount === 2, '有 steering 时 continue 从 context 续跑')
  const agent4 = new TurnAgent(agentOpts())
  await agent4.prompt('q1')
  agent4.state.messages.push({ role: 'user', content: 'q2' })
  await agent4.continue()
  assert(agent4.state.turnCount === 2, '最后一条是 user → continue 直接复用 context')

  // 14. retry（§9.2）
  console.log('\n[14] withRetry 重试与退避')
  assert(isRetryableError(new Error('429 too many requests')), '429 可重试')
  assert(isRetryableError(new Error('OpenAI API 503: busy')), '5xx 可重试')
  assert(isRetryableError(new Error('fetch failed')), '网络错误可重试')
  assert(!isRetryableError(new Error('401 unauthorized')), '401 不可重试')
  assert(!isRetryableError(new Error('403 forbidden')), '403 不可重试')
  let calls = 0
  const ok = await withRetry(async () => {
    calls++
    if (calls < 3) throw new Error('429 too many requests')
    return 'ok'
  })
  assert(ok === 'ok' && calls === 3, '429 重试至成功（共 3 次调用）')
  calls = 0
  let rejected = false
  try {
    await withRetry(async () => {
      calls++
      throw new Error('OpenAI API 503: busy')
    })
  } catch (_e) {
    rejected = true
  }
  assert(rejected && calls === 4, '持续 5xx → maxRetries=3 后放弃（共 4 次）')
  calls = 0
  rejected = false
  try {
    await withRetry(async () => {
      calls++
      throw new Error('401 unauthorized')
    })
  } catch (_e) {
    rejected = true
  }
  assert(rejected && calls === 1, '401 不重试（1 次即抛）')
  const b1 = retryBackoffMs(1)
  const b2 = retryBackoffMs(2)
  const b3 = retryBackoffMs(10)
  assert(b2 >= b1, '退避随尝试递增')
  assert(b3 <= 32000, '退避封顶 32s')

  await new Promise<void>((r) => mockServer.close(() => r()))

  // 15. compaction（§12）
  console.log('\n[15] compaction 上下文压缩')
  assert(resolveContextWindow('openai', 'gpt-4o') === 128000, 'openai 类别默认 128K')
  assert(resolveContextWindow('anthropic', 'claude-sonnet-4') === 200000, 'anthropic 类别默认 200K')
  assert(resolveContextWindow('ollama', 'llama3.2') === 32768, 'ollama 本地默认 32K')
  assert(resolveContextWindow('unknown-vendor', 'x') === 128000, '未知提供商回退 128K')
  assert(resolveContextWindow('openai', 'gpt-4o', { 'gpt-4o': 99999 }) === 99999, 'config 按模型覆盖优先')
  assert(resolveContextWindow('openai', 'gpt-4o', 50000) === 50000, 'config 数值覆盖优先')
  assert(isContextLengthError(new Error('HTTP 413 Request Entity Too Large')), '413 识别为上下文错误')
  assert(isContextLengthError(new Error('This model maximum context length is 128000')), 'maximum context 识别')
  assert(!isContextLengthError(new Error('fetch failed')), '网络错误不是上下文错误')

  const shortMsgs = [{ role: 'user', content: 'a' } as TurnMessage, { role: 'assistant', content: 'b' } as TurnMessage]
  assert(findCutPoint(shortMsgs) === 0, '历史过短不压缩')
  const longMsgs: TurnMessage[] = []
  for (let i = 0; i < 40; i++) {
    longMsgs.push({ role: 'user', content: `user message ${i} `.repeat(100) })
    longMsgs.push({ role: 'assistant', content: `assistant reply ${i} `.repeat(100) })
  }
  const cut = findCutPoint(longMsgs)
  assert(cut > 0 && cut < longMsgs.length, '长历史找到切点')
  const toolTail = [...longMsgs, { role: 'tool', content: 'result', tool_call_id: 'tc1' } as TurnMessage]
  const cut2 = findCutPoint(toolTail)
  assert(toolTail[cut2].role !== 'tool', '切点不会落在 tool 消息上（保持配对）')

  const compactionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-compaction-'))
  const attachPath = path.join(compactionDir, 'notes.txt')
  fs.writeFileSync(attachPath, 'attachment content line 1\nattachment content line 2', 'utf-8')
  const summaryText =
    '## Goal\nfinish the task\n## Progress\nhalfway\n## Key Decisions\nuse turn-based loop\n## Critical Context\nbackend/agent.ts\n## Next Steps\nverify tests'
  const sumServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    let text = summaryText
    if (sumReqCount >= 1) text = 'INCREMENTAL UPDATE ' + summaryText
    sumReqCount++
    for (const chunk of text.match(/.{1,20}/g) || []) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`)
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
    res.end()
  })
  let sumReqCount = 0
  await new Promise<void>((r) => sumServer.listen(0, '127.0.0.1', r))
  const sumUrl = `http://127.0.0.1:${(sumServer.address() as { port: number }).port}`
  const sumOpts = {
    provider: 'openai',
    base_url: sumUrl,
    api_key: 'mock',
    model: 'mock-model',
    contextWindow: 512,
  }
  const compactor = createCompactor({
    ...sumOpts,
    workspace: compactionDir,
    keepTokens: 700,
  })
  const compMsgs: TurnMessage[] = [
    { role: 'user', content: 'please read @file:notes.txt' },
  ]
  for (let i = 0; i < 9; i++) {
    const filler = `message ${i} ` + 'm'.repeat(660)
    compMsgs.push({ role: 'user', content: filler })
    compMsgs.push({ role: 'assistant', content: `reply ${i} ` + 'm'.repeat(660) })
  }
  const compResult = await compactor.maybeCompact({ messages: compMsgs, tokens: 5000 }, undefined)
  assert(compResult !== undefined, '超阈值触发压缩')
  if (compResult) {
    // keepTokens=700、每条 filler ≈168 tokens → 尾部保留 5 条，前 14 条被摘要（findCutPoint 实测语义）
    assert(compResult.replaced === 14 && compResult.messages[0].role === 'user', 'boundary 消息 + replaced 计数')
    assert(compResult.messages[0].content.startsWith('[Context compressed: 14 messages'), 'boundary 文案格式')
    assert(compResult.messages[0].content.includes('## Key Decisions'), '摘要为固定五段结构')
    assert(compResult.messages[compResult.messages.length - 1].content.includes('attachment content line 1'), '@file 附件重新读取注入')
  }
  const compactor2 = createCompactor({ ...sumOpts, contextWindow: 30000 })
  assert(compactor2.shouldCompact(25000) && !compactor2.shouldCompact(5000), 'shouldCompact 阈值语义')
  const secondRun = await compactor.maybeCompact({ messages: compMsgs, tokens: 5000 }, undefined)
  assert(secondRun !== undefined && secondRun.messages[0].content.includes('INCREMENTAL UPDATE'), '二次压缩走增量更新路径')

  // 16. compaction 熔断（§12.3）
  console.log('\n[16] compaction 失败熔断')
  const failServer = http.createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'text/plain' })
    res.end('server error')
  })
  await new Promise<void>((r) => failServer.listen(0, '127.0.0.1', r))
  const failUrl = `http://127.0.0.1:${(failServer.address() as { port: number }).port}`
  const errors: string[] = []
  const breaker = createCompactor({
    ...sumOpts,
    base_url: failUrl,
    onError: (m: string) => errors.push(m),
  })
  const r1 = await breaker.maybeCompact({ messages: longMsgs, tokens: 100000 }, undefined)
  const r2 = await breaker.maybeCompact({ messages: longMsgs, tokens: 100000 }, undefined)
  const r3 = await breaker.maybeCompact({ messages: longMsgs, tokens: 100000 }, undefined)
  const r4 = await breaker.maybeCompact({ messages: longMsgs, tokens: 100000 }, undefined)
  assert(r1 === undefined && r2 === undefined && r3 === undefined, '连续失败返回 undefined')
  assert(breaker.isDisabled(), '3 次失败后熔断禁用')
  assert(errors.some((m) => m.includes('disabled')), '熔断时 onError 提示')
  assert(r4 === undefined, '熔断后不再尝试压缩')
  await new Promise<void>((r) => failServer.close(() => r()))
  await new Promise<void>((r) => sumServer.close(() => r()))

  // 17. permissions（§10）
  console.log('\n[17] permissions 权限子系统')
  assert(isDangerousCommand('rm -rf /tmp/x'), 'rm 危险命令识别')
  assert(isDangerousCommand('del file.txt'), 'del 危险命令识别')
  assert(isDangerousCommand('git reset --hard'), 'git reset --hard 识别')
  assert(!isDangerousCommand('git status'), 'git status 非危险')
  assert(!isDangerousCommand('npm install'), 'npm install 非危险')
  const permWsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-perm-ws-'))
  assert(hasPathEscape({ path: '../secret.txt' }, permWsDir), '路径越界识别')
  assert(!hasPathEscape({ path: 'inside.txt' }, permWsDir), '工作区内路径不越界')
  assert(!hasPathEscape({ pattern: '**/*.ts' }, permWsDir), 'glob pattern 不算越界')
  assert(patternForTool('bash', { command: 'git status --short' }) === 'git status*', '命令取前两词 pattern')
  assert(patternForTool('read_file', { path: 'a.txt' }) === 'read_file*', '非命令工具用工具名 pattern')

  const permPath = path.join(permWsDir, 'permissions.json')
  const permOpts = (over: Record<string, unknown> = {}) => ({ rulesPath: permPath, requestTimeoutMs: 200, ...over })
  const permTools = (over: Record<string, unknown> = {}) =>
    ({
      name: 'bash',
      description: 'run shell',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      invoke: () => '',
      ...over,
    }) as unknown as import('./types').ToolDef
  const manager = new PermissionManager(permOpts())
  const bashTool = permTools()
  assert(manager.decide(bashTool, { command: 'git status' }, 'default', wsDir).decision === 'allow', 'default 白名单命令 allow')
  assert(manager.decide(bashTool, { command: 'rm -rf x' }, 'default', wsDir).decision === 'ask', 'default 危险命令 ask')
  assert(manager.decide(bashTool, { command: 'rm -rf x' }, 'bypass').decision === 'ask', 'bypass 也绕不过硬规则')
  assert(manager.decide(bashTool, { command: 'npm install' }, 'bypass').decision === 'allow', 'bypass 模糊地带 allow')
  const readTool = permTools({ name: 'read_file' })
  assert(manager.decide(readTool, { path: 'a.txt' }, 'plan', wsDir).decision === 'allow', 'plan 只读 allow')
  assert(manager.decide(bashTool, { command: 'npm install' }, 'plan', wsDir).decision === 'ask', 'plan 写/执行 ask')
  const deniedTool = permTools({ checkPermissions: () => 'deny' as const })
  assert(manager.decide(deniedTool, {}, 'default').decision === 'deny', 'checkPermissions deny 硬拒绝')
  const writeTool = permTools({ name: 'write_file' })
  assert(manager.decide(writeTool, { path: '../escape.txt' }, 'default', wsDir).decision === 'ask', '越界写 ask')
  assert(manager.decide(bashTool, { command: 'npm install' }, 'auto', wsDir).decision === 'ask', 'auto 模糊地带交给 classifier')

  const managerA = new PermissionManager(permOpts())
  managerA.rememberRule('bash', 'git status*', 'allow', 'git status')
  managerA.rememberRule('bash', 'rm *', 'allow', 'rm -rf x')
  const managerB = new PermissionManager(permOpts())
  assert(managerB.decide(bashTool, { command: 'git status' }, 'default', wsDir).decision === 'allow', '规则文件持久化命中')
  assert(managerB.getRules().find((r) => r.pattern === 'rm *')?.decision === 'ask', '危险命令即使批准也保留 ask 记录')

  let reqs = 0
  const classServer = http.createServer((_req, res) => {
    reqs++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'allow' }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
    res.end()
  })
  await new Promise<void>((r) => classServer.listen(0, '127.0.0.1', r))
  const classUrl = `http://127.0.0.1:${(classServer.address() as { port: number }).port}`
  const classManager = new PermissionManager(
    permOpts({ llm: { provider: 'openai', base_url: classUrl, api_key: 'mock', model: 'mock-model' } })
  )
  const c1 = await classManager.classify('bash', { command: 'npm install axios' })
  const c2 = await classManager.classify('bash', { command: 'npm install axios' })
  assert(c1 === 'allow' && c2 === 'allow' && reqs === 1, 'classifier 输出 allow 且内存缓存命中')
  const failClassManager = new PermissionManager(
    permOpts({ llm: { provider: 'openai', base_url: failUrl, api_key: 'mock', model: 'mock-model' } })
  )
  assert((await failClassManager.classify('bash', { command: 'npm install' })) === 'ask', 'classifier 失败回退 ask')

  const pendingManager = new PermissionManager(permOpts({ requestTimeoutMs: 50 }))
  const p1 = pendingManager.wait('r1')
  pendingManager.respond('r1', true, false)
  assert((await p1) === 'allow', 'respond allow 解析')
  const p2 = pendingManager.wait('r2')
  assert((await p2) === 'timeout', '超时回退 timeout')
  const p3 = pendingManager.wait('r3')
  pendingManager.registerRequest('r3', 'bash', { command: 'git status' })
  pendingManager.respond('r3', true, true)
  assert((await p3) === 'allow', 'respond 带记住')
  const managerC = new PermissionManager(permOpts())
  assert(managerC.decide(bashTool, { command: 'git status' }, 'default', wsDir).decision === 'allow', '记住的选择写入规则')

  const reqs2: Array<{ requestId: string; toolCallId: string; toolName: string; args: unknown; reason: string }> = []
  const hook = createPermissionHook(managerB, {
    mode: 'default',
    tools: [bashTool],
    workspace: wsDir,
    onRequest: (req) => reqs2.push(req),
  })
  const askPromise = hook({ toolCall: { id: 't1', name: 'bash', args: { command: 'rm -rf x' } }, messages: [] })
  await new Promise((r) => setTimeout(r, 10))
  assert(reqs2.length === 1 && reqs2[0].toolName === 'bash' && reqs2[0].args !== undefined, '弹窗请求已发出（工具名/参数/原因）')
  managerB.respond(reqs2[0].requestId, true, false)
  const askResult = await askPromise
  assert(askResult?.permission === 'allow', '允许后放行')
  const denyResult = await hook({ toolCall: { id: 't2', name: 'bash', args: { command: 'npm install' } }, messages: [] })
  assert(denyResult?.permission === 'deny', '模糊地带 default 弹窗，超时 deny（安全默认）')
  const autoManager = new PermissionManager(permOpts({ llm: { provider: 'openai', base_url: classUrl, api_key: 'mock', model: 'mock-model' } }))
  const autoHook = createPermissionHook(autoManager, {
    mode: 'auto',
    tools: [bashTool],
    onRequest: () => reqs2.push({ requestId: 'SHOULD-NOT-POPUP', toolCallId: '', toolName: '', args: {}, reason: '' }),
  })
  const autoResult = await autoHook({ toolCall: { id: 't3', name: 'bash', args: { command: 'npm install axios' } }, messages: [] })
  assert(autoResult?.permission === 'allow', 'auto 模式 classifier 直接 allow')
  assert(!reqs2.some((r) => r.requestId === 'SHOULD-NOT-POPUP'), 'auto 模式不弹窗')
  await new Promise<void>((r) => classServer.close(() => r()))

  // [18] plan mode（Layer 6，§11）
  console.log('\n[18] plan mode（Layer 6）')
  const planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-plan-'))
  const planState: PlanModeState = createPlanModeState('default')
  const planAdapter = defaultPlanAdapter('test-session', planState, planDir)
  const { enterPlanModeTool, exitPlanModeTool } = createPlanModeTools(planAdapter, planState)
  const pmG = new PermissionManager(permOpts())
  assert(pmG.decide(enterPlanModeTool, {}, 'default').decision === 'allow', 'enter 自声明 allow（default 直接放行）')
  assert(pmG.decide(enterPlanModeTool, {}, 'bypass').decision === 'allow', 'enter bypass 放行')
  assert(pmG.decide(exitPlanModeTool, { plan: 'P' }, 'bypass').decision === 'ask', 'exit 硬规则 ask（bypass 也弹窗）')
  assert(pmG.decide(exitPlanModeTool, { plan: 'P' }, 'plan').decision === 'ask', 'exit plan 模式 ask')
  assert(pmG.decide(exitPlanModeTool, { plan: 'P' }, 'default').decision === 'ask', 'exit default 模式 ask')

  const gReqs: Array<{ requestId: string; toolName: string }> = []
  const planHook = createPermissionHook(pmG, {
    mode: 'default',
    modeRef: planState,
    tools: [enterPlanModeTool, exitPlanModeTool],
    onRequest: (r) => gReqs.push({ requestId: r.requestId, toolName: r.toolName }),
  })
  const e1 = await planHook({ toolCall: { id: 'e1', name: 'enter_plan_mode', args: {} }, messages: [] })
  assert(e1?.permission === 'allow' && gReqs.length === 0, 'enter 经 hook 无弹窗放行')
  const enterOut = String(enterPlanModeTool.invoke({}))
  assert(planState.active && planState.current === 'plan' && enterOut.includes('DO NOT write'), 'enter 切 plan 模式并回只读指令')
  const enterOut2 = String(enterPlanModeTool.invoke({}))
  assert(enterOut2.includes('Already') && planState.active, '重复 enter 幂等')
  assert(pmG.decide(bashTool, { command: 'touch x' }, planState.current, wsDir).decision === 'ask', 'modeRef 生效：plan 模式写命令 ask')
  const x1 = planHook({ toolCall: { id: 'x1', name: 'exit_plan_mode', args: { plan: 'STEP 1\nSTEP 2' } }, messages: [] })
  await new Promise((r) => setTimeout(r, 10))
  assert(gReqs.length === 1 && gReqs[0].toolName === 'exit_plan_mode', 'exit 触发弹窗')
  pmG.respond(gReqs[0].requestId, true, false)
  const xr1 = await x1
  assert(xr1?.permission === 'allow', 'exit 批准放行')
  const noApprovalOut = String(exitPlanModeTool.invoke({ plan: 'STEP 1' }))
  assert(noApprovalOut.includes('not approved') && planState.active, '无批准标记不写盘不退出（安全降级）')
  assert(!fs.existsSync(path.join(planDir, 'test-session-1.md')), '未批准计划不落盘')
  planState.exitApproved = true
  const xr1b = String(exitPlanModeTool.invoke({ plan: 'STEP 1\nSTEP 2' }))
  assert(xr1b.includes('Approved plan') && !planState.active && planState.current === 'default', 'exit 写盘+恢复默认模式+计划全文回注')
  assert(fs.existsSync(path.join(planDir, 'test-session-1.md')), '计划已写盘')
  assert(fs.readFileSync(path.join(planDir, 'test-session-1.md'), 'utf-8') === 'STEP 1\nSTEP 2', '写盘内容为计划全文')
  enterPlanModeTool.invoke({})
  const x2 = planHook({ toolCall: { id: 'x2', name: 'exit_plan_mode', args: { plan: 'P2' } }, messages: [] })
  await new Promise((r) => setTimeout(r, 10))
  pmG.respond(gReqs[1].requestId, false, false)
  const xr2 = await x2
  assert(xr2?.permission === 'deny', 'exit 拒绝 deny')
  assert(planState.active && planState.current === 'plan', '拒绝后仍处 plan 模式')
  assert(fs.readdirSync(planDir).length === 1, '拒绝的计划不写盘')

  const s1 = getSessionPlanState('sid-x', 'default')
  const s2 = getSessionPlanState('sid-x', 'default')
  assert(s1 === s2, '同一会话共享 plan 状态')
  releasePlanState('sid-x')
  assert(getSessionPlanState('sid-x', 'default') !== s1, '释放后重新创建')

  try {
    fs.rmSync(planDir, { recursive: true })
  } catch (_e) {
    /* 忽略 */
  }

  // [19] 子 agent（Layer 8，§13）
  console.log('\n[19] 子 agent（Layer 8）')
  assert(Object.keys(SUBAGENT_TYPES).length === 3, '内置子 agent 三个')
  assert(JSON.stringify(SUBAGENT_TYPES['explore'].tools) === JSON.stringify(['read_file', 'grep', 'glob', 'git_status', 'git_diff', 'git_log']), 'explore 只读工具集')
  assert(SUBAGENT_TYPES['verification'].tools === 'all' && SUBAGENT_TYPES['general-purpose'].tools === 'all', 'verification/general-purpose 全量工具')

  const subResponses: string[] = []
  const subServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(subResponses.shift() || finalResp('EMPTY'))
    res.end()
  })
  await new Promise<void>((r) => subServer.listen(0, '127.0.0.1', r))
  const subUrl = `http://127.0.0.1:${(subServer.address() as { port: number }).port}`
  const subWsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-agent-ws-'))
  const toolCallResp = (id: string, name: string, args: Record<string, unknown>) =>
    'data: ' +
    JSON.stringify({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] },
          finish_reason: 'tool_calls',
        },
      ],
    }) +
    '\n\n'
  const finalResp = (text: string) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n' +
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n'
  const fakeTools: ToolDef[] = [
    { name: 'read_file', description: 'r', parameters: {}, concurrent: true, invoke: (a) => `CONTENT-OF-${String((a as { path?: string }).path)}` },
    { name: 'grep', description: 'g', parameters: {}, concurrent: true, invoke: () => 'GREP-HIT' },
    { name: 'bash', description: 'b', parameters: {}, invoke: (a) => `EXEC:${String((a as { command?: string }).command)}` },
  ]
  const agentTool = createAgentTool({
    llm: { provider: 'openai', base_url: subUrl, api_key: 'mock', model: 'mock-model', temperature: 0 },
    tools: fakeTools,
    workspace: subWsDir,
  })

  subResponses.push(toolCallResp('r1', 'read_file', { path: 'a.txt' }), finalResp('FOUND: moe-agent'))
  let streamed = ''
  const ar1 = String(await agentTool.invoke({ description: 'd', prompt: 'explore the code', subagent_type: 'explore' }, undefined, (chunk) => { streamed += chunk }))
  assert(ar1.includes('[agent_start]') && ar1.includes('[agent_end]'), 'sidechain 以 agent_start/agent_end 包裹')
  assert(ar1.includes('FOUND: moe-agent'), '子 agent 结论回传父循环')
  assert(ar1.includes('read_file: ok'), '执行记录含工具结果')
  assert(streamed.includes('FOUND'), '子 agent token 实时流转发')

  subResponses.push(toolCallResp('b1', 'bash', { command: 'ls' }), finalResp('DONE-FILTERED'))
  const ar2 = String(await agentTool.invoke({ description: 'd', prompt: 'run ls', subagent_type: 'explore' }))
  assert(ar2.includes('bash: FAIL'), 'explore 不暴露 bash（Unknown tool）')
  assert(ar2.includes('DONE-FILTERED'), '工具过滤后正常完成')

  subResponses.push(toolCallResp('b2', 'bash', { command: 'rm -rf /tmp/x' }), finalResp('DONE-DENIED'))
  const ar3 = String(await agentTool.invoke({ description: 'd', prompt: 'clean tmp', subagent_type: 'verification' }))
  assert(ar3.includes('DONE-DENIED') && ar3.includes('bash: FAIL'), '危险命令在子 agent 内被 deny（fail-closed）')

  const ar4 = String(await agentTool.invoke({ description: 'd', prompt: 'p', subagent_type: 'nope' }))
  assert(ar4.includes('Unknown subagent_type'), '未知类型报错')

  await new Promise<void>((r) => subServer.close(() => r()))
  const agent5Server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) + '\n\n')
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
    res.end()
  })
  await new Promise<void>((r) => agent5Server.listen(0, '127.0.0.1', r))
  const agent5Url = `http://127.0.0.1:${(agent5Server.address() as { port: number }).port}`
  const agent5 = new TurnAgent(
    agentOpts({ base_url: agent5Url, agentTool: true, planMode: true, permissions: new PermissionManager(permOpts({ requestTimeoutMs: 2000 })) })
  )
  const m5 = await agent5.prompt('hello')
  assert(m5.length === 2 && m5[1].role === 'assistant', 'TurnAgent 注入 agent/plan 工具后正常一轮')
  await new Promise<void>((r) => agent5Server.close(() => r()))
  try {
    fs.rmSync(subWsDir, { recursive: true })
  } catch (_e) {
    /* 忽略 */
  }

  // [20] Layer 9 turn 级持久化（§14）
  console.log('\n[20] 持久化与恢复（Layer 9）')
  const sessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-sess-'))
  const sId = 'turn-test'
  const slog = (content: string): import('./types').TurnMessage => ({ role: 'user', content })
  // 14.1：turn 开始写 activeTurn；turn_end 完成 turn 落盘并清 activeTurn
  saveActiveTurn(sId, 1, [slog('q1')], sessDir)
  const f1 = readSessionFile(sId, sessDir)
  assert(f1.activeTurn !== null && f1.activeTurn.n === 1 && f1.activeTurn.messages.length === 1, 'turn 开始写 activeTurn')
  const res1 = getResumeStatus(sId, sessDir)
  assert(res1.resumeAvailable && res1.lastMessage?.content === 'q1', '崩溃遗留 → resumeAvailable + 最后消息')
  saveTurn(sId, 1, [slog('q1'), { role: 'assistant', content: 'a1' }], [], sessDir)
  const f2 = readSessionFile(sId, sessDir)
  assert(f2.activeTurn === null && f2.turns.length === 1 && f2.turns[0].n === 1, 'turn_end 完成 turn 落盘 + 清 activeTurn')
  assert(getResumeStatus(sId, sessDir).resumeAvailable === false, '完成后无恢复点')
  // summary 随会话持久化（§14.2 压缩摘要复用）
  saveSummary(sId, '## Goal\nfinished', sessDir)
  const f3 = readSessionFile(sId, sessDir)
  assert(f3.summary !== null && f3.summary.text.includes('## Goal'), '压缩摘要随会话持久化')
  // 旧版纯数组格式归一化兼容
  const legacyPath = path.join(sessDir, 'legacy.json')
  fs.writeFileSync(legacyPath, JSON.stringify([{ role: 'user', content: 'old' }, { role: 'assistant', content: 'old-a' }]), 'utf-8')
  const f4 = readSessionFile('legacy', sessDir)
  assert(f4.turns.length === 1 && f4.turns[0].messages.length === 2, '旧版纯数组归一化为单条 turn')
  // memory.ts 格式感知（loadMessages 读结构化文件 → activeTurn 优先；saveMessages 保持结构）
  saveActiveTurn('mem-s1', 2, [slog('q2')], sessDir)
  saveSummary('mem-s1', '## Goal\nkept across saveMessages', sessDir)
  const l1 = loadMessages('mem-s1', sessDir)
  assert(l1.length === 1 && l1[0].content === 'q2', 'loadMessages 读 activeTurn 现场')
  saveMessages('mem-s1', [{ role: 'user', content: 'n1' }], sessDir)
  const l2 = loadMessages('mem-s1', sessDir)
  assert(l2.length === 1 && l2[0].content === 'n1', 'saveMessages 后仍可读回')
  const f5 = readSessionFile('mem-s1', sessDir)
  assert(f5.summary !== null && f5.summary.text.includes('kept across saveMessages'), 'saveMessages 保留结构化格式（summary 不丢）')
  saveMessages('legacy-2', [{ role: 'user', content: 'x' }], sessDir)
  const l3 = loadMessages('legacy-2', sessDir)
  assert(l3.length === 1 && l3[0].content === 'x', '纯数组文件读写保持旧格式兼容')
  // clearActiveTurn 显式清理
  saveActiveTurn('mem-s2', 1, [slog('q3')], sessDir)
  clearActiveTurn('mem-s2', sessDir)
  assert(getResumeStatus('mem-s2', sessDir).resumeAvailable === false, 'clearActiveTurn 显式清理恢复点')

  try {
    fs.rmSync(sessDir, { recursive: true })
  } catch (_e) {
    /* 忽略 */
  }

  // [21] 安全回归：sessionId 路径穿越 + @file 附件越界读取
  console.log('\n[21] 安全回归（路径穿越防护）')
  const sanitized = sanitizeSessionId('../../etc/passwd')
  assert(!sanitized.includes('/') && !sanitized.includes('\\'), 'sessionId 净化去除路径分隔符')
  const evilPath = sessionPath('../../evil', sessDir)
  assert(evilPath.startsWith(path.resolve(sessDir) + path.sep), 'sessionPath 不会逃逸 sessions 目录')
  assert(path.basename(evilPath) !== 'evil.json', '恶意 sessionId 被改写')
  // @file: 附件恢复不得读取 root 之外的文件
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-outside-'))
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP SECRET', 'utf-8')
  const insideDir = path.join(outsideDir, 'ws')
  fs.mkdirSync(insideDir, { recursive: true })
  const leakMsgs: TurnMessage[] = [{ role: 'user', content: 'read @file:../secret.txt' }]
  const leaked = await collectFileAttachments(leakMsgs, insideDir)
  assert(!leaked.includes('TOP SECRET'), '@file:../ 越界引用被拒绝')
  const okMsgs: TurnMessage[] = [{ role: 'user', content: 'read @file:inner.txt' }]
  fs.writeFileSync(path.join(insideDir, 'inner.txt'), 'INNER OK', 'utf-8')
  const okAttach = await collectFileAttachments(okMsgs, insideDir)
  assert(okAttach.includes('INNER OK'), '工作区内 @file 引用正常读取')
  try {
    fs.rmSync(outsideDir, { recursive: true })
  } catch (_e) {
    /* 忽略 */
  }

  // [22] 阶段 0：注册表元数据 + 门控 + 大输出落盘
  console.log('\n[22] 工具注册表元数据（阶段 0）')
  const probeT: ToolDef = { name: '_t_probe', description: 'probe', parameters: {}, invoke: () => 'ok' }
  registerTool(probeT)
  assert(getAllTools().some((t) => t.name === '_t_probe'), 'registerTool 动态注册后可见')
  const gatedT: ToolDef = { name: '_t_gated', description: 'g', parameters: {}, invoke: () => 'x', isEnabled: () => false }
  registerTool(gatedT)
  assert(!getAllTools().some((t) => t.name === '_t_gated'), 'isEnabled=false 被门控剔除')
  const wsT: ToolDef = { name: '_t_ws', description: 'w', parameters: {}, invoke: () => 'x', needsWorkspace: true }
  registerTool(wsT)
  assert(
    !getAllTools('').some((t) => t.name === '_t_ws') && getAllTools(tmpDir).some((t) => t.name === '_t_ws'),
    'needsWorkspace 工具依赖工作区是否存在（显式空串=无工作区）'
  )
  assert(getReadonlyTools() instanceof Set && getPlanSafeTools() instanceof Set, '元数据派生函数返回 Set')
  const bigT: ToolDef = { name: '_t_big', description: 'b', parameters: {}, invoke: () => 'x'.repeat(2000), maxResultSizeChars: 500 }
  const bigFinal = await finalizeExecutedToolCall(
    { kind: 'executed', result: 'y'.repeat(2000), isError: false, terminate: false },
    { id: 'p1', name: '_t_big', args: {} },
    { messages: [] },
    { tools: [bigT] },
    bigT,
    new AbortController().signal
  )
  assert(bigFinal.result.includes('[output persisted]'), 'maxResultSizeChars 超限结果落盘为预览+路径')

  // [23] 阶段 1：工具升级（只读判定 / 分片 / mtime 陈旧拒绝 / replace_all）
  console.log('\n[23] 阶段 1 工具升级')
  assert(isReadOnlyCommand('git status') && isReadOnlyCommand('ls -la'), 'bash 只读命令判定')
  assert(!isReadOnlyCommand('rm -rf /') && !isReadOnlyCommand('git push origin main') && !isReadOnlyCommand('cat a > b'), '破坏性/重定向非只读')
  fs.writeFileSync(path.join(wsDir, 'l1.txt'), Array.from({ length: 10 }, (_, i) => `r${i + 1}`).join('\n'))
  const [sliceR, sliceOk] = await registryExec({ name: 'read_file', args: { path: 'l1.txt', offset: 3, limit: 2 } })
  assert(sliceOk && sliceR.includes('r3') && sliceR.includes('r4') && !sliceR.includes('r5'), 'read_file offset/limit 分片')
  const [editL1, editOk1] = await registryExec({ name: 'edit_file', args: { path: 'l1.txt', old: 'r3', new: 'R3' } })
  assert(editOk1 && fs.readFileSync(path.join(wsDir, 'l1.txt'), 'utf-8').includes('R3'), 'read 后 edit 成功')
  fs.writeFileSync(path.join(wsDir, 'l1.txt'), 'outside-change', 'utf-8')
  const [editL2, editOk2] = await registryExec({ name: 'edit_file', args: { path: 'l1.txt', old: 'outside-change', new: 'x' } })
  assert(!editOk2 && editL2.includes('changed since read'), '外部修改后陈旧编辑被 mtime 拒绝')
  await registryExec({ name: 'read_file', args: { path: 'l1.txt' } })
  const [repR, repOk] = await registryExec({ name: 'edit_file', args: { path: 'l1.txt', old: 's', new: 'S', replace_all: true } })
  assert(repOk && fs.readFileSync(path.join(wsDir, 'l1.txt'), 'utf-8') === 'outSide-change', 'replace_all 全量替换')
  fs.rmSync(path.join(wsDir, 'l1.txt'), { force: true })

  // [24] 阶段 2：git 工具（临时仓库）+ notebook_edit
  console.log('\n[24] 阶段 2 新增工具')
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-git-'))
  setWorkspace(gitDir)
  const initR = await registryExec({ name: 'bash', args: { command: 'git init -q && git config user.email t@t.co && git config user.name t' } })
  assert(initR[1], '临时 git 仓库初始化')
  await registryExec({ name: 'write_file', args: { path: 'x.txt', content: 'one\ntwo\n' } })
  const [gst, gstOk] = await registryExec({ name: 'git_status', args: {} })
  assert(gstOk && gst.includes('No commits yet'), 'git_status 未提交状态')
  const [gcm, gcmOk] = await registryExec({ name: 'git_commit', args: { message: 'init', paths: ['x.txt'] } })
  assert(gcmOk && gcm.includes('init'), 'git_commit 路径暂存提交')
  const [glg, glgOk] = await registryExec({ name: 'git_log', args: { limit: 50 } })
  assert(glgOk && glg.includes('init'), 'git_log 历史')
  const [gdf, gdfOk] = await registryExec({ name: 'git_diff', args: { staged: true } })
  assert(gdfOk, 'git_diff --cached 可调用')
  const nbPath2 = path.join(gitDir, 'n2.ipynb')
  fs.writeFileSync(nbPath2, JSON.stringify({ cells: [{ id: 'c1', cell_type: 'markdown', source: ['old'] }] }))
  const [nbe, nbeOk] = await registryExec({ name: 'notebook_edit', args: { notebook_path: 'n2.ipynb', cell_id: 'c1', edit_mode: 'replace', new_source: 'new', cell_type: 'markdown' } })
  const nbCells = JSON.parse(fs.readFileSync(nbPath2, 'utf-8')).cells
  assert(nbeOk && nbCells[0].source.join('\n') === 'new', 'notebook_edit replace')
  const [nbd, nbdOk] = await registryExec({ name: 'notebook_edit', args: { notebook_path: 'n2.ipynb', cell_id: 1, edit_mode: 'delete' } })
  assert(nbdOk && JSON.parse(fs.readFileSync(nbPath2, 'utf-8')).cells.length === 0, 'notebook_edit delete')
  setWorkspace(wsDir)
  fs.rmSync(gitDir, { recursive: true, force: true })

  // [25] 阶段 3：任务 / cron / ask_user / agent 状态
  console.log('\n[25] 阶段 3 工作流工具')
  const tStore = new TaskStore(path.join(tmpDir, 'tasks.json'))
  const cStore = new CronStore(path.join(tmpDir, 'cron.json'))
  const tTools = createTaskTools(tStore)
  const cTools = createCronTools(cStore)
  const tcall = async (t: ToolDef, args: Record<string, unknown>): Promise<[string, boolean]> => {
    try {
      return [String(await t.invoke(args)), true]
    } catch (e) {
      return [`Error: ${(e as Error).message}`, false]
    }
  }
  const [tc1] = await tcall(tTools[0], { subject: 't1' })
  const tid = tc1.match(/id=([0-9a-f]+)/)![1]
  const [tl1] = await tcall(tTools[2], { status: 'todo' })
  assert(tl1.includes(tid), 'task_create + task_list 过滤')
  const [tu1] = await tcall(tTools[3], { task_id: tid, status: 'done' })
  assert(tStore.get(tid)?.status === 'done', 'task_update')
  const [ts1] = await tcall(tTools[4], { task_id: tid })
  assert(ts1.includes('cancelled'), 'task_stop')
  assert(cronMatches('* * * * *', new Date()) && !cronMatches('0 0 * * *', new Date(2026, 0, 1, 12, 0, 0)), 'cron 解析')
  const [cc1] = await tcall(cTools[0], { cron: '@once', prompt: 'p1' })
  const cid = cc1.match(/id=(cron-[0-9a-f]+)/)![1]
  let ran: string[] = []
  setCronExecutor((j) => ran.push(j.prompt))
  assert(scanDueJobs().length === 1 && ran.length === 1, 'cron @once 触发')
  assert(scanDueJobs().length === 0, 'cron @once 只触发一次')
  setCronExecutor(null)
  const [cd1] = await tcall(cTools[2], { job_id: cid })
  assert(cd1.includes('deleted') && cStore.get(cid) === undefined, 'cron_delete')
  const [au1, au1Ok] = await tcall(askUserTool, { questions: [{ question: 'q' }, { question: 'a' }, { question: 'b' }, { question: 'c' }, { question: 'd' }] })
  assert(!au1Ok && au1.includes('1-4'), 'ask_user 超过 4 项被拒绝')
  const [ag1] = await tcall(agentGetStatusTool, { agent_id: 'missing' })
  assert(ag1.includes('not found') && getBgAgent('missing') === undefined, 'agent_get_status 未知名')
  const [ac1] = await tcall(agentCancelTool, { agent_id: 'missing' })
  assert(ac1.includes('not found'), 'agent_cancel 未知名')

  // [26] 阶段 4：MCP 端到端（mock server）
  console.log('\n[26] 阶段 4 MCP')
  const MOCK_SERVER = path.resolve(__dirname, '../../backend/scripts/mock-mcp-server.js')
  const mc2 = new McpClient('mock', { command: process.execPath, args: [MOCK_SERVER] })
  await mc2.start()
  const mtools = await mc2.listTools()
  assert(mtools.length === 2 && mtools[0].name === 'echo', 'mock tools/list')
  registerExternalServer('mock', mc2)
  await waitForMcpTools('mock', 2)
  const [me1, me1Ok] = await executeToolCall({ name: 'mcp__mock__echo', args: { text: 't1' } })
  assert(me1Ok && me1.includes('echo:t1'), 'mcp__mock__echo')
  const [ma1, ma1Ok] = await executeToolCall({ name: 'mcp__mock__add', args: { a: 1, b: 4 } })
  assert(ma1Ok && ma1.includes('sum:5'), 'mcp__mock__add')
  const [ml1, ml1Ok] = await executeToolCall({ name: 'mcp_list_resources', args: { server: 'mock' } })
  assert(ml1Ok && ml1.includes('memory://greeting'), 'mcp_list_resources server 过滤')
  const [mr1, mr1Ok] = await executeToolCall({ name: 'mcp_read_resource', args: { server: 'mock', uri: 'memory://greeting' } })
  assert(mr1Ok && mr1.includes('hello from mock mcp'), 'mcp_read_resource')
  const [mr2, mr2Ok] = await executeToolCall({ name: 'mcp_read_resource', args: { uri: 'x' } })
  assert(!mr2Ok && mr2.includes('server 必填'), 'mcp_read_resource 缺 server 拒绝')
  assert(isMcpTool('mcp__a__b') && !isMcpTool('bash'), 'isMcpTool')
  resetMcpForTest()

  // 清理
  try {
    fs.rmSync(tmpDir, { recursive: true })
  } catch (_e) {
    /* 忽略 */
  }

  console.log(`\n=== 验证结果：${pass} 通过，${fail} 失败 ===`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('验证脚本异常:', e)
  process.exit(1)
})
