import { useEffect, useState } from 'react'
import { chatStream } from '../../api'
import { loadRoles, addRole, updateRole, deleteRole, bootstrapRoles, type Role } from '../../roles'
import { type AppConfig, getActiveModel } from '../../store'

export interface RoleTabProps {
  config: AppConfig
  setConfig: (c: Partial<AppConfig>) => void
}

export function RoleTab({ config, setConfig }: RoleTabProps) {
  const [roles, setRoles] = useState<Role[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [formName, setFormName] = useState('')
  const [formAvatar, setFormAvatar] = useState('🤖')
  const [formPrompt, setFormPrompt] = useState('')
  const [formSkills, setFormSkills] = useState<string[]>([])

  const refresh = () => setRoles(loadRoles())

  useEffect(() => {
    // 先用本地缓存快速渲染，再从后端磁盘拉取覆盖
    refresh()
    bootstrapRoles()
      .then(setRoles)
      .catch(() => {})
  }, [])

  const switchRole = (r: Role) => {
    setConfig({ roleId: r.id, systemPrompt: r.prompt, activeSkills: r.skills || [] })
  }

  const openNew = () => {
    setEditingId(null)
    setFormName('')
    setFormAvatar('🤖')
    setFormPrompt('')
    setFormSkills([])
    setShowForm(true)
  }

  const openEdit = (r: Role) => {
    setEditingId(r.id)
    setFormName(r.name)
    setFormAvatar(r.avatar)
    setFormPrompt(r.prompt)
    setFormSkills(r.skills || [])
    setShowForm(true)
  }

  const saveRole = () => {
    if (!formName || !formPrompt) return
    if (editingId) {
      updateRole(editingId, {
        name: formName,
        avatar: formAvatar,
        prompt: formPrompt,
        skills: formSkills,
      })
      if (config.roleId === editingId) {
        setConfig({ systemPrompt: formPrompt, activeSkills: formSkills })
      }
    } else {
      const created = addRole({
        name: formName,
        avatar: formAvatar,
        prompt: formPrompt,
        skills: formSkills,
      })
      setConfig({ roleId: created.id, systemPrompt: created.prompt, activeSkills: created.skills })
    }
    setShowForm(false)
    refresh()
  }

  const removeRole = (id: string) => {
    if (!confirm('删除角色？')) return
    deleteRole(id)
    if (config.roleId === id) {
      setConfig({ roleId: null, systemPrompt: '', activeSkills: [] })
    }
    refresh()
  }

  const [optimizingId, setOptimizingId] = useState<string | null>(null)

  const optimizeRole = async (r: Role) => {
    const activeModel = getActiveModel(config)
    if (!activeModel?.apiKey) {
      alert('请先在"模型"页配置好 API Key')
      return
    }
    setOptimizingId(r.id)
    try {
      const sessionId = `optimize-${Date.now()}`
      const prompt = `请优化以下角色提示词，使其更加专业、清晰、有效：\n\n角色名：${r.name}\n当前提示词：\n${r.prompt}\n\n请直接返回优化后的提示词内容，不要添加任何解释。`
      let optimized = ''
      for await (const chunk of chatStream({
        message: prompt,
        session_id: sessionId,
        config: {
          provider: activeModel.provider,
          base_url: activeModel.baseUrl,
          api_key: activeModel.apiKey,
          model: activeModel.model,
        },
      })) {
        if (chunk.type === 'token' && chunk.content) optimized += chunk.content
      }
      if (optimized) {
        updateRole(r.id, { ...r, prompt: optimized.trim() })
        if (config.roleId === r.id) {
          setConfig({ systemPrompt: optimized.trim() })
        }
        refresh()
      }
    } catch (e: unknown) {
      alert('优化失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setOptimizingId(null)
    }
  }

  const activeRoleId = config.roleId

  const emojiList = ['🤖', '💻', '🌐', '🔍', '🎨', '📊', '🧪', '📝', '⚡', '🎯', '🧠', '🚀']

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
          角色列表
        </span>
        <button onClick={openNew} className="text-xs" style={{ color: 'var(--accent)' }}>
          + 新建
        </button>
      </div>

      {roles.length === 0 && (
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          暂无角色
        </div>
      )}

      <div className="space-y-1">
        {roles.map((r) => {
          const active = activeRoleId === r.id
          return (
            <div
              key={r.id}
              className={`px-3 py-2 rounded-xl text-sm flex items-center justify-between transition-all ${active ? '' : 'opacity-70'}`}
              style={{
                background: active ? 'var(--accent)' : 'var(--card-bg)',
                color: active ? '#fff' : 'var(--text)',
                border: active ? 'none' : '1px solid var(--border)',
              }}
            >
              <button className="flex-1 text-left min-w-0" onClick={() => switchRole(r)}>
                <div className="text-xs font-medium truncate">
                  <span className="mr-1">{r.avatar || '🤖'}</span>
                  {r.name}
                  {r.builtIn && <span className="ml-1 text-[10px] opacity-60">内置</span>}
                </div>
                <div className="text-[10px] mt-0.5 opacity-70 line-clamp-2 break-words">
                  {r.prompt}
                </div>
                {r.skills?.length > 0 && (
                  <div className="flex gap-1 mt-0.5 flex-wrap">
                    {r.skills.map((s: string) => (
                      <span
                        key={s}
                        className="text-[10px] px-1 rounded"
                        style={{
                          background: active ? 'rgba(255,255,255,0.2)' : 'var(--bg-secondary)',
                        }}
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                )}
              </button>
              <div className="flex gap-1 ml-2 shrink-0">
                {!r.builtIn && (
                  <>
                    <button
                      onClick={() => optimizeRole(r)}
                      disabled={optimizingId === r.id}
                      className="text-[10px] opacity-60 hover:opacity-100 disabled:opacity-100 disabled:animate-spin"
                      title="AI优化"
                    >
                      {optimizingId === r.id ? '⏳' : '✨'}
                    </button>
                    <button
                      onClick={() => openEdit(r)}
                      className="text-[10px] opacity-60 hover:opacity-100"
                    >
                      ✏️
                    </button>
                    <button
                      onClick={() => removeRole(r.id)}
                      className="text-[10px] opacity-60 hover:opacity-100"
                    >
                      🗑️
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* 新建/编辑表单 */}
      {showForm && (
        <div
          className="p-3 rounded-xl border space-y-2"
          style={{ background: 'var(--card-bg)', borderColor: 'var(--border)' }}
        >
          <div className="text-xs font-medium" style={{ color: 'var(--text-tertiary)' }}>
            {editingId ? '编辑角色' : '新建角色'}
          </div>

          <div className="flex gap-2 items-center">
            <select
              value={formAvatar}
              onChange={(e) => setFormAvatar(e.target.value)}
              className="px-2 py-1 rounded-lg text-sm border"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            >
              {emojiList.map((e) => (
                <option key={e} value={e}>
                  {e}
                </option>
              ))}
            </select>
            <input
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="角色名称"
              className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs"
              style={{
                background: 'var(--bg)',
                color: 'var(--text)',
                borderColor: 'var(--border)',
              }}
            />
          </div>

          <textarea
            value={formPrompt}
            onChange={(e) => setFormPrompt(e.target.value)}
            placeholder="系统提示词..."
            rows={3}
            className="w-full px-2.5 py-2 rounded-lg border text-xs resize-none"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />

          {/* 技能绑定 */}
          {config.activeSkills.length > 0 && (
            <div>
              <div
                className="text-[10px] font-medium mb-1"
                style={{ color: 'var(--text-tertiary)' }}
              >
                绑定技能
              </div>
              <div className="flex flex-wrap gap-1">
                {config.activeSkills.map((s: string) => {
                  const checked = formSkills.includes(s)
                  return (
                    <button
                      key={s}
                      onClick={() =>
                        setFormSkills(
                          checked ? formSkills.filter((x) => x !== s) : [...formSkills, s]
                        )
                      }
                      className={`px-2 py-0.5 rounded text-[10px] ${checked ? 'text-white' : ''}`}
                      style={{
                        background: checked ? 'var(--accent)' : 'var(--bg-secondary)',
                        color: checked ? '#fff' : 'var(--text)',
                      }}
                    >
                      {checked ? '✓ ' : ''}
                      {s}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <button
              onClick={saveRole}
              disabled={!formName || !formPrompt}
              className="flex-1 py-1.5 rounded-lg text-xs text-white disabled:opacity-40"
              style={{ background: 'var(--accent)' }}
            >
              {editingId ? '保存' : '创建并应用'}
            </button>
            <button
              onClick={() => setShowForm(false)}
              className="py-1.5 px-3 rounded-lg text-xs"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-secondary)' }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 自定义提示词 */}
      {!showForm && !config.roleId && (
        <div>
          <div className="text-xs font-medium mb-1" style={{ color: 'var(--text-tertiary)' }}>
            临时提示词
          </div>
          <textarea
            value={config.roleId ? '' : config.systemPrompt}
            onChange={(e) => {
              setConfig({ roleId: null, systemPrompt: e.target.value })
            }}
            placeholder="不绑定角色，直接写临时提示词..."
            rows={3}
            className="w-full px-2.5 py-2 rounded-xl border text-xs resize-none"
            style={{ background: 'var(--bg)', color: 'var(--text)', borderColor: 'var(--border)' }}
          />
        </div>
      )}
    </div>
  )
}
