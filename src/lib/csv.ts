// Single CSV cell writer for every export path (local API, growth tools,
// WhatsApp queue). Spreadsheet formula injection: a text cell starting
// with = + - @ | % (even after leading spaces/tabs/BOM, which Excel
// strips before evaluating) is neutralized with a leading apostrophe.
// Real numbers stay numbers, so -5 and 12.5 export as-is. The cloud API
// has the same rule in server/app.ts csvCell — keep them in sync.
export function csvCell(value: unknown): string {
  let text = String(value ?? '')
  if (typeof value !== 'number' && /^[\s\uFEFF]*[=+\-@|%]/.test(text)) {
    text = "'" + text
  }
  return '"' + text.replaceAll('"', '""') + '"'
}

export function makeCsv(rows: Array<Record<string, unknown>>): string {
  if (!rows.length) return '\ufeffno_data\n'
  const headers = Object.keys(rows[0])
  return '\ufeff' + [
    headers.map(csvCell).join(','),
    ...rows.map((row) => headers.map((h) => csvCell(row[h])).join(',')),
  ].join('\n')
}
