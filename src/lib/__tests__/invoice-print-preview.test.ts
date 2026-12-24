import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8')

describe('invoice print preview stays open', () => {
  it('sales invoice opens the in-app preview instead of an auto-closing window', () => {
    const source = read('src/components/sections/sales-invoices-section.tsx')

    expect(source).toContain('setPrintPreview({ title: `فاتورة ${d.invoiceNo}`, html })')
    expect(source).not.toContain('setTimeout(() => win.close(), 500)')
  })

  it('purchase invoice has its own preview, separate from barcode labels', () => {
    const source = read('src/components/sections/purchases-section.tsx')

    expect(source).toContain('const [invoicePrintPreview, setInvoicePrintPreview]')
    expect(source).toContain('setInvoicePrintPreview({ title: `فاتورة شراء ${p.invoiceNo}`, html })')
    expect(source).toContain('<PrintPreviewDialog open={!!invoicePrintPreview}')
    expect(source).not.toContain('setTimeout(()=>win.close(),500)')
  })
})
