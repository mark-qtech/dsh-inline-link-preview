import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { createPublicBudget, isPublicPageUrl, readPublicHtml, readPublicJson } from '../public-fetch.js'

const page = 'https://news.example.com/story', ipv4 = '93.184.216.34', ipv6 = '2606:4700:4700::1111'
const rejected = promise => assert.rejects(promise, { name: 'Error', message: 'public HTML unavailable' })
const htmlHeaders = { 'content-type': 'text/html; charset=utf-8' }

// Replace BOTH DNS families and BOTH transports. No test starts a listener, resolves a name or opens a socket.
function network(t, replies = [], answers = (_host, family) => family === 4 ? [ipv4] : []) {
  const calls = { dns: [], http: [], cancelled: 0 }
  for (const family of [4, 6]) {
    t.mock.method(dns.Resolver.prototype, `resolve${family}`, async host => {
      calls.dns.push([host, family])
      return answers(host, family)
    })
  }
  t.mock.method(dns.Resolver.prototype, 'cancel', () => { calls.cancelled++ })
  for (const transport of [http, https]) {
    t.mock.method(transport, 'get', (options, respond) => {
      const req = new EventEmitter(), socket = new EventEmitter()
      const reply = replies.shift()
      const call = { options, req, socket, res: undefined }
      calls.http.push(call)
      req.destroy = error => {
        if (req.destroyed) return req
        req.destroyed = true
        if (error) req.emit('error', error)
        call.res?.destroy()
        req.emit('close')
        return req
      }
      socket.destroy = () => req.destroy()
      options.signal.addEventListener('abort', () => req.destroy(), { once: true })
      queueMicrotask(() => {
        if (req.destroyed) return
        req.emit('socket', socket)
        if (!reply || reply.error) return req.destroy(reply?.error ?? Error('unexpected test request'))
        for (const data of reply.wire ?? []) socket.emit('data', data)
        if (req.destroyed) return
        if (reply.upgrade) return req.emit('upgrade', {}, socket)
        const res = call.res = reply.body instanceof Readable ? reply.body : Readable.from([Buffer.from(reply.body ?? '<html>ok</html>')])
        res.statusCode = reply.status ?? 200
        res.headersDistinct = Object.fromEntries(Object.entries(reply.headers ?? htmlHeaders)
          .map(([key, value]) => [key, Array.isArray(value) ? value : [value]]))
        res.once('close', () => req.destroy())
        respond(res)
        reply.opened?.()
      })
      return req
    })
  }
  return calls
}

test('lexical policy accepts standard public DNS URLs, never grants network access by itself', () => {
  for (const text of [page, 'http://example.com:80/', 'https://example.org:443/q?a=b#h', 'https://例子.中国/']) {
    assert.equal(isPublicPageUrl(new URL(text)), true, text)
  }
  for (const text of ['file:///etc/hosts', 'ftp://news.example.com/', 'https://user@news.example.com/',
    'https://news.example.com:444/', 'http://127.0.0.1/', 'http://0x7f000001/', `http://${ipv4}/`, `https://[${ipv6}]/`,
    'https://intranet/', 'https://a.home.arpa/', 'https://x.localhost/', 'https://a.local/', 'https://a.internal/',
    'https://a.invalid/', 'https://a.test/', 'https://a.example/', 'https://a.onion/', 'https://a.alt/',
    'https://bad_name.org/', 'https://-foo.net/', 'https://foo-.net/', 'https://news..org/', 'https://news.org./',
    `https://${'x'.repeat(64)}.org/`, `${page}/${'x'.repeat(4096)}`]) {
    assert.equal(isPublicPageUrl(new URL(text)), false, text)
  }
  assert.equal(isPublicPageUrl(null), false)
})

test('initial lexical and caller refusals fail before even DNS; only a synchronous true allows', async t => {
  const calls = network(t)
  for (const input of ['not a URL', 'http://localhost/', 'http://10.0.0.1/', null, 'https://news.org:80/']) {
    await rejected(readPublicHtml(input))
  }
  for (const allowUrl of [() => false, async () => true, () => { throw Error('internal policy details') }]) {
    await rejected(readPublicHtml(page, { allowUrl }))
  }
  assert.deepEqual(calls.dns, [])
  assert.deepEqual(calls.http, [])
})

test('each hop validates both families; literal socket target is pinned and original Host/TLS identity preserved', async t => {
  const calls = network(t, [
    { status: 302, headers: { location: `${page}?n=2#view`, 'set-cookie': 'test-value=ignore' } },
    { body: '<!doctype html><title>News</title>', headers: { 'content-type': 'Text/HTML; charset="UTF-8"' } },
  ], (host, family) => {
    if (host === 'news.example.com.') return family === 6 ? [ipv6] : []
    if (family === 6) throw Object.assign(Error('no IPv6 record'), { code: 'ENODATA' })
    return [ipv4]
  })
  const start = 'http://example.net:80/old#anchor', seen = []
  const result = await readPublicHtml(new URL(start), { allowUrl(url) {
    seen.push(url.href)
    url.hostname = 'changed.invalid' // a policy cannot mutate the separately validated target
    return true
  } })
  assert.deepEqual(seen, [new URL(start).href, `${page}?n=2#view`])
  assert.deepEqual(calls.dns, [['example.net.', 4], ['example.net.', 6], ['news.example.com.', 4], ['news.example.com.', 6]])
  assert.deepEqual(calls.http.map(({ options: o }) => [o.protocol, o.hostname, o.path, o.servername]), [
    ['http:', ipv4, '/old', undefined], ['https:', ipv6, '/story?n=2', 'news.example.com'],
  ])
  for (const [i, { options, res }] of calls.http.entries()) {
    assert.equal(options.agent, false)
    assert.deepEqual(options.headers, { Host: i ? 'news.example.com' : 'example.net', Accept: 'text/html, application/xhtml+xml', 'Accept-Encoding': 'identity' })
    assert.equal(options.maxHeaderSize, 16 * 1024)
    assert.ok(res.destroyed)
  }
  assert.equal(calls.http[1].options.rejectUnauthorized, true)
  assert.deepEqual(result, { html: '<!doctype html><title>News</title>', url: `${page}?n=2#view`, contentType: 'text/html' })
})

test('a single unsafe or malformed answer in either family prevents any connection', async t => {
  let v4, v6
  const calls = network(t, [], (_host, family) => family === 4 ? v4 : v6)
  for (const bad of ['0.0.0.1', '10.1.2.3', '100.127.255.1', '127.0.0.1', '169.254.0.1', '172.31.255.2', '192.0.0.2',
    '192.0.2.1', '192.31.196.42', '192.52.193.2', '192.88.99.2', '192.168.1.1', '192.175.48.1', '198.18.0.1',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255', '168.63.129.16', 'invalid', ipv6]) {
    v4 = [ipv4, bad]; v6 = [ipv6]
    await rejected(readPublicHtml(page))
  }
  for (const bad of ['::', '::1', '::ffff:8.8.8.8', '::192.168.0.1', '64:ff9b::1', '64:ff9b:1::1', 'fc00::1', 'fe80::1',
    'ff02::1', '100::1', '2001::1', '2001:20::1', '2001:db8::1', '2002::1', '3ffe::1', '3fff::1', '2620:4f:8000::1',
    `${ipv6}%eth0`, ipv4]) {
    v4 = [ipv4]; v6 = [ipv6, bad]
    await rejected(readPublicHtml(page))
  }
  v4 = []; v6 = []
  await rejected(readPublicHtml(page))
  v4 = Array(65).fill(ipv4)
  await rejected(readPublicHtml(page))
  assert.deepEqual(calls.http, [])
})

test('DNS errors do not fall back to a partial result or leak details', async t => {
  const calls = network(t, [], (_host, family) => {
    if (family === 4) return [ipv4]
    throw Object.assign(Error('private resolution details'), { code: 'ETIMEOUT' })
  })
  await rejected(readPublicHtml(page))
  assert.equal(calls.cancelled, 1)
  assert.deepEqual(calls.http, [])
})

test('redirect destinations and caller policy are checked before any further DNS/contact; bodies discarded', async t => {
  const locations = ['http://foo.local/', '/login?mock=1#guard', 'http://[::1]/', 'https://name@news.org/', undefined]
  const calls = network(t, locations.map(location => ({ status: 307, headers: location ? { location } : {} })))
  const seen = []
  for (const _ of locations) await rejected(readPublicHtml(page, { allowUrl: url => { seen.push(url.href); return url.pathname !== '/login' } }))
  assert.ok(seen.includes('https://news.example.com/login?mock=1#guard'))
  assert.equal(calls.dns.length, 2 * locations.length)
  assert.equal(calls.http.length, locations.length)
  assert.ok(calls.http.every(({ res }) => res.destroyed && !res.readableDidRead))
})

test('relative same-host redirects re-resolve and cannot reuse earlier authorization for a changed DNS answer', async t => {
  let count = 0
  const calls = network(t, [{ status: 301, headers: { location: '../two' } }], (_host, family) => {
    return family === 6 ? [] : [++count === 1 ? ipv4 : '10.0.0.2']
  })
  await rejected(readPublicHtml(page))
  assert.equal(calls.dns.length, 4)
  assert.equal(calls.http.length, 1)
})

test('stop after three redirects', async t => {
  const calls = network(t, Array.from({ length: 4 }, () => ({ status: 308, headers: { location: './next' } })))
  await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, 4)
  assert.equal(calls.dns.length, 8)
})

test('accept HTML or XHTML with supported text encodings, including GBK', async t => {
  const gbk = Buffer.concat([Buffer.from('<html><meta charset="gbk"><title>'), Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), Buffer.from('</title>')])
  network(t, [{ headers: { 'content-type': 'text/html' }, body: gbk },
    { headers: { 'content-type': 'text/html; charset=gb2312' }, body: gbk },
    { headers: { 'content-type': 'application/xhtml+xml' }, body: '<?xml version="1.0"?>\n<!--info--><html xmlns="http://www.w3.org/1999/xhtml"/>' }])
  assert.match((await readPublicHtml(page)).html, /测试/)
  assert.match((await readPublicHtml(page)).html, /测试/)
  assert.equal((await readPublicHtml(page)).contentType, 'application/xhtml+xml')
})

test('unknown/missing types, binary content, unsupported charset/coding, duplicate headers, attachments and non-200s are refused', async t => {
  const replies = [ {}, { 'content-type': 'application/octet-stream' }, { 'content-type': 'text/plain' },
    { 'content-type': 'application/json' }, { 'content-type': 'image/svg+xml' },
    { 'content-type': ['text/html', 'text/plain'] }, { 'content-type': 'text/html; charset=utf-16' },
    { ...htmlHeaders, 'content-encoding': 'gzip' }, { ...htmlHeaders, 'content-disposition': 'attachment; filename=page.html' },
  ].map(headers => ({ headers }))
  replies.push({ body: '<html>\x00data' }, { body: Buffer.from([0xff, 0xfe]) }, { body: '{"a":"<html>"}' },
    { body: '%PDF-1.' }, { body: '<?xml version="1.0"?><svg/>' }, { body: 'not markup' }, ...[204, 206, 401, 403, 429, 503].map(status => ({ status })))
  const n = replies.length, calls = network(t, replies)
  for (let i = 0; i < n; i++) await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, n, 'no authentication or error retries')
  assert.ok(calls.http.every(({ res }) => res.destroyed))
})

test('do not drain a huge page; return a clean prefix even if the cap splits a UTF-8 character', async t => {
  const bytes = 128 * 1024, body = new PassThrough()
  body.write(Buffer.concat([Buffer.from('<html>'), Buffer.alloc(bytes - 7, 0x61), Buffer.from('好more')])) // intentionally never ends
  network(t, [{ body, headers: { ...htmlHeaders, 'content-length': '999999999' } }])
  const { html } = await readPublicHtml(page)
  assert.equal(html, '<html>' + 'a'.repeat(bytes - 7))
  assert.ok(body.destroyed)
})

test('the HTTP byte budget is shared across hops and includes data outside the decoded body', async t => {
  const chunk = Buffer.alloc(64 * 1024)
  const calls = network(t, Array.from({ length: 3 }, () => ({ status: 302, headers: { location: '/next' }, wire: [chunk, chunk, chunk] })))
  await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, 3)
  assert.ok(calls.http.at(-1).req.destroyed)
})

test('JSON and HTML fallback share a single opaque wire budget', async t => {
  const chunk = Buffer.alloc(64 * 1024), budget = createPublicBudget()
  assert.ok(Object.isFrozen(budget))
  const calls = network(t, [
    { status: 503, headers: { 'content-type': 'application/json' }, wire: Array(4).fill(chunk) },
    { body: '<html><title>Would exceed budget</title>', wire: Array(5).fill(chunk) },
  ])
  await rejected(readPublicJson(page, { budget }))
  await rejected(readPublicHtml(page, { budget }))
  assert.equal(calls.http.length, 2)
  assert.ok(calls.http[1].req.destroyed)
  assert.equal(calls.http[1].res, undefined)
  await rejected(readPublicHtml(page, { budget: {} }))
  assert.equal(calls.http.length, 2, 'invented budget tokens cannot authorize a request')
})

test('an exact-limit redirect cannot initiate another DNS lookup or request', async t => {
  const chunk = Buffer.alloc(64 * 1024)
  const calls = network(t, [{ status: 302, headers: { location: '/next' }, wire: Array(8).fill(chunk) }])
  await rejected(readPublicHtml(page))
  assert.equal(calls.dns.length, 2)
  assert.equal(calls.http.length, 1)
})

test('an exact-limit final response is accepted but cannot fund another attempt', async t => {
  const chunk = Buffer.alloc(64 * 1024), budget = createPublicBudget()
  const calls = network(t, [{ body: '<html><title>At the limit</title>', wire: Array(8).fill(chunk) }])
  assert.match((await readPublicHtml(page, { budget })).html, /At the limit/)
  await rejected(readPublicHtml(page, { budget }))
  assert.equal(calls.dns.length, 2)
  assert.equal(calls.http.length, 1)
})

test('the total deadline cancels unresolved DNS; late DNS completion cannot start a request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slow = Promise.withResolvers(), calls = network(t, [], (_host, family) => family === 4 ? slow.promise : [])
  const done = rejected(readPublicHtml(page))
  t.mock.timers.tick(6000)
  await done
  assert.equal(calls.cancelled, 1)
  slow.resolve([ipv4]); await new Promise(setImmediate)
  assert.deepEqual(calls.http, [])
})

test('slow DNS and a stalled response share one deadline, including across a redirect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slow = Promise.withResolvers(), opened = Promise.withResolvers(), body = new PassThrough()
  const calls = network(t, [{ status: 302, headers: { location: page } }, { body, opened: opened.resolve }],
    (host, family) => family === 6 ? [] : host === 'other.org.' ? slow.promise : [ipv4])
  const done = rejected(readPublicHtml('https://other.org/'))
  t.mock.timers.tick(4000); slow.resolve([ipv4]); await opened.promise
  t.mock.timers.tick(2000); await done
  assert.ok(body.destroyed)
  assert.ok(calls.http.every(({ req }) => req.destroyed))
  assert.equal(calls.cancelled, 1)
})

test('transport errors and protocol upgrades are sanitized and release the socket', async t => {
  const calls = network(t, [{ error: Error('fake remote details') }, { upgrade: true }])
  await rejected(readPublicHtml(page))
  await rejected(readPublicHtml(page))
  assert.ok(calls.http.every(({ req }) => req.destroyed))
})

const dohAnswer = (family, answers = []) => ({
  headers: { 'content-type': 'application/dns-json' },
  body: JSON.stringify({ Status: 0, Answer: answers.map(data => ({ type: family === 4 ? 1 : 28, data })) }),
})
const fakeAnswers = (_host, family) => family === 4 ? ['198.18.0.34'] : []

test('an exact-limit DNS fallback cannot initiate the target connection', async t => {
  const chunk = Buffer.alloc(64 * 1024)
  const calls = network(t, [
    { ...dohAnswer(4, [ipv4]), wire: Array(4).fill(chunk) },
    { ...dohAnswer(6, []), wire: Array(4).fill(chunk) },
  ], fakeAnswers)
  await rejected(readPublicHtml(page, { publicDnsFallback: true }))
  assert.equal(calls.http.length, 2)
  assert.ok(calls.http.every(({ options }) => options.hostname === '1.1.1.1'))
})

test('public DNS is opt-in; fake addresses are never connected even without fallback', async t => {
  const calls = network(t, [], fakeAnswers)
  await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, 0)
})

test('opted-in fake-IP DNS fallback sends only the hostname to a fixed pinned DNS endpoint', async t => {
  const calls = network(t, [dohAnswer(4, [ipv4]), dohAnswer(6, [ipv6]), { body: '<html><title>OK</title>' }], fakeAnswers)
  const result = await readPublicHtml(`${page}?article=example#anchor`, { publicDnsFallback: true })
  assert.match(result.html, /<title>OK/)
  assert.equal(calls.http.length, 3)
  for (const { options } of calls.http.slice(0, 2)) {
    assert.equal(options.hostname, '1.1.1.1')
    assert.equal(options.servername, 'cloudflare-dns.com')
    assert.equal(options.rejectUnauthorized, true)
    assert.deepEqual(options.headers, { Host: 'cloudflare-dns.com', Accept: 'application/dns-json', 'Accept-Encoding': 'identity' })
    const request = new URL(options.path, 'https://cloudflare-dns.com')
    assert.equal(request.pathname, '/dns-query')
    assert.equal(request.searchParams.get('name'), 'news.example.com')
    assert.ok(['A', 'AAAA'].includes(request.searchParams.get('type')))
    assert.equal(request.searchParams.size, 2)
    assert.doesNotMatch(options.path, /story|article|anchor/)
  }
  const target = calls.http[2].options
  assert.equal(target.hostname, ipv4)
  assert.equal(target.servername, 'news.example.com')
  assert.equal(target.path, '/story?article=example')
})

test('a normal system DNS answer does not contact the public DNS fallback', async t => {
  const calls = network(t, [{ body: '<html>normal</html>' }])
  assert.match((await readPublicHtml(page, { publicDnsFallback: true })).html, /normal/)
  assert.equal(calls.http.length, 1)
  assert.equal(calls.http[0].options.hostname, ipv4)
})

test('mixed fake, public, private, or malformed system answers never trigger fallback', async t => {
  let v4, v6
  const calls = network(t, [], (_host, family) => family === 4 ? v4 : v6)
  for (const [a, b] of [
    [['198.18.0.1', ipv4], []], [['198.18.0.1', '10.0.0.1'], []], [['198.18.0.1'], [ipv6]],
    [['198.18.0.1'], ['::1']], [['198.18.0.1', 'invalid'], []], [[], []],
  ]) {
    v4 = a; v6 = b
    await rejected(readPublicHtml(page, { publicDnsFallback: true }))
  }
  assert.equal(calls.http.length, 0)
})

test('fallback answers are rechecked in both families; private, malformed or mixed IPs never reach a target socket', async t => {
  const cases = [
    [dohAnswer(4, ['10.0.0.1']), dohAnswer(6, [])],
    [dohAnswer(4, [ipv4, '198.18.0.34']), dohAnswer(6, [])],
    [dohAnswer(4, [ipv4]), dohAnswer(6, ['::1'])],
    [dohAnswer(4, ['invalid']), dohAnswer(6, [ipv6])],
    [dohAnswer(4, []), dohAnswer(6, [])],
    [dohAnswer(4, Array(65).fill(ipv4)), dohAnswer(6, [])],
  ]
  const calls = network(t, cases.flat(), fakeAnswers)
  for (const _case of cases) await rejected(readPublicHtml(page, { publicDnsFallback: true }))
  assert.equal(calls.http.length, cases.length * 2)
  assert.ok(calls.http.every(({ options }) => options.hostname === '1.1.1.1'))
})

test('fallback DNS refuses redirects, status failures, bad encodings, duplicate headers and oversized or invalid JSON', async t => {
  const bad = [
    { status: 302, headers: { location: 'https://elsewhere.org/' } },
    { status: 403, headers: { 'content-type': 'application/dns-json' } },
    { headers: { 'content-type': ['application/dns-json', 'text/html'] } },
    { headers: { 'content-type': 'application/dns-json', 'content-encoding': 'gzip' } },
    { headers: { 'content-type': 'text/html' }, body: '<html>wrong</html>' },
    { headers: { 'content-type': 'application/dns-json' }, body: '{' },
    { headers: { 'content-type': 'application/dns-json' }, body: ' '.repeat(16 * 1024 + 1) },
    { headers: { 'content-type': 'application/dns-json' }, body: JSON.stringify({ Status: 3 }) },
    { headers: { 'content-type': 'application/dns-json' }, body: JSON.stringify({ Status: 0, Answer: [{ type: 28, data: ipv6 }] }) },
  ]
  const calls = network(t, bad.flatMap(reply => [reply, dohAnswer(6)]), fakeAnswers)
  for (const _case of bad) await rejected(readPublicHtml(page, { publicDnsFallback: true }))
  assert.equal(calls.http.length, bad.length * 2)
  assert.ok(calls.http.every(({ options }) => options.hostname === '1.1.1.1'))
})

test('caller cancellation stops pending DNS before a connection can be made', async t => {
  const slow = Promise.withResolvers(), control = new AbortController()
  const calls = network(t, [], (_host, family) => family === 4 ? slow.promise : [])
  const done = rejected(readPublicJson(page, { signal: control.signal }))
  control.abort()
  await done
  slow.resolve([ipv4]); await new Promise(setImmediate)
  assert.equal(calls.http.length, 0)
  assert.equal(calls.cancelled, 1)
})

test('fallback DNS queries share the total deadline and stalled requests are aborted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const opened4 = Promise.withResolvers(), opened6 = Promise.withResolvers()
  const first = new PassThrough(), second = new PassThrough()
  const calls = network(t, [
    { body: first, headers: { 'content-type': 'application/dns-json' }, opened: opened4.resolve },
    { body: second, headers: { 'content-type': 'application/dns-json' }, opened: opened6.resolve },
  ], fakeAnswers)
  const done = rejected(readPublicHtml(page, { publicDnsFallback: true }))
  await Promise.all([opened4.promise, opened6.promise])
  t.mock.timers.tick(6000)
  await done
  assert.ok(first.destroyed && second.destroyed)
  assert.ok(calls.http.every(({ req }) => req.destroyed))
  assert.equal(calls.cancelled, 1)
})

test('HTTPS pages cannot downgrade to HTTP on a redirect', async t => {
  const calls = network(t, [{ status: 302, headers: { location: 'http://news.example.com/plain' } }])
  await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, 1)
  assert.equal(calls.dns.length, 2)
})

test('bounded JSON requires HTTPS, exact JSON type and no redirects', async t => {
  const calls = network(t, [
    { headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{"name":"ok"}' },
    { status: 302, headers: { location: '/next' } },
    { headers: { 'content-type': 'text/html' }, body: '{"name":"bad"}' },
    { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: '{"name":"bad"}' },
    { headers: { 'content-type': 'application/json' }, body: '{"x":"' + 'x'.repeat(128 * 1024) + '"}' },
    { headers: { 'content-type': 'application/json' }, body: '{' },
    { headers: { 'content-type': 'application/json' }, body: Buffer.from([0xff]) },
  ])
  assert.deepEqual(await readPublicJson(page), { name: 'ok' })
  assert.equal(calls.http[0].options.headers.Accept, 'application/json')
  for (let i = 0; i < 6; i++) await rejected(readPublicJson(page))
  await rejected(readPublicJson('http://news.example.com/'))
  assert.equal(calls.http.length, 7)
})
