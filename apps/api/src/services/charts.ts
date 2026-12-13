import { readAppleServerData } from './artistImages'

const BILLBOARD_200_URL = 'https://ca.billboard.com/charts/billboard-200'

export interface ChartAlbum {
  rank: number
  name: string
  artist: string
}

// &amp; goes last, so "&amp;lt;" becomes the text "&lt;" instead of decoding twice to "<".
const decodeHtmlEntities = (value: string) =>
  value
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&rsquo;/g, "'")
    .replace(/&lsquo;/g, "'")
    .replace(/&ndash;/g, '-')
    .replace(/&mdash;/g, '-')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const normalizeWhitespace = (value = '') => value.replace(/\s+/g, ' ').trim()

const sanitizeChartLine = (value: string) =>
  normalizeWhitespace(decodeHtmlEntities(value.replace(/<[^>]+>/g, ' ')))

const chartElementPattern = (tag: string, className: string, captureContent = false) => {
  // HTML classes are whitespace-separated tokens, not substrings or exact attribute values.
  const space = '[\\t\\n\\f\\r ]'
  const classes = `(?:"(?:[^"]*${space})?${className}(?:${space}[^"]*)?"|'(?:[^']*${space})?${className}(?:${space}[^']*)?')`
  const openingTag = `<${tag}\\b[^>]*${space}class\\s*=\\s*${classes}[^>]*>`
  return new RegExp(openingTag + (captureContent ? `([\\s\\S]*?)<\\/${tag}>` : ''), 'i')
}

const rowPattern = chartElementPattern('div', 'chart-item')
const positionPattern = chartElementPattern('div', 'chart-item-position', true)
const headlinePattern = chartElementPattern('h2', 'chart-item-headline', true)
const subheadlinePattern = chartElementPattern('h3', 'chart-item-subheadline', true)

export const parseBillboard200Albums = (html: string, limit = 12): ChartAlbum[] => {
  // Scope fields to a chart row: historical positions and weeks are also numbers.
  const rows = html.split(rowPattern).slice(1)
  const entries: ChartAlbum[] = []
  const seenRanks = new Set<number>()

  for (const row of rows) {
    const position = row.match(positionPattern)?.[1]
    const headline = row.match(headlinePattern)?.[1]
    const subheadline = row.match(subheadlinePattern)?.[1]
    const rank = Number(position?.trim())
    const name = sanitizeChartLine(headline ?? '')
    const artist = sanitizeChartLine(subheadline ?? '')
    if (!Number.isInteger(rank) || rank < 1 || rank > 200 || seenRanks.has(rank) || !name || !artist) continue
    entries.push({ rank, name, artist })
    seenRanks.add(rank)
  }

  if (!entries.length) throw new Error('Billboard 200 chart returned no parsable albums.')
  return entries.sort((a, b) => a.rank - b.rank).slice(0, limit)
}

export const fetchBillboard200Albums = async (limit = 12) => {
  const response = await fetch(BILLBOARD_200_URL, {
    headers: {
      'User-Agent': 'musico/1.0 (+https://musico.local)',
      Accept: 'text/html,application/xhtml+xml',
    },
  })

  if (!response.ok) {
    throw new Error(`Billboard chart request failed: ${response.status}`)
  }

  const html = await response.text()
  return parseBillboard200Albums(html, limit)
}

const DAY_MS = 86_400_000

// Release dates are calendar dates. Include today (UTC) and the preceding 27 days.
export const isRecentReleaseDate = (date: unknown, now = Date.now()): date is string => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const day = Date.parse(date)
  const today = Math.floor(now / DAY_MS) * DAY_MS
  return day >= today - 27 * DAY_MS && day <= today && new Date(day).toISOString().slice(0, 10) === date
}

type AppleShelf = {
  header?: { item?: { titleLink?: { title?: string; url?: string } } }
  items?: { contentDescriptor?: { kind?: string; identifiers?: { storeAdamID?: string } } }[]
}

type AppleAlbum = {
  collectionId: number
  collectionType: string
  artistName: string
  collectionName: string
  releaseDate: string
}

const readAppleShelves = async (url: string) => {
  const page = await fetch(url, { signal: AbortSignal.timeout(10000) })
  if (!page.ok) throw new Error(`Apple Music new releases request failed: ${page.status}`)
  const serialized = readAppleServerData(await page.text())
  if (!serialized) throw new Error('Apple Music new releases page has no server data')
  const { data } = JSON.parse(serialized) as { data?: { data?: { sections?: AppleShelf[] } }[] }
  return data?.[0]?.data?.sections ?? []
}

const lookupAppleDates = async (ids: string[]) => {
  const response = await fetch(`https://itunes.apple.com/lookup?country=us&id=${ids.join(',')}`, {
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error(`Apple album lookup failed: ${response.status}`)
  const { results } = await response.json() as { results: AppleAlbum[] }
  return results
}

export const fetchRecentAppleAlbums = async (now = Date.now(), expand = false) => {
  const sections = await readAppleShelves('https://music.apple.com/us/new')
  const ids = new Set<string>()
  const rooms = new Set<string>()
  const addAlbums = (section: AppleShelf) => {
    for (const { contentDescriptor } of section.items ?? []) {
      const id = contentDescriptor?.identifiers?.storeAdamID
      if (contentDescriptor?.kind === 'album' && id && /^\d+$/.test(id)) ids.add(id)
    }
  }
  for (const section of sections) {
    const link = section.header?.item?.titleLink
    if (link?.title !== 'New This Week' && link?.title !== 'Recent Releases') continue
    addAlbums(section)
    if (link.url && /^https:\/\/music\.apple\.com\/us\/room\/\d+$/.test(link.url)) rooms.add(link.url)
  }
  // The landing page previews only 20 albums per shelf. Follow only the two release rooms.
  if (expand) {
    for (const url of [...rooms].slice(0, 2)) {
      try {
        for (const section of await readAppleShelves(url)) addAlbums(section)
      } catch (error) {
        console.warn('[homepage] Apple release room unavailable', error instanceof Error ? error.message : String(error))
      }
    }
  }
  if (!ids.size) throw new Error('Apple Music returned no new release shelves')

  const allIds = [...ids].slice(0, 200)
  const results = await lookupAppleDates(allIds.slice(0, 100))
  if (allIds.length > 100) results.push(...await lookupAppleDates(allIds.slice(100)))
  const recent = []
  for (const item of results) {
    if (item.collectionType !== 'Album' || !ids.has(String(item.collectionId))) continue
    const artist = item.artistName?.trim()
    const name = item.collectionName?.trim()
    const releaseDate = item.releaseDate?.split('T')[0]
    if (!artist || !name || / - Single$/i.test(name) || !isRecentReleaseDate(releaseDate, now)) continue
    recent.push({ artist, name, releaseDate })
  }
  return recent.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))
}
