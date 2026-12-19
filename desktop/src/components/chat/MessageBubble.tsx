import { memo, useState, useRef } from 'react'
import { type Message } from '../../store'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

export const MessageBubble = memo(function MessageBubble({
  msg,
  onChoiceSelect,
}: {
  msg: Message
  onChoiceSelect: (id: string) => void
}) {
  const isUser = msg.role === 'user'
  return (
    <div className={`flex gap-3 ${isUser ? 'flex-row-reverse' : ''}`}>
      <div
        className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-medium
        ${isUser ? 'bg-[var(--accent)] text-white' : 'bg-[var(--bg-tertiary)]'}`}
      >
        {isUser ? 'U' : 'A'}
      </div>
      <div className={`max-w-[75%] select-text ${isUser ? 'text-right' : ''}`}>
        <div
          className={`p-3 rounded-xl text-sm leading-relaxed ${
            isUser ? 'rounded-tr-sm' : 'rounded-tl-sm'
          }`}
          style={{
            background: isUser ? 'var(--accent)' : 'var(--card-bg)',
            color: isUser ? '#fff' : 'var(--text)',
            border: isUser ? 'none' : '1px solid var(--border)',
          }}
        >
          {isUser ? (
            <div className="whitespace-pre-wrap break-words">{msg.content || ''}</div>
          ) : (
            <MarkdownContent content={msg.content || ''} />
          )}
        </div>
        {msg.choices && msg.choices.length > 0 && !isUser && (
          <div className="flex flex-wrap gap-2 mt-2">
            {msg.choices.map((c) => (
              <button
                key={c.id}
                onClick={() => onChoiceSelect(c.id)}
                className="flex-1 min-w-[140px] p-2.5 rounded-xl border text-left transition-all hover:-translate-y-0.5"
                style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
              >
                <div className="text-lg">{c.icon}</div>
                <div className="text-xs font-semibold mt-1">{c.title}</div>
                <div className="text-xs opacity-60 mt-0.5">{c.time}</div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

const mdComponents: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: ({ children, className, ...props }) => {
    const isBlock = typeof children === 'string' && children.includes('\n')
    if (isBlock)
      return (
        <code className={className} {...props}>
          {children}
        </code>
      )
    return (
      <code
        className="px-1 py-0.5 rounded text-xs font-mono"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
        {...props}
      >
        {children}
      </code>
    )
  },
  a: ({ children, href }) => (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="underline"
      style={{ color: 'var(--accent)' }}
    >
      {children}
    </a>
  ),
  ul: ({ children }) => <ul className="list-disc pl-4 my-1 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-4 my-1 space-y-0.5">{children}</ol>,
  p: ({ children }) => <p className="my-1 first:mt-0 last:mb-0">{children}</p>,
  h1: ({ children }) => <h1 className="text-base font-medium my-2">{children}</h1>,
  h2: ({ children }) => <h2 className="text-sm font-medium my-2">{children}</h2>,
  h3: ({ children }) => <h3 className="text-sm font-medium my-1.5">{children}</h3>,
  blockquote: ({ children }) => (
    <blockquote
      className="my-1 pl-2 border-l-2"
      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
    >
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <table className="my-2 w-full text-xs border-collapse">{children}</table>
  ),
  th: ({ children }) => (
    <th
      className="px-2 py-1 border text-left font-medium"
      style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}
    >
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="px-2 py-1 border" style={{ borderColor: 'var(--border)' }}>
      {children}
    </td>
  ),
}

function CodeBlock({ children }: { children: React.ReactNode }) {
  const [copied, setCopied] = useState(false)
  const preRef = useRef<HTMLPreElement | null>(null)

  const copy = async () => {
    const text = preRef.current?.textContent || ''
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    } catch (_e) {
      /* 剪贴板不可用则忽略 */
    }
  }

  return (
    <div className="relative group my-2">
      <button
        onClick={copy}
        className="absolute top-2 right-2 z-10 px-2 py-0.5 rounded text-[11px] transition-all opacity-0 group-hover:opacity-100"
        style={{ background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
        title="复制代码"
      >
        {copied ? '已复制' : '复制'}
      </button>
      <pre
        ref={preRef}
        className="p-2.5 rounded-lg overflow-x-auto text-xs font-mono select-text"
        style={{ background: 'var(--bg-secondary)', color: 'var(--text)' }}
      >
        {children}
      </pre>
    </div>
  )
}

function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="markdown-body break-words">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
        {content}
      </ReactMarkdown>
    </div>
  )
}
