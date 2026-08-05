// 原子 JSON 读写：照搬 backend/store/_io.py
// 临时文件与目标同目录 → fs.renameSync 在同分区内原子（POSIX/Windows 均保证）
import fs from 'fs'
import path from 'path'

/**
 * 读取 JSON 文件；不存在或解析失败时返回 default，绝不抛异常。
 */
function readJson<T>(filePath: string, defaultVal: T): T {
  if (!fs.existsSync(filePath)) return defaultVal
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T
  } catch (_e) {
    return defaultVal
  }
}

/**
 * 原子写入：先写同目录临时文件再 rename，避免写一半崩溃导致文件损坏。
 * 临时文件与目标放同一目录，保证 rename 同分区原子。写失败时清理临时文件并向上抛异常。
 */
function writeJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, '.' + path.basename(filePath) + '.' + Date.now() + '.tmp')
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
    fs.renameSync(tmp, filePath)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch (_) {
      /* 忽略清理失败 */
    }
    throw e
  }
}

/**
 * 会话 ID 净化：sessionId 会拼进文件路径（sessions/<id>.json、plans/<id>-n.md），
 * 而其来源包含 HTTP 请求参数（用户可控），必须防止路径穿越（../../etc）。
 * 仅保留 [A-Za-z0-9._-]，且去掉路径分隔符与开头点（防隐藏文件/相对段）。
 */
function sanitizeSessionId(sessionId: string): string {
  const cleaned = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
  return cleaned || 'unknown'
}

export { readJson, writeJson, sanitizeSessionId }
