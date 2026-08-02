# MOE Agent

MOE Agent 是一款面向开发者的桌面 AI 助手，目标是把“聊天、工作区理解、文件操作、技能扩展”整合成一个可直接使用的本地智能代理。

## 项目定位

当前版本已经具备一套可运行的基础能力：让模型能够在上下文中读取、理解并操作本地工作区文件，同时通过技能机制增强任务执行能力。

## 核心能力

- 基于 SSE 的流式对话
- 多模型配置与切换
- 角色预设与自定义系统提示词
- 文件工作区支持：目录树、文件阅读、内容注入
- 文件工具调用：读取、写入、编辑、搜索、列举
- 技能系统：自动触发、模型覆盖、能力注入
- 会话记忆、用量统计、摘要压缩
- Electron 桌面应用启动与网页视图嵌入

## 架构概览

```text
React / TypeScript 前端
        │
        ▼
Electron 主进程
  - 启动 Python 后端
  - 管理窗口与 WebContentsView
  - 处理文件选择与 IPC
        │
        ▼
FastAPI 后端（Python）
  - SSE 流式聊天
  - 工作区工具调用
  - 技能加载与触发
  - 会话与记忆管理
```

## 技术栈

- 前端：React 18 + TypeScript + Vite + Tailwind CSS + Zustand
- 后端：FastAPI + Uvicorn + LangChain + SSE Starlette
- 桌面：Electron
- 依赖管理：npm + pip

## 快速开始

### 环境要求

- Node.js >= 18
- Python >= 3.10

### 安装依赖

```bash
npm install

cd backend
pip install -r requirements.txt
cd ..
```

### 启动服务

```bash
cd backend
python -m uvicorn server:app --host 127.0.0.1 --port 8720
```

### 启动桌面应用

```bash
npm run dev:electron
```

## 项目结构

```text
MOE/
├── electron/           # Electron 主进程与 preload
├── src/                # React 前端
│   ├── App.tsx         # 根组件与首次设置引导
│   ├── api.ts          # 后端 API 客户端
│   ├── store.ts        # 状态管理
│   ├── pages/          # 页面容器（ChatPage：会话编排 + 流式收发）
│   └── components/     # UI 组件（按职责分目录）
│       ├── chat/       # 输入区、消息气泡、记忆环、网页预览
│       ├── workspace/  # 环境面板（文件树 + 网页工作区）
│       └── settings/   # 设置面板（模型/角色/记忆/技能 Tab）
├── backend/            # FastAPI 后端
│   ├── server.py       # HTTP / SSE 入口
│   ├── models/         # 模型工厂与提供商配置
│   ├── skills/         # 技能加载与解析
│   ├── tools/          # 工作区工具实现
│   └── store/          # 会话与记忆存储
├── skills/             # 用户技能目录
└── README.md
```

## 代码规范

项目已接入 ESLint 9（flat config）与 Prettier 3，建立统一的代码基线。

### 命令

- `npm run lint`：检查代码质量（不修改文件）
- `npm run lint:fix`：自动修复可修复的问题
- `npm run format`：按 Prettier 规则格式化所有文件
- `npm run format:check`：检查是否符合 Prettier 格式（CI 用）

### 规则策略

- **格式**统一交给 Prettier（单引号、无分号、2 空格缩进、行宽 100）
- **ESLint** 专注抓真实 bug：`react-hooks/rules-of-hooks` 为 error；未使用变量、hooks 依赖数组为 warn
- Electron 主进程/preload 合法使用 `require()`，已在该目录关闭 `no-require-imports`
- `@typescript-eslint/no-explicit-any` 已开启为 `error`：内部 `any` 已全部收紧为精确类型
- 配置文件：[eslint.config.mjs](eslint.config.mjs)、[.prettierrc.json](.prettierrc.json)

### 类型安全

内部 `any` 已系统性地替换为精确接口，`tsc --noEmit` / `eslint .` / `prettier --check` 三项全绿：

- **API 层**（[src/api.ts](src/api.ts)）：为所有 fetch 函数补充返回类型，集中定义 `Skill`、`TreeNode`、`FileSearchResult`、`SessionInfo`、`ProviderInfo`、`UsageInfo` 等响应接口；流式聊天用判别式联合 `ChatStreamEvent` 描述 SSE 事件，消费端按 `event.type` 自动收窄
- **Electron 桥接**（[src/electron.d.ts](src/electron.d.ts)）：声明 `window.electronAPI` 全局类型，消除前端所有 `window as any` 断言
- **组件 props / 状态**：`ToolStep.args` 由 `any` 改为 `Record<string, unknown>`；各组件补充 `Props` 接口与状态泛型
- **错误处理**：`catch` 块使用 `unknown` 类型守卫，避免 `any` 隐式传播

## 使用方式

### 文件工作区

- 选择本地目录后即可查看文件树
- 支持按目录展开与文件过滤
- 支持通过 `@file:relative/path` 把文件内容注入到上下文中
- 后端对路径访问进行越界保护

### 网页工作区

- 可在 Electron 中打开网页视图
- 支持前进、后退、刷新和导航
- 支持提取网页内容并送入模型上下文

### 技能系统

- 将技能放在 `skills/` 下的独立目录中
- 目录内包含 `SKILL.md`
- 支持 `## triggers`、`## model`、`## tools` 等元信息

## 记忆与会话

- 会话记录默认保存在 `~/.moe-agent/sessions/<session_id>.json`
- `sessionId` 首次发消息时懒生成（UUID）；后端在前端发空时用 UUID 兜底，并通过 SSE `session` 事件回传，避免落盘成 `sessions/<时间戳>.json` 孤儿会话
- 支持 `off`、`basic`、`summary` 三种记忆模式
- 提供记忆用量查看与摘要压缩接口
- 会话文件采用原子写入（临时文件 + `os.replace`），避免写一半崩溃导致记忆损坏「消失」

## 配置说明

配置采用「前端 localStorage + 后端磁盘」双写，origin 无关（dev/prod 共享同一份）：

- 本地缓存：浏览器 `localStorage['moe-config']`，立即写入保证快速渲染
- 后端磁盘：`~/.moe-agent/config.json`，启动时后端就绪后拉取（remote 已定义字段优先），合并后回写补全缺失字段

常见字段：

- `activeModelId`：当前选中模型的 id（指向 `models` 里某个 entry）；发 chat / 测试连接时按 id 派生 `provider/baseUrl/apiKey/model`，单一数据源不再冗余同步
- `workspace`：当前工作区路径
- `models`：模型列表（按 `id` 唯一，PATCH 时按 id upsert，编辑单个模型不会冲掉其他模型）
- `activeSkills`：已启用技能
- `systemPrompt` / `roleId`：自定义提示词与角色绑定
- `memoryMode` / `memoryTurns`：记忆策略
- `sessionId`：当前会话 ID（空串表示尚未绑定，首次发消息时懒生成）

写入语义：

- `setConfig` 累积脏字段，防抖 600ms 批量 `PATCH /api/config`，避免高频写打满请求
- `PATCH` 字段级合并：标量覆盖、`models` 按 id upsert、其余数组整表替换，避免并发覆盖丢字段
- 页面隐藏/关闭时强制 flush 防抖队列，`keepalive` 保证卸载时请求仍能发出
- 后端 config / roles / sessions 文件均采用原子写入（临时文件 + `os.replace`），共享 [backend/store/_io.py](backend/store/_io.py)

### 角色存储

- 自定义角色保存在 `~/.moe-agent/roles.json`，内置角色定义在前端 [src/roles.ts](src/roles.ts)
- 启动时 `bootstrapRoles` 从后端拉取覆盖本地，远端为空时把本地缓存迁移上去
- `saveRoles` 双写 localStorage + 后端磁盘

## API 端点

后端主要提供以下接口：

- `GET /api/health`：健康检查
- `POST /api/test`：测试模型连通性
- `POST /api/chat`：SSE 流式聊天
- `GET /api/workspace/tree` / `subtree` / `read` / `write`：工作区文件操作
- `GET /api/web/fetch`：抓取网页内容
- `GET /api/messages` / `GET /api/sessions`：会话历史
- `GET /api/memory/usage` / `POST /api/memory/compress`：记忆管理
- `GET /api/config` / `PUT /api/config` / `PATCH /api/config`：配置读取 / 整体覆盖 / 字段级合并写入
- `GET /api/roles` / `PUT /api/roles`：自定义角色读写

## 后续计划

- `@` 提及补全（文件路径 / 技能名）
- Webview 拖拽调整大小
- 文件编辑器语法高亮
- 多会话管理（重命名、删除、导出）
- 技能市场与插件体系

## 许可证

MIT
