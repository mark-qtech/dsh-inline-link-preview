// Installed as a plain DSH module-loader factory by build-client.js. No editor-private imports.
export function composer(require, parseLink, createDnsConfigUi, userTextHelpers = {}) {
  const { createTitleStore, createLazyPreviewQueue, createLinkUserText, detectPlatform, compactUrlLabel, createRecentLinksStore } = userTextHelpers
  const SOURCE = 'feishu-link-preview' // stable across upgrades for restored drafts
  const SLOT = 'conversation.input.overlay'
  const NS = 'feishuLinkPreview'
  const DNS_NS = 'linkPreviewDnsConfig'
  const CAPTURE = { capture: true }
  const FEISHU_KINDS = new Set([
    'docx', 'wiki', 'wiki_space', 'minutes', 'doc', 'sheets', 'base', 'slides', 'mindnote', 'file', 'folder', 'task', 'tasklist',
  ])
  const CLIENT_CACHE_MAX = 200
  const PUBLIC_CACHE_TTL_MS = 10 * 60 * 1000
  const FEISHU_CACHE_TTL_MS = 60 * 1000
  const MAX_PASTE_TEXT = 65_536
  const MAX_BATCH_LINKS = 30
  const MAX_BATCH_OCCURRENCES = 120
  const BUSY_RETRY_DELAYS_MS = [200, 500]
  const PUBLIC_BATCH_CONCURRENCY = 8
  const FEISHU_BATCH_CONCURRENCY = 2
  const URL_TOKEN_RE = /https?:\/\/[^\s\\<>\u0000-\u001f\u007f\ufffc"'`]+/giu
  const CJK_STOP_RE = /[，。！？；：、“”‘’（）【】《》「」『』…—–～〔〕〈〉·]/u

  function countChar(str, ch) {
    let n = 0
    for (let i = 0; i < str.length; i++) if (str[i] === ch) n++
    return n
  }

  function trimMatchedUrl(token) {
    const cjk = token.search(CJK_STOP_RE)
    let raw = cjk >= 0 ? token.slice(0, cjk) : token
    while (raw.length) {
      const stripped = raw.replace(/[.,;:!?]+$/u, '')
      if (stripped !== raw) { raw = stripped; continue }
      const last = raw.at(-1)
      if (last === ')' && countChar(raw, ')') > countChar(raw, '(')) { raw = raw.slice(0, -1); continue }
      if (last === ']' && countChar(raw, ']') > countChar(raw, '[')) { raw = raw.slice(0, -1); continue }
      if (last === '}' && countChar(raw, '}') > countChar(raw, '{')) { raw = raw.slice(0, -1); continue }
      break
    }
    return raw
  }

  function isBlankLineAfterNewline(text, nlIndex) {
    let k = nlIndex + 1
    while (k < text.length && (text[k] === ' ' || text[k] === '\t' || text[k] === '\r')) k++
    return k < text.length && text[k] === '\n'
  }

  function skipOptionalLinkWhitespace(text, start) {
    let j = start, newlines = 0
    while (j < text.length) {
      const ch = text[j]
      if (ch === ' ' || ch === '\t' || ch === '\r') { j++; continue }
      if (ch === '\n') {
        newlines++
        if (newlines > 1 || isBlankLineAfterNewline(text, j)) return -1
        j++
        continue
      }
      break
    }
    return j
  }

  function parseMarkdownLinkDest(text, openParenIdx) {
    let j = skipOptionalLinkWhitespace(text, openParenIdx + 1)
    if (j < 0 || j >= text.length) return -1
    if (text[j] === '<') {
      j++
      let closed = false
      while (j < text.length) {
        const ch = text[j]
        if (ch === '\\' && j + 1 < text.length) { j += 2; continue }
        if (ch === '>') { j++; closed = true; break }
        if (ch === '<' || ch === '\r' || ch === '\n') return -1
        j++
      }
      if (!closed) return -1
    } else {
      const destStart = j
      let parenDepth = 0
      while (j < text.length) {
        const ch = text[j]
        if (ch === '\\' && j + 1 < text.length) { j += 2; continue }
        if (/[\s\u0000-\u001f\u007f]/.test(ch)) break
        if (ch === '(') {
          parenDepth++
          if (parenDepth > 32) return -1
          j++
          continue
        }
        if (ch === ')') {
          if (parenDepth === 0) break
          parenDepth--
          j++
          continue
        }
        j++
      }
      if (j === destStart || parenDepth !== 0) return -1
    }
    const wsStart = j
    j = skipOptionalLinkWhitespace(text, j)
    if (j < 0 || j >= text.length) return -1
    if (text[j] === ')') return j
    if (j > wsStart && (text[j] === '"' || text[j] === "'" || text[j] === '(')) {
      const openQ = text[j], closeQ = openQ === '(' ? ')' : openQ
      j++
      let closed = false
      while (j < text.length) {
        const ch = text[j]
        if (ch === '\\' && j + 1 < text.length) { j += 2; continue }
        if (openQ === '(' && ch === '(') return -1
        if (ch === closeQ) { j++; closed = true; break }
        if (ch === '\n' && isBlankLineAfterNewline(text, j)) return -1
        j++
      }
      if (!closed) return -1
      j = skipOptionalLinkWhitespace(text, j)
      if (j < 0 || j >= text.length) return -1
      if (text[j] === ')') return j
    }
    return -1
  }

  function computeExcludedRanges(text) {
    const raw = []
    const openBrackets = []
    let i = 0
    while (i < text.length) {
      if (i === 0 || text[i - 1] === '\n') {
        let p = i
        while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p++
        const fenceChar = text[p]
        if (fenceChar === '`' || fenceChar === '~') {
          let q = p
          while (q < text.length && text[q] === fenceChar) q++
          const fenceLen = q - p
          if (fenceLen >= 3) {
            let eol = text.indexOf('\n', q)
            if (eol < 0) eol = text.length
            if (fenceChar === '~' || !text.slice(q, eol).includes('`')) {
              let lineStart = eol < text.length ? eol + 1 : text.length
              let closedEnd = -1
              while (lineStart < text.length) {
                const lineEnd = text.indexOf('\n', lineStart)
                const rawLineEnd = lineEnd < 0 ? text.length : lineEnd
                const nextLineStart = lineEnd < 0 ? text.length : lineEnd + 1
                let c = lineStart
                while (c < rawLineEnd && (text[c] === ' ' || text[c] === '\t')) c++
                const closeStart = c
                while (c < rawLineEnd && text[c] === fenceChar) c++
                const closeLen = c - closeStart
                while (c < rawLineEnd && (text[c] === ' ' || text[c] === '\t' || text[c] === '\r')) c++
                if (closeLen >= fenceLen && c === rawLineEnd) {
                  closedEnd = nextLineStart
                  break
                }
                lineStart = nextLineStart
              }
              raw.push([i, closedEnd >= 0 ? closedEnd : text.length])
              openBrackets.length = 0
              i = closedEnd >= 0 ? closedEnd : text.length
              continue
            }
          }
        }
      }

      const ch = text[i]
      if (ch === '\\' && i + 1 < text.length) { i += 2; continue }
      if (ch === '\n') {
        if (isBlankLineAfterNewline(text, i)) openBrackets.length = 0
        i++
        continue
      }
      if (ch === '`') {
        let tickLen = 0
        while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen++
        let j = i + tickLen, matchedEnd = -1
        while (j < text.length) {
          if (text[j] === '`') {
            let closeLen = 0
            while (j + closeLen < text.length && text[j + closeLen] === '`') closeLen++
            if (closeLen === tickLen) { matchedEnd = j + closeLen; break }
            j += closeLen
            continue
          }
          if (text[j] === '\n' && isBlankLineAfterNewline(text, j)) break
          j++
        }
        if (matchedEnd >= 0) {
          raw.push([i, matchedEnd])
          i = matchedEnd
        } else {
          i += tickLen
        }
        continue
      }
      if (ch === '[') { openBrackets.push(i); i++; continue }
      if (ch === ']') {
        const labelStart = openBrackets.pop()
        if (labelStart !== undefined && text[i + 1] === '(') {
          const closeParen = parseMarkdownLinkDest(text, i + 1)
          if (closeParen >= 0) {
            raw.push([labelStart, closeParen + 1])
            if (text[labelStart - 1] !== '!') openBrackets.length = 0
            i = closeParen + 1
            continue
          }
        }
      }
      i++
    }
    if (raw.length <= 1) return raw
    raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const merged = [raw[0]]
    for (let k = 1; k < raw.length; k++) {
      const prev = merged[merged.length - 1], curr = raw[k]
      if (curr[0] <= prev[1]) prev[1] = Math.max(prev[1], curr[1])
      else merged.push(curr)
    }
    return merged
  }

  function extractLinks(text, maxLinks = MAX_BATCH_LINKS, parse = parseLink) {
    if (typeof text !== 'string' || text.length > MAX_PASTE_TEXT || maxLinks <= 0) return []
    const excluded = computeExcludedRanges(text)
    const results = []
    const seenLookups = new Set()
    let exIdx = 0
    URL_TOKEN_RE.lastIndex = 0
    for (const match of text.matchAll(URL_TOKEN_RE)) {
      const raw = trimMatchedUrl(match[0])
      if (!raw) continue
      const rawStart = match.index
      const rawEnd = rawStart + raw.length
      while (exIdx < excluded.length && excluded[exIdx][1] <= rawStart) exIdx++
      if (exIdx < excluded.length && excluded[exIdx][0] < rawEnd && excluded[exIdx][1] > rawStart) continue
      const link = parse(raw)
      if (!link) continue
      if (!seenLookups.has(link.lookup)) {
        if (seenLookups.size >= maxLinks) continue
        seenLookups.add(link.lookup)
      }
      results.push({ rawStart, rawEnd, link })
      if (results.length >= MAX_BATCH_OCCURRENCES) break
    }
    return results
  }

  function waitRetry(ms, signal) {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise(resolve => {
      let done = false
      const onAbort = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  async function readTitle(url, signal, lang) {
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
    const langParam = lang === 'en' ? '&lang=en' : lang === 'zh' ? '&lang=zh' : ''
    const endpoint = `/feishu-link-preview?url=${encodeURIComponent(url)}${langParam}`
    for (let attempt = 0; attempt <= BUSY_RETRY_DELAYS_MS.length; attempt++) {
      if (deadline.aborted) return ''
      const response = await fetch(endpoint, {
        credentials: 'same-origin', headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
        cache: 'no-store', signal: deadline,
      })
      if (!response.ok) return ''
      const body = await response.json()
      if (body?.ok === true && typeof body.title === 'string') return body.title.trim().replace(/\s+/gu, ' ')
      if (body?.ok === false && body?.error === 'busy' && attempt < BUSY_RETRY_DELAYS_MS.length && !deadline.aborted) {
        if (!(await waitRetry(BUSY_RETRY_DELAYS_MS[attempt], deadline))) return ''
        continue
      }
      return ''
    }
    return ''
  }

  async function readTitlesStream(urls, onChunkItems, signal, lang) {
    if (!Array.isArray(urls) || !urls.length) return true
    const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000)
    if (deadline.aborted) return true
    const payload = { urls, ...(lang === 'en' ? { lang: 'en' } : lang === 'zh' ? { lang: 'zh' } : {}) }
    let response
    try {
      response = await fetch('/feishu-link-preview/batch', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/x-ndjson', 'content-type': 'application/json', 'x-dsh-inline-preview': '1' },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: deadline,
      })
    } catch {
      return Boolean(deadline.aborted)
    }
    if (!response?.ok) return false
    const ct = typeof response.headers?.get === 'function' ? (response.headers.get('content-type') ?? '') : ''
    if (!String(ct).toLowerCase().includes('application/x-ndjson')) return false

    const emitLines = rawBlock => {
      const out = []
      for (const line of rawBlock.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const url = typeof parsed?.url === 'string' ? parsed.url : ''
          if (!url) continue
          const title = parsed.ok === true && typeof parsed.title === 'string'
            ? parsed.title.trim().replace(/\s+/gu, ' ')
            : ''
          out.push({ url, title, kind: typeof parsed.kind === 'string' ? parsed.kind : undefined })
        } catch {}
      }
      if (out.length) onChunkItems(out)
    }

    const reader = typeof response.body?.getReader === 'function' ? response.body.getReader() : null
    if (reader) {
      const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null
      let buffer = ''
      try {
        while (!deadline.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          if (!value) continue
          const textChunk = typeof value === 'string'
            ? value
            : decoder
              ? decoder.decode(value, { stream: true })
              : ''
          buffer += textChunk
          const lastNl = buffer.lastIndexOf('\n')
          if (lastNl >= 0) {
            emitLines(buffer.slice(0, lastNl))
            buffer = buffer.slice(lastNl + 1)
          }
        }
        if (decoder) buffer += decoder.decode()
        if (buffer.trim()) emitLines(buffer)
      } catch {
        return true
      } finally {
        try { await reader.cancel?.() } catch {}
      }
      return true
    }
    if (typeof response.text === 'function') {
      try {
        const fullText = await response.text()
        if (fullText) emitLines(fullText)
      } catch {}
      return true
    }
    return false
  }

  function insertChip(api, start, end, pasteEnd, draftRev, ref, title, trailing) {
    const caret = api.actions.captureInsertion()
    if (caret.draftRev !== draftRev || caret.start !== pasteEnd || caret.end !== pasteEnd) return false
    const inserted = api.session.bail(api.session, 'slash/input-insert-reference', {
      span: { start, end, draftRev },
      reference: { source: SOURCE, appearance: 'file', ref, clipboardText: ref, label: title },
    }) === true
    if (inserted && trailing) {
      // The native chip leaves the caret before any pasted suffix and may add one ASCII space.
      // Touch only our own separator/whitespace in this synchronous turn, never the text after it.
      const chipEnd = start + 1, addedSpace = trailing[0] !== ' ', pos = api.actions.captureInsertion()
      if (pos.draftRev === draftRev + 1 && pos.start === chipEnd + Number(addedSpace) && pos.end === pos.start) {
        const finish = pos.end + trailing.length
        api.actions.insertText(addedSpace ? trailing : '', {
          start: addedSpace ? chipEnd : finish, end: finish, draftRev: pos.draftRev,
        })
      }
    }
    return inserted
  }

  function pasteBatch(text, matches, api, signal) {
    let insertedText = '', cursor = 0
    const items = []
    for (const m of matches) {
      insertedText += text.slice(cursor, m.rawStart)
      const relStart = insertedText.length
      insertedText += m.link.ref
      items.push({ relStart, relEnd: insertedText.length, link: m.link, replaced: false })
      cursor = m.rawEnd
    }
    insertedText += text.slice(cursor)

    const before = api.actions.captureInsertion()
    if (!api.actions.insertText(insertedText, before)) return null
    const after = api.actions.captureInsertion()
    let pasteEnd = before.start + insertedText.length
    if (after.start !== pasteEnd || after.end !== pasteEnd) return Promise.resolve(false)

    for (const item of items) {
      item.start = before.start + item.relStart
      item.end = before.start + item.relEnd
      item.nextChar = insertedText[item.relEnd] ?? ''
    }

    let expectedRev = after.draftRev
    let expectedCaret = pasteEnd
    let anyInserted = false
    let stopped = false

    function replaceItemCore(item, title) {
      if (stopped || item.replaced || !title || signal.aborted || !api.current()) return false
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== expectedRev || caret.start !== expectedCaret || caret.end !== expectedCaret) {
        stopped = true
        return false
      }
      const inserted = api.session.bail(api.session, 'slash/input-insert-reference', {
        span: { start: item.start, end: item.end, draftRev: expectedRev },
        reference: { source: SOURCE, appearance: 'file', ref: item.link.ref, clipboardText: item.link.ref, label: title },
      }) === true
      if (!inserted) {
        stopped = true
        return false
      }
      let pos = api.actions.captureInsertion()
      if (item.nextChar !== '' && item.nextChar !== ' ' &&
          pos.draftRev === expectedRev + 1 && pos.start === item.start + 2 && pos.end === pos.start) {
        if (api.actions.insertText('', { start: item.start + 1, end: item.start + 2, draftRev: pos.draftRev })) {
          pos = api.actions.captureInsertion()
        }
      }
      const delta = (pos.start - item.start) - (item.end - item.start)
      item.end = pos.start
      item.replaced = true
      anyInserted = true
      api.onResolved?.(item.link, title)
      pasteEnd += delta
      for (const other of items) {
        if (other.start > item.start) {
          other.start += delta
          other.end += delta
        }
      }
      expectedRev = pos.draftRev
      expectedCaret = pos.start
      return true
    }

    function restoreCaret() {
      if (stopped || signal.aborted || !api.current() || expectedCaret === pasteEnd) return true
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== expectedRev || caret.start !== expectedCaret || caret.end !== expectedCaret) {
        stopped = true
        return false
      }
      if (!api.actions.insertText('', { start: pasteEnd, end: pasteEnd, draftRev: expectedRev })) {
        stopped = true
        return false
      }
      const pos = api.actions.captureInsertion()
      expectedRev = pos.draftRev
      expectedCaret = pos.start
      return true
    }

    const groupMap = new Map()
    for (const item of items) {
      let group = groupMap.get(item.link.lookup)
      if (!group) {
        group = { lookup: item.link.lookup, kind: item.link.kind, items: [] }
        groupMap.set(item.link.lookup, group)
      }
      group.items.push(item)
    }

    const uncached = []
    let cachedReplaced = false
    for (const group of groupMap.values()) {
      const cached = typeof api.cachedTitle === 'function' ? api.cachedTitle(group.lookup) : ''
      if (cached) {
        for (const item of group.items) {
          if (!replaceItemCore(item, cached)) break
          cachedReplaced = true
        }
      } else {
        uncached.push(group)
      }
    }
    if (cachedReplaced) restoreCaret()

    if (!uncached.length || stopped) return Promise.resolve(anyInserted)

    const BATCH_PROGRESS_DELAY_MS = 250
    let doneCount = 0
    let progressShown = false
    const failedGroups = new Set()
    const raf = typeof window !== 'undefined' && typeof window?.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null)
    const caf = typeof window !== 'undefined' && typeof window?.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame.bind(window)
      : (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null)

    async function runSet(targetGroups, activeSignal, trackStats) {
      const pendingQueue = []
      let rafId = null

      const flushQueue = () => {
        rafId = null
        if (!pendingQueue.length) return
        const batch = pendingQueue.splice(0, pendingQueue.length)
        let batchReplaced = false
        let statsAdvanced = false
        for (const { group, title } of batch) {
          if (stopped || activeSignal.aborted || !api.current()) continue
          let insertedThisGroup = false
          if (title) {
            for (const item of group.items) {
              if (!replaceItemCore(item, title)) break
              insertedThisGroup = true
              batchReplaced = true
            }
          }
          if (insertedThisGroup) failedGroups.delete(group)
          else failedGroups.add(group)
          if (trackStats) {
            doneCount++
            statsAdvanced = true
          }
        }
        if (batchReplaced) restoreCaret()
        if (statsAdvanced && progressShown && !stopped && !activeSignal.aborted && api.current()) {
          api.onProgress?.({ phase: 'loading', done: doneCount, total: uncached.length })
        }
      }

      const scheduleFlush = () => {
        if (stopped || activeSignal.aborted || !api.current()) {
          pendingQueue.length = 0
          return
        }
        if (!raf) {
          flushQueue()
          return
        }
        if (rafId === null) rafId = raf(flushQueue)
      }

      const onAbortFlush = () => {
        if (rafId !== null && caf) {
          caf(rafId)
          rafId = null
        }
        pendingQueue.length = 0
      }
      activeSignal.addEventListener('abort', onAbortFlush, { once: true })

      async function runPool(groups, concurrency) {
        if (!groups.length || stopped || activeSignal.aborted) return
        let nextIndex = 0
        const workers = Array.from({ length: Math.min(concurrency, groups.length) }, async () => {
          while (nextIndex < groups.length && !stopped && !activeSignal.aborted && api.current()) {
            const group = groups[nextIndex++]
            let title = ''
            try { title = await api.readTitle(group.lookup, activeSignal) } catch { /* Keep the usable links. */ }
            if (stopped || activeSignal.aborted || !api.current()) continue
            pendingQueue.push({ group, title })
            scheduleFlush()
          }
        })
        await Promise.all(workers)
      }

      try {
        if (targetGroups.length >= 2 && typeof api.readTitleBatch === 'function') {
          const groupByUrl = new Map(targetGroups.map(g => [g.lookup, g]))
          const seen = new Set()
          let streamed = false
          try {
            streamed = await api.readTitleBatch(
              targetGroups.map(g => g.lookup),
              items => {
                if (stopped || activeSignal.aborted || !api.current()) return
                let pushed = false
                for (const item of items) {
                  const group = groupByUrl.get(item?.url)
                  if (!group || seen.has(group)) continue
                  seen.add(group)
                  pendingQueue.push({ group, title: item?.title ?? '' })
                  pushed = true
                }
                if (pushed) scheduleFlush()
              },
              activeSignal,
            ) === true
          } catch {
            streamed = false
          }
          if (streamed) {
            if (!stopped && !activeSignal.aborted && api.current()) {
              for (const group of targetGroups) {
                if (!seen.has(group)) {
                  seen.add(group)
                  pendingQueue.push({ group, title: '' })
                }
              }
            }
            return
          }
        }
        const feishuGroups = [], publicGroups = []
        for (const group of targetGroups) {
          if (FEISHU_KINDS.has(group.kind)) feishuGroups.push(group)
          else publicGroups.push(group)
        }
        await Promise.all([
          runPool(publicGroups, PUBLIC_BATCH_CONCURRENCY),
          runPool(feishuGroups, FEISHU_BATCH_CONCURRENCY),
        ])
      } finally {
        activeSignal.removeEventListener('abort', onAbortFlush)
        if (rafId !== null && caf) {
          caf(rafId)
          rafId = null
        }
        if (!stopped && !activeSignal.aborted && api.current()) flushQueue()
        else pendingQueue.length = 0
      }
    }

    function notifySettled() {
      if (stopped || signal.aborted || !api.current()) return
      const unresolved = [...failedGroups]
      if (!unresolved.length) {
        api.onBatchSettled?.({ total: uncached.length, resolved: uncached.length, failed: 0, partial: false })
        return
      }
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== expectedRev || caret.start !== expectedCaret || caret.end !== expectedCaret) return
      const resolvedCount = Math.max(0, uncached.length - unresolved.length)
      if (!anyInserted) {
        const hasFeishu = items.some(i => FEISHU_KINDS.has(i.link.kind))
        const hasPublic = items.some(i => !FEISHU_KINDS.has(i.link.kind))
        api.unavailable(hasFeishu && hasPublic ? 'mixed' : items[0].link.kind)
      }
      const retry = retrySignal => {
        if (stopped || retrySignal?.aborted || !api.current()) return Promise.resolve(false)
        const nowCaret = api.actions.captureInsertion()
        if (nowCaret.draftRev !== expectedRev || nowCaret.start !== expectedCaret || nowCaret.end !== expectedCaret) {
          stopped = true
          return Promise.resolve(false)
        }
        const effSignal = retrySignal ?? new AbortController().signal
        return (async () => {
          await runSet([...failedGroups], effSignal, false)
          if (!effSignal.aborted && !stopped && api.current()) notifySettled()
          return failedGroups.size === 0
        })()
      }
      api.onBatchSettled?.({
        total: uncached.length,
        resolved: resolvedCount,
        failed: unresolved.length,
        partial: anyInserted,
        retry,
      })
    }

    return (async () => {
      let progressTimer
      if (uncached.length >= 2 && typeof api.onProgress === 'function' && typeof setTimeout === 'function') {
        progressTimer = setTimeout(() => {
          if (!stopped && !signal.aborted && api.current()) {
            progressShown = true
            api.onProgress?.({ phase: 'loading', done: doneCount, total: uncached.length })
          }
        }, BATCH_PROGRESS_DELAY_MS)
        progressTimer?.unref?.()
      }
      try {
        await runSet(uncached, signal, true)
      } finally {
        if (progressTimer !== undefined && typeof clearTimeout === 'function') clearTimeout(progressTimer)
      }
      if (!stopped && !signal.aborted && api.current()) {
        notifySettled()
      }
      return anyInserted
    })()
  }

  // null leaves an ordinary paste to DSH. Otherwise the fallback URL is inserted synchronously.
  function pasteLink(text, api, signal) {
    if (signal.aborted || !api.current()) return null
    const parse = typeof api?.parse === 'function' ? api.parse : parseLink
    const link = parse(text)
    if (!link) {
      const matches = extractLinks(text, MAX_BATCH_LINKS, parse)
      return matches.length ? pasteBatch(text, matches, api, signal) : null
    }
    const before = api.actions.captureInsertion()
    const leading = text.slice(0, text.length - text.trimStart().length), trailing = text.slice(text.trimEnd().length)
    if (!api.actions.insertText(leading + link.ref + trailing, before)) return null
    const after = api.actions.captureInsertion()
    // Use editor offsets (a previous chip/quote counts as one), not indexOf in the expanded draft.
    const start = before.start + leading.length, end = start + link.ref.length, pasteEnd = end + trailing.length
    if (after.start !== pasteEnd || after.end !== pasteEnd) return Promise.resolve(false)
    const cached = typeof api.cachedTitle === 'function' ? api.cachedTitle(link.lookup) : ''
    if (cached) {
      const inserted = insertChip(api, start, end, pasteEnd, after.draftRev, link.ref, cached, trailing)
      if (inserted) api.onResolved?.(link, cached)
      return Promise.resolve(inserted)
    }
    const span = { start, end, draftRev: after.draftRev }
    return (async () => {
      let title = ''
      try { title = await api.readTitle(link.lookup, signal) } catch { /* Keep the usable link. */ }
      if (signal.aborted || !api.current()) return false
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== span.draftRev || caret.start !== pasteEnd || caret.end !== pasteEnd) return false
      if (!title) { api.unavailable(link.kind); return false }
      const inserted = insertChip(api, start, end, pasteEnd, span.draftRev, link.ref, title, trailing)
      if (inserted) api.onResolved?.(link, title)
      return inserted
    })()
  }

  function watchInterruptions(card, view, cancel) {
    const interrupt = event => {
      if (event.target?.closest?.('[data-link-preview-retry]')) return
      // Actual editing is caught by beforeinput/IME and the draft revision. Navigation is
      // checked against the captured selection; pressing Right at the end or Cmd+C is harmless.
      if (event.type === 'keydown' && !['Enter', 'Escape', 'Tab'].includes(event.key)) return
      cancel()
    }
    const events = ['focusout', 'beforeinput', 'compositionstart', 'pointerdown', 'keydown']
    for (const type of events) card.addEventListener(type, interrupt, CAPTURE)
    view?.addEventListener('blur', cancel)
    return () => {
      for (const type of events) card.removeEventListener(type, interrupt, CAPTURE)
      view?.removeEventListener('blur', cancel)
    }
  }

  function apply(ctx) {
    const React = require('react')
    const sessions = ctx.get('sessions')
    ctx.effect(() => ctx.locale.register(NS, {
      zh: {
        lang: 'zh',
        document: '未读到飞书标题，已保留网址。请确认登录和文档权限，稍后可重新粘贴。',
        publicPage: '未能读取公开标题，已保留网址，可照常发送。',
        mixed: '未能读取这些飞书与公开链接的标题，已保留全部网址。飞书链接请确认登录与权限，其余可照常发送。',
        batchLoading: '正在批量获取 {n} 条链接标题…',
        batchPartial: '已显示 {ok} 条链接标题，另有 {fail} 条未取到。',
        retry: '重试失败链接',
        copyUrl: '复制原网址',
        copied: '已复制',
        openLink: '打开链接',
        recentSection: '最近链接',
      },
      en: {
        lang: 'en',
        document: 'Title unavailable; the URL is still here. Check your lark-cli sign-in and document access, then paste again shortly.',
        publicPage: 'No public title was available. The URL is still here and can be sent as usual.',
        mixed: 'No titles were available for these Feishu and public links; all URLs are still here. Check your lark-cli sign-in and access for Feishu links, or send as usual.',
        batchLoading: 'Fetching titles for {n} links…',
        batchPartial: 'Previewed {ok} links; {fail} unavailable.',
        retry: 'Retry failed',
        copyUrl: 'Copy URL',
        copied: 'Copied',
        openLink: 'Open link',
        recentSection: 'Recent links',
      },
    }), 'link-preview: paste feedback')
    const t = ctx.locale.bind(NS)
    const currentLang = () => t('lang') === 'en' ? 'en' : 'zh'
    ctx.effect(() => ctx.locale.register(DNS_NS, {
      zh: {
        summaryDescription: '配置智能备用公共 DNS（默认开启）',
        summaryOn: '上次读取：智能备用 DNS 已开启', summaryOff: '上次读取：智能备用 DNS 已关闭',
        disclosure: '默认开启，可随时关闭。仅当系统 DNS 返回保留测试网段地址时启用备用公共 DNS：HTTPS 请求会同时择优查询阿里 DNS（223.5.5.5）与 Cloudflare（1.1.1.1），普通 HTTP 仅查询 Cloudflare。只发送域名（不含路径和参数），对方可见网络出口 IP；可能绕过系统自定义 DNS，已发出的请求无法撤回。更改后立即尝试保存，离开页面不会取消已提交的请求。',
        conditionSummary: '何时会使用？', conditionDetail: '仅当系统 DNS 对该域名返回至少一个 IPv4、所有 IPv4 均位于 198.18.0.0/15 且没有 IPv6 时触发；常规网络环境不会联系备用 DNS。',
        loading: '正在读取设置…', unavailable: '无法读取设置，暂不确定开关状态。',
        currentOn: '上次读取：已开启（实际状态可能已变化）。', currentOff: '上次读取：已关闭（实际状态可能已变化）。',
        label: '使用智能备用公共 DNS', unsaved: '此选择尚未提交。', draftUnconfirmed: '此选择已提交，但尚未确认。',
        readOnly: '配置为只读，无法修改。', conflict: '配置已变化，请核对上次读取的状态。',
        keepDraft: '保留我的选择', acknowledge: '已核对', discardDraft: '丢弃本地选择', reviewAndSave: '核对上次读取并重新保存我的选择',
        save: '保存', saving: '正在保存…', confirming: '等待确认…',
        notConfirmed: '尚未确认保存结果，写入可能仍会完成。请核对上次读取的状态后再决定是否重试。',
        saved: '已保存。', stillPending: '先前保存尚未返回，暂不允许重试；离开页面不会取消请求。',
        proxyLabel: '启用本机回环 HTTP 代理',
        proxyHelp: '默认关闭。开启后自动优先使用下方填写的本机代理地址、环境变量 HTTPS_PROXY / HTTP_PROXY，或 macOS / Windows 系统代理中的本机回环端口（适配 Clash、Surge、v2ray 等）。',
        proxyUrlLabel: '自定义本机代理地址（可选，留空自动检测系统代理或环境变量）',
        proxyBoundary: '安全边界：仅允许本机回环地址（127.0.0.1 / localhost / [::1]）的 HTTP CONNECT 隧道；拒绝内网/远程代理与代理凭据，仍强制公网域名校验与严格 TLS 证书验证（支持 NO_PROXY）。',
        historyPreviewLabel: '历史消息与队列按需懒加载标题',
        historyPreviewHelp: '默认关闭：已发送消息与队列仅复用本机已有缓存渲染（零额外请求）。开启后，进入可视区域的未缓存链接将按低并发（≤3）懒加载标题。',
        githubCliLabel: '使用 gh CLI 查询私有 GitHub 链接',
        githubCliHelp: '默认关闭。仅当公开页面抓取无法读取标题（例如私有仓库、Issue 或 PR）时，才尝试调用本机已登录的 gh CLI 查询（只读 api GET）。',
        diagTitle: '状态诊断与测试台',
        diagCheckBtn: '检测运行状态',
        diagChecking: '检测中…',
        diagMissing: '未检测到命令',
        diagAuthOk: '已登录',
        diagAuthFail: '未登录或需重新授权',
        diagProxyLabel: '本机代理状态',
        diagCacheLabel: '服务端缓存条数',
        diagError: '诊断请求失败，请确认本机服务运行正常。',
        proxyStatus_off: '已关闭（直连）',
        'proxyStatus_active-loopback': '已启用（本机回环隧道就绪）',
        proxyStatus_unset: '已开启开关，但环境变量未配置或被 NO_PROXY 排除',
        'proxyStatus_rejected-non-loopback': '已拒绝非本机或不受支持的代理地址',
        cacheClearBtn: '清空标题缓存',
        cacheClearing: '清空中…',
        cacheCleared: '已清空',
        testUrlPlaceholder: '输入单条测试链接（如 https://example.com）',
        testBtn: '测试解析',
        testRunning: '测试中…',
        testUnavailable: '未能获取到可用标题',
        advancedSummary: '进阶设置（@ 近期链接、参数清理、CLI 路径与忽略域名）',
        atRecentLinksLabel: '在 @ 触发菜单中复用近期预览链接',
        atRecentLinksHelp: '默认开启：输入 @ 时在底部展示最近解析过的链接（裸敲 @ 显示最近 3 条），选中后 0ms 原位复插。',
        stripTrackingLabel: '自动清理分享追踪参数',
        stripTrackingHelp: '默认开启：自动移除 utm_*、spm_id_from、vd_source、fbclid、gclid 等已知追踪字段，不影响普通业务参数与段落锚点。',
        larkCliPathLabel: '自定义 lark-cli 可执行路径（留空自动探测）',
        ignoredDomainsLabel: '忽略的域名（逗号或空格分隔，支持子域名）',
      },
      en: {
        summaryDescription: 'Configure smart fallback public DNS (on by default)',
        summaryOn: 'Last read: smart fallback DNS on', summaryOff: 'Last read: smart fallback DNS off',
        disclosure: 'On by default and toggleable anytime. Used only when the system DNS returns reserved test-range addresses: HTTPS lookups race AliDNS (223.5.5.5) and Cloudflare (1.1.1.1), while plain HTTP uses Cloudflare only. Only the domain is sent (no path or query), resolvers see the network source IP, custom DNS may be bypassed, and sent requests cannot be recalled. Changes are submitted immediately; leaving the page does not cancel a submitted request.',
        conditionSummary: 'When is it used?', conditionDetail: 'Only when the system DNS returns at least one IPv4 address for the domain, all IPv4 addresses are in 198.18.0.0/15, and no IPv6 addresses are returned. Normal networks do not contact fallback DNS.',
        loading: 'Reading the setting…', unavailable: 'The setting could not be read; its state is unknown.',
        currentOn: 'Last read: on (the actual setting may have changed).', currentOff: 'Last read: off (the actual setting may have changed).',
        label: 'Use smart fallback public DNS', unsaved: 'This choice has not been submitted.', draftUnconfirmed: 'This choice was submitted but is not confirmed.',
        readOnly: 'The configuration is read-only and cannot be changed.', conflict: 'The setting changed. Review the last-read value.',
        keepDraft: 'Keep my choice', acknowledge: 'I have reviewed it', discardDraft: 'Discard local choice', reviewAndSave: 'Review the last-read setting and save my choice again',
        save: 'Save', saving: 'Saving…', confirming: 'Waiting for confirmation…',
        notConfirmed: 'The save could not be confirmed and may still complete. Review the last-read setting before retrying.',
        saved: 'Saved.', stillPending: 'The previous save has not returned; retries are blocked. Leaving the page does not cancel the request.',
        proxyLabel: 'Use local loopback HTTP proxy',
        proxyHelp: 'Off by default. When enabled, automatically uses the custom loopback proxy below, HTTPS_PROXY / HTTP_PROXY from the environment, or the macOS / Windows system loopback proxy port (works with Clash, Surge, v2ray, etc.).',
        proxyUrlLabel: 'Custom local proxy URL (optional; leave empty to auto-detect system proxy or env)',
        proxyBoundary: 'Security boundary: only loopback HTTP CONNECT proxies (127.0.0.1 / localhost / [::1]) without embedded credentials are permitted. Public domain checks and strict TLS verification remain enforced (respects NO_PROXY).',
        historyPreviewLabel: 'Lazy-load titles in sent messages & queue',
        historyPreviewHelp: 'Off by default: sent messages and queue reuse local cached titles only (zero network requests). When enabled, uncached links entering the viewport lazy-fetch titles at concurrency <= 3.',
        githubCliLabel: 'Use gh CLI fallback for private GitHub links',
        githubCliHelp: 'Off by default. When public HTML cannot read a title (such as private repos, issues, or PRs), fall back to read-only api GET via the local authenticated gh CLI.',
        diagTitle: 'Diagnostics & test bench',
        diagCheckBtn: 'Check status',
        diagChecking: 'Checking…',
        diagMissing: 'not found',
        diagAuthOk: 'authenticated',
        diagAuthFail: 'not signed in or expired',
        diagProxyLabel: 'Local proxy',
        diagCacheLabel: 'Server cache entries',
        diagError: 'Diagnostics failed; verify the host service is running.',
        proxyStatus_off: 'off (direct connection)',
        'proxyStatus_active-loopback': 'active (loopback tunnel ready)',
        proxyStatus_unset: 'enabled, but proxy env is unset or bypassed by NO_PROXY',
        'proxyStatus_rejected-non-loopback': 'rejected non-loopback or unsupported proxy URL',
        cacheClearBtn: 'Clear title cache',
        cacheClearing: 'Clearing…',
        cacheCleared: 'Cleared',
        testUrlPlaceholder: 'Enter a URL to test (e.g. https://example.com)',
        testBtn: 'Test lookup',
        testRunning: 'Testing…',
        testUnavailable: 'No usable title was returned',
        advancedSummary: 'Advanced settings (@ recent links, tracking cleanup, CLI path & ignored domains)',
        atRecentLinksLabel: 'Suggest recent previewed links in @ menu',
        atRecentLinksHelp: 'On by default: typing @ lists recently resolved links at the bottom (bare @ shows up to 3) for 0ms re-insertion.',
        stripTrackingLabel: 'Strip known tracking query parameters',
        stripTrackingHelp: 'On by default: removes utm_*, spm_id_from, vd_source, fbclid, gclid, etc. while preserving ordinary parameters and fragment anchors.',
        larkCliPathLabel: 'Custom lark-cli executable path (leave empty to auto-detect)',
        ignoredDomainsLabel: 'Ignored domains (comma or space separated, matches subdomains)',
      },
    }), 'link-preview: DNS config locale')

    const recentStore = typeof createRecentLinksStore === 'function' ? createRecentLinksStore(50) : null
    let historyEnabled = false
    let atRecentLinksEnabled = true
    let ignoredDomains = ''
    let stripTrackingParams = true
    const getPolicyOptions = () => (!ignoredDomains && stripTrackingParams) ? undefined : { ignoredDomains, stripTrackingParams }
    const parseWithConfig = raw => parseLink(raw, getPolicyOptions())
    function recordRecent(link, title) {
      if (!recentStore || !link || !title) return
      recentStore.record({
        lookup: link.lookup,
        ref: link.ref,
        title,
        kind: link.kind,
        platform: typeof detectPlatform === 'function' ? detectPlatform(link.kind, link.ref) : 'web',
      })
    }

    const titleStore = typeof createTitleStore === 'function'
      ? createTitleStore({ isFeishuKind: kind => FEISHU_KINDS.has(kind), publicTtlMs: PUBLIC_CACHE_TTL_MS, feishuTtlMs: FEISHU_CACHE_TTL_MS, maxEntries: CLIENT_CACHE_MAX })
      : null
    const fallbackMap = new Map()
    let cacheEpoch = 0
    function clearTitleCache() {
      cacheEpoch++
      if (titleStore) titleStore.clear()
      else fallbackMap.clear()
    }
    function cacheKey(url, lang = currentLang()) {
      return parseLink(url)?.kind === 'wiki_space' && lang === 'en' ? `${url}#lang=en` : url
    }
    function cachedTitle(url) {
      const key = cacheKey(url)
      if (titleStore) return titleStore.get(key)
      const entry = fallbackMap.get(key)
      if (!entry) return ''
      if (entry.expiresAt <= Date.now()) {
        fallbackMap.delete(key)
        return ''
      }
      fallbackMap.delete(key)
      fallbackMap.set(key, entry)
      return entry.title
    }
    const titleStoreView = titleStore
      ? { get: url => titleStore.get(cacheKey(url)), subscribe: titleStore.subscribe }
      : { get: cachedTitle, subscribe: () => () => {} }

    async function readTitleCached(url, signal) {
      const lang = currentLang()
      const key = cacheKey(url, lang)
      const cached = cachedTitle(url)
      if (cached) return cached
      const epoch = cacheEpoch
      const title = await readTitle(url, signal, lang)
      if (title && !signal?.aborted && epoch === cacheEpoch) {
        const parsed = parseWithConfig(url) ?? parseLink(url)
        const kind = parsed?.kind
        if (titleStore) {
          titleStore.set(key, title, kind)
        } else {
          const ttl = FEISHU_KINDS.has(kind) ? FEISHU_CACHE_TTL_MS : PUBLIC_CACHE_TTL_MS
          fallbackMap.delete(key)
          fallbackMap.set(key, { title, expiresAt: Date.now() + ttl })
          if (fallbackMap.size > CLIENT_CACHE_MAX) fallbackMap.delete(fallbackMap.keys().next().value)
        }
        if (parsed) recordRecent(parsed, title)
      }
      return title
    }

    async function readTitleBatchCached(urls, onItems, signal) {
      const lang = currentLang()
      const epoch = cacheEpoch
      const uncachedUrls = []
      const cachedDeliveries = []
      for (const url of urls) {
        const cached = cachedTitle(url)
        if (cached) cachedDeliveries.push({ url, title: cached })
        else uncachedUrls.push(url)
      }
      if (cachedDeliveries.length && !signal?.aborted) {
        onItems(cachedDeliveries)
      }
      if (!uncachedUrls.length) return true
      return await readTitlesStream(uncachedUrls, items => {
        if (!items.length || signal?.aborted) return
        const cacheEntries = []
        for (const item of items) {
          if (!item.title || epoch !== cacheEpoch) continue
          const key = cacheKey(item.url, lang)
          const parsed = parseWithConfig(item.url) ?? parseLink(item.url)
          const kind = parsed?.kind ?? item.kind
          cacheEntries.push({ key, title: item.title, kind })
          if (parsed) recordRecent(parsed, item.title)
        }
        if (cacheEntries.length && epoch === cacheEpoch) {
          if (titleStore && typeof titleStore.setMany === 'function') {
            titleStore.setMany(cacheEntries)
          } else if (titleStore) {
            for (const entry of cacheEntries) titleStore.set(entry.key, entry.title, entry.kind)
          } else {
            const now = Date.now()
            for (const entry of cacheEntries) {
              const ttl = FEISHU_KINDS.has(entry.kind) ? FEISHU_CACHE_TTL_MS : PUBLIC_CACHE_TTL_MS
              fallbackMap.delete(entry.key)
              fallbackMap.set(entry.key, { title: entry.title, expiresAt: now + ttl })
              if (fallbackMap.size > CLIENT_CACHE_MAX) fallbackMap.delete(fallbackMap.keys().next().value)
            }
          }
        }
        onItems(items)
      }, signal, lang)
    }

    const configSubscribers = new Set()
    const notifyConfigSubscribers = () => {
      for (const listener of [...configSubscribers]) listener()
    }

    const openExternalUrl = (url, scopeCtx = ctx) => {
      const link = parseWithConfig(url) ?? parseLink(url)
      if (!link) return false
      try {
        const forms = scopeCtx?.get?.('configForms') ?? ctx.get?.('configForms')
        const linkOpening = forms?.get?.('ui-chat')?.getSnapshot?.()?.value?.linkOpening ?? 'sidebar'
        const sidebarTabs = scopeCtx?.get?.('sidebarRightTabs') ?? ctx.get?.('sidebarRightTabs')
        const sidebarRight = scopeCtx?.get?.('sidebarRight') ?? ctx.get?.('sidebarRight')
        if (linkOpening !== 'new-tab' && sidebarTabs?.get?.('browser') !== undefined && typeof sidebarRight?.openTab === 'function') {
          sidebarRight.openTab('browser', { params: { url: link.ref } })
          return true
        }
      } catch {}
      window.open(link.ref, '_blank', 'noopener,noreferrer')
      return true
    }

    // The bundle page does not supply a row form. Follow the same Host namespace
    // through the shared settings service, without making paste depend on it.
    const { ConfigSlot, createDnsConfigStore } = createDnsConfigUi(require)
    ctx.inject(['configForms'], settingsCtx => {
      const readResetFingerprint = settingsSnap => {
        if (settingsSnap?.kind !== 'ready' || !settingsSnap.values) return undefined
        const v = settingsSnap.values
        return [
          Boolean(v.cloudflareDnsFallback),
          v.proxyMode === 'env' ? 'env' : 'off',
          String(v.proxyUrl ?? ''),
          Boolean(v.githubCliPrivate),
          String(v.larkCliPath ?? ''),
          String(v.ignoredDomains ?? ''),
          v.stripTrackingParams !== false,
        ].join('\u0000')
      }
      const forms = settingsCtx.get('configForms')
      const store = createDnsConfigStore({
        form: forms.get('inline-link-preview'),
        onClearCache: () => {
          clearTitleCache()
          recentStore?.clear()
        },
      })
      let lastDnsFallback = store.getSnapshot().host.kind === 'ready' ? store.getSnapshot().host.value : undefined
      let lastResetFingerprint = readResetFingerprint(store.getSettings?.())
      const applySettingsSnapshot = settingsSnap => {
        const vals = settingsSnap?.values
        if (!vals) return
        const nextHistory = Boolean(vals.historyMessagePreview)
        const nextAtRecent = vals.atRecentLinks !== false
        const nextIgnored = typeof vals.ignoredDomains === 'string' ? vals.ignoredDomains : ''
        const nextStrip = vals.stripTrackingParams !== false
        const changed = nextHistory !== historyEnabled || nextIgnored !== ignoredDomains || nextStrip !== stripTrackingParams
        historyEnabled = nextHistory
        atRecentLinksEnabled = nextAtRecent
        ignoredDomains = nextIgnored
        stripTrackingParams = nextStrip
        const nextFp = readResetFingerprint(settingsSnap)
        if (nextFp !== undefined) {
          if (lastResetFingerprint !== undefined && nextFp !== lastResetFingerprint) clearTitleCache()
          lastResetFingerprint = nextFp
        }
        if (changed) notifyConfigSubscribers()
      }
      applySettingsSnapshot(store.getSettings?.())
      notifyConfigSubscribers()
      const stopSyncCache = store.subscribe(() => {
        const { host } = store.getSnapshot()
        if (host.kind !== 'ready') return
        if (lastDnsFallback !== undefined && host.value !== lastDnsFallback) clearTitleCache()
        lastDnsFallback = host.value
      })
      const stopSyncSettings = store.subscribeSettings?.(() => {
        applySettingsSnapshot(store.getSettings?.())
      })
      settingsCtx.effect(() => () => {
        stopSyncCache()
        stopSyncSettings?.()
        store.dispose()
        historyEnabled = false
        atRecentLinksEnabled = true
        ignoredDomains = ''
        stripTrackingParams = true
        notifyConfigSubscribers()
      }, 'link-preview: settings state')
      settingsCtx.effect(() => forms.whileServed(['inline-link-preview'], () =>
        settingsCtx.slots.inject('plugins.bundle.config', () => settingsCtx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-inline-link-preview', locale: DNS_NS,
        }, props => React.createElement(ConfigSlot, { ...props, store })))), 'link-preview: plugin settings')
    })

    if (typeof createLinkUserText === 'function' && typeof createLazyPreviewQueue === 'function') {
      ctx.inject(['uiConversation'], uiCtx => {
        const uiConv = uiCtx.get('uiConversation')
        if (!uiConv?.userText?.register || !uiCtx.slots) return
        const userText = createLinkUserText(require, parseLink)
        const observer = userText.createSharedViewportObserver()
        const lazyQueue = createLazyPreviewQueue({
          readTitle: url => readTitleCached(url, undefined),
          titleStore: titleStoreView,
          parseLink: parseWithConfig,
          concurrency: 3,
        })
        const rule = userText.createLinkUserTextRule({
          sourceId: SOURCE,
          URL_TOKEN_RE,
          trimMatchedUrl,
          computeExcludedRanges,
          getPolicyOptions,
        })
        const LinkUserTextNode = userText.createLinkUserTextNode({
          titleStore: titleStoreView,
          lazyQueue,
          observer,
          getHistoryPreviewEnabled: () => historyEnabled,
          configStore: {
            subscribe(listener) {
              configSubscribers.add(listener)
              return () => configSubscribers.delete(listener)
            },
          },
          openExternalUrl: url => openExternalUrl(url, uiCtx),
        })
        uiCtx.effect(() => () => {
          lazyQueue.dispose()
          observer.disconnect()
        }, 'link-preview: user-text cleanup')
        uiCtx.effect(() => uiConv.userText.register(rule), 'link-preview: user-text rule')
        uiCtx.effect(() => uiCtx.slots.inject('conversation.user.text.node', () => uiCtx.slots.register({
          name: 'conversation.user.text.node',
          key: SOURCE,
          priority: 100,
        }, LinkUserTextNode)), 'link-preview: user-text node')
      })
    }

    const source = {
      trigger: '@',
      name: SOURCE,
      order: 50,
      showGroupTitle: false,
      async candidates(_session, req) {
        if (!atRecentLinksEnabled || !recentStore || req?.signal?.aborted) return []
        const items = recentStore.query(req?.query ?? '')
        const section = t('recentSection')
        return items.map(item => ({
          name: item.title,
          description: typeof compactUrlLabel === 'function' ? compactUrlLabel(item.ref) : item.ref,
          icon: 'file',
          section,
          value: item.ref,
        }))
      },
      onPick(pick) {
        if (!pick || pick.action === 'drill') return undefined
        const rawRef = pick.candidate?.value ?? pick.candidate?.name
        const link = parseWithConfig(rawRef) ?? parseLink(rawRef)
        if (!link) return undefined
        const label = (typeof pick.candidate?.label === 'string' && pick.candidate.label.trim()) ||
          (typeof pick.candidate?.name === 'string' && pick.candidate.name.trim()) ||
          link.ref
        recordRecent(link, label)
        return {
          insert: {
            source: SOURCE,
            appearance: 'file',
            ref: link.ref,
            clipboardText: link.ref,
            label,
          },
        }
      },
      codec: { clipboardText: ref => ref, serialize: async ref => ref },
      openReference(_session, { ref }) {
        return openExternalUrl(ref, ctx)
      },
    }

    ctx.effect(() => {
      const unregister = ctx.get('inputTriggers').registerSource(source)
      return () => {
        clearTitleCache()
        recentStore?.clear()
        if (typeof unregister === 'function') unregister()
      }
    }, 'link-preview: native reference codec')

    function PasteScope({ sessionId, inputActions }) {
      const marker = React.useRef(null)
      const hasState = typeof React.useState === 'function'
      const [batchBanner, setBatchBanner] = hasState ? React.useState(null) : [null, () => {}]
      React.useEffect(() => {
        const binding = sessions.binding(sessionId)
        const card = marker.current?.closest('[data-composer-card]')
        if (!binding || !card || !inputActions) return
        const input = ctx.get('conversation').input.for(binding.ctx)
        let pending
        const clearBanner = () => { if (hasState) setBatchBanner(null) }
        const cancel = () => {
          pending?.abort()
          pending = undefined
          clearBanner()
        }
        const stopState = typeof input.state?.subscribe === 'function'
          ? input.state.subscribe(() => {
              if (input.state.getSnapshot()?.phase !== 'plain') cancel()
            })
          : null
        function paste(event) {
          cancel()
          const editor = event.target?.closest?.('[data-composer-input][contenteditable="true"]')
          const data = event.clipboardData
          if (!editor || editor.closest('[data-composer-card]') !== card || !event.cancelable || event.defaultPrevented || !data || data.files.length) return
          const controller = new AbortController()
          const current = () => editor.isConnected && editor.isContentEditable &&
            editor.contains(editor.ownerDocument.activeElement) && sessions.binding(sessionId) === binding &&
            input.state.getSnapshot().phase === 'plain'
          const result = pasteLink(data.getData('text/plain'), {
            session: binding.ctx, actions: inputActions, current, parse: parseWithConfig, cachedTitle, readTitle: readTitleCached, readTitleBatch: readTitleBatchCached, onResolved: recordRecent,
            unavailable: kind => input.notify('error', t(kind === 'mixed' ? 'mixed' : FEISHU_KINDS.has(kind) ? 'document' : 'publicPage')),
            onProgress(info) {
              if (hasState) setBatchBanner({ kind: 'loading', ...info })
            },
            onBatchSettled(info) {
              if (!info?.failed) {
                clearBanner()
                return
              }
              if (info.partial) {
                input.notify('info', t('batchPartial').replace('{ok}', String(info.resolved)).replace('{fail}', String(info.failed)))
              }
              if (hasState && typeof info.retry === 'function') {
                setBatchBanner({
                  kind: 'retry',
                  failed: info.failed,
                  runRetry() {
                    const retryCtrl = new AbortController()
                    pending = retryCtrl
                    clearBanner()
                    Promise.resolve(info.retry(retryCtrl.signal))
                      .finally(() => {
                        if (pending === retryCtrl) {
                          pending = undefined
                          if (hasState) setBatchBanner(prev => prev?.kind === 'loading' ? null : prev)
                        } else if (!pending && hasState) {
                          setBatchBanner(prev => prev?.kind === 'loading' ? null : prev)
                        }
                      })
                      .catch(() => {})
                  },
                })
              }
            },
          }, controller.signal)
          if (result === null) return
          event.preventDefault()
          event.stopPropagation()
          pending = controller
          result.finally(() => {
            if (pending === controller) {
              pending = undefined
              if (hasState) setBatchBanner(prev => prev?.kind === 'loading' ? null : prev)
            } else if (!pending && hasState) {
              setBatchBanner(prev => prev?.kind === 'loading' ? null : prev)
            }
          }).catch(() => {})
        }
        // No public paste hook in 0.2.2: scope to this composer, never edit or style its DOM.
        card.addEventListener('paste', paste, CAPTURE)
        const stopWatching = watchInterruptions(card, card.ownerDocument.defaultView, cancel)
        return () => {
          cancel()
          stopState?.()
          stopWatching()
          card.removeEventListener('paste', paste, CAPTURE)
        }
      }, [sessionId, inputActions])

      if (!batchBanner) {
        return React.createElement('span', { ref: marker, hidden: true, 'aria-hidden': true })
      }
      const overlayWrapStyle = {
        position: 'absolute',
        left: 12,
        bottom: 'calc(100% + 8px)',
        zIndex: 30,
        pointerEvents: 'auto',
      }
      const pillStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        padding: '4px 10px',
        borderRadius: 999,
        fontSize: 12,
        whiteSpace: 'nowrap',
        background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1))',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
        boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
      }
      if (batchBanner.kind === 'loading') {
        return React.createElement('span', { ref: marker, style: overlayWrapStyle },
          React.createElement('span', { style: pillStyle, role: 'status' },
            `${t('batchLoading').replace('{n}', String(batchBanner.total))} (${batchBanner.done}/${batchBanner.total})`))
      }
      return React.createElement('span', { ref: marker, style: overlayWrapStyle },
        React.createElement('span', { 'data-link-preview-retry': '1', style: pillStyle },
          React.createElement('button', {
            type: 'button',
            onMouseDown: ev => { ev.preventDefault(); ev.stopPropagation(); batchBanner.runRetry() },
            style: {
              border: 'none',
              background: 'none',
              padding: 0,
              color: 'var(--dsw-alias-state-business-primary)',
              cursor: 'pointer',
              font: 'inherit',
              fontWeight: 500,
            },
          }, `${t('retry')} (${batchBanner.failed})`)))
    }
    ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: SOURCE, order: 10 }, PasteScope))
  }
  return { inject: ['slots', 'sessions', 'conversation', 'inputTriggers', 'locale'], apply, parseLink, extractLinks, pasteLink, watchInterruptions, readTitle, readTitlesStream }
}
