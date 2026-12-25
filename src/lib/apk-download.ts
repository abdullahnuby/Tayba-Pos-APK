// Direct Android APK download for KAYAN POS.
//
// The APK is the Capacitor shell built in server mode
// (VITE_API_MODE=server, VITE_API_BASE_URL=https://kayan-pos.vercel.app),
// so it reads and writes the exact same production database as the web
// app — a sale rung up in the APK appears on the web immediately.
//
// The file itself is hosted on Google Drive (anyone-with-the-link).
// The button points at our own /download/kayan.apk path, which
// vercel.json redirects straight to Drive's file-download endpoint
// (confirm=t skips Drive's virus-scan interstitial for executables),
// so one tap downloads the APK immediately. Replacing the file
// content in Drive keeps the same file id, so the redirect — and
// this URL — stay valid across APK updates.
export const KAYAN_APK_DOWNLOAD_URL = '/download/kayan.apk'

/** True inside the installed Android APK (Capacitor native shell). */
export function isNativeShell(): boolean {
  return !!(globalThis as any).Capacitor?.isNativePlatform?.()
}

/**
 * Show the APK button everywhere it can be useful — Android phones and
 * desktops (to pass the file to a phone) — but not on iOS, where an APK
 * cannot install, and not inside the APK itself.
 */
export function shouldShowApkDownload(platform: string, nativeShell: boolean): boolean {
  if (nativeShell) return false
  if (platform === 'ios') return false
  return KAYAN_APK_DOWNLOAD_URL.length > 0
}
