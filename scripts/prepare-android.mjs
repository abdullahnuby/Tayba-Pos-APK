import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const run = (cmd, args) => {
  console.log(`\\n> ${cmd} ${args.join(' ')}`)
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32',
    env: { ...process.env, VITE_API_MODE: 'server', VITE_API_BASE_URL: 'https://kayan-pos.vercel.app' } })
}

if (!existsSync(resolve(root, 'node_modules'))) {
  run('npm', ['install'])
}

run('npm', ['run', 'build'])

if (!existsSync(resolve(root, 'android'))) {
  run('npx', ['cap', 'add', 'android'])
}

run('npx', ['cap', 'sync', 'android'])
run('npx', ['capacitor-assets', 'generate', '--android'])
run('npx', ['cap', 'sync', 'android'])
run(process.execPath, ['scripts/force-android-launcher-icon.mjs'])
run(process.execPath, ['scripts/ensure-android-permissions.mjs'])
console.log('\\nAndroid project is ready. Open it with: npx cap open android')
