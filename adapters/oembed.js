import { ownData, record, truncateCleanTitle, validUrlText } from './common.js'

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/
const VIMEO_ID = /^[1-9]\d{0,11}$/
const REDDIT_DELETED = /^\[(?:deleted|removed)(?: by [^\]]+)?\]$/i

export function youtubeThumbnail(value, id) {
  if (!validUrlText(value)) return false
  const match = /^https:\/\/i\.ytimg\.com(?::443)?(\/[^?#]*)(?:\?[^#]*)?(?:#.*)?$/i.exec(value)
  if (!match) return false
  const prefix = `/vi/${id}/`
  if (!match[1].startsWith(prefix)) return false
  const parts = match[1].slice(prefix.length).split('/')
  return parts.every(part => part !== '.' && part !== '..' && /^[A-Za-z0-9._~-]+$/.test(part))
}

export function buildOEmbedMetadataUrl(provider, id) {
  if (provider === 'youtube' && YOUTUBE_ID.test(id)) {
    const watchUrl = `https://www.youtube.com/watch?v=${id}`
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`
  }
  if (provider === 'vimeo' && VIMEO_ID.test(id) && Number.isSafeInteger(Number(id))) {
    return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(`https://vimeo.com/${id}`)}`
  }
  if (provider === 'reddit') {
    const match = /^([A-Za-z0-9_]{1,32})\/([A-Za-z0-9]{4,12})$/.exec(id)
    if (!match) return null
    return `https://www.reddit.com/oembed?url=${encodeURIComponent(`https://www.reddit.com/r/${match[1]}/comments/${match[2]}/`)}`
  }
  if (provider === 'spotify') {
    const match = /^(track|album|playlist|episode|show)\/([A-Za-z0-9]{22})$/.exec(id)
    if (!match) return null
    return `https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/${match[1]}/${match[2]}`)}`
  }
  return null
}

export function extractOEmbedTitle(provider, id, data) {
  if (!record(data)) return null
  if (provider === 'youtube') {
    if (ownData(data, 'type') !== 'video' || ownData(data, 'provider_name') !== 'YouTube' ||
        !youtubeThumbnail(ownData(data, 'thumbnail_url'), id)) return null
    return truncateCleanTitle(ownData(data, 'title'))
  }
  if (provider === 'vimeo') {
    if (ownData(data, 'provider_name') !== 'Vimeo') return null
    const videoId = ownData(data, 'video_id')
    if ((typeof videoId !== 'number' && typeof videoId !== 'string') || String(videoId) !== id) return null
    return truncateCleanTitle(ownData(data, 'title'))
  }
  if (provider === 'reddit') {
    if (ownData(data, 'provider_name') !== 'Reddit') return null
    const title = truncateCleanTitle(ownData(data, 'title'))
    return !title || /^reddit$/i.test(title) || REDDIT_DELETED.test(title) ? null : title
  }
  if (provider === 'spotify') {
    if (ownData(data, 'provider_name') !== 'Spotify') return null
    const title = truncateCleanTitle(ownData(data, 'title'))
    return !title || /^spotify$/i.test(title) ? null : title
  }
  return null
}
