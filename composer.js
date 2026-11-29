// Installed as a plain DSH module-loader factory by build-client.js. No editor-private imports.
export function composer(require, parseLink, createDnsConfigUi) {
  const SOURCE = 'feishu-link-preview' // stable across upgrades for restored drafts
  const SLOT = 'conversation.input.overlay'
  const NS = 'feishuLinkPreview'
  const DNS_NS = 'linkPreviewDnsConfig'
  const CAPTURE = { capture: true }

  async function readTitle(url, signal) {
    const response = await fetch(`/feishu-link-preview?url=${encodeURIComponent(url)}`, {
      credentials: 'same-origin', headers: { accept: 'application/json', 'x-dsh-inline-preview': '1' },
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
    ctx.effect(() => ctx.locale.register(DNS_NS, {
      zh: {
        summaryDescription: '配置 Cloudflare 备用 DNS（默认关闭）',
        summaryOn: '上次读取：Cloudflare 备用 DNS 已开启', summaryOff: '上次读取：Cloudflare 备用 DNS 已关闭',
        disclosure: '默认关闭。开启后，仅当系统 DNS 对该域名的解析结果至少有一个 IPv4、没有 IPv6，且所有 IPv4 均位于 198.18.0.0/15 时，才会向 Cloudflare 查询域名，不含网址路径或查询参数；这可能绕过自定义 DNS。已发送的请求无法撤回，离开页面也不会取消已提交的保存。',
        loading: '正在读取配置，暂无法确定开关状态。', unavailable: '无法读取配置，暂无法确定开关状态。',
        currentOn: '上次读取的配置：开启（实际状态可能已变化）。', currentOff: '上次读取的配置：关闭（实际状态可能已变化）。',
        label: '启用 Cloudflare 备用 DNS', unsaved: '此草稿尚未提交，未由本页面应用。', draftUnconfirmed: '此草稿已提交，但尚未确认最终配置。',
        readOnly: '配置为只读，不能保存；可以在本页丢弃草稿。', conflict: '上次读取的配置已发生变化；请核对后保留或丢弃草稿。',
        keepDraft: '核对上次读取并保留草稿', acknowledge: '确认已核对上次读取', discardDraft: '丢弃本地草稿',
        save: '保存', saving: '正在提交保存…', confirming: '已提交，正在等待配置读取确认…',
        notConfirmed: '未能确认是否保存；写入可能仍会完成，离开页面不会取消写入。请核对上次读取的配置后再决定是否重新保存。',
        saved: '已保存，并已读取到对应配置。', stillPending: '先前保存尚未返回，本页暂不允许重试；离开页面不会取消请求。',
      },
      en: {
        summaryDescription: 'Configure Cloudflare fallback DNS (off by default)',
        summaryOn: 'Last read: Cloudflare fallback DNS on', summaryOff: 'Last read: Cloudflare fallback DNS off',
        disclosure: 'Off by default. When enabled, the domain name is sent to Cloudflare only if the system DNS answers for that domain include at least one IPv4 address, no IPv6 addresses, and all IPv4 addresses are in 198.18.0.0/15. URL paths and query parameters are not sent. This may bypass custom DNS. Sent requests cannot be recalled, and leaving this page does not cancel a submitted save.',
        loading: 'Reading the configuration; the setting is not yet known.', unavailable: 'The configuration could not be read; the setting is not known.',
        currentOn: 'Last read: on (the actual setting may have changed).', currentOff: 'Last read: off (the actual setting may have changed).',
        label: 'Enable Cloudflare fallback DNS', unsaved: 'This draft has not been submitted or applied by this page.', draftUnconfirmed: 'This draft was submitted, but the final configuration is not confirmed.',
        readOnly: 'The configuration is read-only and cannot be saved; you can discard the local draft.', conflict: 'The last-read configuration has changed. Review it before keeping or discarding the draft.',
        keepDraft: 'Review the last-read setting and keep the draft', acknowledge: 'I have reviewed the last-read setting', discardDraft: 'Discard local draft',
        save: 'Save', saving: 'Submitting the save…', confirming: 'Submitted; waiting for the configuration read to confirm…',
        notConfirmed: 'The save could not be confirmed. It may still complete, and leaving this page will not cancel it. Review the last-read setting before deciding whether to save again.',
        saved: 'Saved and confirmed by a subsequent configuration read.', stillPending: 'The previous save has not returned; retries are blocked on this page. Leaving the page will not cancel the request.',
      },
    }), 'link-preview: DNS config locale')
    const { ConfigSlot } = createDnsConfigUi(require)
    ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
      name: 'plugins.row.config', key: 'dsh-inline-link-preview#inline-link-preview', locale: DNS_NS,
    }, ConfigSlot))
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
