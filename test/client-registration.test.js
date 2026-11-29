import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Exercise the built module-loader and public slot contract, without rendering a GUI.
test('built client registers the DNS row configuration and localized effective status', () => {
  const registrations = [], dictionaries = new Map()
  const React = { createElement: (type, props) => ({ type, props }) }
  let plugin
  const window = { __ModuleLoader__: { load(module) {
    assert.equal(module.id, 'dsh-inline-link-preview')
    plugin = module.factory(name => {
      assert.equal(name, 'react')
      return React
    })
  } } }
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /headers:\s*\{\s*accept:\s*'application\/json',\s*'x-dsh-inline-preview':\s*'1'/)
  vm.runInNewContext(client, { window, URL, AbortController, AbortSignal })
  const ctx = {
    get: name => name === 'inputTriggers' ? { registerSource: () => () => {} } : {},
    effect: fn => fn(),
    locale: {
      register: (name, entries) => dictionaries.set(name, entries),
      bind: () => key => key,
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (descriptor, component) => { registrations.push({ descriptor, component }) },
    },
  }
  plugin.apply(ctx)
  const row = registrations.find(item => item.descriptor.name === 'plugins.row.config')
  assert.ok(row)
  assert.equal(row.descriptor.key, 'dsh-inline-link-preview#inline-link-preview')
  assert.equal(row.descriptor.locale, 'linkPreviewDnsConfig')
  const words = dictionaries.get('linkPreviewDnsConfig')
  assert.ok(words?.zh?.disclosure.includes('Cloudflare'))
  assert.ok(words?.en?.disclosure.includes('Cloudflare'))
  const keys = ['summaryDescription', 'summaryOn', 'summaryOff', 'disclosure', 'loading', 'unavailable',
    'currentOn', 'currentOff', 'label', 'unsaved', 'draftUnconfirmed', 'readOnly', 'conflict',
    'keepDraft', 'acknowledge', 'discardDraft', 'save', 'saving', 'confirming', 'notConfirmed', 'saved', 'stillPending']
  for (const locale of ['zh', 'en']) {
    for (const key of keys) assert.ok(typeof words?.[locale]?.[key] === 'string' && words[locale][key], `${locale}.${key}`)
  }
  const t = key => words.en[key]
  const form = value => ({ state: { status: 'ready', value: { cloudflareDnsFallback: value }, revision: 1, writable: true } })
  assert.equal(row.component({ form: form(false), t, view: 'summary' }), words.en.summaryOff)
  assert.equal(row.component({ form: form(true), t, view: 'summary' }), words.en.summaryOn)
  assert.equal(row.component({ t, view: 'summary' }), words.en.summaryDescription)
  assert.ok(row.component({ form: form(false), t, view: 'page' }))
})
