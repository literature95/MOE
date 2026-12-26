import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import prettierConfig from 'eslint-config-prettier'

// ESLint 9 flat config
// 设计原则：抓真实 bug 的规则 → error；渐进改进 → warn；格式交给 Prettier
export default tseslint.config(
  // 全局忽略：构建产物、依赖、后端(Node.js，含 vendor/cbor)、注入脚本、技能资源
  {
    ignores: [
      'dist/**',
      'dist-package/**',
      'dist-package-*/**',
      '.eb-cache/**',
      '.tmp-build/**',
      'node_modules/**',
      'backend/**',
      'skills/**',
      'electron/webview-inject.ts',
      'electron/**/*.js',
    ],
  },

  // 基础 JS + TS 推荐规则
  js.configs.recommended,
  ...tseslint.configs.recommended,

  // React 前端源码
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser },
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },

  // Electron 主进程 / preload（TypeScript 源码，编译为 CommonJS .js；Node + 受限 browser 全局）
  {
    files: ['electron/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      // Electron 主进程/preload 合法使用 require() 加载 CommonJS 模块
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // 根目录配置文件（vite/postcss/tailwind 等，Node 环境）
  {
    files: ['*.config.{ts,js,mjs,cjs}', 'postcss.config.js', 'tailwind.config.js'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.node },
    },
  },

  // 根目录 Node 脚本（独立启动后端等，CommonJS + Node 全局）
  {
    files: ['start-backend.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // scripts/ 目录 Node 脚本（providers 生成器等，ESM + Node 全局量）
  {
    files: ['scripts/**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },

  // scripts/ 目录 CommonJS 脚本（electron-builder 签名钩子等）
  {
    files: ['scripts/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // 全局规则调整：贴合现有代码基线，避免噪声
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    rules: {
      // 禁止显式 any：所有 props/状态/返回类型已用精确 interface 替代
      '@typescript-eslint/no-explicit-any': 'error',
      // 未使用变量交由 TS 版本处理，忽略下划线前缀
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      // 现有代码有大量空 catch（预期静默），允许空 catch 块
      'no-empty': ['warn', { allowEmptyCatch: true }],
    },
  },

  // Prettier 兼容：放最后，关闭所有与 Prettier 冲突的格式化规则
  prettierConfig
)
