// P1-11: /download/kayan.apk redirects to a fixed Google Drive file.
// Anyone who can replace that Drive file could swap the APK silently,
// so the SHA-256 of the current build is published in the repo and
// served at /apk-sha256.txt for verification before/after download.
//
// Usage after building (and BEFORE uploading the new APK to Drive):
//   node scripts/apk-sha256.mjs path/to/kayan-pos.apk
// This rewrites public/apk-sha256.txt; commit it with the release so
// the published hash always matches the file behind the download link.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'

export function apkSha256Record(apkPath, bytes) {
  return {
    file: basename(apkPath),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
  }
}

export function formatApkSha256(record, recordedAt) {
  return [
    '# KAYAN POS Android APK — SHA-256 integrity record (P1-11)',
    '# Download: /download/kayan.apk (redirects to Google Drive)',
    '# Verify: sha256sum kayan-pos.apk  must equal the hash below.',
    '# Regenerate on every APK build/upload: node scripts/apk-sha256.mjs <apk>',
    `file: ${record.file}`,
    `sha256: ${record.sha256}`,
    `size_bytes: ${record.sizeBytes}`,
    `recorded_at: ${recordedAt}`,
    '',
  ].join('\n')
}

const isMain = process.argv[1]
  && resolve(process.argv[1]) === resolve(import.meta.filename)
if (isMain) {
  const apkPath = process.argv[2]
  if (!apkPath) {
    console.error('Usage: node scripts/apk-sha256.mjs path/to/kayan-pos.apk')
    process.exit(1)
  }
  const bytes = readFileSync(apkPath)
  if (!statSync(apkPath).isFile() || bytes.length === 0) {
    console.error(`Not a non-empty APK file: ${apkPath}`)
    process.exit(1)
  }
  const record = apkSha256Record(apkPath, bytes)
  const out = resolve(import.meta.dirname, '..', 'public', 'apk-sha256.txt')
  writeFileSync(out, formatApkSha256(record, new Date().toISOString()))
  console.log(`${record.sha256}  ${record.file} (${record.sizeBytes} bytes) -> ${out}`)
}
