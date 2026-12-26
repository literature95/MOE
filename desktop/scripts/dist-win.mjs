#!/usr/bin/env node
// Windows x64 打包入口：设置 electron-builder 二进制镜像（NSIS 工具链走 npmmirror，
// 避免 GitHub 直连失败），跨平台生效，不依赖 shell 特定的环境变量语法。
// 同时负责本地开发签名：未提供 CSC_LINK（正式证书）时自动生成/使用自签名代码签名证书，
// 供 electron-sign.cjs 钩子签名 app 可执行文件和安装包。
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

process.env.ELECTRON_BUILDER_BINARIES_MIRROR =
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||
  'https://npmmirror.com/mirrors/electron-builder-binaries/'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 本地构建缓存 / 本地 Electron 运行时：存在时自动复用，避免 GitHub 下载与
// 系统临时目录权限受限（尤其是受限沙箱环境下的子进程写入/删除）。
const localCache = path.join(root, '.eb-cache')
if (!process.env.ELECTRON_BUILDER_CACHE && fs.existsSync(localCache)) {
  process.env.ELECTRON_BUILDER_CACHE = localCache
}
const localTmp = path.join(localCache, 'tmp')
if (fs.existsSync(localTmp)) {
  process.env.TEMP = localTmp
  process.env.TMP = localTmp
}
const localElectronDist = path.join(root, 'node_modules', 'electron', 'dist')
if (!process.env.MOE_ELECTRON_DIST && fs.existsSync(path.join(localElectronDist, 'electron.exe'))) {
  process.env.MOE_ELECTRON_DIST = localElectronDist
}

// 清理历史打包归档目录 dist-package-old-*（旧包被占用时手工归档留下的副本），避免持续堆积
try {
  for (const name of fs.readdirSync(root)) {
    if (!/^dist-package-old-/.test(name)) continue
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true })
    } catch {
      /* 仍被占用则跳过，下次打包再清 */
    }
  }
} catch {
  /* 忽略清理失败 */
}

function ensureSigningCert() {
  if (process.env.CSC_LINK || process.env.WIN_CSC_LINK) {
    console.log('[dist-win] using CSC_LINK (external code-signing certificate)')
    return
  }
  if (process.env.MOE_SKIP_DEV_SIGN === '1' || process.env.MOE_SKIP_SIGN === '1') {
    process.env.MOE_SKIP_SIGN = '1'
    console.log('[dist-win] dev signing skipped -> building unsigned')
    return
  }
  if (process.platform !== 'win32') return

  const certDir = path.join(os.homedir(), '.moe', 'certs')
  fs.mkdirSync(certDir, { recursive: true })
  const pfx = path.join(certDir, 'moe-dev-signing.pfx')
  const cer = path.join(certDir, 'moe-dev-signing.cer')
  const passFile = path.join(certDir, 'moe-dev-signing.pass')
  let password = ''
  try {
    password = fs.readFileSync(passFile, 'utf8').trim()
  } catch {
    password = ''
  }
  if (!password) {
    password = crypto.randomBytes(18).toString('base64url')
    fs.writeFileSync(passFile, password, { encoding: 'utf8', mode: 0o600 })
  }
  const script = path.join(root, 'scripts', 'dev-cert.ps1')
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-PfxPath',
      pfx,
      '-CerPath',
      cer,
      '-Password',
      password,
      '-Trust',
    ],
    { encoding: 'utf8' }
  )
  const output = `${r.stdout || ''}${r.stderr || ''}`
  if (r.status !== 0) {
    console.warn('[dist-win] failed to prepare local dev signing cert; continuing unsigned')
    console.warn(output)
    return
  }
  const m = output.match(/certificate thumbprint:\s*([0-9A-Fa-f]+)/)
  if (!m) {
    console.warn('[dist-win] cert thumbprint not found in output; continuing unsigned')
    console.warn(output)
    return
  }
  process.env.MOE_DEV_SIGN_THUMBPRINT = m[1]
  console.log(`[dist-win] local dev signing cert thumbprint: ${m[1]}`)
}

function verifySignatures() {
  if (process.env.MOE_SKIP_SIGN === '1') return
  const outDir = process.env.MOE_OUT_DIR || path.join(root, 'dist-package')
  const files = [
    path.join(outDir, 'win-unpacked', 'MoE.exe'),
    path.join(outDir, 'win-unpacked', 'MoE-Core.exe'),
  ]
  try {
    const entries = fs.readdirSync(outDir)
    const installer = entries
      .filter((f) => /^MoE-Setup-.*\.exe$/.test(f))
      .map((f) => path.join(outDir, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
    if (installer) files.push(installer)
  } catch {
    /* 忽略 */
  }
  const existing = files.filter((f) => fs.existsSync(f))
  if (!existing.length) return
  const script = existing
    .map((f) => `Get-AuthenticodeSignature -FilePath '${f.replace(/'/g, "''")}'`)
    .join('\n')
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `$r = @(\n${script}\n); $r | ForEach-Object { Write-Output ("{0}: {1}" -f $_.Path, $_.Status) }`,
    ],
    { encoding: 'utf8' }
  )
  console.log('[dist-win] signature check:')
  console.log((r.stdout || '').trim())
  if (r.stderr) console.warn((r.stderr || '').trim())
}

ensureSigningCert()

const cli = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
const outDir = process.env.MOE_OUT_DIR
const args = ['--win', '--x64', '--publish', 'never']
if (outDir) args.push(`--config.directories.output=${outDir}`)
if (process.env.MOE_ELECTRON_DIST) args.push(`--config.electronDist=${process.env.MOE_ELECTRON_DIST}`)
const result = spawnSync(process.execPath, [cli, ...args], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})
if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1)
verifySignatures()
