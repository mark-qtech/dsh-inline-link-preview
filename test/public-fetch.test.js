import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { isPublicPageUrl, readPublicHtml } from '../public-fetch.js'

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
