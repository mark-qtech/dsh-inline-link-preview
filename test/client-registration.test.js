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

function makeContext({ service = true, served = true, initialValue = true } = {}) {
  const registrations = [], dictionaries = new Map(), effects = [], subscribers = new Set(), operations = []
  const namespaces = []
  let source
  let snapshot = { status: 'ready', value: { cloudflareDnsFallback: initialValue }, revision: 7, writable: true }
  const form = {
    getSnapshot: () => snapshot,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener) },
    async mutate(ops, revision) {
      operations.push({ ops, revision })
      if (revision !== snapshot.revision) return false
      snapshot = { ...snapshot, value: { cloudflareDnsFallback: ops[0].value }, revision: revision + 1 }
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
      return {}
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    inject(names, callback) {
      assert.equal(names.length, 1)
      assert.equal(names[0], 'configForms')
      if (service) callback(ctx)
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
