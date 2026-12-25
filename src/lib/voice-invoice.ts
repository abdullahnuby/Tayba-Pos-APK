// Voice invoice parsing (Egyptian Arabic) for the KAYAN assistant.
// Pure functions so the command grammar is unit-testable without a mic.
//
// Examples:
//   «اتنين براه حريمي عرض»          → add 2 pieces
//   «ضيف دستة شرابات أطفال»         → add 1 dozen
//   «تلاتة بيجامة وواحد دفاية»      → two adds in one breath
//   «امسح آخر حاجة»                 → undo last line
//   «الإجمالي كام»                  → speak total
//   «خلص كاش» / «اعمل الفاتورة»     → finalize (cash)
//   «امسح الكل»                     → clear draft
import { normalizeArabic, parseVoiceCommand } from './voice-search'

export type VoiceInvoiceAction =
  | { kind: 'add'; query: string; quantity: number; unit: 'piece' | 'quarter' | 'half' | 'dozen' }
  | { kind: 'undo' }
  | { kind: 'clear' }
  | { kind: 'total' }
  | { kind: 'finalize'; method: 'cash' | 'card' }
  | { kind: 'unknown'; transcript: string }

const NUMBER_START = /^(واحد|واحدة|اتنين|اثنين|تنين|تلاتة|ثلاثة|اربعة|أربعة|خمسة|ستة|سبعة|تمانية|ثمانية|تسعة|عشرة|دستة|دسته|نص|نصف|ربع|ضيف|زود|هات|\d+)(\s|$)/

const FILLER = /^(ممم+|اه+|ايوه|تمام|طيب|يعني|كده|خلاص|ماشي|اوك|ok|الجو|النهارده حلو)$/

export function parseVoiceInvoice(raw: string): VoiceInvoiceAction[] {
  // Arabic-Indic digits («٣ شرابات») speak the same as Western digits.
  const text = raw.trim()
    .replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace(/[۰-۹]/g, (c) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)))
  if (!text) return []
  const norm = normalizeArabic(text)

  if (/(امسح|شيل|احذف).*(اخر|الاخير)/.test(norm) || norm === 'تراجع') return [{ kind: 'undo' }]
  if (/(امسح|شيل|احذف).*(الكل|كله|الفاتوره)/.test(norm) || /ابدأ من الاول|ابدا من الاول/.test(norm)) return [{ kind: 'clear' }]
  if (/الاجمالي|المجموع|الحساب كام|كام كده/.test(norm)) return [{ kind: 'total' }]
  if (/خلص|اعمل الفاتوره|اقفل الفاتوره|انهي|تمام كده|كاش|نقدي|فيزا|كارت/.test(norm)
    && !/ضيف|زود/.test(norm)) {
    return [{ kind: 'finalize', method: /فيزا|كارت/.test(norm) ? 'card' : 'cash' }]
  }

  // Split one breath into items: «اتنين بيجامة وواحد دفاية» / «بيجامة، شراب»
  const segments = text
    .split(/\s*(?:،|,|وبعدين|وبعدها|وكمان)\s*/)
    .flatMap(seg => {
      const parts: string[] = []
      let rest = seg.trim()
      while (rest) {
        const m = rest.match(/\s+و(?=\S)/)
        if (!m || m.index === undefined) { parts.push(rest); break }
        const tail = rest.slice(m.index + 2).trim()
        if (NUMBER_START.test(tail)) {
          parts.push(rest.slice(0, m.index).trim())
          rest = tail
        } else { parts.push(rest); break }
      }
      return parts
    })
    .map(s => s.trim())
    .filter(Boolean)

  const actions: VoiceInvoiceAction[] = []
  for (const seg of segments) {
    const parsed = parseVoiceCommand(seg)
    if (!parsed.query || FILLER.test(normalizeArabic(seg))
      || /^(ضيف|زود|هات|عايز|عاوز)$/.test(normalizeArabic(seg))
      || /^(دسته|دستة|نص|ربع|واحد|اتنين|تلاته|تلاتة)$/.test(normalizeArabic(seg))) {
      actions.push({ kind: 'unknown', transcript: seg })
      continue
    }
    actions.push({ kind: 'add', query: parsed.query, quantity: parsed.quantity, unit: parsed.unit })
  }
  return actions.length ? actions : [{ kind: 'unknown', transcript: text }]
}

export const UNIT_FACTOR = { piece: 1, quarter: 3, half: 6, dozen: 12 } as const
export const UNIT_LABEL = { piece: 'قطعة', quarter: 'ربع دستة', half: 'نص دستة', dozen: 'دستة' } as const
