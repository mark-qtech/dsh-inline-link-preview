// Bounded in-memory LRU for recently resolved links, powering 0ms `@` reuse in composer.js.
export function createRecentLinksStore(maxEntries = 50) {
  const entries = new Map()
  const GENERIC_TRIGGERS = new Set(['link', 'links', 'url', 'urls', 'http', 'https', '链接', '最近'])

  function subsequenceScore(target, query) {
    let qi = 0
    for (let ti = 0; ti < target.length && qi < query.length; ti++) {
      if (target[ti] === query[qi]) qi++
    }
    return qi === query.length ? 1 : 0
  }

  function matchScore(item, q) {
    const title = item.title.toLowerCase()
    const ref = item.ref.toLowerCase()
    if (title.startsWith(q)) return 400
    if (title.includes(q)) return 300
    if (ref.includes(q)) return 200
    const words = q.split(/\s+/u).filter(Boolean)
    if (words.length > 1 && words.every(w => title.includes(w) || ref.includes(w))) return 250
    if (q.length >= 2 && (subsequenceScore(title, q) || subsequenceScore(ref, q))) return 100
    return 0
  }

  function record({ lookup, ref, title, kind = 'web', platform = 'web' } = {}) {
    if (typeof ref !== 'string' || !ref || typeof title !== 'string' || !title.trim()) return
    const key = typeof lookup === 'string' && lookup ? lookup : ref
    entries.delete(key)
    entries.set(key, {
      lookup: key,
      ref,
      title: title.trim(),
      kind,
      platform,
      recordedAt: Date.now(),
    })
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value)
  }

  function query(rawQuery = '') {
    const recent = [...entries.values()].reverse()
    const q = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : ''
    if (!q) return recent.slice(0, 3)
    if (GENERIC_TRIGGERS.has(q)) return recent.slice(0, 15)
    const ranked = []
    for (let i = 0; i < recent.length; i++) {
      const score = matchScore(recent[i], q)
      if (score > 0) ranked.push({ item: recent[i], score, recency: i })
    }
    ranked.sort((a, b) => b.score - a.score || a.recency - b.recency)
    return ranked.slice(0, 12).map(r => r.item)
  }

  function clear() {
    entries.clear()
  }

  return {
    record,
    query,
    clear,
    get size() { return entries.size },
  }
}
