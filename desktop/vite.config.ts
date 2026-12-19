import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    // dist/ 同时容纳 tsc 产出的 backend/electron，vite 不能清空整个目录
    emptyOutDir: false,
  },
})
