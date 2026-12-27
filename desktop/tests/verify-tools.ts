// 工具适配验证:确认 registry 汇编的 9 个工具全部可加载、可调用
// 直接运行编译产物 dist/tests/verify-tools.js
import path from 'path'
import fs from 'fs'
import os from 'os'
import {
  setWorkspace,
  ALL_TOOLS,
  getAllTools,
  registerTool,
  getReadonlyTools,
  getPlanSafeTools,
  executeToolCall,
  getToolDescriptions,
} from '../backend/tools/registry'
import { executeToolBatch, finalizeExecutedToolCall } from '../backend/tools/pipeline'
import { isReadOnlyCommand } from '../backend/tools/bash'
import { TaskStore, createTaskTools } from '../backend/tools/tasks'
import {
  CronStore,
  createCronTools,
  cronMatches,
  scanDueJobs,
  setCronExecutor,
} from '../backend/tools/cron'
import { askUserTool } from '../backend/tools/ask-user'
import { agentGetStatusTool, agentCancelTool } from '../backend/tools/agent-tool'
import { McpClient } from '../backend/tools/mcp-client'
import {
  registerExternalServer,
  resetMcpForTest,
  isMcpTool,
  parseMcpToolName,
  getMcpServerNames,
  waitForMcpTools,
} from '../backend/tools/mcp'
import type { ToolDef } from '../backend/types'

// dist/tests/verify-tools.js 的 __dirname 是 dist/tests，向上 2 级到 desktop 项目根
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

/**
 * 删除文件/目录：Windows 中文路径下 fs.rmSync 会静默失败（已知 Node 行为），
 * 改用 unlinkSync/rmdirSync 递归兜底，保证清理真正生效。
 */
function cleanPath(target: string): void {
  if (!fs.existsSync(target)) return
  let stat: fs.Stats
  try {
    stat = fs.statSync(target)
  } catch {
    return
  }
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      cleanPath(path.join(target, entry))
    }
    try {
      fs.rmdirSync(target)
    } catch {
      /* ignore */
    }
  } else {
    try {
      fs.unlinkSync(target)
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  console.log('=== 工具适配验证 ===\n')

  // 0. 工作区设置(指向项目根,dist/backend 向上 2 级)——须在描述/调用之前
  console.log('[0] setWorkspace 设置工作区')
  setWorkspace(PROJECT_ROOT)
  console.log(`    workspace = ${PROJECT_ROOT}`)
  // 预清理：移除上次运行（可能崩溃中断）残留的验证夹具，保持项目根干净
  for (const f of ['_verify_test.txt', '_verify_l1.txt', '_verify_px.png', '_verify_nb.ipynb']) {
    cleanPath(path.join(PROJECT_ROOT, f))
  }
  cleanPath(path.join(PROJECT_ROOT, '.verify'))

  // 1. 注册表完整性
  console.log('[1] registry 工具注册表')
  const names = ALL_TOOLS.map((t) => t.name)
  console.log(`    注册工具(${names.length}): ${names.join(', ')}`)
  assert(names.length === 56, `应注册 56 个工具(实际 ${names.length})`)
  for (const expected of [
    'grep',
    'glob',
    'read_file',
    'write_file',
    'edit_file',
    'web_fetch',
    'web_search',
    'open_browser',
    'bash',
    'powershell',
    'browser_list',
    'browser_click',
    'browser_input',
    'browser_scroll',
    'browser_exec',
    'git_status',
    'git_diff',
    'git_log',
    'git_commit',
    'notebook_edit',
    'screenshot',
    'task_create',
    'task_get',
    'task_list',
    'task_update',
    'task_stop',
    'cron_create',
    'cron_list',
    'cron_delete',
    'ask_user',
    'agent_get_status',
    'agent_cancel',
    'mcp_list_resources',
    'mcp_read_resource',
    'remember',
    'forget',
    'memories',
    'mission_create',
    'mission_update',
    'mission_spawn',
    'mission_report',
    'mission_ask',
    'mission_answer',
    'mission_gate',
    'resource_request',
    'skill_manage',
    'skill_install',
    'mcp_install',
    'expert_forge',
    'ocr_status',
    'ocr_image',
    'ocr_kie',
    'ocr_vqa',
    'project_remember',
    'project_recall',
    'project_truth',
  ]) {
    assert(names.includes(expected), `包含 ${expected}`)
  }

  // 2. 描述生成
  console.log('\n[2] getToolDescriptions 生成工具描述')
  const desc = getToolDescriptions()
  const descLines = desc.split('\n').filter(Boolean)
  // T1.6：技能目录技能会注册 skill_<name> 工具并入描述（数量随目录动态）
  const skillCount = getAllTools().filter((t) => t.category === 'skill').length
  console.log(`    生成 ${descLines.length} 行描述（其中技能工具 ${skillCount} 行）`)
  assert(
    descLines.length === 56 + skillCount,
    `描述应为 56+技能行(实际 ${descLines.length}, 技能 ${skillCount})`
  )
  assert(desc.includes('`grep`'), '描述含 grep')
  assert(desc.includes('`open_browser`'), '描述含 open_browser（内置浏览器面板）')
  assert(desc.includes('`git_commit`'), '描述含 git_commit')
  assert(desc.includes('`ask_user`'), '描述含 ask_user')
  assert(desc.includes('`mcp_read_resource`'), '描述含 mcp_read_resource')
  assert(desc.includes('`remember`'), '描述含 remember（T2.1 记忆库）')

  // 4. 文件工具调用:read_file
  console.log('\n[4] 文件工具 read_file')
  const [readResult, readOk] = await executeToolCall({
    name: 'read_file',
    args: { path: 'package.json' },
  })
  assert(readOk, 'read_file 调用成功')
  assert(readResult.includes('"moe"'), 'read_file 返回 package.json 内容')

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
  assert(
    globFiles.some((f: string) => f.includes('registry')),
    'glob 结果含 registry'
  )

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

  // 10. web_search 工具(网络,可能超时/离线,调用链可达即可)
  console.log('\n[10] web_search 工具(网络调用)')
  const [wsResult, wsOk] = await executeToolCall({
    name: 'web_search',
    args: { query: 'MOE agent', count: 2 },
  })
  if (wsOk) {
    console.log(`    web_search 结果前 300 字符: ${wsResult.slice(0, 300)}`)
  } else {
    console.log(`    (网络不可用或搜索服务不可达,调用链正常: ${wsResult.slice(0, 200)})`)
  }

  // 10.5 open_browser 工具（纯本地 URL 校验，不发网络请求）
  console.log('\n[10.5] open_browser 工具(内置浏览器面板)')
  {
    const [okRes, okFlag] = await executeToolCall({
      name: 'open_browser',
      args: { url: 'https://www.baidu.com' },
    })
    assert(okFlag && okRes.includes('https://www.baidu.com'), 'open_browser 正常 URL 返回确认')
    const [badRes, badFlag] = await executeToolCall({
      name: 'open_browser',
      args: { url: 'baidu.com' },
    })
    assert(!badFlag && badRes.includes('http(s)'), 'open_browser 非完整 URL 被拒绝')
    const [missRes, missFlag] = await executeToolCall({ name: 'open_browser', args: {} })
    assert(!missFlag, 'open_browser 缺 url 被拒绝')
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
  assert(
    batchRes.results[0].toolCallId === 'v1' && !batchRes.results[0].isError,
    'read_file 并行成功'
  )
  assert(
    batchRes.results[1].toolCallId === 'v2' && batchRes.results[1].result.includes('registry.ts'),
    'glob 并行成功且结果完整'
  )

  // 清理测试文件
  await executeToolCall({ name: 'write_file', args: { path: '_verify_test.txt', content: '' } })

  // 14. 阶段 0：注册表元数据一致性 + 门控 + 大输出落盘
  console.log('\n[14] 注册表元数据一致性（阶段 0）')
  for (const t of ALL_TOOLS) {
    assert(typeof t.name === 'string' && t.name.length > 0, `${t.name}: name 有效`)
    assert(
      typeof t.description === 'string' && t.description.length > 0,
      `${t.name}: description 有效`
    )
    assert(typeof t.parameters === 'object' && t.parameters !== null, `${t.name}: parameters 有效`)
    assert(typeof t.invoke === 'function', `${t.name}: invoke 可调用`)
  }
  const probe: ToolDef = {
    name: '_probe_meta',
    description: 'probe',
    parameters: {},
    invoke: () => 'probe-ok',
  }
  registerTool(probe)
  assert(
    getAllTools().some((t) => t.name === '_probe_meta'),
    'registerTool 动态注册后 getAllTools 可见'
  )
  const gated: ToolDef = {
    name: '_probe_gated',
    description: 'g',
    parameters: {},
    invoke: () => 'x',
    isEnabled: () => false,
  }
  registerTool(gated)
  assert(!getAllTools().some((t) => t.name === '_probe_gated'), 'isEnabled=false 被门控剔除')
  const wsTool: ToolDef = {
    name: '_probe_ws',
    description: 'w',
    parameters: {},
    invoke: () => 'x',
    needsWorkspace: true,
  }
  registerTool(wsTool)
  assert(
    !getAllTools('').some((t) => t.name === '_probe_ws'),
    '无工作区时 needsWorkspace 工具隐藏（显式空串=无工作区）'
  )
  assert(
    getAllTools(PROJECT_ROOT).some((t) => t.name === '_probe_ws'),
    '有工作区时 needsWorkspace 工具可见'
  )
  assert(
    getReadonlyTools() instanceof Set && getPlanSafeTools() instanceof Set,
    '元数据派生函数返回 Set'
  )
  const bigTool: ToolDef = {
    name: '_probe_big',
    description: 'big',
    parameters: {},
    invoke: () => 'x'.repeat(5000),
    maxResultSizeChars: 1000,
  }
  const bigExec = await finalizeExecutedToolCall(
    { kind: 'executed', result: 'x'.repeat(5000), isError: false, terminate: false },
    { id: 'p1', name: '_probe_big', args: {} },
    { messages: [] },
    { tools: [bigTool] },
    bigTool,
    new AbortController().signal
  )
  assert(
    bigExec.result.includes('<persisted-output>'),
    'maxResultSizeChars 超限结果落盘为预览+路径'
  )

  // 15. 阶段 1：工具升级行为（分片/多模态/diff/mtime/replace_all/grep 上下文/只读判定/prompt 校验）
  console.log('\n[15] 阶段 1 工具升级行为')
  const l1Path = path.join(PROJECT_ROOT, '_verify_l1.txt')
  await executeToolCall({
    name: 'write_file',
    args: {
      path: '_verify_l1.txt',
      content: Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\n'),
    },
  })
  const [sliceRes, sliceOk] = await executeToolCall({
    name: 'read_file',
    args: { path: '_verify_l1.txt', offset: 5, limit: 3 },
  })
  assert(
    sliceOk &&
      sliceRes.includes('line5') &&
      sliceRes.includes('line7') &&
      !sliceRes.includes('line8'),
    'read_file offset/limit 分片'
  )
  const [diffRes, diffOk] = await executeToolCall({
    name: 'write_file',
    args: { path: '_verify_l1.txt', content: 'aaa\nbbb' },
  })
  assert(diffOk && diffRes.includes('[diff]'), 'write_file 输出侧 diff')
  const [editRes, editOkL1] = await executeToolCall({
    name: 'edit_file',
    args: { path: '_verify_l1.txt', old: 'aaa', new: 'AAA' },
  })
  assert(
    editOkL1 && editRes.includes('[diff]') && fs.readFileSync(l1Path, 'utf-8').includes('AAA'),
    'edit_file 先读后改 + diff 输出'
  )
  await executeToolCall({ name: 'read_file', args: { path: '_verify_l1.txt' } })
  const [repRes, repOk] = await executeToolCall({
    name: 'edit_file',
    args: { path: '_verify_l1.txt', old: 'b', new: 'B', replace_all: true },
  })
  assert(repOk && fs.readFileSync(l1Path, 'utf-8') === 'AAA\nBBB', 'edit_file replace_all 全量替换')
  fs.writeFileSync(l1Path, 'tampered', 'utf-8')
  const [staleRes, staleOk] = await executeToolCall({
    name: 'edit_file',
    args: { path: '_verify_l1.txt', old: 'tampered', new: 'x' },
  })
  assert(
    !staleOk && (staleRes.includes('changed since read') || staleRes.includes('File not read')),
    'mtime 陈旧编辑被拒绝'
  )
  // 多模态：1x1 PNG → data URL；ipynb → markdown
  const pngPath = path.join(PROJECT_ROOT, '_verify_px.png')
  fs.writeFileSync(
    pngPath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  )
  const [imgRes, imgOk] = await executeToolCall({
    name: 'read_file',
    args: { path: '_verify_px.png' },
  })
  assert(imgOk && imgRes.includes('data:image/png;base64'), '图片 → base64 data URL')
  const nbPath = path.join(PROJECT_ROOT, '_verify_nb.ipynb')
  fs.writeFileSync(
    nbPath,
    JSON.stringify({
      cells: [
        { cell_type: 'markdown', source: ['# Title'] },
        { cell_type: 'code', source: ['print(1)'] },
      ],
    })
  )
  const [nbRes, nbOk] = await executeToolCall({
    name: 'read_file',
    args: { path: '_verify_nb.ipynb' },
  })
  assert(nbOk && nbRes.includes('```python') && nbRes.includes('# Title'), 'ipynb → markdown cells')
  // grep 上下文（本机可能无 rg，JS 兜底同样支持）
  const [ctxRes2, ctxOk2] = await executeToolCall({
    name: 'grep',
    args: { pattern: 'name.*bashTool', output_mode: 'content', '-C': 0, glob: '*.ts' },
  })
  assert(ctxOk2 && ctxRes2.length > 0, 'grep content 模式 + glob 过滤')
  // bash 只读判定
  assert(isReadOnlyCommand('git status'), 'git status 判定只读')
  assert(isReadOnlyCommand('ls -la'), 'ls 判定只读')
  assert(!isReadOnlyCommand('cat x > y'), '重定向不判定只读')
  assert(!isReadOnlyCommand('rm -rf /'), 'rm 判定非只读')
  assert(!isReadOnlyCommand('git commit -m x'), 'git commit 判定非只读')
  // web_fetch prompt 必填（校验在发起网络请求之前）
  const [fetchRes, fetchOk] = await executeToolCall({
    name: 'web_fetch',
    args: { url: 'https://example.com' },
  })
  assert(!fetchOk && fetchRes.includes('prompt is required'), 'web_fetch 缺 prompt 被拒绝')
  // 清理
  cleanPath(l1Path)
  cleanPath(pngPath)
  cleanPath(nbPath)
  const [cleanRes, cleanOk] = await executeToolCall({
    name: 'write_file',
    args: { path: '_verify_test.txt', content: '' },
  })
  assert(cleanOk && !cleanRes.includes('Error'), '清理文件恢复')

  // 16. 阶段 2：git / notebook_edit / screenshot
  console.log('\n[16] 阶段 2 新增工具')
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-git-'))
  setWorkspace(gitDir)
  const gitInit = await executeToolCall({ name: 'bash', args: { command: 'git init -q' } })
  assert(gitInit[1], 'git init 可执行')
  await executeToolCall({
    name: 'bash',
    args: { command: 'git config user.email t@t.co && git config user.name t' },
  })
  const [st, stOk] = await executeToolCall({ name: 'git_status', args: {} })
  assert(stOk && st.includes('No commits yet'), 'git_status 只读输出（未提交状态）')
  await executeToolCall({ name: 'write_file', args: { path: 'a.txt', content: 'hello\ngit\n' } })
  const [stU, stUOk] = await executeToolCall({ name: 'git_status', args: {} })
  assert(stUOk && stU.includes('a.txt'), 'git_status 显示未跟踪文件')
  const [lg, lgOk] = await executeToolCall({ name: 'git_log', args: { limit: 50 } })
  assert(lgOk, 'git_log 调用成功')
  await executeToolCall({ name: 'bash', args: { command: 'git add a.txt' } })
  const [diff0, diff0Ok] = await executeToolCall({ name: 'git_diff', args: { staged: true } })
  assert(diff0Ok && diff0.includes('hello'), 'git_diff --cached 显示暂存变更')
  const [cm, cmOk] = await executeToolCall({
    name: 'git_commit',
    args: { message: 'first', paths: ['a.txt'] },
  })
  assert(cmOk && cm.includes('first'), 'git_commit 暂存指定路径并提交')
  const [st2, st2Ok] = await executeToolCall({ name: 'git_status', args: {} })
  assert(st2Ok && !st2.includes('No commits yet') && !st2.includes('??'), 'git_status 提交后干净')
  const [lg2, lg2Ok] = await executeToolCall({ name: 'git_log', args: {} })
  assert(lg2Ok && lg2.includes('first'), 'git_log 显示提交')
  // notebook_edit：replace/insert/delete
  const nbTmp = path.join(gitDir, 'nb.ipynb')
  fs.writeFileSync(
    nbTmp,
    JSON.stringify({ cells: [{ id: 'a1', cell_type: 'markdown', source: ['# hi'] }] })
  )
  const [nb1, nb1Ok] = await executeToolCall({
    name: 'notebook_edit',
    args: {
      notebook_path: 'nb.ipynb',
      cell_id: 'a1',
      edit_mode: 'replace',
      new_source: '# hello\nworld',
    },
  })
  assert(
    nb1Ok &&
      JSON.parse(fs.readFileSync(nbTmp, 'utf-8')).cells[0].source.join('\n') === '# hello\nworld',
    'notebook_edit replace'
  )
  const [nb2, nb2Ok] = await executeToolCall({
    name: 'notebook_edit',
    args: {
      notebook_path: 'nb.ipynb',
      cell_id: 'a1',
      edit_mode: 'insert',
      new_source: 'print(1)',
      cell_type: 'code',
    },
  })
  assert(
    nb2Ok && JSON.parse(fs.readFileSync(nbTmp, 'utf-8')).cells.length === 2,
    'notebook_edit insert'
  )
  const [nb3, nb3Ok] = await executeToolCall({
    name: 'notebook_edit',
    args: { notebook_path: 'nb.ipynb', cell_id: 2, edit_mode: 'delete' },
  })
  assert(!nb3Ok && nb3.includes('refusing'), 'code cell 删除被拒绝')
  const [nb4, nb4Ok] = await executeToolCall({
    name: 'notebook_edit',
    args: { notebook_path: 'nb.ipynb', cell_id: 'a1', edit_mode: 'delete' },
  })
  assert(
    nb4Ok && JSON.parse(fs.readFileSync(nbTmp, 'utf-8')).cells.length === 1,
    'notebook_edit delete（markdown，按 id）'
  )
  // screenshot：调用链可达（无显示器会话时允许软失败）
  const [shot, shotOk] = await executeToolCall({ name: 'screenshot', args: {} })
  if (shotOk) assert(shot.includes('data:image/png;base64'), 'screenshot 返回 PNG data URL')
  else
    assert(
      shot.includes('Error') || shot.includes('failed'),
      `screenshot 错误可读（${shot.slice(0, 60)}）`
    )
  // 还原工作区
  setWorkspace(PROJECT_ROOT)
  cleanPath(gitDir)

  // 17. 阶段 3：任务 / cron / ask_user / agent 状态
  console.log('\n[17] 阶段 3 工作流工具')
  const taskStore = new TaskStore(path.join(PROJECT_ROOT, '.verify', 'tasks.json'))
  const cronStore = new CronStore(path.join(PROJECT_ROOT, '.verify', 'cron.json'))
  const taskTools = createTaskTools(taskStore)
  const cronTools = createCronTools(cronStore)
  const call = async (t: ToolDef, args: Record<string, unknown>): Promise<[string, boolean]> => {
    try {
      return [String(await t.invoke(args)), true]
    } catch (e) {
      return [`Error: ${(e as Error).message}`, false]
    }
  }
  // 任务全链路
  const [c1, c1Ok] = await call(taskTools[0], {
    subject: 'verify task',
    description: 'd',
    metadata: { k: 1 },
  })
  assert(c1Ok && c1.includes('id='), 'task_create')
  const taskId = c1.match(/id=([0-9a-f]+)/)![1]
  const [g1, g1Ok] = await call(taskTools[1], { task_id: taskId })
  assert(g1Ok && g1.includes('verify task'), 'task_get')
  const [l1, l1Ok] = await call(taskTools[2], {})
  assert(l1Ok && l1.includes(taskId), 'task_list')
  const [u1, u1Ok] = await call(taskTools[3], {
    task_id: taskId,
    status: 'in_progress',
    owner: 'moe',
  })
  assert(u1Ok && taskStore.get(taskId)?.status === 'in_progress', 'task_update 状态')
  const [s1, s1Ok] = await call(taskTools[4], { task_id: taskId })
  assert(s1Ok && taskStore.get(taskId)?.status === 'cancelled', 'task_stop → cancelled')
  // cron 解析 + 工具
  assert(cronMatches('*/5 * * * *', new Date(2026, 0, 1, 10, 5, 0)) === true, 'cron */5 匹配')
  assert(cronMatches('0 9 * * 1', new Date(2026, 0, 5, 9, 0, 0)) === true, 'cron 周一 9 点匹配')
  assert(cronMatches('0 9 * * 1', new Date(2026, 0, 5, 10, 0, 0)) === false, 'cron 10 点不匹配')
  const [cc1, cc1Ok] = await call(cronTools[0], { cron: '@once', prompt: 'run once' })
  assert(cc1Ok && cc1.includes('id='), 'cron_create')
  const cronId = cc1.match(/id=(cron-[0-9a-f]+)/)![1]
  const [cl1, cl1Ok] = await call(cronTools[1], {})
  assert(cl1Ok && cl1.includes(cronId), 'cron_list')
  const executed: string[] = []
  setCronExecutor((job) => executed.push(job.prompt))
  const due1 = scanDueJobs()
  assert(
    due1.length === 1 && due1[0].id === cronId && executed.length === 1,
    'cron @once 首次扫描触发'
  )
  const due2 = scanDueJobs()
  assert(due2.length === 0 && executed.length === 1, 'cron @once 不重复触发')
  setCronExecutor(null)
  const [cd1, cd1Ok] = await call(cronTools[2], { job_id: cronId })
  assert(cd1Ok && cronStore.get(cronId) === undefined, 'cron_delete')
  // ask_user：非法参数快速拒绝（不触发网络/弹窗）
  const [au1, au1Ok] = await call(askUserTool, { questions: [] })
  assert(!au1Ok && au1.includes('questions must be 1-4'), 'ask_user 空问题被拒绝')
  const [au2, au2Ok] = await call(askUserTool, { questions: [{ question: '' }] })
  assert(!au2Ok && au2.includes('question'), 'ask_user 空 question 被拒绝')
  // agent 状态工具
  const [ags1, ags1Ok] = await call(agentGetStatusTool, { agent_id: 'nope' })
  assert(ags1Ok && ags1.includes('not found'), 'agent_get_status 未知名')
  const [ac1, ac1Ok] = await call(agentCancelTool, { agent_id: 'nope' })
  assert(ac1Ok && ac1.includes('not found'), 'agent_cancel 未知名')
  // 清理验证文件
  cleanPath(path.join(PROJECT_ROOT, '.verify'))
  await executeToolCall({ name: 'write_file', args: { path: '_verify_test.txt', content: '' } })

  // 18. 阶段 4：MCP 端到端（mock server）
  console.log('\n[18] 阶段 4 MCP')
  const MOCK_SERVER = path.resolve(__dirname, '../../backend/scripts/mock-mcp-server.js')
  const mc = new McpClient('mock', { command: process.execPath, args: [MOCK_SERVER] })
  await mc.start()
  const tools = await mc.listTools()
  assert(
    tools.length === 2 && tools[0].name === 'echo' && tools[1].name === 'add',
    'MCP tools/list'
  )
  registerExternalServer('mock', mc)
  await waitForMcpTools('mock', 2)
  // 动态注册生效
  const mcpNames = getAllTools()
    .filter((t) => isMcpTool(t.name))
    .map((t) => t.name)
  assert(
    mcpNames.includes('mcp-mock-echo') && mcpNames.includes('mcp-mock-add'),
    `动态注册 mcp 工具(${mcpNames.join(',')})`
  )
  const [e1, e1Ok] = await executeToolCall({ name: 'mcp-mock-echo', args: { text: 'hi' } })
  assert(e1Ok && e1.includes('echo:hi'), 'mcp-mock-echo 调用')
  const [a1, a1Ok] = await executeToolCall({ name: 'mcp-mock-add', args: { a: 2, b: 3 } })
  assert(a1Ok && a1.includes('sum:5'), 'mcp-mock-add 调用')
  const [lr1, lr1Ok] = await executeToolCall({ name: 'mcp_list_resources', args: {} })
  assert(lr1Ok && lr1.includes('memory://greeting'), 'mcp_list_resources')
  const [rr1, rr1Ok] = await executeToolCall({
    name: 'mcp_read_resource',
    args: { server: 'mock', uri: 'memory://greeting' },
  })
  assert(rr1Ok && rr1.includes('hello from mock mcp'), 'mcp_read_resource')
  const [rr2, rr2Ok] = await executeToolCall({
    name: 'mcp_read_resource',
    args: { server: 'mock', uri: 'missing://x' },
  })
  assert(!rr2Ok && rr2.includes('no resource'), 'mcp_read_resource 错误透传')
  const [nm, nmOk] = await executeToolCall({
    name: 'mcp_list_resources',
    args: { server: 'ghost' },
  })
  assert(nmOk && nm.includes('未连接'), 'mcp_list_resources 未知服务器')
  const parsed = parseMcpToolName('mcp-mock-echo')
  assert(parsed !== null && parsed.server === 'mock' && parsed.tool === 'echo', 'parseMcpToolName')
  assert(parseMcpToolName('bash') === null, 'parseMcpToolName 非 mcp 拒绝')
  resetMcpForTest()
  assert(
    getMcpServerNames().length === 0 && !getAllTools().some((t) => t.name === 'mcp-mock-echo'),
    'resetMcpForTest 清理'
  )

  // 终态清理：删除所有验证夹具，确保项目根不残留测试产物
  for (const f of ['_verify_test.txt', '_verify_l1.txt', '_verify_px.png', '_verify_nb.ipynb']) {
    cleanPath(path.join(PROJECT_ROOT, f))
  }
  cleanPath(path.join(PROJECT_ROOT, '.verify'))
  console.log(`\n=== 验证结果:${pass} 通过,${fail} 失败 ===`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('验证脚本异常:', e)
  process.exit(1)
})
