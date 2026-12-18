#!/usr/bin/env node
// Compile the tiny C# launcher with the .NET Framework csc bundled with Windows.
// Output: resources/MOE-Agent-Launcher.exe (packaged as "MOE Agent.exe").
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = path.join(root, 'resources', 'launcher', 'MoeLauncher.cs')
const out = path.join(root, 'resources', 'MOE-Agent-Launcher.exe')
const ico = path.join(root, 'resources', 'icon.ico')

if (process.platform !== 'win32') {
  console.log('[build-launcher] non-Windows platform, skip C# launcher')
  process.exit(0)
}

const candidates = [
  process.env.CSC_PATH,
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
].filter(Boolean)
const csc = candidates.find((p) => fs.existsSync(p))
if (!csc) {
  console.error('[build-launcher] csc.exe not found (.NET Framework 4.x required)')
  process.exit(1)
}
if (!fs.existsSync(src)) {
  console.error(`[build-launcher] missing source: ${src}`)
  process.exit(1)
}

const args = ['/nologo', '/target:winexe', '/optimize+', '/r:System.dll', `/out:${out}`]
if (fs.existsSync(ico)) args.push(`/win32icon:${ico}`)
args.push(src)

const r = spawnSync(csc, args, { stdio: 'inherit' })
if ((r.status ?? 1) !== 0) process.exit(r.status ?? 1)
console.log(`[build-launcher] wrote ${path.relative(root, out)}`)
