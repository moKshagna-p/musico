import { createHash } from 'node:crypto'

import { desc, eq, inArray, or, sql } from 'drizzle-orm'
import { LRUCache } from 'lru-cache'

import type { ReleaseDetails, ReleaseSummary } from '../core/types'

import { db } from '../core/db'
import { env } from '../core/env'
import { releaseCache as releaseCacheTable, searchCache as searchCacheTable, storedTrendingAlbum, userRating } from '../core/schema'

const DISCOGS_BASE = 'https://api.discogs.com'
const sanitizeDiscogsCredential = (value?: string) => {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  const placeholderPattern = /^(your_|replace_|example|changeme|token_here|key_here|secret_here)/i
  if (placeholderPattern.test(trimmed)) return undefined
  return trimmed
}
const DISCOGS_TOKEN = sanitizeDiscogsCredential(env.DISCOGS_TOKEN)
const DISCOGS_KEY = sanitizeDiscogsCredential(env.DISCOGS_KEY)
const DISCOGS_SECRET = sanitizeDiscogsCredential(env.DISCOGS_SECRET)
const DISCOGS_USER_AGENT = env.DISCOGS_USER_AGENT

const DISCOGS_CACHE_MAX_AGE_MS = 1000 * 60 * 60 * 5 + 1000 * 60 * 55
const RELEASE_CACHE_WINDOW = DISCOGS_CACHE_MAX_AGE_MS
const SEARCH_DB_CACHE_WINDOW = env.SEARCH_CACHE_TTL_MS
const FEATURED_REFRESH_SIZE = 50
const FEATURED_DETAIL_HYDRATION_LIMIT = env.FEATURED_DETAIL_HYDRATION_LIMIT
const SEARCH_CACHE_VERSION = 'v11'
const SEARCH_RESULTS_PER_PAGE = 50
const SMART_SEARCH_RESULT_LIMIT = 12
const SMART_SEARCH_CLOSE_MATCH_THRESHOLD = 0.56
const MAX_SEARCH_PAGE_SIZE = 60
const DISCOGS_MIN_REQUEST_INTERVAL_MS = env.DISCOGS_MIN_REQUEST_INTERVAL_MS
const DISCOGS_MAX_RETRIES = env.DISCOGS_MAX_RETRIES
const DISCOGS_REQUEST_TIMEOUT_MS = env.DISCOGS_REQUEST_TIMEOUT_MS

// ── In-memory LRU cache to protect RAM and speed up repeat requests ──
const releaseMemoryCache = new LRUCache<string, ReleaseDetails>({
  max: 1000, // Limit to 1000 items (approx 2-3MB total RAM)
  ttl: 1000 * 60 * 15, // 15 minute in-memory TTL
})

// ── Request deduplication Map ──
const releaseRequestsInFlight = new Map<string, Promise<ReleaseDetails>>()

type SearchCounts = { masters: number; releases: number }
type SearchBatch = { data: ReleaseSummary[]; counts: SearchCounts }
const searchRefreshInFlight = new Map<string, Promise<SearchBatch>>()
let discogsNextRequestAt = 0

const HEADERS: Record<string, string> = {
  'User-Agent': DISCOGS_USER_AGENT,
  Accept: 'application/json',
}

const parseGenreSource = (value: unknown): string[] => {
  if (!value) return []
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  return []
}

const parseGenres = (release: any) => {
  const merged = [
    ...parseGenreSource(release?.genres),
    ...parseGenreSource(release?.genre),
    ...parseGenreSource(release?.styles),
    ...parseGenreSource(release?.style),
  ]

  const unique = new Set<string>()
  merged.forEach((entry) => unique.add(entry))
  return Array.from(unique)
}

const toFiniteNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const convertDurationToMs = (duration?: string | number | null) => {
  if (!duration) return 0
  const cleaned = String(duration).trim()
  if (!cleaned) return 0
  if (cleaned.includes(':')) {
    const [minutes, seconds] = cleaned.split(':')
    const mins = parseInt(minutes, 10) || 0
    const secs = parseInt(seconds, 10) || 0
    return mins * 60000 + secs * 1000
  }
  const numericValue = Number.parseFloat(cleaned)
  if (Number.isNaN(numericValue)) return 0
  if (numericValue < 100) return Math.round(numericValue * 60000)
  return Math.round(numericValue < 10000 ? numericValue * 1000 : numericValue)
}

const stripDiscogsDisambiguation = (value = '') => value.replace(/\s*\(\d+\)\s*$/g, '').trim()

const parseArtists = (input: unknown, title = ''): string[] => {
  if (!input) {
    if (title && typeof title === 'string' && title.includes(' - ')) {
      return [stripDiscogsDisambiguation(title.split(' - ')[0].trim())]
    }
    return []
  }
  if (Array.isArray(input)) {
    return input
      .map((artist) => (artist as { name?: string; title?: string })?.name ?? artist?.title ?? '')
      .filter(Boolean)
      .map((name) => stripDiscogsDisambiguation(name))
  }
  if (typeof input === 'string') {
    if (input.includes(' - ')) return [stripDiscogsDisambiguation(input.split(' - ')[0].trim())]
    return [stripDiscogsDisambiguation(input.trim())]
  }
  return []
}

const normalizeRelease = (release: any, fallbackTrackCount = 0): ReleaseDetails | null => {
  if (!release) return null
  const artists =
    parseArtists(release.artists, release.title) ||
    parseArtists(release.extraartists, release.title) ||
    parseArtists(release.artist, release.title) ||
    parseArtists(release.title, release.title)

  const rawTracks = Array.isArray(release.tracklist) ? release.tracklist : []
  const tracklist = rawTracks
    .filter((track: any) => {
      const type = (track.type_ ?? track.type ?? '').toLowerCase()
      // Only include actual tracks (type 'track' or no type but has position)
      return type === 'track' || (!type && track.position)
    })
    .map((track: any, index: number) => ({
      id: `${release.id}-${track.position ?? index}`,
      name: track.title ?? `Track ${index + 1}`,
      duration_ms: convertDurationToMs(track.duration),
      track_number: Number(track.position?.replace(/[^\d]/g, '')) || index + 1,
    }))

  const cover =
    release.images?.[0]?.uri ||
    release.images?.[0]?.resource_url ||
    release.cover_image ||
    release.thumb ||
    release.image_url ||
    ''

  const ratingData = release.community?.rating ?? {}
  const ratingAverage = toFiniteNumber(ratingData.average)
  const ratingCount = toFiniteNumber(ratingData.count)
  const rawName = release.title ?? release.name ?? 'Untitled'
  const nameFromTitle =
    typeof rawName === 'string' && rawName.includes(' - ') ? rawName.split(' - ').slice(1).join(' - ').trim() : ''
  const cleanedName = stripDiscogsDisambiguation(nameFromTitle || rawName)

  return {
    id: release.id?.toString(),
    name: cleanedName || 'Untitled',
    artists: artists.length ? artists : ['Unknown Artist'],
    releaseDate: release.released ?? release.released_formatted ?? null,
    releaseYear: release.year ?? null,
    cover,
    totalTracks: tracklist.length || release.trackcount || fallbackTrackCount,
    albumType: release.formats?.[0]?.name ?? release.type ?? 'Release',
    label: release.labels?.[0]?.name,
    popularity: release.community?.have ?? release.community?.want ?? 50,
    external_urls: {
      discogs: release.uri,
    },
    genres: parseGenres(release),
    communityRating: Number((ratingAverage ?? 0).toFixed(1)),
    reviewCount: Math.max(0, Math.round(ratingCount ?? 0)),
    tracks: tracklist,
  }
}

const toReleaseSummary = (release: ReleaseDetails | ReleaseSummary): ReleaseSummary => ({
  id: release.id,
  name: release.name,
  artists: Array.isArray(release.artists) ? release.artists : [],
  releaseDate: release.releaseDate ?? null,
  releaseYear: release.releaseYear ?? null,
  cover: release.cover ?? '',
  totalTracks: Number(release.totalTracks ?? 0),
  albumType: release.albumType ?? 'Release',
  label: release.label,
  popularity: Number(release.popularity ?? 0),
  external_urls: {
    discogs: release.external_urls?.discogs,
  },
  genres: Array.isArray(release.genres) ? release.genres : [],
  communityRating: Number(release.communityRating ?? 0),
  reviewCount: Number(release.reviewCount ?? 0),
})

const toTrack = (track: unknown, index: number) => {
  const entry = (track ?? {}) as Partial<ReleaseDetails['tracks'][number]>
  return {
    id: String(entry.id ?? `track-${index}`).trim() || `track-${index}`,
    name: String(entry.name ?? `Track ${index + 1}`).trim() || `Track ${index + 1}`,
    duration_ms: Number.isFinite(Number(entry.duration_ms)) ? Math.max(0, Math.round(Number(entry.duration_ms))) : 0,
    track_number: Number.isFinite(Number(entry.track_number)) ? Math.max(1, Math.round(Number(entry.track_number))) : index + 1,
  }
}

const toReleaseDetails = (value: unknown): ReleaseDetails | null => {
  if (!value || typeof value !== 'object') return null

  const release = value as Partial<ReleaseDetails>
  const id = String(release.id ?? '').trim()
  if (!id) return null

  return {
    id,
    name: String(release.name ?? 'Untitled').trim() || 'Untitled',
    artists: Array.isArray(release.artists) ? release.artists.filter(Boolean).map(String) : [],
    releaseDate: release.releaseDate ?? null,
    releaseYear: Number.isFinite(Number(release.releaseYear)) ? Number(release.releaseYear) : null,
    cover: String(release.cover ?? '').trim(),
    totalTracks: Number.isFinite(Number(release.totalTracks)) ? Math.max(0, Math.round(Number(release.totalTracks))) : 0,
    albumType: String(release.albumType ?? 'Release').trim() || 'Release',
    label: release.label ? String(release.label).trim() : undefined,
    popularity: Number.isFinite(Number(release.popularity)) ? Math.max(0, Math.round(Number(release.popularity))) : 0,
    external_urls: {
      discogs: release.external_urls?.discogs ? String(release.external_urls.discogs).trim() : undefined,
    },
    genres: Array.isArray(release.genres) ? release.genres.filter(Boolean).map(String) : [],
    communityRating: Number.isFinite(Number(release.communityRating)) ? Number(release.communityRating) : 0,
    reviewCount: Number.isFinite(Number(release.reviewCount)) ? Math.max(0, Math.round(Number(release.reviewCount))) : 0,
    tracks: Array.isArray(release.tracks) ? release.tracks.map(toTrack) : [],
  }
}

const getCachedReleaseDetails = async (releaseId: string) => {
  const rows = await db.select().from(releaseCacheTable).where(eq(releaseCacheTable.releaseId, releaseId)).limit(1)
  const cached = rows[0]
  if (!cached) return null
  if (!isNotExpired(cached.expiresAt) || !isDiscogsCacheFresh(cached.refreshedAt)) return null
  return toReleaseDetails(cached.payload)
}

const upsertReleaseDetailsCache = async (release: ReleaseDetails) => {
  const now = new Date()
  const expiresAt = new Date(now.getTime() + RELEASE_CACHE_WINDOW)

  await db
    .insert(releaseCacheTable)
    .values({
      releaseId: release.id,
      payload: { ...release },
      expiresAt,
      refreshedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: releaseCacheTable.releaseId,
      set: {
        payload: { ...release },
        expiresAt,
        refreshedAt: now,
        updatedAt: now,
      },
    })
}

export const requestDiscogs = async (
  endpoint: string,
  params: Record<string, string | number | undefined> = {},
  { singleAttempt = false } = {},
) => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const throttleDiscogs = async () => {
    const now = Date.now()
    const waitMs = Math.max(0, discogsNextRequestAt - now)
    discogsNextRequestAt = Math.max(discogsNextRequestAt, now) + DISCOGS_MIN_REQUEST_INTERVAL_MS
    if (waitMs > 0) await wait(waitMs)
  }

  const parseRetryAfterMs = (headerValue: string | null) => {
    if (!headerValue) return null
    const seconds = Number.parseFloat(headerValue)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000)
    }
    const asDate = new Date(headerValue)
    if (!Number.isNaN(asDate.getTime())) {
      return Math.max(0, asDate.getTime() - Date.now())
    }
    return null
  }

  const jitterMs = () => Math.round(Math.random() * 150)
  const backoffMs = (attempt: number) => Math.min(8000, 500 * 2 ** attempt) + jitterMs()

  const makeUrl = (useTokenQuery = false) => {
    const url = new URL(`${DISCOGS_BASE}${endpoint}`)
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') url.searchParams.append(key, String(value))
    })
    if (DISCOGS_KEY && DISCOGS_SECRET) {
      url.searchParams.append('key', DISCOGS_KEY)
      url.searchParams.append('secret', DISCOGS_SECRET)
    }
    if (useTokenQuery && DISCOGS_TOKEN) url.searchParams.append('token', DISCOGS_TOKEN)
    return url
  }

  const makeHeaders = (useTokenHeader = true) => {
    const headers = { ...HEADERS }
    if (useTokenHeader && DISCOGS_TOKEN) headers.Authorization = `Discogs token=${DISCOGS_TOKEN}`
    return headers
  }

  const fetchWithAuthFallback = async () => {
    const fetchWithTimeout = async (url: URL, headers: Record<string, string>) => {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), DISCOGS_REQUEST_TIMEOUT_MS)
      try {
        const relayUrl = env.DISCOGS_RELAY_URL
        if (relayUrl) {
          if (!env.DISCOGS_RELAY_SECRET) throw new Error('Discogs relay secret missing')
          const relay = new URL(relayUrl)
          if (relay.protocol !== 'https:') throw new Error('Discogs relay requires HTTPS')
          relay.searchParams.set('path', url.pathname)
          const relayHeaders: Record<string, string> = {
            Accept: 'application/json', Authorization: `Bearer ${env.DISCOGS_RELAY_SECRET}`,
          }
          if (headers.Authorization) relayHeaders['x-discogs-authorization'] = headers.Authorization
          url.searchParams.forEach((value, key) => {
            if (['token', 'key', 'secret'].includes(key)) relayHeaders[`x-discogs-${key}`] = value
            else relay.searchParams.append(key, value)
          })
          return await fetch(relay, { headers: relayHeaders, signal: controller.signal, redirect: 'manual' })
        }
        return await fetch(url, { headers, signal: controller.signal })
      } finally {
        clearTimeout(timeout)
      }
    }

    await throttleDiscogs()
    let response = await fetchWithTimeout(makeUrl(false), makeHeaders(true))
    if (singleAttempt) return response

    // Some Discogs setups only accept user token via query param.
    if (response.status === 401 && DISCOGS_TOKEN) {
      await throttleDiscogs()
      response = await fetchWithTimeout(makeUrl(true), makeHeaders(false))
    }

    // If token auth fails entirely and no key/secret exists, retry as anonymous public request.
    if (response.status === 401 && DISCOGS_TOKEN && !(DISCOGS_KEY && DISCOGS_SECRET)) {
      await throttleDiscogs()
      response = await fetchWithTimeout(makeUrl(false), makeHeaders(false))
    }

    return response
  }

  const maxRetries = singleAttempt ? 0 : DISCOGS_MAX_RETRIES
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    let response: Response
    try {
      response = await fetchWithAuthFallback()
    } catch (error) {
      if (attempt >= maxRetries) throw error
      const delayMs = backoffMs(attempt)
      discogsNextRequestAt = Math.max(discogsNextRequestAt, Date.now() + delayMs)
      await wait(delayMs)
      continue
    }
    if (response.ok) {
      return response.json()
    }

    const retryableStatus = response.status === 429 || response.status >= 500
    if (retryableStatus && attempt < maxRetries) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
      const delayMs = Math.max(backoffMs(attempt), retryAfterMs ?? 0)
      discogsNextRequestAt = Math.max(discogsNextRequestAt, Date.now() + delayMs)
      await wait(delayMs)
      continue
    }

    const errorBody = await response.text().catch(() => '')
    const hasCredentials = Boolean(DISCOGS_TOKEN || (DISCOGS_KEY && DISCOGS_SECRET))
    const reason = errorBody ? ` - ${errorBody.slice(0, 200)}` : ''
    throw new Error(`Discogs request failed: ${response.status}${hasCredentials ? ' (with credentials)' : ''}${reason}`)
  }

  throw new Error('Discogs request failed: exhausted retries')
}

const isNotExpired = (expiresAt: Date | null | undefined) => Boolean(expiresAt && expiresAt.getTime() > Date.now())
export const isDiscogsCacheFresh = (refreshedAt: Date | null | undefined) =>
  Boolean(refreshedAt && Date.now() - refreshedAt.getTime() < DISCOGS_CACHE_MAX_AGE_MS)
const normalizeCacheQuery = (query: string) => query.trim().toLowerCase().replace(/\s+/g, ' ')
const createQueryHash = (query: string) => createHash('sha256').update(`${SEARCH_CACHE_VERSION}:${query}`).digest('hex')
export const matchesSearchCacheQuery = (
  row: Pick<typeof searchCacheTable.$inferSelect, 'queryHash' | 'normalizedQuery'>,
  queryHash: string,
  normalizedQuery: string,
) => row.queryHash === queryHash || row.normalizedQuery === normalizedQuery

const toReleaseSummaryArray = (value: unknown): ReleaseSummary[] => {
  if (!Array.isArray(value)) return []
  return value.filter(Boolean).map((entry) => toReleaseSummary(entry as ReleaseSummary))
}

type StoredSearch = typeof searchCacheTable.$inferSelect
export const shouldServeStoredSearchCache = (cached: StoredSearch | undefined) =>
  isNotExpired(cached?.expiresAt) && isDiscogsCacheFresh(cached?.refreshedAt) && toReleaseSummaryArray(cached?.payload).length > 0

export const selectStoredSearchCache = <T extends Pick<typeof searchCacheTable.$inferSelect, 'queryHash' | 'normalizedQuery' | 'payload'>>(
  rows: T[],
  queryHash: string,
  normalizedQuery: string,
) => rows.find((row) =>
  matchesSearchCacheQuery(row, queryHash, normalizedQuery) && toReleaseSummaryArray(row.payload).length > 0,
)

const variantMarkers = [
  'deluxe',
  'expanded',
  'remaster',
  'reissue',
  'anniversary',
  'edition',
  'version',
  'mono',
  'stereo',
  'bonus',
  'special',
  'collector',
  'promo',
  'test pressing',
]

const bannedAlbumTypes = ['unofficial', 'promo', 'test pressing', 'advance']

const normalizeWhitespace = (value = '') => value.replace(/\s+/g, ' ').trim()

const hasVariantMarker = (value = '') => {
  const lower = value.toLowerCase()
  return variantMarkers.some((marker) => lower.includes(marker))
}

const cleanAlbumName = (release: ReleaseSummary) => {
  const primaryArtist = release.artists?.[0] ?? ''
  let name = release.name ?? ''
  if (primaryArtist && name.toLowerCase().startsWith(`${primaryArtist.toLowerCase()} - `)) {
    name = name.slice(primaryArtist.length + 3)
  }
  name = name.replace(/\(([^)]*)\)/g, (full, inner) => (hasVariantMarker(inner) ? ' ' : full))
  name = name.replace(/\[([^\]]*)\]/g, (full, inner) => (hasVariantMarker(inner) ? ' ' : full))
  name = name.replace(
    /\b(deluxe|expanded|remaster(?:ed)?|reissue|anniversary|special|collector(?:'s)?|bonus)\b[^-–—]*$/i,
    '',
  )
  return normalizeWhitespace(name).toLowerCase()
}

const isReleasedAlbum = (release: ReleaseSummary) => {
  const hasReleaseDate = Boolean(release.releaseYear || (release.releaseDate && release.releaseDate !== '0'))
  if (!hasReleaseDate) return false
  const currentYear = new Date().getFullYear()
  if (Number(release.releaseYear ?? 0) > currentYear) return false
  const albumType = release.albumType?.toLowerCase?.() ?? ''
  if (bannedAlbumTypes.some((item) => albumType.includes(item))) return false
  return true
}

const releaseScore = (release: ReleaseSummary) => {
  let score = 0
  if (release.releaseYear) score += 5
  if (release.cover) score += 3
  if ((release.reviewCount ?? 0) > 0) score += 2
  if (release.communityRating && release.communityRating > 0) score += Math.floor(release.communityRating)
  
  const albumType = String(release.albumType ?? '').toLowerCase()
  if (albumType === 'album' || albumType === 'lp') score += 10
  if (albumType.includes('single') || albumType.includes('ep')) score -= 5
  if (hasVariantMarker(release.name)) score -= 10
  
  // High popularity boost
  if (release.popularity && release.popularity > 500) score += 5

  return score
}

const dedupeReleasedAlbums = (releases: ReleaseSummary[]) => {
  const picked = new Map<string, ReleaseSummary>()
  for (const release of releases) {
    if (!isReleasedAlbum(release)) continue
    const primaryArtist = (release.artists?.[0] ?? 'unknown artist').toLowerCase()
    const canonicalName = cleanAlbumName(release)
    const key = `${primaryArtist}::${canonicalName || release.name?.toLowerCase() || release.id}`
    const current = picked.get(key)
    if (!current || releaseScore(release) > releaseScore(current)) {
      picked.set(key, release)
    }
  }
  return Array.from(picked.values())
}

const dedupeByReleaseId = (releases: ReleaseSummary[]) => {
  const picked = new Map<string, ReleaseSummary>()

  for (const release of releases) {
    const id = String(release?.id ?? '').trim()
    if (!id) continue

    const current = picked.get(id)
    if (!current) {
      picked.set(id, release)
      continue
    }

    const currentQuality = releaseScore(current) + Number(current.reviewCount ?? 0)
    const candidateQuality = releaseScore(release) + Number(release.reviewCount ?? 0)
    if (candidateQuality >= currentQuality) {
      picked.set(id, release)
    }
  }

  return Array.from(picked.values())
}

const hydrateReleasesWithDetails = async (releases: ReleaseSummary[]) => {
  const unique = dedupeByReleaseId(releases)
  const hydrationTargetIds = new Set(
    unique
      .filter((release) => !release.cover || Number(release.reviewCount ?? 0) <= 0)
      .sort((a, b) => Number(b.popularity ?? 0) - Number(a.popularity ?? 0))
      .slice(0, FEATURED_DETAIL_HYDRATION_LIMIT)
      .map((release) => String(release.id)),
  )

  const hydrated = await Promise.allSettled(
    unique.map(async (release) => {
      const releaseId = String(release?.id ?? '').trim()
      if (!releaseId) return toReleaseSummary(release)

      if (!hydrationTargetIds.has(releaseId)) return toReleaseSummary(release)

      const hasCommunityStats = Number(release.reviewCount ?? 0) > 0
      const hasCover = Boolean(release.cover)
      if (hasCommunityStats && hasCover) return toReleaseSummary(release)

      try {
        const details = await getReleaseDetails(releaseId)
        return toReleaseSummary({
          ...release,
          ...details,
        })
      } catch {
        return toReleaseSummary(release)
      }
    }),
  )

  return dedupeByReleaseId(
    hydrated
      .filter((entry): entry is PromiseFulfilledResult<ReleaseSummary> => entry.status === 'fulfilled')
      .map((entry) => entry.value),
  )
}

const mapDiscogsSearchResults = (results: any[]): ReleaseSummary[] =>
  results
    .map((entry: any) => {
      const normalized = normalizeRelease({
        ...entry,
        id: `r:${entry.id}`,
        title: entry.title,
        artist: entry.artist,
        year: entry.year,
        cover_image: entry.cover_image,
        thumb: entry.thumb,
        genres: entry.genre,
        styles: entry.style,
        labels: entry.label ? [{ name: entry.label }] : undefined,
        formats: entry.format ? [{ name: entry.format }] : undefined,
        uri: entry.uri,
        community: entry.community,
      })
      return normalized ? toReleaseSummary(normalized) : null
    })
    .filter(Boolean) as ReleaseSummary[]

const mapDiscogsCatalogResults = (results: any[], prefix: 'm' | 'r' = 'm'): ReleaseSummary[] =>
  results
    .map((entry: any) => {
      const id = entry.id
      if (!id) return null
      const formatName = Array.isArray(entry.format)
        ? entry.format.filter(Boolean).map(String).join(' / ')
        : String(entry.format ?? '').trim()
      const labelName = Array.isArray(entry.label)
        ? String(entry.label[0] ?? '').trim()
        : String(entry.label ?? '').trim()
      const year = Number(entry.year)
      const normalized = normalizeRelease({
        id: `${prefix}:${id}`,
        title: entry.title,
        artist: entry.artist,
        year: Number.isFinite(year) && year > 0 ? year : null,
        cover_image: entry.cover_image,
        thumb: entry.thumb,
        genres: entry.genre,
        styles: entry.style,
        labels: labelName ? [{ name: labelName }] : undefined,
        formats: formatName ? [{ name: formatName }] : [{ name: 'Album' }],
        uri: entry.uri,
        community: entry.community,
      })
      return normalized ? toReleaseSummary(normalized) : null
    })
    .filter(Boolean) as ReleaseSummary[]

// Homepage discovery needs exactly one request per miss, including on provider errors.
// Omit the album filter here because Billboard also ranks compilations and EPs.
export const findHomepageAlbums = async (artist: string, title: string, year?: number) => {
  const response = await requestDiscogs('/database/search', {
    ...(year ? { year } : { type: 'master' }), artist, release_title: title, per_page: SEARCH_RESULTS_PER_PAGE, page: 1,
  }, { singleAttempt: true })
  const results = response?.results ?? []
  if (!year) return mapDiscogsCatalogResults(results).filter(isReleasedAlbum)
  // New releases can appear before Discogs groups them under a master. Avoid reissues
  // linked to an older master and preserve the release ID for standalone albums.
  const masters = results.filter((item: { type: string }) => item.type === 'master')
  const standalone = results.filter((item: { type: string; master_id?: number }) =>
    item.type === 'release' && !item.master_id)
  return [...mapDiscogsCatalogResults(masters), ...mapDiscogsCatalogResults(standalone, 'r')].filter(isReleasedAlbum)
}

export const normalizeSearchValue = (value = '') =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

// ─── Fuzzy matching utilities ───────────────────────────────────────────────

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length

  const matrix: number[][] = []
  for (let i = 0; i <= a.length; i++) matrix[i] = [i]
  for (let j = 0; j <= b.length; j++) matrix[0][j] = j

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,      // deletion
        matrix[i][j - 1] + 1,      // insertion
        matrix[i - 1][j - 1] + cost // substitution
      )
    }
  }
  return matrix[a.length][b.length]
}

const fuzzyScore = (query: string, candidate: string): number => {
  const q = normalizeSearchValue(query)
  const c = normalizeSearchValue(candidate)
  if (!q || !c) return 0
  if (q === c) return 1

  // Token-level overlap (handles word reordering / partial matches)
  const qTokens = q.split(' ').filter(Boolean)
  const cTokens = c.split(' ').filter(Boolean)
  let tokenMatchScore = 0
  for (const qt of qTokens) {
    let bestTokenDist = qt.length
    for (const ct of cTokens) {
      bestTokenDist = Math.min(bestTokenDist, levenshtein(qt, ct))
    }
    // Normalize: 1 = perfect token match, 0 = completely different
    tokenMatchScore += Math.max(0, 1 - bestTokenDist / Math.max(qt.length, 1))
  }
  tokenMatchScore /= qTokens.length

  // Whole-string Levenshtein similarity
  const dist = levenshtein(q, c)
  const maxLen = Math.max(q.length, c.length)
  const stringSimilarity = 1 - dist / maxLen

  return Math.max(tokenMatchScore, stringSimilarity)
}

const FUZZY_SIMILARITY_THRESHOLD = 0.45

// A transposed title can leave Discogs with no suggestions. Only correct to a known
// recent title, optionally preceded by the exact artist. The corrected search still uses Discogs.
const recentTitleCorrection = async (query: string) => {
  const normalized = normalizeSearchValue(query)
  if (normalized.length < 5) return null
  const albums = await db.select({ name: storedTrendingAlbum.name, artists: storedTrendingAlbum.artists })
    .from(storedTrendingAlbum)
    .where(eq(storedTrendingAlbum.mode, 'recent-popular'))
    .orderBy(desc(storedTrendingAlbum.lastSeenAt))
    .limit(50)
  for (const { name, artists } of albums) {
    const title = normalizeSearchValue(name)
    if (title.length < 5 || !artists[0]) continue
    const prefix = normalizeSearchValue(artists[0]) + ' '
    const input = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized
    if (input.length !== title.length) continue
    for (let i = 0; i < input.length - 1; i++) {
      if (input[i] === title[i]) continue
      if (input.slice(0, i) + input[i + 1] + input[i] + input.slice(i + 2) === title) {
        return `${artists[0]} ${name}`
      }
      break
    }
  }
  return null
}

const fetchFuzzySuggestions = async (sourceQuery: string): Promise<string | null> => {
  const [masterResultsResponse, artistResultsResponse] = await Promise.all([
    requestDiscogs('/database/search', {
      q: sourceQuery,
      per_page: 20,
      type: 'master',
      format: 'album',
    }),
    requestDiscogs('/database/search', {
      q: sourceQuery,
      per_page: 15,
      type: 'artist',
    }),
  ])

  const masterResults = Array.isArray(masterResultsResponse?.results) ? masterResultsResponse.results : []
  const artistResults = Array.isArray(artistResultsResponse?.results) ? artistResultsResponse.results : []
  const results = [...masterResults, ...artistResults]
  if (!results.length) return recentTitleCorrection(sourceQuery)

  let bestCandidate: string | null = null
  let bestScore = 0

  for (const entry of results) {
    const title = typeof entry?.title === 'string' ? stripDiscogsDisambiguation(entry.title) : ''
    const artist = extractMasterArtist(entry)
    const album = extractMasterAlbum(entry)
    const candidates = [title, artist, album].filter(Boolean)

    for (const candidate of candidates) {
      const score = fuzzyScore(sourceQuery, candidate)
      if (score > bestScore && score >= FUZZY_SIMILARITY_THRESHOLD) {
        bestScore = score
        bestCandidate = candidate
      }
    }
  }

  return bestCandidate
}

const toNormalizedTokens = (value: string) => normalizeSearchValue(value).split(' ').filter(Boolean)

const scoreReleaseAgainstQuery = (release: ReleaseSummary, sourceQuery: string) => {
  const normalizedQuery = normalizeSearchValue(sourceQuery)
  const queryTokens = toNormalizedTokens(sourceQuery)
  const normalizedName = normalizeSearchValue(release.name ?? '')
  const normalizedArtists = (release.artists ?? []).map((artist) => normalizeSearchValue(artist)).filter(Boolean)
  const normalizedArtistAlbums = normalizedArtists.map((artist) => `${artist} ${normalizedName}`.trim())
  const albumType = normalizeSearchValue(release.albumType ?? '')

  const nameFuzzy = fuzzyScore(normalizedQuery, normalizedName)
  const bestArtistFuzzy = normalizedArtists.reduce(
    (best, artist) => Math.max(best, fuzzyScore(normalizedQuery, artist)),
    0,
  )
  const bestArtistAlbumFuzzy = normalizedArtistAlbums.reduce(
    (best, artistAlbum) => Math.max(best, fuzzyScore(normalizedQuery, artistAlbum)),
    0,
  )

  const tokenCoverage = queryTokens.length
    ? queryTokens.filter((token) => normalizedName.includes(token) || normalizedArtists.some((artist) => artist.includes(token))).length /
      queryTokens.length
    : 0

  const exactName = normalizedName === normalizedQuery
  const exactArtist = normalizedArtists.includes(normalizedQuery)
  const exactArtistAlbum = normalizedArtistAlbums.includes(normalizedQuery)
  const startsWithMatch =
    normalizedName.startsWith(normalizedQuery) ||
    normalizedArtists.some((artist) => artist.startsWith(normalizedQuery)) ||
    normalizedArtistAlbums.some((artistAlbum) => artistAlbum.startsWith(normalizedQuery))
  const includesMatch =
    normalizedName.includes(normalizedQuery) ||
    normalizedArtists.some((artist) => artist.includes(normalizedQuery)) ||
    normalizedArtistAlbums.some((artistAlbum) => artistAlbum.includes(normalizedQuery))

  let intentScore = Math.max(nameFuzzy * 0.94, bestArtistFuzzy, bestArtistAlbumFuzzy, tokenCoverage * 0.9)
  if (exactName || exactArtist || exactArtistAlbum) intentScore += 0.42
  else if (startsWithMatch) intentScore += 0.22
  else if (includesMatch) intentScore += 0.1

  if (albumType.includes('single') || albumType.includes('ep')) {
    intentScore -= 0.08
  }

  const qualityBoost =
    Math.min(Number(release.popularity ?? 0) / 6000, 0.22) +
    Math.min(Number(release.reviewCount ?? 0) / 250, 0.18) +
    Math.min(Math.max(Number(release.communityRating ?? 0), 0) / 10, 0.12)

  const rankScore = intentScore * 0.84 + qualityBoost * 0.16

  return {
    release,
    intentScore: Math.max(0, Number(intentScore.toFixed(4))),
    rankScore: Number(rankScore.toFixed(4)),
    exact: exactName || exactArtist || exactArtistAlbum,
  }
}

export const buildSmartSearchResults = (
  releases: ReleaseSummary[],
  sourceQuery: string,
  limit = SMART_SEARCH_RESULT_LIMIT,
) => {
  const ranked = dedupeByReleaseId(releases)
    .map((release) => scoreReleaseAgainstQuery(release, sourceQuery))
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.intentScore - a.intentScore ||
      b.rankScore - a.rankScore || releaseScore(b.release) - releaseScore(a.release))

  return {
    data: ranked.slice(0, limit).map((entry) => entry.release),
    bestMatchScore: ranked[0]?.intentScore ?? 0,
    total: ranked.length,
  }
}

const extractMasterArtist = (entry: any) => {
  const fromTitle =
    typeof entry?.title === 'string' && entry.title.includes(' - ') ? entry.title.split(' - ')[0]?.trim() : ''
  const fromArtist = typeof entry?.artist === 'string' ? entry.artist.trim() : ''
  const fromArtistsArray = Array.isArray(entry?.artists)
    ? String(entry.artists[0]?.name ?? entry.artists[0]?.title ?? '').trim()
    : ''
  return stripDiscogsDisambiguation(fromTitle || fromArtist || fromArtistsArray)
}

const extractMasterAlbum = (entry: any) => {
  if (typeof entry?.title !== 'string') return ''
  if (!entry.title.includes(' - ')) return stripDiscogsDisambiguation(entry.title)
  return stripDiscogsDisambiguation(entry.title.split(' - ').slice(1).join(' - ').trim())
}

const getIsoWeekNumber = (date: Date) => {
  const utcDate = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNumber = utcDate.getUTCDay() || 7
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNumber)
  const yearStart = new Date(Date.UTC(utcDate.getUTCFullYear(), 0, 1))
  return Math.ceil((((utcDate.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)
}

const parseReleaseDateValue = (release: ReleaseSummary) => {
  const rawDate = String(release.releaseDate ?? '').trim()
  if (rawDate) {
    const parsed = new Date(rawDate)
    if (!Number.isNaN(parsed.getTime())) return parsed.getTime()

    const yearMonthMatch = rawDate.match(/^(\d{4})-(\d{2})$/)
    if (yearMonthMatch) {
      const parsedMonth = new Date(`${yearMonthMatch[1]}-${yearMonthMatch[2]}-01`)
      if (!Number.isNaN(parsedMonth.getTime())) return parsedMonth.getTime()
    }

    const yearMatch = rawDate.match(/^(\d{4})$/)
    if (yearMatch) {
      return new Date(`${yearMatch[1]}-01-01`).getTime()
    }
  }

  if (Number(release.releaseYear ?? 0) > 0) {
    return new Date(`${release.releaseYear}-01-01`).getTime()
  }

  return 0
}

export const fetchRecentReleaseCandidatesFromDiscogs = async (targetSize = FEATURED_REFRESH_SIZE * 3, options: { hydrate?: boolean } = {}) => {
  const currentDate = new Date()
  const currentYear = currentDate.getFullYear()
  const isoWeek = getIsoWeekNumber(currentDate)
  const rotatingPage = Math.max(1, (isoWeek % 4) + 1)
  const perPage = Math.min(100, Math.max(targetSize * 2, 50))
  const requestPlan = [
    { year: currentYear, pages: [1, rotatingPage, rotatingPage + 1] },
    { year: currentYear - 1, pages: [1, rotatingPage] },
  ]

  // Keep retries serialized; parallel request reservations can overlap after rate-limit backoff.
  const responses = []
  for (const { year, pages } of requestPlan) {
    for (const page of new Set(pages)) {
      responses.push(await requestDiscogs('/database/search', {
        per_page: perPage, page, type: 'release', format: 'album', year,
        sort: 'year', sort_order: 'desc',
      }, { singleAttempt: options.hydrate === false }))
    }
  }

  const normalized = responses.flatMap((response) => mapDiscogsSearchResults(response?.results ?? []))
  const curated = dedupeReleasedAlbums(normalized)
  const now = currentDate.getTime()
  const recentWindowStart = new Date(currentYear - 1, 0, 1).getTime()

  const ranked = curated
    .filter((release) => parseReleaseDateValue(release) >= recentWindowStart || Number(release.releaseYear ?? 0) >= currentYear - 1)
    .sort((a, b) => {
      const dateDiff = parseReleaseDateValue(b) - parseReleaseDateValue(a)
      if (dateDiff !== 0) return dateDiff

      const agePenaltyA = Math.abs(now - parseReleaseDateValue(a))
      const agePenaltyB = Math.abs(now - parseReleaseDateValue(b))
      if (agePenaltyA !== agePenaltyB) return agePenaltyA - agePenaltyB

      return Number(b.popularity ?? 0) - Number(a.popularity ?? 0)
    })

  const candidates = ranked.slice(0, Math.max(targetSize, FEATURED_REFRESH_SIZE))
  return options.hydrate === false ? candidates : hydrateReleasesWithDetails(candidates)
}

const getCachedSearch = async (queryHash: string, normalizedQuery: string) => {
  const rows = await db
    .select()
    .from(searchCacheTable)
    .where(or(
      eq(searchCacheTable.queryHash, queryHash),
      eq(searchCacheTable.normalizedQuery, normalizedQuery),
    ))
    .orderBy(desc(searchCacheTable.refreshedAt))
  return selectStoredSearchCache(rows, queryHash, normalizedQuery)
}

// Homepage jobs use stored searches in one database round trip rather than fan out
// into the interactive search pipeline (paging, fuzzy matching and detail hydration).
export const getStoredSearchResults = async (queries: string[]): Promise<Map<string, ReleaseSummary[]>> => {
  const normalized = Array.from(new Set(queries.map(normalizeCacheQuery).filter(Boolean)))
  if (!normalized.length) return new Map()
  const hashes = normalized.map(createQueryHash)
  const rows = await db.select().from(searchCacheTable)
    .where(or(inArray(searchCacheTable.queryHash, hashes), inArray(searchCacheTable.normalizedQuery, normalized)))
    .orderBy(desc(searchCacheTable.refreshedAt))
  return new Map(queries.map((query) => {
    const key = normalizeCacheQuery(query)
    const cached = selectStoredSearchCache(rows, createQueryHash(key), key)
    return [query, toReleaseSummaryArray(cached?.payload)]
  }))
}

const upsertSearchCache = async (queryHash: string, normalizedQuery: string, payload: ReleaseSummary[]) => {
  const now = new Date()
  const expiresAt = new Date(now.getTime() + SEARCH_DB_CACHE_WINDOW)

  await db
    .insert(searchCacheTable)
    .values({
      queryHash,
      normalizedQuery,
      payload,
      expiresAt,
      refreshedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: searchCacheTable.queryHash,
      set: {
        normalizedQuery,
        payload,
        expiresAt,
        refreshedAt: now,
        updatedAt: now,
      },
    })
}

// Page both catalogs independently. A master and a pressing can share a numeric ID.
const fetchCatalogPage = async (q: string, type: 'master' | 'release', page: number, total?: number) => {
  const start = (page - 1) * SEARCH_RESULTS_PER_PAGE
  if (total != null && start >= total) return { results: [], total }
  const response = await requestDiscogs('/database/search', { q, type, page, per_page: SEARCH_RESULTS_PER_PAGE })
  if (!Array.isArray(response?.results)) throw new Error('Invalid Discogs search response')
  const results: { master_id?: number }[] = response.results
  const pages = Number(response.pagination?.pages)
  const items = Number(response.pagination?.items)
  const count = Number.isSafeInteger(items) && items >= start + results.length
    ? items : Number.isSafeInteger(pages) && pages > page ? pages * SEARCH_RESULTS_PER_PAGE : start + results.length
  return { results, total: count }
}

const loadSearchBatch = async (query: string, page = 1, counts?: SearchCounts): Promise<SearchBatch> => {
  // User queries reject control characters, so page keys cannot collide with literal searches.
  const key = (page === 1 ? '' : `\u001f${page}:`) + normalizeCacheQuery(query)
  const hash = createQueryHash(key)
  const cached = await getCachedSearch(hash, key)
  // Keep the stored album array readable by homepage jobs. Only the first row carries paging metadata.
  const first = cached?.payload[0] as (ReleaseSummary & { searchCounts?: SearchCounts }) | undefined
  const stored = toReleaseSummaryArray(cached?.payload)
  const fallback = { data: stored, counts: first?.searchCounts ?? { masters: stored.length, releases: 0 } }
  if (first?.searchCounts && shouldServeStoredSearchCache(cached)) return fallback

  const existing = searchRefreshInFlight.get(hash)
  if (existing) return existing
  const refresh = (async () => {
    try {
      const masters = await fetchCatalogPage(query, 'master', page, counts?.masters)
      const releases = await fetchCatalogPage(query, 'release', page, counts?.releases)
      const catalog = [
        ...mapDiscogsCatalogResults(masters.results),
        ...mapDiscogsCatalogResults(releases.results.filter(item => !item.master_id), 'r'),
      ]
      // Keep individual pressings reachable without crowding out distinct albums.
      const editions = releases.results.filter(item => item.master_id)
      const data = [
        ...buildSmartSearchResults(catalog, query, catalog.length).data,
        ...mapDiscogsCatalogResults(editions, 'r'),
      ]
      if (!data.length && stored.length) return fallback
      const totals = { masters: masters.total, releases: releases.total }
      if (data.length) {
        const head = { ...data[0], searchCounts: totals }
        await upsertSearchCache(hash, key, [head, ...data.slice(1)])
      }
      return { data, counts: totals }
    } catch (error) {
      if (!stored.length) throw error
      console.warn('[search] refresh failed; serving stored results', error instanceof Error ? error.message : String(error))
      return fallback
    }
  })()
  searchRefreshInFlight.set(hash, refresh)
  return refresh.finally(() => searchRefreshInFlight.delete(hash))
}

export interface SearchResult {
  data: ReleaseSummary[]
  correctedQuery?: string
  hasMore?: boolean
  nextOffset?: number | null
  total?: number
}

type SearchOptions = {
  limit?: number
  offset?: number
}

const clampSearchLimit = (value: unknown) => {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return SMART_SEARCH_RESULT_LIMIT
  return Math.min(Math.max(Math.round(numeric), 1), MAX_SEARCH_PAGE_SIZE)
}

const pageSearchBatch = async (query: string, first: SearchBatch, limit: number, offset: number): Promise<SearchResult> => {
  const { masters, releases } = first.counts
  const total = masters + releases
  if (offset >= total) return { data: [], total, hasMore: false, nextOffset: null }

  // Each paired page consumes up to 50 entries from each catalog until one runs out.
  const consumed = (pages: number) => Math.min(masters, pages * SEARCH_RESULTS_PER_PAGE) +
    Math.min(releases, pages * SEARCH_RESULTS_PER_PAGE)
  // The offset must fit both the combined capacity and the larger catalog after the smaller ends.
  const page = 1 + Math.max(
    Math.floor(offset / (2 * SEARCH_RESULTS_PER_PAGE)),
    Math.floor((offset - Math.min(masters, releases)) / SEARCH_RESULTS_PER_PAGE),
  )
  const batch = page === 1 ? first : await loadSearchBatch(query, page, first.counts)
  const start = offset - consumed(page - 1)
  const data = batch.data.slice(start, start + limit)
  const next = start + data.length >= batch.data.length ? consumed(page) : offset + data.length
  return { data, total, hasMore: next < total, nextOffset: next < total ? next : null }
}

// Editions follow ranked albums, so a close match can occur anywhere in the batch.
const searchMatchScore = (batch: SearchBatch, query: string) => {
  let best = 0
  for (const release of batch.data) {
    best = Math.max(best, scoreReleaseAgainstQuery(release, query).intentScore)
    if (best >= SMART_SEARCH_CLOSE_MATCH_THRESHOLD) break
  }
  return best
}

export const searchReleases = async (query: string, options: SearchOptions = {}): Promise<SearchResult> => {
  const trimmed = query?.trim()
  if (!trimmed) return { data: [] }

  const limit = clampSearchLimit(options.limit)
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0))

  try {
    const results = await loadSearchBatch(trimmed)
    const score = searchMatchScore(results, trimmed)
    if (score < SMART_SEARCH_CLOSE_MATCH_THRESHOLD) {
      try {
        const corrected = await fetchFuzzySuggestions(trimmed)
        if (corrected && normalizeSearchValue(corrected) !== normalizeSearchValue(trimmed)) {
          const correctedResults = await loadSearchBatch(corrected)
          if (searchMatchScore(correctedResults, corrected) > score) {
            return { ...await pageSearchBatch(corrected, correctedResults, limit, offset), correctedQuery: corrected }
          }
        }
      } catch (error) {
        if (!results.data.length) throw error
        console.warn('[search] suggestions unavailable', error instanceof Error ? error.message : String(error))
      }
    }
    return await pageSearchBatch(trimmed, results, limit, offset)
  } catch (error) {
    console.error('[search] refresh failed', error instanceof Error ? error.message : String(error))
    throw new Error('Search unavailable right now. Please try again shortly.')
  }
}

// Discogs summaries merge genres and styles. A shared style is more specific than "Rock".
const broadGenres = new Set([
  'blues', 'brass military', 'children s', 'classical', 'electronic', 'folk world country',
  'funk soul', 'hip hop', 'jazz', 'latin', 'non music', 'pop', 'reggae', 'rock', 'stage screen',
])
const tagWeight = (tag: string) => broadGenres.has(tag) ? 1 : 3
const candidateCache = new LRUCache<string, ReleaseSummary[]>({ max: 100, ttl: 1000 * 60 * 30 })

// Positive-rating cosine similarity, discounted when only a few people liked both albums.
// The unique (userId, albumId) index makes each shared rating pair one distinct listener.
const communityMatches = async (id: string) => {
  const { rows } = await db.execute(sql`
    with fans as (
      select "userId" from ${userRating} where "albumId" = ${id} and rating >= 4
    ), pairs as (
      select r."albumId", count(*)::float8 as overlap
      from fans join ${userRating} r using ("userId")
      where r.rating >= 4 and r."albumId" <> ${id}
      group by r."albumId" having count(*) >= 3
      order by overlap desc, r."albumId" limit 50
    )
    select p."albumId", c.payload - 'tracks' as album,
      p.overlap / sqrt((select count(*) from fans)::float8 *
        (select count(*) from ${userRating} where "albumId" = p."albumId" and rating >= 4))
        * p.overlap / (p.overlap + 3) as affinity
    from pairs p left join ${releaseCacheTable} c on c."releaseId" = p."albumId"
      and jsonb_typeof(c.payload) = 'object' and c."expiresAt" > now()
      and c."refreshedAt" > ${new Date(Date.now() - DISCOGS_CACHE_MAX_AGE_MS).toISOString()}::timestamptz
  `)
  const scores = new Map<string, number>()
  const albums: ReleaseSummary[] = []
  for (const row of rows) {
    const album = toReleaseDetails(row.album)
    scores.set(String(row.albumId), Number(row.affinity))
    if (album && album.id === row.albumId && /^(?:[mr]:)?[0-9]+$/.test(album.id) && !/\b(single|ep)\b/i.test(album.albumType)) {
      albums.push(toReleaseSummary(album))
    }
  }
  return { scores, albums }
}

const knownArtist = (name: string) => name && !['unknown artist', 'various', 'various artists'].includes(name)

export const rankSimilarAlbums = (seed: ReleaseSummary, candidates: ReleaseSummary[], scores = new Map<string, number>()) => {
  const tags = new Set(seed.genres.map(normalizeSearchValue).filter(Boolean))
  const artist = normalizeSearchValue(seed.artists[0])
  const credits = new Set(seed.artists.map(normalizeSearchValue).filter(knownArtist))
  const eligible = dedupeReleasedAlbums(dedupeByReleaseId(candidates))
    .filter(album => album.id !== seed.id && !(normalizeSearchValue(album.artists[0]) === artist &&
      cleanAlbumName(album) === cleanAlbumName(seed)))

  // Transfer affinity to other records by the artist without counting the same record twice.
  const relatedArtists = new Map<string, { id: string; affinity: number }>()
  for (const album of eligible) {
    const key = normalizeSearchValue(album.artists[0])
    const affinity = scores.get(album.id) ?? 0
    if (knownArtist(key) && affinity > (relatedArtists.get(key)?.affinity ?? 0)) {
      relatedArtists.set(key, { id: album.id, affinity })
    }
  }

  const ranked = eligible.map(album => {
    const other = new Set(album.genres.map(normalizeSearchValue).filter(Boolean))
    let shared = 0
    let union = 0
    for (const tag of new Set([...tags, ...other])) {
      union += tagWeight(tag)
      if (tags.has(tag) && other.has(tag)) shared += tagWeight(tag)
    }
    const community = scores.get(album.id) ?? 0
    const related = relatedArtists.get(normalizeSearchValue(album.artists[0]))
    const sharedCredit = album.artists.some(name => credits.has(normalizeSearchValue(name)))
    const affinity = sharedCredit ? 1 : related && related.id !== album.id ? related.affinity : 0
    const distance = seed.releaseYear && album.releaseYear ? Math.abs(seed.releaseYear - album.releaseYear) : Infinity
    const novelty = album.popularity > 0 ? 1 / (1 + album.popularity / 1000) : 0
    const score = 0.40 * shared / (union || 1) + 0.30 * community + 0.15 * affinity +
      0.10 / (1 + distance / 5) + 0.05 * novelty
    return { album, score, related: shared > 0 || community > 0 || affinity > 0 }
  })
    .filter(entry => entry.related)
    .sort((a, b) => b.score - a.score || b.album.popularity - a.album.popularity || a.album.id.localeCompare(b.album.id))

  const seen = new Set<string>()
  return ranked.filter(({ album }) => {
    const key = normalizeSearchValue(album.artists[0])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 6).map(entry => entry.album)
}

const catalogCandidates = async (filter: { genre?: string; style?: string; artist?: string }) => {
  const key = JSON.stringify(filter)
  const cached = candidateCache.get(key)
  if (cached) return cached
  const response = await requestDiscogs('/database/search', {
    ...filter, type: 'master', format: 'album', per_page: SEARCH_RESULTS_PER_PAGE,
    sort: 'have', sort_order: 'desc',
  })
  const candidates = mapDiscogsCatalogResults(response.results)
  if (candidates.length) candidateCache.set(key, candidates)
  return candidates
}

export const getSimilarAlbums = async (id: string) => {
  const seed = await getReleaseDetails(id)
  const styles = seed.genres.filter(tag => !broadGenres.has(normalizeSearchValue(tag)))
  const genre = seed.genres.find(tag => broadGenres.has(normalizeSearchValue(tag)))
  const filters = styles.slice(0, 2).map(style => ({ genre, style }))
  const sources = filters.map(catalogCandidates)
  if (genre && sources.length < 2) sources.push(catalogCandidates({ genre }))
  if (!sources.length && knownArtist(normalizeSearchValue(seed.artists[0]))) {
    sources.push(catalogCandidates({ artist: seed.artists[0] }))
  }
  const [community, catalog] = await Promise.all([
    communityMatches(id).catch(error => {
      console.warn('[similar albums] rating lookup failed', error instanceof Error ? error.message : String(error))
      return { scores: new Map<string, number>(), albums: [] }
    }),
    Promise.allSettled(sources),
  ])
  const candidates = catalog.flatMap(result => {
    if (result.status === 'fulfilled') return result.value
    const error = result.reason
    console.warn('[similar albums] catalog search failed', error instanceof Error ? error.message : String(error))
    return []
  })
  let similar = rankSimilarAlbums(seed, [...candidates, ...community.albums], community.scores)
  if (!similar.length && genre && filters.length === 2) {
    similar = rankSimilarAlbums(seed, await catalogCandidates({ genre }), community.scores)
  }
  const failed = catalog.find(result => result.status === 'rejected')
  if (failed && !similar.length) throw failed.reason
  return similar
}

export const getReleaseDetails = async (releaseId: string): Promise<ReleaseDetails> => {
  if (!releaseId) throw new Error('Release id missing')

  const memoryCached = releaseMemoryCache.get(releaseId)
  if (memoryCached) return memoryCached

  try {
    const cached = await getCachedReleaseDetails(releaseId)
    if (cached) {
      releaseMemoryCache.set(releaseId, cached)
      return cached
    }
  } catch {
    // Fall through to a live fetch.
  }

  const inFlight = releaseRequestsInFlight.get(releaseId)
  if (inFlight) return inFlight

  const fetchPromise = (async () => {
    // Ids are prefixed "m:" (master) or "r:" (release).
    const isMaster = releaseId.startsWith('m:')
    const isRelease = releaseId.startsWith('r:')
    const cleanId = isMaster || isRelease ? releaseId.slice(2) : releaseId

    const normalizeAndCache = (payload: any, fallbackTrackCount = 0) => {
      const normalized = normalizeRelease(payload, fallbackTrackCount)
      if (!normalized) throw new Error('Unable to normalize release')
      normalized.id = releaseId
      releaseMemoryCache.set(releaseId, normalized)
      void upsertReleaseDetailsCache(normalized).catch(() => {})
      return normalized
    }

    try {
      if (isMaster) {
        const master = await requestDiscogs(`/masters/${cleanId}`)
        const mainReleaseId = String(master?.main_release ?? '').trim()
        if (mainReleaseId) {
          try {
            const mainRelease = await requestDiscogs(`/releases/${mainReleaseId}`)
            return normalizeAndCache(mainRelease, mainRelease.tracklist?.length)
          } catch { /* fallback to master */ }
        }
        return normalizeAndCache({ ...master, id: master.id, title: master.title, tracklist: master.tracklist ?? [] })
      }

      const response = await requestDiscogs(`/releases/${cleanId}`)
      return normalizeAndCache(response, response.tracklist?.length)
    } catch (error) {
      if (isRelease) throw error
      const message = error instanceof Error ? error.message : ''
      if (!message.includes('404') && !isMaster) throw error

      try {
        const master = await requestDiscogs(`/masters/${cleanId}`)
        const mainReleaseId = String(master?.main_release ?? '').trim()
        if (mainReleaseId) {
          const mainRelease = await requestDiscogs(`/releases/${mainReleaseId}`)
          return normalizeAndCache(mainRelease, mainRelease.tracklist?.length)
        }
        return normalizeAndCache({ ...master, id: master.id, title: master.title, tracklist: master.tracklist ?? [] })
      } catch {
        throw error
      }
    }
  })()

  releaseRequestsInFlight.set(releaseId, fetchPromise)

  try {
    return await fetchPromise
  } finally {
    releaseRequestsInFlight.delete(releaseId)
  }
}
