#!/usr/bin/env node
// Windows x64 打包入口：设置 electron-builder 二进制镜像（NSIS 工具链走 npmmirror，
// 避免 GitHub 直连失败），跨平台生效，不依赖 shell 特定的环境变量语法。
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

process.env.ELECTRON_BUILDER_BINARIES_MIRROR =
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||
  'https://npmmirror.com/mirrors/electron-builder-binaries/'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
const result = spawnSync(process.execPath, [cli, '--win', '--x64'], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})
process.exit(result.status ?? 1)
