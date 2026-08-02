// 阶段 1 验证脚本：测试各模块基本功能
// 用临时目录避免污染真实 ~/.moe-agent 数据
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson } from './store/io'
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
import { setWorkspace, executeToolCall } from './tools/workspace'
import { listProviders, getProviderInfo } from './models/providers'
import { recordUsage, getUsage } from './models/usage'
import { getLLM } from './models/llm'
import { extractChoices } from './chat'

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
  const [readResult, readOk] = executeToolCall({ name: 'read_file', args: { path: 'hello.txt' } })
  assert(readOk && readResult === 'Hello World', 'read_file 读取工作区文件')
  const [, writeOk] = executeToolCall({
    name: 'write_file',
    args: { path: 'new.txt', content: '写入内容' },
  })
  assert(writeOk && fs.readFileSync(path.join(wsDir, 'new.txt'), 'utf-8') === '写入内容', 'write_file 写入工作区文件')
  const [listResult, listOk] = executeToolCall({ name: 'list_files', args: { pattern: '*' } })
  const listArr = JSON.parse(listResult)
  assert(listOk && listArr.length === 2, 'list_files 列出文件')
  const [, denyOk] = executeToolCall({ name: 'read_file', args: { path: '../secret.txt' } })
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
