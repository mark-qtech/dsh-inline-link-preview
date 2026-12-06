// Self-contained UserText rule & renderer for sent messages and queue previews.
// Bundled deterministically into client.js by build-client.js; zero runtime imports.

export function tryRequire(req, ...ids) {
  if (typeof req !== 'function') return null
  for (const id of ids) {
    try {
      const mod = req(id)
      if (mod) return mod
    } catch {
      // Optional dependency absent in older DSH builds or test doubles.
    }
  }
  return null
}

const MAX_USERTEXT_SCAN = 262_144
const LAZY_MAX_CONCURRENCY = 3

export function detectPlatform(kind, ref) {
  if (kind === 'wechat') return 'wechat'
  if (kind === 'github') return 'github'
  if (kind && kind !== 'web') return 'feishu'
  let host = '', path = ''
  try {
    const u = new URL(ref)
    host = u.hostname.toLowerCase()
    path = u.pathname
  } catch {
    return 'web'
  }
  if (host === 'mp.weixin.qq.com') return 'wechat'
  if (/^(?:www\.)?github\.com$/.test(host)) return 'github'
  if (/(?:^|\.)(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(host)) return 'feishu'
  if (/^(?:www\.|m\.)?bilibili\.com$/.test(host) || /^(?:www\.)?b23\.tv$/.test(host)) return 'bilibili'
  if (/^(?:www\.|m\.|music\.)?youtube\.com$/.test(host) || host === 'youtu.be') return 'youtube'
  if (/^(?:www\.)?vimeo\.com$/.test(host)) return 'vimeo'
  if (host === 'open.spotify.com') return 'spotify'
  if (/^(?:www\.)?huggingface\.co$/.test(host)) return 'huggingface'
  if (/^(?:www\.)?modelscope\.cn$/.test(host)) return 'modelscope'
  if (/^(?:www\.)?openreview\.net$/.test(host)) return 'openreview'
  if (/^(?:www\.)?npmjs\.com$/.test(host)) return 'npm'
  if (/^(?:www\.)?pypi\.org$/.test(host)) return 'pypi'
  if (/^(?:www\.)?crates\.io$/.test(host)) return 'crates'
  if (/^(?:www\.)?rubygems\.org$/.test(host)) return 'rubygems'
  if (/^(?:www\.)?arxiv\.org$/.test(host)) return 'arxiv'
  if (/^[a-z]{2,3}(?:-[a-z]{2,4})?(?:\.m)?\.wikipedia\.org$/.test(host)) return 'wikipedia'
  if (/^(?:www\.)?(?:stackoverflow|serverfault|superuser|askubuntu)\.com$/.test(host) || /^[a-z][a-z0-9-]*\.stackexchange\.com$/.test(host)) return 'stackexchange'
  if (/^(?:www\.|old\.)?reddit\.com$/.test(host)) return 'reddit'
  if (host === 'open.feishu.cn' || host === 'www.feishu.cn' || host === 'www.larksuite.com') return 'feishu'
  void path
  return 'web'
}

export function compactUrlLabel(ref) {
  try {
    const u = new URL(ref)
    const cleanPath = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')
    const raw = u.hostname + cleanPath
    return raw.length <= 48 ? raw : raw.slice(0, 47) + '…'
  } catch {
    return typeof ref === 'string' && ref.length > 48 ? ref.slice(0, 47) + '…' : String(ref ?? '')
  }
}

export function createTitleStore({ isFeishuKind, publicTtlMs = 10 * 60 * 1000, feishuTtlMs = 60 * 1000, maxEntries = 200 } = {}) {
  const entries = new Map()
  const listeners = new Set()
  let version = 0

  function notify() {
    version++
    for (const listener of [...listeners]) {
      try { listener() } catch {}
    }
  }

  function get(key) {
    if (!key) return ''
    const entry = entries.get(key)
    if (!entry) return ''
    if (entry.expiresAt <= Date.now()) {
      entries.delete(key)
      return ''
    }
    return entry.title
  }

  function set(key, title, kind) {
    if (!key || !title) return
    const ttl = isFeishuKind?.(kind) ? feishuTtlMs : publicTtlMs
    entries.delete(key)
    entries.set(key, { title, kind, expiresAt: Date.now() + ttl })
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value)
    notify()
  }

  function setMany(list) {
    if (!Array.isArray(list) || !list.length) return
    let wrote = false
    const now = Date.now()
    for (const item of list) {
      const key = item?.key, title = item?.title, kind = item?.kind
      if (!key || !title) continue
      const ttl = isFeishuKind?.(kind) ? feishuTtlMs : publicTtlMs
      entries.delete(key)
      entries.set(key, { title, kind, expiresAt: now + ttl })
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value)
      wrote = true
    }
    if (wrote) notify()
  }

  function clear() {
    if (!entries.size && version === 0) return
    entries.clear()
    notify()
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  return { get, set, setMany, clear, subscribe, getVersion: () => version, get size() { return entries.size } }
}

export function createLazyPreviewQueue({ readTitle, titleStore, parseLink, concurrency = LAZY_MAX_CONCURRENCY } = {}) {
  const queued = new Set()
  const pending = []
  let active = 0
  let disposed = false

  function drain() {
    if (disposed) return
    while (active < concurrency && pending.length > 0) {
      const lookup = pending.shift()
      if (!lookup || titleStore?.get(lookup)) {
        queued.delete(lookup)
        continue
      }
      active++
      Promise.resolve()
        .then(() => readTitle(lookup))
        .catch(() => '')
        .finally(() => {
          active--
          queued.delete(lookup)
          drain()
        })
    }
  }

  function enqueue(lookup) {
    if (disposed || !lookup || queued.has(lookup) || titleStore?.get(lookup)) return false
    if (parseLink && !parseLink(lookup)) return false
    queued.add(lookup)
    pending.push(lookup)
    drain()
    return true
  }

  function dispose() {
    disposed = true
    pending.length = 0
    queued.clear()
  }

  return { enqueue, dispose, get activeCount() { return active }, get queuedCount() { return pending.length } }
}

export function createLinkUserText(require, parseLink) {
  const React = require('react')
  const h = React.createElement

  const PLATFORM_GLYPHS = {
    feishu: { color: '#1456f0', paths: [['rect', { x: 2, y: 2, width: 12, height: 12, rx: 3, fill: 'currentColor', opacity: 0.14 }], ['path', { d: 'M4.5 5.2L9.6 3.6l1.9 3.1-3.8 1.5zM4.5 8.8l5-1.9 2 3-5.2 2.5z', fill: 'currentColor' }]] },
    github: { color: 'currentColor', paths: [['path', { d: 'M8 1.6a6.4 6.4 0 0 0-2.02 12.47c.32.06.44-.14.44-.31v-1.2c-1.79.39-2.17-.76-2.17-.76-.29-.74-.72-.94-.72-.94-.59-.4.04-.39.04-.39.65.05.99.67.99.67.58.99 1.52.7 1.89.54.06-.42.23-.7.41-.86-1.43-.16-2.93-.72-2.93-3.18 0-.7.25-1.28.67-1.73-.07-.16-.29-.82.06-1.71 0 0 .54-.17 1.78.66a6.2 6.2 0 0 1 3.24 0c1.24-.83 1.78-.66 1.78-.66.35.89.13 1.55.06 1.71.42.45.67 1.03.67 1.73 0 2.47-1.5 3.02-2.94 3.18.23.2.44.59.44 1.2v1.77c0 .17.12.37.44.31A6.4 6.4 0 0 0 8 1.6z', fill: 'currentColor' }]] },
    wechat: { color: '#07c160', paths: [['rect', { x: 2, y: 3, width: 9, height: 7.5, rx: 3.5, fill: 'currentColor' }], ['rect', { x: 6, y: 6.5, width: 8, height: 6.5, rx: 3, fill: 'currentColor', opacity: 0.72 }]] },
    bilibili: { color: '#fb7299', paths: [['path', { d: 'M5.2 2.4l1.7 1.6h2.2l1.7-1.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', fill: 'none' }], ['rect', { x: 2.2, y: 4.2, width: 11.6, height: 9, rx: 2.2, stroke: 'currentColor', strokeWidth: 1.4, fill: 'none' }], ['path', { d: 'M5.6 7.8v1.6M10.4 7.8v1.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }]] },
    youtube: { color: '#ff0033', paths: [['rect', { x: 1.8, y: 3.4, width: 12.4, height: 9.2, rx: 2.4, fill: 'currentColor' }], ['path', { d: 'M6.6 5.9l4 2.1-4 2.1z', fill: '#fff' }]] },
    vimeo: { color: '#1ab7ea', paths: [['circle', { cx: 8, cy: 8, r: 6.2, fill: 'currentColor', opacity: 0.16 }], ['path', { d: 'M4.8 6.4c.6-.7 1.4-.9 1.9-.2l1.1 3.7c.5-.8 1.4-2.1 1.4-2.9 0-.6-.5-.7-1-.6.4-1.3 2.8-1.5 2.8.4 0 1.8-2.2 5-3.6 5-.8 0-1.2-.9-1.7-2.6l-.8-2.3c-.2-.4-.4-.5-.9-.2z', fill: 'currentColor' }]] },
    spotify: { color: '#1db954', paths: [['circle', { cx: 8, cy: 8, r: 6.2, fill: 'currentColor' }], ['path', { d: 'M4.7 6.5c2.2-.6 4.7-.4 6.6.6M5.2 8.7c1.8-.5 3.9-.3 5.4.5M5.8 10.7c1.4-.3 2.9-.2 4.1.4', stroke: '#fff', strokeWidth: 1.25, strokeLinecap: 'round', fill: 'none' }]] },
    huggingface: { color: '#f59e0b', paths: [['circle', { cx: 8, cy: 8, r: 6, fill: 'currentColor', opacity: 0.18 }], ['circle', { cx: 8, cy: 8, r: 5.5, stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }], ['circle', { cx: 6.1, cy: 6.8, r: 0.9, fill: 'currentColor' }], ['circle', { cx: 9.9, cy: 6.8, r: 0.9, fill: 'currentColor' }], ['path', { d: 'M5.6 9.4c.6 1 1.5 1.4 2.4 1.4s1.8-.4 2.4-1.4', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', fill: 'none' }]] },
    modelscope: { color: '#6366f1', paths: [['rect', { x: 2.2, y: 2.2, width: 11.6, height: 11.6, rx: 3, stroke: 'currentColor', strokeWidth: 1.4, fill: 'none' }], ['path', { d: 'M5 10.5V5.5l3 3 3-3v5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' }]] },
    openreview: { color: '#8c1b13', paths: [['path', { d: 'M3.2 2.2h6.8l2.8 2.8v8.8H3.2z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', fill: 'none' }], ['path', { d: 'M5.4 7.4h5.2M5.4 10h3.8', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }]] },
    npm: { color: '#cb3837', paths: [['rect', { x: 2, y: 3, width: 12, height: 10, rx: 1.6, fill: 'currentColor' }], ['path', { d: 'M4.5 10.8V5.2h7v5.6H9.6V7H7.8v3.8z', fill: '#fff' }]] },
    pypi: { color: '#3775a9', paths: [['path', { d: 'M8 2L13 4.8v6.4L8 14l-5-2.8V4.8z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', fill: 'none' }], ['circle', { cx: 8, cy: 8, r: 1.8, fill: 'currentColor' }]] },
    crates: { color: '#d97706', paths: [['path', { d: 'M8 2.1l5.2 2.9v5.9L8 13.9l-5.2-3V5z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', fill: 'none' }], ['path', { d: 'M2.8 5L8 8l5.2-3M8 8v5.9', stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }]] },
    rubygems: { color: '#e9573f', paths: [['path', { d: 'M4.5 3h7L14 6.2 8 13.4 2 6.2z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', fill: 'currentColor', fillOpacity: 0.16 }]] },
    arxiv: { color: '#b31b1b', paths: [['path', { d: 'M3.5 2.5h6l3 3v8h-9z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', fill: 'none' }], ['path', { d: 'M5.5 7l5 4.2M10.5 7l-5 4.2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }]] },
    wikipedia: { color: 'currentColor', paths: [['circle', { cx: 8, cy: 8, r: 6, stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }], ['path', { d: 'M4.6 5.6l1.7 5.2 1.7-3.4 1.7 3.4 1.7-5.2', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round', fill: 'none' }]] },
    stackexchange: { color: '#f48024', paths: [['path', { d: 'M4.2 10v2.6h7.6V10M5.4 9.2h5.2M5.6 7l5 .7M6.3 4.8l4.7 1.6', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', fill: 'none' }]] },
    reddit: { color: '#ff4500', paths: [['circle', { cx: 8, cy: 8.6, r: 5.2, fill: 'currentColor', opacity: 0.15 }], ['circle', { cx: 8, cy: 8.6, r: 4.8, stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }], ['circle', { cx: 6.3, cy: 8.4, r: 0.8, fill: 'currentColor' }], ['circle', { cx: 9.7, cy: 8.4, r: 0.8, fill: 'currentColor' }], ['path', { d: 'M8 3.8l1-1.8 1.8.4', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round', fill: 'none' }]] },
    web: { color: 'currentColor', paths: [['circle', { cx: 8, cy: 8, r: 5.8, stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }], ['path', { d: 'M2.4 8h11.2M8 2.2c1.7 1.6 2.5 3.6 2.5 5.8S9.7 12.2 8 13.8C6.3 12.2 5.5 10.2 5.5 8S6.3 3.8 8 2.2z', stroke: 'currentColor', strokeWidth: 1.1, fill: 'none' }]] },
  }

  function PlatformIcon({ platform = 'web', size, style }) {
    const glyph = PLATFORM_GLYPHS[platform] ?? PLATFORM_GLYPHS.web
    return h('svg', {
      viewBox: '0 0 16 16',
      width: size ?? 16,
      height: size ?? 16,
      'aria-hidden': 'true',
      'data-platform-icon': platform,
      style: {
        width: size ?? '1em',
        height: size ?? '1em',
        marginRight: 4,
        verticalAlign: '-0.125em',
        display: 'inline-block',
        color: glyph.color,
        ...style,
      },
    }, glyph.paths.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })))
  }

  function createLinkUserTextRule({ sourceId, URL_TOKEN_RE, trimMatchedUrl, computeExcludedRanges, getPolicyOptions }) {
    let cachedText = null
    let cachedExcluded = null
    const re = new RegExp(URL_TOKEN_RE.source, URL_TOKEN_RE.flags)
    return {
      id: sourceId,
      order: 40,
      match(text, from) {
        if (typeof text !== 'string' || !text || text.length > MAX_USERTEXT_SCAN) return undefined
        if (text !== cachedText) {
          cachedText = text
          cachedExcluded = computeExcludedRanges(text)
        }
        const excluded = cachedExcluded
        const policy = typeof getPolicyOptions === 'function' ? getPolicyOptions() : undefined
        re.lastIndex = Math.max(0, from)
        let exIdx = 0
        let match
        while ((match = re.exec(text)) !== null) {
          const raw = trimMatchedUrl(match[0])
          if (!raw) continue
          const rawStart = match.index
          const rawEnd = rawStart + raw.length
          if (rawStart < from) continue
          while (exIdx < excluded.length && excluded[exIdx][1] <= rawStart) exIdx++
          if (exIdx < excluded.length && excluded[exIdx][0] < rawEnd && excluded[exIdx][1] > rawStart) continue
          const link = parseLink(raw, policy)
          if (!link) continue
          return {
            id: sourceId,
            start: rawStart,
            end: rawEnd,
            data: {
              ref: link.ref,
              lookup: link.lookup,
              kind: link.kind,
              platform: detectPlatform(link.kind, link.ref),
            },
          }
        }
        return undefined
      },
    }
  }

  function createSharedViewportObserver() {
    let observer = null
    const callbacks = new WeakMap()
    function observe(el, onVisible) {
      if (!el || typeof IntersectionObserver !== 'function') return () => {}
      if (!observer) {
        observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue
            const cb = callbacks.get(entry.target)
            if (cb) {
              callbacks.delete(entry.target)
              try { observer.unobserve(entry.target) } catch {}
              cb()
            }
          }
        }, { rootMargin: '120px' })
      }
      callbacks.set(el, onVisible)
      observer.observe(el)
      return () => {
        callbacks.delete(el)
        try { observer.unobserve(el) } catch {}
      }
    }
    return {
      observe,
      disconnect() {
        try { observer?.disconnect() } catch {}
        observer = null
      },
    }
  }

  function createLinkUserTextNode({ titleStore, lazyQueue, observer, getHistoryPreviewEnabled, getLabels, configStore, openExternalUrl }) {
    void getLabels
    return function LinkUserTextNode({ node, raw, interactive = false, sessionId, useContextMenu }) {
      const data = node?.data ?? {}
      const ref = typeof data.ref === 'string' && data.ref ? data.ref : (typeof raw === 'string' ? raw : '')
      const lookupUrl = typeof data.lookup === 'string' && data.lookup ? data.lookup : ref
      const platform = typeof data.platform === 'string' ? data.platform : detectPlatform(data.kind, ref)
      const anchorRef = typeof React.useRef === 'function' ? React.useRef(null) : null
      const hasState = typeof React.useState === 'function'
      const [active, setActive] = hasState ? React.useState(false) : [false, null]

      const title = typeof React.useSyncExternalStore === 'function' && titleStore
        ? React.useSyncExternalStore(titleStore.subscribe, () => titleStore.get(lookupUrl), () => titleStore.get(lookupUrl))
        : (titleStore?.get(lookupUrl) ?? '')

      const historyEnabled = typeof React.useSyncExternalStore === 'function' && configStore
        ? React.useSyncExternalStore(configStore.subscribe, () => Boolean(getHistoryPreviewEnabled?.()), () => Boolean(getHistoryPreviewEnabled?.()))
        : Boolean(getHistoryPreviewEnabled?.())

      if (typeof React.useEffect === 'function') {
        React.useEffect(() => {
          if (title || !historyEnabled || !lazyQueue || !lookupUrl) return
          const el = anchorRef?.current
          if (el && observer && typeof IntersectionObserver === 'function') {
            return observer.observe(el, () => { lazyQueue.enqueue(lookupUrl) })
          }
          lazyQueue.enqueue(lookupUrl)
          return undefined
        }, [title, historyEnabled, lookupUrl])
      }

      const hasMemo = typeof React.useMemo === 'function'
      const compactLabel = hasMemo ? React.useMemo(() => compactUrlLabel(ref), [ref]) : compactUrlLabel(ref)
      const safeRef = hasMemo
        ? React.useMemo(() => parseLink(ref)?.ref ?? '', [ref])
        : (parseLink(ref)?.ref ?? '')
      const displayLabel = title || compactLabel
      const nativeTitle = title ? `${title}\n${ref}` : ref

      const chipStyle = {
        display: 'inline',
        maxWidth: '100%',
        margin: '0 2px',
        color: 'var(--dsw-alias-link, var(--dsw-alias-state-business-primary))',
        fontWeight: 500,
        whiteSpace: 'inherit',
        overflowWrap: 'anywhere',
        textAlign: 'inherit',
        textDecoration: interactive && active ? 'underline dotted currentColor' : 'none',
        textUnderlineOffset: '3px',
      }

      const children = [
        h(PlatformIcon, { key: 'icon', platform }),
        displayLabel,
      ]

      if (interactive && safeRef) {
        let triggerProps = {}
        if (sessionId && typeof useContextMenu === 'function') {
          try {
            const bindings = useContextMenu()
            if (bindings && typeof bindings.getTriggerProps === 'function') {
              triggerProps = bindings.getTriggerProps(() => ({
                kind: 'url',
                value: { sessionId, url: safeRef },
              })) ?? {}
            }
          } catch {}
        }
        const {
          onPointerEnter: triggerPointerEnter,
          onPointerLeave: triggerPointerLeave,
          onFocus: triggerFocus,
          onBlur: triggerBlur,
          ...restTriggerProps
        } = triggerProps

        return h('a', {
          ref: anchorRef,
          href: safeRef,
          target: '_blank',
          rel: 'noopener noreferrer',
          'data-ref-chip': 'link-preview',
          'data-platform': platform,
          title: nativeTitle,
          style: { ...chipStyle, cursor: 'pointer' },
          ...restTriggerProps,
          onPointerEnter: event => {
            triggerPointerEnter?.(event)
            setActive?.(true)
          },
          onPointerLeave: event => {
            triggerPointerLeave?.(event)
            setActive?.(false)
          },
          onFocus: event => {
            triggerFocus?.(event)
            setActive?.(true)
          },
          onBlur: event => {
            triggerBlur?.(event)
            setActive?.(false)
          },
          onClick: event => {
            if (event.button !== undefined && event.button !== 0) return
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            if (event.detail > 1 || (event.detail !== 0 && event.currentTarget?.ownerDocument?.getSelection?.()?.isCollapsed === false)) {
              event.preventDefault?.()
              return
            }
            event.preventDefault?.()
            if (typeof openExternalUrl === 'function') openExternalUrl(safeRef)
            else window.open(safeRef, '_blank', 'noopener,noreferrer')
          },
        }, ...children)
      }

      return h('span', {
        ref: anchorRef,
        'data-ref-chip': 'link-preview',
        'data-platform': platform,
        title: nativeTitle,
        style: chipStyle,
      }, ...children)
    }
  }

  return {
    PlatformIcon,
    createLinkUserTextRule,
    createSharedViewportObserver,
    createLinkUserTextNode,
  }
}
