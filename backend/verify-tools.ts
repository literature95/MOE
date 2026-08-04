// 工具适配验证:确认 registry 汇编的 9 个工具全部可加载、可调用
// 直接运行编译产物 dist/backend/verify-tools.js
import path from 'path'
import { setWorkspace, ALL_TOOLS, executeToolCall, getToolDescriptions } from './tools/registry'
import { executeToolBatch } from './tools/pipeline'

// dist/backend/verify-tools.js 的 __dirname 是 dist/backend,需向上 2 级到项目根
const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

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
  console.log('=== 工具适配验证 ===\n')

  // 1. 注册表完整性
  console.log('[1] registry 工具注册表')
  const names = ALL_TOOLS.map((t) => t.name)
  console.log(`    注册工具(${names.length}): ${names.join(', ')}`)
  assert(names.length === 9, `应注册 9 个工具(实际 ${names.length})`)
  for (const expected of ['grep', 'glob', 'read_file', 'write_file', 'edit_file', 'web_fetch', 'web_search', 'bash', 'powershell']) {
    assert(names.includes(expected), `包含 ${expected}`)
  }

  // 2. 描述生成
  console.log('\n[2] getToolDescriptions 生成工具描述')
  const desc = getToolDescriptions()
  const descLines = desc.split('\n').filter(Boolean)
  console.log(`    生成 ${descLines.length} 行描述`)
  assert(descLines.length === 9, `描述应有 9 行(实际 ${descLines.length})`)
  assert(desc.includes('`grep`'), '描述含 grep')
  assert(desc.includes('`powershell`'), '描述含 powershell')

  // 3. 工作区设置(指向项目根,dist/backend 向上 2 级)
  console.log('\n[3] setWorkspace 设置工作区')
  setWorkspace(PROJECT_ROOT)
  console.log(`    workspace = ${PROJECT_ROOT}`)

  // 4. 同步工具调用:read_file
  console.log('\n[4] 同步工具 read_file')
  const [readResult, readOk] = await executeToolCall({
    name: 'read_file',
    args: { path: 'package.json' },
  })
  assert(readOk, 'read_file 调用成功')
  assert(readResult.includes('"moe-agent"'), 'read_file 返回 package.json 内容')

  // 5. glob 工具(递归查找)
  console.log('\n[5] glob 工具递归查找')
  const [globResult, globOk] = await executeToolCall({
    name: 'glob',
    args: { pattern: '*.ts', path: 'backend/tools' },
  })
  assert(globOk, 'glob 调用成功')
  const globFiles = JSON.parse(globResult.split('\n')[0] || '[]')
  console.log(`    找到 ${globFiles.length} 个 .ts 文件`)
  assert(globFiles.length >= 8, `backend/tools 下至少 8 个 .ts(实际 ${globFiles.length})`)
  assert(globFiles.some((f: string) => f.includes('registry')), 'glob 结果含 registry')

  // 6. grep 工具(rg 驱动 + JS 降级)
  console.log('\n[6] grep 工具(rg 或 JS 降级)')
  const [grepResult, grepOk] = await executeToolCall({
    name: 'grep',
    args: { pattern: 'ToolDef', output_mode: 'files_with_matches', glob: '*.ts' },
  })
  assert(grepOk, 'grep 调用成功')
  console.log(`    grep 结果前 200 字符: ${grepResult.slice(0, 200)}`)
  assert(grepResult.includes('Found') || grepResult.includes('.ts'), 'grep 返回匹配文件')

  // 7. write_file + edit_file 往返
  console.log('\n[7] write_file + edit_file 往返')
  const [, writeOk] = await executeToolCall({
    name: 'write_file',
    args: { path: '_verify_test.txt', content: 'Hello MOE' },
  })
  assert(writeOk, 'write_file 写入成功')
  const [, editOk] = await executeToolCall({
    name: 'edit_file',
    args: { path: '_verify_test.txt', old: 'Hello', new: 'Hi' },
  })
  assert(editOk, 'edit_file 替换成功')
  const [verifyContent, verifyOk] = await executeToolCall({
    name: 'read_file',
    args: { path: '_verify_test.txt' },
  })
  assert(verifyOk && verifyContent === 'Hi MOE', 'edit 后内容 = "Hi MOE"')

  // 8. powershell 工具(Windows 命令执行)
  console.log('\n[8] powershell 工具命令执行')
  const [psResult, psOk] = await executeToolCall({
    name: 'powershell',
    args: { command: 'Write-Output "MOE-PS-OK"', timeout: 10000 },
  })
  assert(psOk, 'powershell 调用成功')
  console.log(`    powershell 结果前 200 字符: ${psResult.slice(0, 200)}`)
  assert(psResult.includes('MOE-PS-OK'), 'powershell 输出含 MOE-PS-OK')

  // 9. bash 工具(降级到 cmd)
  console.log('\n[9] bash 工具命令执行(Windows 降级 cmd)')
  const [bashResult, bashOk] = await executeToolCall({
    name: 'bash',
    args: { command: 'echo MOE-BASH-OK', timeout: 10000 },
  })
  assert(bashOk, 'bash 调用成功')
  console.log(`    bash 结果前 200 字符: ${bashResult.slice(0, 200)}`)
  assert(bashResult.includes('MOE-BASH-OK'), 'bash 输出含 MOE-BASH-OK')

  // 10. web_search 工具(网络,可能超时但不应崩)
  console.log('\n[10] web_search 工具(网络调用)')
  try {
    const [wsResult, wsOk] = await executeToolCall({
      name: 'web_search',
      args: { query: 'MOE agent', count: 2 },
    })
    assert(wsOk, 'web_search 调用成功(无异常)')
    console.log(`    web_search 结果前 300 字符: ${wsResult.slice(0, 300)}`)
  } catch (e) {
    console.log(`    (网络异常,跳过: ${(e as Error).message})`)
  }

  // 11. 未知工具错误处理
  console.log('\n[11] 未知工具错误处理')
  const [unknownResult, unknownOk] = await executeToolCall({
    name: 'nonexistent_tool',
    args: {},
  })
  assert(!unknownOk, '未知工具返回 ok=false')
  assert(unknownResult.includes('Unknown tool'), `返回 Unknown tool 提示`)

  // 12. §7.3 并发/截断标志
  console.log('\n[12] 工具并发/截断标志(§7.3)')
  const flagMap: Record<string, { concurrent?: boolean; truncate?: string }> = {
    read_file: { concurrent: true, truncate: 'head' },
    grep: { concurrent: true, truncate: 'head' },
    glob: { concurrent: true, truncate: 'head' },
    web_fetch: { concurrent: true, truncate: 'head' },
    web_search: { concurrent: true, truncate: 'head' },
    write_file: { truncate: 'none' },
    edit_file: { truncate: 'none' },
    bash: { truncate: 'tail' },
    powershell: { truncate: 'tail' },
  }
  for (const [name, expected] of Object.entries(flagMap)) {
    const t = ALL_TOOLS.find((x) => x.name === name)
    assert(
      t !== undefined && t.concurrent === expected.concurrent && t.truncate === expected.truncate,
      `${name} → concurrent=${String(expected.concurrent)} truncate=${expected.truncate}`
    )
  }

  // 13. 管道集成冒烟（Layer 2 executeToolBatch 走真实工具）
  console.log('\n[13] pipeline 集成冒烟')
  const batchRes = await executeToolBatch(
    [
      { id: 'v1', name: 'read_file', args: { path: 'package.json' } },
      { id: 'v2', name: 'glob', args: { pattern: 'registry.ts', path: 'backend/tools' } },
    ],
    { messages: [] },
    { tools: ALL_TOOLS },
    new AbortController().signal
  )
  assert(batchRes.results.length === 2, '批结果按原顺序 2 条')
  assert(batchRes.results[0].toolCallId === 'v1' && !batchRes.results[0].isError, 'read_file 并行成功')
  assert(
    batchRes.results[1].toolCallId === 'v2' && batchRes.results[1].result.includes('registry.ts'),
    'glob 并行成功且结果完整'
  )

  // 清理测试文件
  await executeToolCall({ name: 'write_file', args: { path: '_verify_test.txt', content: '' } })

  console.log(`\n=== 验证结果:${pass} 通过,${fail} 失败 ===`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('验证脚本异常:', e)
  process.exit(1)
})
