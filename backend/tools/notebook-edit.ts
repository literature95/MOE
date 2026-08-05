// notebook_edit 工具（阶段 2）：编辑 .ipynb 单元格（replace/insert/delete，按 cell_id 或序号定位）
import fs from 'fs'
import { _resolve, type ToolDef } from './workspace'

interface IpynbCell {
  id?: string
  cell_type: string
  source: string[]
  [k: string]: unknown
}

function _load(path: string): { nb: { cells: IpynbCell[] }; raw: string } {
  const raw = fs.readFileSync(path, 'utf-8')
  const nb = JSON.parse(raw) as { cells: IpynbCell[] }
  if (!Array.isArray(nb.cells)) throw new Error('invalid ipynb: no cells array')
  return { nb, raw }
}

/** 定位 cell：优先 id，否则数字序号（1 起） */
function _locate(cells: IpynbCell[], cellId: string): number {
  if (/^\d+$/.test(cellId)) {
    const idx = Number(cellId) - 1
    if (idx >= 0 && idx < cells.length) return idx
    throw new Error(`cell index out of range: ${cellId} (cells: ${cells.length})`)
  }
  const idx = cells.findIndex((c) => c.id === cellId)
  if (idx < 0) throw new Error(`cell id not found: ${cellId}`)
  return idx
}

function _sourceOf(newSource: unknown): string[] {
  const s = String(newSource ?? '')
  return s.split('\n')
}

export const notebookEditTool: ToolDef = {
  name: 'notebook_edit',
  description:
    '编辑 .ipynb 笔记本单元格：edit_mode=replace 替换 cell 内容(可选改 cell_type)；insert 在目标 cell 后插入新 cell；delete 删除目标 cell。cell_id 用 id 或序号(1 起)。',
  parameters: {
    type: 'object',
    properties: {
      notebook_path: { type: 'string', description: '相对工作区根的 .ipynb 路径' },
      cell_id: { type: 'string', description: '目标单元格:id 或 1 起序号' },
      new_source: { type: 'string', description: '新内容(replace/insert 必填)' },
      cell_type: { type: 'string', enum: ['code', 'markdown'], description: '目标单元格类型(replace 时改类型可选)' },
      edit_mode: {
        type: 'string',
        enum: ['replace', 'insert', 'delete'],
        description: 'replace=替换(默认)/insert=插入到目标后/delete=删除',
        default: 'replace',
      },
    },
    required: ['notebook_path', 'cell_id', 'edit_mode'],
  },
  category: 'file',
  needsWorkspace: true,
  truncate: 'none',
  getPath: (args) => {
    try {
      return _resolve(String(args.notebook_path || ''))
    } catch (_e) {
      return null
    }
  },
  invoke(args) {
    const relPath = String(args.notebook_path || '')
    if (!relPath) throw new Error('notebook_path is required')
    const cellId = String(args.cell_id || '')
    if (!cellId) throw new Error('cell_id is required')
    const mode = String(args.edit_mode || 'replace')
    if (!['replace', 'insert', 'delete'].includes(mode)) throw new Error(`invalid edit_mode: ${mode}`)
    const cellType = args.cell_type ? String(args.cell_type) : undefined
    if (cellType && !['code', 'markdown'].includes(cellType)) throw new Error(`invalid cell_type: ${cellType}`)
    if (mode !== 'delete' && args.new_source === undefined) throw new Error('new_source is required for replace/insert')

    const full = _resolve(relPath)
    if (!fs.existsSync(full)) throw new Error(`File not found: ${relPath}`)
    if (!relPath.toLowerCase().endsWith('.ipynb')) throw new Error(`not an .ipynb: ${relPath}`)
    const { nb } = _load(full)
    const idx = _locate(nb.cells, cellId)

    if (mode === 'delete') {
      const target = nb.cells[idx]
      if (target.cell_type === 'code') {
        throw new Error('refusing to delete a code cell without explicit confirmation (delete markdown cells only)')
      }
      nb.cells.splice(idx, 1)
    } else if (mode === 'replace') {
      nb.cells[idx].source = _sourceOf(args.new_source)
      if (cellType) nb.cells[idx].cell_type = cellType
    } else {
      const newCell: IpynbCell = {
        id: `moe-${Date.now().toString(36)}`,
        cell_type: cellType || 'code',
        source: _sourceOf(args.new_source),
      }
      nb.cells.splice(idx + 1, 0, newCell)
    }

    fs.writeFileSync(full, JSON.stringify(nb, null, 1), 'utf-8')
    return `ok (cells: ${nb.cells.length}, ${mode} @${cellId})`
  },
}
