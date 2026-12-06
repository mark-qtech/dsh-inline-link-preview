import { MAX_PATH, cleanExactTitle, hasDotSegment, ownData, record, truncateCleanTitle, validUrlText } from './common.js'

const MS_OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const MS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function safeSegment(value, pattern) {
  return typeof value === 'string' && value !== '.' && value !== '..' && !value.includes('..') && pattern.test(value)
}

export function modelScopeMetadataUrl(id) {
  if (typeof id !== 'string') return null
  const [owner, name, extra] = id.split('/')
  if (extra !== undefined || !safeSegment(owner, MS_OWNER) || !safeSegment(name, MS_NAME)) return null
  return `https://www.modelscope.cn/api/v1/models/${owner}/${name}`
}

export function parseModelScopePage(input) {
  try {
    if (!validUrlText(input)) return null
    const match = /^https:\/\/(?:www\.)?modelscope\.cn(?::443)?(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i.exec(input)
    if (!match) return null
    const path = match[1] ?? ''
    if (!path || path.length > MAX_PATH || hasDotSegment(path) || !path.startsWith('/models/')) return null
    const parts = path.slice('/models/'.length).split('/')
    if (parts.at(-1) === '') parts.pop()
    if (parts.length !== 2) return null
    const [owner, name] = parts
    if (!safeSegment(owner, MS_OWNER) || !safeSegment(name, MS_NAME)) return null
    const id = `${owner}/${name}`
    const metadataUrl = modelScopeMetadataUrl(id)
    if (!metadataUrl) return null
    return Object.freeze({ provider: 'modelscope', mode: 'json', kind: 'model', id, metadataUrl })
  } catch {
    return null
  }
}

export function extractModelScopeTitle(page, data) {
  try {
    if (!record(page) || !record(data)) return null
    const provider = ownData(page, 'provider')
    const mode = ownData(page, 'mode')
    const id = ownData(page, 'id')
    const url = ownData(page, 'metadataUrl')
    if (provider !== 'modelscope' || mode !== 'json' || typeof id !== 'string' ||
        modelScopeMetadataUrl(id) !== url) return null

    const code = ownData(data, 'Code')
    const success = ownData(data, 'Success')
    if (code !== 200 && success !== true) return null
    const info = ownData(data, 'Data')
    if (!record(info)) return null

    const [expectedOwner, expectedName] = id.split('/')
    const foundPath = ownData(info, 'Path')
    const foundName = ownData(info, 'Name')
    if (typeof foundName !== 'string' || !safeSegment(foundName, MS_NAME) ||
        foundName.toLowerCase() !== expectedName.toLowerCase()) return null
    const owner = typeof foundPath === 'string' && safeSegment(foundPath, MS_OWNER)
      ? (foundPath.toLowerCase() === expectedOwner.toLowerCase() ? foundPath : null)
      : expectedOwner
    if (!owner) return null

    const rawZh = ownData(info, 'ChineseName')
    const zh = typeof rawZh === 'string' ? cleanExactTitle(rawZh) : null
    if (zh && zh.toLowerCase() !== foundName.toLowerCase()) {
      return truncateCleanTitle(`${owner}/${foundName} (${zh}) · ModelScope`)
    }
    return truncateCleanTitle(`${owner}/${foundName} · ModelScope`)
  } catch {
    return null
  }
}
