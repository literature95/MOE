// 配置存储 + 字段级合并：照搬 backend/store/config.py
// 路径不变：~/.moe-agent/config.json, ~/.moe-agent/roles.json（数据兼容性）
import fs from 'fs'
import path from 'path'
import os from 'os'
import { readJson, writeJson } from './io'

const _DATA_DIR = path.join(os.homedir(), '.moe-agent')
const _CONFIG_PATH = path.join(_DATA_DIR, 'config.json')
const _ROLES_PATH = path.join(_DATA_DIR, 'roles.json')

type ConfigData = Record<string, unknown>

interface HasId {
  id: string | number
  [key: string]: unknown
}

function getConfigPath(): string {
  return process.env.MOE_CONFIG_PATH || _CONFIG_PATH
}

function loadConfig(): ConfigData {
  return readJson<ConfigData>(getConfigPath(), {})
}

function saveConfig(data: ConfigData): void {
  writeJson(getConfigPath(), data)
}

function loadRoles(): unknown[] {
  return readJson<unknown[]>(_ROLES_PATH, [])
}

function saveRoles(data: unknown[]): void {
  writeJson(_ROLES_PATH, data)
}

// 需要按 id upsert 的数组字段（元素是 dict 且含 id）
const _UPSERT_ARRAY_FIELDS = new Set(['models'])

/**
 * 按 id 合并：命中同 id 则合并更新，否则追加；stored 中 patch 未提及的 id 保留。
 */
function _upsertById(storedList: unknown[], patchList: unknown[]): unknown[] {
  const result: unknown[] = []
  const patchById: Record<string, HasId> = {}
  for (const item of patchList) {
    if (item && typeof item === 'object' && !Array.isArray(item) && 'id' in (item as object)) {
      const obj = item as HasId
      patchById[String(obj.id)] = obj
    }
  }
  const usedIds = new Set<string>()
  for (const item of storedList) {
    if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      'id' in (item as object)
    ) {
      const obj = item as HasId
      const key = String(obj.id)
      if (key in patchById) {
        result.push({ ...item, ...patchById[key] })
        usedIds.add(key)
      } else {
        result.push(item)
      }
    } else {
      result.push(item)
    }
  }
  for (const item of patchList) {
    if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      'id' in (item as object)
    ) {
      const obj = item as HasId
      const key = String(obj.id)
      if (!usedIds.has(key)) {
        result.push(item)
        usedIds.add(key)
      }
    }
  }
  return result
}

/**
 * 单字段合并：dict 递归合并，其他类型（标量/数组）直接用 patch 覆盖。
 */
function _mergeValue(stored: unknown, patch: unknown): unknown {
  if (
    stored &&
    typeof stored === 'object' &&
    !Array.isArray(stored) &&
    patch &&
    typeof patch === 'object' &&
    !Array.isArray(patch)
  ) {
    const merged: Record<string, unknown> = { ...(stored as Record<string, unknown>) }
    for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
      merged[k] = k in merged ? _mergeValue(merged[k], v) : v
    }
    return merged
  }
  return patch
}

/**
 * 字段级合并 config：标量覆盖；models 按 id upsert；其余数组整表替换。
 * 用于 PATCH /api/config，避免整体 PUT 并发写入互相覆盖丢字段。
 */
function mergeConfig(stored: ConfigData, patch: ConfigData): ConfigData {
  if (!stored || Object.keys(stored).length === 0) {
    return patch ? { ...patch } : {}
  }
  const merged: ConfigData = { ...stored }
  for (const [key, patchVal] of Object.entries(patch)) {
    if (patchVal === null || patchVal === undefined) continue
    if (
      _UPSERT_ARRAY_FIELDS.has(key) &&
      Array.isArray(patchVal) &&
      Array.isArray(merged[key])
    ) {
      merged[key] = _upsertById(merged[key] as unknown[], patchVal as unknown[])
    } else {
      merged[key] = _mergeValue(merged[key], patchVal)
    }
  }
  return merged
}

export {
  loadConfig,
  saveConfig,
  loadRoles,
  saveRoles,
  mergeConfig,
  _DATA_DIR,
  _CONFIG_PATH,
  _ROLES_PATH,
}
