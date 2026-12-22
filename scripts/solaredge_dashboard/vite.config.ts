import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: ['solaredge-dashboard'],
    proxy: {
      '/solaredge-api': {
        target: 'https://monitoringapi.solaredge.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/solaredge-api/, '')
      },
      '/weather-station': {
        target: 'http://weather34:80',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/weather-station/, '')
      }
    }
  }
})
