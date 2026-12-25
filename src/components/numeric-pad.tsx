import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Delete, RotateCcw, Check, X } from 'lucide-react'
import { playSound } from '@/lib/sounds'

export interface NumericPadRequest {
  value: string
  title?: string
  min?: string | number
  max?: string | number
  step?: string | number
  decimal?: boolean
  password?: boolean
  maxLength?: number
  onCommit: (value: string) => void
}

const EVENT_NAME = 'tayba:numeric-pad'
export const NUMERIC_PAD_CLOSED_EVENT = 'tayba:numeric-pad-closed'

export function openNumericPad(request: NumericPadRequest) {
  if (!request || typeof request.onCommit !== 'function') return
  window.dispatchEvent(new CustomEvent<NumericPadRequest>(EVENT_NAME, { detail: request }))
}

function normalize(raw: string, decimal: boolean, maxLength?: number) {
  let value = String(raw ?? '').replace(/[^0-9.]/g, '')
  if (!decimal) value = value.split('.')[0]
  if (decimal) {
    const [whole, ...rest] = value.split('.')
    value = `${whole}${rest.length ? `.${rest.join('')}` : ''}`
    if (value.startsWith('.')) value = `0${value}`
  }
  if (maxLength) value = value.slice(0, maxLength)
  return value
}

export function NumericPadProvider() {
  const [request, setRequest] = useState<NumericPadRequest | null>(null)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)

  // Refs are authoritative for touch/keyboard handlers. This avoids stale closures
  // when Android WebView batches rapid pointer events during a re-render.
  const requestRef = useRef<NumericPadRequest | null>(null)
  const draftRef = useRef('')
  const editingRef = useRef(false)
  const commitBusyRef = useRef(false)

  // Some Android WebViews still synthesize a 'click' event at the tapped screen
  // coordinates even after the triggering pointerdown called preventDefault().
  // Because confirming (or closing) the pad unmounts it immediately, that ghost
  // click lands on whatever element the page re-rendered into that exact spot —
  // e.g. tapping "تأكيد" on the quantity pad right over the cart list would
  // immediately "click through" onto the newly-added row's price-edit button.
  // Swallowing any click for a short window after we close fixes every numeric
  // pad flow at once, not just one call site.
  const suppressClicksUntilRef = useRef(0)

  useEffect(() => {
    const swallowGhostClick = (event: MouseEvent) => {
      if (Date.now() >= suppressClicksUntilRef.current) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
    window.addEventListener('click', swallowGhostClick, true)
    return () => window.removeEventListener('click', swallowGhostClick, true)
  }, [])

  const setDraftSafe = useCallback((next: string) => {
    draftRef.current = next
    setDraft(next)
  }, [])

  const setEditingSafe = useCallback((next: boolean) => {
    editingRef.current = next
    setEditing(next)
  }, [])

  const close = useCallback(() => {
    requestRef.current = null
    setRequest(null)
    setDraftSafe('')
    setEditingSafe(false)
    suppressClicksUntilRef.current = Date.now() + 400
    // Let screens that own a hardware barcode reader reclaim focus.
    window.setTimeout(() => window.dispatchEvent(new Event(NUMERIC_PAD_CLOSED_EVENT)), 0)
  }, [setDraftSafe, setEditingSafe])

  const press = useCallback((key: string) => {
    const active = requestRef.current
    if (!active) return
    playSound(key === '⌫' ? 'remove' : 'key', key)

    const current = draftRef.current
    const wasEditing = editingRef.current
    const decimal = !!active.decimal

    if (key === '⌫') {
      setDraftSafe(current.slice(0, -1))
      setEditingSafe(true)
      return
    }

    if (!wasEditing) {
      setEditingSafe(true)
      setDraftSafe(key === '.' ? (decimal ? '0.' : '') : normalize(key, decimal, active.maxLength))
      return
    }

    if (key === '.') {
      if (!decimal || current.includes('.')) return
      setDraftSafe(`${current || '0'}.`)
      return
    }

    setDraftSafe(normalize(current + key, decimal, active.maxLength))
  }, [setDraftSafe, setEditingSafe])

  const confirm = useCallback(() => {
    const active = requestRef.current
    if (!active || commitBusyRef.current) return

    const current = draftRef.current
    const min = active.min == null || active.min === '' ? undefined : Number(active.min)
    const max = active.max == null || active.max === '' ? undefined : Number(active.max)
    const parsed = current === '' || current === '.' ? null : Number(current)
    const valid = parsed !== null && Number.isFinite(parsed) &&
      (min === undefined || parsed >= min) &&
      (max === undefined || parsed <= max)

    if (!valid) { playSound('error'); return }
    playSound('success')

    const value = normalize(current === '.' ? '0' : current, !!active.decimal, active.maxLength)
    const callback = active.onCommit
    commitBusyRef.current = true
    close()
    try {
      callback(value)
    } finally {
      window.setTimeout(() => { commitBusyRef.current = false }, 0)
    }
  }, [close])

  useEffect(() => {
    const handleOpen = (event: Event) => {
      const detail = (event as CustomEvent<NumericPadRequest>).detail
      if (!detail || typeof detail.onCommit !== 'function') return
      requestRef.current = detail
      commitBusyRef.current = false
      setRequest(detail)
      setDraftSafe(normalize(detail.value == null ? '' : String(detail.value), !!detail.decimal, detail.maxLength))
      setEditingSafe(false)
    }

    window.addEventListener(EVENT_NAME, handleOpen as EventListener)
    return () => window.removeEventListener(EVENT_NAME, handleOpen as EventListener)
  }, [setDraftSafe, setEditingSafe])

  const decimal = !!request?.decimal
  const title = request?.title || 'إدخال رقم'
  const min = request?.min == null || request.min === '' ? undefined : Number(request.min)
  const max = request?.max == null || request.max === '' ? undefined : Number(request.max)
  const parsed = draft === '' || draft === '.' ? null : Number(draft)
  const canConfirm = parsed !== null && Number.isFinite(parsed) &&
    (min === undefined || parsed >= min) &&
    (max === undefined || parsed <= max)
  const display = request?.password ? '•'.repeat(Math.min(draft.length, 12)) : (draft || '0')
  const keys = useMemo(() => ['1','2','3','4','5','6','7','8','9', decimal ? '.' : '', '0', '⌫'], [decimal])

  useEffect(() => {
    if (!request) return

    const previousOverflow = document.body.style.overflow
    const previousTouchAction = document.body.style.touchAction
    const previousUserSelect = document.body.style.userSelect
    document.body.style.overflow = 'hidden'
    document.body.style.touchAction = 'none'
    document.body.style.userSelect = 'none'

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        confirm()
        return
      }
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault()
        press(event.key)
        return
      }
      if (decimal && event.key === '.') {
        event.preventDefault()
        press('.')
        return
      }
      if (event.key === 'Backspace' || event.key === 'Delete') {
        event.preventDefault()
        press('⌫')
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
      document.body.style.touchAction = previousTouchAction
      document.body.style.userSelect = previousUserSelect
    }
  }, [request, decimal, close, confirm, press])

  if (!request) return null

  return (
   <div
  data-slot="numeric-pad-root" data-sound="none" className="fixed inset-0 z-[2147483647] flex items-end justify-center overflow-x-hidden bg-black/55 p-3 sm:items-center"
  style={{ paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom, 0px))', overscrollBehavior: 'none', touchAction: 'none', WebkitUserSelect: 'none', pointerEvents: 'auto' }}
  role="presentation"
  onPointerDown={(event) => {
    // The keypad can be opened from inside a Radix Dialog. Radix's
    // DismissableLayer treats clicks outside the dialog as a dismissal,
    // so stop the pointer event here or the dialog will steal/close the
    // keypad on Android/WebView. The backdrop itself still closes the pad.
    event.stopPropagation()
    if (event.target === event.currentTarget) close()
  }}
  onClick={(event) => event.stopPropagation()}
>
      <div
        className="w-full min-w-0 max-w-[min(520px,100%)] overflow-hidden rounded-[2rem] border bg-background shadow-2xl"
        style={{ touchAction: 'manipulation', WebkitUserSelect: 'none' }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-muted-foreground">لوحة أرقام</p>
            <h2 className="break-words text-lg font-black">{title}</h2>
          </div>
          <button type="button" onPointerDown={(e) => { e.preventDefault(); close() }} className="flex size-12 items-center justify-center rounded-2xl border bg-muted/40 active:scale-95" aria-label="إغلاق">
            <X className="size-5" />
          </button>
        </div>

        <div className="px-5 pt-5">
          <div className="flex min-h-20 items-center justify-center rounded-3xl border-2 border-primary/20 bg-primary/[.03] px-4 text-center">
            <span dir="ltr" className={`max-w-full break-all font-black tracking-[0.18em] ${request.password ? 'text-3xl' : 'text-4xl'}`}>{display}</span>
          </div>
          {!canConfirm && draft !== '' && <p className="mt-2 text-center text-xs font-semibold text-destructive">القيمة خارج النطاق المسموح</p>}
          {request.max != null && <p className="mt-2 text-center text-[11px] text-muted-foreground">الحد الأقصى: {String(request.max)}</p>}
        </div>

        <div dir="ltr" className="grid grid-cols-3 gap-2.5 p-5 sm:gap-3">
          {keys.map((key, index) => key ? (
            <button
              key={key + index}
              type="button"
              onPointerDown={(event) => {
                event.preventDefault()
                press(key)
              }}
              className="flex h-16 min-w-0 items-center justify-center rounded-2xl border bg-card px-0 text-2xl font-black shadow-sm active:scale-[.97] sm:h-[72px] sm:text-3xl"
              style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
              aria-label={key === '⌫' ? 'حذف رقم' : key}
            >
              {key === '⌫' ? <Delete className="size-6 sm:size-7" /> : key}
            </button>
          ) : <div key={'empty'+index} className="h-16 sm:h-[72px]" aria-hidden />)}
        </div>

        <div className="grid grid-cols-2 gap-2 border-t bg-muted/20 p-4 sm:gap-3">
          <button type="button" onPointerDown={(e) => { e.preventDefault(); setDraftSafe(''); setEditingSafe(true) }} className="flex h-14 items-center justify-center gap-2 rounded-2xl border bg-background text-sm font-bold active:scale-[.98] sm:h-16" style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}>
            <RotateCcw className="size-5" /> مسح الكل
          </button>
          <button type="button" onPointerDown={(e) => { e.preventDefault(); confirm() }} disabled={!canConfirm} className="flex h-14 items-center justify-center gap-2 rounded-2xl bg-primary text-primary-foreground text-sm font-black disabled:opacity-40 active:scale-[.98] sm:h-16" style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}>
            <Check className="size-5" /> تأكيد
          </button>
        </div>
      </div>
    </div>
  )
}

export interface TouchNumericFieldProps {
  value: string | number | null | undefined
  onChange: (value: string) => void
  title?: string
  min?: string | number
  max?: string | number
  decimal?: boolean
  maxLength?: number
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function TouchNumericField({ value, onChange, title = 'إدخال رقم', min, max, decimal = false, maxLength, placeholder = '0', disabled = false, className = '' }: TouchNumericFieldProps) {
  const display = value === '' || value == null ? placeholder : String(value)
  return (
    <button
      type="button"
      disabled={disabled}
      onPointerDown={(event) => {
        event.preventDefault()
        openNumericPad({ value: value == null ? '' : String(value), title, min, max, decimal, maxLength, onCommit: onChange })
      }}
      className={`flex min-h-12 w-full items-center justify-center rounded-xl border bg-background px-3 text-center font-black tabular-nums active:scale-[.99] disabled:opacity-50 ${className}`}
      aria-label={title}
      style={{ touchAction: 'manipulation', WebkitTapHighlightColor: 'transparent' }}
    >
      {display}
    </button>
  )
}
 