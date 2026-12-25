const numbers: Record<string, number> = {
  واحد:1, واحدة:1, اتنين:2, اثنين:2, تنين:2, تلاتة:3, ثلاثة:3, اربعة:4, أربعة:4,
  خمسة:5, ستة:6, سبعة:7, تمانية:8, ثمانية:8, تسعة:9, عشرة:10, جوز:2,
}
export function normalizeArabic(value: string) {
  return value.toLowerCase().replace(/[إأآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي')
    .replace(/[ً-ٟ]/g,'').replace(/solo/g,'سولو').replace(/شراب|جورب/g,'شرابات')
    .replace(/دفاية|دفايه|ثيرمال/g,'دفايه').replace(/\s+/g,' ').trim()
}
export function parseVoiceCommand(raw: string) {
  const text = raw.trim().replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
  const words = text.split(/\s+/)
  let quantity = 1
  let unit: 'piece'|'quarter'|'half'|'dozen' = 'piece'
  const kept: string[] = []
  for (const word of words) {
    const clean = word.replace(/[^\p{L}\p{N}]/gu,'')
    if (/^\d+$/.test(clean)) { quantity = Math.max(1, Math.min(999, Number(clean))); continue }
    if (numbers[clean]) { quantity = numbers[clean]; continue }
    if (['ضيف','زود','هات','عايز','عاوز'].includes(clean)) continue
    if (clean === 'دستة' || clean === 'دسته') { if (unit === 'piece') unit='dozen'; continue }
    if (clean === 'نص' || clean === 'نصف') { unit='half'; continue }
    if (clean === 'ربع') { unit='quarter'; continue }
    kept.push(word)
  }
  return { transcript:text, query:kept.join(' ').trim() || text, quantity, unit }
}
export function voiceScore(query: string, candidate: string) {
  const q = normalizeArabic(query).split(' ').filter(Boolean)
  const c = normalizeArabic(candidate)
  if (!q.length) return 0
  return q.reduce((sum, word) => sum + (c.includes(word) ? 2 : c.split(' ').some(x => x.startsWith(word.slice(0,3))) ? 1 : 0), 0) / (q.length*2)
}
