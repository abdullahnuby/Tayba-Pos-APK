import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'

export default defineConfig({
  // Server build serves nested routes (/shop/<slug>): assets must be
  // absolute. Offline/Capacitor builds keep relative paths for file use.
  base: process.env.VITE_API_MODE === 'server' ? '/' : './',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  optimizeDeps: { include: ['sql.js', '@tanstack/react-query', 'lucide-react', 'sonner', 'framer-motion'] },
})
