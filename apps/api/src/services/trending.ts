import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm'

import type { ReleaseSummary } from '../core/types'

import { normalizeName } from './artistImages'
import { fetchBillboard200Albums, fetchRecentAppleAlbums, isRecentReleaseDate, type ChartAlbum } from './charts'
import { db } from '../core/db'
import {
  findHomepageAlbums,
  getReleaseDetails,
  getStoredSearchResults,
} from './discogs'
import { env } from '../core/env'
import { storedTrendingAlbum } from '../core/schema'

type StoredMode = 'featured' | 'recent-popular'

const DEFAULT_MODE: StoredMode = 'featured'
const MAX_LIMIT = 50
const DEFAULT_SNAPSHOT_LIMIT = 24
const MINIMAL_SNAPSHOT_LIMIT = 6
const HOME_RELEASE_DETAILS_PREWARM_LIMIT = env.HOME_RELEASE_DETAILS_PREWARM_LIMIT
const storedRefreshInFlight = new Map<StoredMode, Promise<{ refreshedAt: Date; insertedOrUpdated: number; data: ReleaseSummary[] }>>()

export const isStoredTrendingTableMissingError = (error: unknown) => {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  return code === '42P01' || message.includes('relation "stored_trending_album" does not exist')
}

const clampLimit = (value: number, fallback = 24) => {
  const safe = Number.isFinite(value) ? value : fallback
  return Math.min(Math.max(Math.round(safe), 1), MAX_LIMIT)
}

const getSnapshotTargetLimit = (requestedLimit: number, mode: StoredMode) =>
  mode !== 'featured' && env.HOMEPAGE_REFRESH_MINIMAL
    ? clampLimit(requestedLimit, MINIMAL_SNAPSHOT_LIMIT)
    : Math.max(clampLimit(requestedLimit), DEFAULT_SNAPSHOT_LIMIT)

const prewarmReleaseDetails = async (releases: ReleaseSummary[], limit = HOME_RELEASE_DETAILS_PREWARM_LIMIT) => {
  const targetSize = Math.max(0, Math.round(limit))
  if (!targetSize) return

  const releaseIds = releases
    .map((release) => String(release.id ?? '').trim())
    .filter(Boolean)
    .slice(0, targetSize)

  if (!releaseIds.length) return

  await Promise.allSettled(releaseIds.map((releaseId) => getReleaseDetails(releaseId)))
}

const normalizeRelease = (release: ReleaseSummary): ReleaseSummary => ({
  id: String(release.id ?? '').trim(),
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
})

type AlbumTarget = { name: string; artist: string; releaseDate?: string; rank?: number }

// Billboard credits multi-artist soundtracks to "Soundtrack", Discogs to "Various".
const catalogArtist = (artist: string) => /^(soundtrack|various artists)$/i.test(artist) ? 'Various' : artist
const catalogTitle = (name: string) => name.replace(/\s+\((?:soundtrack|ep)\)$/i, '')

const pickBestDiscogsMatch = (results: ReleaseSummary[], target: AlbumTarget) => {
  const title = normalizeName(catalogTitle(target.name))
  const artist = normalizeName(catalogArtist(target.artist))
  if (!title || !artist) return null
  return results.filter((release) => {
    if (!release.id || normalizeName(catalogTitle(release.name)) !== title ||
        normalizeName(catalogArtist(release.artists[0] ?? '')) !== artist) return false
    if (target.releaseDate && Number(release.releaseYear) !== Number(target.releaseDate.slice(0, 4))) return false
    const format = String(release.albumType ?? '')
    if (/\b(single|sampler|promo|unofficial|test pressing|advance)\b/i.test(format)) return false
    return target.rank !== undefined || !/\bEP\b/i.test(format) || /\(EP\)$/i.test(target.name)
  }).sort((a, b) => target.releaseDate ? a.id.localeCompare(b.id) : b.popularity - a.popularity)[0] ?? null
}

const lookupAlbum = async (target: AlbumTarget) => {
  const year = target.releaseDate ? Number(target.releaseDate.slice(0, 4)) : undefined
  const results = await findHomepageAlbums(catalogArtist(target.artist), catalogTitle(target.name), year)
  return pickBestDiscogsMatch(results, target)
}

// Reserve room for Recent Releases, database reads/writes, cleanup and disc art on the 50-request Worker.
const CHART_LOOKUPS = 14
const RECENT_LOOKUPS = 9

type SearchLookup = (query: string) => Promise<{ data: ReleaseSummary[] }>

export const matchBillboardAlbums = async (
  chartAlbums: ChartAlbum[],
  search: SearchLookup,
  limit = 12,
  lookup?: typeof lookupAlbum,
) => {
  const matches = new Map<string, ReleaseSummary>()
  let remaining = CHART_LOOKUPS
  for (const album of chartAlbums) {
    if (matches.size >= limit) break
    try {
      const result = await search(`${album.artist} ${album.name}`.trim())
      let match = pickBestDiscogsMatch(result.data, album)
      if (!match && lookup && remaining > 0) {
        remaining--
        match = await lookup(album)
      }
      if (match && !matches.has(match.id)) matches.set(match.id, { ...match, chartRank: album.rank })
    } catch (error) {
      console.warn('[homepage] chart lookup failed', album.rank, error instanceof Error ? error.message : String(error))
    }
  }
  return [...matches.values()]
}

const getMostHappeningAlbums = async (limit: number) => {
  const chart = await fetchBillboard200Albums(Math.min(limit * 2, 50))
  const [previous, cached] = await Promise.all([
    loadStoredFeaturedSection('featured', MAX_LIMIT),
    getStoredSearchResults(chart.map(({ artist, name }) => `${artist} ${name}`.trim())).catch((error) => {
      console.warn('[homepage] chart search cache unavailable', error instanceof Error ? error.message : String(error))
      return new Map<string, ReleaseSummary[]>()
    }),
  ])
  // Reuse a previous identity only when it matches a row on the new chart. Never backfill ranks
  // with unrelated popular releases. A failed/empty refresh leaves lastSeenAt unchanged.
  return matchBillboardAlbums(chart, async (query) => ({ data: [...previous, ...(cached.get(query) ?? [])] }), limit, lookupAlbum)
}

const recentByDate = (albums: ReleaseSummary[], limit: number, now = Date.now()) => {
  const dated = albums.filter((album): album is ReleaseSummary & { releaseDate: string } =>
    isRecentReleaseDate(album.releaseDate, now) && album.releaseYear === Number(album.releaseDate.slice(0, 4)))
  dated.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))
  const unique = new Map<string, ReleaseSummary>()
  const titles = new Set<string>()
  for (const album of dated) {
    const key = `${normalizeName(album.artists[0] ?? '')}::${normalizeName(album.name)}`
    if (unique.has(album.id) || titles.has(key)) continue
    unique.set(album.id, album)
    titles.add(key)
    if (unique.size >= limit) break
  }
  return [...unique.values()]
}

const selectRecentReleaseSnapshot = async (limit: number, fill: boolean) => {
  const now = Date.now()
  const previous = await loadStoredFeaturedSection('recent-popular', MAX_LIMIT)
  const albums = await fetchRecentAppleAlbums(now, fill || previous.length < limit)
  if (!albums.length) return []

  // Several Apple editions can resolve to one Discogs master. Keep its newest catalog date.
  const dates = new Map<string, string>()
  const pending = []
  for (const album of albums) {
    const existing = pickBestDiscogsMatch(previous, album)
    if (!existing) pending.push(album)
    else if (album.releaseDate > (dates.get(existing.id) ?? '')) dates.set(existing.id, album.releaseDate)
  }
  const reused = previous.map(album => ({ ...album, releaseDate: dates.get(album.id) ?? album.releaseDate }))

  // Always try the newest titles first. Rotate the remaining slots every scheduled run
  // so unresolved titles cannot exhaust the Worker budget indefinitely.
  const priority = pending.slice(0, 4)
  const rest = pending.slice(4)
  const slots = RECENT_LOOKUPS - priority.length
  const start = rest.length ? (Math.floor(now / (6 * 3600000)) * slots) % rest.length : 0
  // Only the standalone Bun refresh can scan beyond the Worker subrequest budget.
  const candidates = fill ? pending : [...priority, ...rest.slice(start), ...rest.slice(0, start)].slice(0, RECENT_LOOKUPS)
  const matches: ReleaseSummary[] = []
  let failures = 0
  for (const album of candidates) {
    if (fill && matches.length + reused.length >= limit) {
      const full = recentByDate([...matches, ...reused], limit, now)
      if (full.length === limit && full[limit - 1].releaseDate! >= album.releaseDate) break
    }
    try {
      const match = await lookupAlbum(album)
      if (match) matches.push({ ...match, releaseDate: album.releaseDate })
    } catch (error) {
      failures++
      console.warn('[homepage] recent lookup failed', album.name, error instanceof Error ? error.message : String(error))
    }
  }
  if (failures && failures === candidates.length) throw new Error('All recent album lookups failed')
  return recentByDate([...matches, ...reused], limit, now)
}

// Filter the entire input under the lock, including new albums that would bypass ON CONFLICT.
const featuredRowsIfCurrent = (rows: (typeof storedTrendingAlbum.$inferInsert)[], startedAt: string) => {
  const columns = Object.values(getTableColumns(storedTrendingAlbum)).map(column => sql.identifier(column.name))
  // Keep PostgreSQL's microseconds even when two Workers start in the same millisecond.
  const payload = JSON.stringify(rows.map(row => ({ ...row, lastSeenAt: startedAt })))
  return sql`
    select ${sql.join(columns, sql`, `)}
    from jsonb_populate_recordset(null::${storedTrendingAlbum}, ${payload}::text::jsonb)
    where not exists (
      select 1 from ${storedTrendingAlbum}
      where ${storedTrendingAlbum.mode} = 'featured' and ${storedTrendingAlbum.lastSeenAt} >= ${startedAt}::timestamptz
    )
  `
}

const upsertStoredSnapshot = async (mode: StoredMode, snapshot: ReleaseSummary[], startedAt?: string) => {
  if (mode === 'featured' && !startedAt) throw new Error('Missing chart refresh start time')
  const refreshedAt = startedAt ? new Date(startedAt) : new Date()

  if (!snapshot.length) {
    throw new Error(`Homepage refresh returned no albums for ${mode}; preserving the stored snapshot.`)
  }

  const rows = snapshot.map((release, index) => {
    const normalized = normalizeRelease(release)
    return {
      mode,
      albumId: normalized.id,
      rank: mode === 'featured' && release.chartRank ? release.chartRank - 1 : index,
      name: normalized.name,
      artists: normalized.artists,
      releaseDate: normalized.releaseDate,
      releaseYear: normalized.releaseYear,
      cover: normalized.cover,
      totalTracks: normalized.totalTracks,
      albumType: normalized.albumType,
      label: normalized.label,
      popularity: normalized.popularity,
      externalUrls: normalized.external_urls,
      genres: normalized.genres,
      communityRating: normalized.communityRating,
      reviewCount: normalized.reviewCount,
      firstSeenAt: refreshedAt,
      lastSeenAt: refreshedAt,
      createdAt: refreshedAt,
      updatedAt: refreshedAt,
    }
  })

  const insert = db.insert(storedTrendingAlbum)
  const pending = startedAt
    ? insert.select(featuredRowsIfCurrent(rows, startedAt))
    : insert.values(rows)
  const save = pending
    .onConflictDoUpdate({
      target: [storedTrendingAlbum.mode, storedTrendingAlbum.albumId],
      set: {
        rank: sql.raw(`excluded."${storedTrendingAlbum.rank.name}"`),
        name: sql.raw(`excluded."${storedTrendingAlbum.name.name}"`),
        artists: sql.raw(`excluded."${storedTrendingAlbum.artists.name}"`),
        releaseDate: sql.raw(`excluded."${storedTrendingAlbum.releaseDate.name}"`),
        releaseYear: sql.raw(`excluded."${storedTrendingAlbum.releaseYear.name}"`),
        cover: sql.raw(`excluded."${storedTrendingAlbum.cover.name}"`),
        totalTracks: sql.raw(`excluded."${storedTrendingAlbum.totalTracks.name}"`),
        albumType: sql.raw(`excluded."${storedTrendingAlbum.albumType.name}"`),
        label: sql.raw(`excluded."${storedTrendingAlbum.label.name}"`),
        popularity: sql.raw(`excluded."${storedTrendingAlbum.popularity.name}"`),
        externalUrls: sql.raw(`excluded."${storedTrendingAlbum.externalUrls.name}"`),
        genres: sql.raw(`excluded."${storedTrendingAlbum.genres.name}"`),
        communityRating: sql.raw(`excluded."${storedTrendingAlbum.communityRating.name}"`),
        reviewCount: sql.raw(`excluded."${storedTrendingAlbum.reviewCount.name}"`),
        lastSeenAt: sql`excluded."lastSeenAt"`,
        updatedAt: refreshedAt,
      },
    })

  if (startedAt) {
    // Serialize scheduled and manual refreshes across Workers. Neon runs the batch in one transaction.
    const [, saved] = await db.batch([
      db.execute(sql`select pg_advisory_xact_lock(750014)`),
      save.returning({ id: storedTrendingAlbum.albumId }),
      // Only the winning generation may prune older rows.
      db.delete(storedTrendingAlbum).where(and(
        eq(storedTrendingAlbum.mode, mode),
        sql`${storedTrendingAlbum.lastSeenAt} < ${startedAt}::timestamptz`,
        sql`(select max("lastSeenAt") from ${storedTrendingAlbum} where mode = ${mode}) = ${startedAt}::timestamptz`,
      )),
    ])
    if (!saved.length) {
      const { data, refreshedAt } = await loadStoredSnapshot(mode, MAX_LIMIT)
      if (!refreshedAt) throw new Error('Superseding chart is unavailable')
      return { data, refreshedAt, insertedOrUpdated: 0 }
    }
  } else {
    await save
  }

  return { refreshedAt, insertedOrUpdated: snapshot.length, data: snapshot }
}

export const loadStoredFeaturedSection = async (mode: StoredMode, limit: number) =>
  (await loadStoredSnapshot(mode, limit)).data

const loadStoredSnapshot = async (mode: StoredMode, limit: number) => {
  try {
    const safeLimit = clampLimit(limit)
    const latestSnapshot = db
      .select({
        lastSeenAt: sql<Date | null>`max(${storedTrendingAlbum.lastSeenAt})`,
      })
      .from(storedTrendingAlbum)
      .where(eq(storedTrendingAlbum.mode, mode))

    const rows = await db
      .select()
      .from(storedTrendingAlbum)
      .where(and(eq(storedTrendingAlbum.mode, mode), eq(storedTrendingAlbum.lastSeenAt, latestSnapshot)))
      .orderBy(asc(storedTrendingAlbum.rank))
      .limit(mode === 'featured' ? safeLimit : MAX_LIMIT)

    const data = rows.map(
      (row): ReleaseSummary => ({
        id: row.albumId,
        ...(mode === 'featured' ? { chartRank: row.rank + 1 } : {}),
        name: row.name,
        artists: Array.isArray(row.artists) ? row.artists : [],
        releaseDate: row.releaseDate ?? null,
        releaseYear: row.releaseYear ?? null,
        cover: row.cover,
        totalTracks: row.totalTracks,
        albumType: row.albumType,
        label: row.label ?? undefined,
        popularity: row.popularity,
        external_urls: row.externalUrls ?? {},
        genres: Array.isArray(row.genres) ? row.genres : [],
        communityRating: Number(row.communityRating ?? 0),
        reviewCount: row.reviewCount,
      }),
    )
    return {
      data: mode === 'featured' ? data : recentByDate(data, safeLimit),
      refreshedAt: rows[0]?.lastSeenAt,
    }
  } catch (error) {
    if (isStoredTrendingTableMissingError(error)) {
      return { data: [], refreshedAt: undefined }
    }
    throw error
  }
}

export const refreshStoredTrendingAlbums = async (mode: StoredMode = DEFAULT_MODE, limit = 24, options: { prewarm?: boolean; fill?: boolean } = {}) => {
  const existing = storedRefreshInFlight.get(mode)
  if (existing) return existing

  const targetLimit = getSnapshotTargetLimit(limit, mode)
  const refreshPromise = (async () => {
    // Use one clock across Workers and capture the generation before any provider calls.
    const startedAt = mode === 'featured'
      ? (await db.execute<{ started_at: string }>(sql`select clock_timestamp()::text as started_at`)).rows[0].started_at
      : undefined
    const snapshot = mode === 'featured'
      ? await getMostHappeningAlbums(targetLimit)
      : await selectRecentReleaseSnapshot(targetLimit, options.fill === true)
    const result = await upsertStoredSnapshot(mode, snapshot, startedAt)
    if (result.insertedOrUpdated && options.prewarm !== false && (mode === 'featured' || !env.HOMEPAGE_REFRESH_MINIMAL)) {
      void prewarmReleaseDetails(result.data).catch(() => {
        // Ignore detail prewarm failures so snapshot refresh still succeeds.
      })
    }
    return result
  })()

  storedRefreshInFlight.set(mode, refreshPromise)
  return refreshPromise.finally(() => {
    storedRefreshInFlight.delete(mode)
  })
}

export const refreshStoredHomeAlbums = async (params?: { happeningLimit?: number; recentLimit?: number }) => {
  const defaultLimit = env.HOMEPAGE_REFRESH_MINIMAL ? MINIMAL_SNAPSHOT_LIMIT : 24
  const happeningLimit = clampLimit(params?.happeningLimit ?? defaultLimit, defaultLimit)
  const recentLimit = clampLimit(params?.recentLimit ?? defaultLimit, defaultLimit)

  // Attempt both sections, even when one provider or database operation fails.
  const mostHappening = await refreshStoredTrendingAlbums('featured', happeningLimit, { prewarm: false })
    .then((value) => ({ value, error: null }))
    .catch((error: unknown) => ({ value: null, error }))
  const recentReleases = await refreshStoredTrendingAlbums('recent-popular', recentLimit, { prewarm: false })
    .then((value) => ({ value, error: null }))
    .catch((error: unknown) => ({ value: null, error }))

  if (!mostHappening.value || !recentReleases.value) {
    const failures = [
      !mostHappening.value ? { mode: 'featured', error: mostHappening.error } : null,
      !recentReleases.value ? { mode: 'recent-popular', error: recentReleases.error } : null,
    ].filter((failure) => failure !== null)
    throw new AggregateError(
      failures.map(({ error }) => error),
      failures.map(({ mode, error }) => `${mode}: ${error instanceof Error ? error.message : String(error)}`).join('; '),
    )
  }

  return {
    mostHappening: mostHappening.value,
    recentReleases: recentReleases.value,
  }
}
