// 知识页 Markdown 渲染：支持 [[双链]] 点击跳转与 GFM 表格/代码块
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export default function DocMarkdown({
  text,
  onNavigate,
}: {
  text: string
  onNavigate?: (target: string) => void
}) {
  // 把 [[页面标题]] 双链转成可点击的内部链接
  const linked = onNavigate
    ? text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => {
        const t = String(target).trim()
        const label = String(alias || target).trim()
        return `[${label}](wiki-link:${encodeURIComponent(t)})`
      })
    : text
  return (
    <div className="text-xs leading-relaxed break-words space-y-2">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: (p) => <h1 className="text-sm font-semibold mt-1 mb-2" {...p} />,
          h2: (p) => <h2 className="text-[13px] font-semibold mt-3 mb-1.5" {...p} />,
          h3: (p) => <h3 className="text-xs font-semibold mt-2.5 mb-1" {...p} />,
          p: (p) => <p className="my-1.5" {...p} />,
          ul: (p) => <ul className="list-disc pl-5 my-1.5 space-y-0.5" {...p} />,
          ol: (p) => <ol className="list-decimal pl-5 my-1.5 space-y-0.5" {...p} />,
          li: (p) => <li {...p} />,
          code: (p) => (
            <code
              className="px-1 py-0.5 rounded text-[11px] font-mono"
              style={{ background: 'var(--bg-secondary)' }}
              {...p}
            />
          ),
          pre: (p) => (
            <pre
              className="p-2.5 rounded-lg overflow-x-auto text-[11px] font-mono"
              style={{ background: 'var(--bg-secondary)' }}
              {...p}
            />
          ),
          blockquote: (p) => (
            <blockquote
              className="pl-3 border-l-2 my-2"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              {...p}
            />
          ),
          table: (p) => (
            <table className="text-[11px] border-collapse my-2" style={{ borderColor: 'var(--border)' }} {...p} />
          ),
          th: (p) => (
            <th className="px-2 py-1 border text-left font-medium" style={{ borderColor: 'var(--border)' }} {...p} />
          ),
          td: (p) => <td className="px-2 py-1 border" style={{ borderColor: 'var(--border)' }} {...p} />,
          a: ({ href, children }) =>
            href?.startsWith('wiki-link:') ? (
              <button
                type="button"
                className="underline cursor-pointer"
                style={{ color: 'var(--accent)' }}
                onClick={() => onNavigate?.(decodeURIComponent(href.slice('wiki-link:'.length)))}
              >
                {children}
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ),
        }}
      >
        {linked || '（空）'}
      </ReactMarkdown>
    </div>
  )
}

