import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

describe('supplier details on mobile', () => {
  it('uses a details table row instead of cramming text under the supplier name', () => {
    const source = read('src/components/sections/suppliers-section.tsx')
    const styles = read('src/styles.css')

    expect(source).toContain('className="supplier-details-row"')
    expect(source).toContain('className="supplier-details-table"')
    expect(source).toContain('<th>متبقي فواتير</th>')
    expect(source).toContain('<th>أقرب استحقاق</th>')
    expect(source).toContain('colSpan={detailColSpan}')
    expect(source).not.toContain('متبقي على فواتير: {formatEGP(s.openRemaining || 0)} ج.م')
    expect(styles).toContain('@media (max-width: 1100px)')
    expect(styles).toContain('.supplier-details-row { display: table-row; }')
  })
})
