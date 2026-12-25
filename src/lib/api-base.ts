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

export function apiUrl(path: string): string {
  const base = import.meta.env.VITE_API_BASE_URL as string | undefined
  if (!base || typeof location === 'undefined') return path
  return resolveApiUrl(path, base, location.origin)
}
