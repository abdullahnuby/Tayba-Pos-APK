// Absolute API base for the bundled Capacitor shell. The APK is built
// with VITE_API_MODE=server and VITE_API_BASE_URL=https://kayan-pos.vercel.app
// so every /api/* call hits the same production database as the web app
// instead of a separate on-device database. On the web the base is empty
// and requests stay same-origin.
export function resolveApiUrl(
  input: string,
  apiBase: string | undefined,
  origin: string,
): string {
  if (!apiBase) return input
  let url: URL
  try {
    url = new URL(input, origin)
  } catch {
    return input
  }
  if (url.origin !== origin || !url.pathname.startsWith('/api/')) return input
  return new URL(url.pathname + url.search, apiBase).href
}

// The GitHub Actions APK build cannot set VITE_API_MODE (the workflow
// file is not editable through the connector), so a native Capacitor
// shell must select server mode at runtime by itself. Web and Electron
// keep the build-time mode.
export const PRODUCTION_API_BASE = 'https://kayan-pos.vercel.app'
export function runtimeServerMode(envMode: string | undefined, isNative: boolean): boolean {
  return envMode === 'server' || isNative
}
export function runtimeApiBase(envBase: string | undefined, isNative: boolean): string | undefined {
  return envBase || (isNative ? PRODUCTION_API_BASE : undefined)
}

export function apiUrl(path: string): string {
  if (typeof location === 'undefined') return path
  const isNative = !!(globalThis as any).Capacitor?.isNativePlatform?.()
  const base = runtimeApiBase(import.meta.env.VITE_API_BASE_URL, isNative)
  if (!base) return path
  return resolveApiUrl(path, base, location.origin)
}
