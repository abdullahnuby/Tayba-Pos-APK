import { describe, expect, it } from 'vitest'
import { KAYAN_APK_DOWNLOAD_URL, shouldShowApkDownload } from '../apk-download'

describe('APK download button visibility', () => {
  it('shows on Android and desktop web', () => {
    expect(shouldShowApkDownload('android', false)).toBe(KAYAN_APK_DOWNLOAD_URL.length > 0)
    expect(shouldShowApkDownload('desktop', false)).toBe(KAYAN_APK_DOWNLOAD_URL.length > 0)
  })

  it('hides on iOS, where an APK cannot install', () => {
    expect(shouldShowApkDownload('ios', false)).toBe(false)
  })

  it('hides inside the APK itself', () => {
    expect(shouldShowApkDownload('android', true)).toBe(false)
  })

  it('points at our direct-download path, not a preview page', () => {
    expect(KAYAN_APK_DOWNLOAD_URL).toBe('/download/kayan.apk')
  })
})
