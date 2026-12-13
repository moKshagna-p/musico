import { expect, test } from 'bun:test'

import { matchBillboardAlbums } from './trending'

test('keeps only current Billboard matches when the chart is shorter than the requested limit', async () => {
  const result = await matchBillboardAlbums(
    [
      { rank: 1, artist: 'Daft Punk', name: 'Discovery' },
      { rank: 2, artist: 'Missing Artist', name: 'Missing Album' },
    ],
    async (query) => ({
      data: query.includes('Daft Punk')
        ? [{ id: 'm:1', name: 'Discovery', artists: ['Daft Punk'], popularity: 1, reviewCount: 0 }]
        : [],
    }),
    24,
  )

  expect(result.map((release) => release.id)).toEqual(['m:1'])
})

test('Billboard can list an exact EP match without an EP suffix', async () => {
  const result = await matchBillboardAlbums(
    [{ rank: 7, artist: 'Artist', name: 'Short Record' }],
    async () => ({ data: [
      { id: 'm:ep', name: 'Short Record', artists: ['Artist'], albumType: 'Vinyl, EP', popularity: 1, reviewCount: 0 },
    ] }),
  )
  expect(result.map(album => [album.id, album.chartRank])).toEqual([['m:ep', 7]])
})

test('reads the latest snapshot in a single SQL statement scoped to its section', async () => {
  const script = `
    import { mock } from 'bun:test'
    import { drizzle } from 'drizzle-orm/pg-proxy'
    const queries = []
    const db = drizzle(async (sql, params) => {
      queries.push({ sql, params })
      return { rows: [] }
    })
    mock.module('./src/core/db.ts', () => ({ db }))
    const { loadStoredFeaturedSection } = await import('./src/services/trending.ts')
    const result = await loadStoredFeaturedSection('recent-popular', 12)
    console.log(JSON.stringify({ result, queries }))
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname,
    stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  const { result, queries } = JSON.parse(stdout)
  expect(result).toEqual([])
  expect(queries).toHaveLength(1)
  expect(queries[0].sql).toContain('= (select max(')
  expect(queries[0].sql).toContain('order by "stored_trending_album"."rank" asc limit')
  expect(queries[0].params).toEqual(['recent-popular', 'recent-popular', 12])
})

const insertedModes = (queries: { sql: string; params: string[] }[]) =>
  queries.filter(query => query.sql.startsWith('insert')).map(({ sql, params }) =>
    sql.includes('jsonb_populate_recordset') ? JSON.parse(params[0])[0].mode : params[0])

const runRefreshScenario = async (scenario: string) => {
  const script = `
    import { mock } from 'bun:test'
    import { drizzle } from 'drizzle-orm/pg-proxy'
    const scenario = ${JSON.stringify(scenario)}
    const queries = []
    const db = drizzle(async (sql, params) => {
      queries.push({ sql, params })
      if (scenario === 'rollover' && sql.includes('select max(') && params[0] === 'featured') {
        return { rows: [
          ['featured', 'm:old', 0, 'Dropped', ['Artist']],
          ['featured', 'm:stays', 1, 'Returning', ['Artist']],
        ] }
      }
      if (sql.startsWith('select clock_timestamp()')) {
        // pg-proxy unwraps raw results, while Neon returns a result object.
        return { rows: { rows: [{ started_at: '2026-12-04 12:00:00.123456+00' }] } }
      }
      if (sql.startsWith('insert') && sql.includes('jsonb_populate_recordset')) {
        if (scenario === 'featured-db-failure') throw new Error('featured write failed')
        return { rows: JSON.parse(params[0]).map(row => [row.albumId]) }
      }
      return { rows: [] }
    })
    db.batch = async (statements) => {
      const results = []
      for (const statement of statements) results.push(await statement)
      return results
    }
    const candidates = [
      { id: 'r:1', name: 'First', artists: ['Artist'], popularity: 1, reviewCount: 0 },
      { id: 'r:2', name: 'Popular', artists: ['Artist'], popularity: 100, reviewCount: 0 },
    ]
    const lookups = []
    let fallbackCalls = 0
    let searchCalls = 0
    let detailCalls = 0
    mock.module('./src/core/db.ts', () => ({ db }))
    mock.module('./src/core/env.ts', () => ({ env: { HOMEPAGE_REFRESH_MINIMAL: false, HOME_RELEASE_DETAILS_PREWARM_LIMIT: 6 } }))
    mock.module('./src/services/charts.ts', () => ({ fetchBillboard200Albums: async () => {
      if (scenario === 'billboard-blocked') throw new Error('Billboard 200 request failed: 403')
      if (scenario === 'rollover') return [
        { rank: 1, artist: 'Artist', name: 'New' },
        { rank: 2, artist: 'Artist', name: 'Unresolved' },
        { rank: 3, artist: 'Artist', name: 'Returning' },
      ]
      if (scenario === 'cold-chart') return Array.from({ length: 25 }, (_, i) => ({ rank: i + 1, artist: 'Artist', name: 'New ' + i }))
      return [{ rank: 3, artist: 'Artist', name: 'First' }]
    }, fetchRecentAppleAlbums: async () => {
      if (scenario === 'dated') return [
        { artist: 'Artist', name: 'Brand New', releaseDate: '2026-12-04' },
        { artist: 'Artist', name: 'Popular', releaseDate: '2026-12-04' },
      ]
      if (scenario === 'feed-down') throw new Error('offline')
      return []
    } }))
    mock.module('./src/services/searchSignals.ts', () => ({ getTopSearchQueries: async () => ['stored-interest', 'cache-read-failure'].includes(scenario) ? [{ displayQuery: 'Artist', searchCount: 10 }] : [] }))
    mock.module('./src/services/discogs.ts', () => ({
      fetchRecentReleaseCandidatesFromDiscogs: async (_limit, options) => { if (options?.hydrate !== false) throw new Error('Refresh must not hydrate details'); fallbackCalls++; return scenario === 'empty' ? [] : [...candidates] },
      getStoredSearchResults: async (queries) => {
        if (scenario === 'cache-read-failure') throw new Error('cache read unavailable')
        return new Map(queries.map((query) => [query, ['empty', 'billboard-unmatched'].includes(scenario)
          ? [] : [{ ...candidates[0], releaseYear: new Date().getFullYear() }]]))
      },
      findHomepageMasters: async (artist, title) => {
        lookups.push([artist, title])
        if (scenario === 'rollover' && title === 'New') return [{ ...candidates[0], id: 'm:new', name: title }]
        if (scenario === 'cold-chart') return [{ ...candidates[0], id: 'm:' + title, name: title }]
        if (scenario === 'cache-read-failure') return [candidates[0]]
        if (scenario === 'dated') return [{ ...candidates[0], id: 'm:' + title, name: title, releaseYear: title === 'Popular' ? 2000 : 2026 }]
        return []
      },
      searchReleases: async () => { searchCalls++; return { data: [] } },
      getReleaseDetails: async () => { detailCalls++; return null },
    }))
    const { refreshStoredHomeAlbums } = await import('./src/services/trending.ts')
    let result, error
    try { result = await refreshStoredHomeAlbums({ happeningLimit: 24, recentLimit: 24 }) }
    catch (failure) { error = failure.message }
    console.log(JSON.stringify({ result, error, queries, lookups, fallbackCalls, searchCalls, detailCalls }))
  `
  const child = Bun.spawn([process.execPath, '--eval', script], {
    cwd: new URL('../..', import.meta.url).pathname,
    stdout: 'pipe', stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect(exitCode, stderr).toBe(0)
  return JSON.parse(stdout)
}

for (const scenario of ['billboard-blocked', 'billboard-unmatched']) {
  test(`keeps the stored chart on ${scenario} while still refreshing recent releases`, async () => {
    const { error, queries, fallbackCalls } = await runRefreshScenario(scenario)
    expect(error).toContain('featured:')
    expect(fallbackCalls).toBe(1)
    expect(insertedModes(queries)).toEqual(['recent-popular'])
  })
}

test('stores the original chart position on a cache hit without another lookup', async () => {
  const { result, queries, lookups } = await runRefreshScenario('billboard-success')
  expect(result.mostHappening.data[0].chartRank).toBe(3)
  const [row] = JSON.parse(queries.find((q) => q.sql.startsWith('insert')).params[0])
  expect(row).toMatchObject({ mode: 'featured', albumId: 'r:1', rank: 2, lastSeenAt: '2026-12-04 12:00:00.123456+00' })
  expect(lookups).toEqual([])
})

test('a new chart adds debuts, re-ranks returning albums and drops absent titles', async () => {
  const { result, lookups, queries } = await runRefreshScenario('rollover')
  const deletes = queries.filter((q) => q.sql.startsWith('delete'))
  expect(deletes).toHaveLength(1)
  expect(deletes[0].params[0]).toBe('featured')
  expect(lookups).toEqual([['Artist', 'New'], ['Artist', 'Unresolved']])
  expect(result.mostHappening.data.map((album) => [album.id, album.chartRank]))
    .toEqual([['m:new', 1], ['m:stays', 3]])
})

test('a cold chart gets bounded live lookups even with unrelated cached results', async () => {
  const { result, lookups, searchCalls, detailCalls } = await runRefreshScenario('cold-chart')
  expect(lookups).toHaveLength(14)
  expect(result.mostHappening.data.map((r) => r.name)).toEqual(lookups.map(([, title]) => title))
  expect(searchCalls + detailCalls).toBe(0)
})

test('dated releases can debut without user searches and cannot enter the weekly chart', async () => {
  const { result } = await runRefreshScenario('dated')
  expect(result.recentReleases.data.map((r) => r.id)).toEqual(['m:Brand New', 'r:1', 'r:2'])
  expect(result.recentReleases.data[0].releaseDate).toBe('2026-12-04')
  expect(result.mostHappening.data.map((r) => r.id)).toEqual(['r:1'])
})

test('the Discogs scan still runs if the dated feed is unavailable', async () => {
  const { result } = await runRefreshScenario('feed-down')
  expect(result.recentReleases.data.map((r) => r.id)).toEqual(['r:1', 'r:2'])
})

test('preserves existing snapshots when providers return no albums and reports both failures', async () => {
  const { error, queries, fallbackCalls } = await runRefreshScenario('empty')
  expect(error).toContain('featured: Homepage refresh returned no albums')
  expect(error).toContain('recent-popular: Homepage refresh returned no albums')
  expect(fallbackCalls).toBe(1)
  expect(queries.some((query) => /^(delete|insert)/.test(query.sql))).toBe(false)
})

test('attempts the recent section even when the featured database write fails', async () => {
  const { error, queries } = await runRefreshScenario('featured-db-failure')
  expect(error).toContain('featured:')
  expect(insertedModes(queries))
    .toEqual(['featured', 'recent-popular'])
})


test('homepage refresh retains cached search interest without interactive searches or detail prewarming', async () => {
  const { result, fallbackCalls, searchCalls, detailCalls } = await runRefreshScenario('stored-interest')
  expect(result.recentReleases.data.map((release) => release.id)).toEqual(['r:1', 'r:2'])
  expect(fallbackCalls).toBe(1)
  expect(searchCalls).toBe(0)
  expect(detailCalls).toBe(0)
})

test('uses live matching and recent candidates when the optional search cache read fails', async () => {
  const { result, error, queries, fallbackCalls, searchCalls } = await runRefreshScenario('cache-read-failure')
  expect(error).toBeUndefined()
  expect(result.recentReleases.data.map((release) => release.id)).toEqual(['r:1', 'r:2'])
  expect(insertedModes(queries)).toEqual(['featured', 'recent-popular'])
  expect(fallbackCalls).toBe(1)
  expect(searchCalls).toBe(0)
})

test('requires both artist and title, avoids singles, and keeps the first rank of duplicate matches', async () => {
  const ranked = await matchBillboardAlbums(
    [1, 2, 4, 5, 7].map((rank) => ({ rank, artist: 'Beyonce', name: rank < 4 ? 'Missing' : rank < 7 ? 'Lemonade' : 'Other' })),
    async () => ({ data: [
      { id: 'm:1', artists: ['Beyoncé'], name: 'Older Album', popularity: 50000 },
      { id: 'm:2', artists: ['Someone Else'], name: 'Missing', popularity: 50000 },
      { id: 'm:3', artists: ['Beyoncé'], name: 'Missing', albumType: 'CD / Single' },
      { id: 'm:4', artists: ['Beyoncé'], name: 'Lemonade' },
      { id: 'm:5', artists: ['Beyoncé'], name: 'Other' },
    ] }),
    2,
  )
  expect(ranked.map((album) => [album.id, album.chartRank])).toEqual([['m:4', 4], ['m:5', 7]])
})
