import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm'

import type { ReleaseSummary } from '../core/types'

import { normalizeName } from './artistImages'
import { fetchBillboard200Albums, fetchRecentAppleAlbums, type ChartAlbum } from './charts'
import { db } from '../core/db'
import {
  fetchRecentReleaseCandidatesFromDiscogs,
  findHomepageMasters,
  getReleaseDetails,
  getStoredSearchResults,
  searchReleases,
} from './discogs'
import { env } from '../core/env'
import { getTopSearchQueries } from './searchSignals'
import { storedTrendingAlbum } from '../core/schema'

type StoredMode = 'featured' | 'recent-popular'

const DEFAULT_MODE: StoredMode = 'featured'
const MAX_LIMIT = 50
const DEFAULT_SNAPSHOT_LIMIT = 24
const MINIMAL_SNAPSHOT_LIMIT = 6
const MAX_STORED_SNAPSHOT_SIZE = 24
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
  }).sort((a, b) => b.popularity - a.popularity)[0] ?? null
}

const lookupAlbum = async (target: AlbumTarget) => {
  const results = await findHomepageMasters(catalogArtist(target.artist), catalogTitle(target.name))
  return pickBestDiscogsMatch(results, target)
}

const parseReleaseTimestamp = (release: ReleaseSummary) => {
  const releaseDate = String(release.releaseDate ?? '').trim()
  if (releaseDate) {
    const parsed = new Date(releaseDate)
    if (!Number.isNaN(parsed.getTime())) return parsed.getTime()
  }
  if (Number(release.releaseYear ?? 0) > 0) {
    return new Date(`${release.releaseYear}-01-01`).getTime()
  }
  return 0
}

type SnapshotSource = { candidates: () => Promise<ReleaseSummary[]> }

// Reserve room for Recent Releases, database reads/writes, cleanup and disc art on the 50-request Worker.
const CHART_LOOKUPS = 14
const RECENT_LOOKUPS = 4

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

const getDatedReleases = async (limit: number) => {
  const albums = await fetchRecentAppleAlbums()
  const releases: ReleaseSummary[] = []
  for (const album of albums.slice(0, Math.min(limit, RECENT_LOOKUPS))) {
    try {
      const match = await lookupAlbum(album)
      if (match) releases.push({ ...match, releaseDate: album.releaseDate })
    } catch (error) {
      console.warn('[homepage] recent lookup failed', error instanceof Error ? error.message : String(error))
    }
  }
  return releases
}

const getStoredAlbumIds = async (mode: StoredMode) => {
  const rows = await db
    .select({ albumId: storedTrendingAlbum.albumId })
    .from(storedTrendingAlbum)
    .where(eq(storedTrendingAlbum.mode, mode))

  return new Set(rows.map((row) => row.albumId))
}

const selectSearchDrivenRecentReleases = async (limit: number, source?: SnapshotSource) => {
  const queryLimit = env.HOMEPAGE_REFRESH_MINIMAL ? limit : Math.max(limit, 12)
  const [topQueries, existingAlbumIds] = await Promise.all([
    getTopSearchQueries(queryLimit),
    getStoredAlbumIds('recent-popular'),
  ])

  const cached = source ? await getStoredSearchResults(topQueries.map(({ displayQuery }) => displayQuery)).catch((error) => {
    console.warn('[homepage] Search cache unavailable; using Discogs', error instanceof Error ? error.message : String(error))
    return new Map<string, ReleaseSummary[]>()
  }) : null
  const now = Date.now()
  const recentCutoff = new Date(new Date().getFullYear() - 1, 0, 1).getTime()
  const queryResults = await Promise.all(
    topQueries.map(async ({ displayQuery, searchCount }) => {
      try {
        const result = cached ? { data: cached.get(displayQuery) ?? [] } : await searchReleases(displayQuery)
        const recentMatches = (result.data ?? [])
          .filter((release) => parseReleaseTimestamp(release) >= recentCutoff)
          .sort((a, b) => {
            const dateDiff = parseReleaseTimestamp(b) - parseReleaseTimestamp(a)
            if (dateDiff !== 0) return dateDiff
            return Number(b.popularity ?? 0) - Number(a.popularity ?? 0)
          })
          .slice(0, 2)
          .map((release, index) => ({
            release,
            score:
              searchCount * 1000 +
              Math.max(0, 365 * 24 * 60 * 60 * 1000 - Math.abs(now - parseReleaseTimestamp(release))) / 1000000 -
              index * 25,
          }))

        return recentMatches
      } catch {
        return []
      }
    }),
  )

  const ranked = queryResults
    .flat()
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.release)

  const uniqueRanked = Array.from(new Map(ranked.map((release) => [release.id, release])).values())
  const unseen = uniqueRanked.filter((release) => !existingAlbumIds.has(release.id))
  const seen = uniqueRanked.filter((release) => existingAlbumIds.has(release.id))

  return [...unseen, ...seen].slice(0, limit)
}

const selectRecentReleaseSnapshot = async (limit: number, source?: SnapshotSource) => {
  const dated = await getDatedReleases(limit).catch((error) => {
    console.warn('[homepage] recent feed unavailable', error instanceof Error ? error.message : String(error))
    return []
  })
  const searchDriven = await selectSearchDrivenRecentReleases(limit, source)
  // A master and a pressing of the same record can have different Discogs IDs.
  const albums = new Map<string, ReleaseSummary>()
  const titles = new Set<string>()
  const add = (releases: ReleaseSummary[]) => {
    for (const release of releases) {
      const key = `${normalizeName(release.artists[0] ?? '')}::${normalizeName(release.name)}`
      if (albums.has(release.id) || titles.has(key)) continue
      albums.set(release.id, release)
      titles.add(key)
    }
  }
  add(dated)
  add(searchDriven)
  if (albums.size < limit) {
    const size = env.HOMEPAGE_REFRESH_MINIMAL ? Math.max(limit * 2, 12) : Math.max(limit * 4, 48)
    add(await (source ? source.candidates() : fetchRecentReleaseCandidatesFromDiscogs(size)))
  }
  return [...albums.values()].slice(0, limit)
}

const getSourceSnapshotByMode = async (mode: StoredMode, limit: number, source?: SnapshotSource) => {
  if (mode === 'recent-popular') {
    return selectRecentReleaseSnapshot(limit, source)
  }

  return getMostHappeningAlbums(limit)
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

const mergeStoredSnapshot = async (mode: StoredMode, incoming: ReleaseSummary[], maxSize = MAX_STORED_SNAPSHOT_SIZE) => {
  const existing = await loadStoredFeaturedSection(mode, maxSize)
  const merged = Array.from(
    new Map(
      [...incoming, ...existing]
        .map(normalizeRelease)
        .filter((release) => release.id)
        .map((release) => [release.id, release] as const),
    ).values(),
  ).slice(0, maxSize)

  return upsertStoredSnapshot(mode, merged)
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
      .limit(safeLimit)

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
    return { data, refreshedAt: rows[0]?.lastSeenAt }
  } catch (error) {
    if (isStoredTrendingTableMissingError(error)) {
      return { data: [], refreshedAt: undefined }
    }
    throw error
  }
}

export const refreshStoredTrendingAlbums = async (mode: StoredMode = DEFAULT_MODE, limit = 24, source?: SnapshotSource) => {
  const existing = storedRefreshInFlight.get(mode)
  if (existing) return existing

  const targetLimit = getSnapshotTargetLimit(limit, mode)
  const refreshPromise = (async () => {
    // Use one clock across Workers and capture the generation before any provider calls.
    const startedAt = mode === 'featured'
      ? (await db.execute<{ started_at: string }>(sql`select clock_timestamp()::text as started_at`)).rows[0].started_at
      : undefined
    const snapshot = await getSourceSnapshotByMode(mode, targetLimit, source)
    const shouldMerge = mode !== 'featured' && env.HOMEPAGE_REFRESH_MINIMAL
    const result = shouldMerge
      ? await mergeStoredSnapshot(mode, snapshot)
      : await upsertStoredSnapshot(mode, snapshot, startedAt)
    if (result.insertedOrUpdated && !shouldMerge && !source) {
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

  // Scheduled refreshes skip interactive searches and detail hydration.
  const source: SnapshotSource = {
    candidates: () => fetchRecentReleaseCandidatesFromDiscogs(
      Math.max(recentLimit * 4, 48), { hydrate: false },
    ),
  }

  // Attempt both sections, even when one provider or database operation fails.
  const mostHappening = await refreshStoredTrendingAlbums('featured', happeningLimit, source)
    .then((value) => ({ value, error: null }))
    .catch((error: unknown) => ({ value: null, error }))
  const recentReleases = await refreshStoredTrendingAlbums('recent-popular', recentLimit, source)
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
