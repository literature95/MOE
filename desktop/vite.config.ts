import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    // dist/ 同时容纳 tsc 产出的 backend/electron，vite 不能清空整个目录
    emptyOutDir: false,
    rollupOptions: {
      output: {
        // 拆分 chunk，避免单个 chunk 超过 1MB 触发 esbuild 大 stdin 临时文件
        manualChunks(id) {
          const p = id.replace(/\\/g, '/')
          if (p.includes('/node_modules/')) {
            if (/\/node_modules\/(react|react-dom|scheduler|react-is)\//.test(p)) return 'vendor-react'
            if (/\/node_modules\/lucide-react\//.test(p)) return 'vendor-icons'
            return 'vendor-other'
          }
          if (p.includes('/src/pages/')) return 'app-pages'
          if (p.includes('/src/components/')) return 'app-components'
          return undefined
        },
      },
    },
  },
})
