// Installed as a plain DSH module-loader factory by build-client.js. No editor-private imports.
export function composer(require, parseLink) {
  const SOURCE = 'feishu-link-preview' // stable across upgrades for restored drafts
  const SLOT = 'conversation.input.overlay'
  const NS = 'feishuLinkPreview'
  const CAPTURE = { capture: true }

  async function readTitle(url, signal) {
    const response = await fetch(`/feishu-link-preview?url=${encodeURIComponent(url)}`, {
      credentials: 'same-origin', headers: { accept: 'application/json' },
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    })
    if (!response.ok) return ''
    const body = await response.json()
    return body?.ok === true && typeof body.title === 'string' ? body.title.trim().replace(/\s+/gu, ' ') : ''
  }

  // null leaves an ordinary paste to DSH. Otherwise the fallback URL is inserted synchronously.
  function pasteLink(text, api, signal) {
    const link = parseLink(text)
    if (!link || signal.aborted || !api.current()) return null
    const before = api.actions.captureInsertion()
    const leading = text.slice(0, text.length - text.trimStart().length), trailing = text.slice(text.trimEnd().length)
    if (!api.actions.insertText(leading + link.ref + trailing, before)) return null
    const after = api.actions.captureInsertion()
    // Use editor offsets (a previous chip/quote counts as one), not indexOf in the expanded draft.
    const start = before.start + leading.length, end = start + link.ref.length, pasteEnd = end + trailing.length
    if (after.start !== pasteEnd || after.end !== pasteEnd) return Promise.resolve(false)
    const span = { start, end, draftRev: after.draftRev }
    return (async () => {
      let title = ''
      try { title = await api.readTitle(link.lookup, signal) } catch { /* Keep the usable link. */ }
      if (signal.aborted || !api.current()) return false
      const caret = api.actions.captureInsertion()
      if (caret.draftRev !== span.draftRev || caret.start !== pasteEnd || caret.end !== pasteEnd) return false
      if (!title) { api.unavailable(link.kind); return false }
      const inserted = api.session.bail(api.session, 'slash/input-insert-reference', { span, reference: {
        source: SOURCE, appearance: 'file', ref: link.ref, clipboardText: link.ref, label: title,
      } }) === true
      if (inserted && trailing) {
        // The native chip leaves the caret before any pasted suffix and may add one ASCII space.
        // Touch only our own separator/whitespace in this synchronous turn, never the text after it.
        const chipEnd = start + 1, addedSpace = trailing[0] !== ' ', pos = api.actions.captureInsertion()
        if (pos.draftRev === span.draftRev + 1 && pos.start === chipEnd + Number(addedSpace) && pos.end === pos.start) {
          const finish = pos.end + trailing.length
          api.actions.insertText(addedSpace ? trailing : '', {
            start: addedSpace ? chipEnd : finish, end: finish, draftRev: pos.draftRev,
          })
        }
      }
      return inserted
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
        document: '未读到飞书标题，已保留网址。请确认登录和文档权限，约一分钟后可重新粘贴。',
        publicPage: '未能读取公开标题，已保留网址，可照常发送。',
      },
      en: {
        document: 'Title unavailable; the URL is unchanged. Check your lark-cli sign-in and document access, then paste again in a minute.',
        publicPage: 'No public title was available. The URL is still here and can be sent as usual.',
      },
    }), 'link-preview: paste feedback')
    const t = ctx.locale.bind(NS)
    ctx.effect(() => ctx.get('inputTriggers').registerSource(source), 'link-preview: native reference codec')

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
            session: binding.ctx, actions: inputActions, current, readTitle,
            unavailable: kind => input.notify('error', t(kind === 'docx' || kind === 'wiki' ? 'document' : 'publicPage')),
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
  return { inject: ['slots', 'sessions', 'conversation', 'inputTriggers', 'locale'], apply, parseLink, pasteLink, watchInterruptions }
}
