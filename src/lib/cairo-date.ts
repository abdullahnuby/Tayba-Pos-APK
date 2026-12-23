// Cairo calendar-day helpers. The shop's day boundary is Africa/Cairo
// (UTC+2, UTC+3 during Egypt DST) — never the UTC date of an ISO string
// and never the device timezone. Server reports already bucket by
// (created_at AT TIME ZONE 'Africa/Cairo')::date; local reports must
// agree or a sale after midnight Cairo lands in different days online
// vs offline.

export function cairoDateString(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(date)
}

export function addDaysISO(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Cairo calendar day of a stored timestamp.
 *  - Plain YYYY-MM-DD (legacy/manual dates) passes through unchanged.
 *  - ISO with Z/offset converts to the Cairo day.
 *  - Naive 'YYYY-MM-DD HH:MM:SS' is SQLite datetime('now'), which is UTC:
 *    parse it AS UTC, not device-local (on a Cairo device the old parse
 *    shifted late-evening sales a day back). */
export function cairoDayOf(raw: unknown): string {
  const text = String(raw || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text
  const naive = text.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/)
  const parsed = naive ? new Date(`${naive[1]}T${naive[2]}Z`) : new Date(text)
  return Number.isNaN(parsed.getTime()) ? '' : cairoDateString(parsed)
}

export function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  if (m < 1 || m > 12 || d < 1) return false
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)
  return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
}

/** Every YYYY-MM touched by [start, end]. Iterating with setMonth from a
 *  Jan-31 start skips February entirely (Jan 31 + 1 month = Mar 3), which
 *  dropped February budgets from the P&L. */
export function monthsInRange(start: string, end: string): string[] {
  const months: string[] = []
  let [y, m] = start.slice(0, 7).split('-').map(Number)
  const last = end.slice(0, 7)
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, '0')}`
    months.push(ym)
    if (ym >= last) break
    m += 1
    if (m > 12) { m = 1; y += 1 }
  }
  return months
}
