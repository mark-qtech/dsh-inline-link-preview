import assert from 'node:assert/strict'
import test from 'node:test'
import { extractNpmTitle, parseNpmPage } from '../npm-adapter.js'

const page = path => `https://www.npmjs.com/package/${path}`
const result = (packageName, version = null) => ({
  packageName,
  version,
  registryUrl: `https://registry.npmjs.org/${encodeURIComponent(packageName)}/${encodeURIComponent(version ?? 'latest')}`,
})

const validPages = [
  ['reported prerelease page', page('dsh-inline-link-preview/v/0.5.0-beta.1'), result('dsh-inline-link-preview', '0.5.0-beta.1')],
  ['unversioned page uses latest', page('lodash'), result('lodash')],
  ['bare official host', 'https://npmjs.com/package/react/v/18.3.1', result('react', '18.3.1')],
  ['case-insensitive host and default port', 'HTTPS://WWW.NPMJS.COM:443/package/Foo_Bar/v/1.2.3/', result('Foo_Bar', '1.2.3')],
  ['literal scoped path', page('@types/node/v/20.12.7'), result('@types/node', '20.12.7')],
  ['encoded @ in scoped path', page('%40types/node'), result('@types/node')],
  ['encoded slash in scoped path', page('@types%2fnode'), result('@types/node')],
  ['fully encoded scoped path', page('%40types%2Fnode/v/20.12.7'), result('@types/node', '20.12.7')],
  ['encoded ordinary characters and build metadata', page('some%2Epackage/v/1.2.3-beta.1%2Bbuild.7'), result('some.package', '1.2.3-beta.1+build.7')],
  ['raw build metadata, ignored query and fragment', page('react/v/1.2.3+build.1?next=https://evil.invalid/path#readme'), result('react', '1.2.3+build.1')],
  ['query and fragment do not reach registry', page('react?access_token=secret#foo?signature=secret'), result('react')],
  ['supported legacy name characters', page('Some_pkg.name~legacy'), result('Some_pkg.name~legacy')],
  ['hyphen-leading package names', page('-package-name'), result('-package-name')],
  ['tilde-leading legacy package names', page('~legacy'), result('~legacy')],
  ['SemVer maximum safe core integer', page('x/v/9007199254740991.0.0-0'), result('x', '9007199254740991.0.0-0')],
]
for (const [name, input, expected] of validPages) test(name, () => assert.deepEqual(parseNpmPage(input), expected))

test('reject non-strings and arbitrary hosts, credentials or ports', () => {
  const bad = [
    undefined, null, 1, {}, new URL(page('react')), '',
    'http://www.npmjs.com/package/react',
    'https://npmjs.com.evil.invalid/package/react',
    'https://evil-npmjs.com/package/react',
    'https://registry.npmjs.org/package/react',
    'https://npmjs.com./package/react',
    'https://www.%6Epmjs.com/package/react',
    'https://user@www.npmjs.com/package/react',
    'https://@www.npmjs.com/package/react',
    'https://user:password@www.npmjs.com/package/react',
    'https://npmjs.com@evil.invalid/package/react',
    'https://www.npmjs.com:444/package/react',
    'https://www.npmjs.com:/package/react',
    'https://www.npmjs.com:0443/package/react',
    'https://www.npmjs.com\\package\\react',
    ` ${page('react')}`,
    page('re\nact'),
    page('react?white space'),
  ]
  for (const input of bad) assert.equal(parseNpmPage(input), null, String(input))
})

test('reject non-package routes and raw or encoded path tricks', () => {
  const bad = [
    'https://www.npmjs.com/',
    'https://www.npmjs.com/package',
    page(''), page('react//'), page('react//v/1.0.0'),
    'https://www.npmjs.com/%70ackage/react',
    'https://www.npmjs.com/Package/react',
    page('react/extra'), page('react/v/1.0.0/extra'), page('react/%76/1.0.0'),
    page('react/../other'), page('react/%2e%2e/other'), page('%2E%2E'),
    page('react%2Fv%2F1.0.0'), page('react%252Fv%252F1.0.0'),
    page('@scope%252Fpkg'), page('%2540scope%252Fpkg'),
    page('@scope%2Fpkg%2Fother'), page('@scope/pkg%2Fother'),
    page('@scope%2F..'), page('@scope%2F%2Fpkg'),
    page('@scope%5Cpkg'), page('react%5Cother'),
    page('react%3Fother'), page('react%23other'), page('react%00'), page('react%0A'), page('react%0D'),
    page('%'), page('%2'), page('%GG'), page('%C0%AF'), page('%ED%A0%80'),
    page('react/v/1.0.0%2Fother'), page('react/v/1.0.0%252Fother'),
  ]
  for (const input of bad) assert.equal(parseNpmPage(input), null, input)
})

test('reject ambiguous or unbounded package names and non-exact versions', () => {
  const names = [
    '.', '..', '.hidden', '_hidden', '@', '@scope', '@scope/', '@/pkg', '@.scope/pkg', '@scope/.pkg',
    '@scope/_pkg', '@scope/pkg/other', '@scope%2Fpkg%2Fextra', 'a b', 'a%20b', 'a%00b',
    'a%3Cb', 'a%26b', 'café', '%E2%80%AEabc', 'a'.repeat(215), '@scope/' + 'x'.repeat(208),
  ]
  for (const name of names) assert.equal(parseNpmPage(page(name)), null, name)
  const versions = [
    '', 'latest', 'beta', '*', '1', '1.2', '1.2.x', '^1.2.3', '~1.2.3', 'v1.2.3', '=1.2.3',
    '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-a.01', '1.2.3-', '1.2.3+',
    '1.2.3-foo..bar', '1.2.3+foo..bar', '1.2.3-alpha_beta', '1.2.3%00',
    '9007199254740992.0.0', '1.2.3-' + 'a'.repeat(251),
  ]
  for (const version of versions) assert.equal(parseNpmPage(page('pkg/v/' + version)), null, version)
  assert.ok(parseNpmPage(page('x'.repeat(214))))
  assert.ok(parseNpmPage(page('x/v/1.2.3-' + 'a'.repeat(250)))) // 256 chars
  assert.equal(parseNpmPage(page('x') + '?q=' + 'a'.repeat(16384)), null)
})

test('derive a plain title only from matching version JSON', () => {
  const requested = parseNpmPage(page('dsh-inline-link-preview/v/0.5.0-beta.1'))
  assert.equal(extractNpmTitle(requested, { name: 'dsh-inline-link-preview', version: '0.5.0-beta.1', description: '<b>ignored</b>' }), 'dsh-inline-link-preview@0.5.0-beta.1 - npm')
  const scoped = parseNpmPage(page('%40scope%2Fpkg'))
  assert.equal(extractNpmTitle(scoped, { name: '@scope/pkg', version: '1.2.3-beta.1+build.42' }), '@scope/pkg@1.2.3-beta.1+build.42 - npm')
  assert.equal(extractNpmTitle(scoped, { name: '@scope/pkg', version: '0.0.0' }), '@scope/pkg@0.0.0 - npm')
  assert.equal(extractNpmTitle(parseNpmPage(page('pkg/v/1.2.3+build.1')), { name: 'pkg', version: '1.2.3+build.1' }), 'pkg@1.2.3+build.1 - npm')
})

test('registry labels never truncate package version or npm identity', () => {
  const shortName = 'a'.repeat(188), longName = 'a'.repeat(189), version = '1.2.3'
  const short = extractNpmTitle(parseNpmPage(page(shortName)), { name: shortName, version })
  assert.equal(short.length, 200)
  assert.ok(short.endsWith('@1.2.3 - npm'))
  assert.equal(extractNpmTitle(parseNpmPage(page(longName)), { name: longName, version }), null)
  const longVersion = '1.2.3-' + 'b'.repeat(190)
  assert.equal(extractNpmTitle(parseNpmPage(page('pkg')), { name: 'pkg', version: longVersion }), null)
})

test('no label for mismatched, malformed or attacker-controlled registry JSON', () => {
  const requested = parseNpmPage(page('pkg/v/1.2.3'))
  const latest = parseNpmPage(page('pkg'))
  const invalid = [
    undefined, null, '', '1.2.3', 0, [],
    {}, { name: 'other', version: '1.2.3' }, { name: 'PKG', version: '1.2.3' },
    { name: 'pkg', version: '1.2.4' }, { name: 'pkg', version: '1.2.3+other' },
    { name: 'pkg', version: 'latest' }, { name: 'pkg', version: '1.2' },
    { name: 'pkg', version: '01.2.3' }, { name: 'pkg', version: '1.2.3-01' },
    { name: 'pkg', version: '1.2.3\n' }, { name: 'pkg', version: '1.2.3\u202e' },
    { name: 'pkg', version: '1.2.3</b>' }, { name: 'pkg\u202e', version: '1.2.3' },
    { name: ['pkg'], version: '1.2.3' }, { name: 'pkg', version: 123 },
    { name: 'pkg', version: '1.2.3-' + 'x'.repeat(251) },
    Object.create({ name: 'pkg', version: '1.2.3' }),
  ]
  for (const data of invalid) assert.equal(extractNpmTitle(requested, data), null, String(data))
  for (const data of invalid.filter(data => !data || typeof data !== 'object' || !['1.2.4', '1.2.3+other'].includes(data.version))) {
    // Another valid version is appropriate for latest, but malformed fixtures are not.
    assert.equal(extractNpmTitle(latest, data), null, String(data))
  }
  assert.equal(extractNpmTitle(latest, { name: 'pkg', version: '1.2.4' }), 'pkg@1.2.4 - npm')
  assert.equal(extractNpmTitle(latest, { name: 'pkg', version: '1.2.3+other' }), 'pkg@1.2.3+other - npm')
})

test('reject malformed page descriptors rather than synthesizing unverified labels', () => {
  const data = { name: 'pkg', version: '1.2.3' }
  const valid = parseNpmPage(page('pkg/v/1.2.3'))
  const bad = [
    undefined, null, [], {},
    { ...valid, packageName: 'other' }, { ...valid, version: 'latest' },
    { ...valid, version: undefined }, { ...valid, registryUrl: 'https://evil.invalid/pkg/1.2.3' },
    { ...valid, registryUrl: valid.registryUrl + '?url=evil' },
    { packageName: 'pkg', version: '1.2.3' },
    Object.create(valid),
  ]
  for (const input of bad) assert.equal(extractNpmTitle(input, data), null, String(input))
  assert.equal(extractNpmTitle(valid, new Proxy({}, { getOwnPropertyDescriptor() { throw Error('bad data') } })), null)
})

test('validated labels cannot be swapped through changing getters', () => {
  const requested = parseNpmPage(page('pkg/v/1.2.3'))
  let names = 0, versions = 0
  const data = {
    get name() { return ++names === 1 ? 'pkg' : '<unsafe>' },
    get version() { return ++versions === 1 ? '1.2.3' : '\u202e<script>' },
  }
  assert.equal(extractNpmTitle(requested, data), 'pkg@1.2.3 - npm')
  assert.equal(names, 1)
  assert.equal(versions, 1)
})
