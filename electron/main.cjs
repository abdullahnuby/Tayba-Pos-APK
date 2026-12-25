const { app, BrowserWindow, Menu, shell, ipcMain, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { buildMachineId, getStatus, activateWithKey } = require('./license.cjs')
const { listWindowsPrinters, rawPrint } = require('./device.cjs')

const isDev = !app.isPackaged
const appIconPath = process.platform === 'win32'
  ? path.join(__dirname, '..', 'resources', 'icon.ico')
  : path.join(__dirname, '..', 'resources', 'icon.png')

const licenseDir = () => app.getPath('userData')
const anchorFile = () => path.join(licenseDir(), '.tayba-anchor')
const licenseFile = () => path.join(licenseDir(), '.tayba-license')
const trialFile = () => path.join(licenseDir(), '.tayba-trial')
const backupDir = () => path.join(licenseDir(), 'backups')

function getOrCreateAnchor() {
  try { return fs.readFileSync(anchorFile(), 'utf8').trim() } catch {
    const anchor = crypto.randomUUID()
    try { fs.mkdirSync(licenseDir(), { recursive: true }); fs.writeFileSync(anchorFile(), anchor, 'utf8') } catch { /* best effort */ }
    return anchor
  }
}

function getMachineId() { return buildMachineId(getOrCreateAnchor()) }
function getLicenseStatus() { return getStatus({ licenseFile: licenseFile(), trialFile: trialFile(), machineId: getMachineId() }) }

ipcMain.handle('license:get-status', () => getLicenseStatus())
ipcMain.handle('license:get-saved-code', () => {
  try { return JSON.parse(fs.readFileSync(licenseFile(), 'utf8')).key || null } catch { return null }
})
ipcMain.handle('license:activate-with-key', (_event, key) => activateWithKey(key, { licenseFile: licenseFile(), machineId: getMachineId() }))


function safeBackupName(name) {
  const fallback = `tayba-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`
  const candidate = typeof name === 'string' ? path.basename(name) : ''
  return /^tayba-backup-[0-9TZ._-]+\.sqlite$/i.test(candidate) ? candidate : fallback
}

ipcMain.handle('backup:save', (_event, payload) => {
  if (!payload || !payload.bytes) throw new Error('بيانات النسخة الاحتياطية غير صالحة')
  const bytes = Buffer.from(payload.bytes)
  if (bytes.length < 100 || bytes.subarray(0, 16).toString('utf8') !== 'SQLite format 3\u0000') {
    throw new Error('ملف النسخة الاحتياطية ليس SQLite صالحًا')
  }
  fs.mkdirSync(backupDir(), { recursive: true })
  const filename = safeBackupName(payload.filename)
  const target = path.join(backupDir(), filename)
  fs.writeFileSync(target, bytes, { flag: 'wx' })
  return { filename, path: target, size: bytes.length }
})

// "Save as": the user picks the folder and file name in a native dialog.
// Returns { canceled: true } when the dialog is dismissed, otherwise the real
// path that was written and its verified size.
ipcMain.handle('backup:save-as', async (event, payload) => {
  if (!payload || !payload.bytes) throw new Error('بيانات النسخة الاحتياطية غير صالحة')
  const bytes = Buffer.from(payload.bytes)
  if (bytes.length < 100 || bytes.subarray(0, 16).toString('utf8') !== 'SQLite format 3\u0000') {
    throw new Error('ملف النسخة الاحتياطية ليس SQLite صالحًا')
  }
  const suggested = safeBackupName(payload.filename)
  const owner = BrowserWindow.fromWebContents(event.sender) || undefined
  const result = await dialog.showSaveDialog(owner, {
    title: 'اختر مكان حفظ النسخة الاحتياطية',
    defaultPath: path.join(app.getPath('documents'), suggested),
    buttonLabel: 'حفظ النسخة',
    filters: [{ name: 'SQLite database', extensions: ['sqlite', 'db'] }],
  })
  if (result.canceled || !result.filePath) return { canceled: true }
  fs.writeFileSync(result.filePath, bytes)
  const written = fs.statSync(result.filePath).size
  if (written !== bytes.length) throw new Error('لم يكتمل حفظ الملف، أعد المحاولة أو اختر مكانًا آخر')
  return { canceled: false, filename: path.basename(result.filePath), path: result.filePath, size: written }
})

ipcMain.handle('backup:list', () => {
  fs.mkdirSync(backupDir(), { recursive: true })
  return fs.readdirSync(backupDir(), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^tayba-backup-.*\.sqlite$/i.test(entry.name))
    .map((entry) => {
      const fullPath = path.join(backupDir(), entry.name)
      const stat = fs.statSync(fullPath)
      return { filename: entry.name, size: stat.size, createdAt: stat.birthtime.toISOString(), updatedAt: stat.mtime.toISOString() }
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
})

ipcMain.handle('backup:delete', (_event, filename) => {
  const safeName = safeBackupName(filename)
  const target = path.join(backupDir(), safeName)
  if (!fs.existsSync(target)) throw new Error('النسخة الاحتياطية غير موجودة')
  fs.unlinkSync(target)
  return { ok: true }
})

ipcMain.handle('backup:open-folder', () => {
  fs.mkdirSync(backupDir(), { recursive: true })
  shell.openPath(backupDir())
  return backupDir()
})



ipcMain.handle('devices:list-printers', async () => listWindowsPrinters())

ipcMain.handle('devices:print-html', async (_event, payload) => {
  const name = String(payload?.printerName || '').trim()
  if (!name) throw new Error('اختر طابعة أولاً')
  const mode = payload?.mode === 'a4' ? 'a4' : payload?.mode === 'label' ? 'label' : 'receipt'
  const htmlBody = String(payload?.html || '').slice(0, 250000)
  if (!htmlBody) throw new Error('محتوى الطباعة فارغ')
  // Label jobs carry their paper size: a silent print with no page size
  // lays the 35×25 label out on the driver's default paper, and the
  // XP-233B then feeds and splits it across two stickers. Clamp to a
  // sane label range so a bad stored profile cannot ask for 0 mm.
  const labelW = Math.min(300, Math.max(10, Number(payload?.page?.w) || 35))
  const labelH = Math.min(300, Math.max(10, Number(payload?.page?.h) || 25))
  const bw = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  const pageCss = mode === 'a4' ? 'A4' : mode === 'label' ? `${labelW}mm ${labelH}mm` : '80mm auto'
  const marginCss = mode === 'a4' ? '12mm' : mode === 'label' ? '0' : '3mm'
  // Label documents are complete documents with their own @page rule;
  // wrapping them would put that rule inside <body> where it is ignored.
  const isDocument = /^\s*(<!doctype|<html)/i.test(htmlBody)
  const html = isDocument
    ? htmlBody
    : '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>@page{size:' + pageCss + ';margin:' + marginCss + '}body{margin:0;color:#111;font-size:12px;font-family:Arial,sans-serif}</style></head><body>' + htmlBody + '</body></html>'
  await new Promise((resolve, reject) => {
    bw.webContents.once('did-finish-load', resolve)
    bw.webContents.once('did-fail-load', (_e, code, desc) => reject(new Error(desc || String(code))))
    bw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  })
  try {
    const printOptions = { deviceName: name, silent: true, printBackground: true }
    if (mode === 'label') {
      // Microns, as Electron's print() expects.
      printOptions.pageSize = { width: Math.round(labelW * 1000), height: Math.round(labelH * 1000) }
      printOptions.margins = { marginType: 'none' }
      printOptions.scaleFactor = 100
    }
    await new Promise((resolve, reject) => bw.webContents.print(printOptions, success => success ? resolve() : reject(new Error('فشلت مهمة الطباعة'))))
  } finally { bw.destroy() }
  return { ok: true }
})

ipcMain.handle('devices:print-test', async (_event, payload) => {
  const name = String(payload?.printerName || '').trim()
  if (!name) throw new Error('اختر طابعة أولاً')
  const mode = payload?.mode === 'a4' ? 'a4' : 'receipt'
  const text = mode === 'a4'
    ? '<h1>KAYAN POS</h1><p>اختبار طباعة A4 ناجح.</p><p>التاريخ: ' + new Date().toLocaleString('ar-EG') + '</p>'
    : '<div style="width:72mm;font-family:Arial,sans-serif;text-align:center"><h2 style="margin:0">KAYAN</h2><p>اختبار طباعة الإيصال</p><p>' + new Date().toLocaleString('ar-EG') + '</p><hr/><p>هذه طباعة اختبار من KAYAN POS</p></div>'
  const bw = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
  await new Promise((resolve, reject) => {
    bw.webContents.once('did-finish-load', resolve)
    bw.webContents.once('did-fail-load', (_e, code, desc) => reject(new Error(desc || String(code))))
    const html = '<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>@page{size:' + (mode === 'a4' ? 'A4' : '80mm auto') + ';margin:' + (mode === 'a4' ? '12mm' : '3mm') + '}body{margin:0;color:#111;font-size:12px}</style></head><body>' + text + '</body></html>'
    bw.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  })
  try {
    await new Promise((resolve, reject) => bw.webContents.print({ deviceName: name, silent: true, printBackground: true }, success => success ? resolve() : reject(new Error('فشلت مهمة الطباعة'))))
  } finally { bw.destroy() }
  return { ok: true }
})

// Raw TSPL label job: the printer's own firmware sets the 35×25 sticker
// (SIZE/GAP in the job), so the Windows driver's paper form, Chrome's
// print dialog and its USER paper are all out of the picture.
ipcMain.handle('devices:print-tspl', async (_event, payload) => {
  const name = String(payload?.printerName || '').trim()
  if (!name) throw new Error('اختر طابعة الملصقات أولاً')
  const data64 = String(payload?.data || '')
  if (!data64) throw new Error('مهمة الطباعة فاضية')
  const bytes = Buffer.from(data64, 'base64')
  if (bytes.length < 8 || bytes.length > 4 * 1024 * 1024) throw new Error('حجم مهمة الطباعة غير صالح')
  return rawPrint(name, bytes)
})

ipcMain.handle('devices:open-drawer', async (_event, printerName) => {
  const name = String(printerName || '').trim()
  if (!name) throw new Error('اختر طابعة الإيصال أولاً')
  const pulse = Buffer.from([0x1b, 0x70, 0x00, 0x32, 0x32])
  return rawPrint(name, pulse)
})

function createWindow() {
  const win = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#ffffff',
    icon: appIconPath,
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })

  Menu.setApplicationMenu(null)
  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }

  // Navigation guard: the IPC bridge (print/drawer/backup) must only ever
  // serve the bundled app, never a remote page navigated into the window.
  win.webContents.on('will-navigate', (event, url) => {
    const dev = isDev && process.env.VITE_DEV_SERVER_URL && url.startsWith(process.env.VITE_DEV_SERVER_URL)
    if (!dev && !url.startsWith('file://')) event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) { shell.openExternal(url); return { action: 'deny' } }
    return { action: 'allow' }
  })
}

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
