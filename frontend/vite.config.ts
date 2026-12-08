import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    fs: {
      allow: ['..'],
    },
    proxy: {
      '/api': process.env.TASKFLOW_API_PROXY_TARGET ?? 'http://127.0.0.1:3000',
    },
  },
})
