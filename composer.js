// Installed as a plain DSH module-loader factory by build-client.js. No editor-private imports.
export function composer(require, parseLink, createDnsConfigUi) {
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
  const PUBLIC_BATCH_CONCURRENCY = 6
  const FEISHU_BATCH_CONCURRENCY = 2
  const URL_TOKEN_RE = /https?:\/\/[^\s\\<>\u0000-\u001f\u007f\ufffc"'`]+/giu
  const CJK_STOP_RE = /[，。！？；：、“”‘’（）【】《》「」『』]/u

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

  function extractLinks(text, maxLinks = MAX_BATCH_LINKS) {
    if (typeof text !== 'string' || text.length > MAX_PASTE_TEXT) return []
    const results = []
    URL_TOKEN_RE.lastIndex = 0
    for (const match of text.matchAll(URL_TOKEN_RE)) {
      const raw = trimMatchedUrl(match[0])
      if (!raw) continue
      const link = parseLink(raw)
      if (!link) continue
      results.push({ rawStart: match.index, rawEnd: match.index + raw.length, link })
      if (results.length >= maxLinks) break
    }
    return results
  }

  async function readTitle(url, signal) {
    const response = await fetch(`/feishu-link-preview?url=${encodeURIComponent(url)}`, {
      credentials: 'same-origin', headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    })
    if (!response.ok) return ''
    const body = await response.json()
    return body?.ok === true && typeof body.title === 'string' ? body.title.trim().replace(/\s+/gu, ' ') : ''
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

    function replaceItem(item, title) {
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
      pasteEnd += delta
      for (const other of items) {
        if (other.start > item.start) {
          other.start += delta
          other.end += delta
        }
      }
      if (pos.start !== pasteEnd) {
        if (!api.actions.insertText('', { start: pasteEnd, end: pasteEnd, draftRev: pos.draftRev })) {
          stopped = true
          return true
        }
        pos = api.actions.captureInsertion()
      }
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
    for (const group of groupMap.values()) {
      const cached = typeof api.cachedTitle === 'function' ? api.cachedTitle(group.lookup) : ''
      if (cached) {
        for (const item of group.items) {
          if (!replaceItem(item, cached)) break
        }
      } else {
        uncached.push(group)
      }
    }

    if (!uncached.length || stopped) return Promise.resolve(anyInserted)

    const feishuGroups = [], publicGroups = []
    for (const group of uncached) {
      if (FEISHU_KINDS.has(group.kind)) feishuGroups.push(group)
      else publicGroups.push(group)
    }

    async function runPool(groups, concurrency) {
      if (!groups.length || stopped || signal.aborted) return
      let nextIndex = 0
      const workers = Array.from({ length: Math.min(concurrency, groups.length) }, async () => {
        while (nextIndex < groups.length && !stopped && !signal.aborted && api.current()) {
          const group = groups[nextIndex++]
          let title = ''
          try { title = await api.readTitle(group.lookup, signal) } catch { /* Keep the usable links. */ }
          if (!title || stopped || signal.aborted || !api.current()) continue
          for (const item of group.items) {
            if (!replaceItem(item, title)) break
          }
        }
      })
      await Promise.all(workers)
    }

    return (async () => {
      await Promise.all([
        runPool(publicGroups, PUBLIC_BATCH_CONCURRENCY),
        runPool(feishuGroups, FEISHU_BATCH_CONCURRENCY),
      ])
      if (!anyInserted && !stopped && !signal.aborted && api.current()) {
        const caret = api.actions.captureInsertion()
        if (caret.draftRev === expectedRev && caret.start === expectedCaret && caret.end === expectedCaret) {
          api.unavailable(items[0].link.kind)
        }
      }
      return anyInserted
    })()
  }

  // null leaves an ordinary paste to DSH. Otherwise the fallback URL is inserted synchronously.
  function pasteLink(text, api, signal) {
    if (signal.aborted || !api.current()) return null
    const link = parseLink(text)
    if (!link) {
      const matches = extractLinks(text, MAX_BATCH_LINKS)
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
      return Promise.resolve(insertChip(api, start, end, pasteEnd, after.draftRev, link.ref, cached, trailing))
    }
    const span = { start, end, draftRev: after.draftRev }
    return (async () => {
      let title = ''
      try { title = await api.readTitle(link.lookup, signal) } catch { /* Keep the usable link. */ }
      if (signal.aborted || !api.current()) return false
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== span.draftRev || caret.start !== pasteEnd || caret.end !== pasteEnd) return false
      if (!title) { api.unavailable(link.kind); return false }
      return insertChip(api, start, end, pasteEnd, span.draftRev, link.ref, title, trailing)
    })()
  }

  function watchInterruptions(card, view, cancel) {
    const interrupt = event => {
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

  const source = {
    trigger: '@', name: SOURCE, showGroupTitle: false,
    candidates: async () => [], onPick: () => undefined,
    codec: { clipboardText: ref => ref, serialize: async ref => ref },
    openReference(_session, { ref }) {
      const link = parseLink(ref)
      if (!link) return false
      window.open(link.ref, '_blank', 'noopener,noreferrer')
      return true
    },
  }

  function apply(ctx) {
    const React = require('react')
    const sessions = ctx.get('sessions')
    ctx.effect(() => ctx.locale.register(NS, {
      zh: {
        document: '未读到飞书标题，已保留网址。请确认登录和文档权限，稍后可重新粘贴。',
        publicPage: '未能读取公开标题，已保留网址，可照常发送。',
      },
      en: {
        document: 'Title unavailable; the URL is still here. Check your lark-cli sign-in and document access, then paste again shortly.',
        publicPage: 'No public title was available. The URL is still here and can be sent as usual.',
      },
    }), 'link-preview: paste feedback')
    const t = ctx.locale.bind(NS)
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
      },
    }), 'link-preview: DNS config locale')
    // The bundle page does not supply a row form. Follow the same Host namespace
    // through the shared settings service, without making paste depend on it.
    const { ConfigSlot, createDnsConfigStore } = createDnsConfigUi(require)
    ctx.inject(['configForms'], settingsCtx => {
      const forms = settingsCtx.get('configForms')
      const store = createDnsConfigStore({ form: forms.get('inline-link-preview') })
      settingsCtx.effect(() => () => store.dispose(), 'link-preview: settings state')
      settingsCtx.effect(() => forms.whileServed(['inline-link-preview'], () =>
        settingsCtx.slots.inject('plugins.bundle.config', () => settingsCtx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-inline-link-preview', locale: DNS_NS,
        }, props => React.createElement(ConfigSlot, { ...props, store })))), 'link-preview: plugin settings')
    })
    const titleCache = new Map()
    function cachedTitle(url) {
      const entry = titleCache.get(url)
      if (!entry) return ''
      if (entry.expiresAt <= Date.now()) {
        titleCache.delete(url)
        return ''
      }
      titleCache.delete(url)
      titleCache.set(url, entry)
      return entry.title
    }
    async function readTitleCached(url, signal) {
      const cached = cachedTitle(url)
      if (cached) return cached
      const title = await readTitle(url, signal)
      if (title && !signal.aborted) {
        const kind = parseLink(url)?.kind
        const ttl = FEISHU_KINDS.has(kind) ? FEISHU_CACHE_TTL_MS : PUBLIC_CACHE_TTL_MS
        titleCache.delete(url)
        titleCache.set(url, { title, expiresAt: Date.now() + ttl })
        if (titleCache.size > CLIENT_CACHE_MAX) titleCache.delete(titleCache.keys().next().value)
      }
      return title
    }

    ctx.effect(() => {
      const unregister = ctx.get('inputTriggers').registerSource(source)
      return () => {
        titleCache.clear()
        if (typeof unregister === 'function') unregister()
      }
    }, 'link-preview: native reference codec')

    function PasteScope({ sessionId, inputActions }) {
      const marker = React.useRef(null)
      React.useEffect(() => {
        const binding = sessions.binding(sessionId)
        const card = marker.current?.closest('[data-composer-card]')
        if (!binding || !card || !inputActions) return
        const input = ctx.get('conversation').input.for(binding.ctx)
        let pending
        const cancel = () => { pending?.abort(); pending = undefined }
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
            session: binding.ctx, actions: inputActions, current, cachedTitle, readTitle: readTitleCached,
            unavailable: kind => input.notify('error', t(FEISHU_KINDS.has(kind) ? 'document' : 'publicPage')),
          }, controller.signal)
          if (result === null) return
          event.preventDefault()
          event.stopPropagation()
          pending = controller
          result.finally(() => { if (pending === controller) pending = undefined }).catch(() => {})
        }
        // No public paste hook in 0.2.2: scope to this composer, never edit or style its DOM.
        card.addEventListener('paste', paste, CAPTURE)
        const stopWatching = watchInterruptions(card, card.ownerDocument.defaultView, cancel)
        return () => {
          cancel()
          stopWatching()
          card.removeEventListener('paste', paste, CAPTURE)
        }
      }, [sessionId, inputActions])
      return React.createElement('span', { ref: marker, hidden: true, 'aria-hidden': true })
    }
    ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, id: SOURCE, order: 10 }, PasteScope))
  }
  return { inject: ['slots', 'sessions', 'conversation', 'inputTriggers', 'locale'], apply, parseLink, extractLinks, pasteLink, watchInterruptions }
}
