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
      return { rows: [
        ['recent-popular', 'r:old', 0, 'Expired', ['Artist'], '2026-11-01', 2026],
        ['recent-popular', 'r:year', 1, 'No date', ['Artist'], null, 2026],
        ['recent-popular', 'r:earlier', 2, 'Earlier', ['Artist'], '2026-12-05', 2026],
        ['recent-popular', 'r:latest', 3, 'Latest', ['Artist'], '2026-12-12', 2026],
      ] }
    })
    Date.now = () => Date.parse('2026-12-12T12:00:00Z')
    mock.module('./src/core/db.ts', () => ({ db }))
    const { loadStoredFeaturedSection } = await import('./src/services/trending.ts')
    const result = await loadStoredFeaturedSection('recent-popular', 1)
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
  expect(result.map(album => album.id)).toEqual(['r:latest'])
  expect(queries).toHaveLength(1)
  expect(queries[0].sql).toContain('= (select max(')
  expect(queries[0].sql).toContain('order by "stored_trending_album"."rank" asc limit')
  expect(queries[0].params).toEqual(['recent-popular', 'recent-popular', 50])
})

const insertedModes = (queries: { sql: string; params: string[] }[]) =>
  queries.filter(query => query.sql.startsWith('insert')).map(({ sql, params }) =>
    sql.includes('jsonb_populate_recordset') ? JSON.parse(params[0])[0].mode : params[0])

const runRefreshScenario = async (scenario: string) => {
  const script = `
    import { mock } from 'bun:test'
    import { drizzle } from 'drizzle-orm/pg-proxy'
    const scenario = ${JSON.stringify(scenario)}
    Date.now = () => Date.parse('2026-12-12T12:00:00Z')
    const queries = []
    const db = drizzle(async (sql, params) => {
      queries.push({ sql, params })
      if (scenario === 'stored' && sql.includes('select max(') && params[0] === 'recent-popular') {
        return { rows: [
          ['recent-popular', 'r:1', 0, 'Year only', ['Artist'], null, 2026],
          ['recent-popular', 'r:2', 1, 'Expired', ['Artist'], '2026-11-14', 2026],
          ['recent-popular', 'r:3', 2, 'Still recent', ['Artist'], '2026-11-15', 2026],
          ['recent-popular', 'r:4', 3, 'Yesterday', ['Artist'], '2026-12-11', 2026],
          ['recent-popular', 'r:5', 4, 'Tomorrow', ['Artist'], '2026-12-13', 2026],
        ] }
      }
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
    let recentLookups = 0
    let searchCalls = 0
    let detailCalls = 0
    mock.module('./src/core/db.ts', () => ({ db }))
    mock.module('./src/core/env.ts', () => ({ env: { HOMEPAGE_REFRESH_MINIMAL: false, HOME_RELEASE_DETAILS_PREWARM_LIMIT: 6 } }))
    const charts = await import('./src/services/charts.ts')
    mock.module('./src/services/charts.ts', () => ({ ...charts, fetchBillboard200Albums: async () => {
      if (scenario === 'billboard-blocked') throw new Error('Billboard 200 request failed: 403')
      if (scenario === 'rollover') return [
        { rank: 1, artist: 'Artist', name: 'New' },
        { rank: 2, artist: 'Artist', name: 'Unresolved' },
        { rank: 3, artist: 'Artist', name: 'Returning' },
      ]
      if (scenario === 'cold-chart') return Array.from({ length: 25 }, (_, i) => ({ rank: i + 1, artist: 'Artist', name: 'New ' + i }))
      return [{ rank: 3, artist: 'Artist', name: 'First' }]
    }, fetchRecentAppleAlbums: async () => {
      if (scenario === 'feed-down') throw new Error('offline')
      if (scenario === 'empty') return []
      if (scenario === 'stored') return [
        { artist: 'Artist', name: 'Yesterday', releaseDate: '2026-12-12' },
        { artist: 'Recent Artist', name: 'Brand New', releaseDate: '2026-12-04' },
        { artist: 'Artist', name: 'Yesterday', releaseDate: '2026-12-01' },
      ]
      const names = scenario === 'dated' ? ['Older', 'Newest', 'Wrong year', 'Newest']
        : ['many', 'fill'].includes(scenario) ? Array.from({ length: 40 }, (_, i) => 'Title ' + i) : ['Brand New']
      return names.map(name => ({ artist: 'Recent Artist', name, releaseDate: name === 'Newest' ? '2026-12-12' : '2026-12-04' }))
    } }))
    mock.module('./src/services/discogs.ts', () => ({
      getStoredSearchResults: async (queries) => {
        if (scenario === 'cache-read-failure') throw new Error('cache read unavailable')
        return new Map(queries.map((query) => [query, ['empty', 'billboard-unmatched', 'stored'].includes(scenario)
          ? [] : [{ ...candidates[0], releaseYear: new Date().getFullYear() }]]))
      },
      findHomepageAlbums: async (artist, title) => {
        if (artist === 'Recent Artist') {
          recentLookups++
          if (scenario === 'fill' && recentLookups <= 10) return []
          if (scenario === 'catalog-down') throw new Error('offline')
          return [{ ...candidates[0], id: 'm:' + title, artists: [artist], name: title,
            popularity: title === 'Older' ? 10000 : 1, releaseYear: title === 'Wrong year' ? 2000 : 2026 }]
        }
        lookups.push([artist, title])
        if (scenario === 'rollover' && title === 'New') return [{ ...candidates[0], id: 'm:new', name: title }]
        if (scenario === 'cold-chart') return [{ ...candidates[0], id: 'm:' + title, name: title }]
        if (scenario === 'cache-read-failure' || scenario === 'stored') return [candidates[0]]
        return []
      },
      searchReleases: async () => { searchCalls++; return { data: [] } },
      getReleaseDetails: async () => { detailCalls++; return null },
    }))
    const { refreshStoredHomeAlbums, refreshStoredTrendingAlbums } = await import('./src/services/trending.ts')
    let result, error
    try {
      result = scenario === 'fill'
        ? await refreshStoredTrendingAlbums('recent-popular', 24, { fill: true, prewarm: false })
        : await refreshStoredHomeAlbums({ happeningLimit: 24, recentLimit: 24 })
    }
    catch (failure) { error = failure.message }
    console.log(JSON.stringify({ result, error, queries, lookups, recentLookups, searchCalls, detailCalls }))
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
    const { error, queries, recentLookups } = await runRefreshScenario(scenario)
    expect(error).toContain('featured:')
    expect(recentLookups).toBe(1)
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

test('recent albums sort by verified date, deduplicate and reject mismatched years', async () => {
  const { result } = await runRefreshScenario('dated')
  expect(result.recentReleases.data.map(r => [r.id, r.releaseDate])).toEqual([
    ['m:Newest', '2026-12-12'], ['m:Older', '2026-12-04'],
  ])
  expect(result.mostHappening.data.map(r => r.id)).toEqual(['r:1'])
})

test('only still-valid stored releases survive a partial refresh, in date order', async () => {
  const { result, recentLookups, lookups } = await runRefreshScenario('stored')
  expect(result.recentReleases.data.map(r => [r.id, r.releaseDate])).toEqual([
    ['r:4', '2026-12-12'], ['m:Brand New', '2026-12-04'], ['r:3', '2026-11-15'],
  ])
  expect(recentLookups).toBe(1)
  expect(lookups).toEqual([['Artist', 'First']])
})

test('a feed outage leaves the recent snapshot untouched and reports the failure', async () => {
  const { error, queries, recentLookups } = await runRefreshScenario('feed-down')
  expect(error).toContain('recent-popular: offline')
  expect(recentLookups).toBe(0)
  expect(insertedModes(queries)).toEqual(['featured'])
})

test('a Discogs outage cannot replace the recent snapshot', async () => {
  const { error, queries } = await runRefreshScenario('catalog-down')
  expect(error).toContain('recent-popular: All recent album lookups failed')
  expect(insertedModes(queries)).toEqual(['featured'])
})

test('preserves existing snapshots when providers return no albums and reports both failures', async () => {
  const { error, queries, recentLookups } = await runRefreshScenario('empty')
  expect(error).toContain('featured: Homepage refresh returned no albums')
  expect(error).toContain('recent-popular: Homepage refresh returned no albums')
  expect(recentLookups).toBe(0)
  expect(queries.some((query) => /^(delete|insert)/.test(query.sql))).toBe(false)
})

test('attempts the recent section even when the featured database write fails', async () => {
  const { error, queries } = await runRefreshScenario('featured-db-failure')
  expect(error).toContain('featured:')
  expect(insertedModes(queries))
    .toEqual(['featured', 'recent-popular'])
})


test('scheduled refresh bounds catalog requests and skips interactive search and prewarming', async () => {
  const { result, recentLookups, searchCalls, detailCalls } = await runRefreshScenario('many')
  expect(result.recentReleases.data).toHaveLength(9)
  expect(recentLookups).toBe(9)
  expect(searchCalls + detailCalls).toBe(0)
})

test('recent releases are independent of the search cache', async () => {
  const { result, error, queries, searchCalls } = await runRefreshScenario('cache-read-failure')
  expect(error).toBeUndefined()
  expect(result.recentReleases.data.map(release => release.id)).toEqual(['m:Brand New'])
  expect(insertedModes(queries)).toEqual(['featured', 'recent-popular'])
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

test('standalone refresh searches beyond early misses and stops at 24 verified albums', async () => {
  const { result, recentLookups, detailCalls } = await runRefreshScenario('fill')
  expect(result.data).toHaveLength(24)
  expect(new Set(result.data.map(album => album.id)).size).toBe(24)
  expect(recentLookups).toBe(34)
  expect(detailCalls).toBe(0)
})
