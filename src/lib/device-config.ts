export type DeviceConfig = { receiptPrinter: string; a4Printer: string; labelPrinter: string; drawerPrinter: string; scannerName: string; scannerMode: string }
export const DEVICE_CONFIG_DEFAULTS: DeviceConfig = { receiptPrinter: '', a4Printer: '', labelPrinter: '', drawerPrinter: '', scannerName: '', scannerMode: 'usb-hid-keyboard' }
export const DEVICE_CONFIG_KEY = 'kayan-device-config-v1'
export function getDeviceConfig(sharedDeviceConfig?: string | null): DeviceConfig {
  try {
    const local = localStorage.getItem(DEVICE_CONFIG_KEY)
    if (local) return { ...DEVICE_CONFIG_DEFAULTS, ...JSON.parse(local) }
    if (sharedDeviceConfig) {
      const migrated = { ...DEVICE_CONFIG_DEFAULTS, ...JSON.parse(sharedDeviceConfig) }
      localStorage.setItem(DEVICE_CONFIG_KEY, JSON.stringify(migrated))
      return migrated
    }
  } catch { /* defaults */ }
  return { ...DEVICE_CONFIG_DEFAULTS }
}
