import assert from 'node:assert/strict'
import test from 'node:test'
import { extractVideoTitle, parseVideoPage } from '../video-adapter.js'

const ytId = 'dQw4w9WgXcQ'
const bvId = 'BV1N7DCBtEkh'
const watch = `https://www.youtube.com/watch?v=${ytId}`
const bili = `https://www.bilibili.com/video/${bvId}`
const ytUrl = `https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D${ytId}&format=json`
const bvUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${bvId}`
const ytPage = Object.freeze({ provider: 'youtube', id: ytId, metadataUrl: ytUrl })
const bvPage = Object.freeze({ provider: 'bilibili', id: bvId, metadataUrl: bvUrl })
const ytData = (extra = {}) => ({
  type: 'video',
  provider_name: 'YouTube',
  thumbnail_url: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
  title: 'Never Gonna Give You Up',
  ...extra,
})
const bvData = (extra = {}) => ({ code: 0, data: { bvid: bvId, title: '测试视频', ...extra } })

const validPages = [
  ['standard YouTube watch', watch, ytPage],
  ['bare YouTube host', `https://youtube.com/watch?v=${ytId}`, ytPage],
  ['mobile YouTube host', `https://m.youtube.com/watch?v=${ytId}`, ytPage],
  ['YouTube Music watch', `https://music.youtube.com/watch?v=${ytId}`, ytPage],
  ['case-insensitive scheme/host and explicit default port', `HTTPS://WWW.YOUTUBE.COM:443/watch?v=${ytId}`, ytPage],
  ['watch with ignored query and fragment', `${watch}&feature=share&url=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc&token=secret#frag?x=secret`, ytPage],
  ['watch with percent-encoded spaces in ignored value', `${watch}&q=sky%20and%20sea`, ytPage],
  ['watch video ID not first', `https://youtube.com/watch?t=42&v=${ytId}&feature=youtu.be`, ytPage],
  ['YouTube Shorts', `https://youtube.com/shorts/${ytId}?si=abc#details`, ytPage],
  ['YouTube Shorts with one trailing slash', `https://youtube.com/shorts/${ytId}/?si=abc#details`, ytPage],
  ['YouTube Shorts trailing slash without query', `https://youtube.com/shorts/${ytId}/`, ytPage],
  ['mobile Shorts', `https://m.youtube.com/shorts/${ytId}?feature=share`, ytPage],
  ['YouTube Live', `https://www.youtube.com/live/${ytId}?si=live`, ytPage],
  ['YouTube share', `https://youtu.be/${ytId}?t=42&si=xyz#comments`, ytPage],
  ['YouTube share with one trailing slash', `https://youtu.be/${ytId}/?t=42&si=xyz#comments`, ytPage],
  ['YouTube share trailing slash without query', `https://youtu.be/${ytId}/`, ytPage],
  ['YouTube ID with permitted punctuation', 'https://youtu.be/abc_123-XYZ', {
    provider: 'youtube', id: 'abc_123-XYZ',
    metadataUrl: 'https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc_123-XYZ&format=json',
  }],
  ['Bilibili page', bili, bvPage],
  ['mobile Bilibili page', `https://m.bilibili.com/video/${bvId}`, bvPage],
  ['Bilibili av link', 'https://www.bilibili.com/video/av123456', {
    provider: 'bilibili', id: 'av123456',
    metadataUrl: 'https://api.bilibili.com/x/web-interface/view?aid=123456',
  }],
  ['mobile Bilibili uppercase AV link', 'https://m.bilibili.com/video/AV170001/?from=search', {
    provider: 'bilibili', id: 'av170001',
    metadataUrl: 'https://api.bilibili.com/x/web-interface/view?aid=170001',
  }],
  ['Bilibili share with one trailing slash', `${bili}/?p=2&share_source=copy_web#comments`, bvPage],
  ['Bilibili trailing slash without query', `${bili}/`, bvPage],
  ['bare Bilibili host, port, query and fragment', `HTTPS://BILIBILI.COM:443/video/${bvId}?p=2&share_source=copy_web&access_token=secret#comments`, bvPage],
  ['Bilibili retains ID letter case', 'https://www.bilibili.com/video/BVaBcDeFgH01', {
    provider: 'bilibili', id: 'BVaBcDeFgH01',
    metadataUrl: 'https://api.bilibili.com/x/web-interface/view?bvid=BVaBcDeFgH01',
  }],
  ['Vimeo video page', 'https://vimeo.com/76979871', {
    provider: 'vimeo', id: '76979871',
    metadataUrl: 'https://vimeo.com/api/oembed.json?url=https%3A%2F%2Fvimeo.com%2F76979871',
  }],
  ['Vimeo www with trailing slash and query', 'https://www.vimeo.com/76979871/?share=copy#t=10s', {
    provider: 'vimeo', id: '76979871',
    metadataUrl: 'https://vimeo.com/api/oembed.json?url=https%3A%2F%2Fvimeo.com%2F76979871',
  }],
]
for (const [name, input, expected] of validPages) {
  test(name, () => {
    const result = parseVideoPage(input)
    assert.deepEqual(result, expected)
    assert.equal(Object.isFrozen(result), true)
  })
}

test('reject non-strings, invalid URL syntax, unsafe authority and unapproved hosts', () => {
  const invalid = [
    null, undefined, '', 42, {}, new String(watch), new URL(watch),
    ` ${watch}`, `${watch} `, `${watch}\n`, `${watch}&x=white space`, `${watch}&x=\\evil`,
    `http://www.youtube.com/watch?v=${ytId}`, `ftp://youtube.com/watch?v=${ytId}`,
    `https://www.youtube.com.evil.invalid/watch?v=${ytId}`,
    `https://youtube.com.evil.invalid/watch?v=${ytId}`,
    `https://evil-youtube.com/watch?v=${ytId}`, `https://music.youtube.com/shorts/${ytId}`,
    `https://youtu.be.evil.invalid/${ytId}`, `https://evil.invalid@youtu.be/${ytId}`,
    `https://user:password@www.youtube.com/watch?v=${ytId}`,
    `https://@www.youtube.com/watch?v=${ytId}`, `https://youtube.com@evil.invalid/watch?v=${ytId}`,
    `https://www.youtube.com:444/watch?v=${ytId}`, `https://www.youtube.com:0443/watch?v=${ytId}`,
    `https://www.youtube.com:/watch?v=${ytId}`, `https://youtube.com./watch?v=${ytId}`,
    `https://www.%79outube.com/watch?v=${ytId}`, `https://youtube。com/watch?v=${ytId}`,
    `https://live.bilibili.com/video/${bvId}`, `https://bilibili.com.evil.invalid/video/${bvId}`,
    `https://user@bilibili.com/video/${bvId}`, `https://bilibili.com:8443/video/${bvId}`,
    'https://vimeo.com/0', 'https://vimeo.com/channels/staffpicks/76979871', 'https://vimeo.com.evil.invalid/76979871',
    `${watch}&foo=<script>`, `${watch}&foo=\u0000`, `${watch}&foo=\u202e`,
    `${watch}&foo=%00`, `${watch}&foo=%0A`, `${watch}&foo=%E2%80%AE`,
    `${watch}&foo=%`, `${watch}&foo=%GG`, `${watch}&foo=%C0%AF`, `${watch}&foo=%ED%A0%80`,
  ]
  for (const input of invalid) assert.equal(parseVideoPage(input), null, String(input))
})

test('reject ambiguous, missing, duplicate, encoded or malformed YouTube video IDs', () => {
  const origin = 'https://www.youtube.com'
  const invalid = [
    `${origin}/watch`, `${origin}/watch?`, `${origin}/watch?feature=share`,
    `${origin}/watch?V=${ytId}`, `${origin}/watch?v`, `${origin}/watch?v=`,
    `${origin}/watch?v=${ytId}&v=${ytId}`, `${origin}/watch?v=${ytId}&v=other`,
    `${origin}/watch?v=${ytId}&v`, `${origin}/watch?v=${ytId}&%76=${ytId}`,
    `${origin}/watch?%76=${ytId}`, `${origin}/watch?v=${ytId}&%2576=other`,
    `${origin}/watch?v=${ytId};v=other`, `${origin}/watch?v=${ytId}&feature=x;v=other`,
    `${origin}/watch?v=%64Qw4w9WgXcQ`, `${origin}/watch?v=${ytId}%20`,
    `${origin}/watch?v=dQw4w9WgXc`, `${origin}/watch?v=${ytId}a`,
    `${origin}/watch?v=dQw4w9WgXc.`, `${origin}/watch?v=${ytId}%2F`,
    `${origin}/watch?v=${ytId}+`, `${origin}/watch?v=${ytId}/`,
    `https://youtu.be/${ytId}?v=${ytId}`, `https://youtube.com/shorts/${ytId}?v=other`,
    `${bili}?v=1&v=2`,
  ]
  for (const input of invalid) assert.equal(parseVideoPage(input), null, input)
})

test('reject altered routes, normalized path tricks, unsupported IDs and extra path segments', () => {
  const invalid = [
    `https://www.youtube.com/watch/?v=${ytId}`,
    `https://www.youtube.com/watch/extra?v=${ytId}`,
    `https://www.youtube.com/watch/../watch?v=${ytId}`,
    `https://www.youtube.com/%77atch?v=${ytId}`,
    `https://www.youtube.com/Watch?v=${ytId}`,
    `https://www.youtube.com/shorts/${ytId}//`,
    `https://www.youtube.com/shorts/${ytId}//?si=abc`,
    `https://www.youtube.com/shorts/${ytId}/extra`,
    `https://www.youtube.com/shorts/%64Qw4w9WgXcQ`,
    `https://www.youtube.com/shorts/${ytId}%2Fextra`,
    `https://www.youtube.com/embed/${ytId}`,
    `https://youtu.be/${ytId}//`, `https://youtu.be/${ytId}//?si=abc`, `https://youtu.be/${ytId}/more`,
    `https://youtu.be/%64Qw4w9WgXcQ`, `https://youtu.be/${ytId}%2fmore`,
    `https://youtu.be/../${ytId}`, `https://youtu.be/${ytId}/../other`,
    `https://www.bilibili.com/video/${bvId}//`,
    `https://www.bilibili.com/video/${bvId}//?p=2`,
    `https://www.bilibili.com/video/${bvId}/extra`,
    `https://www.bilibili.com/video/${bvId}%2fextra`,
    `https://www.bilibili.com/video/%42V1N7DCBtEkh`,
    `https://www.bilibili.com/%76ideo/${bvId}`,
    'https://www.bilibili.com/video/av0', 'https://www.bilibili.com/video/av0123',
    'https://www.bilibili.com/video/bv1N7DCBtEkh',
    'https://www.bilibili.com/video/BV123456789', 'https://www.bilibili.com/video/BV12345678901',
    'https://www.bilibili.com/video/BV123456789_', 'https://www.bilibili.com/video/BV123456789-',
  ]
  for (const input of invalid) assert.equal(parseVideoPage(input), null, input)
})

test('cap entire input URL including ignored parameters and fragment at 16384 UTF-16 units', () => {
  const prefix = `${watch}&ignored=`
  const longest = prefix + 'x'.repeat(16384 - prefix.length)
  assert.equal(longest.length, 16384)
  assert.deepEqual(parseVideoPage(longest), ytPage)
  assert.equal(parseVideoPage(longest + 'x'), null)
  assert.equal(parseVideoPage(watch + '#' + 'x'.repeat(16384)), null)
})

test('return only a plain validated YouTube title, never the embed HTML field', () => {
  assert.equal(extractVideoTitle(ytPage, ytData({ html: '<iframe src="https://evil.invalid"></iframe>' })), 'Never Gonna Give You Up')
  assert.equal(extractVideoTitle(ytPage, ytData({ title: '中文 & café 📺' })), '中文 & café 📺')
  // A title is plain text; a renderer must escape it and never interpret it as markup.
  assert.equal(extractVideoTitle(ytPage, ytData({ title: '<b>literal title</b>' })), '<b>literal title</b>')
  assert.equal(extractVideoTitle(ytPage, ytData({ thumbnail_url: `HTTPS://I.YTIMG.COM:443/vi/${ytId}/hqdefault.jpg?size=normal#image` })), 'Never Gonna Give You Up')
  assert.equal(extractVideoTitle(ytPage, ytData({ thumbnail_url: `https://i.ytimg.com/vi/${ytId}/folder/a-b_1.jpg` })), 'Never Gonna Give You Up')
})

test('reject YouTube non-video, non-provider and thumbnail identity forgeries', () => {
  const wrongThumbs = [
    null, 0, {}, [], '',
    `http://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com.evil.invalid/vi/${ytId}/hqdefault.jpg`,
    `https://evil.invalid@i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
    `https://@i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com:444/vi/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com:0443/vi/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com./vi/${ytId}/hqdefault.jpg`,
    `https://i.%79timg.com/vi/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com/vi/other123456/hqdefault.jpg`,
    `https://i.ytimg.com/vi/${ytId.toLowerCase()}/hqdefault.jpg`,
    `https://i.ytimg.com/vi/${ytId}`, `https://i.ytimg.com/vi/${ytId}/`,
    `https://i.ytimg.com/vi/${ytId}/../other/hqdefault.jpg`,
    `https://i.ytimg.com/vi/${ytId}/%2e%2e/other.jpg`,
    `https://i.ytimg.com/vi/${ytId}/foo%2Fbar.jpg`,
    `https://i.ytimg.com/vi/${ytId}//hqdefault.jpg`,
    `https://i.ytimg.com/VI/${ytId}/hqdefault.jpg`,
    `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg?value=%00`,
    `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg?bad=%`,
    `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg?x=${'x'.repeat(16384)}`,
  ]
  for (const thumbnail_url of wrongThumbs) assert.equal(extractVideoTitle(ytPage, ytData({ thumbnail_url })), null, String(thumbnail_url))
  for (const invalid of [
    ytData({ type: 'photo' }), ytData({ type: 'Video' }), ytData({ type: ['video'] }),
    ytData({ provider_name: 'youtube' }), ytData({ provider_name: 'YouTube.evil' }),
    ytData({ title: undefined, html: '<iframe title="untrusted"></iframe>' }),
    { provider_name: 'YouTube', thumbnail_url: ytData().thumbnail_url, title: 'not video' },
    Object.create(ytData()),
  ]) assert.equal(extractVideoTitle(ytPage, invalid), null)
})

test('return Bilibili title only for code zero and the exact BVID or AID', () => {
  assert.equal(extractVideoTitle(bvPage, bvData({ title: '小城 & 大海 🌊' })), '小城 & 大海 🌊')
  const avPage = parseVideoPage('https://www.bilibili.com/video/av170001')
  assert.equal(extractVideoTitle(avPage, { code: 0, data: { aid: 170001, title: 'AV 测试视频' } }), 'AV 测试视频')
  assert.equal(extractVideoTitle(avPage, { code: 0, data: { aid: 170002, title: 'Wrong aid' } }), null)
  assert.equal(extractVideoTitle(avPage, { code: 0, data: { aid: '170001', title: 'String aid' } }), null)
  for (const invalid of [
    { code: -404, data: { bvid: bvId, title: 'unavailable' } },
    { code: '0', data: { bvid: bvId, title: 'not zero number' } },
    { code: 0, data: null }, { code: 0, data: [] }, { code: 0 },
    { code: 0, data: { bvid: 'BV1N7DCBtEki', title: 'other' } },
    { code: 0, data: { bvid: bvId.toLowerCase(), title: 'case mismatch' } },
    { code: 0, data: { bvid: bvId, title: null } },
    { code: 0, data: { bvid: bvId, title: ['not a string'] } },
    { code: 0, data: Object.create({ bvid: bvId, title: 'inherited' }) },
  ]) assert.equal(extractVideoTitle(bvPage, invalid), null)
})

test('return Vimeo title only for Vimeo provider and matching video_id', () => {
  const vimeoPage = parseVideoPage('https://vimeo.com/76979871')
  assert.equal(extractVideoTitle(vimeoPage, { provider_name: 'Vimeo', video_id: 76979871, title: 'Vimeo Demo' }), 'Vimeo Demo')
  assert.equal(extractVideoTitle(vimeoPage, { provider_name: 'Vimeo', video_id: '76979871', title: 'Vimeo Demo' }), 'Vimeo Demo')
  for (const bad of [
    { provider_name: 'Other', video_id: 76979871, title: 'Vimeo Demo' },
    { provider_name: 'Vimeo', video_id: 999, title: 'Wrong' },
    { provider_name: 'Vimeo', video_id: 76979871, title: '' },
    Object.create({ provider_name: 'Vimeo', video_id: 76979871, title: 'Inherited' }),
  ]) assert.equal(extractVideoTitle(vimeoPage, bad), null)
})

test('normalize dangerous title characters, enforce 1000-unit input cap, and safely truncate at 200 units', () => {
  const raw = '\u0000Atlas\u001b\u202e\u2066\u200e\u200b\n   工\u202c具\u0007\u2069\ufffc'
  assert.equal(extractVideoTitle(ytPage, ytData({ title: raw })), 'Atlas 工具')
  assert.equal(extractVideoTitle(bvPage, bvData({ title: '\t 天\r\n空 \f🛶 ' })), '天 空 🛶')
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'a\ud800b\udc00' })), 'ab')
  for (const title of ['', ' \t\n', '\u202e\u2066\u200b', null, 3, {}, [], 'a'.repeat(1001)]) {
    assert.equal(extractVideoTitle(ytPage, ytData({ title })), null, String(title))
    assert.equal(extractVideoTitle(bvPage, bvData({ title })), null, String(title))
  }
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'x'.repeat(200) })), 'x'.repeat(200))
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'x'.repeat(198) + '📺' })), 'x'.repeat(198) + '📺')
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'x'.repeat(200) + '\u202e' })), 'x'.repeat(200))
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'a'.repeat(201) })), 'a'.repeat(199) + '…')
  assert.equal(extractVideoTitle(bvPage, bvData({ title: 'a'.repeat(1000) })), 'a'.repeat(199) + '…')
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'x'.repeat(199) + '📺' })), 'x'.repeat(199) + '…')
  assert.equal(extractVideoTitle(ytPage, ytData({ title: 'x'.repeat(198) + '📺' + 'z' })), 'x'.repeat(198) + '…')
})

test('validate every page descriptor before extracting a title', () => {
  const invalid = [
    undefined, null, [], {}, 'youtube', Object.create(ytPage),
    { ...ytPage, id: 'different12' }, { ...ytPage, id: ytId + 'x' },
    { ...ytPage, provider: 'YouTube' }, { ...ytPage, provider: 'other' },
    { ...ytPage, metadataUrl: 'https://evil.invalid/oembed' },
    { ...ytPage, metadataUrl: ytUrl + '&url=https%3A%2F%2Fevil.invalid' },
    { provider: 'youtube', id: ytId },
    { ...bvPage, id: 'BV1N7DCBtEki' }, { ...bvPage, metadataUrl: ytUrl },
  ]
  for (const page of invalid) assert.equal(extractVideoTitle(page, ytData()), null, String(page))
  for (const data of [undefined, null, '', 0, [], Object.create(ytData())]) {
    assert.equal(extractVideoTitle(ytPage, data), null)
  }
})

test('refuse getters without executing them; ignore unrelated embed getters', () => {
  let reads = 0
  const withGetter = (base, field) => {
    const result = { ...base }
    Object.defineProperty(result, field, { enumerable: true, get() { reads++; throw Error('untrusted getter') } })
    return result
  }
  for (const field of ['provider', 'id', 'metadataUrl']) {
    assert.equal(extractVideoTitle(withGetter(ytPage, field), ytData()), null)
  }
  for (const field of ['type', 'provider_name', 'thumbnail_url', 'title']) {
    assert.equal(extractVideoTitle(ytPage, withGetter(ytData(), field)), null)
  }
  assert.equal(extractVideoTitle(bvPage, withGetter(bvData(), 'code')), null)
  assert.equal(extractVideoTitle(bvPage, withGetter(bvData(), 'data')), null)
  for (const field of ['bvid', 'title']) {
    assert.equal(extractVideoTitle(bvPage, { code: 0, data: withGetter(bvData().data, field) }), null)
  }
  const valid = withGetter(ytData(), 'html')
  assert.equal(extractVideoTitle(ytPage, valid), 'Never Gonna Give You Up')
  assert.equal(reads, 0)
})

test('fail closed on proxies that throw during structural checks', () => {
  const bad = new Proxy({}, { getOwnPropertyDescriptor() { throw Error('hostile descriptor') } })
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  for (const page of [bad, proxy]) assert.equal(extractVideoTitle(page, ytData()), null)
  for (const data of [bad, proxy]) assert.equal(extractVideoTitle(ytPage, data), null)
  assert.equal(extractVideoTitle(bvPage, { code: 0, data: bad }), null)
})

import { parseB23ShortUrl, parseBilibiliRedirectTarget } from '../video-adapter.js'

test('parseB23ShortUrl and parseBilibiliRedirectTarget validate b23.tv short URLs and canonical Bilibili redirect targets', () => {
  assert.deepEqual(parseB23ShortUrl('https://b23.tv/AbCd123?buvid=1#top'), {
    shortId: 'AbCd123',
    lookupUrl: 'https://b23.tv/AbCd123',
  })
  assert.deepEqual(parseB23ShortUrl('https://www.b23.tv:443/xyz_987/'), {
    shortId: 'xyz_987',
    lookupUrl: 'https://b23.tv/xyz_987',
  })
  for (const badShort of [
    'http://b23.tv/AbCd123',
    'https://b23.tv/',
    'https://b23.tv/a/b',
    'https://b23.tv/..',
    'https://evil.b23.tv/AbCd123',
    'https://b23.tv:8443/AbCd123',
  ]) {
    assert.equal(parseB23ShortUrl(badShort), null, badShort)
  }

  assert.deepEqual(parseBilibiliRedirectTarget('https://www.bilibili.com/video/BV1N7DCBtEkh/?share_source=copy_android&buvid=1#frag'), bvPage)
  assert.deepEqual(parseBilibiliRedirectTarget('https://m.bilibili.com/video/av123456?p=1'), {
    provider: 'bilibili',
    id: 'av123456',
    metadataUrl: 'https://api.bilibili.com/x/web-interface/view?aid=123456',
  })
  for (const badTarget of [
    'http://www.bilibili.com/video/BV1N7DCBtEkh',
    'https://www.bilibili.com/read/cv123',
    'https://live.bilibili.com/video/BV1N7DCBtEkh',
    'https://evil.invalid/video/BV1N7DCBtEkh',
    'https://www.bilibili.com/video/BV1N7DCBtEkh\n',
  ]) {
    assert.equal(parseBilibiliRedirectTarget(badTarget), null, badTarget)
  }
})
