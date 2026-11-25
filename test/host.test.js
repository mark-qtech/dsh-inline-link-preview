import assert from 'node:assert/strict'
import test from 'node:test'
import { createHandler, createMetadataLookup } from '../index.js'
import { parseLink } from '../link-policy.js'

const doc = 'https://team.feishu.cn/docx/ExampleDoc0001'
const github = 'https://github.com/octocat/Hello-World'
const wx = 'https://mp.weixin.qq.com/s/ArticleSlug'
const web = 'https://example.com/article?q=sample'
const owner = { peer: { principal: { kind: 'owner' } } }
const makeCtx = admission => ({ connection: { admit: () => admission } })
async function invoke(handler, url, method = 'GET', headers = {}) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(s) { this.body = s && JSON.parse(s) } }
  await handler({ url: '/feishu-link-preview?url=' + encodeURIComponent(url), method, headers }, res)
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
  assert.equal((await invoke(get, github, 'POST')).statusCode, 405)
  assert.equal((await invoke(get, github, 'HEAD')).statusCode, 200)
  assert.equal((await invoke(get, 'https://localhost/doc')).statusCode, 400)
  assert.equal((await invoke(get, web + '&token=sample')).statusCode, 400)
  assert.equal(hits, 0)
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
    assert.equal(res.body.ok, true); assert.equal(res.body.kind, kind); assert.match(res.body.title, pattern)
    assert.deepEqual(Object.keys(res.body).sort(), ['kind','ok','title'])
  }
  assert.deepEqual(documentReads, [doc]); assert.deepEqual(publicReads, [github, wx, web])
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
