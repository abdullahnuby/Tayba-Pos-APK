// KAYAN sound feedback — every button speaks, on desktop and mobile.
//
// All sounds are synthesized with WebAudio (no audio files to download,
// works offline inside the APK/PWA). Each action family has its own
// timbre, and plain buttons get a pitch derived from their label so
// different buttons literally sound different, while the same button
// always sounds the same.
//
//   tap      plain button (pitch varies per button label)
//   nav      sidebar / bottom-bar / tab navigation
//   key      numeric pad keys
//   toggle   switches and checkboxes
//   add      item added to cart / list
//   remove   item removed / deleted
//   barcode  successful barcode scan (classic scanner beep)
//   scanError barcode not found / rejected
//   success  success toast (save, login, …)
//   error    error toast
//   warning  warning toast
//   cash     sale completed (cash-register-ish chime)
//   print    printing started
//   notify   new alert / notification
//
// Toggle: localStorage 'kayan-sounds' = 'off' silences everything.
// Default is ON. A header speaker button flips it (see app-shell).

export type SoundName =
  | 'tap' | 'nav' | 'key' | 'toggle' | 'add' | 'remove'
  | 'barcode' | 'scanError' | 'success' | 'error' | 'warning'
  | 'cash' | 'print' | 'notify' | 'assistant'

const STORAGE_KEY = 'kayan-sounds'
let ctx: AudioContext | null = null
let master: GainNode | null = null
let installed = false
const listeners = new Set<(on: boolean) => void>()
let suppressToastUntil = 0

/** A specific sound already played for this action; skip the toast chime. */
export function suppressToastSoundOnce() { suppressToastUntil = Date.now() + 1200 }

export function soundsEnabled(): boolean {
  try { return localStorage.getItem(STORAGE_KEY) !== 'off' } catch { return true }
}

export function setSoundsEnabled(on: boolean) {
  try { localStorage.setItem(STORAGE_KEY, on ? 'on' : 'off') } catch { /* private mode */ }
  listeners.forEach(fn => { try { fn(on) } catch { /* ignore */ } })
  if (on) playSound('toggle')
}

export function onSoundsChange(fn: (on: boolean) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

function audio(): AudioContext | null {
  if (typeof window === 'undefined') return null
  try {
    if (!ctx) {
      const AC = window.AudioContext || (window as any).webkitAudioContext
      if (!AC) return null
      ctx = new AC()
      master = ctx.createGain()
      master.gain.value = 0.5
      master.connect(ctx.destination)
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
    return ctx
  } catch { return null }
}

type Note = { f: number; t?: number; d: number; type?: OscillatorType; g?: number; slide?: number }

function tone(notes: Note[]) {
  const c = audio()
  if (!c || !master) return
  const start = c.currentTime
  for (const n of notes) {
    const osc = c.createOscillator()
    const gain = c.createGain()
    osc.type = n.type ?? 'sine'
    const t0 = start + (n.t ?? 0)
    osc.frequency.setValueAtTime(n.f, t0)
    if (n.slide) osc.frequency.exponentialRampToValueAtTime(Math.max(40, n.slide), t0 + n.d)
    const peak = n.g ?? 0.16
    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.008)
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.d)
    osc.connect(gain).connect(master)
    osc.start(t0)
    osc.stop(t0 + n.d + 0.02)
  }
}

// Deterministic per-button pitch: same label → same note, different
// buttons land on different steps of a pentatonic scale (always pleasant).
const SCALE = [0, 2, 4, 7, 9, 12, 14, 16]
function labelPitch(label: string): number {
  let h = 0
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) >>> 0
  const step = SCALE[h % SCALE.length]
  return 520 * Math.pow(2, step / 12)
}

export function playSound(name: SoundName, label = '') {
  if (!soundsEnabled()) return
  try {
    switch (name) {
      case 'tap': {
        const f = label ? labelPitch(label) : 620
        tone([{ f, d: 0.07, type: 'triangle', g: 0.12, slide: f * 0.82 }])
        break
      }
      case 'nav':
        tone([
          { f: 440, d: 0.06, type: 'triangle', g: 0.1 },
          { f: 660, t: 0.045, d: 0.08, type: 'triangle', g: 0.1 },
        ])
        break
      case 'key': {
        const digit = parseInt(label, 10)
        const f = Number.isFinite(digit) ? 600 + digit * 45 : 700
        tone([{ f, d: 0.05, type: 'square', g: 0.045 }])
        break
      }
      case 'toggle':
        tone([
          { f: 520, d: 0.05, type: 'sine', g: 0.12, slide: 780 },
        ])
        break
      case 'add':
        tone([
          { f: 660, d: 0.07, type: 'triangle', g: 0.16 },
          { f: 990, t: 0.06, d: 0.11, type: 'triangle', g: 0.16 },
        ])
        break
      case 'remove':
        tone([{ f: 520, d: 0.14, type: 'triangle', g: 0.14, slide: 260 }])
        break
      case 'barcode':
        // Classic scanner beep.
        tone([{ f: 1568, d: 0.11, type: 'square', g: 0.07 }])
        break
      case 'scanError':
        tone([
          { f: 220, d: 0.11, type: 'square', g: 0.07 },
          { f: 220, t: 0.14, d: 0.11, type: 'square', g: 0.07 },
        ])
        break
      case 'success':
        tone([
          { f: 784, d: 0.09, type: 'sine', g: 0.14 },
          { f: 1047, t: 0.08, d: 0.14, type: 'sine', g: 0.14 },
        ])
        break
      case 'error':
        tone([
          { f: 196, d: 0.16, type: 'sawtooth', g: 0.06 },
          { f: 185, t: 0.1, d: 0.18, type: 'sawtooth', g: 0.06 },
        ])
        break
      case 'warning':
        tone([
          { f: 880, d: 0.09, type: 'triangle', g: 0.13 },
          { f: 880, t: 0.13, d: 0.09, type: 'triangle', g: 0.13 },
        ])
        break
      case 'cash':
        // Little register chime: coin arpeggio.
        tone([
          { f: 1319, d: 0.08, type: 'sine', g: 0.15 },
          { f: 1568, t: 0.07, d: 0.08, type: 'sine', g: 0.15 },
          { f: 2093, t: 0.14, d: 0.2, type: 'sine', g: 0.15 },
        ])
        break
      case 'print':
        tone([
          { f: 392, d: 0.06, type: 'square', g: 0.05 },
          { f: 392, t: 0.09, d: 0.06, type: 'square', g: 0.05 },
          { f: 523, t: 0.18, d: 0.1, type: 'square', g: 0.05 },
        ])
        break
      case 'assistant':
        // The floating assistant has its own two-note signature.
        tone([
          { f: 880, d: 0.08, type: 'sine', g: 0.14 },
          { f: 1175, t: 0.07, d: 0.13, type: 'sine', g: 0.14 },
          { f: 1568, t: 0.16, d: 0.1, type: 'triangle', g: 0.08 },
        ])
        break
      case 'notify':
        tone([
          { f: 1047, d: 0.1, type: 'sine', g: 0.13 },
          { f: 784, t: 0.11, d: 0.16, type: 'sine', g: 0.13 },
        ])
        break
    }
    // Short haptic tick on phones alongside the sound (no-op on desktop).
    if (name === 'barcode' || name === 'add' || name === 'cash') {
      try { navigator.vibrate?.(name === 'cash' ? [18, 40, 18] : 14) } catch { /* ignore */ }
    }
  } catch { /* sound is feedback only, never break the action */ }
}

function classify(el: HTMLElement): { name: SoundName; label: string } | null {
  const explicit = el.closest<HTMLElement>('[data-sound]')
  if (explicit) {
    const v = explicit.dataset.sound as SoundName | 'none'
    if (v === 'none') return null
    return { name: v, label: (explicit.textContent || '').trim().slice(0, 40) }
  }
  const btn = el.closest<HTMLElement>(
    'button, [role="button"], [role="tab"], [role="switch"], [role="menuitem"], a[href], summary, input[type="checkbox"], input[type="radio"]',
  )
  if (!btn) return null
  if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') return null
  const label = (btn.getAttribute('aria-label') || btn.textContent || '').trim().slice(0, 40)
  if (btn.getAttribute('role') === 'switch' || btn instanceof HTMLInputElement) return { name: 'toggle', label }
  if (btn.getAttribute('role') === 'tab' || btn.closest('nav, [data-nav]')) return { name: 'nav', label }
  if (/حذف|مسح|إزالة|شيل/.test(label)) return { name: 'remove', label }
  if (/طباعة|اطبع/.test(label)) return { name: 'print', label }
  if (/^\+|إضافة|ضيف|أضف/.test(label)) return { name: 'add', label }
  return { name: 'tap', label }
}

/**
 * One global listener: every button in the app gets its sound without
 * touching hundreds of call sites. Specific actions (add to cart,
 * barcode, sale) call playSound() directly for their own timbre.
 * Toasts are observed so success/error/warning speak everywhere too.
 */
export function installGlobalSounds() {
  if (installed || typeof document === 'undefined') return
  installed = true
  document.addEventListener('pointerdown', e => {
    const target = e.target as HTMLElement | null
    if (!target?.closest) return
    const hit = classify(target)
    if (hit) playSound(hit.name, hit.label)
  }, { capture: true, passive: true })

  // Sonner toasts: data-type = success | error | warning | info.
  const seen = new WeakSet<Element>()
  const observer = new MutationObserver(mutations => {
    for (const m of mutations) {
      m.addedNodes.forEach(node => {
        if (!(node instanceof HTMLElement)) return
        const toasts = node.matches?.('[data-sonner-toast]')
          ? [node]
          : Array.from(node.querySelectorAll?.('[data-sonner-toast]') ?? [])
        for (const t of toasts) {
          if (seen.has(t)) continue
          seen.add(t)
          if (Date.now() < suppressToastUntil) continue
          const type = t.getAttribute('data-type')
          if (type === 'success') playSound('success')
          else if (type === 'error') playSound('error')
          else if (type === 'warning') playSound('warning')
          else if (type === 'info') playSound('notify')
        }
      })
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
}
