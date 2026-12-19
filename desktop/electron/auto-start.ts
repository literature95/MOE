// 开机自启：登录系统后以 --hidden 模式拉起 MOE（确保后台 daemon 常驻，不弹窗口）
// Windows → HKCU\...\Run 注册表项；macOS → ~/Library/LaunchAgents plist；Linux → ~/.config/autostart
import { app } from 'electron'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

export interface AutoStartResult {
  ok: boolean
  enabled: boolean
  supported: boolean
  detail?: string
  error?: string
}

const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const WIN_VALUE_NAME = 'MOE Agent Service'
const MAC_LABEL = 'com.moe.agent.service'
const LINUX_DESKTOP_NAME = 'moe-agent.desktop'

/** 启动命令：优先打包目录里的包装器 MOE.exe（负责环境隔离与沙箱回退），否则用当前可执行文件 */
function launchCommand(): { command: string; args: string[] } {
  if (app.isPackaged) {
    const dir = path.dirname(process.execPath)
    const launcher = path.join(dir, 'MOE.exe')
    if (process.platform === 'win32' && fs.existsSync(launcher)) {
      return { command: launcher, args: ['--hidden'] }
    }
    return { command: process.execPath, args: ['--hidden'] }
  }
  return { command: process.execPath, args: [app.getAppPath(), '--hidden'] }
}

function quoteWinArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
}

function winCommandLine(): string {
  const { command, args } = launchCommand()
  return [command, ...args].map(quoteWinArg).join(' ')
}

function macPlistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`)
}

function linuxDesktopPath(): string {
  return path.join(os.homedir(), '.config', 'autostart', LINUX_DESKTOP_NAME)
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function macPlistContent(): string {
  const { command, args } = launchCommand()
  const progArgs = [command, ...args].map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${progArgs}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`
}

function linuxDesktopContent(): string {
  const { command, args } = launchCommand()
  const exec = [command, ...args]
    .map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ')
  return `[Desktop Entry]
Type=Application
Name=MOE Agent 后台服务
Comment=开机自动启动 MOE 后台服务，持续运行自治任务
Exec=${exec}
Terminal=false
Hidden=false
X-GNOME-Autostart-enabled=true
`
}

export function getAutoStart(): AutoStartResult {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('reg', ['query', WIN_RUN_KEY, '/v', WIN_VALUE_NAME], {
        encoding: 'utf-8',
        windowsHide: true,
      })
      return { ok: true, enabled: r.status === 0, supported: true, detail: winCommandLine() }
    }
    if (process.platform === 'darwin') {
      return {
        ok: true,
        enabled: fs.existsSync(macPlistPath()),
        supported: true,
        detail: macPlistPath(),
      }
    }
    return {
      ok: true,
      enabled: fs.existsSync(linuxDesktopPath()),
      supported: true,
      detail: linuxDesktopPath(),
    }
  } catch (e) {
    return { ok: false, enabled: false, supported: true, error: String((e as Error).message || e) }
  }
}

export function setAutoStart(enabled: boolean): AutoStartResult {
  try {
    if (process.platform === 'win32') {
      if (enabled) {
        const r = spawnSync(
          'reg',
          ['add', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/t', 'REG_SZ', '/d', winCommandLine(), '/f'],
          { encoding: 'utf-8', windowsHide: true }
        )
        if (r.status !== 0) {
          return {
            ok: false,
            enabled: false,
            supported: true,
            error: (r.stderr || r.stdout || 'reg add failed').trim(),
          }
        }
      } else {
        const r = spawnSync('reg', ['delete', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/f'], {
          encoding: 'utf-8',
          windowsHide: true,
        })
        // 本来就不存在视为成功
        if (
          r.status !== 0 &&
          !/unable to find|cannot find|找不到/i.test(`${r.stdout}${r.stderr}`)
        ) {
          return {
            ok: false,
            enabled: true,
            supported: true,
            error: (r.stderr || r.stdout || 'reg delete failed').trim(),
          }
        }
      }
      return getAutoStart()
    }
    if (process.platform === 'darwin') {
      const file = macPlistPath()
      if (enabled) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, macPlistContent(), 'utf-8')
        spawnSync('launchctl', ['unload', file], { stdio: 'ignore' })
        spawnSync('launchctl', ['load', '-w', file], { stdio: 'ignore' })
      } else {
        spawnSync('launchctl', ['unload', '-w', file], { stdio: 'ignore' })
        try {
          fs.unlinkSync(file)
        } catch (_e) {
          /* 本来就不存在 */
        }
      }
      return getAutoStart()
    }
    const file = linuxDesktopPath()
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, linuxDesktopContent(), 'utf-8')
    } else {
      try {
        fs.unlinkSync(file)
      } catch (_e) {
        /* 本来就不存在 */
      }
    }
    return getAutoStart()
  } catch (e) {
    return {
      ok: false,
      enabled: getAutoStart().enabled,
      supported: true,
      error: String((e as Error).message || e),
    }
  }
}
