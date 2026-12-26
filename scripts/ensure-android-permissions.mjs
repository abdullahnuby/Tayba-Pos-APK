// P2-13: the generated Capacitor Android project ships without the
// permissions KAYAN needs — CAMERA (barcode scan), RECORD_AUDIO
// (voice invoice / assistant / voice search) and INTERNET (the APK
// talks to https://kayan-pos.vercel.app). Run after `cap sync`;
// idempotent, so re-running on an already-patched manifest is a no-op.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const REQUIRED_ANDROID_PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.CAMERA',
  'android.permission.RECORD_AUDIO',
]

export function addAndroidPermissions(manifestXml) {
  const missing = REQUIRED_ANDROID_PERMISSIONS.filter(
    (perm) => !manifestXml.includes(`android:name="${perm}"`))
  if (!missing.length) return manifestXml
  const block = missing
    .map((perm) => `    <uses-permission android:name="${perm}" />`)
    .join('\n')
  if (!manifestXml.includes('<application')) {
    throw new Error('AndroidManifest.xml has no <application> tag to insert permissions before')
  }
  return manifestXml.replace('<application', `${block}\n\n    <application`, 1)
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === resolve(import.meta.filename)
if (isMain) {
  const manifestPath = resolve(
    process.argv[2] || 'android/app/src/main/AndroidManifest.xml')
  const before = readFileSync(manifestPath, 'utf8')
  const after = addAndroidPermissions(before)
  if (after !== before) writeFileSync(manifestPath, after)
  for (const perm of REQUIRED_ANDROID_PERMISSIONS) {
    if (!after.includes(`android:name="${perm}"`)) {
      throw new Error(`Failed to add ${perm} to ${manifestPath}`)
    }
  }
  console.log(`Android permissions verified in ${manifestPath}: `
    + REQUIRED_ANDROID_PERMISSIONS.join(', '))
}
