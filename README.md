# MOE Agent

MOE Agent 是一款桌面 AI 助手，提供对话式交互、文件工作区、网页工作区、技能系统和记忆持久化。

## 架构

```
┌────────────────────────────────────────────────────┐
│                  Electron                           │
│  ┌────────────────────────┐  ┌──────────────────┐  │
│  │  主进程 (main.js)       │  │  渲染进程          │  │
│  │  - Python 子进程管理    │◀─┤  (React + Vite)   │  │
│  │  - WebContentsView     │  │  - ChatPage       │  │
│  │  - 文件对话框           │  │  - FileTree       │  │
│  │  - IPC 桥接            │  │  - FileEditor     │  │
│  │  - 窗口管理             │  │  - 环境/设置面板   │  │
│  └──────────┬─────────────┘  └────────┬─────────┘  │
│             │                         │            │
│             │     HTTP (127.0.0.1:8720)             │
│             └────────────┬────────────┘            │
└──────────────────────────┼─────────────────────────┘
                           │
┌──────────────────────────┼─────────────────────────┐
│              Python FastAPI 后端                     │
│  ┌──────────┐  ┌──────────────┐  ┌──────────────┐  │
│  │  Chat    │  │  Skills      │  │  Store       │  │
│  │  (SSE)   │  │  - 解析      │  │  - SQLite    │  │
│  │  - 流式   │  │  - 注入      │  │  - 会话      │  │
│  │  - 工具   │  │  - 触发      │  │  - 记忆      │  │
│  │  - @file │  │  - model     │  │              │  │
│  └──────────┘  │    覆盖       │  │              │  │
│                 └──────────────┘  └──────────────┘  │
│  ┌──────────────────────────────────────────────┐   │
│  │  模型 (OpenAI / Anthropic / DeepSeek 等)      │   │
│  └──────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────┘
```

## 功能

### 聊天界面
- 基于 SSE 的流式响应
- 选择卡片 — LLM 可通过 ```choices 提供多个方案
- 角色预设（编程/翻译/审查/通用）+ 自定义提示词
- 模型切换器，多配置保存
- 60 秒超时保护

### 工作空间
支持两种工作空间类型，环境面板自动适配：

- **文件夹工作空间** — 选择本地目录，显示文件树
  - 文件树懒加载（按需展开子目录）
  - 文件搜索过滤
  - 多选文件加入上下文（`@file:path` 格式）
  - 路径穿越防护
- **网页工作空间** — 输入 URL，内置浏览器
  - Electron 环境：原生 `WebContentsView` 渲染
  - 浏览器环境：服务端 HTML 抓取降级
  - 后退/前进/刷新导航
  - 选中文本发送到 AI

### 文件工具
- **read_file** — 读取文件内容
- **write_file** — 创建/覆写文件
- **edit_file** — 查找替换
- **list_files** — 通配符列出文件
- **grep** — 文件内容搜索

### 技能系统
- 以目录组织 `SKILL.md` 文件
- 解析 `## triggers`（自动触发关键词）
- 解析 `## model`（模型覆盖）
- 技能激活时注入系统提示词
- 日志记录激活事件和触发词

### 记忆持久化
- SQLite 存储对话记录
- 三种模式：关闭 / 基础（N 轮）/ 总结
- 基于 `session_id` 的会话隔离
- 记忆用量环形指示器

### 首次设置向导
4 步引导：模型 → 角色 → 记忆 → 技能

## 快速开始

### 环境要求
- Node.js >= 18
- Python >= 3.10

### 安装

```bash
# 前端依赖
npm install

# 后端依赖
cd backend
pip install -r requirements.txt
cd ..
```

### 运行

```bash
# 终端 1: 启动 Python 后端
cd backend
python -m uvicorn server:app --host 127.0.0.1 --port 8720

# 终端 2: 启动桌面应用
npm run dev:electron
```

Electron 主进程会自动检测后端健康状态，后端未就绪时显示等待界面。

### 构建

```bash
npx vite build
```

## 项目结构

```
MOE/
├── electron/
│   ├── main.js              # Electron 主进程
│   ├── preload.js           # IPC 桥接
│   └── webview-preload.js   # WebContentsView 注入
├── src/
│   ├── App.tsx              # 根组件 + 首次设置向导
│   ├── main.tsx             # React 入口
│   ├── api.ts               # 后端 API 客户端
│   ├── store.ts             # Zustand 状态管理
│   ├── roles.ts             # 角色预设管理
│   ├── index.css            # Tailwind + CSS 变量
│   ├── pages/
│   │   └── ChatPage.tsx     # 主聊天界面 + 面板
│   └── components/
│       ├── FileTree.tsx     # 递归目录树（懒加载）
│       └── FileEditor.tsx   # 文件查看/编辑
├── backend/
│   ├── server.py            # FastAPI 服务（所有端点）
│   ├── requirements.txt     # Python 依赖
│   ├── models/
│   │   ├── base.py          # LLM 工厂
│   │   ├── providers.py     # 模型提供商列表
│   │   └── usage.py         # API 用量追踪
│   ├── tools/
│   │   └── workspace.py     # 文件工具实现
│   ├── skills/
│   │   ├── manager.py       # SKILL.md 加载/解析
│   │   └── base.py          # Skill 数据模型
│   └── store/
│       └── memory.py        # SQLite 会话持久化
├── skills/                  # 用户技能目录
├── package.json
├── vite.config.ts
├── tsconfig.json
├── tailwind.config.js
└── postcss.config.js
```

## API 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/health` | 健康检查 |
| POST | `/api/test` | 测试 LLM 连接 |
| GET | `/api/skills` | 列出可用技能 |
| POST | `/api/chat` | SSE 流式聊天 |
| GET | `/api/models/providers` | 模型提供商列表 |
| GET | `/api/models/usage` | API 用量统计 |
| GET | `/api/messages` | 获取会话历史 |
| GET | `/api/sessions` | 历史会话列表 |
| GET | `/api/memory/usage` | 记忆用量 |
| POST | `/api/memory/compress` | 压缩记忆 |
| GET | `/api/workspace/tree` | 工作区文件列表（浅层） |
| GET | `/api/workspace/subtree` | 子目录文件列表（懒加载） |
| GET | `/api/workspace/read` | 读取文件内容 |
| POST | `/api/workspace/write` | 写入文件内容 |
| GET | `/api/web/fetch` | 抓取网页内容 |

## 配置

保存在 `localStorage`，key 为 `moe-config`。

```typescript
interface AppConfig {
  provider: string            // 'openai' | 'anthropic' | ...
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  workspace: string           // 文件夹路径 或 http(s):// URL
  workspaceFiles: string[]
  activeSkills: string[]
  systemPrompt: string
  roleId: string | null
  models: ModelEntry[]
  memoryMode: 'off' | 'basic' | 'summary'
  memoryTurns: number
  webSearchEnabled: boolean
  webSearchEngine: string
  webSearchApiKey: string
  sessionId: string
}
```

## 后续计划

### 短期
- [ ] `@` 提及自动补全（文件路径 / 技能名）
- [ ] Webview 拖拽调整大小
- [ ] 对话历史侧边栏

### 中期
- [ ] 文件编辑器语法高亮
- [ ] 多会话管理（重命名/删除/导出）
- [ ] 技能市场（在线下载）
- [ ] 系统托盘 + 全局快捷键
- [ ] Markdown 渲染优化（代码复制、表格）

### 长期
- [ ] 插件系统（第三方扩展）
- [ ] MCP 协议支持
- [ ] 本地模型（Ollama / llama.cpp）
- [ ] 内置终端
- [ ] 工作空间快照与恢复
- [ ] 多语言界面

## 许可

MIT
