import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { createDnsCache, createPublicBudget, isPublicPageUrl, readPublicHtml, readPublicJson } from '../public-fetch.js'

const page = 'https://news.example.com/story', ipv4 = '93.184.216.34', ipv6 = '2606:4700:4700::1111'
const rejected = promise => assert.rejects(promise, { name: 'Error', message: 'public HTML unavailable' })
const htmlHeaders = { 'content-type': 'text/html; charset=utf-8' }
const acceptEncoding = 'gzip, deflate, br'
const userAgent = 'dsh-inline-link-preview/0.5 (+https://github.com/mark-qtech/dsh-inline-link-preview)'
const legacyCharsets = [
  { name: 'Shift_JIS', mime: 'Shift_JIS', meta: 'x-sjis', bytes: [0x82, 0xa0], text: 'あ', bad: [0x82, 0x20] },
  { name: 'Big5', mime: 'BIG5', meta: 'cn-big5', bytes: [0xa4, 0xa4], text: '中', bad: [0xa4, 0x20] },
  { name: 'EUC-KR', mime: 'euc-kr', meta: 'ks_c_5601-1987', bytes: [0xb0, 0xa1], text: '가', bad: [0xb0, 0x20] },
  { name: 'Windows-1251', mime: 'windows-1251', meta: 'cp1251', bytes: [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2], text: 'Привет' },
]
const htmlBytes = (start, bytes) => Buffer.concat([Buffer.from(start), Buffer.from(bytes), Buffer.from('</title></html>')])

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
      const reply = typeof replies === 'function' ? replies(options) : replies.shift()
      const call = { options, req, socket, res: undefined }
      calls.http.push(call)
      req.destroy = error => {
        if (req.destroyed) return req
        req.destroyed = true
        if (error) req.emit('error', error)
        call.res?.destroy()
        socket.destroyed = true
        const closeSocket = () => { socket.closed = true; socket.emit('close') }
        if (reply?.socketCloseGate) reply.socketCloseGate.promise.then(closeSocket, closeSocket)
        else closeSocket()
        req.closed = true
        req.emit('close')
        return req
      }
      socket.destroy = () => { req.destroy(); return socket }
      if (!reply?.ignoreAbort) options.signal.addEventListener('abort', () => req.destroy(), { once: true })
      queueMicrotask(() => {
        if (req.destroyed) return
        req.emit('socket', socket)
        if (!reply || reply.error) return req.destroy(reply?.error ?? Error('unexpected test request'))
        for (const data of reply.wire ?? []) socket.emit('data', data)
        if (req.destroyed) return
        if (reply.upgrade) return req.emit('upgrade', {}, socket)
        const deliver = () => {
          if (req.destroyed) return
          const res = call.res = reply.body instanceof Readable ? reply.body : Readable.from([Buffer.from(reply.body ?? '<html>ok</html>')])
          res.statusCode = reply.status ?? 200
          res.headersDistinct = Object.fromEntries(Object.entries(reply.headers ?? htmlHeaders)
            .map(([key, value]) => [key, Array.isArray(value) ? value : [value]]))
          res.once('close', () => req.destroy())
          respond(res)
          reply.opened?.()
        }
        if (reply.responseGate) reply.responseGate.promise.then(deliver)
        else deliver()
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

test('async and adversarial policy results deny access without unhandled rejections or repeated execution', async t => {
  const calls = network(t), unhandled = [], counts = { policies: 0, getter: 0, then: 0, poisoned: 0, receiver: 0 }
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const self = { get then() {
    counts.getter++
    return function (resolve, reject) {
      counts.then++
      if (this === self) counts.receiver++
      resolve(self); reject(Error('ignored second settlement'))
      throw Error('private thenable exception')
    }
  } }
  const throwingGetter = { get then() { counts.getter++; throw Error('private getter exception') } }
  const nonCallableThen = { get then() { counts.getter++; return Promise.reject(Error('private non-callable then')) } }
  const throwingThen = { then() { counts.then++; throw Error('private then exception') } }
  const asyncThrowingThen = { async then() { counts.then++; throw Error('private async then exception') } }
  const returnRejected = { then() { counts.then++; return Promise.reject(Error('private returned rejection')) } }
  const resolveRejected = { then(resolve, reject) {
    counts.then++
    resolve(Promise.reject(Error('private resolved rejection')))
    reject(Promise.reject(Error('private rejected rejection')))
  } }
  const policies = [
    async () => true,
    async () => { throw Error('private async rejection') },
    () => { throw Error('private synchronous exception') },
    () => self,
    () => throwingGetter,
    () => nonCallableThen,
    () => throwingThen,
    () => asyncThrowingThen,
    () => returnRejected,
    () => resolveRejected,
    () => {
      const value = Promise.reject(Error('private native rejection'))
      Object.defineProperty(value, 'then', { get() { counts.poisoned++; throw Error('private overridden then') } })
      return value
    },
  ]
  for (const policy of policies) {
    await rejected(readPublicHtml(page, { allowUrl(url) { counts.policies++; return policy(url) } }))
  }
  await new Promise(setImmediate)
  assert.deepEqual(unhandled, [])
  assert.deepEqual(counts, { policies: policies.length, getter: 3, then: 5, poisoned: 0, receiver: 1 })
  assert.deepEqual(calls.dns, [])
  assert.deepEqual(calls.http, [])
})

test('an async policy rejection at redirect is consumed and never starts the next hop', async t => {
  const calls = network(t, [{ status: 302, headers: { location: 'https://other.org/secret' } }])
  let policies = 0
  await rejected(readPublicHtml(page, { allowUrl() {
    policies++
    if (policies === 1) return true
    return Promise.reject(Error('private redirect policy error'))
  } }))
  await new Promise(setImmediate)
  assert.equal(policies, 2)
  assert.equal(calls.dns.length, 2)
  assert.equal(calls.http.length, 1)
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
    assert.deepEqual(options.headers, { Host: i ? 'news.example.com' : 'example.net', Accept: 'text/html, application/xhtml+xml', 'Accept-Encoding': acceptEncoding, 'User-Agent': userAgent })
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

test('declared legacy encodings and their aliases decode through MIME and both meta forms', async t => {
  const cases = legacyCharsets.flatMap(charset => [
    { charset, headers: { 'content-type': `Text/HTML; CHARSET="${charset.mime}"` }, meta: '' },
    { charset, headers: { 'content-type': 'text/html' }, meta: `<META CHARSET = '${charset.meta}'>` },
    { charset, headers: { 'content-type': 'text/html' }, meta: `<meta charset=${charset.meta}>` },
    { charset, headers: { 'content-type': 'text/html' }, meta: `<meta charset=" ${charset.meta} ">` },
    { charset, headers: { 'content-type': 'text/html' }, meta: `<meta content="text/html;charset = ${charset.meta}" http-equiv=Content-Type>` },
    { charset, headers: { 'content-type': 'text/html' }, meta: `<meta http-equiv='content-type' content="text/html; charset='${charset.meta}'">` },
  ])
  network(t, cases.map(({ charset, headers, meta }) => ({ headers, body: htmlBytes(`<html><head>${meta}</head><title>`, charset.bytes) })))
  for (const { charset, meta } of cases) {
    const result = await readPublicHtml(page)
    assert.equal(result.html, `<html><head>${meta}</head><title>${charset.text}</title></html>`, `${charset.name}: ${meta || 'Content-Type'}`)
    assert.equal(result.contentType, 'text/html')
  }
})

test('legacy charset sniffing remains available in XHTML after a self-closing script', async t => {
  const charset = legacyCharsets[0]
  const start = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><script/><meta charset="x-sjis"/></head><title>'
  network(t, [{ headers: { 'content-type': 'application/xhtml+xml' }, body: htmlBytes(start, charset.bytes) }])
  const result = await readPublicHtml(page)
  assert.equal(result.contentType, 'application/xhtml+xml')
  assert.equal(result.html, `${start}${charset.text}</title></html>`)
})

test('MIME charset takes precedence over a conflicting or unsupported meta declaration', async t => {
  const russian = legacyCharsets[3], japanese = legacyCharsets[0]
  network(t, [
    { headers: { 'content-type': 'text/html; charset=windows-1251' }, body: htmlBytes('<html><meta charset=utf-16><title>', russian.bytes) },
    { headers: { 'content-type': 'text/html; charset=utf-8' }, body: htmlBytes('<html><meta charset=shift_jis><title>', japanese.bytes) },
    { headers: { 'content-type': 'text/html; charset=utf-16' }, body: htmlBytes('<html><meta charset=windows-1251><title>', russian.bytes) },
  ])
  assert.match((await readPublicHtml(page)).html, /Привет/)
  await rejected(readPublicHtml(page))
  await rejected(readPublicHtml(page))
})

test('illegal and incomplete multibyte sequences remain fatal for legacy HTML', async t => {
  const multibyte = legacyCharsets.filter(charset => charset.bad)
  const cases = multibyte.flatMap(charset => [
    { headers: { 'content-type': `text/html; charset=${charset.mime}` }, body: htmlBytes('<html><title>', charset.bad) },
    { headers: { 'content-type': 'text/html' }, body: Buffer.concat([Buffer.from(`<html><meta charset=${charset.meta}><title>`), Buffer.from([charset.bytes[0]])]) },
    { headers: { 'content-type': `text/html; charset=${charset.mime}` }, body: Buffer.concat([Buffer.from('<html>'), Buffer.from(charset.bad), Buffer.alloc(128 * 1024, 0x61)]) },
  ])
  // Single-byte encodings have no incomplete multibyte sequence; forbidden controls remain rejected.
  cases.push(...[0x00, 0x98].map(byte => ({ headers: { 'content-type': 'text/html; charset=windows-1251' }, body: htmlBytes('<html><title>', [byte]) })))
  const calls = network(t, cases.slice())
  for (const _case of cases) await rejected(readPublicHtml(page))
  assert.ok(calls.http.every(({ res }) => res.destroyed))
})

test('unsupported and deceptive meta declarations do not authorize a legacy decoder', async t => {
  const japanese = legacyCharsets[0]
  const unsupported = ['utf-16', 'utf-16le', 'utf-16be', 'iso-8859-2', 'iso-2022-jp', 'shift_jis+unsupported', 'big5;unsupported', 'windows-1251;utf-8']
  const cases = unsupported.map(label => ({
    headers: { 'content-type': 'text/html' }, body: `<html><meta charset="${label}"><title>ASCII only</title>`,
  }))
  cases.push(...[
    '<html><meta data-charset=shift_jis><title>',
    '<html><meta name=description content="charset=shift_jis"><title>',
    '<html><!-- <meta charset=shift_jis> --><title>',
    '<html><script>let s = "<meta charset=shift_jis>"</script><title>',
    '<html><style>/* <meta charset=shift_jis> */</style><title>',
    '<html><title><meta charset=shift_jis></title><title>',
  ].map(start => ({ headers: { 'content-type': 'text/html' }, body: htmlBytes(start, japanese.bytes) })))
  const calls = network(t, cases.slice())
  for (const _case of cases) await rejected(readPublicHtml(page))
  assert.ok(calls.http.every(({ res }) => res.destroyed))
})

test('hidden meta charset ambiguity fails closed unless HTTP supplies the charset', async t => {
  const hidden = [
    '<html><script>let sample="<meta charset=windows-1251>"</script><title>Café</title>',
    '<html><script>const s="<META content=\'text/html;charset=windows-1251\' http-equiv=content-type>"</script><title>Café</title>',
    '<html><script><meta content="text/html;xcharset=windows-1251" http-equiv=content-type></script><title>Café</title>',
    '<html><script><meta charset=windows-1251 <foo></script><title>Café</title>',
    '<html><script><meta charset="" charset=windows-1251></script><title>Café</title>',
    '<html><script><meta charset="" http-equiv=content-type content=text/html;charset=windows-1251></script><title>Café</title>',
    '<html><script><div x=foo"><meta charset=windows-1251></div></script><title>Café</title>',
    '<html><style>/* <meta charset=windows-1251> */</style><title>Café</title>',
    '<html><title><meta charset=windows-1251></title><title>Café</title>',
    '<html><textarea><meta charset=windows-1251></textarea><title>Café</title>',
    '<html><xmp><meta charset=windows-1251></xmp><title>Café</title>',
    '<html><iframe><meta charset=windows-1251></iframe><title>Café</title>',
    '<html><noembed><meta charset=windows-1251></noembed><title>Café</title>',
    '<html><noframes><meta charset=windows-1251></noframes><title>Café</title>',
    '<html><noscript><meta charset=windows-1251></noscript><title>Café</title>',
    '<html><template><meta charset=windows-1251></template><title>Café</title>',
    '<html><template><template>nested</template><meta charset=windows-1251></template><title>Café</title>',
    '<html><template><script>"</template>"</script><meta charset=windows-1251></template><title>Café</title>',
    '<html><plaintext><meta charset=windows-1251><title>Café</title>',
  ]
  const safe = [
    '<html><script>const text="hello"</script><title>Café</title>',
    '<html><script>const sample="<meta name=description content=hello>"</script><title>Café</title>',
    '<html><script>const sample="<meta data-charset=windows-1251>"</script><title>Café</title>',
    '<html><noscript><meta name=description content=hello></noscript><title>Café</title>',
    '<html><template><template>hello</template></template><meta charset=utf-8><title>Café</title>',
    '<html><template><script>"</template>"</script></template><meta charset=utf-8><title>Café</title>',
    '<html><script>const sample="<meta name=description content=charset=windows-1251>"</script><title>Café</title>',
    '<html><script>const sample="<meta http-equiv=refresh content=charset=windows-1251>"</script><title>Café</title>',
    '<html><script>const sample="<div data-x=\'<meta charset=windows-1251>\'>"</script><title>Café</title>',
    '<html><script><!-- <meta charset=windows-1251> --></script><title>Café</title>',
    '<html><!-- <meta charset=windows-1251> --><title>Café</title>',
    '<html><meta charset=utf-8><script>"<meta charset=windows-1251>"</script><title>Café</title>',
  ]
  const charset = legacyCharsets[0]
  const explicitStart = '<html><script>"<meta charset=utf-16>"</script><title>'
  const replies = [
    ...hidden.map(body => ({ headers: { 'content-type': 'text/html' }, body })),
    ...safe.map(body => ({ headers: { 'content-type': 'text/html' }, body })),
    { headers: { 'content-type': 'text/html; charset=utf-8' }, body: hidden[0] },
    { headers: { 'content-type': 'text/html; charset=shift_jis' }, body: htmlBytes(explicitStart, charset.bytes) },
  ]
  network(t, replies)
  for (const _body of hidden) await rejected(readPublicHtml(page))
  for (const body of safe) assert.equal((await readPublicHtml(page)).html, body)
  assert.equal((await readPublicHtml(page)).html, hidden[0])
  assert.equal((await readPublicHtml(page)).html, `${explicitStart}${charset.text}</title></html>`)
})

test('hidden charset ambiguity is constrained to the extended 4,096-byte cap and stops at 1,024 when declared early', async t => {
  const start = '<html><script>', hidden = '<meta charset=windows-1251>', suffix = '</script><title>Café</title>'
  const at = offset => start + 'x'.repeat(offset - start.length) + hidden + suffix
  const outside = at(4096), partialName = at(4096 - '<meta '.length), partialValue = at(4096 - '<meta charset=windows-1251'.length)
  const quoted = start + 'x'.repeat(4096 - start.length - '<meta charset="windows-1251'.length) + '<meta charset="windows-1251' + suffix
  const earlyDeclared = '<html><meta charset=utf-8><script>' + 'x'.repeat(1024) + hidden + suffix
  network(t, [outside, partialName, earlyDeclared, partialValue, quoted].map(body => ({ headers: { 'content-type': 'text/html' }, body })))
  assert.equal((await readPublicHtml(page)).html, outside)
  assert.equal((await readPublicHtml(page)).html, partialName)
  assert.equal((await readPublicHtml(page)).html, earlyDeclared)
  await rejected(readPublicHtml(page))
  await rejected(readPublicHtml(page))
})

test('script comments crossing a close fail closed only when they cover a following charset', async t => {
  const cross = '<html><script><!--</script><meta charset=windows-1251><title>Café</title>'
  const none = '<html><script><!--</script><meta name=description content=hello><title>Café</title>'
  const ended = '<html><script><!--</script>--><meta charset=utf-8><title>Café</title>'
  const normal = '<html><script>let n=1</script><meta charset=utf-8><title>Café</title>'
  const prefix = '<html><script><!--</script>'
  const beyond = prefix + 'x'.repeat(4096 - prefix.length) + '<meta charset=windows-1251><title>Café</title>'
  const charset = legacyCharsets[0]
  const legacy = htmlBytes('<html><script><!--</script><meta charset=x-sjis><title>', charset.bytes)
  const replies = [
    { body: cross }, { body: none }, { body: ended }, { body: normal }, { body: cross, headers: htmlHeaders }, { body: legacy }, { body: beyond },
  ].map(reply => ({ headers: { 'content-type': 'text/html' }, ...reply }))
  network(t, replies)
  await rejected(readPublicHtml(page))
  assert.equal((await readPublicHtml(page)).html, none)
  assert.equal((await readPublicHtml(page)).html, ended)
  assert.equal((await readPublicHtml(page)).html, normal)
  assert.equal((await readPublicHtml(page)).html, cross)
  await rejected(readPublicHtml(page))
  assert.equal((await readPublicHtml(page)).html, beyond)
})

test('charset declarations after a raw-text element are still detected', async t => {
  const charset = legacyCharsets[0]
  const start = '<html><script>let s = "<meta name=viewport>"</script><meta charset=x-sjis><title>'
  network(t, [{ headers: { 'content-type': 'text/html' }, body: htmlBytes(start, charset.bytes) }])
  assert.equal((await readPublicHtml(page)).html, `${start}${charset.text}</title></html>`)
})

test('script states reject raw-prescan-visible charset and ignore comment-hidden declarations', async t => {
  const fragments = [
    ['<script>let text="<meta charset=windows-1251>"</script>', true],
    ['<script><!-- <meta charset=windows-1251></script>', false, true],
    ['<script><!--><meta charset=windows-1251></script>', false, true],
    ['<script><!---><meta charset=windows-1251></script>', false, true],
    ['<script><!--<script></script><meta charset=windows-1251>--></script>', false],
    ['<SCRIPT><!--<ScRiPt type=x></sCrIpT ><meta charset=windows-1251>--></ScRiPt>', false],
    ['<script><!--<script>--><meta charset=windows-1251></script>', true],
    ['<script>text</script data="<meta charset=windows-1251>">', false],
  ]
  const charset = legacyCharsets[0]
  const cases = fragments.flatMap(([fragment, ambiguous, crossingComment]) => {
    const utf8 = `<html>${fragment}<title>Café</title></html>`
    const start = `<html>${fragment}<meta charset=x-sjis><title>`
    return [
      { body: utf8, expected: ambiguous ? null : utf8 },
      { body: htmlBytes(start, charset.bytes), expected: ambiguous || crossingComment ? null : `${start}${charset.text}</title></html>` },
    ]
  })
  network(t, cases.map(({ body }) => ({ headers: { 'content-type': 'text/html' }, body })))
  for (const { expected } of cases) {
    if (expected === null) await rejected(readPublicHtml(page))
    else assert.equal((await readPublicHtml(page)).html, expected)
  }
})

test('XHTML script CDATA and comments do not expose fake charset declarations', async t => {
  const charset = legacyCharsets[0]
  const fragments = [
    '<script><![CDATA[const x="</script><meta charset=windows-1251>"]]></script>',
    '<script><!-- </script><meta charset=windows-1251> --></script>',
  ]
  const cases = fragments.flatMap(fragment => {
    const utf8 = `<?xml version="1.0"?><html>${fragment}<title>Café</title></html>`
    const start = `<?xml version="1.0"?><html>${fragment}<meta charset="x-sjis"/><title>`
    return [
      { body: utf8, expected: utf8 },
      { body: htmlBytes(start, charset.bytes), expected: `${start}${charset.text}</title></html>` },
    ]
  })
  const unclosed = '<?xml version="1.0"?><html><script><![CDATA[</script><meta charset=windows-1251>Café'
  cases.push({ body: unclosed, expected: unclosed })
  network(t, cases.map(({ body }) => ({ headers: { 'content-type': 'application/xhtml+xml' }, body })))
  for (const { expected } of cases) assert.equal((await readPublicHtml(page)).html, expected)
})

test('incomplete script endings cannot supply a charset or scan past the sniff limit', async t => {
  const charset = legacyCharsets[0]
  const unclosed = '<html><script><!--<script></script><meta charset=windows-1251><title>Café</title>'
  const incompleteTag = '<html><script>text</script data="<meta charset=windows-1251><title>Café</title>'
  const unclosedLegacy = htmlBytes('<html><script><!--<script></script><meta charset=windows-1251><title>', charset.bytes)
  const incompleteLegacy = htmlBytes('<html><script>text</script data="<meta charset=windows-1251><title>', charset.bytes)
  const partial = '<html><script><!--<script></script><meta charset=windows-1251>'
  const beyondLimit = htmlBytes(partial + 'x'.repeat(4096 - partial.length) + '--></script><meta charset=x-sjis><title>', charset.bytes)
  network(t, [unclosed, incompleteTag, unclosedLegacy, incompleteLegacy, beyondLimit]
    .map(body => ({ headers: { 'content-type': 'text/html' }, body })))
  assert.equal((await readPublicHtml(page)).html, unclosed)
  assert.equal((await readPublicHtml(page)).html, incompleteTag)
  for (let i = 0; i < 3; i++) await rejected(readPublicHtml(page))
})

test('capped prefixes preserve complete legacy characters when their final multibyte character is split', async t => {
  const bytes = 128 * 1024, multibyte = legacyCharsets.filter(charset => charset.bad)
  const bodies = multibyte.map(charset => {
    const body = new PassThrough()
    body.write(Buffer.concat([Buffer.from('<html>'), Buffer.alloc(bytes - 7, 0x61), Buffer.from(charset.bytes), Buffer.from('more')]))
    return { charset, body, headers: { 'content-type': `text/html; charset=${charset.mime}` } }
  })
  network(t, bodies.slice())
  for (const { charset, body } of bodies) {
    assert.equal((await readPublicHtml(page)).html, '<html>' + 'a'.repeat(bytes - 7), charset.name)
    assert.ok(body.destroyed)
  }
})

test('legacy charset declarations do not weaken MIME, wire, or control-byte checks', async t => {
  const japanese = legacyCharsets[0], body = htmlBytes('<html><title>', japanese.bytes), wire = Buffer.alloc(64 * 1024)
  const replies = [
    { headers: { 'content-type': 'text/plain; charset=shift_jis' }, body },
    { headers: { 'content-type': ['text/html; charset=shift_jis', 'text/plain'] }, body },
    { headers: { 'content-type': 'text/html; charset=shift_jis', 'content-encoding': 'zstd' }, body },
    { headers: { 'content-type': 'text/html; charset=shift_jis', 'content-disposition': 'attachment' }, body },
    { headers: { 'content-type': 'text/html; charset=shift_jis' }, body: htmlBytes('<html><title>', [0x00]) },
    { headers: { 'content-type': 'text/html; charset=shift_jis' }, body, wire: Array(9).fill(wire) },
  ]
  const n = replies.length, calls = network(t, replies)
  for (let i = 0; i < n; i++) await rejected(readPublicHtml(page))
  assert.equal(calls.http.length, n)
  assert.ok(calls.http.every(({ req }) => req.destroyed))
})

test('a stalled legacy-charset response still shares the total deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const opened = Promise.withResolvers(), body = new PassThrough()
  body.write('<html>')
  const calls = network(t, [{ headers: { 'content-type': 'text/html; charset=shift_jis' }, body, opened: opened.resolve }])
  const done = rejected(readPublicHtml(page))
  await opened.promise
  t.mock.timers.tick(8000)
  await done
  assert.ok(body.destroyed)
  assert.ok(calls.http[0].req.destroyed)
  assert.equal(calls.cancelled, 1)
})

test('a mixed public/private DNS answer prevents a legacy page connection', async t => {
  const charset = legacyCharsets[0], body = htmlBytes('<html><title>', charset.bytes)
  const calls = network(t, [{ headers: { 'content-type': `text/html; charset=${charset.mime}` }, body }],
    (_host, family) => family === 4 ? [ipv4, '10.0.0.1'] : [])
  await rejected(readPublicHtml(page))
  assert.deepEqual(calls.http, [])
})

test('unknown/missing types, binary content, unsupported charset/coding, duplicate headers, attachments and non-200s are refused', async t => {
  const replies = [ {}, { 'content-type': 'application/octet-stream' }, { 'content-type': 'text/plain' },
    { 'content-type': 'application/json' }, { 'content-type': 'image/svg+xml' },
    { 'content-type': ['text/html', 'text/plain'] }, { 'content-type': 'text/html; charset=utf-16' },
    { ...htmlHeaders, 'content-encoding': 'zstd' }, { ...htmlHeaders, 'content-encoding': 'gzip, br' },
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

test('the deadline cancels DNS promptly but retains the operation until DNS actually settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slow = Promise.withResolvers(), calls = network(t, [], (_host, family) => family === 4 ? slow.promise : [])
  let settled = false
  const done = rejected(readPublicHtml(page)).then(() => { settled = true })
  t.mock.timers.tick(8000)
  await new Promise(setImmediate)
  assert.equal(calls.cancelled, 1)
  assert.equal(settled, false)
  slow.resolve([ipv4]); await done
  assert.deepEqual(calls.http, [])
})

test('a failed DNS family cancels and waits for its pending sibling without unhandled rejections', async t => {
  const slow = Promise.withResolvers(), unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const calls = network(t, [], (_host, family) => {
    if (family === 4) throw Error('private DNS error')
    return slow.promise
  })
  let settled = false
  const operation = readPublicHtml(page)
  operation.then(() => { settled = true }, () => { settled = true })
  await new Promise(setImmediate)
  assert.equal(calls.cancelled, 1)
  assert.equal(settled, false)
  assert.deepEqual(calls.http, [])
  slow.reject(Error('late private DNS error'))
  await rejected(operation)
  await new Promise(setImmediate)
  assert.deepEqual(unhandled, [])
})

test('success and deadline wait for the underlying socket close, not just request close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const successGate = Promise.withResolvers(), deadlineGate = Promise.withResolvers()
  const calls = network(t, [{ socketCloseGate: successGate }, { socketCloseGate: deadlineGate }])
  let firstSettled = false
  const first = readPublicHtml(page)
  first.then(() => { firstSettled = true }, () => { firstSettled = true })
  await new Promise(setImmediate)
  assert.equal(calls.http[0].req.closed, true)
  assert.equal(calls.http[0].socket.destroyed, true)
  assert.equal(calls.http[0].socket.closed, undefined)
  assert.equal(firstSettled, false)
  successGate.resolve()
  assert.match((await first).html, /ok/)

  let secondSettled = false
  const second = readPublicHtml(page)
  second.then(() => { secondSettled = true }, () => { secondSettled = true })
  await new Promise(setImmediate)
  assert.equal(calls.http[1].req.closed, true)
  assert.equal(secondSettled, false)
  t.mock.timers.tick(8000)
  await new Promise(setImmediate)
  assert.equal(secondSettled, false)
  deadlineGate.resolve()
  await rejected(second)
})

test('a refused response waits for delayed response destruction after its socket closes', async t => {
  const gate = Promise.withResolvers(), destroying = Promise.withResolvers()
  const body = new Readable({
    read() {},
    destroy(error, callback) { destroying.resolve(); gate.promise.then(() => callback(error), callback) },
  })
  const calls = network(t, [{ status: 404, body }])
  let settled = false
  const operation = readPublicHtml(page)
  operation.then(() => { settled = true }, () => { settled = true })
  await destroying.promise
  await new Promise(setImmediate)
  assert.equal(calls.http[0].req.closed, true)
  assert.equal(calls.http[0].socket.closed, true)
  assert.equal(body.destroyed, true)
  assert.equal(settled, false)
  gate.resolve()
  await rejected(operation)
})

test('caller abort during socket teardown cannot release the slot or return success', async t => {
  const gate = Promise.withResolvers(), control = new AbortController()
  const calls = network(t, [{ socketCloseGate: gate }])
  let settled = false
  const operation = readPublicHtml(page, { signal: control.signal })
  operation.then(() => { settled = true }, () => { settled = true })
  await new Promise(setImmediate)
  assert.equal(calls.http[0].req.closed, true)
  assert.equal(settled, false)
  control.abort()
  await new Promise(setImmediate)
  assert.equal(settled, false)
  gate.resolve()
  await rejected(operation)
})

test('a response arriving after cancellation is destroyed without reading its body', async t => {
  const gate = Promise.withResolvers(), control = new AbortController()
  let reads = 0, settled = false
  const body = new Readable({ read() { reads++; this.push('<html>late</html>'); this.push(null) } })
  const calls = network(t, [{ body, responseGate: gate, ignoreAbort: true }])
  const operation = readPublicHtml(page, { signal: control.signal })
  operation.then(() => { settled = true }, () => { settled = true })
  await new Promise(setImmediate)
  assert.equal(calls.http.length, 1)
  control.abort()
  await new Promise(setImmediate)
  assert.equal(calls.cancelled, 1)
  assert.equal(settled, false)
  gate.resolve()
  await rejected(operation)
  assert.equal(reads, 0)
  assert.ok(body.destroyed && calls.http[0].req.destroyed && calls.http[0].socket.closed)
})

test('slow DNS and a stalled response share one deadline, including across a redirect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slow = Promise.withResolvers(), opened = Promise.withResolvers(), body = new PassThrough()
  const calls = network(t, [{ status: 302, headers: { location: page } }, { body, opened: opened.resolve }],
    (host, family) => family === 6 ? [] : host === 'other.org.' ? slow.promise : [ipv4])
  const done = rejected(readPublicHtml('https://other.org/'))
  t.mock.timers.tick(4000); slow.resolve([ipv4]); await opened.promise
  t.mock.timers.tick(4000); await done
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
    assert.equal(options.headers['User-Agent'], undefined)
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
  assert.deepEqual(target.headers, { Host: 'news.example.com', Accept: 'text/html, application/xhtml+xml', 'Accept-Encoding': acceptEncoding, 'User-Agent': userAgent })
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

test('caller cancellation stops pending DNS before a connection and waits for its termination', async t => {
  const slow = Promise.withResolvers(), control = new AbortController()
  const calls = network(t, [], (_host, family) => family === 4 ? slow.promise : [])
  let settled = false
  const done = rejected(readPublicJson(page, { signal: control.signal })).then(() => { settled = true })
  control.abort()
  await new Promise(setImmediate)
  assert.equal(calls.cancelled, 1)
  assert.equal(settled, false)
  slow.resolve([ipv4]); await done
  assert.equal(calls.http.length, 0)
})

test('a failed DoH branch aborts its sibling and waits for delayed stream termination', async t => {
  const opened4 = Promise.withResolvers(), opened6 = Promise.withResolvers(), destroying = Promise.withResolvers(), gate = Promise.withResolvers()
  const first = new PassThrough()
  const second = new Readable({
    read() {},
    destroy(error, callback) { destroying.resolve(); gate.promise.then(() => callback(error), callback) },
  })
  const calls = network(t, [
    { body: first, headers: { 'content-type': 'application/dns-json' }, opened: opened4.resolve },
    { body: second, headers: { 'content-type': 'application/dns-json' }, opened: opened6.resolve },
  ], fakeAnswers)
  let settled = false
  const operation = readPublicHtml(page, { publicDnsFallback: true })
  operation.then(() => { settled = true }, () => { settled = true })
  await Promise.all([opened4.promise, opened6.promise])
  first.end('{')
  await destroying.promise
  await new Promise(setImmediate)
  assert.equal(calls.cancelled, 1)
  assert.equal(settled, false)
  assert.equal(calls.http.length, 2)
  assert.ok(calls.http.every(({ req }) => req.destroyed))
  gate.resolve()
  await rejected(operation)
  await new Promise(setImmediate)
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
  t.mock.timers.tick(8000)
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
    { headers: { 'content-type': 'application/json', 'content-encoding': 'zstd' }, body: '{"name":"bad"}' },
    { headers: { 'content-type': 'application/json' }, body: '{"x":"' + 'x'.repeat(128 * 1024) + '"}' },
    { headers: { 'content-type': 'application/json' }, body: '{' },
    { headers: { 'content-type': 'application/json' }, body: Buffer.from([0xff]) },
  ])
  assert.deepEqual(await readPublicJson(page), { name: 'ok' })
  assert.deepEqual(calls.http[0].options.headers, { Host: 'news.example.com', Accept: 'application/json', 'Accept-Encoding': acceptEncoding, 'User-Agent': userAgent })
  for (let i = 0; i < 6; i++) await rejected(readPublicJson(page))
  await rejected(readPublicJson('http://news.example.com/'))
  assert.equal(calls.http.length, 7)
})

test('streaming gzip, deflate and brotli HTML and JSON decode safely within prefix and zip-bomb bounds', async t => {
  const jandanHtml = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>大吐槽 - 煎蛋</title></head><body>ok</body></html>'
  const hugeRaw = Buffer.concat([Buffer.from('<html><title>Big</title>'), Buffer.alloc(160 * 1024, 0x61)])
  const bombJson = zlib.gzipSync(Buffer.from('{"x":"' + 'a'.repeat(200 * 1024) + '"}'))
  const replies = [
    { headers: { ...htmlHeaders, 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.from(jandanHtml)) },
    { headers: { ...htmlHeaders, 'content-encoding': 'deflate' }, body: zlib.deflateSync(Buffer.from('<html><title>Deflate</title></html>')) },
    { headers: { ...htmlHeaders, 'content-encoding': 'br' }, body: zlib.brotliCompressSync(Buffer.from('<html><title>Brotli</title></html>')) },
    { headers: { ...htmlHeaders, 'content-encoding': 'gzip' }, body: zlib.gzipSync(hugeRaw) },
    { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: zlib.gzipSync(Buffer.from('{"ok":true}')) },
    { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, body: bombJson },
    { headers: { ...htmlHeaders, 'content-encoding': 'br' }, body: Buffer.from('not-valid-brotli') },
  ]
  const calls = network(t, replies)
  assert.equal((await readPublicHtml('https://jandan.net/tucao')).html, jandanHtml)
  assert.match((await readPublicHtml(page)).html, /Deflate/)
  assert.match((await readPublicHtml(page)).html, /Brotli/)
  const capped = await readPublicHtml(page)
  assert.equal(Buffer.byteLength(capped.html, 'utf8'), 128 * 1024)
  assert.deepEqual(await readPublicJson(page), { ok: true })
  await rejected(readPublicJson(page))
  await rejected(readPublicHtml(page))
  assert.ok(calls.http.every(({ res }) => res.destroyed))
})

test('multi-IP fallback retries the next validated public IP when the first connect fails', async t => {
  const backupIp = '93.184.216.35'
  const calls = network(t, (options) => {
    if (options.hostname === ipv4) return { error: Error('connect ETIMEDOUT') }
    return { body: '<html><title>Recovered on second IP</title></html>' }
  }, (_host, family) => family === 4 ? [ipv4, backupIp] : [])
  const result = await readPublicHtml(page)
  assert.match(result.html, /Recovered on second IP/)
  assert.deepEqual(calls.http.map(c => c.options.hostname), [ipv4, backupIp])
})

const aliDohAnswer = (family, answers = [], ttl = 60) => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ Status: 0, Answer: answers.map(data => ({ type: family === 4 ? 1 : 28, TTL: ttl, data })) }),
})

test('auto mode races AliDNS and Cloudflare on HTTPS, aborts loser, recovers from poisoned AliDNS, and uses Cloudflare-only on HTTP', async t => {
  const aliIp = '61.156.216.41', cfIp = '103.137.168.58'
  const cfGate = Promise.withResolvers()
  const calls1 = network(t, options => {
    if (options.hostname === '223.5.5.5') {
      assert.equal(options.servername, 'dns.alidns.com')
      return aliDohAnswer(options.path.includes('type=A&') || options.path.endsWith('type=A') ? 4 : 6,
        options.path.endsWith('type=A') ? [aliIp] : [])
    }
    if (options.hostname === '1.1.1.1') {
      return { responseGate: cfGate, ...dohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [cfIp] : []) }
    }
    if (options.hostname === aliIp) return { body: '<html><title>Fast domestic CDN</title></html>' }
    return { error: Error('unexpected ip') }
  }, fakeAnswers)
  const fast = await readPublicHtml('https://jandan.net/tucao', { publicDnsFallback: 'auto' })
  assert.match(fast.html, /Fast domestic CDN/)
  assert.ok(calls1.http.filter(c => c.options.hostname === '1.1.1.1').every(c => c.req.destroyed))
  cfGate.resolve()

  // Poisoned/unreachable AliDNS IP fails TLS while Cloudflare completes cleanly.
  const calls2 = network(t, options => {
    if (options.hostname === '223.5.5.5') {
      return aliDohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [aliIp] : [])
    }
    if (options.hostname === '1.1.1.1') {
      return dohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [cfIp] : [])
    }
    if (options.hostname === aliIp) return { error: Error('ERR_TLS_CERT_ALTNAME_INVALID') }
    if (options.hostname === cfIp) return { body: '<html><title>Cloudflare rescued</title></html>' }
    return { error: Error('unexpected') }
  }, fakeAnswers)
  const rescued = await readPublicHtml(page, { publicDnsFallback: 'auto' })
  assert.match(rescued.html, /Cloudflare rescued/)
  assert.ok(calls2.http.some(c => c.options.hostname === aliIp))
  assert.ok(calls2.http.some(c => c.options.hostname === cfIp))

  // Plain HTTP in auto mode NEVER contacts AliDNS (no TLS to catch poisoned IPs).
  const calls3 = network(t, options => {
    if (options.hostname === '1.1.1.1') return dohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [cfIp] : [])
    if (options.hostname === cfIp) return { body: '<html><title>Plain HTTP via CF</title></html>' }
    return { error: Error('should not contact ' + options.hostname) }
  }, fakeAnswers)
  const plain = await readPublicHtml('http://example.com/plain', { publicDnsFallback: 'auto' })
  assert.match(plain.html, /Plain HTTP via CF/)
  assert.equal(calls3.http.some(c => c.options.hostname === '223.5.5.5'), false)
})

test('auto mode rejects private AliDNS answers and deduplicates shared IPs', async t => {
  const sharedIp = '180.76.198.225', extraIp = '180.76.198.77'
  const holdAliTarget = Promise.withResolvers()
  const calls = network(t, options => {
    if (options.hostname === '223.5.5.5') {
      return aliDohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? ['127.0.0.1'] : [])
    }
    if (options.hostname === '1.1.1.1') {
      return dohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [sharedIp, extraIp] : [])
    }
    if (options.hostname === sharedIp) return { responseGate: holdAliTarget, body: '<html><title>Dedup OK</title></html>' }
    return { error: Error('unexpected') }
  }, fakeAnswers)
  holdAliTarget.resolve()
  assert.match((await readPublicHtml(page, { publicDnsFallback: 'auto' })).html, /Dedup OK/)
  assert.equal(calls.http.filter(c => c.options.hostname === sharedIp).length, 1)
})

test('auto mode caller cancellation waits for both DoH branches sockets to close', async t => {
  const gate1 = Promise.withResolvers(), gate2 = Promise.withResolvers(), control = new AbortController()
  let settled = false
  network(t, options => {
    if (options.hostname === '223.5.5.5') return { socketCloseGate: gate1 }
    if (options.hostname === '1.1.1.1') return { socketCloseGate: gate2 }
    return { error: Error('unexpected') }
  }, fakeAnswers)
  const op = readPublicHtml(page, { publicDnsFallback: 'auto', signal: control.signal })
  op.then(() => { settled = true }, () => { settled = true })
  await new Promise(setImmediate)
  control.abort()
  await new Promise(setImmediate)
  assert.equal(settled, false)
  gate1.resolve()
  await new Promise(setImmediate)
  assert.equal(settled, false)
  gate2.resolve()
  await rejected(op)
})

test('createDnsCache uses HTTP/2 DoH, caches initial hop by TTL, bypasses redirects, and falls back on H2 transport error', async t => {
  let now = 1_000_000, h2Connects = 0, h2Queries = 0, h2Closed = 0, tlsDialed = []
  t.mock.method(Date, 'now', () => now)
  t.mock.method(tls, 'connect', opts => {
    tlsDialed.push(opts)
    const socket = new EventEmitter()
    socket.alpnProtocol = 'http/1.1'
    socket.readable = true
    socket.writable = true
    socket.destroyed = false
    socket.destroy = () => {
      if (!socket.destroyed) {
        socket.destroyed = true
        socket.closed = true
        socket.emit('close')
      }
    }
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })
  t.mock.method(http2, 'connect', (authority) => {
    const connectId = ++h2Connects
    const session = new EventEmitter()
    session.closed = false
    session.destroyed = false
    session.ref = () => session
    session.unref = () => session
    session.setTimeout = () => session
    session.close = () => { if (!session.closed) { session.closed = true; h2Closed++; session.emit('close') } }
    session.destroy = () => { session.destroyed = true; session.close() }
    session.request = (headers) => {
      h2Queries++
      const stream = new EventEmitter()
      stream.closed = false
      stream.end = () => {}
      stream.close = () => { if (!stream.closed) { stream.closed = true; stream.emit('close') } }
      stream.destroy = () => stream.close()
      queueMicrotask(() => {
        if (connectId === 1) {
          stream.emit('error', Error('mock h2 transport failure'))
          stream.close()
          return
        }
        const isA = headers[':path'].endsWith('type=A')
        const body = JSON.stringify({
          Status: 0,
          Answer: isA ? [{ type: 1, TTL: 20, data: ipv4 }] : [],
        })
        stream.emit('response', {
          ':status': 200,
          'content-type': authority.includes('alidns') ? 'application/json' : 'application/dns-json',
        })
        stream.emit('data', Buffer.from(body))
        stream.emit('end')
        stream.closed = true
        stream.emit('close')
      })
      return stream
    }
    return session
  })

  const calls = network(t, options => {
    if (options.hostname === '1.1.1.1') return dohAnswer(options.path.endsWith('type=A') ? 4 : 6, options.path.endsWith('type=A') ? [ipv4] : [])
    if (options.hostname === ipv4 && options.path === '/redirect') return { status: 302, headers: { location: 'https://other.example.org/final' } }
    return { body: '<html><title>H2 Cached</title></html>' }
  }, fakeAnswers)

  const dnsCache = createDnsCache()
  assert.ok(Object.isFrozen(dnsCache))
  // First call: H2 mock #1 errors pre-headers, cleanly falling back to https.get!
  assert.match((await readPublicHtml(page, { publicDnsFallback: true, dnsCache })).html, /H2 Cached/)
  assert.equal(calls.http.some(c => c.options.hostname === '1.1.1.1'), true)
  assert.equal(tlsDialed.at(-1).servername, 'news.example.com')
  assert.deepEqual(tlsDialed.at(-1).ALPNProtocols, ['h2', 'http/1.1'])

  // Second call on a different path of same host: H2 mock #2 succeeds and populates dnsCache (TTL 20s).
  assert.match((await readPublicHtml('https://news.example.com/other', { publicDnsFallback: true, dnsCache })).html, /H2 Cached/)
  const queriesAfterFill = h2Queries
  assert.ok(queriesAfterFill >= 2)

  // Third call within 20s TTL hits dnsCache: 0 new DoH queries!
  now += 10_000
  assert.match((await readPublicHtml('https://news.example.com/third', { publicDnsFallback: true, dnsCache })).html, /H2 Cached/)
  assert.equal(h2Queries, queriesAfterFill)

  // Redirect hop MUST bypass dnsCache and resolve fresh.
  assert.match((await readPublicHtml('https://news.example.com/redirect', { publicDnsFallback: true, dnsCache })).html, /H2 Cached/)
  assert.equal(h2Queries, queriesAfterFill + 2)

  // Expired TTL refreshes DNS.
  now += 25_000
  assert.match((await readPublicHtml('https://news.example.com/expired', { publicDnsFallback: true, dnsCache })).html, /H2 Cached/)
  assert.equal(h2Queries, queriesAfterFill + 4)

  dnsCache.clear()
  assert.ok(h2Closed >= 1)

  // Forged cache token must be rejected without network calls.
  await rejected(readPublicHtml(page, { publicDnsFallback: true, dnsCache: { clear() {} } }))
})

test('target HTTPS ALPN pools H2 sessions, recovers from stale pooled H2, and reuses TLS socket on H1 fallback', async t => {
  let tlsConnects = 0, targetH2Connects = 0, targetH2Streams = 0, targetH2Closed = 0, nextAlpn = 'h2', failNextPooledStream = false
  let dohDestroys = 0, lastSocketRef = true
  t.mock.method(dns.Resolver.prototype, 'resolve4', async () => ['198.18.1.2'])
  t.mock.method(dns.Resolver.prototype, 'resolve6', async () => [])

  t.mock.method(tls, 'connect', opts => {
    tlsConnects++
    const socket = new EventEmitter()
    socket.alpnProtocol = nextAlpn
    socket.readable = true
    socket.writable = true
    socket.destroyed = false
    socket.closed = false
    socket.ref = () => { lastSocketRef = true; return socket }
    socket.unref = () => { lastSocketRef = false; return socket }
    socket.destroy = () => {
      if (!socket.destroyed) {
        socket.destroyed = true
        socket.closed = true
        socket.emit('close')
      }
    }
    queueMicrotask(() => socket.emit('secureConnect'))
    return socket
  })

  t.mock.method(http2, 'connect', authority => {
    const isDoh = authority.includes('alidns') || authority.includes('cloudflare')
    const session = new EventEmitter()
    session.closed = false
    session.destroyed = false
    let sessionRef = true
    session.ref = () => { sessionRef = true; return session }
    session.unref = () => { sessionRef = false; return session }
    session.setTimeout = () => session
    if (!isDoh) targetH2Connects++
    session.close = () => {
      if (!session.closed) {
        session.closed = true
        if (!isDoh) targetH2Closed++
        session.emit('close')
      }
    }
    session.destroy = () => { session.destroyed = true; session.close() }
    if (!isDoh) queueMicrotask(() => session.emit('connect'))
    session.request = headers => {
      if (isDoh) {
        const stream = new EventEmitter()
        stream.closed = false
        stream.end = () => {}
        stream.close = () => { if (!stream.closed) { stream.closed = true; stream.emit('close') } }
        stream.destroy = () => { dohDestroys++; stream.close() }
        // In auto mode, AliDNS wins immediately while Cloudflare is aborted in-flight via destroy().
        if (authority.includes('cloudflare')) return stream
        queueMicrotask(() => {
          const isA = headers[':path'].endsWith('type=A')
          stream.emit('response', { ':status': 200, 'content-type': 'application/json' })
          stream.emit('data', Buffer.from(JSON.stringify({ Status: 0, Answer: isA ? [{ type: 1, TTL: 60, data: ipv4 }] : [] })))
          stream.emit('end')
          stream.close()
        })
        return stream
      }
      targetH2Streams++
      assert.equal(headers.accept, 'text/html, application/xhtml+xml')
      const stream = new PassThrough()
      stream.end = () => stream
      queueMicrotask(() => {
        if (failNextPooledStream) {
          failNextPooledStream = false
          stream.emit('error', Error('stale peer closed'))
          stream.destroy()
          return
        }
        const gzipped = zlib.gzipSync(Buffer.from(`<html><head><title>H2:${headers[':path']}</title></head><body>ok</body></html>`))
        stream.emit('response', { ':status': 200, 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' })
        stream.push(gzipped)
        stream.push(null)
      })
      return stream
    }
    return session
  })

  let reusedCreateConnection = null, h1Options = null
  t.mock.method(https, 'get', (options, cb) => {
    h1Options = options
    reusedCreateConnection = options.createConnection?.() ?? null
    const req = new EventEmitter()
    req.destroyed = false
    req.closed = false
    req.destroy = () => { if (!req.closed) { req.closed = true; req.emit('close') } }
    queueMicrotask(() => {
      if (reusedCreateConnection) req.emit('socket', reusedCreateConnection)
      const res = new PassThrough()
      res.statusCode = 200
      res.headersDistinct = { 'content-type': ['text/html; charset=utf-8'] }
      res.once('close', () => req.destroy())
      cb(res)
      res.end('<html><head><title>H1 Reused Socket</title></head></html>')
    })
    return req
  })

  const dnsCache = createDnsCache()
  // 1) Auto HTTPS races AliDNS + Cloudflare (cancels Cloudflare via destroy()), opens 1 ALPN H2 session.
  const first = await readPublicHtml('https://h2.example.org/one', { publicDnsFallback: 'auto', dnsCache })
  assert.match(first.html, /H2:\/one/)
  assert.equal(tlsConnects, 1)
  assert.equal(targetH2Connects, 1)
  assert.ok(dohDestroys >= 2)
  assert.equal(lastSocketRef, false)

  // 2) Second request to another path on same host/IP reuses pooled H2 session -> 0 new TLS handshakes!
  const second = await readPublicHtml('https://h2.example.org/two', { publicDnsFallback: 'auto', dnsCache })
  assert.match(second.html, /H2:\/two/)
  assert.equal(tlsConnects, 1)
  assert.equal(targetH2Connects, 1)
  assert.equal(targetH2Streams, 2)

  // 3) Stale pooled H2 fails pre-headers -> evicts session and transparently opens 1 fresh ALPN TLS connection.
  failNextPooledStream = true
  const third = await readPublicHtml('https://h2.example.org/three', { publicDnsFallback: 'auto', dnsCache })
  assert.match(third.html, /H2:\/three/)
  assert.equal(tlsConnects, 2)
  assert.equal(targetH2Connects, 2)

  // 4) dnsCache.clear() closes pooled target H2 sessions.
  dnsCache.clear()
  assert.ok(targetH2Closed >= 1)

  // 5) ALPN http/1.1 hands off the already-connected TLS socket to openPage without dialing twice.
  nextAlpn = 'http/1.1'
  const h1Res = await readPublicHtml('https://h1.example.org/page', { publicDnsFallback: 'auto', dnsCache })
  assert.match(h1Res.html, /H1 Reused Socket/)
  assert.equal(h1Options.agent, undefined)
  assert.equal(h1Options.headers.Connection, 'close')
  assert.ok(reusedCreateConnection)
  assert.equal(reusedCreateConnection.alpnProtocol, 'http/1.1')
  assert.equal(reusedCreateConnection.destroyed, true)
})

test('stopAfterHead cuts off large streaming HTML once 32 KiB+ and </head> arrive while preserving WeChat body extraction', async t => {
  t.mock.method(dns.Resolver.prototype, 'resolve4', async () => [ipv4])
  t.mock.method(dns.Resolver.prototype, 'resolve6', async () => [])

  let lastRes
  t.mock.method(https, 'get', (options, cb) => {
    const req = new EventEmitter()
    req.closed = false
    req.destroy = () => {
      if (!req.closed) {
        req.closed = true
        req.emit('close')
      }
    }
    const res = new PassThrough()
    res.statusCode = 200
    res.headersDistinct = { 'content-type': ['text/html; charset=utf-8'] }
    res.once('close', () => req.destroy())
    lastRes = res
    queueMicrotask(() => {
      cb(res)
      if (options.path === '/split') {
        const head = '<!doctype html><html><head><title>Split Head</title></head><body>'
        // Chunk 1 (~8 KiB) has </head> below the 32 KiB minimum; Chunk 2 pushes past 32 KiB.
        res.write(Buffer.from(head + 'x'.repeat(8 * 1024 - head.length), 'utf8'))
        setTimeout(() => {
          if (!res.destroyed) res.write(Buffer.from('y'.repeat(28 * 1024), 'utf8'))
        }, 5)
        setTimeout(() => {
          if (!res.destroyed) res.end('<h2 id="activity-name">Split Late Body</h2></body></html>')
        }, 60)
        return
      }
      const head = '<!doctype html><html><head><title>Head Cutoff</title></head><body>'
      // Pad with ASCII to reach ~36 KiB and end mid-way through a 3-byte UTF-8 character ("中" = E4 B8 AD).
      const pad = Buffer.from(head + 'a'.repeat(36 * 1024 - head.length), 'utf8')
      const splitChar = Buffer.from([0xE4, 0xB8])
      res.write(Buffer.concat([pad, splitChar]))
      // Deliberately keep res open without sending chunk 2 yet (unless !stopAfterHead asks for it).
      setTimeout(() => {
        if (!res.destroyed) {
          res.write(Buffer.from([0xAD]))
          res.end('<h2 id="activity-name">Body Heading</h2></body></html>')
        }
      }, 40)
    })
    return req
  })

  // With stopAfterHead: true, readPublicHtml resolves right after chunk 1 without waiting 40ms or failing on split UTF-8.
  const fast = await readPublicHtml('https://fast.example.org/post', { stopAfterHead: true })
  assert.match(fast.html, /Head Cutoff/)
  assert.equal(fast.html.includes('Body Heading'), false)
  assert.equal(lastRes.destroyed, true)

  // When </head> arrives in chunk 1 (< 32 KiB) and 32 KiB is crossed in chunk 2, stopAfterHead cuts off before chunk 3.
  const split = await readPublicHtml('https://fast.example.org/split', { stopAfterHead: true })
  assert.match(split.html, /Split Head/)
  assert.equal(split.html.includes('Split Late Body'), false)
  assert.equal(lastRes.destroyed, true)

  // With stopAfterHead: false (WeChat mode), readPublicHtml waits for the full <=128 KiB body.
  const full = await readPublicHtml('https://fast.example.org/wechat', { stopAfterHead: false })
  assert.match(full.html, /Body Heading/)
})

test('per-IP 2.0s timeout recovers from a blackholed first IP without aborting body streaming after headers arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const blackholeIp = ipv4, healthyIp = '93.184.216.35'
  const hangGate = Promise.withResolvers()
  const slowBody = new PassThrough()
  let phase = 0
  const calls = network(t, options => {
    if (phase === 0) {
      if (options.hostname === blackholeIp) return { responseGate: hangGate }
      return { body: '<html><title>Second IP Wins</title></html>' }
    }
    return { body: slowBody, headers: htmlHeaders }
  }, (_host, family) => family === 4 ? [blackholeIp, healthyIp] : [])

  const op1 = readPublicHtml(page)
  await new Promise(setImmediate)
  assert.equal(calls.http.length, 1)
  assert.equal(calls.http[0].options.hostname, blackholeIp)
  t.mock.timers.tick(2000)
  await new Promise(setImmediate)
  assert.equal(calls.http[0].req.destroyed, true)
  const res1 = await op1
  assert.match(res1.html, /Second IP Wins/)
  assert.deepEqual(calls.http.map(c => c.options.hostname), [blackholeIp, healthyIp])
  hangGate.resolve()

  phase = 1
  const op2 = readPublicHtml(page)
  await new Promise(setImmediate)
  slowBody.write('<html><head><title>')
  t.mock.timers.tick(3500)
  await new Promise(setImmediate)
  assert.equal(calls.http[2].req.destroyed, undefined)
  slowBody.end('Streamed Past 2.0s</title></head></html>')
  const res2 = await op2
  assert.match(res2.html, /Streamed Past 2\.0s/)
})

test('htmlPrefix expands meta charset sniff to 4096 bytes for legacy GBK/GB2312 pages and readPublicJson accepts charset=utf8', async t => {
  const padding = `<meta name="description" content="${'a'.repeat(1600)}">`
  const gbkPrefix = Buffer.from(`<html><head>${padding}<meta charset="gbk"><title>`)
  const gb2312Prefix = Buffer.from(`<html><head>${padding}<meta http-equiv="Content-Type" content="text/html; charset=gb2312"><title>`)
  const gbkTitle = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]) // "测试" in GBK
  const tooLatePrefix = Buffer.from(`<html><head><meta name="description" content="${'a'.repeat(4100)}"><meta charset="gbk"><title>`)

  network(t, [
    { headers: { 'content-type': 'text/html' }, body: Buffer.concat([gbkPrefix, gbkTitle, Buffer.from('</title></head></html>')]) },
    { headers: { 'content-type': 'text/html' }, body: Buffer.concat([gb2312Prefix, gbkTitle, Buffer.from('</title></head></html>')]) },
    { headers: { 'content-type': 'text/html' }, body: Buffer.concat([tooLatePrefix, gbkTitle, Buffer.from('</title></head></html>')]) },
    { headers: { 'content-type': 'application/json; charset=utf8' }, body: '{"ok":true,"n":1}' },
    { headers: { 'content-type': 'application/json; charset=UTF8' }, body: '{"ok":true,"n":2}' },
  ])

  assert.match((await readPublicHtml(page)).html, /测试/)
  assert.match((await readPublicHtml(page)).html, /测试/)
  await rejected(readPublicHtml(page))
  assert.deepEqual(await readPublicJson(page), { ok: true, n: 1 })
  assert.deepEqual(await readPublicJson(page), { ok: true, n: 2 })
})

import { resolvePublicRedirect } from '../public-fetch.js'

test('resolvePublicRedirect resolves exactly one validated HTTPS redirect without reading response body', async t => {
  const shortUrl = 'https://b23.tv/DemoCode'
  const calls = network(t, [
    { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1N7DCBtEkh?p=1' }, body: 'body should not matter' },
    { status: 302, headers: { location: 'http://www.bilibili.com/video/BV1N7DCBtEkh' } },
    { status: 302, headers: { location: 'https://127.0.0.1/video/BV1N7DCBtEkh' } },
    { status: 200, body: '<html><title>Not a redirect</title></html>' },
  ])
  const location = await resolvePublicRedirect(shortUrl, {
    allowUrl: u => u.href === shortUrl,
    allowRedirectUrl: u => u.hostname === 'www.bilibili.com',
  })
  assert.equal(location, 'https://www.bilibili.com/video/BV1N7DCBtEkh?p=1')
  assert.equal(calls.http.length, 1)
  assert.equal(calls.http[0].res.destroyed, true)

  for (let i = 0; i < 3; i++) {
    await rejected(resolvePublicRedirect(shortUrl, {
      allowUrl: u => u.href === shortUrl,
      allowRedirectUrl: u => u.hostname === 'www.bilibili.com',
    }))
  }
  await rejected(resolvePublicRedirect('http://b23.tv/DemoCode', { allowUrl: () => true }))
})

test('stopAfterHead cuts off immediately on <4 KiB </head> with title evidence, while script "</head>" waits for body', async t => {
  t.mock.method(dns.Resolver.prototype, 'resolve4', async () => [ipv4])
  t.mock.method(dns.Resolver.prototype, 'resolve6', async () => [])

  let lastRes
  t.mock.method(https, 'get', (options, cb) => {
    const req = new EventEmitter()
    req.closed = false
    req.destroy = () => { if (!req.closed) { req.closed = true; req.emit('close') } }
    const res = new PassThrough()
    res.statusCode = 200
    res.headersDistinct = { 'content-type': ['text/html; charset=utf-8'] }
    res.once('close', () => req.destroy())
    lastRes = res
    queueMicrotask(() => {
      cb(res)
      if (options.path === '/tiny-head') {
        res.write('<!doctype html><html><head><title>Instant Head Title</title></head>')
        setTimeout(() => {
          if (!res.destroyed) res.end('<body>delayed 50ms body</body></html>')
        }, 50)
        return
      }
      // Literal "</head>" inside <script> before title evidence -> wait until real </title></head>.
      res.write('<!doctype html><html><script>const x="</head>";</script>')
      setTimeout(() => {
        if (!res.destroyed) res.end('<head><title>Real Deferred Title</title></head><body>ok</body></html>')
      }, 10)
    })
    return req
  })

  const tiny = await readPublicHtml('https://fast-head.example.org/tiny-head', { stopAfterHead: true })
  assert.match(tiny.html, /Instant Head Title/)
  assert.equal(tiny.html.includes('delayed 50ms body'), false)
  assert.equal(lastRes.destroyed, true)

  const scriptFake = await readPublicHtml('https://fast-head.example.org/script-head', { stopAfterHead: true })
  assert.match(scriptFake.html, /Real Deferred Title/)
})

test('Happy Eyeballs interleaves [v4[0], v6[0]] and races second IP after 250ms without 2s stall', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const v4a = ipv4, v4b = '93.184.216.35', v6a = ipv6
  const hangGate = Promise.withResolvers()
  const calls = network(t, options => {
    if (options.hostname === v4a) return { responseGate: hangGate }
    if (options.hostname === v6a) return { body: '<html><title>Happy Eyeballs v6 Wins</title></html>' }
    return { error: Error('should not dial v4b before v6a') }
  }, (_host, family) => family === 4 ? [v4a, v4b] : [v6a])

  const op = readPublicHtml(page)
  await new Promise(setImmediate)
  assert.deepEqual(calls.http.map(c => c.options.hostname), [v4a])

  t.mock.timers.tick(250)
  await new Promise(setImmediate)
  const res = await op
  assert.match(res.html, /Happy Eyeballs v6 Wins/)
  assert.deepEqual(calls.http.map(c => c.options.hostname), [v4a, v6a])
  assert.equal(calls.http[0].req.destroyed, true)
  hangGate.resolve()
})

test('initial-hop systemDns cache hits within 10s, bypasses redirects, and coalesces concurrent target H2 TLS dials', async t => {
  let now = 2_000_000, dnsQueries = 0, tlsConnects = 0, h2Connects = 0, h2Streams = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(dns.Resolver.prototype, 'resolve4', async () => { dnsQueries++; return [ipv4] })
  t.mock.method(dns.Resolver.prototype, 'resolve6', async () => [])

  t.mock.method(tls, 'connect', () => {
    tlsConnects++
    const socket = new EventEmitter()
    socket.alpnProtocol = 'h2'
    socket.readable = true
    socket.writable = true
    socket.destroyed = false
    socket.closed = false
    socket.ref = () => socket
    socket.unref = () => socket
    socket.destroy = () => {
      if (!socket.destroyed) {
        socket.destroyed = true
        socket.closed = true
        socket.emit('close')
      }
    }
    setImmediate(() => socket.emit('secureConnect'))
    return socket
  })

  t.mock.method(http2, 'connect', () => {
    h2Connects++
    const session = new EventEmitter()
    session.closed = false
    session.destroyed = false
    session.ref = () => session
    session.unref = () => session
    session.setTimeout = () => session
    session.close = () => { if (!session.closed) { session.closed = true; session.emit('close') } }
    session.destroy = () => { session.destroyed = true; session.close() }
    queueMicrotask(() => session.emit('connect'))
    session.request = headers => {
      h2Streams++
      const stream = new PassThrough()
      stream.end = () => stream
      queueMicrotask(() => {
        if (headers[':path'] === '/redir') {
          stream.emit('response', { ':status': 302, location: 'https://target.h2.example.org/final' })
          stream.push(null)
          return
        }
        stream.emit('response', { ':status': 200, 'content-type': 'text/html; charset=utf-8' })
        stream.push(`<html><head><title>Stream:${headers[':path']}</title></head></html>`)
        stream.push(null)
      })
      return stream
    }
    return session
  })

  const dnsCache = createDnsCache()
  // 4 concurrent HTTPS requests to same host coalesce into 1 TLS dial and 1 H2 session!
  const results = await Promise.all([
    readPublicHtml('https://target.h2.example.org/a', { dnsCache, stopAfterHead: true }),
    readPublicHtml('https://target.h2.example.org/b', { dnsCache, stopAfterHead: true }),
    readPublicHtml('https://target.h2.example.org/c', { dnsCache, stopAfterHead: true }),
    readPublicHtml('https://target.h2.example.org/d', { dnsCache, stopAfterHead: true }),
  ])
  assert.deepEqual(results.map(r => r.html), [
    '<html><head><title>Stream:/a</title></head></html>',
    '<html><head><title>Stream:/b</title></head></html>',
    '<html><head><title>Stream:/c</title></head></html>',
    '<html><head><title>Stream:/d</title></head></html>',
  ])
  assert.equal(tlsConnects, 1)
  assert.equal(h2Connects, 1)
  assert.equal(h2Streams, 4)

  // Within 10s TTL, repeated initial-hop lookup uses systemDns cache (0 extra resolve4 calls).
  const dnsAfterBurst = dnsQueries
  now += 5_000
  await readPublicHtml('https://target.h2.example.org/cached-dns', { dnsCache, stopAfterHead: true })
  assert.equal(dnsQueries, dnsAfterBurst)

  // Redirect hop MUST bypass systemDns cache (issues 1 fresh resolve4 for target hop).
  await readPublicHtml('https://target.h2.example.org/redir', { dnsCache, stopAfterHead: true })
  assert.equal(dnsQueries, dnsAfterBurst + 1)

  // After 10s TTL expiration, systemDns refreshes cleanly.
  now += 10_000
  await readPublicHtml('https://target.h2.example.org/expired-dns', { dnsCache, stopAfterHead: true })
  assert.equal(dnsQueries, dnsAfterBurst + 2)
  dnsCache.clear()
})



