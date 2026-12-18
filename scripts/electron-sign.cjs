// electron-builder 自定义 Windows 签名钩子。
// - 本地开发：使用当前用户 Cert:\CurrentUser\My 中的自签名代码签名证书（由 dev-cert.ps1 生成/信任），
//   通过 PowerShell Set-AuthenticodeSignature 签名（本机 signtool 在部分环境不可用）。
// - 正式分发：提供 CSC_LINK/CSC_KEY_PASSWORD 时回退到 electron-builder 默认的 signtool 流程。
// - MOE_SKIP_SIGN=1：完全跳过签名。
const { spawnSync } = require('child_process')
const path = require('path')

function escapePs(value) {
  return String(value).replace(/'/g, "''")
}

function signWithPowerShell(file, thumbprint) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$cert = Get-ChildItem Cert:\\CurrentUser\\My -CodeSigningCert | Where-Object { $_.Thumbprint -eq '${escapePs(
      thumbprint
    )}' } | Select-Object -First 1`,
    "if (-not $cert) { Write-Error 'dev code-signing certificate not found'; exit 2 }",
    `$r = Set-AuthenticodeSignature -FilePath '${escapePs(
      file
    )}' -Certificate $cert -TimestampServer 'http://timestamp.digicert.com'`,
    'Write-Output ("signature status: " + $r.Status)',
    "if ($r.Status -ne 'Valid') { if ($r.StatusMessage) { Write-Output $r.StatusMessage }; exit 3 }",
  ].join('\n')
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { stdio: 'inherit' }
  )
  if (r.status !== 0) {
    throw new Error(`PowerShell code signing failed for ${file} (exit ${r.status})`)
  }
}

module.exports = async function sign(configuration) {
  if (process.env.MOE_SKIP_SIGN === '1') {
    console.log('[electron-sign] MOE_SKIP_SIGN=1, skipping', configuration.path)
    return
  }
  const file = configuration.path
  if (process.env.MOE_DEV_SIGN_THUMBPRINT) {
    console.log(`[electron-sign] signing with local dev cert: ${file}`)
    signWithPowerShell(file, process.env.MOE_DEV_SIGN_THUMBPRINT)
    return
  }
  // 正式证书路径：沿用 electron-builder 的 signtool 参数与工具链
  const { getSignVendorPath } = require('app-builder-lib/out/codeSign/windowsSignToolManager')
  const vendor = await getSignVendorPath()
  const signtool =
    process.env.SIGNTOOL_PATH || path.join(vendor, 'windows-10', process.arch, 'signtool.exe')
  const args = configuration.computeSignToolArgs(true)
  console.log(`[electron-sign] signing with signtool: ${file}`)
  const r = spawnSync(signtool, args, { stdio: 'inherit', env: process.env })
  if (r.status !== 0) {
    throw new Error(`signtool failed for ${file} (exit ${r.status})`)
  }
}
