#!/usr/bin/env node
// 停止后台常驻 daemon（读取 ~/.moe-agent/server.json 中的 pid 并结束进程、清理状态文件）
// 用法：npm run service:stop   （MOE_SERVICE_STATE_PATH 可覆盖状态文件路径）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

const statePath =
  process.env.MOE_SERVICE_STATE_PATH || path.join(os.homedir(), '.moe-agent', 'server.json')

if (!fs.existsSync(statePath)) {
  console.log('没有找到后台服务状态文件，服务可能未在运行：', statePath)
  process.exit(0)
}

let state = null
try {
  state = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
} catch (_e) {
  console.log('状态文件损坏，已删除：', statePath)
  fs.unlinkSync(statePath)
  process.exit(0)
}

const pid = Number(state?.pid)
let alive = false
if (Number.isInteger(pid) && pid > 0) {
  try {
    process.kill(pid, 0)
    alive = true
  } catch (e) {
    alive = e.code === 'EPERM'
  }
}

if (alive) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGTERM')
    }
    console.log(`已停止后台服务 pid=${pid}（${state.mode}${state.port ? ` :${state.port}` : ''}）`)
  } catch (e) {
    console.error('停止失败：', e.message || e)
    process.exit(1)
  }
} else {
  console.log(`后台服务进程已不存在（pid=${pid}），仅清理状态文件`)
}

try {
  fs.unlinkSync(statePath)
} catch (_e) {
  /* 忽略 */
}
