import { describe, expect, it } from 'vitest'
import { parseVoiceInvoice } from '../voice-invoice'

describe('voice invoice commands', () => {
  it('adds items with quantity and unit', () => {
    expect(parseVoiceInvoice('اتنين براه حريمي عرض')).toEqual([
      { kind: 'add', query: 'براه حريمي عرض', quantity: 2, unit: 'piece' }])
    expect(parseVoiceInvoice('ضيف دستة شرابات أطفال')).toEqual([
      { kind: 'add', query: 'شرابات أطفال', quantity: 1, unit: 'dozen' }])
  })
  it('splits two items in one breath', () => {
    const a = parseVoiceInvoice('تلاتة بيجامة وواحد دفاية')
    expect(a).toHaveLength(2)
    expect(a[0]).toMatchObject({ kind: 'add', quantity: 3 })
    expect(a[1]).toMatchObject({ kind: 'add', quantity: 1 })
  })
  it('commands: undo, clear, total, finalize', () => {
    expect(parseVoiceInvoice('امسح آخر حاجة')).toEqual([{ kind: 'undo' }])
    expect(parseVoiceInvoice('امسح الكل')).toEqual([{ kind: 'clear' }])
    expect(parseVoiceInvoice('الإجمالي كام')).toEqual([{ kind: 'total' }])
    expect(parseVoiceInvoice('خلص كاش')).toEqual([{ kind: 'finalize', method: 'cash' }])
    expect(parseVoiceInvoice('اعمل الفاتورة فيزا')).toEqual([{ kind: 'finalize', method: 'card' }])
  })
})
