import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Check the real built module's registration and Host form contract; this does
// not render a React page or claim to verify the running Desktop UI.
function loadClient() {
  let plugin
  const React = { createElement: (type, props) => ({ type, props }) }
  const window = { __ModuleLoader__: { load(module) {
    assert.equal(module.id, 'dsh-inline-link-preview')
    plugin = module.factory(name => {
      assert.equal(name, 'react')
      return React
    })
  } } }
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /headers:\s*\{\s*accept:\s*'application\/json',\s*'x-dsh-inline-preview':\s*'1'/)
  vm.runInNewContext(client, { window, URL, AbortController, AbortSignal, setTimeout, clearTimeout })
  return plugin
}

function makeContext({ service = true, served = true, initialValue = true, initialHistory = false, uiConversation = null } = {}) {
  const registrations = [], dictionaries = new Map(), effects = [], subscribers = new Set(), operations = []
  const namespaces = []
  let source
  let snapshot = {
    status: 'ready',
    value: { cloudflareDnsFallback: initialValue, historyMessagePreview: initialHistory },
    revision: 7,
    writable: true,
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener) },
    async mutate(ops, revision) {
      operations.push({ ops, revision })
      if (revision !== snapshot.revision) return false
      snapshot = {
        ...snapshot,
        value: { ...snapshot.value, [ops[0].path[0]]: ops[0].value },
        revision: revision + 1,
      }
      for (const listener of [...subscribers]) listener()
      return true
    },
  }
  const forms = {
    get(namespace) { namespaces.push(namespace); return form },
    whileServed(ids, callback) {
      assert.equal(ids.length, 1)
      assert.equal(ids[0], 'inline-link-preview')
      return served ? callback() : () => {}
    },
  }
  const ctx = {
    get(name) {
      if (name === 'inputTriggers') return { registerSource(value) { source = value; return () => {} } }
      if (name === 'configForms' && service) return forms
      if (name === 'uiConversation' && uiConversation) return uiConversation
      return {}
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    inject(names, callback) {
      assert.equal(names.length, 1)
      assert.ok(names[0] === 'configForms' || names[0] === 'uiConversation')
      if (names[0] === 'configForms' && service) callback(ctx)
      if (names[0] === 'uiConversation' && uiConversation) callback(ctx)
    },
    locale: {
      register: (name, entries) => { dictionaries.set(name, entries); return () => {} },
      bind: () => key => key,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register(descriptor, component) { registrations.push({ descriptor, component }); return () => {} },
    },
  }
  return { ctx, registrations, dictionaries, effects, subscribers, operations, namespaces, get source() { return source } }
}

test('bundle settings use the same served Host form and preserve its enabled value', async () => {
  const plugin = loadClient()
  const env = makeContext()
  plugin.apply(env.ctx)
  const bundle = env.registrations.find(item => item.descriptor.name === 'plugins.bundle.config')
  assert.ok(bundle)
  assert.equal(bundle.descriptor.key, 'dsh-inline-link-preview')
  assert.equal(bundle.descriptor.locale, 'linkPreviewDnsConfig')
  assert.equal(env.registrations.some(item => item.descriptor.name === 'plugins.row.config'), false)
  assert.deepEqual(env.namespaces, ['inline-link-preview'])
  assert.equal(env.subscribers.size, 1)

  const words = env.dictionaries.get('linkPreviewDnsConfig')
  const keys = ['summaryDescription', 'summaryOn', 'summaryOff', 'disclosure', 'conditionSummary', 'conditionDetail', 'loading', 'unavailable',
    'currentOn', 'currentOff', 'label', 'unsaved', 'draftUnconfirmed', 'readOnly', 'conflict',
    'acknowledge', 'discardDraft', 'reviewAndSave', 'saving', 'confirming', 'notConfirmed', 'stillPending']
  for (const locale of ['zh', 'en']) {
    for (const key of keys) assert.ok(typeof words?.[locale]?.[key] === 'string' && words[locale][key], `${locale}.${key}`)
    assert.match(words[locale].disclosure, /Cloudflare/)
    assert.match(words[locale].conditionDetail, /198\.18\.0\.0\/15/)
  }
  assert.match(words.zh.disclosure, /默认开启/)
  assert.match(words.zh.disclosure, /阿里 DNS/)
  assert.match(words.zh.disclosure, /223\.5\.5\.5/)
  assert.match(words.zh.disclosure, /出口 IP/)
  assert.match(words.zh.disclosure, /立即尝试保存/)
  assert.match(words.zh.disclosure, /离开页面不会取消/)
  assert.match(words.en.disclosure, /on by default/i)
  assert.match(words.en.disclosure, /AliDNS/)
  assert.match(words.en.disclosure, /223\.5\.5\.5/)
  assert.match(words.en.disclosure, /network source IP/)
  assert.match(words.en.disclosure, /submitted immediately/)
  assert.match(words.en.disclosure, /leaving the page does not cancel/)
  // Inspect the component registration/props only; do not emulate rendering.
  const page = bundle.component({ view: 'page', t: key => words.en[key] })
  const again = bundle.component({ view: 'page', t: key => words.en[key] })
  const store = page.props.store
  assert.equal(again.props.store, store, 'page re-entry uses the same plugin-lifetime store')
  assert.equal(store.getSnapshot().host.value, true, 'existing enabled choice must not be reset')
  const before = store.getSnapshot()
  assert.equal(store.set(false, before.host, before.state.draft), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(env.operations.length, 1)
  assert.equal(env.operations[0].revision, 7)
  assert.equal(env.operations[0].ops[0].op, 'set')
  assert.equal(env.operations[0].ops[0].path[0], 'cloudflareDnsFallback')
  assert.equal(env.operations[0].ops[0].value, false)
  assert.equal(store.getSnapshot().host.value, false)
  assert.ok(env.source, 'paste source remains registered')
  assert.ok(env.registrations.some(item => item.descriptor.name === 'conversation.input.overlay'))
  for (const dispose of env.effects.reverse()) dispose()
  assert.equal(env.subscribers.size, 0, 'plugin cleanup unsubscribes from, but does not dispose, the Host form')
})

test('explicit saved false value is preserved without resetting to true', () => {
  const env = makeContext({ initialValue: false })
  loadClient().apply(env.ctx)
  const bundle = env.registrations.find(item => item.descriptor.name === 'plugins.bundle.config')
  const words = env.dictionaries.get('linkPreviewDnsConfig')
  const page = bundle.component({ view: 'page', t: key => words.en[key] })
  assert.equal(page.props.store.getSnapshot().host.value, false)
  assert.equal(page.props.store.getSnapshot().state.draft, false)
  assert.equal(env.operations.length, 0)
  for (const dispose of env.effects.reverse()) dispose()
})

test('paste remains registered if configForms is absent or its namespace is unserved', () => {
  for (const options of [{ service: false }, { served: false }]) {
    const env = makeContext(options)
    loadClient().apply(env.ctx)
    assert.ok(env.source)
    assert.ok(env.registrations.some(item => item.descriptor.name === 'conversation.input.overlay'))
    assert.equal(env.registrations.some(item => item.descriptor.name === 'plugins.bundle.config'), false)
    for (const dispose of env.effects.reverse()) dispose()
    assert.equal(env.subscribers.size, 0)
  }
})

test('mixed/lang locales exist, DNS toggle clears client titleCache without extra form subscribers, and wiki_space cache isolates lang', async () => {
  const effectCleanups = [], fetchedUrls = []
  let langMode = 'zh', fetchCount = 0
  const fakeElement = Object.assign(new EventTarget(), {
    isConnected: true,
    isContentEditable: true,
    ownerDocument: null,
    contains: el => el === fakeElement,
    closest(sel) {
      if (sel === '[data-composer-card]') return fakeCard
      if (sel === '[data-composer-input][contenteditable="true"]') return fakeElement
      return null
    },
  })
  fakeElement.ownerDocument = { activeElement: fakeElement }
  const cardListeners = new Map()
  const fakeCard = {
    ownerDocument: { defaultView: new EventTarget() },
    addEventListener(type, fn) {
      if (!cardListeners.has(type)) cardListeners.set(type, new Set())
      cardListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { cardListeners.get(type)?.delete(fn) },
    dispatchPaste(event) {
      for (const fn of [...(cardListeners.get('paste') ?? [])]) fn(event)
    },
  }
  const marker = { current: { closest: sel => sel === '[data-composer-card]' ? fakeCard : null } }
  const React = {
    createElement: (type, props) => ({ type, props }),
    useRef: () => marker,
    useEffect: fn => { effectCleanups.push(fn()) },
  }
  let plugin
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(client, {
    window: { __ModuleLoader__: { load(mod) { plugin = mod.factory(() => React) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    async fetch(url) {
      fetchCount++
      fetchedUrls.push(url)
      const isEn = url.includes('lang=en')
      return { ok: true, async json() { return { ok: true, title: `${isEn ? 'EN' : 'ZH'} Title #${fetchCount}` } } }
    },
  })

  const env = makeContext()
  const baseGet = env.ctx.get.bind(env.ctx)
  let draftRev = 1, text = ''
  const sessionCtx = {
    bail(_origin, _event, { span, reference }) {
      if (span.draftRev !== draftRev) return false
      text = text.slice(0, span.start) + '\ufffc ' + text.slice(span.end)
      draftRev++
      return reference.label !== undefined
    },
  }
  const binding = { ctx: sessionCtx }
  env.ctx.get = name => {
    if (name === 'sessions') return { binding: () => binding }
    if (name === 'conversation') {
      return { input: { for: () => ({ state: { getSnapshot: () => ({ phase: 'plain' }) }, notify() {} }) } }
    }
    return baseGet(name)
  }
  env.ctx.locale = {
    register: (name, entries) => { env.dictionaries.set(name, entries); return () => {} },
    bind: ns => key => env.dictionaries.get(ns)?.[langMode]?.[key] ?? key,
  }

  plugin.apply(env.ctx)
  assert.equal(env.subscribers.size, 1, 'must subscribe to store rather than duplicating form subscriptions')

  const pasteDict = env.dictionaries.get('feishuLinkPreview')
  for (const locale of ['zh', 'en']) {
    assert.equal(pasteDict[locale].lang, locale)
    assert.ok(typeof pasteDict[locale].mixed === 'string' && pasteDict[locale].mixed.length > 0)
  }

  const overlay = env.registrations.find(item => item.descriptor.name === 'conversation.input.overlay')
  const inputActions = {
    captureInsertion: () => ({ start: text.length, end: text.length, draftRev }),
    insertText(value, at) {
      if (at.draftRev !== draftRev) return false
      text = text.slice(0, at.start) + value + text.slice(at.end)
      draftRev++
      return true
    },
  }
  overlay.component({ sessionId: 's1', inputActions })

  const pasteUrl = async rawUrl => {
    text = ''
    draftRev = 1
    let prevented = false
    const event = {
      type: 'paste',
      target: fakeElement,
      cancelable: true,
      get defaultPrevented() { return prevented },
      clipboardData: { files: [], getData: () => rawUrl },
      preventDefault() { prevented = true },
      stopPropagation() {},
    }
    fakeCard.dispatchPaste(event)
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // First paste fetches; second paste hits titleCache (0 new fetches).
  await pasteUrl('https://example.com/page')
  assert.equal(fetchCount, 1)
  await pasteUrl('https://example.com/page')
  assert.equal(fetchCount, 1)

  // Toggling cloudflareDnsFallback clears client titleCache -> next paste fetches again.
  const bundle = env.registrations.find(item => item.descriptor.name === 'plugins.bundle.config')
  const words = env.dictionaries.get('linkPreviewDnsConfig')
  const store = bundle.component({ view: 'page', t: key => words.en[key] }).props.store
  const before = store.getSnapshot()
  assert.equal(store.set(false, before.host, before.state.draft), true)
  await new Promise(resolve => setImmediate(resolve))
  await pasteUrl('https://example.com/page')
  assert.equal(fetchCount, 2)

  // wiki_space separates zh and en cache keys.
  const spaceUrl = 'https://team.feishu.cn/wiki/space/7123456789012345678'
  await pasteUrl(spaceUrl)
  assert.equal(fetchCount, 3)
  assert.ok(fetchedUrls.at(-1).endsWith('&lang=zh'))
  await pasteUrl(spaceUrl)
  assert.equal(fetchCount, 3)
  langMode = 'en'
  await pasteUrl(spaceUrl)
  assert.equal(fetchCount, 4)
  assert.ok(fetchedUrls.at(-1).endsWith('&lang=en'))

  for (const cleanup of effectCleanups.reverse()) cleanup?.()
  for (const dispose of env.effects.reverse()) dispose()
})

test('registers conversation UserText rule (order 40) & node slot sharing titleStore cache and lazy-fetching only when historyMessagePreview is enabled', async () => {
  const registeredRules = []
  const uiConversation = {
    userText: {
      register(rule) {
        registeredRules.push(rule)
        return () => {}
      },
    },
  }
  let plugin
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const fetched = []
  let observeCallback = null
  const sidebarOpened = []
  vm.runInNewContext(client, {
    window: { __ModuleLoader__: { load(mod) { plugin = mod.factory(id => {
      if (id === 'react') {
        return {
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
          useRef: () => ({ current: { id: 'anchor-el' } }),
          useEffect: fn => fn(),
          useSyncExternalStore: (_sub, snap) => snap(),
        }
      }
      throw Error('unexpected require: ' + id)
    }) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    IntersectionObserver: class {
      observe(_el, ..._args) {}
      unobserve() {}
      disconnect() {}
    },
    async fetch(url) {
      fetched.push(url)
      return { ok: true, async json() { return { ok: true, title: 'Lazy Loaded History Title' } } }
    },
  })

  // Test rule order=40 and code/markdown skipping.
  const env = makeContext({ initialHistory: false, uiConversation })
  const baseGet = env.ctx.get.bind(env.ctx)
  env.ctx.get = name => {
    if (name === 'sidebarRightTabs') return { get: id => id === 'browser' ? { id: 'browser' } : undefined }
    if (name === 'sidebarRight') return { openTab: (...args) => sidebarOpened.push(args) }
    if (name === 'configForms') return {
      ...baseGet('configForms'),
      get(ns) {
        if (ns === 'ui-chat') return { getSnapshot: () => ({ value: { linkOpening: 'sidebar' } }) }
        return baseGet('configForms').get(ns)
      },
    }
    return baseGet(name)
  }
  let observedEl = null
  const customClient = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const envEffects = []
  plugin.apply(env.ctx)

  assert.equal(registeredRules.length, 1)
  const rule = registeredRules[0]
  assert.equal(rule.id, 'feishu-link-preview')
  assert.equal(rule.order, 40)
  const msg = 'See `https://ignored.example.com` and [label](https://ignored2.example.com) then <https://ok.example.com/1>'
  const m1 = rule.match(msg, 0, { read: () => undefined })
  assert.ok(m1)
  assert.equal(m1.id, 'feishu-link-preview')
  assert.equal(msg.slice(m1.start, m1.end), 'https://ok.example.com/1')
  assert.equal(m1.data.ref, 'https://ok.example.com/1')
  assert.equal(rule.match(msg, m1.end, { read: () => undefined }), undefined)

  const nodeReg = env.registrations.find(item => item.descriptor.name === 'conversation.user.text.node')
  assert.ok(nodeReg)
  assert.equal(nodeReg.descriptor.key, 'feishu-link-preview')

  // When historyMessagePreview is false: zero network fetches!
  const renderedOff = nodeReg.component({
    node: { id: 'feishu-link-preview', start: 0, end: 24, data: m1.data },
    raw: 'https://ok.example.com/1',
    interactive: false,
  })
  assert.equal(renderedOff.type, 'span')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(fetched.length, 0)

  // Interactive link binds useContextMenu url target and routes clicks through sidebarRight when linkOpening is sidebar.
  const menuTargets = []
  const renderedInteractive = nodeReg.component({
    node: { id: 'feishu-link-preview', start: 0, end: 24, data: m1.data },
    raw: 'https://ok.example.com/1',
    interactive: true,
    sessionId: 'sess-1',
    useContextMenu: () => ({
      getTriggerProps(targetFn) {
        return {
          tabIndex: 0,
          onContextMenu() { menuTargets.push(targetFn()) },
        }
      },
    }),
  })
  assert.equal(renderedInteractive.type, 'a')
  renderedInteractive.props.onContextMenu()
  assert.deepEqual(JSON.parse(JSON.stringify(menuTargets)), [{ kind: 'url', value: { sessionId: 'sess-1', url: 'https://ok.example.com/1' } }])
  renderedInteractive.props.onClick({ button: 0, detail: 1, currentTarget: {}, preventDefault() {} })
  assert.deepEqual(JSON.parse(JSON.stringify(sidebarOpened)), [['browser', { params: { url: 'https://ok.example.com/1' } }]])

  // Turn historyMessagePreview on via bundle settings -> uncached node entering viewport fetches title cleanly.
  const bundle = env.registrations.find(item => item.descriptor.name === 'plugins.bundle.config')
  const store = bundle.component({ view: 'page', t: key => key }).props.store
  assert.equal(store.getSettings().values.historyMessagePreview, false)
  assert.equal(await store.setField('historyMessagePreview', true), true)
  assert.equal(store.getSettings().values.historyMessagePreview, true)

  // Render with real IntersectionObserver trigger using custom VM sandbox.
  let ioPlugin
  const ioFetched = []
  vm.runInNewContext(customClient, {
    window: { __ModuleLoader__: { load(mod) { ioPlugin = mod.factory(id => {
      if (id === 'react') {
        return {
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
          useRef: () => ({ current: { id: 'anchor-el' } }),
          useEffect: fn => fn(),
          useSyncExternalStore: (_sub, snap) => snap(),
        }
      }
      throw Error('unexpected')
    }) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    IntersectionObserver: class {
      constructor(cb) { observeCallback = cb }
      observe(el) { observedEl = el }
      unobserve() {}
      disconnect() {}
    },
    async fetch(url) {
      ioFetched.push(url)
      return { ok: true, async json() { return { ok: true, title: 'Viewport Fetched Title' } } }
    },
  })
  const ioEnv = makeContext({ initialHistory: true, uiConversation: { userText: { register: () => () => {} } } })
  ioPlugin.apply(ioEnv.ctx)
  const ioNode = ioEnv.registrations.find(item => item.descriptor.name === 'conversation.user.text.node')
  ioNode.component({
    node: { id: 'feishu-link-preview', start: 0, end: 24, data: m1.data },
    raw: 'https://ok.example.com/1',
    interactive: true,
  })
  assert.ok(observedEl)
  assert.equal(ioFetched.length, 0, 'must wait for intersection before fetching')
  observeCallback([{ target: observedEl, isIntersecting: true }])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(ioFetched.length, 1)

  const renderedAfter = ioNode.component({
    node: { id: 'feishu-link-preview', start: 0, end: 24, data: m1.data },
    raw: 'https://ok.example.com/1',
    interactive: true,
  })
  assert.equal(renderedAfter.type, 'a')
  assert.ok(renderedAfter.children.includes('Viewport Fetched Title'))

  for (const dispose of [...env.effects, ...ioEnv.effects, ...envEffects].reverse()) dispose()
})

test('Milestone 3 registers M3 locales, activates @ recent links (order 50), propagates live policy settings, and clears caches', async () => {
  const registeredRules = []
  const uiConversation = { userText: { register(rule) { registeredRules.push(rule); return () => {} } } }
  const subscribers = new Set()
  const operations = []
  const effectCleanups = []
  const fetchCalls = []
  let nextTitle = 'First React Guide'
  let snapshot = {
    status: 'ready',
    revision: 1,
    writable: true,
    value: {
      cloudflareDnsFallback: true,
      proxyMode: 'off',
      historyMessagePreview: false,
      githubCliPrivate: false,
      larkCliPath: '',
      ignoredDomains: '',
      atRecentLinks: true,
      stripTrackingParams: true,
    },
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) },
    async mutate(ops, revision) {
      operations.push({ ops, revision })
      if (revision !== snapshot.revision) return false
      snapshot = { ...snapshot, value: { ...snapshot.value, [ops[0].path[0]]: ops[0].value }, revision: revision + 1 }
      for (const fn of [...subscribers]) fn()
      return true
    },
  }

  let plugin, source
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const overlayRegistrations = []
  const dictionaries = new Map()
  const effects = []
  const fakeElement = Object.assign(new EventTarget(), {
    isConnected: true,
    isContentEditable: true,
    ownerDocument: null,
    contains: el => el === fakeElement,
    closest(sel) {
      if (sel === '[data-composer-card]') return fakeCard
      if (sel === '[data-composer-input][contenteditable="true"]') return fakeElement
      return null
    },
  })
  fakeElement.ownerDocument = { activeElement: fakeElement }
  const fakeCard = {
    listeners: new Map(),
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn) },
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) },
    ownerDocument: { defaultView: { addEventListener() {}, removeEventListener() {} } },
    closest: sel => sel === '[data-composer-card]' ? fakeCard : null,
    dispatchPaste(ev) { for (const fn of [...(this.listeners.get('paste') ?? [])]) fn(ev) },
  }

  vm.runInNewContext(client, {
    window: { __ModuleLoader__: { load(mod) { plugin = mod.factory(() => ({
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useRef: () => ({ current: fakeCard }),
      useEffect: fn => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c) },
      useState: init => [init, () => {}],
      useSyncExternalStore: (_sub, snap) => snap(),
    })) } } },
    URL,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    async fetch(url, init) {
      fetchCalls.push({ url, init })
      if (url === '/feishu-link-preview/cache/clear') return { ok: true, async json() { return { ok: true, cleared: true } } }
      return { ok: true, async json() { return { ok: true, title: nextTitle } } }
    },
  })

  let text = '', draftRev = 1
  const sessionCtx = {
    bail(_origin, _event, { span }) {
      if (span.draftRev !== draftRev) return false
      text = text.slice(0, span.start) + '\ufffc ' + text.slice(span.end)
      draftRev++
      return true
    },
  }
  const binding = { ctx: sessionCtx }

  plugin.apply({
    get(name) {
      if (name === 'inputTriggers') return { registerSource(v) { source = v; return () => {} } }
      if (name === 'sessions') return { binding: id => id === 's1' ? binding : null }
      if (name === 'conversation') return { input: { for: () => ({ state: { getSnapshot: () => ({ phase: 'plain' }) }, notify() {} }) } }
      if (name === 'configForms') return { get: () => form, whileServed: (_ids, fn) => fn() }
      if (name === 'uiConversation') return uiConversation
      return {}
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d },
    inject(names, cb) {
      if (names[0] === 'configForms' || names[0] === 'uiConversation') {
        cb({
          get: name => name === 'configForms' ? { get: () => form, whileServed: (_ids, fn) => fn() } : uiConversation,
          effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d },
          slots: {
            inject: (_n, fn) => fn(),
            register(desc, comp) { overlayRegistrations.push({ descriptor: desc, component: comp }); return () => {} },
          },
        })
      }
    },
    locale: { register(ns, dict) { dictionaries.set(ns, dict); return () => {} }, bind: () => key => key },
    slots: {
      inject: (_n, fn) => fn(),
      register(desc, comp) { overlayRegistrations.push({ descriptor: desc, component: comp }); return () => {} },
    },
  })

  assert.equal(subscribers.size, 1, 'single form subscriber invariant must hold in M3')
  assert.equal(source.trigger, '@')
  assert.equal(source.order, 50)
  assert.equal(source.showGroupTitle, false)

  // Verify M3 locale keys in both zh and en.
  const dnsDict = dictionaries.get('linkPreviewDnsConfig')
  const pasteDict = dictionaries.get('feishuLinkPreview')
  const requiredDnsKeys = [
    'proxyLabel', 'proxyHelp', 'proxyUrlLabel', 'proxyBoundary', 'githubCliLabel', 'githubCliHelp',
    'diagTitle', 'diagCheckBtn', 'diagChecking', 'diagMissing', 'diagAuthOk', 'diagAuthFail',
    'diagProxyLabel', 'diagCacheLabel', 'diagError', 'proxyStatus_off', 'proxyStatus_active-loopback',
    'proxyStatus_unset', 'proxyStatus_rejected-non-loopback', 'cacheClearBtn', 'cacheClearing',
    'cacheCleared', 'testUrlPlaceholder', 'testBtn', 'testRunning', 'testUnavailable',
    'advancedSummary', 'atRecentLinksLabel', 'atRecentLinksHelp', 'stripTrackingLabel',
    'stripTrackingHelp', 'larkCliPathLabel', 'ignoredDomainsLabel',
  ]
  for (const locale of ['zh', 'en']) {
    assert.ok(typeof pasteDict?.[locale]?.recentSection === 'string' && pasteDict[locale].recentSection)
    for (const k of requiredDnsKeys) assert.ok(typeof dnsDict?.[locale]?.[k] === 'string' && dnsDict[locale][k], `${locale}.${k}`)
  }

  // Trigger paste of 4 links -> populates recentStore LRU.
  const overlay = overlayRegistrations.find(r => r.descriptor.name === 'conversation.input.overlay')
  overlay.component({
    sessionId: 's1',
    inputActions: {
      captureInsertion: () => ({ start: text.length, end: text.length, draftRev }),
      insertText(v, at) {
        if (at.draftRev !== draftRev) return false
        text = text.slice(0, at.start) + v + text.slice(at.end)
        draftRev++
        return true
      },
    },
  })
  const doPaste = async (url, label) => {
    nextTitle = label
    text = ''; draftRev = 1
    let prevented = false
    fakeCard.dispatchPaste({
      type: 'paste', target: fakeElement, cancelable: true,
      get defaultPrevented() { return prevented },
      clipboardData: { files: [], getData: () => url },
      preventDefault() { prevented = true },
      stopPropagation() {},
    })
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await doPaste('https://example.org/a', 'Alpha Link')
  await doPaste('https://example.org/b', 'Beta Link')
  await doPaste('https://example.org/c', 'Gamma Link')
  await doPaste('https://example.org/d?utm_source=social#h1', 'Delta Guide')

  // Bare @ returns top 3 most recent (tracking parameter stripped from ref).
  const bare = await source.candidates({ sessionId: 's1' }, { query: '', position: 'inline', signal: new AbortController().signal })
  assert.deepEqual(Array.from(bare, c => c.name), ['Delta Guide', 'Gamma Link', 'Beta Link'])
  assert.equal(bare[0].value, 'https://example.org/d#h1')
  assert.equal(bare[0].section, 'recentSection')

  // Keyword filter finds older item cleanly and onPick returns insert outcome.
  const filtered = await source.candidates({ sessionId: 's1' }, { query: 'alpha', position: 'inline', signal: new AbortController().signal })
  assert.equal(filtered.length, 1)
  const picked = source.onPick({ candidate: filtered[0], session: { sessionId: 's1' }, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 6, draftRev: 1 } })
  assert.deepEqual({ ...picked, insert: { ...picked.insert } }, {
    insert: {
      source: 'feishu-link-preview',
      appearance: 'file',
      ref: 'https://example.org/a',
      clipboardText: 'https://example.org/a',
      label: 'Alpha Link',
    },
  })

  // Turn off atRecentLinks and filter an ignored domain live via store.setField.
  const bundle = overlayRegistrations.find(r => r.descriptor.name === 'plugins.bundle.config')
  const store = bundle.component({ view: 'page', t: key => key }).props.store
  await store.setField('atRecentLinks', false)
  assert.deepEqual([...await source.candidates({ sessionId: 's1' }, { query: '', signal: new AbortController().signal })], [])
  await store.setField('ignoredDomains', 'ignored.org')
  assert.equal(registeredRules[0].match('check https://sub.ignored.org/post', 0), undefined)
  assert.ok(registeredRules[0].match('check https://example.org/post', 0))

  // clearServerCache clears client titleCache & recentStore too.
  await store.setField('atRecentLinks', true)
  assert.ok((await source.candidates({ sessionId: 's1' }, { query: '', signal: new AbortController().signal })).length > 0)
  await store.clearServerCache()
  assert.deepEqual([...await source.candidates({ sessionId: 's1' }, { query: '', signal: new AbortController().signal })], [])

  for (const cleanup of [...effectCleanups, ...effects].reverse()) cleanup?.()
  assert.equal(subscribers.size, 0)
})



