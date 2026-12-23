import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { IncomingMessage, ServerResponse, createServer, get as httpGet } from 'node:http'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { apply, buildCliCandidates, Config, createBatchHandler, createCacheClearHandler, createCliResolver, createDiagnosticsHandler, createHandler, createMetadataLookup, feishuInspectCommand, parseLooseJson } from '../index.js'
import { parseLink } from '../link-policy.js'

const doc = 'https://team.feishu.cn/docx/ExampleDoc0001'
const github = 'https://github.com/octocat/Hello-World'
const wx = 'https://mp.weixin.qq.com/s/ArticleSlug'
const web = 'https://example.com/article?q=sample'
const owner = { peer: { principal: { kind: 'owner' } } }
const makeCtx = admission => ({ connection: { admit: () => admission } })
async function invoke(handler, url, method = 'GET', headers = {}) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
  await handler({ url: '/feishu-link-preview?url=' + encodeURIComponent(url), method, headers: { 'x-dsh-inline-preview': '1', ...headers } }, res)
  return res
}

test('the real route checks ownership before all reads; HEAD does not start network work', async () => {
  let hits = 0
  const metadata = async () => { hits++; return { ok: false, error: 'unavailable' } }
  for (const [admission, status] of [[{ rejection: 401 }, 401], [{ rejection: 403 }, 403], [{ peer: { principal: { kind: 'visitor' } } }, 403], [null, 403]]) {
    assert.equal((await invoke(createHandler(makeCtx(admission), metadata), github)).statusCode, status)
  }
  const get = createHandler(makeCtx(owner), metadata)
  assert.equal((await invoke(get, github, 'GET', { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal((await invoke(get, github, 'GET', { 'sec-fetch-site': 'same-site' })).statusCode, 403)
  assert.equal((await invoke(get, github, 'GET', { 'sec-fetch-site': 'none' })).statusCode, 403)
  assert.equal((await invoke(get, github, 'GET', { 'sec-fetch-site': 'same-origin', 'x-dsh-inline-preview': undefined })).statusCode, 403)
  assert.equal((await invoke(get, github, 'GET', { 'x-dsh-inline-preview': 'wrong' })).statusCode, 403)
  const preflight = await invoke(get, github, 'OPTIONS', { 'origin': 'https://evil.example', 'access-control-request-headers': 'x-dsh-inline-preview' })
  assert.equal(preflight.statusCode, 405)
  assert.equal(preflight.headers['access-control-allow-origin'], undefined)
  assert.equal(preflight.headers['access-control-allow-headers'], undefined)
  assert.equal((await invoke(get, github, 'POST')).statusCode, 405)
  assert.equal((await invoke(get, github, 'HEAD', { 'x-dsh-inline-preview': undefined })).statusCode, 200)
  assert.equal((await invoke(get, 'https://localhost/doc')).statusCode, 400)
  assert.equal((await invoke(get, web + '&token=sample')).statusCode, 400)
  assert.equal(hits, 0)
})

test('WebServer-authenticated peer is reused without a second connection.admit', async () => {
  let admits = 0
  const ctx = { connection: { admit: () => { admits++; return { rejection: 401 } } } }
  const metadata = async () => ({ ok: true, kind: 'web', title: 'Example Domain' })
  const handler = createHandler(ctx, metadata)
  const invokeWithPeer = async peer => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
    const req = { url: '/feishu-link-preview?url=' + encodeURIComponent(web), method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }
    await handler(req, res, peer)
    return res
  }

  const allowed = await invokeWithPeer({ principal: { kind: 'owner' } })
  assert.equal(allowed.statusCode, 200)
  assert.equal(allowed.body.title, 'Example Domain')
  const denied = await invokeWithPeer({ principal: { kind: 'visitor' } })
  assert.equal(denied.statusCode, 403)
  assert.equal(admits, 0)
})

test('route -> policy -> reader -> extracted title: distinct Feishu, GitHub, WeChat and web paths', async () => {
  const publicReads = [], documentReads = []
  const pages = new Map([
    [github, '<html><head><title>GitHub - octocat/Hello-World</title></head></html>'],
    [wx, '<html><head><meta property="og:title" content="微信文章测试"></head></html>'],
    [web, '<html><head><title>Public &amp; readable</title></head></html>'],
  ])
  const lookup = createMetadataLookup({
    async inspectDocument(url) { documentReads.push(url); return '飞书标题' },
    async readHtml(url, { allowUrl }) {
      publicReads.push(url); assert.equal(allowUrl(new URL(url)), true)
      for (const blocked of ['http://localhost/', doc, 'https://example.com/login', web + '&token=fixture']) {
        assert.equal(allowUrl(new URL(blocked)), false)
      }
      if (url === wx) assert.equal(allowUrl(new URL('https://mp.weixin.qq.com/cgi-bin/login')), false)
      return { html: pages.get(url), url, contentType: 'text/html' }
    },
  })
  const get = createHandler(makeCtx(owner), lookup)
  for (const [url, kind, pattern] of [
    [doc + '?disposable_login_token=sample#p', 'docx', /飞书标题/], [github + '#readme', 'github', /octocat\/Hello-World/],
    [wx + '?scene=1&pass_ticket=sample#rd', 'wechat', /微信文章测试/], [web + '#part', 'web', /Public & readable/],
  ]) {
    const res = await invoke(get, url)
    assert.equal(res.statusCode, 200); assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.body.ok, true, `lookup failed for ${url}: ${JSON.stringify(res.body)}`); assert.equal(res.body.kind, kind); assert.match(res.body.title, pattern)
    assert.deepEqual(Object.keys(res.body).sort(), ['kind','ok','title'])
  }
  assert.deepEqual(documentReads, [doc]); assert.deepEqual(publicReads, [github, wx, web])
})

test('Feishu JSON parser handles bounded progress output and refuses excessive candidates', () => {
  assert.deepEqual(parseLooseJson('progress: {not-json}\n{"ok":true,"data":{"title":"Title"}}'), { ok: true, data: { title: 'Title' } })
  assert.equal(parseLooseJson('{not-json}\n'.repeat(8) + '{"ok":true}'), null)
  assert.equal(parseLooseJson('{"a":'.repeat(10000)), null)
})

test('Feishu labels strip bidi controls and bound long titles without decoding HTML entities', async () => {
  const cases = [
    ['  A &amp; B\u202e\t C  ', 'A &amp; B C'],
    ['x'.repeat(198) + '😀' + 'z', 'x'.repeat(198) + '…'],
    ['\u202e\u0000', ''],
  ]
  for (const [input, expected] of cases) {
    const get = createHandler(makeCtx(owner), createMetadataLookup({ async inspectDocument() { return input } }))
    const result = (await invoke(get, doc)).body
    if (!expected) assert.deepEqual(result, { ok: false, error: 'unavailable' })
    else { assert.equal(result.ok, true); assert.equal(result.title, expected); assert.ok(result.title.length <= 200) }
  }
})

test('no title or transport failure: title-only response fails closed and negative result is cached', async () => {
  for (const fail of ['empty', 'throw']) {
    let count = 0
    const get = createHandler(makeCtx(owner), createMetadataLookup({ async readHtml(url) {
      count++; if (fail === 'throw') throw Error('internal detail')
      return { url, html: '<html></html>' }
    } }))
    for (let i = 0; i < 2; i++) assert.deepEqual((await invoke(get, web)).body, { ok: false, error: 'unavailable' })
    assert.equal(count, 1)
  }
})

test('npm package pages use only the fixed registry path and verify name/version before returning a title', async () => {
  const requested = 'https://www.npmjs.com/package/dsh-inline-link-preview/v/0.5.0-beta.1?tab=readme#details'
  const registryUrl = 'https://registry.npmjs.org/dsh-inline-link-preview/0.5.0-beta.1'
  let jsonReads = 0, htmlReads = 0
  const lookup = createMetadataLookup({
    publicDnsFallback: true,
    async readJson(url, options) {
      jsonReads++
      assert.equal(url, registryUrl)
      assert.equal(options.publicDnsFallback, true)
      assert.ok(options.signal instanceof AbortSignal)
      assert.equal(options.allowUrl(new URL(registryUrl)), true)
      for (const denied of [registryUrl + '?x=1', registryUrl + '/other', 'https://registry.npmjs.org.evil.example/pkg', 'http://registry.npmjs.org/pkg']) {
        assert.equal(options.allowUrl(new URL(denied)), false)
      }
      return { name: 'dsh-inline-link-preview', version: '0.5.0-beta.1', description: '<ignored>' }
    },
    async readHtml() { htmlReads++; throw Error('not expected') },
  })
  const get = createHandler(makeCtx(owner), lookup)
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await invoke(get, requested)).body, { ok: true, kind: 'web', title: 'dsh-inline-link-preview@0.5.0-beta.1 - npm' })
  }
  assert.equal(jsonReads, 1)
  assert.equal(htmlReads, 0)
  assert.equal((await invoke(get, requested + '&token=fixture')).statusCode, 400)
})

test('invalid npm registry metadata cannot create a chip; ordinary HTML fallback shares privacy and timeout options', async () => {
  const requested = 'https://www.npmjs.com/package/pkg/v/1.2.3'
  const cases = [{ name: 'wrong', version: '1.2.3' }, { name: 'pkg', version: '2.0.0' }, null]
  for (const data of cases) {
    let registrySignal, registryBudget
    const lookup = createMetadataLookup({
      async readJson(_url, options) {
        registrySignal = options.signal; registryBudget = options.budget
        assert.equal(options.publicDnsFallback, false); assert.ok(Object.isFrozen(registryBudget))
        return data
      },
      async readHtml(url, options) {
        assert.equal(url, requested)
        assert.equal(options.publicDnsFallback, false)
        assert.equal(options.signal, registrySignal)
        assert.equal(options.budget, registryBudget)
        assert.equal(options.allowUrl(new URL(url)), true)
        return { url, html: '<html></html>' }
      },
    })
    assert.deepEqual(await lookup(parseLink(requested)), { ok: false, error: 'unavailable' })
  }
  const fallback = createMetadataLookup({
    async readJson() { throw Error('503') },
    async readHtml(url) { return { url, html: '<title>Original npm page</title>' } },
  })
  assert.equal((await fallback(parseLink(requested))).title, 'Original npm page')
})

test('npm lookalike hosts and unsupported npm routes do not reach registry adapter', async () => {
  let jsonReads = 0
  const lookup = createMetadataLookup({
    async readJson() { jsonReads++; throw Error('not expected') },
    async readHtml(url) { return { url, html: '<title>Public page</title>' } },
  })
  for (const url of ['https://www.npmjs.com.evil.org/package/pkg', 'https://www.npmjs.com/package/pkg/v/latest', 'https://www.npmjs.com/loginx']) {
    assert.equal((await lookup(parseLink(url))).title, 'Public page')
  }
  assert.equal(jsonReads, 0)
})

test('npm query variants reuse only a verified package version title', async () => {
  let jsonReads = 0
  const lookup = createMetadataLookup({
    async readJson(url) {
      jsonReads++
      const version = new URL(url).pathname.split('/').at(-1)
      return { name: 'pkg', version }
    },
    async readHtml() { throw Error('HTML is not expected') },
  })
  const first = 'https://www.npmjs.com/package/pkg/v/1.2.3?tab=readme'
  const second = 'https://npmjs.com/package/pkg/v/1.2.3?tab=versions'
  const differentVersion = 'https://www.npmjs.com/package/pkg/v/2.0.0?tab=readme'
  assert.equal((await lookup(parseLink(first))).title, 'pkg@1.2.3 - npm')
  assert.equal((await lookup(parseLink(second))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 1)
  assert.equal((await lookup(parseLink(differentVersion))).title, 'pkg@2.0.0 - npm')
  assert.equal(jsonReads, 2)
})

test('npm HTML fallback and invalid registry data never seed the verified cache', async () => {
  let jsonReads = 0, htmlReads = 0
  const lookup = createMetadataLookup({
    async readJson() {
      jsonReads++
      return jsonReads === 1 ? { name: 'other', version: '1.2.3' } : { name: 'pkg', version: '1.2.3' }
    },
    async readHtml(url) {
      htmlReads++
      return { url, html: '<html><title>Unverified page title</title></html>' }
    },
  })
  const page = 'https://www.npmjs.com/package/pkg/v/1.2.3'
  assert.equal((await lookup(parseLink(page + '?tab=readme'))).title, 'Unverified page title')
  assert.equal((await lookup(parseLink(page + '?tab=versions'))).title, 'pkg@1.2.3 - npm')
  assert.equal((await lookup(parseLink(page + '?tab=dependencies'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
  assert.equal(htmlReads, 1)
})

test('verified npm cache expires rather than extending TTL on a hit', async t => {
  let now = 1_000_000, jsonReads = 0
  t.mock.method(Date, 'now', () => now)
  const lookup = createMetadataLookup({ async readJson() { jsonReads++; return { name: 'pkg', version: '1.2.3' } } })
  const page = 'https://www.npmjs.com/package/pkg/v/1.2.3?view='
  assert.equal((await lookup(parseLink(page + 'one'))).title, 'pkg@1.2.3 - npm')
  now += 10 * 60 * 1000 - 1
  assert.equal((await lookup(parseLink(page + 'two'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 1)
  now++
  assert.equal((await lookup(parseLink(page + 'three'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
})

test('a page variant cannot outlive the verified npm entry it reused', async t => {
  let now = 1_000_000, jsonReads = 0
  t.mock.method(Date, 'now', () => now)
  const lookup = createMetadataLookup({ async readJson() { jsonReads++; return { name: 'pkg', version: '1.2.3' } } })
  const page = 'https://www.npmjs.com/package/pkg/v/1.2.3?view='
  assert.equal((await lookup(parseLink(page + 'one'))).title, 'pkg@1.2.3 - npm')
  now += 10 * 60 * 1000 - 1
  assert.equal((await lookup(parseLink(page + 'two'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 1)
  now++
  // Re-request the SAME variant that was populated a millisecond before expiry.
  assert.equal((await lookup(parseLink(page + 'two'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
  assert.equal((await lookup(parseLink(page + 'one'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
})

test('verified npm cache has a fixed entry limit', async () => {
  let jsonReads = 0
  const lookup = createMetadataLookup({ async readJson(url) {
    jsonReads++
    return { name: new URL(url).pathname.split('/')[1], version: '1.0.0' }
  } })
  for (let i = 0; i <= 200; i++) {
    assert.equal((await lookup(parseLink(`https://www.npmjs.com/package/p${i}/v/1.0.0`))).ok, true)
  }
  assert.equal(jsonReads, 201)
  assert.equal((await lookup(parseLink('https://www.npmjs.com/package/p0/v/1.0.0?view=again'))).ok, true)
  assert.equal(jsonReads, 202)
})

test('same-URL concurrent lookups share work, unique active requests are bounded', async () => {
  let count = 0
  const ready = Promise.withResolvers()
  const lookup = createMetadataLookup({ async readHtml(url) { count++; await ready.promise; return { url, html: '<title>Article title</title>' } } })
  const first = parseLink(github)
  const active = [lookup(first), lookup(first), ...Array.from({ length: 7 }, (_, i) => lookup(parseLink(`https://example.com/post/${i}`)))]
  assert.deepEqual(await lookup(parseLink('https://example.com/overflow')), { ok: false, error: 'busy' })
  ready.resolve(); assert.ok((await Promise.all(active)).every(r => r.ok)); assert.equal(count, 8)
  assert.equal((await lookup(first)).ok, true); assert.equal(count, 8)
})

test('one subscriber can abort without canceling shared or signal-free subscribers', async () => {
  const ready = Promise.withResolvers()
  const first = new AbortController(), second = new AbortController()
  let reads = 0, upstream
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    reads++; upstream = signal
    await ready.promise
    return { url, html: '<title>Shared title</title>' }
  } })
  const target = parseLink(web)
  const canceled = lookup(target, first.signal)
  const active = lookup(target, second.signal)
  const withoutSignal = lookup(target)
  await Promise.resolve()
  assert.equal(reads, 1)
  first.abort()
  assert.deepEqual(await canceled, { ok: false, error: 'unavailable' })
  assert.equal(upstream.aborted, false)
  ready.resolve()
  assert.equal((await active).title, 'Shared title')
  assert.equal((await withoutSignal).title, 'Shared title')
  second.abort() // A completed subscriber cannot cancel the completed job or cache.
  assert.equal(upstream.aborted, false)
  assert.equal((await lookup(target)).title, 'Shared title')
  assert.equal(reads, 1)
})

test('shared jobs cap active waiters and remove canceled waiters without harming peers', async t => {
  const ready = Promise.withResolvers(), target = parseLink('https://example.com/waiters')
  t.after(() => ready.resolve())
  let reads = 0
  const lookup = createMetadataLookup({ async readHtml(url) { reads++; await ready.promise; return { url, html: '<title>Shared</title>' } } })
  const firstController = new AbortController(), first = lookup(target, firstController.signal)
  const peers = Array.from({ length: 127 }, () => lookup(target))
  await Promise.resolve()
  assert.equal(reads, 1)
  assert.deepEqual(await lookup(target), { ok: false, error: 'busy' })
  firstController.abort()
  assert.deepEqual(await first, { ok: false, error: 'unavailable' })
  for (let i = 0; i < 1000; i++) {
    const controller = new AbortController()
    const waiter = lookup(target, controller.signal)
    controller.abort()
    assert.deepEqual(await waiter, { ok: false, error: 'unavailable' })
  }
  const replacement = lookup(target)
  ready.resolve()
  assert.ok((await Promise.all([...peers, replacement])).every(result => result.title === 'Shared'))
  assert.equal(reads, 1)
})

test('canceled old work cannot evict a same-key retry admitted into a spare physical slot', async () => {
  const readers = []
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    const ready = Promise.withResolvers()
    readers.push({ url, signal, ready })
    return ready.promise // Deliberately ignore abort to exercise a late old completion.
  } })
  const targets = Array.from({ length: 7 }, (_, i) => parseLink(`https://example.com/post/${i}`))
  const controllers = targets.map(() => new AbortController())
  const active = targets.map((target, i) => lookup(target, controllers[i].signal))
  const sharedController = new AbortController()
  const shared = lookup(targets[0], sharedController.signal)
  await Promise.resolve()
  assert.equal(readers.length, 7)
  controllers[0].abort()
  assert.equal(readers[0].signal.aborted, false)
  sharedController.abort()
  assert.equal(readers[0].signal.aborted, true)
  assert.deepEqual(await active[0], { ok: false, error: 'unavailable' })
  assert.deepEqual(await shared, { ok: false, error: 'unavailable' })

  // Old canceled work still occupies a slot, but one of eight remains free.
  const retry = lookup(targets[0])
  await Promise.resolve()
  assert.equal(readers.length, 8)
  assert.deepEqual(await lookup(parseLink('https://example.com/overflow')), { ok: false, error: 'busy' })
  readers[0].ready.resolve({ url: targets[0].lookup, html: '<title>Obsolete title</title>' })
  await new Promise(resolve => setImmediate(resolve))
  const joining = lookup(targets[0])
  await Promise.resolve()
  assert.equal(readers.length, 8, 'old finally must not delete the newer inflight job')
  readers[7].ready.resolve({ url: targets[0].lookup, html: '<title>Retried title</title>' })
  assert.equal((await retry).title, 'Retried title')
  assert.equal((await joining).title, 'Retried title')
  assert.equal((await lookup(targets[0])).title, 'Retried title')
  for (let i = 1; i < 7; i++) readers[i].ready.resolve({ url: targets[i].lookup, html: '<title>Other title</title>' })
  assert.ok((await Promise.all(active.slice(1))).every(result => result.ok))
})

test('eight abort-ignoring readers keep all slots until they really settle', async () => {
  const readers = [], controllers = Array.from({ length: 8 }, () => new AbortController())
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    const ready = Promise.withResolvers()
    readers.push({ url, signal, ready })
    return ready.promise
  } })
  const targets = controllers.map((_, i) => parseLink(`https://example.com/stuck/${i}`))
  const pending = targets.map((target, i) => lookup(target, controllers[i].signal))
  await Promise.resolve()
  assert.equal(readers.length, 8)
  controllers.forEach(controller => controller.abort())
  assert.deepEqual(await Promise.all(pending), Array.from({ length: 8 }, () => ({ ok: false, error: 'unavailable' })))
  assert.ok(readers.every(reader => reader.signal.aborted))
  for (let i = 0; i < 32; i++) {
    assert.deepEqual(await lookup(parseLink(`https://example.com/retry/${i}`)), { ok: false, error: 'busy' })
  }
  assert.deepEqual(await lookup(targets[0]), { ok: false, error: 'busy' })
  assert.equal(readers.length, 8, 'repeated cancellation must not create more physical readers')
  readers[0].ready.resolve({ url: readers[0].url, html: '<title>Stale</title>' })
  await new Promise(resolve => setImmediate(resolve))
  const retry = lookup(targets[0])
  await Promise.resolve()
  assert.equal(readers.length, 9, 'one real completion makes one slot available')
  assert.deepEqual(await lookup(parseLink('https://example.com/overflow')), { ok: false, error: 'busy' })
  readers[8].ready.resolve({ url: readers[8].url, html: '<title>Fresh</title>' })
  assert.equal((await retry).title, 'Fresh')
  for (let i = 1; i < 8; i++) readers[i].ready.resolve({ url: readers[i].url, html: '<title>Done</title>' })
  await new Promise(resolve => setImmediate(resolve))
})

test('a late abandoned success cannot overwrite a completed retry cache', async () => {
  const reads = [], controller = new AbortController()
  const lookup = createMetadataLookup({ async readHtml(url) {
    const ready = Promise.withResolvers()
    reads.push({ url, ready })
    return ready.promise
  } })
  const target = parseLink(web), abandoned = lookup(target, controller.signal)
  await Promise.resolve()
  controller.abort()
  assert.deepEqual(await abandoned, { ok: false, error: 'unavailable' })
  const retry = lookup(target)
  await Promise.resolve()
  reads[1].ready.resolve({ url: web, html: '<title>New title</title>' })
  assert.equal((await retry).title, 'New title')
  reads[0].ready.resolve({ url: web, html: '<title>Old title</title>' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await lookup(target)).title, 'New title')
  assert.equal(reads.length, 2)
})

test('dynamic DNS fallback is sampled once at each new job, not later or on cache hits', async () => {
  let enabled = true, getterReads = 0
  const seen = []
  const lookup = createMetadataLookup({
    publicDnsFallback: () => { getterReads++; return enabled },
    async readHtml(url, { publicDnsFallback }) {
      seen.push(publicDnsFallback)
      return { url, html: '<title>Public</title>' }
    },
  })
  const first = parseLink('https://example.com/snapshot-one')
  const pending = lookup(first)
  enabled = false // The first job has been admitted but its reader has not started.
  const second = lookup(parseLink('https://example.com/snapshot-two'))
  assert.ok((await pending).ok)
  assert.ok((await second).ok)
  assert.deepEqual(seen, [true, false])
  assert.equal(getterReads, 2)
  assert.ok((await lookup(first)).ok)
  assert.equal(getterReads, 2)
})

test('reset cancels subscribers, clears all caches, and uses a fresh DNS setting per job', async () => {
  let enabled = true, getterReads = 0, jsonReads = 0
  const calls = [], counts = new Map(), late = Promise.withResolvers()
  const lookup = createMetadataLookup({
    publicDnsFallback: () => { getterReads++; return enabled },
    async readJson(_url, { publicDnsFallback }) {
      jsonReads++; calls.push(['json', publicDnsFallback])
      return { name: 'pkg', version: '1.2.3' }
    },
    async readHtml(url, { signal, publicDnsFallback }) {
      const count = (counts.get(url) ?? 0) + 1
      counts.set(url, count); calls.push([url, publicDnsFallback, signal])
      if (url.endsWith('/late') && count === 1) return late.promise // Ignore abort.
      if (url.endsWith('/negative') && count === 1) return { url, html: '<html></html>' }
      return { url, html: `<title>${publicDnsFallback ? 'Fallback on' : 'Fallback off'}</title>` }
    },
  })
  const good = parseLink('https://example.com/good'), negative = parseLink('https://example.com/negative')
  const stale = parseLink('https://example.com/late')
  const pkg = 'https://www.npmjs.com/package/pkg/v/1.2.3?view='
  assert.equal((await lookup(good)).title, 'Fallback on')
  assert.deepEqual(await lookup(negative), { ok: false, error: 'unavailable' })
  assert.equal((await lookup(parseLink(pkg + 'first'))).ok, true)
  const first = lookup(stale), shared = lookup(stale)
  await Promise.resolve()
  const old = calls.find(([url]) => url === stale.lookup)
  assert.equal(old[1], true)
  assert.equal(getterReads, 4, 'shared callers and cache hits do not create new jobs')
  enabled = false
  lookup.reset()
  assert.deepEqual(await first, { ok: false, error: 'unavailable' })
  assert.deepEqual(await shared, { ok: false, error: 'unavailable' })
  assert.equal(old[2].aborted, true)
  assert.equal((await lookup(good)).title, 'Fallback off')
  assert.equal((await lookup(negative)).title, 'Fallback off')
  assert.equal((await lookup(parseLink(pkg + 'second'))).ok, true)
  assert.equal(jsonReads, 2, 'reset clears the verified npm cache as well as page entries')
  assert.equal((await lookup(stale)).title, 'Fallback off')
  late.resolve({ url: stale.lookup, html: '<title>Stale old mode</title>' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await lookup(stale)).title, 'Fallback off', 'late reset work cannot replace the new cache')
  assert.equal(counts.get(stale.lookup), 2)
  assert.equal(getterReads, 8)
  assert.deepEqual(calls.filter(([type]) => type === 'json').map(([, fallback]) => fallback), [true, false])
})

test('reset does not abort a new job started reentrantly by an old abort listener', async () => {
  const ready = Promise.withResolvers(), optionsSeen = []
  let enabled = true, newJob
  const lookup = createMetadataLookup({
    publicDnsFallback: () => enabled,
    async readHtml(url, { signal, publicDnsFallback }) {
      optionsSeen.push({ url, signal, publicDnsFallback })
      if (url.endsWith('/old-one')) signal.addEventListener('abort', () => {
        newJob = lookup(parseLink('https://example.com/reentrant-new'))
      }, { once: true })
      await ready.promise
      return { url, html: '<title>Result</title>' }
    },
  })
  const oldOne = lookup(parseLink('https://example.com/old-one'))
  const oldTwo = lookup(parseLink('https://example.com/old-two'))
  await Promise.resolve()
  enabled = false
  lookup.reset()
  assert.ok(newJob)
  assert.deepEqual(await oldOne, { ok: false, error: 'unavailable' })
  assert.deepEqual(await oldTwo, { ok: false, error: 'unavailable' })
  await Promise.resolve()
  const fresh = optionsSeen.find(item => item.url.endsWith('/reentrant-new'))
  assert.equal(fresh.publicDnsFallback, false)
  assert.equal(fresh.signal.aborted, false)
  ready.resolve()
  assert.equal((await newJob).title, 'Result')
})

test('reset prevents an abort-ignoring registry result from repopulating verified cache', async () => {
  const late = Promise.withResolvers(), started = Promise.withResolvers()
  let jsonReads = 0, htmlReads = 0
  const lookup = createMetadataLookup({
    async readJson() {
      jsonReads++
      if (jsonReads === 1) { started.resolve(); return late.promise }
      return { name: 'pkg', version: '1.2.3' }
    },
    async readHtml() { htmlReads++; throw Error('unexpected fallback') },
  })
  const page = 'https://www.npmjs.com/package/pkg/v/1.2.3?view='
  const old = lookup(parseLink(page + 'old'))
  await started.promise
  lookup.reset()
  assert.deepEqual(await old, { ok: false, error: 'unavailable' })
  late.resolve({ name: 'pkg', version: '1.2.3' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await lookup(parseLink(page + 'new'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
  assert.equal(htmlReads, 0)
})

test('reset cannot bypass eight physical slots, even when readers ignore abort', async () => {
  const readers = []
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    const ready = Promise.withResolvers()
    readers.push({ url, signal, ready })
    return ready.promise
  } })
  const targets = Array.from({ length: 8 }, (_, i) => parseLink(`https://example.com/reset/${i}`))
  const pending = targets.map(target => lookup(target))
  await Promise.resolve()
  assert.equal(readers.length, 8)
  for (let i = 0; i < 4; i++) lookup.reset()
  assert.deepEqual(await Promise.all(pending), Array.from({ length: 8 }, () => ({ ok: false, error: 'unavailable' })))
  assert.ok(readers.every(reader => reader.signal.aborted))
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(await lookup(parseLink(`https://example.com/after-reset/${i}`)), { ok: false, error: 'busy' })
  }
  assert.equal(readers.length, 8)
  readers[0].ready.resolve({ url: readers[0].url, html: '<title>Stale</title>' })
  await new Promise(resolve => setImmediate(resolve))
  const retry = lookup(targets[0])
  await Promise.resolve()
  assert.equal(readers.length, 9)
  readers[8].ready.resolve({ url: readers[8].url, html: '<title>After reset</title>' })
  assert.equal((await retry).title, 'After reset')
  for (let i = 1; i < 8; i++) readers[i].ready.resolve({ url: readers[i].url, html: '<title>Done</title>' })
  await new Promise(resolve => setImmediate(resolve))
})

test('an already aborted subscriber does not start work or consume a cache result', async () => {
  let reads = 0
  const lookup = createMetadataLookup({ async readHtml(url) { reads++; return { url, html: '<title>Fresh title</title>' } } })
  const controller = new AbortController()
  controller.abort()
  const target = parseLink(web)
  assert.deepEqual(await lookup(target, controller.signal), { ok: false, error: 'unavailable' })
  assert.equal(reads, 0)
  assert.equal((await lookup(target)).title, 'Fresh title')
  assert.deepEqual(await lookup(target, controller.signal), { ok: false, error: 'unavailable' })
  assert.equal(reads, 1)
})

test('canceled npm registry work neither starts HTML fallback nor seeds verified cache', async () => {
  const late = Promise.withResolvers(), controller = new AbortController()
  let jsonReads = 0, htmlReads = 0, upstream
  const lookup = createMetadataLookup({
    async readJson(_url, { signal }) {
      jsonReads++
      if (jsonReads === 1) { upstream = signal; return late.promise }
      return { name: 'pkg', version: '1.2.3' }
    },
    async readHtml() { htmlReads++; throw Error('not expected') },
  })
  const page = 'https://www.npmjs.com/package/pkg/v/1.2.3?tab='
  const canceled = lookup(parseLink(page + 'readme'), controller.signal)
  await Promise.resolve()
  controller.abort()
  assert.equal(upstream.aborted, true)
  assert.deepEqual(await canceled, { ok: false, error: 'unavailable' })
  late.resolve({ name: 'pkg', version: '1.2.3' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await lookup(parseLink(page + 'versions'))).title, 'pkg@1.2.3 - npm')
  assert.equal(jsonReads, 2)
  assert.equal(htmlReads, 0)
})

test('npm fallback uses the same cancelable signal and budget as registry', async () => {
  const controller = new AbortController(), started = Promise.withResolvers(), late = Promise.withResolvers()
  let registrySignal, registryBudget, fallbackSignal
  const lookup = createMetadataLookup({
    async readJson(_url, options) {
      registrySignal = options.signal; registryBudget = options.budget
      throw Error('registry unavailable')
    },
    async readHtml(_url, options) {
      fallbackSignal = options.signal
      assert.equal(options.signal, registrySignal)
      assert.equal(options.budget, registryBudget)
      started.resolve()
      return late.promise
    },
  })
  const target = parseLink('https://www.npmjs.com/package/pkg/v/1.2.3')
  const canceled = lookup(target, controller.signal)
  await started.promise
  controller.abort()
  assert.equal(fallbackSignal.aborted, true)
  assert.deepEqual(await canceled, { ok: false, error: 'unavailable' })
  late.resolve({ url: target.lookup, html: '<title>Late HTML</title>' })
  await new Promise(resolve => setImmediate(resolve))
})

function nodeExchange(url = web) {
  // Use Node's HTTP message/response classes, with no socket or network traffic.
  const req = new IncomingMessage(null)
  req.method = 'GET'
  req.url = '/feishu-link-preview?url=' + encodeURIComponent(url)
  req.headers['x-dsh-inline-preview'] = '1'
  req.complete = true
  const res = new ServerResponse(req), writes = []
  let finished = false
  Object.defineProperty(res, 'writableFinished', { get: () => finished })
  res.end = payload => {
    writes.push(payload)
    finished = true
    res.emit('finish')
    res.emit('close')
    return res
  }
  return { req, res, writes }
}

test('normal Node request close and finished response close do not cancel a live lookup', async () => {
  const ready = Promise.withResolvers(), started = Promise.withResolvers()
  let upstream
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    upstream = signal; started.resolve()
    await ready.promise
    return { url, html: '<title>Normal completion</title>' }
  } })
  const { req, res, writes } = nodeExchange()
  const result = createHandler(makeCtx(owner), lookup)(req, res)
  await started.promise
  req.emit('close') // IncomingMessage emits close after a fully received request too.
  assert.equal(upstream.aborted, false)
  ready.resolve()
  await result
  assert.equal(writes.length, 1)
  assert.equal(JSON.parse(writes[0]).title, 'Normal completion')
  assert.equal(upstream.aborted, false)
  assert.equal(req.listenerCount('aborted'), 0)
  assert.equal(req.listenerCount('close'), 0)
  assert.equal(res.listenerCount('close'), 0)
})

test('Node premature response close, request aborted, and incomplete request close never write back', async () => {
  for (const event of ['response-close', 'request-aborted', 'request-close']) {
    const ready = Promise.withResolvers(), started = Promise.withResolvers()
    let upstream
    const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
      upstream = signal; started.resolve()
      await ready.promise // Ignore abort so the test also checks late completion.
      return { url, html: '<title>Too late</title>' }
    } })
    const { req, res, writes } = nodeExchange()
    const result = createHandler(makeCtx(owner), lookup)(req, res)
    await started.promise
    if (event === 'response-close') res.emit('close')
    if (event === 'request-aborted') { req.aborted = true; req.emit('aborted') }
    if (event === 'request-close') { req.complete = false; req.emit('close') }
    assert.equal(upstream.aborted, true, event)
    await result
    assert.equal(writes.length, 0, event)
    ready.resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(writes.length, 0, event)
    assert.equal(req.listenerCount('aborted'), 0)
    assert.equal(req.listenerCount('close'), 0)
    assert.equal(res.listenerCount('close'), 0)
  }
})

test('one disconnected Node response leaves a second response subscribed to shared work', async () => {
  const ready = Promise.withResolvers(), started = Promise.withResolvers()
  let upstream, reads = 0
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    reads++; upstream = signal; started.resolve()
    await ready.promise
    return { url, html: '<title>Shared route result</title>' }
  } })
  const handler = createHandler(makeCtx(owner), lookup)
  const first = nodeExchange(), second = nodeExchange()
  const firstPending = handler(first.req, first.res), secondPending = handler(second.req, second.res)
  await started.promise
  first.res.emit('close')
  await firstPending
  assert.equal(first.writes.length, 0)
  assert.equal(upstream.aborted, false)
  ready.resolve()
  await secondPending
  assert.equal(second.writes.length, 1)
  assert.equal(JSON.parse(second.writes[0]).title, 'Shared route result')
  assert.equal(reads, 1)
})

test('a request already disconnected does not start a metadata lookup', async () => {
  let hits = 0
  const { req, res, writes } = nodeExchange()
  req.aborted = true
  await createHandler(makeCtx(owner), async () => { hits++; return { ok: true, title: 'No' } })(req, res)
  assert.equal(hits, 0)
  assert.equal(writes.length, 0)
  assert.equal(req.listenerCount('aborted'), 0)
  assert.equal(res.listenerCount('close'), 0)
})

test('real loopback HTTP keeps normal requests and cancels disconnected clients', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), canceled = Promise.withResolvers()
  const failures = []
  const lookup = createMetadataLookup({ async readHtml(url, { signal }) {
    if (url === web) {
      await new Promise(resolve => setImmediate(resolve))
      return { url, html: '<title>Actual HTTP result</title>' }
    }
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { canceled.resolve(); reject(Error('canceled')) }, { once: true })
      started.resolve()
    })
  } })
  const handler = createHandler(makeCtx(owner), lookup)
  const server = createServer((req, res) => {
    handler(req, res).catch(error => { failures.push(error); res.destroy() })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = url => `http://127.0.0.1:${server.address().port}/feishu-link-preview?url=${encodeURIComponent(url)}`
  const normal = await new Promise((resolve, reject) => {
    const request = httpGet(endpoint(web), { agent: false, headers: { 'x-dsh-inline-preview': '1' } }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }))
      response.on('error', reject)
    })
    request.on('error', reject)
  })
  assert.equal(normal.status, 200)
  assert.equal(normal.body.title, 'Actual HTTP result')

  const request = httpGet(endpoint('https://example.com/abort-probe'), { agent: false, headers: { 'x-dsh-inline-preview': '1' } })
  request.on('error', () => {}) // expected ECONNRESET after the deliberate client disconnect
  await started.promise
  request.destroy()
  await canceled.promise
  assert.deepEqual(failures, [])
})

test('Feishu deadline releases callers but keeps uncooperative work counted', async t => {
  const timers = [], ready = Promise.withResolvers(), started = Promise.withResolvers(), held = Promise.withResolvers()
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    const timer = { callback, ms, cleared: false, unref() {} }
    timers.push(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => { if (timer) timer.cleared = true })
  let docSignal, reads = 0
  const lookup = createMetadataLookup({
    async inspectDocument(_url, signal) { docSignal = signal; started.resolve(); return ready.promise },
    async readHtml(url) { reads++; await held.promise; return { url, html: '<title>Other</title>' } },
  })
  const holders = Array.from({ length: 7 }, (_, i) => lookup(parseLink(`https://example.com/deadline/${i}`)))
  const pending = lookup(parseLink(doc))
  await started.promise
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 8000)
  timers[0].callback()
  assert.equal(docSignal.aborted, true)
  assert.deepEqual(await pending, { ok: false, error: 'unavailable' })
  assert.deepEqual(await lookup(parseLink('https://example.com/still-busy')), { ok: false, error: 'busy' })
  assert.deepEqual(await lookup(parseLink(doc)), { ok: false, error: 'busy' }, 'timed-out work is not joinable')
  ready.resolve('Late document')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers[0].cleared, true)
  const after = lookup(parseLink('https://example.com/after-deadline'))
  await Promise.resolve()
  assert.equal(reads, 8)
  held.resolve()
  assert.ok((await Promise.all([...holders, after])).every(result => result.ok))
})

test('Feishu physical work is limited across lookup instances without blocking public pages', async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  t.after(() => gates.forEach(gate => gate.resolve('Cleanup')))
  const started = Promise.withResolvers()
  let calls = 0
  const inspectDocument = async () => {
    const n = calls++
    if (n === 1) started.resolve()
    return n < 2 ? gates[n].promise : 'Fresh document'
  }
  const options = { inspectDocument, async readHtml(url) { return { url, html: '<title>Public page</title>' } } }
  const firstLookup = createMetadataLookup(options), secondLookup = createMetadataLookup(options)
  const firstController = new AbortController(), secondController = new AbortController()
  const first = firstLookup(parseLink(doc), firstController.signal)
  const second = secondLookup(parseLink('https://example.feishu.cn/wiki/SECOND_TOKEN_123'), secondController.signal)
  await started.promise
  assert.deepEqual(await firstLookup(parseLink('https://example.feishu.cn/docx/ANOTHER_TOKEN_123')), { ok: false, error: 'busy' })
  assert.equal((await firstLookup(parseLink('https://example.com/public'))).title, 'Public page')
  firstController.abort(); secondController.abort()
  assert.deepEqual(await first, { ok: false, error: 'unavailable' })
  assert.deepEqual(await second, { ok: false, error: 'unavailable' })
  firstLookup.reset(); secondLookup.reset()
  assert.deepEqual(await firstLookup(parseLink(doc)), { ok: false, error: 'busy' }, 'canceled producers still hold their slots')
  gates[0].resolve('Canceled result'); gates[1].resolve('Canceled result')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await secondLookup(parseLink(doc))).title, 'Fresh document')
})

test('video pages use only the fixed official endpoint and validate its returned identity', async () => {
  const cases = [
    {
      page: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42#part',
      api: 'https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ&format=json',
      data: { type: 'video', provider_name: 'YouTube', title: 'Example video', thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' },
      title: 'Example video',
    },
    {
      page: 'https://www.bilibili.com/video/BV1N7DCBtEkh/?spm_id_from=test#part',
      api: 'https://api.bilibili.com/x/web-interface/view?bvid=BV1N7DCBtEkh',
      data: { code: 0, data: { bvid: 'BV1N7DCBtEkh', title: '测试视频' } },
      title: '测试视频',
    },
  ]
  for (const entry of cases) {
    let jsonReads = 0, htmlReads = 0
    const lookup = createMetadataLookup({
      publicDnsFallback: true,
      async readJson(url, options) {
        jsonReads++
        assert.equal(url, entry.api)
        assert.equal(options.publicDnsFallback, true)
        assert.ok(options.signal instanceof AbortSignal)
        assert.ok(Object.isFrozen(options.budget))
        assert.equal(options.allowUrl(new URL(entry.api)), true)
        assert.equal(options.allowUrl(new URL(entry.api + '&extra=1')), false)
        assert.equal(options.allowUrl(new URL('https://example.com/')), false)
        return entry.data
      },
      async readHtml() { htmlReads++; throw Error('not expected') },
    })
    const handler = createHandler(makeCtx(owner), lookup)
    assert.deepEqual((await invoke(handler, entry.page)).body, { ok: true, kind: 'web', title: entry.title })
    assert.equal(jsonReads, 1)
    assert.equal(htmlReads, 0)
  }
})

test('verified video titles are reused across supported share URLs, but not across identities', async () => {
  let reads = 0
  const lookup = createMetadataLookup({
    async readJson(url) {
      reads++
      if (url.startsWith('https://api.bilibili.com/')) return { code: 0, data: { bvid: 'BV1N7DCBtEkh', title: 'Bili title' } }
      return { type: 'video', provider_name: 'YouTube', title: 'YouTube title', thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }
    },
  })
  assert.equal((await lookup(parseLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42'))).title, 'YouTube title')
  assert.equal((await lookup(parseLink('https://youtu.be/dQw4w9WgXcQ?feature=shared'))).title, 'YouTube title')
  assert.equal(reads, 1)
  assert.equal((await lookup(parseLink('https://www.bilibili.com/video/BV1N7DCBtEkh/?spm=test'))).title, 'Bili title')
  assert.equal((await lookup(parseLink('https://bilibili.com/video/BV1N7DCBtEkh?other=1'))).title, 'Bili title')
  assert.equal(reads, 2)
  lookup.reset()
  assert.equal((await lookup(parseLink('https://youtu.be/dQw4w9WgXcQ?feature=again'))).title, 'YouTube title')
  assert.equal(reads, 3)
})

test('a video variant never outlives the verified result it reused', async t => {
  let now = 1_000_000, reads = 0
  t.mock.method(Date, 'now', () => now)
  const lookup = createMetadataLookup({ async readJson() {
    reads++
    return { type: 'video', provider_name: 'YouTube', title: 'Video title', thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }
  } })
  const first = parseLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42')
  const second = parseLink('https://youtu.be/dQw4w9WgXcQ?feature=shared')
  assert.equal((await lookup(first)).title, 'Video title')
  now += 10 * 60 * 1000 - 1
  assert.equal((await lookup(second)).title, 'Video title')
  assert.equal(reads, 1)
  now++
  assert.equal((await lookup(second)).title, 'Video title')
  assert.equal(reads, 2)
})

test('invalid video identity and generic HTML never seed the verified video cache', async () => {
  let reads = 0, htmlReads = 0
  const lookup = createMetadataLookup({
    async readJson() {
      reads++
      return { type: 'video', provider_name: 'YouTube', title: 'Video title', thumbnail_url: `https://i.ytimg.com/vi/${reads === 1 ? 'abcdefghijk' : 'dQw4w9WgXcQ'}/hqdefault.jpg` }
    },
    async readHtml(url) { htmlReads++; return { url, html: '<title>Fallback page</title>' } },
  })
  assert.equal((await lookup(parseLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1'))).title, 'Fallback page')
  assert.equal((await lookup(parseLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=2'))).title, 'Video title')
  assert.equal((await lookup(parseLink('https://youtu.be/dQw4w9WgXcQ?feature=share'))).title, 'Video title')
  assert.equal(reads, 2)
  assert.equal(htmlReads, 1)
})

test('verified video cache has a fixed 200-entry limit', async () => {
  let reads = 0
  const lookup = createMetadataLookup({ async readJson(url) {
    reads++
    const watch = new URL(url).searchParams.get('url')
    const id = new URL(watch).searchParams.get('v')
    return { type: 'video', provider_name: 'YouTube', title: 'Video title', thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` }
  } })
  for (let i = 0; i <= 200; i++) {
    const id = i.toString(36).padStart(11, 'a')
    assert.equal((await lookup(parseLink(`https://www.youtube.com/watch?v=${id}`))).ok, true)
  }
  assert.equal(reads, 201)
  assert.equal((await lookup(parseLink('https://youtu.be/aaaaaaaaaa0?feature=again'))).ok, true)
  assert.equal(reads, 202)
})

test('mismatched video identity fails closed and HTML fallback shares deadline and wire budget', async () => {
  const requested = 'https://youtu.be/dQw4w9WgXcQ?feature=shared'
  let jsonOptions, htmlOptions
  const lookup = createMetadataLookup({
    async readJson(_url, options) {
      jsonOptions = options
      return { type: 'video', provider_name: 'YouTube', title: 'Wrong video', thumbnail_url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg' }
    },
    async readHtml(url, options) {
      htmlOptions = options
      assert.equal(url, requested)
      return { url, contentType: 'text/html', html: '<title>Page metadata</title>' }
    },
  })
  assert.deepEqual(await lookup(parseLink(requested)), { ok: true, kind: 'web', title: 'Page metadata' })
  assert.equal(htmlOptions.signal, jsonOptions.signal)
  assert.equal(htmlOptions.budget, jsonOptions.budget)
  const noFallbackTitle = createMetadataLookup({
    async readJson() { return { code: 0, data: { bvid: 'BV0000000000', title: 'Wrong video' } } },
    async readHtml(url) { return { url, contentType: 'text/html', html: '<title>Access denied</title>' } },
  })
  assert.deepEqual(await noFallbackTitle(parseLink('https://www.bilibili.com/video/BV1N7DCBtEkh/')), { ok: false, error: 'unavailable' })
})

test('transport MIME is passed through so XHTML cannot be interpreted as HTML', async () => {
  const lookup = createMetadataLookup({
    async readHtml(url) { return { url, contentType: 'application/xhtml+xml', html: '<head><title>Should not trust</title></head>' } },
  })
  assert.deepEqual(await lookup(parseLink('https://example.com/xhtml')), { ok: false, error: 'unavailable' })
})

test('per-plugin DNS config is volatile, defaults on and preserves explicit off/on choices', async () => {
  assert.equal(Config({}).cloudflareDnsFallback.get(), true)
  assert.equal(Config({ cloudflareDnsFallback: false }).cloudflareDnsFallback.get(), false)
  assert.equal(Config({ cloudflareDnsFallback: true }).cloudflareDnsFallback.get(), true)
  let event, route, disposed = false
  const cleanups = []
  const ctx = {
    on(name, handler) { assert.equal(name, 'loader/volatile-update'); event = handler; return () => {} },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    webServer: { register(definition) { route = definition; return () => { disposed = true } } },
    connection: { admit: () => owner },
  }
  apply(ctx, Config({}))
  assert.equal(typeof event, 'function')
  event([['other']])
  event([['cloudflareDnsFallback']])
  assert.equal(route.path, '/feishu-link-preview')
  assert.equal((await invoke(route.handler, 'https://example.com/', 'HEAD')).statusCode, 200)
  for (const cleanup of cleanups.reverse()) cleanup()
  assert.equal(disposed, true)
})

test('web adapters pin exact endpoints, reuse verified cache, and map arXiv PDF without binary download', async () => {
  let jsonReads = 0, htmlReads = 0
  const lookup = createMetadataLookup({
    publicDnsFallback: 'auto',
    async readJson(url, options) {
      jsonReads++
      assert.equal(options.publicDnsFallback, 'auto')
      assert.ok(options.dnsCache)
      assert.ok(Object.isFrozen(options.budget))
      if (url === 'https://crates.io/api/v1/crates/serde?include=') {
        return { crate: { name: 'serde', default_version: '1.0.229' } }
      }
      if (url === 'https://huggingface.co/api/models/deepseek-ai/DeepSeek-R1') {
        return { id: 'deepseek-ai/DeepSeek-R1', private: false }
      }
      throw Error('unexpected json url: ' + url)
    },
    async readHtml(url, options) {
      htmlReads++
      assert.equal(url, 'https://arxiv.org/abs/1706.03762')
      assert.equal(options.allowUrl(new URL('https://arxiv.org/abs/1706.03762')), true)
      assert.equal(options.allowUrl(new URL('https://arxiv.org/pdf/1706.03762.pdf')), false)
      return { url, contentType: 'text/html', html: '<head><title>Attention Is All You Need</title></head>' }
    },
  })
  assert.equal((await lookup(parseLink('https://crates.io/crates/serde?a=1'))).title, 'serde@1.0.229 - crates.io')
  assert.equal((await lookup(parseLink('https://crates.io/crates/serde?b=2'))).title, 'serde@1.0.229 - crates.io')
  assert.equal((await lookup(parseLink('https://huggingface.co/deepseek-ai/DeepSeek-R1?tab=files'))).title, 'deepseek-ai/DeepSeek-R1 · Hugging Face')
  assert.equal((await lookup(parseLink('https://arxiv.org/pdf/1706.03762.pdf'))).title, 'Attention Is All You Need')
  assert.equal((await lookup(parseLink('https://arxiv.org/html/1706.03762'))).title, 'Attention Is All You Need')
  assert.equal(jsonReads, 2)
  assert.equal(htmlReads, 1)

  let pdfFallbackHtml = 0
  const arxivFail = createMetadataLookup({
    async readHtml(url) {
      pdfFallbackHtml++
      throw Error('abs unavailable: ' + url)
    },
  })
  assert.deepEqual(await arxivFail(parseLink('https://arxiv.org/pdf/1706.03762.pdf')), { ok: false, error: 'unavailable' })
  assert.equal(pdfFallbackHtml, 1, 'arXiv PDF must not fall back to fetching the PDF URL itself')
})

test('negative failures expire after 15 seconds for quick retry', async t => {
  let now = 1_000_000, reads = 0
  t.mock.method(Date, 'now', () => now)
  const lookup = createMetadataLookup({
    async readHtml(url) {
      reads++
      if (reads === 1) throw Error('transient failure')
      return { url, contentType: 'text/html', html: '<title>Recovered</title>' }
    },
  })
  const target = parseLink('https://example.com/flaky')
  assert.deepEqual(await lookup(target), { ok: false, error: 'unavailable' })
  now += 14_999
  assert.deepEqual(await lookup(target), { ok: false, error: 'unavailable' })
  assert.equal(reads, 1)
  now += 1
  assert.equal((await lookup(target)).title, 'Recovered')
  assert.equal(reads, 2)
})

test('feishuInspectCommand builds minutes, wiki space, task, and drive commands with strict identity checks', () => {
  const minutesSpec = feishuInspectCommand('https://team.feishu.cn/minutes/obcnExampleMinute000001')
  assert.deepEqual(minutesSpec.args, [
    'minutes', 'minutes', 'get', '--minute-token=obcnExampleMinute000001', '--as', 'user', '--format', 'json',
  ])
  assert.equal(minutesSpec.extractTitle({
    minute: { token: 'obcnExampleMinute000001', title: ' Weekly Sync ' },
  }), 'Weekly Sync')
  assert.equal(minutesSpec.extractTitle({
    minute: { token: 'other_token_123456', title: 'Forged' },
  }), '')

  const spaceSpec = feishuInspectCommand('https://team.feishu.cn/wiki/space/7123456789012345678')
  assert.deepEqual(spaceSpec.args, [
    'wiki', 'spaces', 'get', '--space-id=7123456789012345678', '--lang', 'zh', '--as', 'user', '--format', 'json',
  ])
  assert.equal(spaceSpec.extractTitle({
    space: { space_id: '7123456789012345678', name: ' Team Knowledge Base ' },
  }), 'Team Knowledge Base')
  assert.equal(spaceSpec.extractTitle({
    space: { space_id: '9999999999999999999', name: 'Wrong Space' },
  }), '')

  const taskSpec = feishuInspectCommand('https://applink.feishu.cn/client/todo/task?guid=e297ddff-06ca-4166-b917-4ce57cd3a7a0')
  assert.deepEqual(taskSpec.args, [
    'task', 'tasks', 'get', '--task-guid=e297ddff-06ca-4166-b917-4ce57cd3a7a0', '--as', 'user', '--format', 'json',
  ])
  assert.equal(taskSpec.extractTitle({
    task: { guid: 'e297ddff-06ca-4166-b917-4ce57cd3a7a0', summary: ' Ship release ' },
  }), 'Ship release')
  assert.equal(taskSpec.extractTitle({
    task: { guid: 'different-guid', summary: 'Wrong Task' },
  }), '')

  const tasklistSpec = feishuInspectCommand('https://applink.feishu.cn/client/todo/tasklist?guid=d300a75f-c56a-4be9-80d1-e47653028ceb')
  assert.deepEqual(tasklistSpec.args, [
    'task', 'tasklists', 'get', '--tasklist-guid=d300a75f-c56a-4be9-80d1-e47653028ceb', '--as', 'user', '--format', 'json',
  ])
  assert.equal(tasklistSpec.extractTitle({
    tasklist: { guid: 'd300a75f-c56a-4be9-80d1-e47653028ceb', name: ' Q4 Roadmap ' },
  }), 'Q4 Roadmap')
  assert.equal(tasklistSpec.extractTitle({
    tasklist: { guid: 'different-list', name: 'Wrong List' },
  }), '')

  for (const [segment, expectedType] of [
    ['docs', 'doc'],
    ['sheet', 'sheet'],
    ['app', 'bitable'],
    ['slide', 'slides'],
    ['mindnotes', 'mindnote'],
    ['folder', 'folder'],
  ]) {
    const spec = feishuInspectCommand(`https://team.feishu.cn/${segment}/ExampleToken123456`)
    assert.deepEqual(spec.args, [
      'drive', '+inspect', '--url', 'ExampleToken123456', '--type', expectedType, '--as', 'user', '--format', 'json',
    ], segment)
  }

  for (const segment of ['sheets', 'base', 'bitable', 'slides', 'file', 'drive/file', 'drive/folder']) {
    const rawUrl = `https://team.feishu.cn/${segment}/ExampleToken123456`
    assert.deepEqual(feishuInspectCommand(rawUrl).args, [
      'drive', '+inspect', '--url', rawUrl, '--as', 'user', '--format', 'json',
    ], segment)
  }
})

test('createMetadataLookup routes Feishu minutes via inspectDocument, caps inflight, and blocks public redirect upgrade', async () => {
  const inspected = []
  let releasePending = []
  const lookup = createMetadataLookup({
    async inspectDocument(url) {
      inspected.push(url)
      if (url.endsWith('/obcnExampleMinute000001')) return 'Weekly Design Sync'
      return await new Promise(resolve => releasePending.push(() => resolve('Held Doc')))
    },
    async readHtml(_url, options) {
      // Redirecting from a public page to any Feishu resource must be blocked.
      assert.equal(options.allowUrl(new URL('https://team.feishu.cn/minutes/obcnExampleMinute000001')), false)
      assert.equal(options.allowUrl(new URL('https://team.feishu.cn/wiki/space/7123456789012345678')), false)
      assert.equal(options.allowUrl(new URL('https://applink.feishu.cn/client/todo/task?guid=e297ddff-06ca-4166-b917-4ce57cd3a7a0')), false)
      assert.equal(options.allowUrl(new URL('https://team.feishu.cn/sheets/ExampleToken123456')), false)
      return { url: 'https://example.com/safe', contentType: 'text/html', html: '<title>Safe Page</title>' }
    },
  })

  const minutesTarget = parseLink('https://team.feishu.cn/minutes/obcnExampleMinute000001')
  assert.deepEqual(await lookup(minutesTarget), { ok: true, kind: 'minutes', title: 'Weekly Design Sync' })
  assert.deepEqual(inspected, ['https://team.feishu.cn/minutes/obcnExampleMinute000001'])
  assert.equal((await lookup(parseLink('https://example.com/safe'))).title, 'Safe Page')

  // Enforce MAX_FEISHU_INFLIGHT (2) across minutes/sheets without starving public lookups.
  const hold1 = lookup(parseLink('https://team.feishu.cn/minutes/PendingMinuteToken1'))
  const hold2 = lookup(parseLink('https://team.feishu.cn/sheets/PendingSheetToken2'))
  const third = await lookup(parseLink('https://team.feishu.cn/minutes/ThirdMinuteToken3'))
  assert.deepEqual(third, { ok: false, error: 'busy' })
  for (const release of releasePending) release()
  assert.equal((await hold1).title, 'Held Doc')
  assert.equal((await hold2).title, 'Held Doc')
})

test('buildCliCandidates and createCliResolver probe cross-platform locations without caching misses', async () => {
  const posixCandidates = buildCliCandidates({
    platform: 'darwin',
    homedir: '/Users/alice',
    env: {
      LARK_CLI_PATH: ' /custom/bin/lark-cli ',
      VOLTA_HOME: '/Users/alice/.volta-custom',
      PNPM_HOME: '/Users/alice/.pnpm-home',
      PATH: '/usr/local/bin:/opt/extra/bin',
    },
  })
  assert.equal(posixCandidates[0], '/custom/bin/lark-cli')
  for (const expected of [
    '/opt/homebrew/bin/lark-cli',
    '/home/linuxbrew/.linuxbrew/bin/lark-cli',
    '/usr/local/bin/lark-cli',
    '/Users/alice/.local/bin/lark-cli',
    '/Users/alice/.volta-custom/bin/lark-cli',
    '/Users/alice/.pnpm-home/lark-cli',
    '/Users/alice/.pnpm-global/bin/lark-cli',
    '/opt/extra/bin/lark-cli',
  ]) {
    assert.ok(posixCandidates.includes(expected), expected)
  }

  const winCandidates = buildCliCandidates({
    platform: 'win32',
    homedir: 'C:\\Users\\alice',
    env: {
      LARK_CLI_PATH: 'C:\\tools\\lark-cli',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      PNPM_HOME: 'C:\\pnpm',
      PATH: 'C:\\Windows\\System32;D:\\cli',
    },
  })
  for (const expected of [
    'C:\\tools\\lark-cli',
    'C:\\tools\\lark-cli.cmd',
    'C:\\tools\\lark-cli.exe',
    'C:\\Users\\alice\\AppData\\Roaming\\npm\\lark-cli.cmd',
    'C:\\Users\\alice\\AppData\\Local\\pnpm\\lark-cli.cmd',
    'C:\\pnpm\\lark-cli.cmd',
    'C:\\Users\\alice\\.volta\\bin\\lark-cli.cmd',
    'C:\\Users\\alice\\.local\\bin\\lark-cli.cmd',
    'C:\\Users\\alice\\.pnpm-global\\bin\\lark-cli.cmd',
    'D:\\cli\\lark-cli.exe',
    'D:\\cli\\lark-cli.cmd',
  ]) {
    assert.ok(winCandidates.includes(expected), expected)
  }

  const available = new Set()
  let probes = 0
  const resolver = createCliResolver({
    platform: 'linux',
    homedir: '/home/alice',
    env: {},
    async probe(candidate) {
      probes++
      return available.has(candidate)
    },
  })
  // Miss returns fallback 'lark-cli' without permanently caching failure.
  assert.equal(await resolver.resolve(), 'lark-cli')
  const probesAfterMiss = probes
  assert.ok(probesAfterMiss > 0)

  // Installing CLI later is picked up on subsequent resolve(), then cached.
  available.add('/home/alice/.local/bin/lark-cli')
  assert.equal(await resolver.resolve(), '/home/alice/.local/bin/lark-cli')
  const probesAfterHit = probes
  assert.ok(probesAfterHit > probesAfterMiss)
  assert.equal(await resolver.resolve(), '/home/alice/.local/bin/lark-cli')
  assert.equal(probes, probesAfterHit)

  // Mismatched invalidate does not evict; matching invalidate triggers re-probe.
  resolver.invalidate('/other/path')
  assert.equal(await resolver.resolve(), '/home/alice/.local/bin/lark-cli')
  assert.equal(probes, probesAfterHit)

  available.delete('/home/alice/.local/bin/lark-cli')
  available.add('/usr/local/bin/lark-cli')
  resolver.invalidate('/home/alice/.local/bin/lark-cli')
  assert.equal(await resolver.resolve(), '/usr/local/bin/lark-cli')
  assert.ok(probes > probesAfterHit)
})

test('feishuInspectCommand, createHandler, and createMetadataLookup whitelist --lang and isolate wiki_space cache', async () => {
  const spaceUrl = 'https://team.feishu.cn/wiki/space/7123456789012345678'
  assert.deepEqual(feishuInspectCommand(spaceUrl, 'en').args, [
    'wiki', 'spaces', 'get', '--space-id=7123456789012345678', '--lang', 'en', '--as', 'user', '--format', 'json',
  ])
  for (const fallbackLang of [undefined, 'zh', 'fr', '--evil', null]) {
    assert.deepEqual(feishuInspectCommand(spaceUrl, fallbackLang).args, [
      'wiki', 'spaces', 'get', '--space-id=7123456789012345678', '--lang', 'zh', '--as', 'user', '--format', 'json',
    ], String(fallbackLang))
  }

  const seen = []
  const lookup = createMetadataLookup({
    async inspectDocument(url, _signal, options) {
      seen.push({ url, lang: options.lang })
      if (url === spaceUrl) return options.lang === 'en' ? 'English Space' : '中文空间'
      return 'Shared Doc'
    },
  })
  const handler = createHandler(makeCtx(owner), lookup)
  const invokeLang = async (url, langParam) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
    const suffix = langParam === undefined ? '' : `&lang=${encodeURIComponent(langParam)}`
    await handler({ url: `/feishu-link-preview?url=${encodeURIComponent(url)}${suffix}`, method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }, res)
    return res
  }

  assert.equal((await invokeLang(spaceUrl, 'zh')).body.title, '中文空间')
  assert.equal((await invokeLang(spaceUrl, 'en')).body.title, 'English Space')
  assert.equal((await invokeLang(spaceUrl, '--evil')).body.title, '中文空间')
  assert.equal(seen.length, 2, 'zh and invalid lang share zh cache; en uses its own cache entry')
  assert.deepEqual(seen, [
    { url: spaceUrl, lang: 'zh' },
    { url: spaceUrl, lang: 'en' },
  ])

  // Non-wiki_space docs keep a single language-agnostic cache entry.
  assert.equal((await invokeLang(doc, 'zh')).body.title, 'Shared Doc')
  assert.equal((await invokeLang(doc, 'en')).body.title, 'Shared Doc')
  assert.equal(seen.length, 3)
})

test('package.json declares 0.7.4, engines.dsh <0.4.0-0, and includes runtime files, bilingual README, and showcase screenshots', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.7.4')
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5 <0.4.0-0')
  assert.equal(pkg.files.includes('build-client.js'), false)
  assert.equal(pkg.files.includes('test/*.test.js'), false)
  for (const required of ['client.js', 'user-text.js', 'recent-links.js', 'cli-process.js', 'net/*.js', 'adapters/*.js', 'assets/*.png', 'screenshots.json', 'README.en.md']) {
    assert.equal(pkg.files.includes(required), true, required)
  }

  const shots = JSON.parse(readFileSync(new URL('../screenshots.json', import.meta.url), 'utf8'))
  assert.equal(Array.isArray(shots), true)
  assert.equal(shots.length, 3)
  for (const rel of shots) {
    assert.equal(existsSync(new URL(`../${rel}`, import.meta.url)), true, rel)
  }

  const readmeEn = readFileSync(new URL('../README.en.md', import.meta.url), 'utf8')
  const cjkCount = (readmeEn.match(/[\u4e00-\u9fff]/g) || []).length
  assert.ok(cjkCount / Math.max(readmeEn.length, 1) < 0.03, `README.en.md CJK ratio too high: ${cjkCount}/${readmeEn.length}`)
})

test('createMetadataLookup routes b23.tv single-hop redirects into verified Bilibili JSON and fails closed on non-Bilibili targets', async () => {
  const redirects = []
  const jsonCalls = []
  let htmlCalled = false
  const lookup = createMetadataLookup({
    async resolveRedirect(url, options) {
      redirects.push(url)
      assert.equal(options.allowUrl(new URL(url)), true)
      assert.equal(options.allowRedirectUrl(new URL('https://www.bilibili.com/video/BV1N7DCBtEkh')), true)
      assert.equal(options.allowRedirectUrl(new URL('https://evil.example/video/BV1N7DCBtEkh')), false)
      if (url.endsWith('/Good123')) return 'https://www.bilibili.com/video/BV1N7DCBtEkh/?share_source=copy_android#frag'
      return 'https://bilibili.com/read/cv123456'
    },
    async readJson(url, options) {
      jsonCalls.push(url)
      assert.equal(url, 'https://api.bilibili.com/x/web-interface/view?bvid=BV1N7DCBtEkh')
      assert.equal(options.allowUrl(new URL(url)), true)
      return { code: 0, data: { bvid: 'BV1N7DCBtEkh', title: 'B23 短链视频标题' } }
    },
    async readHtml() {
      htmlCalled = true
      throw Error('should not fall back to generic HTML for b23.tv')
    },
  })

  const okRes = await lookup(parseLink('https://b23.tv/Good123?buvid=abc#share'))
  assert.deepEqual(okRes, { ok: true, kind: 'web', title: 'B23 短链视频标题' })
  assert.deepEqual(redirects, ['https://b23.tv/Good123'])
  assert.deepEqual(jsonCalls, ['https://api.bilibili.com/x/web-interface/view?bvid=BV1N7DCBtEkh'])

  // Verified video cache is shared with direct bilibili.com link!
  assert.deepEqual(await lookup(parseLink('https://www.bilibili.com/video/BV1N7DCBtEkh')), {
    ok: true, kind: 'web', title: 'B23 短链视频标题',
  })
  assert.equal(jsonCalls.length, 1)

  // Unsupported b23 target fails closed without falling back to HTML.
  assert.deepEqual(await lookup(parseLink('https://b23.tv/Read123')), { ok: false, error: 'unavailable' })
  assert.equal(htmlCalled, false)
})

test('createMetadataLookup strips known site suffixes on generic web HTML based on resolved hostname', async () => {
  const lookup = createMetadataLookup({
    async readHtml(url) {
      return {
        url,
        contentType: 'text/html',
        html: '<html><head><title>深入浅出 React 19 编译器原理 - 掘金</title></head></html>',
      }
    },
  })
  const res = await lookup(parseLink('https://juejin.cn/post/7123456789012345678'))
  assert.deepEqual(res, { ok: true, kind: 'web', title: '深入浅出 React 19 编译器原理' })
})

test('createDiagnosticsHandler and createCacheClearHandler enforce auth/methods and report CLI, proxy, and cache state', async () => {
  let resetCalls = 0
  let proxyMode = 'env'
  let env = { HTTPS_PROXY: 'http://127.0.0.1:7890' }
  const metadataFor = async () => ({ ok: true, kind: 'web', title: 'X' })
  metadataFor.stats = () => ({ cacheSize: resetCalls ? 0 : 7, verifiedCacheSize: 2 })
  metadataFor.reset = () => { resetCalls++ }

  const diag = createDiagnosticsHandler(makeCtx(owner), {
    metadataFor,
    getDnsFallback: () => true,
    getProxyMode: () => proxyMode,
    getGithubCliPrivate: () => true,
    getEnv: () => env,
    probeLarkCli: async () => ({ found: true, auth: 'authenticated' }),
    probeGhCli: async () => ({ found: true, auth: 'unauthenticated' }),
  })
  const clear = createCacheClearHandler(makeCtx(owner), metadataFor)

  const runReq = async (handler, method, headers = { 'x-dsh-inline-preview': '1' }) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
    await handler({ url: '/feishu-link-preview/diagnostics', method, headers }, res)
    return res
  }

  // Auth / method enforcement.
  assert.equal((await runReq(diag, 'POST')).statusCode, 405)
  assert.equal((await runReq(diag, 'GET', {})).statusCode, 403)
  assert.equal((await runReq(diag, 'GET', { 'sec-fetch-site': 'cross-site', 'x-dsh-inline-preview': '1' })).statusCode, 403)
  assert.equal((await runReq(diag, 'HEAD', {})).statusCode, 200)
  assert.equal((await runReq(clear, 'GET')).statusCode, 405)
  assert.equal((await runReq(clear, 'POST', {})).statusCode, 403)

  const diagRes = await runReq(diag, 'GET')
  assert.equal(diagRes.statusCode, 200)
  assert.deepEqual(diagRes.body, {
    ok: true,
    larkCli: { found: true, auth: 'authenticated' },
    ghCli: { found: true, auth: 'unauthenticated' },
    dnsFallback: true,
    proxyMode: 'env',
    proxyStatus: 'active-loopback',
    githubCliPrivate: true,
    cacheEntries: 7,
  })

  env = { HTTPS_PROXY: 'http://10.0.0.1:7890' }
  assert.equal((await runReq(diag, 'GET')).body.proxyStatus, 'rejected-non-loopback')
  proxyMode = 'off'
  assert.equal((await runReq(diag, 'GET')).body.proxyStatus, 'off')

  const clearRes = await runReq(clear, 'POST')
  assert.equal(clearRes.statusCode, 200)
  assert.deepEqual(clearRes.body, { ok: true, cleared: true })
  assert.equal(resetCalls, 1)
  assert.equal((await runReq(diag, 'GET')).body.cacheEntries, 0)
})

test('debug=1 includes metadata source & timing while normal responses preserve strict keys', async () => {
  const lookup = createMetadataLookup({
    async readHtml(url) {
      return { url, contentType: 'text/html', html: '<html><head><title>Plain Web Title</title></head></html>' }
    },
  })
  const handler = createHandler(makeCtx(owner), lookup, { getPolicyOptions: () => ({ ignoredDomains: 'blocked.org' }) })
  const callUrl = async rawUrl => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
    await handler({ url: rawUrl, method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }, res)
    return res
  }

  const normal = await callUrl('/feishu-link-preview?url=' + encodeURIComponent('https://example.org/hello'))
  assert.deepEqual(Object.keys(normal.body).sort(), ['kind', 'ok', 'title'])

  const debugHit = await callUrl('/feishu-link-preview?url=' + encodeURIComponent('https://example.org/hello') + '&debug=1')
  assert.equal(debugHit.statusCode, 200)
  assert.equal(debugHit.body.ok, true)
  assert.equal(debugHit.body.debug.source, 'html')
  assert.equal(debugHit.body.debug.cacheHit, true)

  const rejectedDebug = await callUrl('/feishu-link-preview?url=' + encodeURIComponent('https://sub.blocked.org/p') + '&debug=1')
  assert.equal(rejectedDebug.statusCode, 400)
  assert.equal(rejectedDebug.body.error, 'invalid-url')
  assert.equal(rejectedDebug.body.debug.source, 'rejected-by-policy')
})

test('createMetadataLookup falls back to inspectGitHub only when githubCliPrivate is enabled and public HTML fails, capped at 2 concurrent calls', async () => {
  let ghEnabled = false
  let ghActive = 0, ghMax = 0, ghCalls = 0
  const gate = Promise.withResolvers()
  const lookup = createMetadataLookup({
    githubCliPrivate: () => ghEnabled,
    async readHtml() {
      throw Error('private repo 404')
    },
    async inspectGitHub(url) {
      ghCalls++
      ghActive++
      ghMax = Math.max(ghMax, ghActive)
      try {
        await gate.promise
        return `Private Title for ${url.split('/').pop()}`
      } finally {
        ghActive--
      }
    },
  })

  // Disabled -> fails closed without calling inspectGitHub.
  assert.deepEqual(await lookup(parseLink('https://github.com/org/private-repo-0')), { ok: false, error: 'unavailable' })
  assert.equal(ghCalls, 0)

  // Enabled -> invokes inspectGitHub on 3 private URLs; 3rd fails busy due to MAX_GH_INFLIGHT = 2.
  lookup.reset()
  ghEnabled = true
  const p1 = lookup(parseLink('https://github.com/org/private-repo-1'))
  const p2 = lookup(parseLink('https://github.com/org/private-repo-2'))
  await new Promise(setImmediate)
  assert.equal(ghActive, 2)
  assert.deepEqual(await lookup(parseLink('https://github.com/org/private-repo-3')), { ok: false, error: 'unavailable' })
  gate.resolve()
  assert.equal((await p1).title, 'Private Title for private-repo-1')
  assert.equal((await p2).title, 'Private Title for private-repo-2')
  assert.equal(ghMax, 2)
})

test('apply registers diagnostics, cache-clear, and lookup routes, enforces policy options, and resets on volatile-update', async () => {
  const routes = new Map()
  const listeners = new Map()
  const cfg = Config({ ignoredDomains: 'skip.org', stripTrackingParams: false, proxyMode: 'off' })
  const ctx = {
    connection: { admit: () => owner },
    on(event, fn) { listeners.set(event, fn) },
    effect(fn) { fn() },
    webServer: {
      register(desc) {
        routes.set(desc.path, desc.handler)
        return () => {}
      },
    },
  }
  apply(ctx, cfg)
  assert.ok(routes.has('/feishu-link-preview/diagnostics'))
  assert.ok(routes.has('/feishu-link-preview/cache/clear'))
  assert.ok(routes.has('/feishu-link-preview/batch'))
  assert.ok(routes.has('/feishu-link-preview'))

  const callRoute = async (path, method = 'GET') => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
    await routes.get(path.split('?')[0])({ url: path, method, headers: { 'x-dsh-inline-preview': '1' } }, res)
    return res
  }
  assert.equal((await callRoute('/feishu-link-preview?url=' + encodeURIComponent('https://a.skip.org/x'))).statusCode, 400)
  const trackedHead = await callRoute('/feishu-link-preview?url=' + encodeURIComponent('https://example.org/p?utm_source=x'), 'HEAD')
  assert.equal(trackedHead.statusCode, 200)
  listeners.get('loader/volatile-update')?.([['ignoredDomains']])
  const clearRes = await callRoute('/feishu-link-preview/cache/clear', 'POST')
  assert.equal(clearRes.statusCode, 200)
  assert.equal(clearRes.body.cleared, true)
})

test('createDiagnosticsHandler and createMetadataLookup support explicit proxyUrl and system proxy detection', async () => {
  const seenProxyUrls = []
  let configuredProxyUrl = 'http://127.0.0.1:7890'
  let detectedCalls = 0
  const lookup = createMetadataLookup({
    proxyMode: () => 'env',
    proxyUrl: () => configuredProxyUrl,
    resolveSystemProxy: async proto => {
      detectedCalls++
      return proto === 'http:' ? 'http://127.0.0.1:8888' : 'http://127.0.0.1:7899'
    },
    async readHtml(url, opts) {
      seenProxyUrls.push(opts.proxyUrl)
      return { url, contentType: 'text/html', html: `<title>Proxied ${opts.proxyUrl}</title>` }
    },
  })

  // Explicit proxyUrl takes precedence without calling resolveSystemProxy.
  const r1 = await lookup(parseLink('https://example.org/p1'))
  assert.equal(r1.title, 'Proxied http://127.0.0.1:7890')
  assert.equal(detectedCalls, 0)

  // Empty proxyUrl falls back to resolveSystemProxy when env proxy is unset.
  const prevHttps = process.env.HTTPS_PROXY
  const prevHttpsLower = process.env.https_proxy
  const prevHttp = process.env.HTTP_PROXY
  const prevHttpLower = process.env.http_proxy
  delete process.env.HTTPS_PROXY
  delete process.env.https_proxy
  delete process.env.HTTP_PROXY
  delete process.env.http_proxy
  try {
    configuredProxyUrl = ''
    const r2 = await lookup(parseLink('https://example.org/p2'))
    assert.equal(r2.title, 'Proxied http://127.0.0.1:7899')
    assert.equal(detectedCalls, 1)

    const diag = createDiagnosticsHandler(makeCtx(owner), {
      metadataFor: lookup,
      getProxyMode: () => 'env',
      getProxyUrl: () => configuredProxyUrl,
      resolveSystemProxy: async () => 'http://127.0.0.1:7899',
      getEnv: () => ({}),
      probeLarkCli: async () => ({ found: false, auth: 'missing' }),
      probeGhCli: async () => ({ found: false, auth: 'missing' }),
    })
    const res = { headers: {}, setHeader() {}, end(s) { this.body = JSON.parse(s) } }
    await diag({ url: '/feishu-link-preview/diagnostics', method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }, res)
    assert.equal(res.body.proxyStatus, 'active-loopback')

    configuredProxyUrl = 'http://10.0.0.5:8080'
    await diag({ url: '/feishu-link-preview/diagnostics', method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }, res)
    assert.equal(res.body.proxyStatus, 'rejected-non-loopback')
  } finally {
    if (prevHttps !== undefined) process.env.HTTPS_PROXY = prevHttps
    if (prevHttpsLower !== undefined) process.env.https_proxy = prevHttpsLower
    if (prevHttp !== undefined) process.env.HTTP_PROXY = prevHttp
    if (prevHttpLower !== undefined) process.env.http_proxy = prevHttpLower
  }
})

test('createBatchHandler enforces auth/method/body bounds, streams out-of-order NDJSON lines, and aborts on disconnect', async () => {
  const slowGate = Promise.withResolvers()
  const abortedSignals = []
  let lookupCount = 0
  const lookup = createMetadataLookup({
    async readHtml(url, { signal }) {
      lookupCount++
      signal.addEventListener('abort', () => abortedSignals.push(url), { once: true })
      if (url.endsWith('/slow')) await slowGate.promise
      return { url, html: `<title>Title:${url.split('/').at(-1)}</title>`, contentType: 'text/html' }
    },
  })

  const makeMockRes = () => {
    const res = Object.assign(new EventEmitter(), {
      statusCode: 0,
      headers: {},
      chunks: [],
      ended: false,
      writableFinished: false,
      destroyed: false,
      setHeader(k, v) { this.headers[k] = v },
      flushHeaders() {},
      write(chunk) { this.chunks.push(chunk) },
      end(s) {
        if (s) this.chunks.push(s)
        this.ended = true
        this.writableFinished = true
        this.body = s && (() => { try { return JSON.parse(s) } catch { return s } })()
      },
    })
    return res
  }

  // Auth, method, header, and invalid-body checks.
  const visitorHandler = createBatchHandler(makeCtx({ peer: { principal: { kind: 'visitor' } } }), lookup)
  const r403Visitor = makeMockRes()
  await visitorHandler({ method: 'POST', headers: { 'x-dsh-inline-preview': '1' }, body: '{"urls":["https://example.com/a"]}' }, r403Visitor)
  assert.equal(r403Visitor.statusCode, 403)

  const handler = createBatchHandler(makeCtx(owner), lookup)
  const r405 = makeMockRes()
  await handler({ method: 'GET', headers: { 'x-dsh-inline-preview': '1' } }, r405)
  assert.equal(r405.statusCode, 405)
  assert.equal(r405.headers.allow, 'POST')

  const r403Hdr = makeMockRes()
  await handler({ method: 'POST', headers: {}, body: '{"urls":["https://example.com/a"]}' }, r403Hdr)
  assert.equal(r403Hdr.statusCode, 403)

  for (const badBody of ['{', '{"urls":[]}', '{"urls":[123]}', JSON.stringify({ urls: Array.from({ length: 31 }, (_, i) => `https://example.com/${i}`) }), '{"urls":["https://example.com/' + 'a'.repeat(33 * 1024) + '"]}']) {
    const r400 = makeMockRes()
    await handler({ method: 'POST', headers: { 'x-dsh-inline-preview': '1' }, body: badBody }, r400)
    assert.equal(r400.statusCode, 400, badBody.slice(0, 32))
  }

  // Out-of-order streaming flush: fast, duplicate, and invalid URLs write BEFORE gated slow item resolves!
  const streamRes = makeMockRes()
  const pending = handler({
    method: 'POST',
    headers: { 'x-dsh-inline-preview': '1' },
    body: JSON.stringify({
      urls: [
        'https://example.com/slow',
        'https://example.com/fast',
        'http://127.0.0.1/private',
        'https://example.com/fast',
      ],
    }),
  }, streamRes)

  await new Promise(setImmediate)
  await new Promise(setImmediate)
  assert.equal(streamRes.statusCode, 200)
  assert.equal(streamRes.headers['content-type'], 'application/x-ndjson; charset=utf-8')
  assert.equal(streamRes.headers['x-content-type-options'], 'nosniff')

  const earlyLines = streamRes.chunks.join('').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(streamRes.ended, false)
  assert.ok(earlyLines.some(l => l.url === 'http://127.0.0.1/private' && l.ok === false && l.error === 'invalid-url'))
  assert.ok(earlyLines.some(l => l.url === 'https://example.com/fast' && l.ok === true && l.title === 'Title:fast'))
  assert.equal(earlyLines.some(l => l.url === 'https://example.com/slow'), false)

  slowGate.resolve()
  await pending
  assert.equal(streamRes.ended, true)
  const allLines = streamRes.chunks.join('').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(allLines.length, 3, 'duplicate URL must be deduplicated cleanly')
  assert.ok(allLines.some(l => l.url === 'https://example.com/slow' && l.ok === true && l.title === 'Title:slow'))
  assert.equal(lookupCount, 2)

  // Host-cached URL placed after 6 slow public tasks flushes immediately via metadataFor.peek().
  const gate6 = Promise.withResolvers()
  const peekLookup = createMetadataLookup({
    async readHtml(url) {
      if (url.includes('/slow-')) await gate6.promise
      return { url, html: '<title>Warm Cached</title>', contentType: 'text/html' }
    },
  })
  assert.equal((await peekLookup(parseLink('https://example.com/warm'))).title, 'Warm Cached')
  const peekHandler = createBatchHandler(makeCtx(owner), peekLookup)
  const peekRes = makeMockRes()
  const peekPending = peekHandler({
    method: 'POST',
    headers: { 'x-dsh-inline-preview': '1' },
    body: JSON.stringify({
      urls: [
        ...Array.from({ length: 6 }, (_, i) => `https://example.com/slow-${i}`),
        'https://example.com/warm',
      ],
    }),
  }, peekRes)
  await new Promise(setImmediate)
  assert.equal(peekRes.ended, false)
  const peekEarly = peekRes.chunks.join('').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.deepEqual(JSON.parse(JSON.stringify(peekEarly)), [{ url: 'https://example.com/warm', ok: true, kind: 'web', title: 'Warm Cached' }])
  gate6.resolve()
  await peekPending
  assert.equal(peekRes.ended, true)

  // Disconnect abort cancels pending metadata lookup cleanly.
  const hangRes = makeMockRes()
  const stuckGate = Promise.withResolvers()
  const abortLookup = createMetadataLookup({
    async readHtml(url, { signal }) {
      signal.addEventListener('abort', () => abortedSignals.push(url), { once: true })
      await stuckGate.promise
      return { url, html: '<title>Never</title>', contentType: 'text/html' }
    },
  })
  const abortHandler = createBatchHandler(makeCtx(owner), abortLookup)
  const abortPending = abortHandler({
    method: 'POST',
    headers: { 'x-dsh-inline-preview': '1' },
    body: JSON.stringify({ urls: ['https://example.com/hang'] }),
  }, hangRes)
  await new Promise(setImmediate)
  hangRes.destroyed = true
  hangRes.emit('close')
  await abortPending
  assert.ok(abortedSignals.includes('https://example.com/hang'))
  stuckGate.resolve()
})





