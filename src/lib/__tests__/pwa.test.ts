import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectInstallPlatform, installInstructions, isStandaloneDisplay } from '../pwa'

const root = process.cwd()

describe('pwa install helpers', () => {
  it('detects iPhone, iPadOS-as-Mac, Android and desktop', () => {
    expect(detectInstallPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('ios')
    expect(detectInstallPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe('ios')
    expect(detectInstallPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe('desktop')
    expect(detectInstallPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe('android')
    expect(detectInstallPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('desktop')
    expect(detectInstallPlatform('')).toBe('other')
  })

  it('gives manual steps for every platform (iOS has no install prompt)', () => {
    for (const platform of ['ios', 'android', 'desktop', 'other'] as const) {
      expect(installInstructions(platform).length).toBeGreaterThanOrEqual(3)
    }
    expect(installInstructions('ios').join(' ')).toContain('الشاشة الرئيسية')
  })

  it('recognises an already-installed app', () => {
    expect(isStandaloneDisplay({ displayModeStandalone: true })).toBe(true)
    expect(isStandaloneDisplay({ displayModeStandalone: false, navigatorStandalone: true })).toBe(true)
    expect(isStandaloneDisplay({ displayModeStandalone: false })).toBe(false)
  })
})

describe('pwa manifest and service worker contract', () => {
  const manifest = JSON.parse(readFileSync(resolve(root, 'public/manifest.webmanifest'), 'utf8'))
  const sw = readFileSync(resolve(root, 'public/sw.js'), 'utf8')
  const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8')

  it('manifest is installable: name, standalone, start_url, 192+512+maskable icons', () => {
    expect(manifest.name).toContain('KAYAN')
    expect(manifest.short_name).toBeTruthy()
    expect(manifest.display).toBe('standalone')
    expect(manifest.start_url).toBeTruthy()
    expect(manifest.scope).toBe('/')
    const sizes = manifest.icons.map((icon: { sizes: string }) => icon.sizes)
    expect(sizes).toContain('192x192')
    expect(sizes).toContain('512x512')
    expect(manifest.icons.some((icon: { purpose: string }) => icon.purpose === 'maskable')).toBe(true)
    for (const icon of manifest.icons) {
      expect(existsSync(resolve(root, 'public', icon.src.replace(/^\//, ''))), icon.src).toBe(true)
    }
    for (const shot of manifest.screenshots) {
      expect(existsSync(resolve(root, 'public', shot.src.replace(/^\//, ''))), shot.src).toBe(true)
    }
  })

  it('index.html links the manifest, apple icon and splash screens', () => {
    expect(indexHtml).toContain('rel="manifest"')
    expect(indexHtml).toContain('/icons/apple-touch-icon.png')
    expect(indexHtml).toContain('apple-touch-startup-image')
    expect(indexHtml).toContain('apple-mobile-web-app-title')
  })

  it('service worker never caches the API and is network-first for pages', () => {
    expect(sw).toContain("url.pathname.startsWith('/api/')")
    expect(sw).toContain('networkFirstNavigation')
    expect(sw).toContain("request.method !== 'GET'")
    // Updates wait for the seller instead of swapping the UI mid-sale.
    expect(sw).toContain('SKIP_WAITING')
    const installHandler = sw.slice(sw.indexOf("addEventListener('install'"), sw.indexOf("addEventListener('activate'"))
    expect(installHandler).not.toContain('self.skipWaiting')
  })
})
