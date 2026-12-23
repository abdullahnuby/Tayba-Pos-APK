import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

/**
 * Emit precache-manifest.json (every hashed JS/CSS asset) and stamp the
 * service worker with a build version derived from the asset names.
 * Without this the SW precached only the HTML shell: first offline
 * reopen was a blank page, and a static sw.js never looked updated.
 */
function precachePlugin(): Plugin {
  let version = 'dev'
  return {
    name: 'kayan-precache',
    apply: 'build',
    generateBundle(_options, bundle) {
      // Precache only what an offline reopen needs to render and sell:
      // entry, vendor, shell, login and the POS section + CSS. Other
      // sections (reports, settings, storefront, local-mode sql.js) are
      // runtime-cached when actually visited — precaching everything
      // would make a storefront customer download the whole POS.
      const wanted = new Set<string>()
      const collect = (name: string) => {
        if (wanted.has(name)) return
        wanted.add(name)
        const chunk: any = (bundle as any)[name]
        for (const dep of chunk?.imports ?? []) collect(dep)
      }
      for (const [name, chunk] of Object.entries(bundle) as any) {
        if (chunk.isEntry) collect(name)
        if (/\.(css|woff2)$/.test(name)
          || /(^|\/)(app-shell|sales-section|login-section)-[^/]*\.js$/.test(name)) collect(name)
        // The camera scanner dynamically imports @zxing/library: that chunk
        // is not a static import of sales-section, so it was never
        // precached and the first offline camera scan failed to load it.
        const moduleIds = Object.keys(chunk.modules ?? {})
        if (moduleIds.some((id: string) => id.includes('@zxing'))) collect(name)
      }
      const urls = [...wanted]
        .filter((name) => /\.(js|css|woff2)$/.test(name))
        .map((name) => `/${name}`)
        .sort()
      version = createHash('sha256').update(urls.join('\n')).digest('hex').slice(0, 12)
      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify({ version, urls }),
      })
    },
    closeBundle() {
      const swSource = path.resolve(__dirname, 'public/sw.js')
      const swOut = path.resolve(__dirname, 'dist/sw.js')
      if (existsSync(swSource)) {
        writeFileSync(swOut, readFileSync(swSource, 'utf8').replaceAll('__BUILD_VERSION__', version))
      }
    },
  }
}

export default defineConfig({
  // Server build serves nested routes (/shop/<slug>): assets must be
  // absolute. Offline/Capacitor builds keep relative paths for file use.
  base: process.env.VITE_API_MODE === 'server' ? '/' : './',
  plugins: [react(), tailwindcss(), precachePlugin()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  optimizeDeps: { include: ['sql.js', '@tanstack/react-query', 'lucide-react', 'sonner', 'framer-motion'] },
  build: {
    // Route/section chunks are lazy-loaded; keep vendor code in stable
    // chunks so a small app change does not bust the whole cache.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react'
          if (id.includes('@tanstack')) return 'vendor-query'
          if (id.includes('lucide-react')) return 'vendor-icons'
          if (id.includes('framer-motion') || id.includes('motion-dom') || id.includes('motion-utils')) return 'vendor-motion'
          return undefined
        },
      },
    },
  },
})
