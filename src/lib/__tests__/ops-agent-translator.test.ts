import { describe, it, expect } from 'vitest'
import { translateOpsQuestion, productMatchScore, isYesterday } from '../ops-agent-translator'

describe('ops agent translator (layer 3, rules first)', () => {
  it('routes Egyptian shop questions to the right tool', () => {
    expect(translateOpsQuestion('بيعنا كام النهارده؟').tool).toBe('sales_summary')
    expect(translateOpsQuestion('مبيعات كل مخزن آخر 30 يوم؟').tool).toBe('warehouse_sales')
    expect(translateOpsQuestion('دخل كام دستة من البراه وبالتواريخ؟').tool).toBe('product_movement')
    expect(translateOpsQuestion('إيه الواقف؟').tool).toBe('stagnant')
    expect(translateOpsQuestion('إيه اللي قرب يخلص؟').tool).toBe('low_stock')
    expect(translateOpsQuestion('أطلب إيه؟').tool).toBe('reorder')
    expect(translateOpsQuestion('مين سأل والصنف وصل؟').tool).toBe('requested')
    expect(translateOpsQuestion('مين عليه دين؟').tool).toBe('customer_debt')
    expect(translateOpsQuestion('علينا كام للموردين؟').tool).toBe('supplier_dues')
    expect(translateOpsQuestion('طلبات المتجر المنتظرة؟').tool).toBe('store_orders')
    expect(translateOpsQuestion('مين غايب من العملاء؟').tool).toBe('absent_customers')
    expect(translateOpsQuestion('في وردية مفتوحة؟').tool).toBe('open_shifts')
    expect(translateOpsQuestion('فاضل كام من البيجامة؟').tool).toBe('product_stock')
  })

  it('unknown phrasing is low confidence, never a guessed tool', () => {
    expect(translateOpsQuestion('عامل إيه يا صاحبي').confidence).toBeLessThan(0.5)
  })

  it('periods and yesterday', () => {
    expect(translateOpsQuestion('بيعنا كام الاسبوع ده؟').days).toBe(7)
    expect(translateOpsQuestion('بيعنا كام آخر ٩٠ يوم؟').days).toBe(90)
    expect(isYesterday('بيعنا كام امبارح؟')).toBe(true)
  })

  it('product matching scores the shop name, not grammar words', () => {
    expect(productMatchScore('دخل كام دستة من براه حريمي عرض وبالتواريخ؟', 'براه حريمي عرض'))
      .toBeGreaterThan(1)
    expect(productMatchScore('دخل كام دستة من البراه؟', 'بيجامة قطيفة')).toBe(0)
  })
})
