// daemon 端点所有权协议（P2-7，参考 Orca 的 daemon-endpoint-ownership）：
// 两条不变量：
//   1) 只有 daemon 自己证明旧端点已死时才替换它；「连不上/超时/EPERM」不算死亡证据。
//   2) 不删除不是自己创建的名字：退出时不删规范端点（留死条目，下一个发布者一次 rename 替换）。
// 协议：在私有名 .p<hex> 上监听 → 尝试独占 link 到规范名 → EEXIST 时 probe 规范名
//   connected=有人服务 → 放弃；refused/missing=已死 → 再探一次 → rename 原子替换；unknown → 放弃。
// Windows 命名管道由操作系统保证独占，直接 listen。
import fs from 'fs'
import net from 'net'
import path from 'path'
import { randomBytes } from 'crypto'

export type EndpointProbe = 'connected' | 'refused' | 'missing' | 'unknown'

export function isNamedPipePath(p: string): boolean {
  return p.startsWith('\\\\') || p.startsWith('//') || p.startsWith('\\\\.\\pipe\\')
}

/** 探测端点是否有人服务：只有 connected 表示占用；只有 refused/missing 证明死亡；其余一律 unknown */
export function probeEndpoint(endpointPath: string, timeoutMs = 500): Promise<EndpointProbe> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.connect(endpointPath)
    const done = (v: EndpointProbe): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch (_e) {
        /* 忽略 */
      }
      resolve(v)
    }
    const timer = setTimeout(() => done('unknown'), timeoutMs)
    socket.once('connect', () => done('connected'))
    socket.once('error', (e: NodeJS.ErrnoException) => {
      const code = e.code || ''
      if (code === 'ENOENT') done('missing')
      else if (code === 'ECONNREFUSED') done('refused')
      else done('unknown')
    })
  })
}

export interface ClaimOutcome {
  ok: boolean
  reason?: string
  /** ok=true 时：是直接 link 成功，还是探活后 rename 接管 */
  via?: 'link' | 'rename'
}

/**
 * 把已绑定的私有端点名接管到规范端点名（纯文件系统操作，可单测）：
 * - link 成功 → 直接拥有
 * - EEXIST → probe 规范名：connected/unknown 放弃；refused/missing 再探一次仍死亡才 rename 原子替换
 */
export async function claimCanonicalPath(
  canonicalPath: string,
  privatePath: string,
  probe: (p: string) => Promise<EndpointProbe> = (p) => probeEndpoint(p)
): Promise<ClaimOutcome> {
  try {
    fs.linkSync(privatePath, canonicalPath)
    return { ok: true, via: 'link' }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code || ''
    if (code !== 'EEXIST') return { ok: false, reason: `link failed: ${code || (e as Error).message}` }
  }
  const first = await probe(canonicalPath)
  if (first === 'connected') return { ok: false, reason: 'occupied: another live daemon is serving this endpoint' }
  if (first !== 'refused' && first !== 'missing') {
    return { ok: false, reason: 'unknown: cannot prove the incumbent is dead (timeout/EPERM), refusing to replace' }
  }
  const second = await probe(canonicalPath)
  if (second === 'connected') return { ok: false, reason: 'occupied: endpoint became live before takeover' }
  if (second !== 'refused' && second !== 'missing') {
    return { ok: false, reason: 'unknown: liveness probe inconclusive, refusing to replace' }
  }
  try {
    fs.renameSync(privatePath, canonicalPath)
    return { ok: true, via: 'rename' }
  } catch (e) {
    return { ok: false, reason: `rename failed: ${(e as Error).message}` }
  }
}

export interface ListenOwnershipResult {
  ok: boolean
  mode: 'named-pipe' | 'filesystem'
  reason?: string
}

/**
 * 在规范端点上安全监听：
 * - Windows 命名管道 → 直接 listen（OS 独占）
 * - 文件系统套接字 → 绑定私有名 .p<hex> → claimCanonicalPath 原子接管
 * 失败时关闭 server 并只清理自己创建的私有名，绝不动规范名。
 */
export async function listenWithOwnership(
  server: net.Server,
  canonicalPath: string,
  opts: { probe?: (p: string) => Promise<EndpointProbe>; timeoutMs?: number } = {}
): Promise<ListenOwnershipResult> {
  if (process.platform === 'win32' || isNamedPipePath(canonicalPath)) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(canonicalPath, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    return { ok: true, mode: 'named-pipe' }
  }
  const dir = path.dirname(canonicalPath)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (_e) {
    /* 忽略：listen 会给出明确错误 */
  }
  const privatePath = path.join(dir, `.p${randomBytes(5).toString('hex')}`)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(privatePath, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const probe = opts.probe || ((p: string) => probeEndpoint(p, opts.timeoutMs ?? 500))
  const claimed = await claimCanonicalPath(canonicalPath, privatePath, probe)
  if (!claimed.ok) {
    // 只清理自己创建的私有名；规范名原样保留
    try {
      server.close()
    } catch (_e) {
      /* 忽略 */
    }
    try {
      if (fs.existsSync(privatePath)) fs.unlinkSync(privatePath)
    } catch (_e) {
      /* 忽略 */
    }
    return { ok: false, mode: 'filesystem', reason: claimed.reason }
  }
  // link 成功时私有名仍在（两个硬链接），清掉自己创建的私有名；rename 后私有名已不存在
  try {
    if (fs.existsSync(privatePath)) fs.unlinkSync(privatePath)
  } catch (_e) {
    /* 忽略 */
  }
  return { ok: true, mode: 'filesystem' }
}
