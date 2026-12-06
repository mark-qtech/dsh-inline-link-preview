import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import net from 'node:net'
import test from 'node:test'
import tls from 'node:tls'
import {
  createSystemProxyDetector,
  inspectLoopbackProxy,
  parseScutilProxy,
  parseWindowsRegProxy,
  readPublicHtml,
} from '../public-fetch.js'

// Ephemeral throwaway self-signed test cert (CN=example.org) used purely offline
// to verify that TLS over HTTP CONNECT keeps strict certificate verification.
const TEST_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCrWkY21pBnSDOn\nclC8YDz9P15XuIcLLv1eZSGKVdm0sbkB65p5n20Xv11xsydic8kJVT/zqodLnAAB\nHCmgiIBIVe7CDWsklpC4DqXk+OHS5jTJaUcVBfdCRSylKTI1x/HxJfkYs3/gUKDJ\nYA2tNddNpeykOu0nKb1xS1xOYpSsxgZ/+Vl209qofI4ue9yZU1PbGifDKeMflnjx\nSOi1ldBP4mojMgrMVPh8C0KAejA55JWUMdx/5q07QM2J90DW7CYOV41rjOV6tmht\nnL45W9CMxmrVZoe65IaQwq8xTLC8ihpmSQ3ig02w0glG4Lt9PORlbkwaVLpmydIa\noCSnqp7HAgMBAAECggEAGP4u1ZrQLzBZ0GedHQzQeIPAp/zTPa9Z52XK0ZmaCoAN\noxkRTAIT8G3KHGZsLTEENqdHj6vk1gNoAMFx1Od0Bpj6HTXF1e1cKGyCh/ZBQfiv\n5FzFsGxRV0otq91pZGzIfkrynUa5NSetfBHVjNkYkUvNS1sI8jhlWFwMl6ZLVzPB\ny4Ba0laKQmzB6Bp+S7IAlocpk//DmNg7+2DVgvkZfxZv213UJ6vCoSs+x0JqvrWI\ny1GPI9qERPlUpq84RwD/WqNyM+NLyfZBRVANVtOGvGVkGCmDFp6rWskyvTurQnTe\nZ3bXni2av7uT9qM8xVqoo+cY9IyDp1BsLxqIMMTLoQKBgQDgNjnFUjhLPTBXhKCY\nB9SUiYqspwBUTpZL1cmG+dW01BV4gW3lw+qUR3Y3JFZLHuwDSN5t0sLPzZZPC4OW\nuPaz43m1jvgoAN/oMMAd7L8LYHe2VjT2p8GyEH/OoHOLem37sGK9K7AN4245BKIh\n2MObdujl90B1o1QzDHsVF8rEEQKBgQDDpYXiN8zLaNw00b/jDbKWfXYW8c/1lfP3\n+/RWaQHlU8qdi3Bwn1Q8RtmoqIO3p5BhNWH9Ks5SsH7TA7e+MmKmRC4VXmb0BaI+\nsHeJfC3a100O6+9pKt7cSDhyAIqA0buvZkzAJkgtXi+t0ASbty6lcfgvs1zktFpY\nSR/Nx5stVwKBgBkDE5jGnk8OaWkp+3xaS0WyvkyaaLf++FdHZy7uif+dNTP3RFpA\na9fUzQRDwnio321SYLXhsCfcaGsy/p/+zE6vDrHJXDeiOVg+r//mnD1ZqqElpszp\nU/tYSdm0Ho+tvb05JRqzV/WErJQhxzB9bPzX3A1jcsZszQTQ3J4yxETxAoGBAJ+R\nxRy4fiP5JoE+Ac9iQKJVOZeFKiQXZaCAssw3YQB10u+j5tU0XjO7ZZMVvjhwRmXC\ncGVYIGd45Dee9KH/3k3VlfB/ymCEp8uRii1sRsoSiBr/e4i/Gn13ufHhVxWx+e4Y\n9chScNPv2dtdqiSGx1jRF6dwFvfB0V3oZjQj9QCJAoGAQEIsznJ7wnqjgx3CCD68\nKkIXUrlVoCcDL68k8JAxwB7P6EKw2BqSy1aGSSsY1Bngu/d5dxtIg/i9W9Bp98Kp\nspmi79Poxv7iCZ8TluuJ94ugaAzmOrCIg0fJhmIB4JzrY838Sy6dJWWJSa9JrQLL\nA2ja2WT4claw4fbJEKYErOs=\n-----END PRIVATE KEY-----\n'
const TEST_CERT = '-----BEGIN CERTIFICATE-----\nMIIDDTCCAfWgAwIBAgIUWWxMeF/YUtvW3eK0upBsOvFAm8swDQYJKoZIhvcNAQEL\nBQAwFjEUMBIGA1UEAwwLZXhhbXBsZS5vcmcwHhcNMjYxMjA2MDUxODIxWhcNMzYx\nMjAzMDUxODIxWjAWMRQwEgYDVQQDDAtleGFtcGxlLm9yZzCCASIwDQYJKoZIhvcN\nAQEBBQADggEPADCCAQoCggEBAKtaRjbWkGdIM6dyULxgPP0/Xle4hwsu/V5lIYpV\n2bSxuQHrmnmfbRe/XXGzJ2JzyQlVP/Oqh0ucAAEcKaCIgEhV7sINaySWkLgOpeT4\n4dLmNMlpRxUF90JFLKUpMjXH8fEl+Rizf+BQoMlgDa01102l7KQ67ScpvXFLXE5i\nlKzGBn/5WXbT2qh8ji573JlTU9saJ8Mp4x+WePFI6LWV0E/iaiMyCsxU+HwLQoB6\nMDnklZQx3H/mrTtAzYn3QNbsJg5XjWuM5Xq2aG2cvjlb0IzGatVmh7rkhpDCrzFM\nsLyKGmZJDeKDTbDSCUbgu3085GVuTBpUumbJ0hqgJKeqnscCAwEAAaNTMFEwHQYD\nVR0OBBYEFAMe3IInsXUEHHT8Fh76QUl5qlzOMB8GA1UdIwQYMBaAFAMe3IInsXUE\nHHT8Fh76QUl5qlzOMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEB\nABPBOuwaJL6zwzHy4Qbx3c933nmF9gWVvD4sOrpL9n/8k9eE0i5chT3XXC5JrT1G\nwYXc25u6d6Dyks+P1JGZKLpBpVmA17OV1ocmnoq4BxT3lbmftd6phVvRgKpl/ZZI\nluVCkE41avnt/5kCYANvs++6JQxjO/sPbw9g04pp2wkSIDsYwB/0spDzTkrhvHA5\nTVpfnxn9GafVCv9EUgN/7+WfHPcYmHbOAUhDpt/42xag/anRZz+ZHh+mJGTpSiW0\nyyEp+WwRV19WJYIvS6w6DVYOD2LpoKpEPg5OLLudxRcNUTD3JonxTV/550S/EHSn\nQw18meOwXUdWVvGe8hw1NcU=\n-----END CERTIFICATE-----\n'

test('inspectLoopbackProxy accepts loopback proxies, respects NO_PROXY, and rejects unsafe proxy URLs', () => {
  assert.deepEqual(inspectLoopbackProxy({}), { status: 'unset' })
  assert.deepEqual(inspectLoopbackProxy({ HTTPS_PROXY: 'http://127.0.0.1:7890' }, new URL('https://github.com/')), {
    status: 'ok', host: '127.0.0.1', connectHost: '127.0.0.1', port: 7890,
  })
  assert.deepEqual(inspectLoopbackProxy({ http_proxy: 'http://localhost:8888' }, new URL('http://example.org/')), {
    status: 'ok', host: 'localhost', connectHost: '127.0.0.1', port: 8888,
  })
  assert.deepEqual(inspectLoopbackProxy({ HTTPS_PROXY: 'http://[::1]:10809' }, new URL('https://example.org/')), {
    status: 'ok', host: '[::1]', connectHost: '::1', port: 10809,
  })
  assert.deepEqual(inspectLoopbackProxy({
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'example.com, .github.com',
  }, new URL('https://gist.github.com/a')), { status: 'unset' })

  for (const bad of [
    'http://10.0.0.2:7890',
    'http://proxy.example.com:8080',
    'http://user:pass@127.0.0.1:7890',
    'socks5://127.0.0.1:7891',
    'https://127.0.0.1:7890',
    'http://127.0.0.1:7890/path',
    'not a url',
  ]) {
    assert.deepEqual(inspectLoopbackProxy({ HTTPS_PROXY: bad }, new URL('https://example.org/')), {
      status: 'rejected',
    }, bad)
  }
})

test('readPublicHtml uses loopback HTTP CONNECT tunnel only when proxyMode is env and enforces fail-closed limits', async t => {
  let connectCount = 0
  let lastConnectLine = ''
  let mode = 'html'
  const proxyServer = net.createServer(socket => {
    connectCount++
    let phase = 'connect'
    let buf = Buffer.alloc(0)
    socket.on('data', chunk => {
      if (phase === 'tls') return
      buf = Buffer.concat([buf, chunk])
      if (phase === 'connect') {
        const end = buf.indexOf('\r\n\r\n')
        if (end < 0) return
        lastConnectLine = buf.subarray(0, end).toString('latin1').split('\r\n')[0]
        if (mode === 'bad-status') {
          socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
          return
        }
        if (mode === 'oversize-header') {
          socket.write('HTTP/1.1 200 Connection Established\r\nX-Pad: ' + 'A'.repeat(9000) + '\r\n\r\n')
          return
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (mode === 'self-signed-tls') {
          phase = 'tls'
          const tlsSock = new tls.TLSSocket(socket, { isServer: true, key: TEST_KEY, cert: TEST_CERT })
          tlsSock.on('error', () => {})
          return
        }
        phase = 'tunneled'
        buf = buf.subarray(end + 4)
      }
      if (phase === 'tunneled' && buf.includes('\r\n\r\n')) {
        socket.end(
          'HTTP/1.1 200 OK\r\n' +
          'Content-Type: text/html; charset=utf-8\r\n' +
          'Connection: close\r\n\r\n' +
          '<!doctype html><title>Tunneled Page Title</title>',
        )
      }
    })
    socket.on('error', () => {})
  })
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => proxyServer.close(resolve)))
  const { port } = proxyServer.address()
  const env = { HTTP_PROXY: `http://127.0.0.1:${port}`, HTTPS_PROXY: `http://127.0.0.1:${port}` }

  // proxyMode: 'off' must never contact the local proxy even when env is set.
  t.mock.method(dns.Resolver.prototype, 'resolve4', async () => [])
  t.mock.method(dns.Resolver.prototype, 'resolve6', async () => [])
  await assert.rejects(
    readPublicHtml('http://example.org/direct', {
      allowUrl: () => true,
      proxyMode: 'off',
      env,
    }),
    { message: 'public HTML unavailable' },
  )
  assert.equal(connectCount, 0)

  // proxyMode: 'env' establishes HTTP CONNECT tunnel and reads HTML cleanly.
  const ok = await readPublicHtml('http://example.org/hello', {
    allowUrl: () => true,
    proxyMode: 'env',
    env,
  })
  assert.equal(connectCount, 1)
  assert.equal(lastConnectLine, 'CONNECT example.org:80 HTTP/1.1')
  assert.match(ok.html, /<title>Tunneled Page Title<\/title>/)

  // Private/IP target URL is rejected before opening any proxy tunnel.
  await assert.rejects(
    readPublicHtml('http://127.0.0.1/secret', {
      allowUrl: () => true,
      proxyMode: 'env',
      env,
    }),
    { message: 'public HTML unavailable' },
  )
  assert.equal(connectCount, 1)

  // Non-loopback proxy env is rejected when proxyMode is env.
  await assert.rejects(
    readPublicHtml('http://example.org/bad-proxy', {
      allowUrl: () => true,
      proxyMode: 'env',
      env: { HTTP_PROXY: 'http://192.168.1.2:8080' },
    }),
    { message: 'public HTML unavailable' },
  )
  assert.equal(connectCount, 1)

  // Non-200 CONNECT response fails closed.
  mode = 'bad-status'
  await assert.rejects(
    readPublicHtml('http://example.org/fail-502', {
      allowUrl: () => true,
      proxyMode: 'env',
      env,
    }),
    { message: 'public HTML unavailable' },
  )

  // Oversized CONNECT header (>8 KiB) fails closed.
  mode = 'oversize-header'
  await assert.rejects(
    readPublicHtml('http://example.org/fail-big-header', {
      allowUrl: () => true,
      proxyMode: 'env',
      env,
    }),
    { message: 'public HTML unavailable' },
  )

  // Untrusted self-signed TLS upstream inside CONNECT tunnel is rejected (rejectUnauthorized: true).
  mode = 'self-signed-tls'
  await assert.rejects(
    readPublicHtml('https://example.org/self-signed', {
      allowUrl: () => true,
      proxyMode: 'env',
      env,
    }),
    { message: 'public HTML unavailable' },
  )
})

test('inspectLoopbackProxy accepts explicit loopback proxyUrl override, respects NO_PROXY, and parses macOS/Windows system proxies fail-closed', async () => {
  // Explicit proxyUrl overrides empty/other env while still respecting NO_PROXY and loopback bounds.
  assert.deepEqual(
    inspectLoopbackProxy({}, new URL('https://github.com/'), 'http://127.0.0.1:7890'),
    { status: 'ok', host: '127.0.0.1', connectHost: '127.0.0.1', port: 7890 },
  )
  assert.deepEqual(
    inspectLoopbackProxy({ NO_PROXY: 'github.com' }, new URL('https://github.com/'), 'http://127.0.0.1:7890'),
    { status: 'unset' },
  )
  assert.deepEqual(
    inspectLoopbackProxy({ HTTPS_PROXY: 'http://127.0.0.1:7890' }, new URL('https://github.com/'), 'http://192.168.1.9:7890'),
    { status: 'rejected' },
  )

  // macOS scutil --proxy parser
  const macClash = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
}
`
  assert.equal(parseScutilProxy(macClash, 'https:'), 'http://127.0.0.1:7891')
  assert.equal(parseScutilProxy(macClash, 'http:'), 'http://127.0.0.1:7890')
  assert.equal(parseScutilProxy('<dictionary> {\n  HTTPSEnable : 0\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}', 'https:'), '')
  assert.equal(parseScutilProxy('<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 10.0.0.2\n}', 'https:'), '')

  // Windows Registry Internet Settings parser
  const winSingle = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
`
  assert.equal(parseWindowsRegProxy(winSingle, 'https:'), 'http://127.0.0.1:7890')

  const winScheme = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8888;https=127.0.0.1:7897
`
  assert.equal(parseWindowsRegProxy(winScheme, 'https:'), 'http://127.0.0.1:7897')
  assert.equal(parseWindowsRegProxy(winScheme, 'http:'), 'http://127.0.0.1:8888')
  assert.equal(parseWindowsRegProxy(winSingle.replace('0x1', '0x0'), 'https:'), '')
  assert.equal(parseWindowsRegProxy(winSingle.replace('127.0.0.1', '192.168.1.2'), 'https:'), '')

  // createSystemProxyDetector caches probes and supports invalidation.
  let execCalls = 0
  let currentPort = 7890
  const detector = createSystemProxyDetector({
    platform: 'darwin',
    ttlMs: 30_000,
    async execFileFn(cmd, args) {
      execCalls++
      assert.equal(cmd, '/usr/sbin/scutil')
      assert.deepEqual(args, ['--proxy'])
      return `<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : ${currentPort}\n  HTTPSProxy : 127.0.0.1\n}`
    },
  })
  const [p1, p2] = await Promise.all([detector.detect('https:'), detector.detect('https:')])
  assert.equal(p1, 'http://127.0.0.1:7890')
  assert.equal(p2, 'http://127.0.0.1:7890')
  assert.equal(execCalls, 1)
  currentPort = 7895
  assert.equal(await detector.detect('https:'), 'http://127.0.0.1:7890')
  detector.invalidate()
  assert.equal(await detector.detect('https:'), 'http://127.0.0.1:7895')
  assert.equal(execCalls, 2)
})
