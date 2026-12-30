import { useCallback, useEffect, useRef, useState } from 'react'
import { useResizablePanel } from '../hooks/useResizablePanel'
import { LEFT_PANEL_DEFAULT_WIDTH, LEFT_PANEL_MIN_WIDTH } from '../constants'
import ResizeHandle from '../components/ResizeHandle'
import {
  deleteNovelApi,
  fetchFinetuneProbe,
  fetchNovels,
  fetchNovelContent,
  importNovelApi,
  searchNovelsApi,
  type NovelRecord,
  type NovelStats,
} from '../api-finetune'

interface Props {
  visible: boolean
  onOpenFinetune?: () => void
}

const SELECTED_KEY = 'moe_database_selected_novels'

function loadSelected(): Set<string> {
  try {
    const raw = localStorage.getItem(SELECTED_KEY)
    const arr = raw ? (JSON.parse(raw) as string[]) : []
    return new Set(Array.isArray(arr) ? arr : [])
  } catch (_e) {
    return new Set()
  }
}

function saveSelected(ids: Set<string>): void {
  try {
    localStorage.setItem(SELECTED_KEY, JSON.stringify([...ids]))
  } catch (_e) {
    /* 忽略 */
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

export default function DatabasePage({ visible, onOpenFinetune }: Props) {
  const { width: leftWidth, onResizeStart: onLeftResizeStart } = useResizablePanel({
    initialWidth: LEFT_PANEL_DEFAULT_WIDTH,
    minWidth: LEFT_PANEL_MIN_WIDTH,
    side: 'left',
  })
  const [books, setBooks] = useState<NovelRecord[]>([])
  const [stats, setStats] = useState<NovelStats | null>(null)
  const [sqliteAvailable, setSqliteAvailable] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => loadSelected())
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [searchHits, setSearchHits] = useState<Array<{ book: NovelRecord; snippet: string }> | null>(null)
  const [filePathInput, setFilePathInput] = useState('')
  const [preview, setPreview] = useState<{
    book: NovelRecord
    content: string
    offset: number
    total: number
    hasMore: boolean
  } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    try {
      const [novelData, probe] = await Promise.all([fetchNovels(), fetchFinetuneProbe()])
      if (novelData.ok) {
        setBooks(novelData.books)
        setStats(novelData.stats)
        setSelected((prev) => {
          const valid = new Set(novelData.books.map((b) => b.id))
          let next = new Set([...prev].filter((id) => valid.has(id)))
          if (next.size === 0 && novelData.books.length) {
            next = new Set(novelData.books.map((b) => b.id))
          }
          saveSelected(next)
          return next
        })
      }
      if (probe.ok && probe.stats) setSqliteAvailable(probe.stats.sqliteAvailable)
    } catch (e) {
      setNotice(`加载失败：${(e as Error).message}`)
    }
  }, [])

  useEffect(() => {
    if (visible) refresh()
  }, [visible, refresh])

  const flash = (msg: string) => {
    setNotice(msg)
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 5000)
  }

  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(id)
    else next.delete(id)
    setSelected(next)
    saveSelected(next)
  }

  const importFiles = async (files: FileList | null) => {
    if (!files?.length) return
    setBusy(true)
    let okCount = 0
    let failMsg = ''
    for (const f of Array.from(files)) {
      try {
        const b64 = await fileToBase64(f)
        const r = await importNovelApi({ fileName: f.name, contentBase64: b64 })
        if (r.ok) okCount++
        else failMsg = r.error || '导入失败'
      } catch (e) {
        failMsg = (e as Error).message
      }
    }
    setBusy(false)
    flash(okCount ? `成功导入 ${okCount} 本小说${failMsg ? `；其余失败：${failMsg}` : ''}` : `导入失败：${failMsg}`)
    await refresh()
  }

  const importByPath = async () => {
    if (!filePathInput.trim()) return
    setBusy(true)
    const r = await importNovelApi({ filePath: filePathInput.trim() })
    setBusy(false)
    if (r.ok) {
      setFilePathInput('')
      flash(`已导入：${r.book?.title}`)
    } else flash(r.error || '导入失败')
    await refresh()
  }

  const doDelete = async (book: NovelRecord) => {
    if (!window.confirm(`确定删除《${book.title}》？对应的 txt 文件也会一并删除。`)) return
    const r = await deleteNovelApi(book.id)
    if (r.ok) flash(`已删除《${book.title}》`)
    else flash(r.error || '删除失败')
    await refresh()
  }

  const openPreview = async (book: NovelRecord, offset = 0) => {
    const r = await fetchNovelContent(book.id, offset, 8000)
    if (r.ok && r.content !== undefined) {
      setPreview({
        book,
        content: r.content,
        offset: r.offset || 0,
        total: r.totalChars || 0,
        hasMore: !!r.hasMore,
      })
    } else flash('读取小说内容失败')
  }

  const doSearch = async () => {
    if (!query.trim()) {
      setSearchHits(null)
      return
    }
    const r = await searchNovelsApi(query.trim())
    setSearchHits(r.hits || [])
  }

  return (
    <div className="flex-1 flex overflow-hidden min-h-0" style={{ display: visible ? 'flex' : 'none' }}>
      <aside
        className="shrink-0 border-r relative flex flex-col overflow-hidden"
        style={{ width: leftWidth, borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
      >
        <ResizeHandle onMouseDown={onLeftResizeStart} />
        <div className="px-3 py-3 border-b shrink-0" style={{ borderColor: 'var(--border)' }}>
          <div className="text-sm font-medium">小说数据库</div>
          <div className="text-[10px] mt-1 truncate" style={{ color: 'var(--text-tertiary)' }}>
            已收录 {stats?.count ?? 0} 本 · 每本一个 txt
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          <div>
            <div className="font-medium mb-1" style={{ color: 'var(--text)' }}>存储方式</div>
            <div>原文 txt 独立落盘，元数据 JSON 为真相源；SQLite 索引镜像：{sqliteAvailable ? '已启用' : '当前运行时不可用（自动降级）'}。</div>
          </div>
          <div className="break-all" style={{ color: 'var(--text-tertiary)' }}>
            数据目录：{stats?.dbPath || '—'}
          </div>
          <div>
            自动识别 UTF-8 / GBK / GB18030，按 sha256 去重；勾选的小说可作为「微调」语料来源。
          </div>
        </div>
        {onOpenFinetune && (
          <div className="p-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <button
              onClick={onOpenFinetune}
              className="w-full px-2.5 py-1.5 rounded-lg text-xs border"
              style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
            >
              去微调（已选 {selected.size} 本）
            </button>
          </div>
        )}
      </aside>

      <div className="flex-1 overflow-y-auto min-w-0">
        <div className="max-w-4xl mx-auto p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-base font-semibold">小说数据库</div>
              <div className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
                每本小说一个 txt 文件，集中管理、检索与统计
              </div>
            </div>
            <button
              onClick={refresh}
              className="px-2.5 py-1 rounded-lg text-xs border"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              刷新
            </button>
          </div>

          {notice && (
            <div className="text-xs px-3 py-2 rounded-lg" style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}>
              {notice}
            </div>
          )}

          <div className="flex flex-wrap gap-2 items-center text-xs">
            <span className="px-2.5 py-1 rounded-lg" style={{ background: 'var(--bg-secondary)' }}>
              已导入 {stats?.count ?? 0} 本
            </span>
            <span className="px-2.5 py-1 rounded-lg" style={{ background: 'var(--bg-secondary)' }}>
              总字数 {((stats?.totalChars ?? 0) / 10000).toFixed(1)} 万
            </span>
            <span className="px-2.5 py-1 rounded-lg" style={{ background: 'var(--bg-secondary)' }}>
              已选作语料 {selected.size} 本
            </span>
          </div>

          <div className="p-4 rounded-xl border space-y-3" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
            <div className="text-xs font-medium">导入 txt 小说</div>
            <div className="flex flex-wrap gap-2 items-center">
              <input
                ref={fileRef}
                type="file"
                accept=".txt,.text"
                multiple
                className="hidden"
                onChange={(e) => importFiles(e.target.files)}
              />
              <button
                disabled={busy}
                onClick={() => fileRef.current?.click()}
                className="px-3 py-1.5 rounded-lg text-xs text-white"
                style={{ background: 'var(--accent)' }}
              >
                {busy ? '导入中…' : '选择 txt 文件（可多选）'}
              </button>
              <span className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                自动识别 UTF-8 / GBK / GB18030，按 sha256 去重
              </span>
            </div>
            <div className="flex gap-2">
              <input
                value={filePathInput}
                onChange={(e) => setFilePathInput(e.target.value)}
                placeholder="或输入本机 txt 绝对路径，如 D:\novels\某小说.txt"
                className="flex-1 px-2.5 py-1.5 rounded-lg text-xs border min-w-0"
                style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
              />
              <button
                disabled={busy || !filePathInput.trim()}
                onClick={importByPath}
                className="px-3 py-1.5 rounded-lg text-xs border"
                style={{ borderColor: 'var(--border)' }}
              >
                按路径导入
              </button>
            </div>
          </div>

          <div className="flex gap-2">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doSearch()}
              placeholder="按书名 / 作者 / 正文检索"
              className="flex-1 px-3 py-1.5 rounded-lg text-xs border"
              style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            />
            <button onClick={doSearch} className="px-3 py-1.5 rounded-lg text-xs border" style={{ borderColor: 'var(--border)' }}>
              检索
            </button>
          </div>

          {searchHits && (
            <div className="rounded-xl border p-3 space-y-2" style={{ borderColor: 'var(--border)' }}>
              <div className="text-xs flex justify-between">
                <span>检索结果 {searchHits.length} 条</span>
                <button onClick={() => setSearchHits(null)} className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>关闭</button>
              </div>
              {searchHits.map(({ book, snippet }) => (
                <div key={book.id} className="text-[11px] border-t pt-2" style={{ borderColor: 'var(--border)' }}>
                  <span className="font-medium">《{book.title}》</span>
                  {snippet && <div style={{ color: 'var(--text-tertiary)' }}>…{snippet}…</div>}
                </div>
              ))}
            </div>
          )}

          <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            <div className="grid grid-cols-[32px_1fr_90px_80px_70px_70px] gap-2 px-3 py-2 text-[11px] font-medium border-b" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
              <span title="勾选作为微调语料">选</span>
              <span>书名 / 作者</span>
              <span>字数</span>
              <span>编码</span>
              <span>段落</span>
              <span>操作</span>
            </div>
            {books.length === 0 && (
              <div className="px-3 py-8 text-center text-xs" style={{ color: 'var(--text-tertiary)' }}>
                还没有小说，先导入 txt 吧（每本一个 txt）
              </div>
            )}
            {books.map((book) => (
              <div
                key={book.id}
                className="grid grid-cols-[32px_1fr_90px_80px_70px_70px] gap-2 px-3 py-2 text-xs items-center border-b last:border-b-0"
                style={{ borderColor: 'var(--border)' }}
              >
                <input
                  type="checkbox"
                  checked={selected.has(book.id)}
                  onChange={(e) => toggle(book.id, e.target.checked)}
                  title="勾选作为微调语料"
                />
                <div className="min-w-0">
                  <button onClick={() => openPreview(book)} className="font-medium truncate block max-w-full text-left hover:underline">
                    《{book.title}》
                  </button>
                  <div className="text-[10px] truncate" style={{ color: 'var(--text-tertiary)' }}>
                    {book.author || book.fileName}
                  </div>
                </div>
                <span>{(book.chars / 10000).toFixed(1)} 万</span>
                <span style={{ color: 'var(--text-tertiary)' }}>{book.encoding}</span>
                <span style={{ color: 'var(--text-tertiary)' }}>{book.paragraphs}</span>
                <button onClick={() => doDelete(book)} className="text-[11px]" style={{ color: 'var(--text-tertiary)' }}>删除</button>
              </div>
            ))}
          </div>
        </div>
      </div>

      {preview && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={() => setPreview(null)}
        >
          <div
            className="w-full max-w-2xl max-h-[80vh] flex flex-col rounded-xl border overflow-hidden"
            style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
              <div>
                <div className="text-sm font-medium">《{preview.book.title}》</div>
                <div className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                  第 {preview.offset} ~ {preview.offset + preview.content.length} 字符 / 共 {preview.total.toLocaleString()} 字符
                </div>
              </div>
              <button onClick={() => setPreview(null)} className="text-xs px-2 py-1 rounded border" style={{ borderColor: 'var(--border)' }}>关闭</button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 text-xs leading-6 whitespace-pre-wrap select-text">
              {preview.content}
            </div>
            <div className="px-4 py-2 border-t flex justify-between" style={{ borderColor: 'var(--border)' }}>
              <button
                disabled={preview.offset <= 0}
                onClick={() => openPreview(preview.book, Math.max(0, preview.offset - 8000))}
                className="text-xs px-2 py-1 rounded border disabled:opacity-40"
                style={{ borderColor: 'var(--border)' }}
              >
                上一段
              </button>
              <button
                disabled={!preview.hasMore}
                onClick={() => openPreview(preview.book, preview.offset + 8000)}
                className="text-xs px-2 py-1 rounded border disabled:opacity-40"
                style={{ borderColor: 'var(--border)' }}
              >
                下一段
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
